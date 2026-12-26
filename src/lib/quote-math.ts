/**
 * Quote arithmetic. Pure integer maths shared by the server (authoritative)
 * and the client portal (live recalculation when add-ons are toggled), so both
 * always agree to the cent.
 */
export type ItemKind = 'line' | 'addon';
export type DiscountType = 'none' | 'percent' | 'fixed';

export const MAX_ITEMS = 100;
/** Quantity ceiling in thousandths (1,000,000 units). */
export const MAX_QUANTITY_MILLI = 1_000_000_000;
/** Per-line ceiling in minor units; keeps every total far inside the safe-integer range. */
export const MAX_LINE_TOTAL = 10_000_000_000_000;

export interface PricedItem {
  id: string;
  kind: ItemKind;
  quantity_milli: number;
  unit_price: number;
}

export interface Pricing {
  discount_type: DiscountType;
  /** Basis points for `percent`, minor units for `fixed`. */
  discount_value: number;
  tax_rate_bp: number;
}

export interface Totals {
  /** Sum of regular line items. */
  lines: number;
  /** Sum of the selected optional add-ons. */
  addons: number;
  subtotal: number;
  discount: number;
  tax: number;
  total: number;
}

/** round-half-up(a × b ÷ div) without leaving the integer domain. */
export function mulDivRound(a: number, b: number, div: number): number {
  const d = BigInt(div);
  return Number((BigInt(a) * BigInt(b) + d / BigInt(2)) / d);
}

export function lineTotal(item: Pick<PricedItem, 'quantity_milli' | 'unit_price'>): number {
  return mulDivRound(item.quantity_milli, item.unit_price, 1000);
}

/**
 * Totals for a quote given which add-ons are selected. The discount applies to
 * the subtotal (lines + selected add-ons) and tax to the discounted amount.
 */
export function computeTotals(items: readonly PricedItem[], selectedAddonIds: Iterable<string>, pricing: Pricing): Totals {
  const selected = new Set(selectedAddonIds);
  let lines = 0;
  let addons = 0;
  for (const item of items) {
    if (item.kind === 'line') lines += lineTotal(item);
    else if (selected.has(item.id)) addons += lineTotal(item);
  }
  const subtotal = lines + addons;
  const discount =
    pricing.discount_type === 'percent' ? mulDivRound(subtotal, pricing.discount_value, 10_000) : pricing.discount_type === 'fixed' ? Math.min(pricing.discount_value, subtotal) : 0;
  const tax = mulDivRound(subtotal - discount, pricing.tax_rate_bp, 10_000);
  return { lines, addons, subtotal, discount, tax, total: subtotal - discount + tax };
}

/** Ids of the add-ons that are ticked by default (seller's suggestion) or were chosen at signing. */
export function defaultSelection(items: readonly { id: string; kind: ItemKind; selected: number }[]): string[] {
  return items.filter((i) => i.kind === 'addon' && i.selected).map((i) => i.id);
}
