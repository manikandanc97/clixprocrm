import { Prisma } from '@prisma/client';
import {
  calculateInvoiceSummaryStats,
  checkIsInvoiceOverdue,
} from '../utils/invoice-stats.util';

describe('invoice financial status consistency', () => {
  const pastDueDate = new Date('2020-01-01T00:00:00.000Z');

  it('never presents refunded invoices as overdue', () => {
    expect(checkIsInvoiceOverdue(pastDueDate, 50, 'REFUNDED')).toBe(false);
  });

  it('excludes refunded balances from pending and overdue summary buckets', () => {
    const stats = calculateInvoiceSummaryStats(
      [
        {
          totalAmount: new Prisma.Decimal('100.25'),
          paidAmount: new Prisma.Decimal('25.10'),
          balanceAmount: new Prisma.Decimal('75.15'),
          status: 'REFUNDED',
          dueDate: pastDueDate,
        },
      ],
      'USD',
    );

    expect(stats.totalInvoiced).toBe(100.25);
    expect(stats.totalPaid).toBe(25.1);
    expect(stats.totalPending).toBe(0);
    expect(stats.totalOverdue).toBe(0);
    expect(stats.pendingCount).toBe(0);
    expect(stats.overdueCount).toBe(0);
  });
});
