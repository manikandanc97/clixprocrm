import { Prisma } from '@prisma/client';
import {
  formatCurrency,
  toNumber,
} from '../../common/utils/crm-formatters.util';

export interface InvoiceListFilterOptions {
  search?: string;
  status?: string;
  customerId?: string;
  companyId?: string;
  dealId?: string;
  dateFrom?: string;
  dateTo?: string;
}

export interface RawInvoiceStatsRow {
  totalCount: number;
  totalInvoiced: Prisma.Decimal | number;
  totalPaid: Prisma.Decimal | number;
  paidCount: number;
  overdueCount: number;
  totalOverdue: Prisma.Decimal | number;
  pendingCount: number;
  totalPending: Prisma.Decimal | number;
}

export const INVOICE_LIST_SELECT = {
  id: true,
  tenantId: true,
  customerId: true,
  companyId: true,
  dealId: true,
  quotationId: true,
  invoiceNumber: true,
  invoiceDate: true,
  dueDate: true,
  currency: true,
  paymentTerms: true,
  status: true,
  amount: true,
  subtotal: true,
  discountAmount: true,
  taxableAmount: true,
  cgstAmount: true,
  sgstAmount: true,
  igstAmount: true,
  roundOff: true,
  totalAmount: true,
  paidAmount: true,
  balanceAmount: true,
  notes: true,
  createdAt: true,
  updatedAt: true,
  customer: {
    select: { id: true, name: true, company: true, email: true },
  },
  company: { select: { id: true, name: true } },
  deal: { select: { id: true, name: true, value: true } },
  payments: {
    select: {
      id: true,
      amount: true,
      paymentDate: true,
      paymentMethod: true,
      status: true,
    },
  },
} satisfies Prisma.InvoiceSelect;

export function buildInvoiceListWhere(
  scopeWhere: Prisma.InvoiceWhereInput,
  options?: InvoiceListFilterOptions,
): Prisma.InvoiceWhereInput {
  const where: Prisma.InvoiceWhereInput = { ...scopeWhere };

  if (options?.status && options.status.toUpperCase() !== 'ALL') {
    const st = options.status.toUpperCase();
    if (st === 'OVERDUE') {
      where.dueDate = { lt: new Date() };
      where.balanceAmount = { gt: 0 };
      where.status = { notIn: ['PAID', 'CANCELLED', 'VOID', 'REFUNDED'] };
    } else {
      where.status = st;
    }
  }

  if (options?.customerId) where.customerId = options.customerId;
  if (options?.companyId) where.companyId = options.companyId;
  if (options?.dealId) where.dealId = options.dealId;

  if (options?.dateFrom || options?.dateTo) {
    where.invoiceDate = {
      ...(options.dateFrom && { gte: new Date(options.dateFrom) }),
      ...(options.dateTo && { lte: new Date(options.dateTo) }),
    };
  }

  if (options?.search) {
    const q = options.search.trim();
    where.AND = [
      {
        OR: [
          { invoiceNumber: { contains: q, mode: 'insensitive' } },
          { customer: { name: { contains: q, mode: 'insensitive' } } },
          { company: { name: { contains: q, mode: 'insensitive' } } },
          { notes: { contains: q, mode: 'insensitive' } },
        ],
      },
    ];
  }

  return where;
}

export async function fetchInvoiceListStats(
  tx: Prisma.TransactionClient,
  tenantId: string,
  scopeWhere: Prisma.InvoiceWhereInput,
  useScopedPrisma: boolean,
  todayStart: Date,
): Promise<RawInvoiceStatsRow[]> {
  if (useScopedPrisma) {
    const [totals, paidCount, overdue, pending] = await Promise.all([
      tx.invoice.aggregate({
        where: scopeWhere,
        _count: { id: true },
        _sum: { totalAmount: true, paidAmount: true },
      }),
      tx.invoice.count({ where: { ...scopeWhere, status: 'PAID' } }),
      tx.invoice.aggregate({
        where: {
          ...scopeWhere,
          status: {
            notIn: ['PAID', 'CANCELLED', 'VOID', 'REFUNDED'],
          },
          dueDate: { lt: todayStart },
          balanceAmount: { gt: 0 },
        },
        _count: { id: true },
        _sum: { balanceAmount: true },
      }),
      tx.invoice.aggregate({
        where: {
          ...scopeWhere,
          status: {
            notIn: ['PAID', 'CANCELLED', 'VOID', 'REFUNDED'],
          },
          NOT: {
            dueDate: { lt: todayStart },
            balanceAmount: { gt: 0 },
          },
        },
        _count: { id: true },
        _sum: { balanceAmount: true },
      }),
    ]);

    return [
      {
        totalCount: totals._count.id,
        totalInvoiced: totals._sum.totalAmount || 0,
        totalPaid: totals._sum.paidAmount || 0,
        paidCount,
        overdueCount: overdue._count.id,
        totalOverdue: overdue._sum.balanceAmount || 0,
        pendingCount: pending._count.id,
        totalPending: pending._sum.balanceAmount || 0,
      },
    ];
  }

  return tx.$queryRaw<
    Array<{
      totalCount: number;
      totalInvoiced: Prisma.Decimal;
      totalPaid: Prisma.Decimal;
      paidCount: number;
      overdueCount: number;
      totalOverdue: Prisma.Decimal;
      pendingCount: number;
      totalPending: Prisma.Decimal;
    }>
  >`
    SELECT
      COUNT(*)::int AS "totalCount",
      COALESCE(SUM("totalAmount"), 0)::numeric AS "totalInvoiced",
      COALESCE(SUM("paidAmount"), 0)::numeric AS "totalPaid",
      COUNT(*) FILTER (WHERE "status" = 'PAID')::int AS "paidCount",
      COUNT(*) FILTER (
        WHERE "status" NOT IN ('PAID', 'CANCELLED', 'VOID', 'REFUNDED')
          AND "dueDate" IS NOT NULL
          AND "dueDate" < ${todayStart}
          AND COALESCE(NULLIF("balanceAmount", 0), "totalAmount" - "paidAmount") > 0
      )::int AS "overdueCount",
      COALESCE(SUM(
        COALESCE(NULLIF("balanceAmount", 0), "totalAmount" - "paidAmount")
      ) FILTER (
        WHERE "status" NOT IN ('PAID', 'CANCELLED', 'VOID', 'REFUNDED')
          AND "dueDate" IS NOT NULL
          AND "dueDate" < ${todayStart}
          AND COALESCE(NULLIF("balanceAmount", 0), "totalAmount" - "paidAmount") > 0
      ), 0)::numeric AS "totalOverdue",
      COUNT(*) FILTER (
        WHERE "status" NOT IN ('PAID', 'CANCELLED', 'VOID', 'REFUNDED')
          AND NOT (
            "dueDate" IS NOT NULL
            AND "dueDate" < ${todayStart}
            AND COALESCE(NULLIF("balanceAmount", 0), "totalAmount" - "paidAmount") > 0
          )
      )::int AS "pendingCount",
      COALESCE(SUM(
        COALESCE(NULLIF("balanceAmount", 0), "totalAmount" - "paidAmount")
      ) FILTER (
        WHERE "status" NOT IN ('PAID', 'CANCELLED', 'VOID', 'REFUNDED')
          AND NOT (
            "dueDate" IS NOT NULL
            AND "dueDate" < ${todayStart}
            AND COALESCE(NULLIF("balanceAmount", 0), "totalAmount" - "paidAmount") > 0
          )
      ), 0)::numeric AS "totalPending"
    FROM "Invoice"
    WHERE "tenantId" = ${tenantId}
  `;
}

export function formatInvoiceStatsSummary(
  rawStats: RawInvoiceStatsRow | undefined,
  currency: string,
) {
  const row = rawStats || {
    totalCount: 0,
    totalInvoiced: 0,
    totalPaid: 0,
    paidCount: 0,
    overdueCount: 0,
    totalOverdue: 0,
    pendingCount: 0,
    totalPending: 0,
  };

  const totalInvoiced = toNumber(row.totalInvoiced);
  const totalPaid = toNumber(row.totalPaid);
  const totalPending = toNumber(row.totalPending);
  const totalOverdue = toNumber(row.totalOverdue);

  return {
    totalInvoiced,
    totalInvoicedFormatted: formatCurrency(totalInvoiced, currency),
    totalPaid,
    totalPaidFormatted: formatCurrency(totalPaid, currency),
    totalPending,
    totalPendingFormatted: formatCurrency(totalPending, currency),
    totalOverdue,
    totalOverdueFormatted: formatCurrency(totalOverdue, currency),
    paidCount: Number(row.paidCount || 0),
    pendingCount: Number(row.pendingCount || 0),
    overdueCount: Number(row.overdueCount || 0),
    totalCount: Number(row.totalCount || 0),
  };
}
