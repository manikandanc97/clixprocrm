import { NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';

export interface InvoiceTenantRelationInput {
  customerId?: string | null;
  companyId?: string | null;
  dealId?: string | null;
  quotationId?: string | null;
  productIds?: Array<string | null | undefined>;
}

/**
 * Validate that all referenced foreign records belong to the authoritative tenant
 * inside the active transaction client.
 */
export async function assertRelatedRecordsBelongToTenant(
  tx: Prisma.TransactionClient,
  tenantId: string,
  relations: InvoiceTenantRelationInput,
): Promise<void> {
  const productIds = Array.from(
    new Set((relations.productIds || []).filter((id): id is string => !!id)),
  );

  const [customer, company, deal, quotation, products] = await Promise.all([
    relations.customerId
      ? tx.customer.findFirst({
          where: { id: relations.customerId, tenantId },
          select: { id: true },
        })
      : null,
    relations.companyId
      ? tx.company.findFirst({
          where: { id: relations.companyId, tenantId },
          select: { id: true },
        })
      : null,
    relations.dealId
      ? tx.deal.findFirst({
          where: { id: relations.dealId, tenantId },
          select: { id: true },
        })
      : null,
    relations.quotationId
      ? tx.quotation.findFirst({
          where: { id: relations.quotationId, tenantId },
          select: { id: true },
        })
      : null,
    productIds.length
      ? tx.product.findMany({
          where: { id: { in: productIds }, tenantId },
          select: { id: true },
        })
      : [],
  ]);

  const invalidRelation =
    (relations.customerId && !customer) ||
    (relations.companyId && !company) ||
    (relations.dealId && !deal) ||
    (relations.quotationId && !quotation) ||
    products.length !== productIds.length;

  if (invalidRelation) {
    throw new NotFoundException(
      'Related record not found in organization or access denied',
    );
  }
}

/**
 * Concurrency-safe sequential invoice number allocation with organization prefix.
 * Atomically increments the per-tenant invoice counter inside the caller's transaction.
 */
export async function allocateInvoiceNumber(
  tenantId: string,
  tx: Prisma.TransactionClient,
  prefixOverride?: string,
): Promise<string> {
  let prefix = prefixOverride?.trim();
  if (!prefix) {
    const settings = await tx.tenantInvoiceSettings.findUnique({
      where: { tenantId },
      select: { invoicePrefix: true },
    });
    prefix = settings?.invoicePrefix?.trim() || 'INV';
  }

  const year = new Date().getFullYear();

  const result = await tx.$queryRaw<Array<{ current: number }>>`
    INSERT INTO "InvoiceCounter" ("id", "tenantId", "current")
    VALUES (gen_random_uuid()::text, ${tenantId}, 1)
    ON CONFLICT ("tenantId")
    DO UPDATE SET "current" = "InvoiceCounter"."current" + 1
    RETURNING "current"
  `;

  const seq = result[0].current;
  return `${prefix}-${year}-${String(seq).padStart(6, '0')}`;
}
