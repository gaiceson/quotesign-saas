/**
 * Money is always an integer number of minor units (cents for USD/EUR, won for KRW).
 * This module is pure and shared by the server and the client-side quote UI.
 */
export const CURRENCIES = ['USD', 'KRW', 'EUR'] as const;
export type Currency = (typeof CURRENCIES)[number];

const DECIMALS: Record<Currency, number> = { USD: 2, KRW: 0, EUR: 2 };
const SYMBOL: Record<Currency, string> = { USD: '$', KRW: '₩', EUR: '€' };

export function isCurrency(v: unknown): v is Currency {
  return typeof v === 'string' && (CURRENCIES as readonly string[]).includes(v);
}

export function currencyDecimals(currency: Currency): number {
  return DECIMALS[currency];
}

/**
 * Parses a non-negative decimal such as "1,234.50" into an integer scaled by
 * 10^decimals. Returns null when malformed, negative, or more precise than
 * `decimals` allows (trailing zeros are tolerated). Commas are accepted only
 * as well-formed thousands separators: "12,50" is rejected rather than read as
 * 1250, so a decimal comma can never silently inflate an amount.
 */
export function parseDecimal(raw: unknown, decimals: number): number | null {
  if (typeof raw !== 'string') return null;
  const m = /^(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d{0,9}))?$/.exec(raw.trim());
  if (!m) return null;
  const int = m[1]!.replace(/,/g, '');
  if (int.length > 12) return null;
  const frac = m[2] ?? '';
  if (/[1-9]/.test(frac.slice(decimals))) return null;
  const scaled = Number(int) * 10 ** decimals + Number(frac.slice(0, decimals).padEnd(decimals, '0') || '0');
  return Number.isSafeInteger(scaled) ? scaled : null;
}

export function parseMoney(raw: unknown, currency: Currency): number | null {
  return parseDecimal(raw, DECIMALS[currency]);
}

function scaledToString(value: number, decimals: number, group: boolean, trim: boolean): string {
  const abs = Math.abs(Math.trunc(value));
  const unit = 10 ** decimals;
  let int = String(Math.floor(abs / unit));
  if (group) int = int.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  let frac = decimals ? String(abs % unit).padStart(decimals, '0') : '';
  if (trim) frac = frac.replace(/0+$/, '');
  return frac ? `${int}.${frac}` : int;
}

/** `$1,234.50`, `₩1,200,000`, `-€99.00`. Deterministic, so server and client render identically. */
export function formatMoney(minor: number, currency: Currency): string {
  return `${minor < 0 ? '-' : ''}${SYMBOL[currency]}${scaledToString(minor, DECIMALS[currency], true, false)}`;
}

/** Plain decimal for form inputs and CSV: `1234.50`. */
export function minorToDecimal(minor: number, currency: Currency): string {
  return `${minor < 0 ? '-' : ''}${scaledToString(minor, DECIMALS[currency], false, false)}`;
}

/** Quantity is stored in thousandths: 1500 → "1.5". */
export function formatQuantity(milli: number): string {
  return scaledToString(milli, 3, false, true);
}

/** Rates are stored in basis points: 1000 → "10", 750 → "7.5". */
export function formatPercent(bp: number): string {
  return scaledToString(bp, 2, false, true);
}
