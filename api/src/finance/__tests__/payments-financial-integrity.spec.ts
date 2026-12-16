import { BadRequestException, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { InvoiceEmailService } from '../services/invoice-email.service';
import { PaymentsService } from '../services/payments.service';

function invoice(overrides: Record<string, unknown> = {}) {
  return {
    id: 'invoice-1',
    tenantId: 'tenant-1',
    invoiceNumber: 'INV-1',
    totalAmount: new Prisma.Decimal('100.00'),
    amount: new Prisma.Decimal('100.00'),
    paidAmount: new Prisma.Decimal('0.00'),
    balanceAmount: new Prisma.Decimal('100.00'),
    currency: 'USD',
    status: 'SENT',
    paidAt: null,
    sentAt: new Date('2026-01-01T00:00:00.000Z'),
    customerId: 'customer-1',
    companyId: null,
    dealId: null,
    customer: {},
    company: null,
    ...overrides,
  };
}

function payment(amount: string, status = 'SUCCESS') {
  return {
    id: 'payment-1',
    tenantId: 'tenant-1',
    invoiceId: 'invoice-1',
    paymentNumber: 'PAY-2026-000007',
    amount: new Prisma.Decimal(amount),
    currency: 'USD',
    paymentMethod: 'BANK_TRANSFER',
    paymentDate: new Date('2026-01-02T00:00:00.000Z'),
    referenceNumber: null,
    notes: null,
    status,
    receiptUrl: null,
    createdById: 'user-1',
    createdAt: new Date('2026-01-02T00:00:00.000Z'),
    updatedAt: new Date('2026-01-02T00:00:00.000Z'),
  };
}

function createHarness(
  options: {
    invoice?: ReturnType<typeof invoice> | null;
    paid?: string;
    createdPayment?: ReturnType<typeof payment>;
  } = {},
) {
  const invoiceRecord =
    options.invoice === undefined ? invoice() : options.invoice;
  let rawQuery = 0;
  const tx = {
    $queryRaw: jest.fn().mockImplementation(() => {
      rawQuery++;
      if (rawQuery % 3 === 1) return Promise.resolve([]);
      if (rawQuery % 3 === 2) return Promise.resolve([{ locked: null }]);
      return Promise.resolve([{ nextSequence: 7 }]);
    }),
    invoice: {
      findFirst: jest.fn().mockResolvedValue(invoiceRecord),
      update: jest.fn().mockResolvedValue({}),
    },
    payment: {
      aggregate: jest.fn().mockResolvedValue({
        _sum: { amount: new Prisma.Decimal(options.paid ?? '0.00') },
      }),
      create: jest
        .fn()
        .mockResolvedValue(options.createdPayment ?? payment('100.00')),
      findFirst: jest.fn(),
      delete: jest.fn().mockResolvedValue({}),
    },
    timelineEvent: { create: jest.fn().mockResolvedValue({}) },
  };
  const prismaMock = {
    withTenantContext: jest
      .fn()
      .mockImplementation(
        (_context: unknown, callback: (t: typeof tx) => unknown) =>
          callback(tx),
      ),
    createSealedAuditLog: jest.fn().mockResolvedValue({}),
  };
  const prisma = prismaMock as unknown as PrismaService;
  const email = {
    sendPaymentReceiptEmail: jest.fn().mockResolvedValue({}),
  } as unknown as InvoiceEmailService;

  return {
    service: new PaymentsService(prisma, email),
    prismaMock,
    prisma,
    email,
    tx,
  };
}

describe('PaymentsService financial integrity (mocked transaction tests)', () => {
  const baseDto = {
    amount: 100,
    currency: 'USD',
    paymentMethod: 'BANK_TRANSFER',
    status: 'SUCCESS' as const,
  };

  it('records a full payment with exact Decimal values and a sealed audit', async () => {
    const { service, prismaMock, tx } = createHarness();

    const result = await service.recordPayment(
      'tenant-1',
      'user-1',
      'invoice-1',
      baseDto,
    );

    expect(tx.$queryRaw).toHaveBeenCalledTimes(3);
    const createdPaymentArg = (
      tx.payment.create.mock.calls[0] as unknown[]
    )[0] as { data: { amount: Prisma.Decimal } };
    const updatedInvoiceArg = (
      tx.invoice.update.mock.calls[0] as unknown[]
    )[0] as {
      data: { paidAmount: Prisma.Decimal; balanceAmount: Prisma.Decimal };
    };
    expect(createdPaymentArg.data.amount.toFixed(2)).toBe('100.00');
    expect(updatedInvoiceArg.data.paidAmount.toFixed(2)).toBe('100.00');
    expect(updatedInvoiceArg.data.balanceAmount.toFixed(2)).toBe('0.00');
    expect(result.invoice).toEqual(
      expect.objectContaining({
        paidAmount: 100,
        balanceAmount: 0,
        status: 'PAID',
      }),
    );
    expect(prismaMock.createSealedAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'PAYMENT_RECORDED',
        tenantId: 'tenant-1',
      }),
      tx,
    );
  });

  it('records fractional partial payments without floating-point drift', async () => {
    const { service, tx } = createHarness({
      invoice: invoice({ totalAmount: new Prisma.Decimal('9999999999.99') }),
      paid: '0.10',
      createdPayment: payment('0.20'),
    });

    const result = await service.recordPayment(
      'tenant-1',
      'user-1',
      'invoice-1',
      {
        ...baseDto,
        amount: 0.2,
      },
    );

    const updatedInvoiceArg = (
      tx.invoice.update.mock.calls[0] as unknown[]
    )[0] as {
      data: { paidAmount: Prisma.Decimal; balanceAmount: Prisma.Decimal };
    };
    expect(updatedInvoiceArg.data.paidAmount.toFixed(2)).toBe('0.30');
    expect(updatedInvoiceArg.data.balanceAmount.toFixed(2)).toBe(
      '9999999999.69',
    );
    expect(result.invoice.paidAmount).toBe(0.3);
  });

  it('rejects an excessive payment using the balance re-aggregated inside the lock', async () => {
    const { service, tx } = createHarness({ paid: '99.99' });

    await expect(
      service.recordPayment('tenant-1', 'user-1', 'invoice-1', {
        ...baseDto,
        amount: 0.02,
      }),
    ).rejects.toThrow(BadRequestException);
    expect(tx.payment.create).not.toHaveBeenCalled();
    expect(tx.invoice.update).not.toHaveBeenCalled();
  });

  it('rejects missing or cross-tenant invoices before creating a payment', async () => {
    const { service, tx } = createHarness({ invoice: null });

    await expect(
      service.recordPayment('tenant-other', 'user-1', 'invoice-1', baseDto),
    ).rejects.toThrow(NotFoundException);
    expect(tx.payment.create).not.toHaveBeenCalled();
  });

  it('does not dispatch receipt email until the transaction has completed', async () => {
    const { service, prismaMock, email } = createHarness();
    const order: string[] = [];
    prismaMock.withTenantContext.mockImplementation(
      (
        _context: unknown,
        callback: (
          t: ReturnType<typeof createHarness>['tx'],
        ) => Promise<unknown>,
      ) =>
        callback(createHarness().tx).then((result) => {
          order.push('commit');
          return result;
        }),
    );
    (email.sendPaymentReceiptEmail as jest.Mock).mockImplementation(() => {
      order.push('email');
      return Promise.resolve({});
    });

    await service.recordPayment('tenant-1', 'user-1', 'invoice-1', {
      ...baseDto,
      sendReceiptEmail: true,
    });

    expect(order).toEqual(['commit', 'email']);
  });

  it('retries retryable transaction conflicts up to the bounded limit', async () => {
    const { service, prismaMock } = createHarness();
    prismaMock.withTenantContext
      .mockRejectedValueOnce({ code: 'P2034' })
      .mockRejectedValueOnce({ code: 'P2034' })
      .mockRejectedValueOnce({ code: 'P2034' });

    await expect(
      service.recordPayment('tenant-1', 'user-1', 'invoice-1', baseDto),
    ).rejects.toEqual({ code: 'P2034' });
    expect(prismaMock.withTenantContext).toHaveBeenCalledTimes(3);
  });

  it('propagates a failed invoice update and never writes the audit record', async () => {
    const { service, prismaMock, tx } = createHarness({
      createdPayment: payment('25.00'),
    });
    tx.invoice.update.mockRejectedValue(new Error('invoice update failed'));

    await expect(
      service.recordPayment('tenant-1', 'user-1', 'invoice-1', {
        ...baseDto,
        amount: 25,
      }),
    ).rejects.toThrow('invoice update failed');
    expect(prismaMock.createSealedAuditLog).not.toHaveBeenCalled();
  });

  it('locks the invoice and restores its balance when deleting a payment', async () => {
    const { service, prismaMock, tx } = createHarness();
    tx.payment.findFirst
      .mockResolvedValueOnce({ invoiceId: 'invoice-1' })
      .mockResolvedValueOnce({
        ...payment('40.00'),
        invoice: invoice({ paidAmount: new Prisma.Decimal('100.00') }),
      });
    tx.payment.aggregate.mockResolvedValue({
      _sum: { amount: new Prisma.Decimal('60.00') },
    });

    const result = await service.deletePayment(
      'tenant-1',
      'payment-1',
      'user-1',
    );

    expect(tx.$queryRaw).toHaveBeenCalledTimes(1);
    const updatedInvoiceArg = (
      tx.invoice.update.mock.calls[0] as unknown[]
    )[0] as { data: { balanceAmount: Prisma.Decimal } };
    expect(updatedInvoiceArg.data.balanceAmount.toFixed(2)).toBe('40.00');
    expect(result).toEqual(
      expect.objectContaining({ newBalance: 40, newStatus: 'PARTIALLY_PAID' }),
    );
    expect(prismaMock.createSealedAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'PAYMENT_DELETED' }),
      tx,
    );
  });
});
