import { addDays } from './dates';
import type { Dict } from './i18n';
import { minorToDecimal, type Currency } from './money';
import type { QuoteInput } from './services/quotes';
import type { Locale } from './types';

interface SampleAmounts {
  currency: Currency;
  lines: number[];
  /** [price, ticked?] */
  addons: [number, boolean][];
}

const EN: SampleAmounts = { currency: 'USD', lines: [240_000, 380_000, 920_000], addons: [[45_000, true], [150_000, false]] };
const KO: SampleAmounts = { currency: 'KRW', lines: [3_000_000, 4_500_000, 11_000_000], addons: [[550_000, true], [1_800_000, false]] };

/** Prices of the example quote: the illustration on the landing page and the one-click sample. */
export const sampleAmounts = (locale: Locale): SampleAmounts => (locale === 'ko' ? KO : EN);

/** The example quote as form input. It has no client email, so sending it never emails anyone. */
export function sampleQuoteInput(d: Dict, locale: Locale, opts: { addons: boolean; today: string }): QuoteInput {
  const { currency, lines, addons } = sampleAmounts(locale);
  const text = d.landing.sample;
  const item = (kind: 'line' | 'addon', name: string, price: number, selected = false) => ({ kind, name, description: '', quantity: '1', unitPrice: minorToDecimal(price, currency), selected });
  return {
    title: `[${d.dash.sample.tag}] ${text.title}`,
    clientName: d.dash.sample.client,
    clientCompany: d.dash.sample.company,
    locale,
    currency,
    validUntil: addDays(opts.today, 30),
    terms: d.dash.sample.terms,
    items: [...lines.map((price, i) => item('line', text.lines[i]!, price)), ...(opts.addons ? addons.map(([price, on], i) => item('addon', text.addons[i]!, price, on)) : [])],
  };
}
