import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { AuthorizationService } from '../../auth/authorization/authorization.service';
import { PrismaService } from '../../prisma/prisma.service';
import { InvoicesService } from '../services/invoices.service';
import { InvoiceEmailService } from '../services/invoice-email.service';
import { InvoicePdfService } from '../services/invoice-pdf.service';

describe('InvoicesService tenant relationship isolation', () => {
  const tenantId = 'tenant-alpha';

  function createService(overrides: Record<string, unknown> = {}) {
    const tx = {
      tenantInvoiceSettings: { findUnique: jest.fn().mockResolvedValue(null) },
      tenant: {
        findUnique: jest
          .fn()
          .mockResolvedValue({ name: 'Alpha', currency: 'INR' }),
      },
      customer: { findFirst: jest.fn().mockResolvedValue(null) },
      company: { findFirst: jest.fn().mockResolvedValue(null) },
      deal: { findFirst: jest.fn().mockResolvedValue(null) },
      quotation: { findFirst: jest.fn().mockResolvedValue(null) },
      product: { findMany: jest.fn().mockResolvedValue([]) },
      invoice: {
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn(),
        update: jest.fn(),
      },
      invoiceItem: { deleteMany: jest.fn() },
      auditLog: { create: jest.fn() },
      $queryRaw: jest.fn().mockResolvedValue([{ current: 1 }]),
      ...overrides,
    };
    const prisma = {
      withTenantContext: jest.fn(
        (_context: unknown, callback: (t: typeof tx) => unknown) =>
          callback(tx),
      ),
    } as unknown as PrismaService;

    return {
      tx,
      service: new InvoicesService(
        prisma,
        {} as InvoicePdfService,
        {} as InvoiceEmailService,
      ),
    };
  }

  it('rejects a cross-tenant customer before creating an invoice', async () => {
    const { service, tx } = createService();

    await expect(
      service.createInvoice(tenantId, 'user-alpha', {
        customerId: 'customer-from-tenant-beta',
        items: [{ name: 'Service', quantity: 1, unitPrice: 100 }],
      }),
    ).rejects.toThrow(NotFoundException);

    expect(tx.customer.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'customer-from-tenant-beta', tenantId },
      }),
    );
    expect(tx.invoice.create).not.toHaveBeenCalled();
  });

  it('rejects cross-tenant product relationships during invoice update', async () => {
    const { service, tx } = createService({
      invoice: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'invoice-alpha',
          tenantId,
          status: 'DRAFT',
          paidAmount: 0,
          discountType: null,
          discountValue: 0,
          items: [],
          payments: [],
        }),
        create: jest.fn(),
        update: jest.fn(),
      },
    });

    await expect(
      service.updateInvoice(tenantId, 'invoice-alpha', 'user-alpha', {
        items: [
          {
            productId: 'product-from-tenant-beta',
            name: 'Product',
            quantity: 1,
            unitPrice: 100,
          },
        ],
      }),
    ).rejects.toThrow(NotFoundException);

    expect(tx.product.findMany).toHaveBeenCalledWith({
      where: {
        id: { in: ['product-from-tenant-beta'] },
        tenantId,
      },
      select: { id: true },
    });
    expect(tx.invoiceItem.deleteMany).not.toHaveBeenCalled();
    expect(tx.invoice.update).not.toHaveBeenCalled();
  });

  it('denies invoice detail access when the record is outside DataScope', async () => {
    const invoice = {
      id: 'invoice-owned-by-someone-else',
      tenantId,
      createdById: 'other-user',
      items: [],
      payments: [],
    };
    const tx = {
      invoice: { findFirst: jest.fn().mockResolvedValue(invoice) },
    };
    const prisma = {
      withTenantContext: jest.fn(
        (_context: unknown, callback: (t: typeof tx) => unknown) =>
          callback(tx),
      ),
    } as unknown as PrismaService;
    const authorizationMock = {
      authorize: jest
        .fn()
        .mockResolvedValueOnce(undefined)
        .mockRejectedValueOnce(new ForbiddenException('outside scope')),
    };
    const authorization = authorizationMock as unknown as AuthorizationService;
    const service = new InvoicesService(
      prisma,
      {} as InvoicePdfService,
      {} as InvoiceEmailService,
      authorization,
    );

    await expect(
      service.getInvoiceById(tenantId, invoice.id, {
        tenantId,
        userId: 'scoped-user',
      }),
    ).rejects.toThrow(ForbiddenException);

    expect(authorizationMock.authorize).toHaveBeenLastCalledWith(
      expect.objectContaining({ userId: 'scoped-user', tenantId }),
      'crm:invoices:view',
      expect.objectContaining({
        id: invoice.id,
        tenantId,
        createdById: 'other-user',
        resourceType: 'invoice',
      }),
    );
  });
});
