import {
  ExecutionContext,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { AuthorizationCacheService } from '../../auth/authorization/authorization-cache.service';
import { AuthorizationGuard } from '../../auth/authorization/authorization.guard';
import { AuthorizationService } from '../../auth/authorization/authorization.service';
import { UserAuthContext } from '../../auth/authorization/authorization-types';
import { EncryptionService } from '../../common/encryption/encryption.service';
import { StorageService } from '../../common/services/storage.service';
import { PrismaService } from '../../prisma/prisma.service';
import { QuotationsController } from '../controllers/quotations.controller';
import { QuotationsService } from '../services/quotations.service';

describe('Quotations Security & Authorization (Phase 1)', () => {
  let service: QuotationsService;
  let authService: AuthorizationService;
  let authGuard: AuthorizationGuard;
  let storageService: StorageService;
  let mockPrisma: {
    withTenantContext: jest.Mock;
    tenant: { findUnique: jest.Mock };
    recordShare: { findFirst: jest.Mock; findMany: jest.Mock };
    teamMember: { findMany: jest.Mock };
    team: { findMany: jest.Mock };
  };
  let mockTx: {
    quotation: {
      findFirst: jest.Mock;
      findMany: jest.Mock;
      count: jest.Mock;
      groupBy: jest.Mock;
      create: jest.Mock;
      update: jest.Mock;
      updateMany: jest.Mock;
    };
    lead: { findFirst: jest.Mock };
    customer: { findFirst: jest.Mock };
    deal: { findFirst: jest.Mock };
    tenantUser: { findFirst: jest.Mock; findMany: jest.Mock };
    team: { findFirst: jest.Mock; findMany: jest.Mock };
    branch: { findFirst: jest.Mock };
    tenant: { findUnique: jest.Mock };
  };
  let mockEnc: { encrypt: jest.Mock; decrypt: jest.Mock };
  let cacheService: AuthorizationCacheService;

  const salesUser: UserAuthContext = {
    userId: 'user-sales-1',
    tenantId: 'tenant-a',
    isSuperAdmin: false,
    isOrgOwner: false,
    roleName: 'SALES',
  };

  beforeEach(() => {
    mockTx = {
      quotation: {
        findFirst: jest.fn(),
        findMany: jest.fn().mockResolvedValue([]),
        count: jest.fn().mockResolvedValue(0),
        groupBy: jest.fn().mockResolvedValue([]),
        create: jest.fn(),
        update: jest.fn(),
        updateMany: jest.fn(),
      },
      lead: { findFirst: jest.fn() },
      customer: { findFirst: jest.fn() },
      deal: { findFirst: jest.fn() },
      tenantUser: { findFirst: jest.fn(), findMany: jest.fn() },
      team: { findFirst: jest.fn(), findMany: jest.fn() },
      branch: { findFirst: jest.fn() },
      tenant: {
        findUnique: jest.fn().mockResolvedValue({ currency: 'INR' }),
      },
    };

    mockPrisma = {
      withTenantContext: jest
        .fn()
        .mockImplementation(
          (_opts: unknown, cb: (tx: typeof mockTx) => unknown) => cb(mockTx),
        ),
      tenant: {
        findUnique: jest.fn().mockResolvedValue({ currency: 'INR' }),
      },
      recordShare: {
        findFirst: jest.fn().mockResolvedValue(null),
        findMany: jest.fn().mockResolvedValue([]),
      },
      teamMember: { findMany: jest.fn().mockResolvedValue([]) },
      team: { findMany: jest.fn().mockResolvedValue([]) },
    };

    mockEnc = {
      encrypt: jest.fn((v: string) => v),
      decrypt: jest.fn((v: string) => v),
    };

    cacheService = new AuthorizationCacheService();
    authService = new AuthorizationService(
      mockPrisma as unknown as PrismaService,
      cacheService,
    );
    authGuard = new AuthorizationGuard(new Reflector(), authService);
    storageService = new StorageService();
    service = new QuotationsService(
      mockPrisma as unknown as PrismaService,
      mockEnc as unknown as EncryptionService,
      authService,
      storageService,
    );
  });

  function mockUserPermissions(
    perms: Array<{ module: string; scope: string; hasAccess: boolean }>,
  ) {
    mockTx.tenantUser.findFirst.mockResolvedValue({
      id: 'tu-1',
      tenantId: 'tenant-a',
      userId: 'user-sales-1',
      isOrgOwner: false,
      status: 'ACTIVE',
      role: {
        name: 'SALES',
        isActive: true,
        permissions: perms,
      },
    });
  }

  describe('1. RBAC & Guard Enforcement', () => {
    it('rejects user without crm:quotations:create permission via AuthorizationGuard', async () => {
      mockUserPermissions([
        { module: 'crm:quotations:view', scope: 'OWN', hasAccess: true },
      ]);

      const context = {
        getHandler: () =>
          Reflect.get(
            QuotationsController.prototype,
            'createQuotation',
          ) as () => unknown,
        getClass: () => QuotationsController,
        switchToHttp: () => ({
          getRequest: () => ({
            user: { id: 'user-sales-1' },
            tenantId: 'tenant-a',
            userRole: { name: 'SALES', isActive: true },
          }),
        }),
      } as unknown as ExecutionContext;

      await expect(authGuard.canActivate(context)).rejects.toThrow(
        ForbiddenException,
      );
    });

    it('rejects service-level createQuotation when user lacks crm:quotations:create', async () => {
      mockUserPermissions([
        { module: 'crm:quotations:view', scope: 'OWN', hasAccess: true },
      ]);

      await expect(
        service.createQuotation(
          'tenant-a',
          { client: 'Acme', leadId: 'lead-1', amount: 1000 },
          salesUser,
        ),
      ).rejects.toThrow(ForbiddenException);
    });
  });

  describe('2. Cross-Tenant Isolation & Mutations', () => {
    it('blocks cross-tenant getQuotationById, updateQuotation, status update, and delete', async () => {
      mockUserPermissions([
        {
          module: 'crm:quotations:view',
          scope: 'ORGANIZATION',
          hasAccess: true,
        },
        {
          module: 'crm:quotations:edit',
          scope: 'ORGANIZATION',
          hasAccess: true,
        },
        {
          module: 'crm:quotations:delete',
          scope: 'ORGANIZATION',
          hasAccess: true,
        },
      ]);
      // Tenant A query returns null for Tenant B's quotation
      mockTx.quotation.findFirst.mockResolvedValue(null);

      await expect(
        service.getQuotationById('tenant-a', 'quote-in-tenant-b', salesUser),
      ).rejects.toThrow(NotFoundException);

      await expect(
        service.updateQuotation(
          'tenant-a',
          'quote-in-tenant-b',
          { amount: 999 },
          salesUser,
        ),
      ).rejects.toThrow(NotFoundException);

      await expect(
        service.updateQuotationStatus(
          'tenant-a',
          'quote-in-tenant-b',
          { status: 'APPROVED' },
          salesUser,
        ),
      ).rejects.toThrow(NotFoundException);

      await expect(
        service.deleteQuotation('tenant-a', 'quote-in-tenant-b', salesUser),
      ).rejects.toThrow(NotFoundException);

      expect(mockTx.quotation.update).not.toHaveBeenCalled();
    });
  });

  describe('3. DataScope & RecordShare Restrictions', () => {
    it('applies OWN data scope to quotation listing and stats without non-existent ownerId', async () => {
      mockUserPermissions([
        { module: 'crm:quotations:view', scope: 'OWN', hasAccess: true },
      ]);

      await service.getQuotations('tenant-a', 1, 10, '', salesUser);

      const findManyArg = (
        mockTx.quotation.findMany.mock.calls[0] as unknown[]
      )[0] as { where: { tenantId: string; OR: unknown[] } };
      expect(findManyArg.where.tenantId).toBe('tenant-a');
      expect(findManyArg.where.OR).toEqual([{ assignedToId: 'user-sales-1' }]);
      expect(JSON.stringify(findManyArg.where)).not.toContain('ownerId');

      const groupByArg = (
        mockTx.quotation.groupBy.mock.calls[0] as unknown[]
      )[0] as { where: { OR: unknown[] } };
      expect(groupByArg.where.OR).toEqual([{ assignedToId: 'user-sales-1' }]);
    });

    it('denies OWN-scope user from viewing or editing another user quotation', async () => {
      mockUserPermissions([
        { module: 'crm:quotations:view', scope: 'OWN', hasAccess: true },
        { module: 'crm:quotations:edit', scope: 'OWN', hasAccess: true },
      ]);

      mockTx.quotation.findFirst.mockResolvedValue({
        id: 'quote-other',
        tenantId: 'tenant-a',
        assignedToId: 'user-other',
        teamId: null,
        branchId: null,
      });

      await expect(
        service.getQuotationById('tenant-a', 'quote-other', salesUser),
      ).rejects.toThrow(ForbiddenException);

      await expect(
        service.updateQuotation(
          'tenant-a',
          'quote-other',
          { amount: 500 },
          salesUser,
        ),
      ).rejects.toThrow(ForbiddenException);
    });

    it('allows RecordShare view access but denies edit when share permission is view-only', async () => {
      mockUserPermissions([
        { module: 'crm:quotations:view', scope: 'SHARED', hasAccess: true },
        { module: 'crm:quotations:edit', scope: 'SHARED', hasAccess: true },
      ]);

      mockTx.quotation.findFirst.mockResolvedValue({
        id: 'quote-shared',
        tenantId: 'tenant-a',
        assignedToId: 'user-other',
        quoteNumber: 'QT-0001',
        client: 'Acme',
        amount: 100,
        status: 'DRAFT',
        validTill: null,
        items: [],
        notes: '',
        discount: 0,
        tax: 0,
        lead: null,
      });

      mockPrisma.recordShare.findFirst.mockResolvedValue({
        id: 'share-1',
        tenantId: 'tenant-a',
        resourceType: 'quotation',
        resourceId: 'quote-shared',
        sharedWithUserId: 'user-sales-1',
        permission: 'view',
        expiresAt: null,
      });

      const detail = await service.getQuotationById(
        'tenant-a',
        'quote-shared',
        salesUser,
      );
      expect(detail.id).toBe('quote-shared');

      await expect(
        service.updateQuotation(
          'tenant-a',
          'quote-shared',
          { amount: 200 },
          salesUser,
        ),
      ).rejects.toThrow(ForbiddenException);
    });
  });

  describe('4. Related-Record Validation', () => {
    it('rejects createQuotation when leadId belongs to another tenant', async () => {
      mockUserPermissions([
        { module: 'crm:quotations:create', scope: 'OWN', hasAccess: true },
        { module: 'crm:leads:view', scope: 'OWN', hasAccess: true },
      ]);
      mockTx.lead.findFirst.mockResolvedValue(null);

      await expect(
        service.createQuotation(
          'tenant-a',
          { client: 'Acme', leadId: 'lead-tenant-b', amount: 1000 },
          salesUser,
        ),
      ).rejects.toThrow(NotFoundException);

      expect(mockTx.quotation.create).not.toHaveBeenCalled();
    });

    it('rejects createQuotation when leadId is in-tenant but outside user lead scope', async () => {
      mockUserPermissions([
        { module: 'crm:quotations:create', scope: 'OWN', hasAccess: true },
        { module: 'crm:leads:view', scope: 'OWN', hasAccess: true },
      ]);
      mockTx.lead.findFirst.mockResolvedValue({
        id: 'lead-other-user',
        tenantId: 'tenant-a',
        assignedToId: 'user-other',
        createdById: 'user-other',
        teamId: null,
        branchId: null,
      });

      await expect(
        service.createQuotation(
          'tenant-a',
          { client: 'Acme', leadId: 'lead-other-user', amount: 1000 },
          salesUser,
        ),
      ).rejects.toThrow(ForbiddenException);

      expect(mockTx.quotation.create).not.toHaveBeenCalled();
    });

    it('rejects createQuotation when assignedToId is not an active tenant member', async () => {
      mockUserPermissions([
        {
          module: 'crm:quotations:create',
          scope: 'ORGANIZATION',
          hasAccess: true,
        },
        { module: 'crm:leads:view', scope: 'ORGANIZATION', hasAccess: true },
      ]);
      mockTx.lead.findFirst.mockResolvedValue({
        id: 'lead-1',
        tenantId: 'tenant-a',
        assignedToId: 'user-sales-1',
      });
      // tenantUser.findFirst returns null for the target assignedToId
      mockTx.tenantUser.findFirst
        .mockResolvedValueOnce({
          id: 'tu-1',
          tenantId: 'tenant-a',
          userId: 'user-sales-1',
          isOrgOwner: false,
          status: 'ACTIVE',
          role: {
            name: 'SALES',
            isActive: true,
            permissions: [
              {
                module: 'crm:quotations:create',
                scope: 'ORGANIZATION',
                hasAccess: true,
              },
              {
                module: 'crm:leads:view',
                scope: 'ORGANIZATION',
                hasAccess: true,
              },
            ],
          },
        })
        .mockResolvedValueOnce(null);

      await expect(
        service.createQuotation(
          'tenant-a',
          {
            client: 'Acme',
            leadId: 'lead-1',
            assignedToId: 'outsider-user',
          } as Parameters<typeof service.createQuotation>[1],
          salesUser,
        ),
      ).rejects.toThrow(ForbiddenException);
    });
  });

  describe('5. Secure Quotation Document Handling', () => {
    it('blocks cross-tenant and path-traversal document access', async () => {
      mockUserPermissions([
        {
          module: 'crm:quotations:view',
          scope: 'ORGANIZATION',
          hasAccess: true,
        },
      ]);
      mockTx.quotation.findFirst.mockResolvedValue({
        id: 'quote-1',
        tenantId: 'tenant-a',
        assignedToId: 'user-sales-1',
      });

      await expect(
        service.getAuthorizedDocumentSignedUrl(
          'tenant-a',
          'quote-1',
          'tenants/tenant-b/quotations/quote-1/secret.pdf',
          salesUser,
        ),
      ).rejects.toThrow(ForbiddenException);

      await expect(
        service.getAuthorizedDocumentStream(
          'tenant-a',
          'quote-1',
          'tenants/tenant-a/quotations/quote-1/../../other.pdf',
          salesUser,
        ),
      ).rejects.toThrow(ForbiddenException);

      await expect(
        service.getAuthorizedDocumentSignedUrl(
          'tenant-a',
          'quote-1',
          'tenants/tenant-a/quotations/quote-2/other-quote.pdf',
          salesUser,
        ),
      ).rejects.toThrow(ForbiddenException);
    });

    it('uploads private documents to non-public bucket without returning a public URL', async () => {
      const uploadMock = jest.fn().mockResolvedValue({ error: null });
      const listBucketsMock = jest.fn().mockResolvedValue({
        data: [{ name: 'crm-private-documents' }],
        error: null,
      });
      (
        storageService as unknown as {
          supabaseClient: {
            storage: { listBuckets: jest.Mock; from: jest.Mock };
          };
        }
      ).supabaseClient = {
        storage: {
          listBuckets: listBucketsMock,
          from: jest.fn().mockReturnValue({ upload: uploadMock }),
        },
      };

      const res = await storageService.uploadPrivateDocument(
        'tenant-a',
        'quotations/quote-1',
        Buffer.from('%PDF-1.4 mock'),
        'quote.pdf',
        'application/pdf',
      );

      expect(res.storagePath).toMatch(
        /^tenants\/tenant-a\/quotations\/quote-1\/\d+_quote\.pdf$/,
      );
      expect('storageUrl' in res).toBe(false);
    });
  });
});
