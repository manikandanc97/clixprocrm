import { Decimal } from '@prisma/client/runtime/library';

export interface CalculatedInvoiceItem {
  id?: string;
  productId?: string | null;
  name: string;
  description?: string | null;
  quantity: number;
  unit?: string | null;
  unitPrice: number;
  discountType?: 'PERCENTAGE' | 'FIXED' | null;
  discountValue?: number | null;
  discountAmount: number;
  taxRate: number;
  taxAmount: number;
  lineTotal: number;
  sortOrder?: number;
}

export interface InvoiceCalculationInput {
  items: Array<{
    id?: string;
    productId?: string | null;
    name: string;
    description?: string | null;
    quantity: number | string | Decimal;
    unit?: string | null;
    unitPrice: number | string | Decimal;
    discountType?: string | null;
    discountValue?: number | string | Decimal | null;
    taxRate?: number | string | Decimal | null;
    sortOrder?: number;
  }>;
  invoiceDiscountType?: 'PERCENTAGE' | 'FIXED' | null;
  invoiceDiscountValue?: number | string | Decimal | null;
  isInterState?: boolean;
  paidAmount?: number | string | Decimal | null;
}

export interface InvoiceCalculationResult {
  items: CalculatedInvoiceItem[];
  subtotal: number;
  discountType: 'PERCENTAGE' | 'FIXED' | null;
  discountValue: number;
  discountAmount: number;
  taxableAmount: number;
  cgstAmount: number;
  sgstAmount: number;
  igstAmount: number;
  otherTaxAmount: number;
  roundOff: number;
  totalAmount: number;
  paidAmount: number;
  balanceAmount: number;
}

/**
 * Rounds a number to exactly 2 decimal places using standard financial half-up rounding.
 */
export function roundTo2(value: number): number {
  if (isNaN(value) || !isFinite(value)) return 0;
  return new Decimal(value.toString())
    .toDecimalPlaces(2, Decimal.ROUND_HALF_UP)
    .toNumber();
}

function toDecimal(
  value: number | string | Decimal | null | undefined,
  fallback = 0,
): Decimal {
  try {
    return new Decimal(value ?? fallback);
  } catch {
    return new Decimal(fallback);
  }
}

function roundMoney(value: Decimal): Decimal {
  return value.toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
}

/**
 * Safe numeric conversion helper for Decimal, string, and number inputs.
 */
export function toSafeNumber(val: unknown, fallback = 0): number {
  if (val === null || val === undefined) return fallback;
  if (typeof val === 'number') return isNaN(val) ? fallback : val;
  if (typeof val === 'string') {
    const parsed = parseFloat(val);
    return isNaN(parsed) ? fallback : parsed;
  }
  if (typeof val === 'object' && val !== null && 'toNumber' in val) {
    const decimalLike = val as { toNumber?: unknown };
    if (typeof decimalLike.toNumber === 'function') {
      return (decimalLike.toNumber as () => number)();
    }
  }
  const num = Number(val);
  return isNaN(num) ? fallback : num;
}

/**
 * Enterprise Tax & Invoice Calculation Engine.
 * Calculates normalized line totals, discount amounts, GST breakdowns (CGST/SGST vs IGST),
 * round-offs, grand totals, and outstanding balance amounts.
 */
export function calculateInvoiceTotals(
  input: InvoiceCalculationInput,
): InvoiceCalculationResult {
  const calculatedItems: CalculatedInvoiceItem[] = [];
  let itemsGrossSubtotal = new Decimal(0);
  let itemsDiscountTotal = new Decimal(0);
  let itemsTaxableSubtotal = new Decimal(0);
  let totalCalculatedTax = new Decimal(0);

  const rawItems = input.items || [];

  for (let i = 0; i < rawItems.length; i++) {
    const item = rawItems[i];
    const qty = Decimal.max(0, toDecimal(item.quantity, 1));
    const rate = Decimal.max(0, toDecimal(item.unitPrice));
    const discType =
      item.discountType === 'PERCENTAGE' || item.discountType === 'FIXED'
        ? item.discountType
        : null;
    const discVal = Decimal.max(0, toDecimal(item.discountValue));
    const taxRate = Decimal.max(0, toDecimal(item.taxRate));

    const lineGross = roundMoney(qty.times(rate));
    let itemDiscAmt = new Decimal(0);
    if (discType === 'PERCENTAGE') {
      itemDiscAmt = roundMoney(
        lineGross.times(Decimal.min(100, discVal)).dividedBy(100),
      );
    } else if (discType === 'FIXED') {
      itemDiscAmt = roundMoney(Decimal.min(lineGross, discVal));
    }

    const lineTaxable = roundMoney(
      Decimal.max(0, lineGross.minus(itemDiscAmt)),
    );
    const lineTax = roundMoney(lineTaxable.times(taxRate).dividedBy(100));
    const lineTotal = roundMoney(lineTaxable.plus(lineTax));

    itemsGrossSubtotal = itemsGrossSubtotal.plus(lineGross);
    itemsDiscountTotal = itemsDiscountTotal.plus(itemDiscAmt);
    itemsTaxableSubtotal = itemsTaxableSubtotal.plus(lineTaxable);
    totalCalculatedTax = totalCalculatedTax.plus(lineTax);

    calculatedItems.push({
      id: item.id,
      productId: item.productId || null,
      name: item.name || `Item ${i + 1}`,
      description: item.description || null,
      quantity: qty.toNumber(),
      unit: item.unit || 'unit',
      unitPrice: rate.toNumber(),
      discountType: discType,
      discountValue: discVal.toNumber(),
      discountAmount: itemDiscAmt.toNumber(),
      taxRate: taxRate.toNumber(),
      taxAmount: lineTax.toNumber(),
      lineTotal: lineTotal.toNumber(),
      sortOrder: item.sortOrder ?? i,
    });
  }

  // Invoice-level discount (applied on items taxable subtotal if provided)
  const invDiscType =
    input.invoiceDiscountType === 'PERCENTAGE' ||
    input.invoiceDiscountType === 'FIXED'
      ? input.invoiceDiscountType
      : null;
  const invDiscVal = Decimal.max(0, toDecimal(input.invoiceDiscountValue));
  let invDiscAmt = new Decimal(0);
  if (invDiscType === 'PERCENTAGE') {
    invDiscAmt = roundMoney(
      itemsTaxableSubtotal.times(Decimal.min(100, invDiscVal)).dividedBy(100),
    );
  } else if (invDiscType === 'FIXED') {
    invDiscAmt = roundMoney(Decimal.min(itemsTaxableSubtotal, invDiscVal));
  }

  const finalTaxableAmount = roundMoney(
    Decimal.max(0, itemsTaxableSubtotal.minus(invDiscAmt)),
  );

  // Determine CGST + SGST vs IGST
  let cgst = new Decimal(0);
  let sgst = new Decimal(0);
  let igst = new Decimal(0);

  if (input.isInterState) {
    igst = roundMoney(totalCalculatedTax);
  } else {
    // Intra-state splits tax equally between CGST and SGST
    cgst = roundMoney(totalCalculatedTax.dividedBy(2));
    sgst = roundMoney(totalCalculatedTax.minus(cgst));
  }

  const otherTax = new Decimal(0);
  const rawGrandTotal = roundMoney(
    finalTaxableAmount.plus(cgst).plus(sgst).plus(igst).plus(otherTax),
  );
  const roundedGrandTotal = rawGrandTotal.toDecimalPlaces(
    0,
    Decimal.ROUND_HALF_UP,
  );
  const roundOff = roundMoney(roundedGrandTotal.minus(rawGrandTotal));

  const paidAmount = roundMoney(Decimal.max(0, toDecimal(input.paidAmount)));
  const balanceAmount = roundMoney(
    Decimal.max(0, roundedGrandTotal.minus(paidAmount)),
  );

  return {
    items: calculatedItems,
    subtotal: roundMoney(itemsGrossSubtotal).toNumber(),
    discountType: invDiscType,
    discountValue: invDiscVal.toNumber(),
    discountAmount: roundMoney(itemsDiscountTotal.plus(invDiscAmt)).toNumber(),
    taxableAmount: finalTaxableAmount.toNumber(),
    cgstAmount: cgst.toNumber(),
    sgstAmount: sgst.toNumber(),
    igstAmount: igst.toNumber(),
    otherTaxAmount: otherTax.toNumber(),
    roundOff: roundOff.toNumber(),
    totalAmount: roundedGrandTotal.toNumber(),
    paidAmount: paidAmount.toNumber(),
    balanceAmount: balanceAmount.toNumber(),
  };
}
