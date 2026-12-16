import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { UserAuthContext } from '../../auth/authorization/authorization-types';
import { AuthorizationService } from '../../auth/authorization/authorization.service';
import {
  formatCurrency,
  toNumber,
} from '../../common/utils/crm-formatters.util';
import { getCachedTenantCurrency } from '../../common/utils/tenant-cache.util';
import { PrismaService } from '../../prisma/prisma.service';
import { RecordPaymentDto } from '../dto/enterprise-invoice.dto';
import { InvoiceEmailService } from './invoice-email.service';

const FINANCIAL_TRANSACTION_MAX_ATTEMPTS = 3;

function asMoney(
  value: Prisma.Decimal | string | number | null | undefined,
): Prisma.Decimal {
  return new Prisma.Decimal(value ?? 0).toDecimalPlaces(
    2,
    Prisma.Decimal.ROUND_HALF_UP,
  );
}

function isRetryableFinancialTransactionError(error: unknown): boolean {
  const candidate = error as {
    code?: string;
    meta?: { code?: string; database_error?: string };
    message?: string;
  };
  const databaseCode = candidate?.meta?.code;
  const message = candidate?.message || candidate?.meta?.database_error || '';

  return (
    candidate?.code === 'P2034' ||
    databaseCode === '40001' ||
    databaseCode === '40P01' ||
    /serialization failure|deadlock detected/i.test(message)
  );
}

@Injectable()
export class PaymentsService {
  private readonly logger = new Logger(PaymentsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly invoiceEmailService: InvoiceEmailService,
    @Optional() private readonly authService?: AuthorizationService,
  ) {}

  private async authorizeInvoice(
    userContext: UserAuthContext | undefined,
    permission: string,
    invoice?: {
      id: string;
      tenantId: string;
      createdById?: string | null;
    },
  ): Promise<void> {
    if (!userContext) return;
    if (!this.authService) {
      throw new ForbiddenException('Authorization service unavailable');
    }
    await this.authService.authorize(
      userContext,
      permission,
      invoice
        ? {
            id: invoice.id,
            tenantId: invoice.tenantId,
            createdById: invoice.createdById ?? null,
            resourceType: 'invoice',
          }
        : undefined,
    );
  }

  private async withFinancialTransactionRetry<T>(
    operation: () => Promise<T>,
  ): Promise<T> {
    for (
      let attempt = 1;
      attempt <= FINANCIAL_TRANSACTION_MAX_ATTEMPTS;
      attempt++
    ) {
      try {
        return await operation();
      } catch (error) {
        if (
          attempt === FINANCIAL_TRANSACTION_MAX_ATTEMPTS ||
          !isRetryableFinancialTransactionError(error)
        ) {
          throw error;
        }
        this.logger.warn(
          `Retrying financial transaction after a serialization conflict or deadlock (attempt ${attempt + 1}/${FINANCIAL_TRANSACTION_MAX_ATTEMPTS})`,
        );
      }
    }

    throw new Error('Financial transaction retry limit exhausted.');
  }

  private async lockInvoice(
    tenantId: string,
    invoiceId: string,
    tx: Prisma.TransactionClient,
  ): Promise<void> {
    await tx.$queryRaw<Array<{ id: string }>>`
      SELECT "id"
      FROM "Invoice"
      WHERE "id" = ${invoiceId} AND "tenantId" = ${tenantId}
      FOR UPDATE
    `;
  }

  private async allocatePaymentNumber(
    tenantId: string,
    tx: Prisma.TransactionClient,
  ): Promise<string> {
    const lockKey = `payment_number_${tenantId}`;
    await tx.$queryRaw<Array<{ locked: null }>>`
      SELECT pg_advisory_xact_lock(hashtext(${lockKey})) AS "locked"
    `;

    const year = new Date().getFullYear();
    const rows = await tx.$queryRaw<Array<{ nextSequence: number }>>`
      SELECT GREATEST(
        COALESCE((
          SELECT MAX(RIGHT("paymentNumber", 6)::int)
          FROM "Payment"
          WHERE "tenantId" = ${tenantId}
            AND "paymentNumber" ~ '^PAY-[0-9]{4}-[0-9]{6}$'
        ), 0),
        COALESCE((
          SELECT MAX(RIGHT("details"->>'paymentNumber', 6)::int)
          FROM "AuditLog"
          WHERE "tenantId" = ${tenantId}
            AND "action" IN ('PAYMENT_RECORDED', 'PAYMENT_DELETED')
            AND "details"->>'paymentNumber' ~ '^PAY-[0-9]{4}-[0-9]{6}$'
        ), 0)
      ) + 1 AS "nextSequence"
    `;
    const seq = Number(rows[0]?.nextSequence || 1);
    return `PAY-${year}-${String(seq).padStart(6, '0')}`;
  }

  async getPayments(
    tenantId: string,
    page = 1,
    limit = 20,
    invoiceId?: string,
    status?: string,
    userContext?: UserAuthContext,
  ) {
    await this.authorizeInvoice(userContext, 'crm:invoices:view');
    const invoiceScope = userContext
      ? await this.authService!.buildScopeWhereClause(
          userContext,
          'crm:invoices:view',
          'invoice',
        )
      : { tenantId };

    return this.prisma.withTenantContext({ tenantId }, async (tx) => {
      page = Math.max(1, page);
      limit = Math.max(1, Math.min(limit, 1000));
      const skip = (page - 1) * limit;

      const where: Prisma.PaymentWhereInput = {
        tenantId,
        ...(invoiceId && { invoiceId }),
        ...(status && { status }),
        ...(userContext && { invoice: { is: invoiceScope } }),
      };

      const [payments, total, currency] = await Promise.all([
        tx.payment.findMany({
          where,
          orderBy: { paymentDate: 'desc' },
          skip,
          take: limit,
          include: {
            invoice: {
              select: {
                id: true,
                invoiceNumber: true,
                totalAmount: true,
                status: true,
                customer: { select: { id: true, name: true, company: true } },
              },
            },
            createdBy: {
              select: { id: true, name: true, email: true },
            },
          },
        }),
        tx.payment.count({ where }),
        getCachedTenantCurrency(this.prisma, tenantId),
      ]);

      return {
        payments: payments.map((p) => ({
          id: p.id,
          tenantId: p.tenantId,
          invoiceId: p.invoiceId,
          paymentNumber: p.paymentNumber,
          amount: toNumber(p.amount),
          amountFormatted: formatCurrency(
            toNumber(p.amount),
            p.currency || currency,
          ),
          currency: p.currency || currency,
          paymentMethod: p.paymentMethod,
          paymentDate: p.paymentDate.toISOString(),
          referenceNumber: p.referenceNumber,
          notes: p.notes,
          status: p.status,
          receiptUrl: p.receiptUrl,
          invoice: p.invoice
            ? {
                id: p.invoice.id,
                invoiceNumber: p.invoice.invoiceNumber,
                totalAmount: toNumber(p.invoice.totalAmount),
                status: p.invoice.status,
                customer: p.invoice.customer,
              }
            : null,
          createdBy: p.createdBy,
          createdAt: p.createdAt.toISOString(),
        })),
        pagination: {
          page,
          limit,
          total,
          totalPages: Math.ceil(total / limit),
        },
      };
    });
  }

  async recordPayment(
    tenantId: string,
    userId: string,
    invoiceId: string,
    data: RecordPaymentDto,
    userContext?: UserAuthContext,
  ) {
    const result = await this.withFinancialTransactionRetry(() =>
      this.prisma.withTenantContext({ tenantId, userId }, async (tx) => {
        await this.lockInvoice(tenantId, invoiceId, tx);

        const invoice = await tx.invoice.findFirst({
          where: { id: invoiceId, tenantId },
          include: { customer: true, company: true },
        });

        if (!invoice) {
          throw new NotFoundException('Invoice not found');
        }

        await this.authorizeInvoice(userContext, 'crm:invoices:edit', invoice);

        if (invoice.status === 'CANCELLED' || invoice.status === 'VOID') {
          throw new BadRequestException(
            `Cannot record payment on a ${invoice.status} invoice.`,
          );
        }

        const paymentAmount = asMoney(data.amount.toString());
        if (paymentAmount.lte(0)) {
          throw new BadRequestException(
            'Payment amount must be greater than 0.',
          );
        }

        const invoiceTotal = asMoney(invoice.totalAmount || invoice.amount);
        const successfulPayments = await tx.payment.aggregate({
          where: { invoiceId, tenantId, status: 'SUCCESS' },
          _sum: { amount: true },
        });
        const currentPaid = asMoney(successfulPayments._sum.amount);
        const currentBalance = Prisma.Decimal.max(
          0,
          invoiceTotal.minus(currentPaid),
        ).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);

        if (paymentAmount.gt(currentBalance)) {
          throw new BadRequestException(
            `Payment amount (${paymentAmount.toFixed(2)}) cannot exceed remaining balance (${currentBalance.toFixed(2)}).`,
          );
        }

        // 1. Allocate payment number
        const paymentNumber = await this.allocatePaymentNumber(tenantId, tx);

        // 2. Create Payment record
        const payment = await tx.payment.create({
          data: {
            tenantId,
            invoiceId,
            paymentNumber,
            amount: paymentAmount,
            currency: data.currency || invoice.currency || 'INR',
            paymentMethod: data.paymentMethod || 'BANK_TRANSFER',
            paymentDate: data.paymentDate
              ? new Date(data.paymentDate)
              : new Date(),
            referenceNumber: data.referenceNumber || null,
            notes: data.notes || null,
            status: data.status || 'SUCCESS',
            createdById: userId,
          },
        });

        // 3. Recalculate invoice totals if payment status is SUCCESS
        let newPaid = currentPaid;
        let newBalance = currentBalance;
        let newStatus = invoice.status;

        if (payment.status === 'SUCCESS') {
          newPaid = currentPaid.plus(paymentAmount).toDecimalPlaces(2);
          newBalance = Prisma.Decimal.max(0, invoiceTotal.minus(newPaid));
          if (newBalance.lte(0)) {
            newStatus = 'PAID';
          } else {
            newStatus = 'PARTIALLY_PAID';
          }

          await tx.invoice.update({
            where: { id: invoiceId, tenantId },
            data: {
              paidAmount: newPaid,
              balanceAmount: newBalance,
              status: newStatus,
              ...(newStatus === 'PAID' && { paidAt: new Date() }),
            },
          });
        }

        // 4. Record Timeline Event
        const paymentAmountNumber = toNumber(paymentAmount);
        const newBalanceNumber = toNumber(newBalance);
        const formattedAmt = formatCurrency(
          paymentAmountNumber,
          payment.currency,
        );
        await tx.timelineEvent.create({
          data: {
            tenantId,
            userId,
            action: 'PAYMENT_RECORDED',
            description: `Payment ${paymentNumber} of ${formattedAmt} received (${payment.paymentMethod}) for invoice ${invoice.invoiceNumber || invoice.id.slice(0, 8)}`,
            invoiceId: invoice.id,
            customerId: invoice.customerId,
            companyId: invoice.companyId,
            dealId: invoice.dealId,
            metadata: {
              paymentId: payment.id,
              paymentNumber,
              amount: paymentAmountNumber,
              remainingBalance: newBalanceNumber,
              newStatus,
            },
          },
        });

        // 5. Audit Log
        await this.prisma.createSealedAuditLog(
          {
            tenantId,
            userId,
            action: 'PAYMENT_RECORDED',
            module: 'INVOICES',
            details: {
              paymentId: payment.id,
              paymentNumber,
              invoiceId,
              invoiceNumber: invoice.invoiceNumber,
              amount: paymentAmountNumber,
              previousBalance: toNumber(currentBalance),
              newBalance: newBalanceNumber,
              newStatus,
            },
          },
          tx,
        );

        return {
          payment: {
            ...payment,
            amount: toNumber(payment.amount),
          },
          invoice: {
            id: invoice.id,
            invoiceNumber: invoice.invoiceNumber,
            totalAmount: toNumber(invoiceTotal),
            paidAmount: toNumber(newPaid),
            balanceAmount: newBalanceNumber,
            status: newStatus,
          },
        };
      }),
    );

    // External side effects must start only after the financial transaction commits.
    if (data.sendReceiptEmail) {
      this.invoiceEmailService
        .sendPaymentReceiptEmail(tenantId, result.payment.id, userId)
        .catch((err: unknown) => {
          const message = err instanceof Error ? err.message : String(err);
          this.logger.warn(`Failed to send receipt email: ${message}`);
        });
    }

    return result;
  }

  async deletePayment(
    tenantId: string,
    paymentId: string,
    userId: string,
    userContext?: UserAuthContext,
  ) {
    return this.withFinancialTransactionRetry(() =>
      this.prisma.withTenantContext({ tenantId, userId }, async (tx) => {
        const paymentLookup = await tx.payment.findFirst({
          where: { id: paymentId, tenantId },
          select: { invoiceId: true },
        });

        if (!paymentLookup) {
          throw new NotFoundException('Payment record not found');
        }

        await this.lockInvoice(tenantId, paymentLookup.invoiceId, tx);

        const payment = await tx.payment.findFirst({
          where: { id: paymentId, tenantId },
          include: { invoice: true },
        });

        if (!payment) {
          throw new NotFoundException('Payment record not found');
        }

        const invoiceId = payment.invoiceId;
        const invoice = payment.invoice;

        await this.authorizeInvoice(userContext, 'crm:invoices:edit', invoice);

        // Delete payment
        await tx.payment.delete({ where: { id: paymentId, tenantId } });

        // Recalculate remaining payments for this invoice via DB aggregate
        const paymentAgg = await tx.payment.aggregate({
          where: { invoiceId, tenantId, status: 'SUCCESS' },
          _sum: { amount: true },
        });

        const invoiceTotal = asMoney(invoice.totalAmount || invoice.amount);
        const totalPaid = asMoney(paymentAgg._sum.amount);
        const newBalance = Prisma.Decimal.max(0, invoiceTotal.minus(totalPaid));
        let newStatus = 'SENT';
        if (totalPaid.gte(invoiceTotal) && invoiceTotal.gt(0)) {
          newStatus = 'PAID';
        } else if (totalPaid.gt(0)) {
          newStatus = 'PARTIALLY_PAID';
        } else if (invoice.sentAt) {
          newStatus = 'SENT';
        } else {
          newStatus = 'DRAFT';
        }

        await tx.invoice.update({
          where: { id: invoiceId, tenantId },
          data: {
            paidAmount: totalPaid,
            balanceAmount: newBalance,
            status: newStatus,
            paidAt: newStatus === 'PAID' ? invoice.paidAt || new Date() : null,
          },
        });

        const newBalanceNumber = toNumber(newBalance);
        await this.prisma.createSealedAuditLog(
          {
            tenantId,
            userId,
            action: 'PAYMENT_DELETED',
            module: 'INVOICES',
            details: {
              paymentId,
              paymentNumber: payment.paymentNumber,
              invoiceId,
              deletedAmount: toNumber(payment.amount),
              newBalance: newBalanceNumber,
              newStatus,
            },
          },
          tx,
        );

        return {
          success: true,
          id: paymentId,
          invoiceId,
          newBalance: newBalanceNumber,
          newStatus,
        };
      }),
    );
  }
}
