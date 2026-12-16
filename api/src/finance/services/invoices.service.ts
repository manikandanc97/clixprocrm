import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import {
  RecordAccessContext,
  UserAuthContext,
} from '../../auth/authorization/authorization-types';
import { AuthorizationService } from '../../auth/authorization/authorization.service';
import {
  formatCurrency,
  toNumber,
} from '../../common/utils/crm-formatters.util';
import { getCachedTenantCurrency } from '../../common/utils/tenant-cache.util';
import { PrismaService } from '../../prisma/prisma.service';
import {
  CreateInvoiceDto,
  SendInvoiceEmailDto,
  UpdateInvoiceDto,
} from '../dto/enterprise-invoice.dto';
import { calculateInvoiceTotals } from '../utils/invoice-calculation.util';
import {
  INVOICE_LIST_SELECT,
  InvoiceListFilterOptions,
  buildInvoiceListWhere,
  fetchInvoiceListStats,
  formatInvoiceStatsSummary,
} from '../utils/invoice-query.helper';
import {
  InvoiceTenantRelationInput,
  allocateInvoiceNumber,
  assertRelatedRecordsBelongToTenant,
} from '../utils/invoice-relations.helper';
import {
  checkIsInvoiceOverdue,
  mapInvoiceRecordToDto,
} from '../utils/invoice-stats.util';
import { InvoiceEmailService } from './invoice-email.service';
import { InvoicePdfService } from './invoice-pdf.service';

@Injectable()
export class InvoicesService {
  private readonly logger = new Logger(InvoicesService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly pdfService: InvoicePdfService,
    private readonly emailService: InvoiceEmailService,
    @Optional() private readonly authService?: AuthorizationService,
  ) {}

  private toRecordContext(invoice: {
    id: string;
    tenantId: string;
    createdById?: string | null;
  }): RecordAccessContext {
    return {
      id: invoice.id,
      tenantId: invoice.tenantId,
      createdById: invoice.createdById ?? null,
      resourceType: 'invoice',
    };
  }

  private async authorizeAction(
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
      invoice ? this.toRecordContext(invoice) : undefined,
    );
  }

  private async getTenantCurrency(tenantId: string): Promise<string> {
    return getCachedTenantCurrency(this.prisma, tenantId);
  }

  private async assertRelatedRecordsBelongToTenant(
    tx: Prisma.TransactionClient,
    tenantId: string,
    relations: InvoiceTenantRelationInput,
  ): Promise<void> {
    return assertRelatedRecordsBelongToTenant(tx, tenantId, relations);
  }

  private async allocateInvoiceNumber(
    tenantId: string,
    tx: Prisma.TransactionClient,
    prefixOverride?: string,
  ): Promise<string> {
    return allocateInvoiceNumber(tenantId, tx, prefixOverride);
  }

  /**
   * Helper to check and evaluate overdue invoices.
   */
  private checkIsOverdue(
    dueDate: Date | null,
    balanceAmount: number,
    status: string,
  ): boolean {
    return checkIsInvoiceOverdue(dueDate, balanceAmount, status);
  }

  async createInvoice(
    tenantId: string,
    userId: string,
    data: CreateInvoiceDto,
    userContext?: UserAuthContext,
  ) {
    await this.authorizeAction(userContext, 'crm:invoices:create');
    return this.prisma.withTenantContext({ tenantId }, async (tx) => {
      const customerId = data.customerId || null;
      let companyId = data.companyId || null;

      // 1. Fetch tenant settings, tenant metadata, and customer state in a single concurrent batch
      const [settings, tenant, customer] = await Promise.all([
        tx.tenantInvoiceSettings.findUnique({ where: { tenantId } }),
        tx.tenant.findUnique({ where: { id: tenantId } }),
        customerId
          ? tx.customer.findFirst({
              where: { id: customerId, tenantId },
              select: {
                id: true,
                name: true,
                email: true,
                company: true,
                companyId: true,
              },
            })
          : null,
      ]);

      if (customer?.companyId && !companyId) {
        companyId = customer.companyId;
      }

      await this.assertRelatedRecordsBelongToTenant(tx, tenantId, {
        customerId,
        companyId,
        dealId: data.dealId,
        quotationId: data.quotationId,
        productIds: data.items?.map((item) => item.productId),
      });

      const isInterState = Boolean(
        settings?.state &&
        data.customerBillingAddress?.state &&
        settings.state.trim().toLowerCase() !==
          data.customerBillingAddress.state.trim().toLowerCase(),
      );

      // 2. Perform server-side precise financial calculation
      const rawItems =
        data.items && data.items.length > 0
          ? data.items
          : [
              {
                name: 'Custom Service / Product',
                quantity: 1,
                unitPrice: data.amount || 0,
                taxRate: settings ? toNumber(settings.defaultTaxRate) : 18.0,
              },
            ];

      const calc = calculateInvoiceTotals({
        items: rawItems,
        invoiceDiscountType: data.discountType,
        invoiceDiscountValue: data.discountValue,
        isInterState,
        paidAmount: 0,
      });

      // 3. Build billing address snapshots
      const customerBillingSnapshot =
        data.customerBillingAddress ||
        (customer
          ? {
              name: customer.name,
              email: customer.email,
              company: customer.company,
            }
          : null);
      const orgBillingSnapshot =
        data.orgBillingAddress ||
        (settings
          ? {
              legalName: settings.legalName,
              gstin: settings.gstin,
              pan: settings.pan,
              address: settings.billingAddress,
              bankName: settings.bankName,
              accountNumber: settings.accountNumber,
              ifscCode: settings.ifscCode,
              upiId: settings.upiId,
            }
          : { legalName: tenant?.name, address: tenant?.address });

      // 4. Allocate unique invoice number immediately prior to invoice insertion,
      // minimizing the duration the counter row-lock is held.
      const invoiceNumber =
        data.invoiceNumber?.trim() ||
        (await this.allocateInvoiceNumber(
          tenantId,
          tx,
          settings?.invoicePrefix,
        ));

      // 6. Create Invoice in Database
      const invoice = await tx.invoice.create({
        data: {
          tenantId,
          customerId,
          companyId,
          dealId: data.dealId || null,
          quotationId: data.quotationId || null,
          invoiceNumber,
          invoiceDate: data.invoiceDate
            ? new Date(data.invoiceDate)
            : new Date(),
          dueDate: data.dueDate ? new Date(data.dueDate) : null,
          currency: data.currency || tenant?.currency || 'INR',
          paymentTerms:
            data.paymentTerms || settings?.defaultTerms || 'DUE_ON_RECEIPT',
          status: data.status || 'DRAFT',
          amount: calc.totalAmount,
          subtotal: calc.subtotal,
          discountType: calc.discountType,
          discountValue: calc.discountValue,
          discountAmount: calc.discountAmount,
          taxableAmount: calc.taxableAmount,
          cgstAmount: calc.cgstAmount,
          sgstAmount: calc.sgstAmount,
          igstAmount: calc.igstAmount,
          otherTaxAmount: calc.otherTaxAmount,
          roundOff: calc.roundOff,
          totalAmount: calc.totalAmount,
          paidAmount: 0,
          balanceAmount: calc.totalAmount,
          notes: data.notes || settings?.defaultNotes || null,
          termsAndConditions:
            data.termsAndConditions || settings?.defaultTerms || null,
          customerBillingAddress:
            (customerBillingSnapshot as Prisma.InputJsonValue) ??
            Prisma.JsonNull,
          orgBillingAddress:
            (orgBillingSnapshot as Prisma.InputJsonValue) ?? Prisma.JsonNull,
          createdById: userId,
          items: {
            create: calc.items.map((it, idx) => ({
              productId: it.productId || null,
              name: it.name,
              description: it.description || null,
              quantity: it.quantity,
              unit: it.unit || 'unit',
              unitPrice: it.unitPrice,
              discountType: it.discountType || null,
              discountValue: it.discountValue || 0,
              discountAmount: it.discountAmount,
              taxRate: it.taxRate,
              taxAmount: it.taxAmount,
              lineTotal: it.lineTotal,
              sortOrder: it.sortOrder ?? idx,
            })),
          },
        },
        include: {
          items: true,
          customer: true,
          company: true,
          deal: true,
          quotation: true,
        },
      });

      // 7. Record Timeline Event
      const curr = invoice.currency || 'INR';
      const formattedTotal = formatCurrency(calc.totalAmount, curr);
      await tx.timelineEvent.create({
        data: {
          tenantId,
          userId,
          action: 'INVOICE_CREATED',
          description: `Invoice ${invoiceNumber} created for ${formattedTotal}`,
          invoiceId: invoice.id,
          customerId: invoice.customerId,
          companyId: invoice.companyId,
          dealId: invoice.dealId,
          metadata: {
            invoiceId: invoice.id,
            invoiceNumber,
            totalAmount: calc.totalAmount,
            status: invoice.status,
          },
        },
      });

      // 8. Audit Log
      await tx.auditLog.create({
        data: {
          tenantId,
          userId,
          action: 'INVOICE_CREATED',
          module: 'INVOICES',
          details: {
            invoiceId: invoice.id,
            invoiceNumber,
            totalAmount: calc.totalAmount,
            customerId: invoice.customerId,
            itemCount: calc.items.length,
          },
        },
      });

      return invoice;
    });
  }

  async updateInvoice(
    tenantId: string,
    id: string,
    userId: string,
    data: UpdateInvoiceDto,
    userContext?: UserAuthContext,
  ) {
    return this.prisma.withTenantContext({ tenantId }, async (tx) => {
      const existing = await tx.invoice.findFirst({
        where: { id, tenantId },
        include: { items: true, payments: true },
      });

      if (!existing) throw new NotFoundException('Invoice not found');

      await this.authorizeAction(userContext, 'crm:invoices:edit', existing);

      if (existing.status === 'PAID') {
        throw new BadRequestException(
          'Cannot modify an invoice that is already fully PAID.',
        );
      }

      await this.assertRelatedRecordsBelongToTenant(tx, tenantId, {
        customerId: data.customerId,
        companyId: data.companyId,
        dealId: data.dealId,
        quotationId: data.quotationId,
        productIds: data.items?.map((item) => item.productId),
      });

      // If items provided, recalculate server totals
      let calcUpdate: Partial<
        Pick<
          Prisma.InvoiceUncheckedUpdateInput,
          | 'amount'
          | 'subtotal'
          | 'discountType'
          | 'discountValue'
          | 'discountAmount'
          | 'taxableAmount'
          | 'cgstAmount'
          | 'sgstAmount'
          | 'igstAmount'
          | 'otherTaxAmount'
          | 'roundOff'
          | 'totalAmount'
          | 'paidAmount'
          | 'balanceAmount'
          | 'items'
        >
      > = {};
      if (data.items && data.items.length > 0) {
        const settings = await tx.tenantInvoiceSettings.findUnique({
          where: { tenantId },
        });
        const isInterState = Boolean(
          settings?.state &&
          data.customerBillingAddress?.state &&
          settings.state.trim().toLowerCase() !==
            data.customerBillingAddress.state.trim().toLowerCase(),
        );

        const currentPaid = toNumber(existing.paidAmount);
        const calc = calculateInvoiceTotals({
          items: data.items,
          invoiceDiscountType:
            data.discountType ||
            (existing.discountType as 'PERCENTAGE' | 'FIXED' | undefined),
          invoiceDiscountValue: data.discountValue ?? existing.discountValue,
          isInterState,
          paidAmount: currentPaid,
        });

        // Delete old items and recreate
        await tx.invoiceItem.deleteMany({ where: { invoiceId: id } });

        calcUpdate = {
          amount: calc.totalAmount,
          subtotal: calc.subtotal,
          discountType: calc.discountType,
          discountValue: calc.discountValue,
          discountAmount: calc.discountAmount,
          taxableAmount: calc.taxableAmount,
          cgstAmount: calc.cgstAmount,
          sgstAmount: calc.sgstAmount,
          igstAmount: calc.igstAmount,
          otherTaxAmount: calc.otherTaxAmount,
          roundOff: calc.roundOff,
          totalAmount: calc.totalAmount,
          paidAmount: currentPaid,
          balanceAmount: calc.balanceAmount,
          items: {
            create: calc.items.map((it, idx) => ({
              productId: it.productId || null,
              name: it.name,
              description: it.description || null,
              quantity: it.quantity,
              unit: it.unit || 'unit',
              unitPrice: it.unitPrice,
              discountType: it.discountType || null,
              discountValue: it.discountValue || 0,
              discountAmount: it.discountAmount,
              taxRate: it.taxRate,
              taxAmount: it.taxAmount,
              lineTotal: it.lineTotal,
              sortOrder: it.sortOrder ?? idx,
            })),
          },
        };
      }

      const updated = await tx.invoice.update({
        where: { id, tenantId },
        data: {
          ...(data.customerId !== undefined && {
            customerId: data.customerId || null,
          }),
          ...(data.companyId !== undefined && {
            companyId: data.companyId || null,
          }),
          ...(data.dealId !== undefined && { dealId: data.dealId || null }),
          ...(data.quotationId !== undefined && {
            quotationId: data.quotationId || null,
          }),
          ...(data.dueDate !== undefined && {
            dueDate: data.dueDate ? new Date(data.dueDate) : null,
          }),
          ...(data.invoiceDate !== undefined && {
            invoiceDate: data.invoiceDate
              ? new Date(data.invoiceDate)
              : undefined,
          }),
          ...(data.paymentTerms !== undefined && {
            paymentTerms: data.paymentTerms,
          }),
          ...(data.status && { status: data.status }),
          ...(data.notes !== undefined && { notes: data.notes }),
          ...(data.termsAndConditions !== undefined && {
            termsAndConditions: data.termsAndConditions,
          }),
          ...(data.customerBillingAddress !== undefined && {
            customerBillingAddress:
              data.customerBillingAddress as Prisma.InputJsonValue,
          }),
          ...calcUpdate,
        },
        include: {
          items: true,
          customer: true,
          company: true,
          payments: true,
        },
      });

      await tx.auditLog.create({
        data: {
          tenantId,
          userId,
          action: 'INVOICE_UPDATED',
          module: 'INVOICES',
          details: { invoiceId: id, invoiceNumber: existing.invoiceNumber },
        },
      });

      return updated;
    });
  }

  async getInvoices(
    tenantId: string,
    page = 1,
    limit = 20,
    options?: InvoiceListFilterOptions,
    userContext?: UserAuthContext,
  ) {
    await this.authorizeAction(userContext, 'crm:invoices:view');
    const scopeWhere: Prisma.InvoiceWhereInput = userContext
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

      const where = buildInvoiceListWhere(scopeWhere, options);
      const todayStart = new Date();
      todayStart.setHours(0, 0, 0, 0);

      const [invoices, total, currency, statsRows] = await Promise.all([
        tx.invoice.findMany({
          where,
          orderBy: { createdAt: 'desc' },
          skip,
          take: limit,
          select: INVOICE_LIST_SELECT,
        }),
        tx.invoice.count({ where }),
        this.getTenantCurrency(tenantId),
        fetchInvoiceListStats(
          tx,
          tenantId,
          scopeWhere,
          Boolean(userContext),
          todayStart,
        ),
      ]);

      const stats = formatInvoiceStatsSummary(statsRows[0], currency);

      return {
        stats,
        invoices: invoices.map((inv) => ({
          ...mapInvoiceRecordToDto(inv, currency),
          paymentsCount: inv.payments.length,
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

  async getInvoiceById(
    tenantId: string,
    id: string,
    userContext?: UserAuthContext,
  ) {
    await this.authorizeAction(userContext, 'crm:invoices:view');
    return this.prisma.withTenantContext({ tenantId }, async (tx) => {
      const invoice = await tx.invoice.findFirst({
        where: { id, tenantId },
        include: {
          items: { orderBy: { sortOrder: 'asc' } },
          customer: true,
          company: true,
          deal: true,
          quotation: true,
          payments: { orderBy: { paymentDate: 'desc' } },
          timelineEvents: { orderBy: { createdAt: 'desc' }, take: 20 },
        },
      });

      if (!invoice) return null;

      await this.authorizeAction(userContext, 'crm:invoices:view', invoice);

      const currency = invoice.currency || 'INR';
      const tot = toNumber(invoice.totalAmount || invoice.amount);
      const pd = toNumber(invoice.paidAmount);
      const bal = toNumber(invoice.balanceAmount) || tot - pd;
      const isOverdue = this.checkIsOverdue(
        invoice.dueDate,
        bal,
        invoice.status,
      );

      return {
        ...invoice,
        status:
          isOverdue &&
          invoice.status !== 'CANCELLED' &&
          invoice.status !== 'VOID'
            ? 'OVERDUE'
            : invoice.status,
        amount: tot,
        subtotal: toNumber(invoice.subtotal),
        discountValue: toNumber(invoice.discountValue),
        discountAmount: toNumber(invoice.discountAmount),
        taxableAmount: toNumber(invoice.taxableAmount),
        cgstAmount: toNumber(invoice.cgstAmount),
        sgstAmount: toNumber(invoice.sgstAmount),
        igstAmount: toNumber(invoice.igstAmount),
        otherTaxAmount: toNumber(invoice.otherTaxAmount),
        roundOff: toNumber(invoice.roundOff),
        totalAmount: tot,
        totalAmountFormatted: formatCurrency(tot, currency),
        paidAmount: pd,
        paidAmountFormatted: formatCurrency(pd, currency),
        balanceAmount: bal,
        balanceAmountFormatted: formatCurrency(bal, currency),
        items: invoice.items.map((it) => ({
          ...it,
          quantity: toNumber(it.quantity),
          unitPrice: toNumber(it.unitPrice),
          discountValue: toNumber(it.discountValue),
          discountAmount: toNumber(it.discountAmount),
          taxRate: toNumber(it.taxRate),
          taxAmount: toNumber(it.taxAmount),
          lineTotal: toNumber(it.lineTotal),
        })),
        payments: invoice.payments.map((p) => ({
          ...p,
          amount: toNumber(p.amount),
          amountFormatted: formatCurrency(
            toNumber(p.amount),
            p.currency || currency,
          ),
        })),
      };
    });
  }

  async generateInvoicePdf(
    tenantId: string,
    id: string,
    userContext?: UserAuthContext,
  ): Promise<string> {
    const invoice = await this.getInvoiceById(tenantId, id, userContext);
    if (!invoice) throw new NotFoundException('Invoice not found');

    const [settings, tenant] = await Promise.all([
      this.prisma.tenantInvoiceSettings.findUnique({ where: { tenantId } }),
      this.prisma.tenant.findUnique({ where: { id: tenantId } }),
    ]);

    const companyObj =
      invoice.company && typeof invoice.company === 'object'
        ? (invoice.company as { phone?: string | null })
        : undefined;
    const billingAddr =
      invoice.customerBillingAddress &&
      typeof invoice.customerBillingAddress === 'object' &&
      !Array.isArray(invoice.customerBillingAddress)
        ? (invoice.customerBillingAddress as Record<string, string | undefined>)
        : undefined;

    return this.pdfService.generateInvoiceHtml({
      invoiceNumber: invoice.invoiceNumber || invoice.id.slice(0, 8),
      invoiceDate: invoice.invoiceDate,
      dueDate: invoice.dueDate,
      status: invoice.status,
      currency: invoice.currency,
      paymentTerms: invoice.paymentTerms,
      companyName: settings?.legalName || tenant?.name || 'Company',
      companyAddress: settings?.billingAddress || tenant?.address,
      companyCity: settings?.city,
      companyState: settings?.state,
      companyPostalCode: settings?.postalCode,
      companyCountry: settings?.country,
      companyGstin: settings?.gstin || tenant?.taxId,
      companyPan: settings?.pan,
      companyLogo: tenant?.logo,
      bankName: settings?.bankName,
      accountNumber: settings?.accountNumber,
      ifscCode: settings?.ifscCode,
      accountHolderName: settings?.accountHolderName,
      upiId: settings?.upiId,
      customerName: invoice.customer?.name,
      customerCompany: invoice.company?.name || invoice.customer?.company,
      customerEmail: invoice.customer?.email,
      customerPhone: companyObj?.phone || null,
      customerAddress: billingAddr?.address,
      customerCity: billingAddr?.city,
      customerState: billingAddr?.state,
      customerPostalCode: billingAddr?.postalCode,
      customerGstin: billingAddr?.gstin,
      customerPan: billingAddr?.pan,
      items: invoice.items,
      subtotal: invoice.subtotal,
      discountAmount: invoice.discountAmount,
      taxableAmount: invoice.taxableAmount,
      cgstAmount: invoice.cgstAmount,
      sgstAmount: invoice.sgstAmount,
      igstAmount: invoice.igstAmount,
      otherTaxAmount: invoice.otherTaxAmount,
      roundOff: invoice.roundOff,
      totalAmount: invoice.totalAmount,
      paidAmount: invoice.paidAmount,
      balanceAmount: invoice.balanceAmount,
      notes: invoice.notes,
      termsAndConditions: invoice.termsAndConditions,
    });
  }

  async sendInvoice(
    tenantId: string,
    id: string,
    userId: string,
    dto?: SendInvoiceEmailDto,
    userContext?: UserAuthContext,
  ) {
    const invoice = await this.getInvoiceById(tenantId, id, userContext);
    if (!invoice) throw new NotFoundException('Invoice not found');
    return this.emailService.sendInvoiceEmail(tenantId, id, userId, dto);
  }

  async deleteInvoice(
    tenantId: string,
    id: string,
    userId: string,
    userContext?: UserAuthContext,
  ) {
    return this.prisma.withTenantContext({ tenantId }, async (tx) => {
      const invoice = await tx.invoice.findFirst({
        where: { id, tenantId },
        include: { payments: true },
      });

      if (!invoice) throw new NotFoundException('Invoice not found');

      await this.authorizeAction(userContext, 'crm:invoices:delete', invoice);

      if (invoice.payments.length > 0) {
        throw new BadRequestException(
          'Cannot delete an invoice with recorded payments. Please void or cancel the invoice instead to maintain financial audit integrity.',
        );
      }

      await tx.invoice.delete({ where: { id, tenantId } });

      await tx.auditLog.create({
        data: {
          tenantId,
          userId,
          action: 'INVOICE_DELETED',
          module: 'INVOICES',
          details: {
            invoiceId: id,
            invoiceNumber: invoice.invoiceNumber,
            amount: toNumber(invoice.totalAmount || invoice.amount),
          },
        },
      });

      return { id };
    });
  }

  async updateInvoiceStatus(
    tenantId: string,
    id: string,
    status: string,
    userId: string,
    userContext?: UserAuthContext,
  ) {
    return this.prisma.withTenantContext({ tenantId }, async (tx) => {
      const invoice = await tx.invoice.findFirst({
        where: { id, tenantId },
      });
      if (!invoice) throw new NotFoundException('Invoice not found');
      await this.authorizeAction(userContext, 'crm:invoices:edit', invoice);

      const upper = status.toUpperCase();
      const validStatuses = [
        'DRAFT',
        'SENT',
        'VIEWED',
        'PARTIALLY_PAID',
        'PAID',
        'OVERDUE',
        'CANCELLED',
        'VOID',
        'REFUNDED',
      ];
      if (!validStatuses.includes(upper)) {
        throw new BadRequestException(
          `Invalid invoice status '${status}'. Must be one of: ${validStatuses.join(', ')}`,
        );
      }

      if (invoice.status === 'PAID' && upper === 'DRAFT') {
        throw new BadRequestException('Cannot revert a PAID invoice to DRAFT.');
      }

      const updated = await tx.invoice.update({
        where: { id, tenantId },
        data: {
          status: upper,
          ...(upper === 'CANCELLED' && { cancelledAt: new Date() }),
          ...(upper === 'PAID' && !invoice.paidAt && { paidAt: new Date() }),
          ...(upper === 'VIEWED' &&
            !invoice.viewedAt && { viewedAt: new Date() }),
        },
      });

      await tx.timelineEvent.create({
        data: {
          tenantId,
          userId,
          action: 'INVOICE_STATUS_CHANGED',
          description: `Invoice ${invoice.invoiceNumber || id.slice(0, 8)} status changed from ${invoice.status} to ${upper}`,
          invoiceId: id,
          customerId: invoice.customerId,
          companyId: invoice.companyId,
          dealId: invoice.dealId,
          metadata: { previousStatus: invoice.status, newStatus: upper },
        },
      });

      return updated;
    });
  }
}
