import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import {
  RecordAccessContext,
  UserAuthContext,
} from '../../auth/authorization/authorization-types';
import { AuthorizationService } from '../../auth/authorization/authorization.service';
import { EncryptionService } from '../../common/encryption/encryption.service';
import { StorageService } from '../../common/services/storage.service';
import {
  formatCurrency,
  formatDate,
  toNumber,
} from '../../common/utils/crm-formatters.util';
import { getCachedTenantCurrency } from '../../common/utils/tenant-cache.util';
import { invalidateDashboardCache } from '../../insights/services/dashboard.service';
import { PrismaService } from '../../prisma/prisma.service';
import { CreateQuotationDto } from '../dto/create-quotation.dto';
import { UpdateQuotationStatusDto } from '../dto/update-quotation.dto';

@Injectable()
export class QuotationsService {
  constructor(
    private prisma: PrismaService,
    private readonly enc: EncryptionService,
    @Optional() private readonly authService?: AuthorizationService,
    @Optional() private readonly storageService?: StorageService,
  ) {}

  private requireAuthService(userContext?: UserAuthContext): void {
    if (userContext && !this.authService) {
      throw new ForbiddenException('Authorization service unavailable');
    }
  }

  private toRecordContext(quotation: {
    id: string;
    tenantId: string;
    assignedToId?: string | null;
    teamId?: string | null;
    branchId?: string | null;
  }): RecordAccessContext {
    return {
      id: quotation.id,
      tenantId: quotation.tenantId,
      assignedToId: quotation.assignedToId ?? null,
      teamId: quotation.teamId ?? null,
      branchId: quotation.branchId ?? null,
      resourceType: 'quotation',
    };
  }

  private async authorizeAction(
    userContext: UserAuthContext | undefined,
    permission: string,
    quotation?: {
      id: string;
      tenantId: string;
      assignedToId?: string | null;
      teamId?: string | null;
      branchId?: string | null;
    },
  ): Promise<void> {
    if (!userContext) return;
    this.requireAuthService(userContext);
    await this.authService!.authorize(
      userContext,
      permission,
      quotation ? this.toRecordContext(quotation) : undefined,
    );
  }

  private async validateRelatedRecords(
    tx: Prisma.TransactionClient,
    tenantId: string,
    data: Partial<CreateQuotationDto> & {
      customerId?: string;
      dealId?: string;
      assignedToId?: string;
      teamId?: string;
      branchId?: string;
    },
    userContext?: UserAuthContext,
  ): Promise<void> {
    if (data.leadId) {
      const lead = await tx.lead.findFirst({
        where: { id: data.leadId, tenantId, deletedAt: null },
        select: {
          id: true,
          tenantId: true,
          assignedToId: true,
          createdById: true,
          teamId: true,
          branchId: true,
        },
      });
      if (!lead) {
        throw new NotFoundException('Lead not found');
      }
      if (userContext) {
        this.requireAuthService(userContext);
        await this.authService!.authorize(userContext, 'crm:leads:view', {
          ...lead,
          resourceType: 'lead',
        });
      }
    }

    if (data.customerId) {
      const customer = await tx.customer.findFirst({
        where: { id: data.customerId, tenantId, deletedAt: null },
        select: {
          id: true,
          tenantId: true,
          assignedToId: true,
        },
      });
      if (!customer) {
        throw new NotFoundException('Customer not found');
      }
      if (userContext) {
        this.requireAuthService(userContext);
        await this.authService!.authorize(userContext, 'crm:customers:view', {
          ...customer,
          resourceType: 'customer',
        });
      }
    }

    if (data.dealId) {
      const deal = await tx.deal.findFirst({
        where: { id: data.dealId, tenantId, deletedAt: null },
        select: {
          id: true,
          tenantId: true,
          ownerId: true,
        },
      });
      if (!deal) {
        throw new NotFoundException('Deal not found');
      }
      if (userContext) {
        this.requireAuthService(userContext);
        await this.authService!.authorize(userContext, 'crm:deals:view', {
          ...deal,
          resourceType: 'deal',
        });
      }
    }

    if (data.assignedToId) {
      const member = await tx.tenantUser.findFirst({
        where: { tenantId, userId: data.assignedToId, status: 'ACTIVE' },
        select: { id: true },
      });
      if (!member) {
        throw new ForbiddenException(
          'Assigned user is not an active member of this tenant',
        );
      }
    }

    if (data.teamId) {
      const team = await tx.team.findFirst({
        where: { id: data.teamId, tenantId },
        select: { id: true },
      });
      if (!team) {
        throw new BadRequestException('Team not found in this tenant');
      }
    }
  }

  private async getTenantCurrency(tenantId: string): Promise<string> {
    return getCachedTenantCurrency(this.prisma, tenantId);
  }

  private async generateQuoteNumber(
    tenantId: string,
    tx: Prisma.TransactionClient,
  ): Promise<string> {
    const last = await tx.quotation.findFirst({
      where: { tenantId, quoteNumber: { startsWith: 'QT-' } },
      orderBy: { createdAt: 'desc' },
      select: { quoteNumber: true },
    });
    const lastSeq = last?.quoteNumber
      ? parseInt(last.quoteNumber.replace('QT-', ''), 10)
      : 0;
    const nextSeq = (isNaN(lastSeq) ? 0 : lastSeq) + 1;
    return `QT-${String(nextSeq).padStart(4, '0')}`;
  }

  async createQuotation(
    tenantId: string,
    data: CreateQuotationDto,
    userContext?: UserAuthContext,
  ) {
    await this.authorizeAction(userContext, 'crm:quotations:create');

    const result = await this.prisma.withTenantContext(
      { tenantId },
      async (tx) => {
        await this.validateRelatedRecords(tx, tenantId, data, userContext);

        const extData = data as CreateQuotationDto & {
          assignedToId?: string;
          branchId?: string;
          customerId?: string;
          dealId?: string;
          teamId?: string;
        };
        const quoteNumber =
          data.quoteNumber || (await this.generateQuoteNumber(tenantId, tx));
        const assignedToId =
          extData.assignedToId ?? userContext?.userId ?? undefined;
        const branchId = extData.branchId ?? userContext?.branchId ?? undefined;

        const quotation = await tx.quotation.create({
          data: {
            tenantId,
            leadId: data.leadId,
            ...(extData.customerId ? { customerId: extData.customerId } : {}),
            ...(extData.dealId ? { dealId: extData.dealId } : {}),
            ...(assignedToId ? { assignedToId } : {}),
            ...(extData.teamId ? { teamId: extData.teamId } : {}),
            ...(branchId ? { branchId } : {}),
            quoteNumber,
            client: this.enc.encrypt(data.client)!, // Encrypt client name
            amount: data.amount || 0,
            status: data.status || 'DRAFT',
            validTill: data.validTill ? new Date(data.validTill) : null,
            items: data.items || [],
            notes: this.enc.encrypt(data.notes || ''), // Encrypt notes
            discount: data.discount || 0,
            tax: data.tax || 0,
          },
        });
        return {
          ...quotation,
          client: this.enc.decrypt(quotation.client),
          notes: this.enc.decrypt(quotation.notes),
        };
      },
    );

    await invalidateDashboardCache(tenantId);
    return result;
  }

  async updateQuotation(
    tenantId: string,
    id: string,
    data: Partial<CreateQuotationDto>,
    userContext?: UserAuthContext,
  ) {
    const result = await this.prisma.withTenantContext(
      { tenantId },
      async (tx) => {
        const existing = await tx.quotation.findFirst({
          where: { id, tenantId, deletedAt: null },
        });
        if (!existing) throw new NotFoundException('Quotation not found');

        await this.authorizeAction(
          userContext,
          'crm:quotations:edit',
          existing,
        );
        await this.validateRelatedRecords(tx, tenantId, data, userContext);

        const extData = data as Partial<CreateQuotationDto> & {
          customerId?: string;
          dealId?: string;
          assignedToId?: string;
          teamId?: string | null;
          branchId?: string | null;
        };

        return tx.quotation.update({
          where: { id },
          data: {
            ...(data.client && {
              client: this.enc.encrypt(data.client) ?? data.client,
            }),
            ...(data.leadId && { lead: { connect: { id: data.leadId } } }),
            ...(extData.customerId && {
              customer: { connect: { id: extData.customerId } },
            }),
            ...(extData.dealId && {
              deal: { connect: { id: extData.dealId } },
            }),
            ...(extData.assignedToId && {
              assignedTo: { connect: { id: extData.assignedToId } },
            }),
            ...(extData.teamId !== undefined && {
              teamId: extData.teamId,
            }),
            ...(extData.branchId !== undefined && {
              branchId: extData.branchId,
            }),
            ...(data.amount !== undefined && { amount: data.amount }),
            ...(data.status && { status: data.status }),
            ...(data.validTill !== undefined && {
              validTill: data.validTill ? new Date(data.validTill) : null,
            }),
            ...(data.quoteNumber && { quoteNumber: data.quoteNumber }),
            ...(data.items !== undefined && { items: data.items }),
            ...(data.notes !== undefined && {
              notes: this.enc.encrypt(data.notes),
            }),
            ...(data.discount !== undefined && { discount: data.discount }),
            ...(data.tax !== undefined && { tax: data.tax }),
          },
        });
      },
    );

    await invalidateDashboardCache(tenantId);
    return result;
  }

  async deleteQuotation(
    tenantId: string,
    id: string,
    userContext?: UserAuthContext,
  ) {
    const result = await this.prisma.withTenantContext(
      { tenantId },
      async (tx) => {
        const existing = await tx.quotation.findFirst({
          where: { id, tenantId, deletedAt: null },
        });
        if (!existing) throw new NotFoundException('Quotation not found');

        await this.authorizeAction(
          userContext,
          'crm:quotations:delete',
          existing,
        );

        return tx.quotation.update({
          where: { id },
          data: { deletedAt: new Date() },
        });
      },
    );

    await invalidateDashboardCache(tenantId);
    return result;
  }

  async updateQuotationStatus(
    tenantId: string,
    id: string,
    data: UpdateQuotationStatusDto,
    userContext?: UserAuthContext,
  ) {
    const result = await this.prisma.withTenantContext(
      { tenantId },
      async (tx) => {
        const quotation = await tx.quotation.findFirst({
          where: { id, tenantId, deletedAt: null },
        });
        if (!quotation) throw new NotFoundException('Quotation not found');

        await this.authorizeAction(
          userContext,
          'crm:quotations:edit',
          quotation,
        );

        return tx.quotation.update({
          where: { id },
          data: { status: data.status },
        });
      },
    );

    await invalidateDashboardCache(tenantId);
    return result;
  }

  async getQuotationById(
    tenantId: string,
    id: string,
    userContext?: UserAuthContext,
  ) {
    await this.authorizeAction(userContext, 'crm:quotations:view');

    return this.prisma.withTenantContext({ tenantId }, async (tx) => {
      const [q, currency] = await Promise.all([
        tx.quotation.findFirst({
          where: { id, tenantId, deletedAt: null },
          include: {
            lead: {
              select: {
                id: true,
                name: true,
                company: true,
                email: true,
                phone: true,
              },
            },
          },
        }),
        this.getTenantCurrency(tenantId),
      ]);

      if (!q) {
        throw new NotFoundException('Quotation not found');
      }

      await this.authorizeAction(userContext, 'crm:quotations:view', q);

      return {
        id: q.id,
        quoteId: q.quoteNumber,
        client: this.enc.decrypt(q.client),
        leadId: q.leadId,
        leadName: q.lead?.name
          ? this.enc.decrypt(q.lead.name)
          : this.enc.decrypt(q.client),
        leadDetails: q.lead
          ? {
              name: this.enc.decrypt(q.lead.name),
              email: this.enc.decrypt(q.lead.email),
              phone: this.enc.decrypt(q.lead.phone),
              company: this.enc.decrypt(q.lead.company),
            }
          : undefined,
        amount: formatCurrency(toNumber(q.amount), currency),
        amountValue: toNumber(q.amount),
        status: q.status,
        validTill: formatDate(q.validTill || new Date()),
        validTillValue: q.validTill
          ? new Date(q.validTill).toISOString()
          : null,
        items: q.items,
        notes: this.enc.decrypt(q.notes),
        discount: toNumber(q.discount),
        tax: toNumber(q.tax),
      };
    });
  }

  async getAuthorizedDocumentStream(
    tenantId: string,
    quotationId: string,
    storagePath: string,
    userContext?: UserAuthContext,
  ): Promise<{ buffer: Buffer; fileName: string }> {
    if (!this.storageService) {
      throw new ForbiddenException('Document storage service unavailable');
    }

    await this.authorizeAction(userContext, 'crm:quotations:view');

    const quotation = await this.prisma.withTenantContext(
      { tenantId },
      async (tx) =>
        tx.quotation.findFirst({
          where: { id: quotationId, tenantId, deletedAt: null },
        }),
    );

    if (!quotation) {
      throw new NotFoundException('Quotation not found');
    }

    await this.authorizeAction(userContext, 'crm:quotations:view', quotation);

    return this.storageService.downloadPrivateDocument(
      tenantId,
      storagePath,
      `quotations/${quotationId}`,
    );
  }

  async getAuthorizedDocumentSignedUrl(
    tenantId: string,
    quotationId: string,
    storagePath: string,
    userContext?: UserAuthContext,
    expiresInSeconds = 300,
  ): Promise<string> {
    if (!this.storageService) {
      throw new ForbiddenException('Document storage service unavailable');
    }

    await this.authorizeAction(userContext, 'crm:quotations:view');

    const quotation = await this.prisma.withTenantContext(
      { tenantId },
      async (tx) =>
        tx.quotation.findFirst({
          where: { id: quotationId, tenantId, deletedAt: null },
        }),
    );

    if (!quotation) {
      throw new NotFoundException('Quotation not found');
    }

    await this.authorizeAction(userContext, 'crm:quotations:view', quotation);

    return this.storageService.createPrivateDocumentSignedUrl(
      tenantId,
      storagePath,
      expiresInSeconds,
      `quotations/${quotationId}`,
    );
  }

  async getQuotations(
    tenantId: string,
    page = 1,
    limit = 10,
    search = '',
    userContext?: UserAuthContext,
  ) {
    await this.authorizeAction(userContext, 'crm:quotations:view');

    const scopeWhere: Prisma.QuotationWhereInput = userContext
      ? await this.authService!.buildScopeWhereClause(
          userContext,
          'crm:quotations:view',
          'quotation',
        )
      : { tenantId, deletedAt: null };

    return this.prisma.withTenantContext({ tenantId }, async (tx) => {
      page = Math.max(1, page);
      limit = Math.max(1, Math.min(limit, 500));
      const skip = (page - 1) * limit;
      const where: Prisma.QuotationWhereInput = { ...scopeWhere };

      if (search) {
        where.AND = [
          {
            OR: [
              { quoteNumber: { contains: search, mode: 'insensitive' } },
              { client: { contains: search, mode: 'insensitive' } },
            ],
          },
        ];
      }

      const [quotations, total, currency] = await Promise.all([
        tx.quotation.findMany({
          where,
          include: {
            lead: {
              select: {
                id: true,
                name: true,
                company: true,
                email: true,
                phone: true,
              },
            },
          },
          orderBy: { createdAt: 'desc' },
          skip,
          take: limit,
        }),
        tx.quotation.count({ where }),
        this.getTenantCurrency(tenantId),
      ]);

      // Automatic Expiry behavior
      const now = new Date();
      const expiredIds: string[] = [];
      quotations.forEach((q) => {
        if (
          (q.status === 'DRAFT' || q.status === 'SENT') &&
          q.validTill &&
          q.validTill < now
        ) {
          q.status = 'EXPIRED';
          expiredIds.push(q.id);
        }
      });

      if (expiredIds.length > 0) {
        await tx.quotation.updateMany({
          where: { id: { in: expiredIds }, tenantId },
          data: { status: 'EXPIRED' },
        });
      }

      // Stats from scoped dataset
      const allStats = await tx.quotation.groupBy({
        by: ['status'],
        where: scopeWhere,
        _count: { id: true },
        _sum: { amount: true },
      });

      const totalCount = allStats.reduce((s, r) => s + r._count.id, 0);
      const totalValue = allStats.reduce(
        (s, r) => s + toNumber(r._sum.amount),
        0,
      );
      const sentCount =
        allStats.find((r) => r.status === 'SENT')?._count.id ?? 0;
      const acceptedCount =
        allStats.find((r) => r.status === 'APPROVED')?._count.id ?? 0;

      return {
        stats: [
          { title: 'Total Quotations', value: totalCount.toString() },
          {
            title: 'Total Quote Value',
            value: formatCurrency(totalValue, currency),
            valueAmount: totalValue,
          },
          { title: 'Sent Quotes', value: sentCount.toString() },
          { title: 'Accepted Quotes', value: acceptedCount.toString() },
        ],
        quotations: quotations.map((q) => ({
          id: q.id,
          quoteId: q.quoteNumber,
          client: this.enc.decrypt(q.client),
          leadId: q.leadId,
          leadName: q.lead?.name
            ? this.enc.decrypt(q.lead.name)
            : this.enc.decrypt(q.client),
          leadDetails: q.lead
            ? {
                name: this.enc.decrypt(q.lead.name),
                email: this.enc.decrypt(q.lead.email),
                phone: this.enc.decrypt(q.lead.phone),
                company: this.enc.decrypt(q.lead.company),
              }
            : undefined,
          amount: formatCurrency(toNumber(q.amount), currency),
          amountValue: toNumber(q.amount),
          status: q.status,
          validTill: formatDate(q.validTill || new Date()),
          validTillValue: q.validTill
            ? new Date(q.validTill).toISOString()
            : null,
          items: q.items,
          notes: this.enc.decrypt(q.notes),
          discount: toNumber(q.discount),
          tax: toNumber(q.tax),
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
}
