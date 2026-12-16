import { PlatformBillingService } from '../services/platform-billing.service';
import { PrismaService } from '../../prisma/prisma.service';

describe('Phase 9: PlatformBillingService Overview Characterization', () => {
  it('preserves syncMissingTenantSubscriptions and overview response contract', async () => {
    const prismaMock = {
      tenant: {
        findMany: jest
          .fn()
          // First call: syncMissingTenantSubscriptions
          .mockResolvedValueOnce([])
          // Second call: getOverview allTenants
          .mockResolvedValueOnce([
            {
              id: 't1',
              name: 'Acme Corp',
              slug: 'acme',
              plan: 'pro',
              status: 'ACTIVE',
              subscriptionStatus: 'ACTIVE',
            },
          ]),
      },
      platformSubscription: {
        findMany: jest.fn().mockResolvedValueOnce([
          {
            id: 'sub-1',
            tenantId: 't1',
            planId: 'pro',
            billingCycle: 'monthly',
            recurringAmount: 2999,
            status: 'ACTIVE',
            tenant: { id: 't1', name: 'Acme Corp', plan: 'pro' },
          },
        ]),
      },
      platformInvoice: {
        findMany: jest.fn().mockResolvedValueOnce([
          {
            id: 'inv-1',
            totalAmount: 2999,
            paidAmount: 2999,
            status: 'PAID',
            paymentStatus: 'PAID',
            dueDate: new Date(),
            invoiceDate: new Date(),
          },
        ]),
      },
      platformPayment: {
        findMany: jest.fn().mockResolvedValueOnce([]),
      },
      platformRefund: {
        findMany: jest.fn().mockResolvedValueOnce([]),
      },
      platformBillingConfig: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'global',
          currency: 'INR',
          taxRate: 18,
          invoicePrefix: 'CP-INV',
        }),
      },
      plan: {
        findMany: jest.fn().mockResolvedValueOnce([]),
      },
    } as unknown as PrismaService;

    const service = new PlatformBillingService(prismaMock);
    const overview = await service.getOverview();

    expect(overview.kpis.mrr).toBe(2999);
    expect(overview.kpis.arr).toBe(2999 * 12);
    expect(overview.kpis.totalOrganizations).toBe(1);
    expect(overview.kpis.paidSubscriptions).toBe(1);
    expect(Array.isArray(overview.planDistribution)).toBe(true);
    expect(overview.monthlyTrend).toHaveLength(6);
    expect(overview.config.currency).toBe('INR');
  });
});
