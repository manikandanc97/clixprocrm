import { NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '@prisma/client';
import { EncryptionService } from '../../common/encryption/encryption.service';
import { PrismaService } from '../../prisma/prisma.service';
import { PipelineService } from '../../deals/services/pipeline.service';
import { DealsService } from '../../deals/services/deals.service';
import { EmployeesService } from '../../admin/services/employees.service';
import { InvoicesService } from '../../finance/services/invoices.service';
import { InvoicePdfService } from '../../finance/services/invoice-pdf.service';
import { InvoiceEmailService } from '../../finance/services/invoice-email.service';
import { PaymentsService } from '../../finance/services/payments.service';
import { ReportsService } from '../../insights/services/reports.service';
import { AnalyticsRevenueGrowthService } from '../../insights/services/analytics.revenue-growth.service';
import { LeadsQueryService } from '../../leads/services/leads.query.service';
import { CustomersService } from '../../customers/customers.service';
import { CompaniesService } from '../../companies/companies.service';
import { NotificationsService } from '../../notifications/services/notifications.service';
import { PlatformDashboardService } from '../../super-admin/services/platform-dashboard.service';
import { PlatformOrganizationsService } from '../../super-admin/services/platform-organizations.service';
import { PlatformUsersService } from '../../super-admin/services/platform-users.service';

jest.mock('../../common/utils/cache.util', () => ({
  getOrSetCache: jest.fn(
    (_key: string, _ttl: number, fn: () => Promise<unknown>) => fn(),
  ),
  invalidateCacheKey: jest.fn().mockResolvedValue(undefined),
  invalidateCacheKeys: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('../../common/utils/tenant-cache.util', () => ({
  getCachedTenantCurrency: jest.fn().mockResolvedValue('INR'),
}));

function createMockEncryptionService(): EncryptionService {
  return {
    decrypt: jest.fn((v: string | null) =>
      v && v.startsWith('enc:') ? v.slice(4) : v,
    ),
    encrypt: jest.fn((v: string | null) => (v ? `enc:${v}` : v)),
    hash: jest.fn((v: string) => `hash:${v.toLowerCase().trim()}`),
    encryptWithHash: jest.fn((v: string) => ({
      encrypted: `enc:${v}`,
      hash: `hash:${v.toLowerCase().trim()}`,
    })),
  } as unknown as EncryptionService;
}

type TenantContextCallback<T> = (tx: unknown) => Promise<T>;

function createMockPrisma<TTx>(tx: TTx): PrismaService {
  return {
    withTenantContext: jest.fn(
      (
        _opts: { tenantId?: string; isSuperAdmin?: boolean },
        fn: TenantContextCallback<unknown>,
      ) => fn(tx),
    ),
    createSealedAuditLog: jest.fn().mockResolvedValue({}),
  } as unknown as PrismaService;
}

describe('Phase 7: Backend Query & Performance Optimization Regression', () => {
  afterEach(() => {
    jest.clearAllMocks();
  });

  describe('PipelineService.getPipeline — N+1 elimination & single-query normalization', () => {
    it('executes a single deal.findMany and 0 lead.findUnique calls for clean datasets (small, medium, large)', async () => {
      const enc = createMockEncryptionService();
      const now = new Date();

      for (const size of [10, 250, 1000]) {
        const syntheticDeals = Array.from({ length: size }, (_, i) => ({
          id: `deal-${i}`,
          name: `Deal ${i}`,
          value: 1000 + i,
          stage: i % 3 === 0 ? 'WON' : 'PROPOSAL',
          probability: 50,
          expectedCloseDate: now,
          createdAt: now,
          updatedAt: now,
          leadId: `lead-${i}`,
          company: { name: `Company ${i}` },
          customer: { name: `Customer ${i}` },
          lead: {
            name: `Lead ${i}`,
            company: `Company ${i}`,
            stage: 'PROPOSAL_SENT',
          },
        }));

        let txCount = 0;
        const tx = {
          deal: {
            findMany: jest.fn().mockResolvedValue(syntheticDeals),
            updateMany: jest.fn().mockResolvedValue({ count: 0 }),
            update: jest.fn(),
          },
          lead: {
            findUnique: jest.fn(),
          },
        };
        const prisma = {
          withTenantContext: jest.fn(
            (_opts: unknown, fn: TenantContextCallback<unknown>) => {
              txCount++;
              return fn(tx);
            },
          ),
        } as unknown as PrismaService;

        const service = new PipelineService(prisma, enc);
        const start = performance.now();
        const result = await service.getPipeline('tenant-1');
        const durationMs = performance.now() - start;

        expect(txCount).toBe(1);
        expect(tx.deal.findMany).toHaveBeenCalledTimes(1);
        expect(tx.lead.findUnique).not.toHaveBeenCalled();
        expect(tx.deal.updateMany).not.toHaveBeenCalled();
        expect(tx.deal.update).not.toHaveBeenCalled();
        expect(result.items).toHaveLength(size);
        expect(durationMs).toBeLessThan(1000);
      }
    });

    it('batches legacy stage repairs via updateMany and bounds encrypted-name updates without duplicate findMany', async () => {
      const enc = createMockEncryptionService();
      const now = new Date();
      const dirtyDeals = [
        {
          id: 'd-1',
          name: 'Plain Deal',
          value: 5000,
          stage: 'NEW',
          probability: 20,
          expectedCloseDate: now,
          createdAt: now,
          updatedAt: now,
          leadId: 'l-1',
          company: null,
          customer: null,
          lead: { name: 'Lead 1', company: 'Acme', stage: 'PROPOSAL_SENT' },
        },
        {
          id: 'd-2',
          name: 'Plain Deal 2',
          value: 3000,
          stage: 'NEW',
          probability: 20,
          expectedCloseDate: now,
          createdAt: now,
          updatedAt: now,
          leadId: 'l-2',
          company: null,
          customer: null,
          lead: { name: 'Lead 2', company: 'Beta', stage: 'PROPOSAL_SENT' },
        },
        {
          id: 'd-3',
          name: 'enc:LegacyEncryptedDealNameForTesting',
          value: 7000,
          stage: 'QUALIFIED',
          probability: 40,
          expectedCloseDate: now,
          createdAt: now,
          updatedAt: now,
          leadId: null,
          company: null,
          customer: null,
          lead: null,
        },
      ];

      const tx = {
        deal: {
          findMany: jest.fn().mockResolvedValue(dirtyDeals),
          updateMany: jest.fn().mockResolvedValue({ count: 2 }),
          update: jest.fn().mockResolvedValue({}),
        },
        lead: { findUnique: jest.fn() },
      };
      const prisma = {
        withTenantContext: jest.fn(
          (opts: { tenantId?: string }, fn: TenantContextCallback<unknown>) => {
            expect(opts.tenantId).toBe('tenant-a');
            return fn(tx);
          },
        ),
      } as unknown as PrismaService;

      const service = new PipelineService(prisma, enc);
      const res = await service.getPipeline('tenant-a');

      expect(tx.deal.findMany).toHaveBeenCalledTimes(1);
      expect(tx.lead.findUnique).not.toHaveBeenCalled();
      expect(tx.deal.updateMany).toHaveBeenCalledWith({
        where: { id: { in: ['d-1', 'd-2'] }, tenantId: 'tenant-a' },
        data: { stage: 'PROPOSAL' },
      });
      expect(tx.deal.update).toHaveBeenCalledTimes(1);
      const items = res.items as Array<{ id: string; stage: string }>;
      expect(items.find((d) => d.id === 'd-1')?.stage).toBe('PROPOSAL');
      expect(tx.deal.update).toHaveBeenCalledWith({
        where: { id: 'd-3' },
        data: {
          name: 'LegacyEncryptedDealNameForTesting',
          stage: 'NEGOTIATION',
        },
      });
    });

    it('handles empty datasets cleanly', async () => {
      const enc = createMockEncryptionService();
      const tx = {
        deal: {
          findMany: jest.fn().mockResolvedValue([]),
          updateMany: jest.fn(),
          update: jest.fn(),
        },
      };
      const service = new PipelineService(createMockPrisma(tx), enc);
      const res = await service.getPipeline('tenant-empty');
      expect(res.items).toEqual([]);
      expect(tx.deal.findMany).toHaveBeenCalledTimes(1);
    });
  });

  describe('EmployeesService.getEmployees — search parameter & tenant scoping', () => {
    it('applies trimmed search across name, email, phone, designation, role, and department within tenantId', async () => {
      const tx = {
        user: {
          findMany: jest.fn().mockResolvedValue([]),
          count: jest.fn().mockResolvedValue(0),
        },
      };
      const prisma = {
        withTenantContext: jest.fn(
          (opts: { tenantId?: string }, fn: TenantContextCallback<unknown>) => {
            expect(opts.tenantId).toBe('tenant-emp-1');
            return fn(tx);
          },
        ),
      } as unknown as PrismaService;
      const configService = { get: jest.fn() } as unknown as ConfigService;

      const service = new EmployeesService(prisma, configService);
      await service.getEmployees('tenant-emp-1', 2, 25, '  arun  ');

      const findCalls = tx.user.findMany.mock.calls as Array<
        [
          {
            where: { memberships: unknown; OR?: unknown };
            skip: number;
            take: number;
          },
        ]
      >;
      const countCalls = tx.user.count.mock.calls as Array<
        [{ where: unknown }]
      >;
      const findCall = findCalls[0][0];
      const countCall = countCalls[0][0];

      expect(findCall.where.memberships).toEqual({
        some: { tenantId: 'tenant-emp-1' },
      });
      expect(findCall.where.OR).toBeDefined();
      expect(findCall.where.OR).toEqual(
        expect.arrayContaining([
          { name: { contains: 'arun', mode: 'insensitive' } },
          { email: { contains: 'arun', mode: 'insensitive' } },
          { phone: { contains: 'arun', mode: 'insensitive' } },
        ]),
      );
      expect(countCall.where).toEqual(findCall.where);
      expect(findCall.skip).toBe(25);
      expect(findCall.take).toBe(25);
    });

    it('omits OR search filter when search is blank', async () => {
      const tx = {
        user: {
          findMany: jest.fn().mockResolvedValue([]),
          count: jest.fn().mockResolvedValue(0),
        },
      };
      const prisma = createMockPrisma(tx);
      const service = new EmployeesService(prisma, {
        get: jest.fn(),
      } as unknown as ConfigService);

      await service.getEmployees('tenant-emp-1', 1, 10, '   ');
      const findCalls = tx.user.findMany.mock.calls as Array<
        [{ where: unknown }]
      >;
      const findCall = findCalls[0][0];
      expect(findCall.where).toEqual({
        memberships: { some: { tenantId: 'tenant-emp-1' } },
      });
    });
  });

  describe('InvoicesService.getInvoices & PaymentsService.deletePayment — DB aggregation', () => {
    it('computes invoice summary stats via $queryRaw instead of unbounded invoice.findMany', async () => {
      const tx = {
        invoice: {
          findMany: jest.fn().mockResolvedValue([]),
          count: jest.fn().mockResolvedValue(0),
        },
        $queryRaw: jest.fn().mockResolvedValue([
          {
            totalCount: 120,
            totalInvoiced: 250000,
            totalPaid: 150000,
            paidCount: 80,
            overdueCount: 10,
            totalOverdue: 40000,
            pendingCount: 30,
            totalPending: 60000,
          },
        ]),
      };
      const prisma = createMockPrisma(tx);

      const service = new InvoicesService(
        prisma,
        {} as unknown as InvoicePdfService,
        {} as unknown as InvoiceEmailService,
      );
      const res = await service.getInvoices('tenant-inv-1', 1, 10);

      expect(tx.invoice.findMany).toHaveBeenCalledTimes(1);
      const findManyCalls = tx.invoice.findMany.mock.calls as Array<
        [{ take: number }]
      >;
      expect(findManyCalls[0][0].take).toBe(10);
      expect(tx.$queryRaw).toHaveBeenCalledTimes(1);
      expect(res.stats.totalCount).toBe(120);
      expect(res.stats.totalInvoiced).toBe(250000);
      expect(res.stats.totalPaid).toBe(150000);
      expect(res.stats.totalPending).toBe(60000);
      expect(res.stats.totalOverdue).toBe(40000);
      expect(res.stats.paidCount).toBe(80);
      expect(res.stats.pendingCount).toBe(30);
      expect(res.stats.overdueCount).toBe(10);
    });

    it('recalculates remaining payments in deletePayment using payment.aggregate', async () => {
      const tx = {
        $queryRaw: jest.fn().mockResolvedValue([]),
        payment: {
          findFirst: jest.fn().mockResolvedValue({
            id: 'pay-2',
            invoiceId: 'inv-1',
            paymentNumber: 'PAY-002',
            amount: 400.25,
            invoice: {
              id: 'inv-1',
              invoiceNumber: 'INV-001',
              totalAmount: 1000.5,
              amount: 1000.5,
              sentAt: new Date(),
            },
          }),
          delete: jest.fn().mockResolvedValue({}),
          aggregate: jest.fn().mockResolvedValue({ _sum: { amount: 600.25 } }),
          findMany: jest.fn(),
        },
        invoice: {
          update: jest.fn().mockResolvedValue({}),
        },
        auditLog: {
          create: jest.fn().mockResolvedValue({}),
        },
      };
      const prisma = createMockPrisma(tx);

      const service = new PaymentsService(
        prisma,
        {} as unknown as InvoiceEmailService,
      );
      const res = await service.deletePayment('tenant-1', 'pay-2', 'user-1');

      expect(tx.payment.aggregate).toHaveBeenCalledWith({
        where: { invoiceId: 'inv-1', tenantId: 'tenant-1', status: 'SUCCESS' },
        _sum: { amount: true },
      });
      expect(tx.payment.findMany).not.toHaveBeenCalled();
      const invoiceUpdate = (
        tx.invoice.update.mock.calls[0] as unknown[]
      )[0] as {
        where: { id: string; tenantId: string };
        data: {
          paidAmount: Prisma.Decimal;
          balanceAmount: Prisma.Decimal;
          status: string;
          paidAt: Date | null;
        };
      };
      expect(invoiceUpdate.where).toEqual({
        id: 'inv-1',
        tenantId: 'tenant-1',
      });
      expect(invoiceUpdate.data.paidAmount.toFixed(2)).toBe('600.25');
      expect(invoiceUpdate.data.balanceAmount.toFixed(2)).toBe('400.25');
      expect(invoiceUpdate.data.status).toBe('PARTIALLY_PAID');
      expect(invoiceUpdate.data.paidAt).toBeNull();
      expect(res.newBalance).toBe(400.25);
      expect(res.newStatus).toBe('PARTIALLY_PAID');
    });

    it('throws NotFoundException on cross-tenant or missing payment delete', async () => {
      const tx = {
        payment: { findFirst: jest.fn().mockResolvedValue(null) },
      };
      const prisma = createMockPrisma(tx);

      const service = new PaymentsService(
        prisma,
        {} as unknown as InvoiceEmailService,
      );
      await expect(
        service.deletePayment('tenant-other', 'pay-1', 'user-1'),
      ).rejects.toThrow(NotFoundException);
    });
  });

  describe('ReportsService & AnalyticsRevenueGrowthService — aggregate optimization', () => {
    it('ReportsService.getReports uses lead.aggregate for open leads forecast revenue', async () => {
      const tx = {
        lead: {
          count: jest.fn().mockResolvedValue(10),
          findMany: jest.fn().mockResolvedValue([
            {
              value: 5000,
              updatedAt: new Date('2026-06-10T00:00:00Z'),
              assignedToId: 'u-1',
              assignedTo: { name: 'Alice' },
            },
          ]),
          aggregate: jest.fn().mockResolvedValue({ _sum: { value: 42000 } }),
          groupBy: jest.fn().mockResolvedValue([]),
        },
        customer: { findMany: jest.fn().mockResolvedValue([]) },
        timelineEvent: { findMany: jest.fn().mockResolvedValue([]) },
        task: {
          findMany: jest.fn().mockResolvedValue([]),
          groupBy: jest.fn().mockResolvedValue([]),
        },
        meeting: {
          findMany: jest.fn().mockResolvedValue([]),
          count: jest.fn().mockResolvedValue(0),
        },
        revenueTarget: { findFirst: jest.fn().mockResolvedValue(null) },
        user: {
          findMany: jest.fn().mockResolvedValue([{ id: 'u-1', name: 'Alice' }]),
        },
      };
      const prisma = createMockPrisma(tx);

      const service = new ReportsService(prisma, createMockEncryptionService());
      const res = await service.getReports('tenant-rep-1', {});

      expect(tx.lead.findMany).toHaveBeenCalledTimes(1); // Only WON leads for monthly chart, not open leads
      expect(tx.lead.aggregate).toHaveBeenCalledTimes(1);
      expect(res.stats.find((s) => s.title === 'Forecast Revenue')?.value).toBe(
        42000,
      );
      expect(res.stats.find((s) => s.title === 'Revenue')?.value).toBe(5000);
    });

    it('AnalyticsRevenueGrowthService uses lead.aggregate for previous period revenue & deal count', async () => {
      const tx = {
        lead: {
          findMany: jest
            .fn()
            .mockResolvedValue([{ value: 15000, updatedAt: new Date() }]),
          aggregate: jest.fn().mockResolvedValue({
            _sum: { value: 10000 },
            _count: { id: 2 },
          }),
          count: jest.fn().mockResolvedValue(20),
        },
      };
      const prisma = createMockPrisma(tx);

      const service = new AnalyticsRevenueGrowthService(prisma);
      const res = await service.getRevenueGrowth('tenant-1', 'month');

      expect(tx.lead.findMany).toHaveBeenCalledTimes(1);
      expect(tx.lead.aggregate).toHaveBeenCalledTimes(1);
      expect(res.currentRevenue).toBe(15000);
      expect(res.previousRevenue).toBe(10000);
      expect(res.growth).toBe(50);
    });
  });

  describe('NotificationsService.createNotificationsBatch — N+1 elimination', () => {
    it('creates notifications for multiple unique users in 1 createMany call', async () => {
      const tx = {
        notification: {
          createMany: jest.fn().mockResolvedValue({ count: 3 }),
        },
      };
      const prisma = createMockPrisma(tx);

      const service = new NotificationsService(prisma);
      const res = await service.createNotificationsBatch(
        'tenant-1',
        ['u1', 'u2', 'u1', 'u3', ''],
        'Title',
        'Msg',
        'support',
      );

      expect(tx.notification.createMany).toHaveBeenCalledTimes(1);
      const createManyCalls = tx.notification.createMany.mock.calls as Array<
        [{ data: unknown[] }]
      >;
      expect(createManyCalls[0][0].data).toHaveLength(3);
      expect(res.count).toBe(3);
    });

    it('returns { count: 0 } without opening a transaction for empty user list', async () => {
      const withTenantContext = jest.fn();
      const prisma = { withTenantContext } as unknown as PrismaService;
      const service = new NotificationsService(prisma);
      const res = await service.createNotificationsBatch(
        'tenant-1',
        [],
        'T',
        'M',
      );
      expect(res).toEqual({ count: 0 });
      expect(withTenantContext).not.toHaveBeenCalled();
    });
  });

  describe('Single-transaction consolidation for paginated CRM list endpoints', () => {
    it('LeadsQueryService, CustomersService, DealsService, and CompaniesService each open only 1 withTenantContext transaction', async () => {
      const enc = createMockEncryptionService();

      const makePrisma = (modelKey: string) => {
        const tx = {
          [modelKey]: {
            findMany: jest.fn().mockResolvedValue([]),
            count: jest.fn().mockResolvedValue(0),
          },
        };
        const withTenantContext = jest.fn(
          (_o: unknown, fn: TenantContextCallback<unknown>) => fn(tx),
        );
        const prisma = { withTenantContext } as unknown as PrismaService;
        return { prisma, tx, withTenantContext };
      };

      const leadsMock = makePrisma('lead');
      await new LeadsQueryService(leadsMock.prisma, enc).getLeads('t1', {
        page: 1,
        limit: 20,
      });
      expect(leadsMock.withTenantContext).toHaveBeenCalledTimes(1);

      const custMock = makePrisma('customer');
      await new CustomersService(custMock.prisma, enc).getCustomers(
        't1',
        1,
        20,
      );
      expect(custMock.withTenantContext).toHaveBeenCalledTimes(1);

      const dealMock = makePrisma('deal');
      await new DealsService(dealMock.prisma, enc).getDeals('t1', 1, 20);
      expect(dealMock.withTenantContext).toHaveBeenCalledTimes(1);

      const compMock = makePrisma('company');
      await new CompaniesService(compMock.prisma, enc).getCompanies('t1', {
        page: 1,
        limit: 20,
      });
      expect(compMock.withTenantContext).toHaveBeenCalledTimes(1);
    });
  });

  describe('Super Admin Services — bounded queries & explicit select projection', () => {
    it('PlatformDashboardService uses bounded queries instead of unbounded all-tenants findMany', async () => {
      const tenantFindMany = jest.fn().mockResolvedValue([]);
      const invoiceFindMany = jest.fn().mockResolvedValue([]);
      const invoiceAggregate = jest.fn().mockResolvedValue({
        _count: { id: 0 },
        _sum: { totalAmount: 0, paidAmount: 0 },
      });
      const prisma = {
        $queryRaw: jest
          .fn()
          .mockResolvedValueOnce([
            {
              totalOrganizations: 5,
              activeOrganizations: 4,
              suspendedOrganizations: 1,
              totalUsers: 20,
              activeUsers: 18,
              totalLeads: 100,
              totalCustomers: 40,
              totalDeals: 30,
              totalTasks: 50,
              totalMeetings: 10,
              totalNotes: 15,
              totalAiConversations: 5,
              lockedUsersCount: 0,
              tenantsBeforeOneYear: 2,
              activeTrialsCount: 1,
              mrr: 9998,
              paidOrganizationsCount: 2,
              planDistribution: [{ plan: 'pro', count: 2 }],
              activePlanDistribution: [{ plan: 'pro', count: 2 }],
            },
          ])
          .mockResolvedValueOnce([])
          .mockResolvedValueOnce([])
          .mockResolvedValueOnce([]),
        tenant: {
          findMany: tenantFindMany,
          count: jest.fn().mockResolvedValue(2),
          groupBy: jest.fn(),
        },
        platformInvoice: {
          findMany: invoiceFindMany,
          aggregate: invoiceAggregate,
        },
        auditLog: {
          findMany: jest.fn().mockResolvedValue([]),
          count: jest.fn().mockResolvedValue(0),
        },
      } as unknown as PrismaService;

      const service = new PlatformDashboardService(prisma);
      const res = await service.getPlatformOverview();

      // Verify suspendedTenants (take: 3) and expiringTrialTenants (take: 2) are bounded
      const findManyCalls = tenantFindMany.mock.calls as Array<
        [{ take?: number; select?: unknown }]
      >;
      expect(findManyCalls[0][0].take).toBe(3);
      expect(findManyCalls[1][0].take).toBe(2);
      expect(findManyCalls[2][0].select).toEqual({ createdAt: true });
      // 3 raw reads + 3 bounded tenant reads + 2 invoice reads. Before the
      // consolidated overview query this path issued 13 application queries.
      expect((prisma.$queryRaw as jest.Mock).mock.calls).toHaveLength(3);
      expect(tenantFindMany).toHaveBeenCalledTimes(3);
      expect(invoiceFindMany).toHaveBeenCalledTimes(1);
      expect(invoiceAggregate).toHaveBeenCalledTimes(1);
      expect(res.metrics.totalOrganizations).toBe(5);
      expect(res.billingSnapshot.mrr).toBe(9998);
    });

    it('PlatformOrganizationsService.listOrganizations & PlatformUsersService.getUserDetails use explicit select', async () => {
      const tenantFindMany = jest.fn().mockResolvedValue([]);
      const withTenantContext = jest.fn(
        (_o: unknown, fn: TenantContextCallback<unknown>) =>
          fn({
            user: {
              findUnique: jest.fn().mockResolvedValue({
                id: 'u1',
                name: 'User',
                email: 'u@test.com',
                phone: null,
                status: 'ACTIVE',
                isSuperAdmin: false,
                createdAt: new Date(),
                updatedAt: new Date(),
                memberships: [],
                _count: {
                  assignedLeads: 0,
                  assignedTasks: 0,
                  assignedCustomers: 0,
                  ownedDeals: 0,
                },
              }),
            },
          }),
      );
      const prisma = {
        tenant: {
          findMany: tenantFindMany,
          count: jest.fn().mockResolvedValue(0),
        },
        withTenantContext,
      } as unknown as PrismaService;

      const orgService = new PlatformOrganizationsService(prisma);
      await orgService.listOrganizations({ page: 1, limit: 20 });
      const orgQuery = (
        tenantFindMany.mock.calls as Array<
          [{ select?: unknown; include?: unknown }]
        >
      )[0][0];
      expect(orgQuery.select).toBeDefined();
      expect(orgQuery.include).toBeUndefined();

      const userService = new PlatformUsersService(prisma);
      await userService.getUserDetails('u1');
      expect(withTenantContext).toHaveBeenCalledWith(
        { isSuperAdmin: true },
        expect.any(Function),
      );
    });
  });
});
