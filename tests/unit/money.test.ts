import { describe, expect, it } from 'vitest';
import { displayStatus, isPastDate, isValidDate, addDays, todayIso } from '@/lib/dates';
import { csvCell, toCsv } from '@/lib/csv';
import { CURRENCIES, currencyDecimals, formatMoney, formatPercent, formatQuantity, isCurrency, minorToDecimal, parseDecimal, parseMoney } from '@/lib/money';
import { computeTotals, defaultSelection, lineTotal, mulDivRound, type PricedItem, type Pricing } from '@/lib/quote-math';
import { PLAN_LIMITS, PLAN_PRICES_USD, effectivePlan, isPaidPlan, limitsFor } from '@/lib/plans';

describe('currencies', () => {
  it('supports exactly USD, KRW and EUR', () => {
    expect([...CURRENCIES]).toEqual(['USD', 'KRW', 'EUR']);
    expect(isCurrency('KRW')).toBe(true);
    expect(isCurrency('JPY')).toBe(false);
    expect(isCurrency(undefined)).toBe(false);
  });

  it('uses 2 decimals for USD/EUR and none for KRW', () => {
    expect(CURRENCIES.map(currencyDecimals)).toEqual([2, 0, 2]);
  });
});

describe('parseMoney', () => {
  it.each([
    ['1000', 'USD', 100_000],
    ['1,234.50', 'USD', 123_450],
    ['0.5', 'EUR', 50],
    [' 99.90 ', 'EUR', 9_990],
    ['0', 'USD', 0],
    ['1200000', 'KRW', 1_200_000],
    ['1,200,000', 'KRW', 1_200_000],
    ['12,345,678.9', 'USD', 1_234_567_890],
    ['999,999,999,999', 'KRW', 999_999_999_999],
    ['500.00', 'KRW', 500],
  ] as const)('parses %j %s → %d minor units', (raw, currency, minor) => {
    expect(parseMoney(raw, currency)).toBe(minor);
  });

  it.each([
    ['', 'USD'],
    ['abc', 'USD'],
    ['-5', 'USD'],
    ['1.999', 'USD'],
    ['10.5', 'KRW'],
    ['1e5', 'USD'],
    ['١٢٣', 'USD'],
    ['1234567890123', 'USD'],
    ['.5', 'USD'],
    ['5 USD', 'USD'],
    // A decimal comma must be refused, never read as a thousands separator.
    ['12,50', 'EUR'],
    ['1,5', 'USD'],
    ['7,5', 'EUR'],
    ['1,23,456', 'USD'],
    ['1,2345', 'USD'],
    [',500', 'USD'],
    ['1,,000', 'USD'],
    ['1.234,56', 'EUR'],
    ['1 234.50', 'USD'],
  ] as const)('rejects %j for %s', (raw, currency) => {
    expect(parseMoney(raw, currency)).toBeNull();
  });

  it('rejects non-string input', () => {
    expect(parseDecimal(12, 2)).toBeNull();
    expect(parseDecimal(null, 2)).toBeNull();
  });
});

describe('formatting', () => {
  it('formats money with symbol, grouping and the right decimals', () => {
    expect(formatMoney(123_450, 'USD')).toBe('$1,234.50');
    expect(formatMoney(1_200_000, 'KRW')).toBe('₩1,200,000');
    expect(formatMoney(9_900, 'EUR')).toBe('€99.00');
    expect(formatMoney(5, 'USD')).toBe('$0.05');
    expect(formatMoney(0, 'KRW')).toBe('₩0');
    expect(formatMoney(-1_050, 'USD')).toBe('-$10.50');
    expect(formatMoney(100_000_000_000, 'USD')).toBe('$1,000,000,000.00');
  });

  it('round-trips through the plain decimal used by forms and CSV', () => {
    for (const [minor, currency] of [[123_450, 'USD'], [1_200_000, 'KRW'], [5, 'EUR']] as const) {
      expect(parseMoney(minorToDecimal(minor, currency), currency)).toBe(minor);
    }
    expect(minorToDecimal(123_450, 'USD')).toBe('1234.50');
  });

  it('prints quantities and percentages without trailing zeros', () => {
    expect(formatQuantity(1000)).toBe('1');
    expect(formatQuantity(1500)).toBe('1.5');
    expect(formatQuantity(125)).toBe('0.125');
    expect(formatPercent(1000)).toBe('10');
    expect(formatPercent(750)).toBe('7.5');
    expect(formatPercent(825)).toBe('8.25');
  });
});

describe('quote maths', () => {
  const line = (id: string, qty: number, price: number): PricedItem => ({ id, kind: 'line', quantity_milli: qty, unit_price: price });
  const addon = (id: string, qty: number, price: number): PricedItem => ({ id, kind: 'addon', quantity_milli: qty, unit_price: price });
  const NONE: Pricing = { discount_type: 'none', discount_value: 0, tax_rate_bp: 0 };
  const ITEMS = [line('a', 1000, 100_000), line('b', 2000, 25_000), addon('m', 1000, 30_000), addon('p', 1000, 50_000)];

  it('multiplies quantity by unit price, rounding half up', () => {
    expect(lineTotal({ quantity_milli: 2000, unit_price: 25_000 })).toBe(50_000);
    expect(lineTotal({ quantity_milli: 1500, unit_price: 9_999 })).toBe(14_999); // 14998.5 → 14999
    expect(lineTotal({ quantity_milli: 333, unit_price: 1_000 })).toBe(333);
    expect(mulDivRound(1, 1, 2)).toBe(1);
    expect(mulDivRound(1, 1, 3)).toBe(0);
  });

  it('stays exact where floating point would overflow', () => {
    expect(lineTotal({ quantity_milli: 1_000_000_000, unit_price: 10_000_000 })).toBe(10_000_000_000_000);
    expect(mulDivRound(9_007_199_254_740_991, 10_000, 10_000)).toBe(9_007_199_254_740_991);
  });

  it('counts lines always and add-ons only when selected', () => {
    expect(computeTotals(ITEMS, [], NONE)).toEqual({ lines: 150_000, addons: 0, subtotal: 150_000, discount: 0, tax: 0, total: 150_000 });
    expect(computeTotals(ITEMS, ['m'], NONE).total).toBe(180_000);
    expect(computeTotals(ITEMS, new Set(['m', 'p']), NONE)).toMatchObject({ addons: 80_000, total: 230_000 });
  });

  it('ignores unknown ids and ids of regular lines in the selection', () => {
    expect(computeTotals(ITEMS, ['a', 'zzz'], NONE).total).toBe(150_000);
  });

  it('applies tax to the discounted subtotal', () => {
    const t = computeTotals(ITEMS, ['m'], { discount_type: 'percent', discount_value: 1000, tax_rate_bp: 1000 });
    expect(t).toEqual({ lines: 150_000, addons: 30_000, subtotal: 180_000, discount: 18_000, tax: 16_200, total: 178_200 });
  });

  it('caps a fixed discount at the subtotal', () => {
    expect(computeTotals(ITEMS, [], { discount_type: 'fixed', discount_value: 20_000, tax_rate_bp: 0 }).total).toBe(130_000);
    expect(computeTotals(ITEMS, [], { discount_type: 'fixed', discount_value: 999_999_999, tax_rate_bp: 1000 })).toMatchObject({ discount: 150_000, tax: 0, total: 0 });
  });

  it('rounds percentage discount and tax half up', () => {
    const t = computeTotals([line('a', 1000, 3_335)], [], { discount_type: 'percent', discount_value: 1000, tax_rate_bp: 825 });
    expect(t.discount).toBe(334); // 333.5 → 334
    expect(t.tax).toBe(248); // 3001 × 8.25% = 247.58 → 248
    expect(t.total).toBe(3_249);
  });

  it('handles an empty quote and zero-priced items', () => {
    expect(computeTotals([], [], NONE).total).toBe(0);
    expect(computeTotals([line('free', 1000, 0)], [], { ...NONE, tax_rate_bp: 1000 }).total).toBe(0);
  });

  it('derives the default selection from the pre-selected add-ons', () => {
    expect(defaultSelection([{ id: 'a', kind: 'line', selected: 1 }, { id: 'm', kind: 'addon', selected: 1 }, { id: 'p', kind: 'addon', selected: 0 }])).toEqual(['m']);
  });
});

describe('dates and display status', () => {
  it('validates calendar dates strictly', () => {
    expect(isValidDate('2027-02-28')).toBe(true);
    expect(isValidDate('2028-02-29')).toBe(true);
    expect(isValidDate('2027-02-29')).toBe(false);
    expect(isValidDate('2027-13-01')).toBe(false);
    expect(isValidDate('27-1-1')).toBe(false);
    expect(isValidDate('2027-03-10T00:00')).toBe(false);
  });

  it('computes today (UTC) and date offsets', () => {
    expect(todayIso(Date.UTC(2027, 2, 10, 23, 59))).toBe('2027-03-10');
    expect(addDays('2027-02-27', 2)).toBe('2027-03-01');
    expect(addDays('2027-03-10', 30)).toBe('2027-04-09');
  });

  it('treats the valid-until date itself as still valid', () => {
    expect(isPastDate('2027-03-10', '2027-03-10')).toBe(false);
    expect(isPastDate('2027-03-09', '2027-03-10')).toBe(true);
    expect(isPastDate(null, '2027-03-10')).toBe(false);
  });

  it('shows sent and viewed quotes past their date as expired', () => {
    const today = '2027-03-10';
    expect(displayStatus({ status: 'sent', valid_until: '2027-03-09' }, today)).toBe('expired');
    expect(displayStatus({ status: 'viewed', valid_until: '2027-03-09' }, today)).toBe('expired');
    expect(displayStatus({ status: 'viewed', valid_until: '2027-03-10' }, today)).toBe('viewed');
    expect(displayStatus({ status: 'sent', valid_until: null }, today)).toBe('sent');
  });

  it('never expires drafts, accepted quotes or pending revision requests', () => {
    for (const status of ['draft', 'accepted', 'revision_requested'] as const) {
      expect(displayStatus({ status, valid_until: '2020-01-01' }, '2027-03-10')).toBe(status);
    }
  });
});

describe('plans', () => {
  it('matches the published limits', () => {
    expect(PLAN_LIMITS.free).toEqual({ activeQuotes: 3, branding: false, csvExport: false, addons: false, auditExport: false });
    expect(PLAN_LIMITS.pro).toEqual({ activeQuotes: 50, branding: true, csvExport: true, addons: false, auditExport: false });
    expect(PLAN_LIMITS.business).toEqual({ activeQuotes: Infinity, branding: true, csvExport: true, addons: true, auditExport: true });
    expect(PLAN_PRICES_USD).toEqual({ free: 0, pro: 49, business: 99 });
  });

  it('falls back to Free once a cancelled plan has run out', () => {
    expect(effectivePlan({ plan: 'business', plan_expires_at: null }, 1000)).toBe('business');
    expect(effectivePlan({ plan: 'business', plan_expires_at: 2000 }, 1999)).toBe('business');
    expect(effectivePlan({ plan: 'business', plan_expires_at: 2000 }, 2000)).toBe('free');
    expect(limitsFor({ plan: 'pro', plan_expires_at: 2000 }, 3000).activeQuotes).toBe(3);
    expect(isPaidPlan('pro')).toBe(true);
    expect(isPaidPlan('free')).toBe(false);
  });
});

describe('csv', () => {
  it('quotes commas, quotes and newlines', () => {
    expect(csvCell('Acme, Inc.')).toBe('"Acme, Inc."');
    expect(csvCell('say "hi"')).toBe('"say ""hi"""');
    expect(csvCell('a\nb')).toBe('"a\nb"');
    expect(csvCell(null)).toBe('');
  });

  it('neutralises spreadsheet formula injection', () => {
    for (const evil of ['=HYPERLINK("http://evil")', '+1+1', '-2', '@SUM(A1)']) expect(csvCell(evil).replace(/^"/, '').startsWith("'")).toBe(true);
  });

  it('emits a BOM and CRLF rows so Excel reads Korean correctly', () => {
    expect(toCsv(['번호', 'Total'], [['Q-0001', 1650]])).toBe('\uFEFF번호,Total\r\nQ-0001,1650\r\n');
  });
});
