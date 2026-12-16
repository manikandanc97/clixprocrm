import { Logger } from '@nestjs/common';
import {
  CANONICAL_PLANS,
  getPlanDefinition,
  normalizePlanId,
} from '../../common/plans/plan-definitions.constant';
import {
  formatCurrency,
  toNumber,
} from '../../common/utils/crm-formatters.util';
import { roundTo2 } from '../../finance/utils/invoice-calculation.util';
import { PrismaService } from '../../prisma/prisma.service';

export interface PlatformBillingConfigSnapshot {
  currency?: string | null;
  taxRate?: unknown;
  invoicePrefix?: string | null;
}

/**
 * Synchronizes missing PlatformSubscription (and initial paid PlatformInvoice)
 * records for up to 100 tenants on overview read.
 * Preserved from existing write-on-read behavior; moving this to an async
 * background job requires a separate product/architecture decision.
 */
export async function syncMissingTenantSubscriptionsHelper(params: {
  prisma: PrismaService;
  logger: Logger;
  getBillingConfig: () => Promise<PlatformBillingConfigSnapshot>;
}): Promise<void> {
  const { prisma, logger, getBillingConfig } = params;
  try {
    const tenantsWithoutSub = await prisma.tenant.findMany({
      where: {
        platformSubscriptions: {
          none: {},
        },
      },
      take: 100,
    });

    if (!tenantsWithoutSub || tenantsWithoutSub.length === 0) return;

    const config = await getBillingConfig();
    const currency = config.currency || 'INR';
    const taxRate = toNumber(config.taxRate || 18.0);

    for (const tenant of tenantsWithoutSub) {
      try {
        const normPlan = normalizePlanId(tenant.plan || 'free');
        const planDef = getPlanDefinition(normPlan);
        const billingCycle =
          (tenant.billingCycle as 'monthly' | 'annual') || 'monthly';
        const seats =
          normPlan === 'enterprise'
            ? 10
            : normPlan === 'pro'
              ? 5
              : normPlan === 'starter'
                ? 3
                : 1;
        const unitPrice =
          billingCycle === 'annual' ? planDef.annualPriceNum : planDef.priceNum;
        const subtotal = roundTo2(unitPrice * seats);
        const taxAmount = roundTo2(subtotal * (taxRate / 100));
        const totalAmount = roundTo2(subtotal + taxAmount);

        const now = new Date();
        const periodEnd =
          tenant.currentPeriodEnd ||
          new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000);

        const sub = await prisma.platformSubscription.create({
          data: {
            tenantId: tenant.id,
            planId: normPlan,
            billingCycle,
            seats,
            status: tenant.subscriptionStatus || 'ACTIVE',
            unitPrice,
            recurringAmount: subtotal,
            currency,
            currentPeriodStart: tenant.createdAt || now,
            currentPeriodEnd: periodEnd,
          },
        });

        if (subtotal > 0) {
          const prefix = config.invoicePrefix || 'CP-INV';
          const year = new Date().getFullYear();
          const count = await prisma.platformInvoice.count();
          const invoiceNumber = `${prefix}-${year}-${String(count + 1).padStart(6, '0')}`;

          await prisma.platformInvoice.create({
            data: {
              tenantId: tenant.id,
              subscriptionId: sub.id,
              invoiceNumber,
              planName: planDef.name,
              billingCycle,
              seats,
              invoiceDate: now,
              dueDate: new Date(now.getTime() + 15 * 24 * 60 * 60 * 1000),
              currency,
              subtotal,
              discountAmount: 0,
              taxRate,
              taxAmount,
              totalAmount,
              paidAmount: totalAmount,
              status: 'PAID',
              paymentStatus: 'PAID',
              paidAt: now,
              items: {
                create: [
                  {
                    description: `${planDef.name} Plan Subscription (${seats} seats)`,
                    quantity: seats,
                    unitPrice,
                    taxAmount,
                    totalAmount,
                  },
                ],
              },
            },
          });
        }
      } catch (subErr) {
        logger.warn(
          `Failed to auto-sync subscription for tenant ${tenant.id}: ${subErr}`,
        );
      }
    }
  } catch (err) {
    logger.warn(`Error in syncMissingTenantSubscriptions: ${err}`);
  }
}

export async function getPlatformBillingOverviewHelper<
  TConfig extends PlatformBillingConfigSnapshot,
>(params: {
  prisma: PrismaService;
  logger: Logger;
  getBillingConfig: () => Promise<TConfig>;
}) {
  const { prisma, logger, getBillingConfig } = params;
  await syncMissingTenantSubscriptionsHelper({
    prisma,
    logger,
    getBillingConfig,
  });

  const [subscriptions, invoices, _payments, refunds, allTenants, config, dbPlans] =
    await Promise.all([
      prisma.platformSubscription.findMany({
        include: { tenant: { select: { id: true, name: true, plan: true } } },
      }),
      prisma.platformInvoice.findMany({
        select: {
          id: true,
          totalAmount: true,
          paidAmount: true,
          status: true,
          paymentStatus: true,
          dueDate: true,
          invoiceDate: true,
        },
      }),
      prisma.platformPayment.findMany({
        where: { status: 'SUCCESS' },
        select: { amount: true, paymentDate: true },
      }),
      prisma.platformRefund.findMany({
        where: { status: 'COMPLETED' },
        select: { amount: true },
      }),
      prisma.tenant.findMany({
        select: {
          id: true,
          name: true,
          slug: true,
          plan: true,
          status: true,
          subscriptionStatus: true,
        },
      }),
      getBillingConfig(),
      prisma.plan
        .findMany({
          where: { status: 'ACTIVE', isActive: true },
          orderBy: [{ sortOrder: 'asc' }, { priceNum: 'asc' }],
        })
        .catch(() => []),
    ]);

  const customerTenants = allTenants.filter(
    (t) =>
      t.slug !== 'clixpro-platform' &&
      (t as { isPlatformTenant?: boolean }).isPlatformTenant !== true &&
      (t as { type?: string }).type !== 'PLATFORM',
  );

  const currency = config.currency || 'INR';
  const tenantsCount = customerTenants.length;

  let monthlyMRR = 0;
  const activePlanDefs =
    dbPlans.length > 0
      ? dbPlans.map((p) => ({ id: p.id.toLowerCase(), name: p.name }))
      : Object.values(CANONICAL_PLANS).map((p) => ({
          id: p.id.toLowerCase(),
          name: p.name,
        }));

  const planDistMap: Record<
    string,
    { count: number; name: string; revenue: number; percentage: number }
  > = {};
  for (const pDef of activePlanDefs) {
    planDistMap[pDef.id] = {
      count: 0,
      name: pDef.name,
      revenue: 0,
      percentage: 0,
    };
  }
  if (!planDistMap['free']) {
    planDistMap['free'] = {
      count: 0,
      name: 'Free',
      revenue: 0,
      percentage: 0,
    };
  }

  const subByTenantMap = new Map<string, (typeof subscriptions)[0]>();
  for (const sub of subscriptions) {
    if (!subByTenantMap.has(sub.tenantId)) {
      subByTenantMap.set(sub.tenantId, sub);
    }
  }

  let paidSubscriptionsCount = 0;
  for (const tenant of customerTenants) {
    const sub = subByTenantMap.get(tenant.id);
    const rawPlan = sub?.planId || tenant.plan || 'free';
    const pId = normalizePlanId(rawPlan);
    const recAmt = toNumber(sub?.recurringAmount);
    const isPaidTier = pId !== 'free';
    const isSubActive =
      (sub?.status || tenant.subscriptionStatus || 'ACTIVE').toUpperCase() ===
        'ACTIVE' || (sub?.status || '').toUpperCase() === 'TRIALING';

    if (
      isSubActive &&
      isPaidTier &&
      (recAmt > 0 || CANONICAL_PLANS[pId]?.priceNum > 0)
    ) {
      const canonicalPrice =
        recAmt > 0 ? recAmt : CANONICAL_PLANS[pId]?.priceNum || 0;
      const mVal =
        sub?.billingCycle === 'annual' ? canonicalPrice / 12 : canonicalPrice;
      monthlyMRR += mVal;
      paidSubscriptionsCount += 1;
    }

    if (!planDistMap[pId]) {
      const pName =
        pId === 'enterprise'
          ? 'Enterprise'
          : pId === 'business'
            ? 'Business'
            : CANONICAL_PLANS[pId]?.name ||
              pId.charAt(0).toUpperCase() + pId.slice(1);
      planDistMap[pId] = { count: 0, name: pName, revenue: 0, percentage: 0 };
    }
    planDistMap[pId].count += 1;
    planDistMap[pId].revenue += isPaidTier
      ? recAmt > 0
        ? recAmt
        : CANONICAL_PLANS[pId]?.priceNum || 0
      : 0;
  }

  const totalWorkspaceBase = tenantsCount || 1;
  for (const key of Object.keys(planDistMap)) {
    planDistMap[key].percentage = Math.round(
      (planDistMap[key].count / totalWorkspaceBase) * 100,
    );
  }

  const projectedARR = monthlyMRR * 12;

  let totalRevenue = 0;
  let paidRevenue = 0;
  let pendingRevenue = 0;
  let overdueRevenue = 0;
  let pendingInvoicesCount = 0;

  const now = new Date();
  now.setHours(0, 0, 0, 0);

  for (const inv of invoices) {
    const tot = toNumber(inv.totalAmount);
    const pd = toNumber(inv.paidAmount);
    const bal = Math.max(0, tot - pd);

    totalRevenue += tot;
    paidRevenue += pd;

    const isOverdue =
      inv.dueDate &&
      new Date(inv.dueDate) < now &&
      bal > 0 &&
      inv.status !== 'PAID' &&
      inv.status !== 'CANCELLED' &&
      inv.status !== 'VOID';

    if (isOverdue) {
      overdueRevenue += bal;
      pendingInvoicesCount += 1;
    } else if (
      bal > 0 &&
      inv.status !== 'CANCELLED' &&
      inv.status !== 'VOID'
    ) {
      pendingRevenue += bal;
      pendingInvoicesCount += 1;
    }
  }

  const totalRefunds = refunds.reduce((s, r) => s + toNumber(r.amount), 0);

  const monthlyTrend: Array<{
    month: string;
    revenue: number;
    projected: number;
    invoicesCount: number;
  }> = [];
  for (let i = 5; i >= 0; i--) {
    const d = new Date();
    d.setMonth(d.getMonth() - i);
    const yr = d.getFullYear();
    const mo = d.getMonth();
    const mLabel = d.toLocaleString('en-US', { month: 'short' });

    const mInvoices = invoices.filter((inv) => {
      const idate = new Date(inv.invoiceDate);
      return idate.getFullYear() === yr && idate.getMonth() === mo;
    });

    const mRev = mInvoices.reduce(
      (s, inv) =>
        s +
        toNumber(
          inv.paidAmount || (inv.paymentStatus === 'PAID' ? inv.totalAmount : 0),
        ),
      0,
    );
    monthlyTrend.push({
      month: mLabel,
      revenue: roundTo2(mRev),
      projected: roundTo2(monthlyMRR),
      invoicesCount: mInvoices.length,
    });
  }

  return {
    kpis: {
      mrr: roundTo2(monthlyMRR),
      mrrFormatted: formatCurrency(roundTo2(monthlyMRR), currency),
      arr: roundTo2(projectedARR),
      arrFormatted: formatCurrency(roundTo2(projectedARR), currency),
      totalRevenue: roundTo2(totalRevenue),
      totalRevenueFormatted: formatCurrency(roundTo2(totalRevenue), currency),
      paidRevenue: roundTo2(paidRevenue),
      paidRevenueFormatted: formatCurrency(roundTo2(paidRevenue), currency),
      pendingRevenue: roundTo2(pendingRevenue + overdueRevenue),
      pendingRevenueFormatted: formatCurrency(
        roundTo2(pendingRevenue + overdueRevenue),
        currency,
      ),
      pendingInvoicesCount,
      overdueRevenue: roundTo2(overdueRevenue),
      overdueRevenueFormatted: formatCurrency(
        roundTo2(overdueRevenue),
        currency,
      ),
      totalRefunds: roundTo2(totalRefunds),
      totalRefundsFormatted: formatCurrency(roundTo2(totalRefunds), currency),
      paidSubscriptions: paidSubscriptionsCount,
      activeSubscriptions: paidSubscriptionsCount,
      totalSubscriptions: subByTenantMap.size || tenantsCount,
      totalOrganizations: tenantsCount,
    },
    planDistribution: Object.values(planDistMap),
    monthlyTrend,
    config,
  };
}
