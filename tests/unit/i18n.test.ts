import { readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { ERROR_CODES, isErrorCode } from '@/lib/errors';
import { renderEmail, type EmailTemplate, type EmailVars } from '@/lib/email/templates';
import { DEFAULT_LOCALE, formatBytes, formatDateTime, getDict, isLocale, isStoredLocale, LOCALE_NAMES, LOCALES, safeNextPath, type Dict } from '@/lib/i18n';
import { BUSINESS, getLegal, type LegalDoc } from '@/lib/i18n/legal';
import type { Locale } from '@/lib/types';
import { toLocale } from '@/lib/validate';

/** Flattens a dictionary to `path → leaf type`, so structure can be compared across languages. */
function shape(value: unknown, prefix = ''): Record<string, string> {
  if (Array.isArray(value)) return Object.assign({ [`${prefix}.length`]: String(value.length) }, ...value.map((v, i) => shape(v, `${prefix}[${i}]`)));
  if (value && typeof value === 'object') return Object.assign({}, ...Object.entries(value).map(([k, v]) => shape(v, prefix ? `${prefix}.${k}` : k)));
  return { [prefix]: typeof value };
}

function leaves(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (value && typeof value === 'object') return Object.values(value).flatMap(leaves);
  return [];
}

const DOCS: LegalDoc[] = ['terms', 'privacy', 'refund'];

const DICTS = Object.fromEntries(LOCALES.map((l) => [l, getDict(l)])) as Record<Locale, Dict>;
const { en, ko, ja, es } = DICTS;
const TRANSLATED = LOCALES.filter((l) => l !== 'en');

/** `path → placeholders`, e.g. `billing.pendingHint → {plan}`. */
function placeholders(value: unknown, prefix = ''): Record<string, string> {
  if (typeof value === 'string') {
    const found = value.match(/\{\w+\}/g);
    return found ? { [prefix]: found.sort().join() } : {};
  }
  return Object.assign({}, ...Object.entries(value as object).map(([k, v]) => placeholders(v, `${prefix}.${k}`)));
}

describe('dictionaries', () => {
  it('offers English (default), Korean, Japanese and Spanish', () => {
    expect(DEFAULT_LOCALE).toBe('en');
    expect(LOCALES).toEqual(['en', 'ko', 'ja', 'es']);
    expect(Object.keys(LOCALE_NAMES)).toEqual([...LOCALES]);
    expect(readdirSync('locales').sort()).toEqual(LOCALES.map((l) => `${l}.json`).sort());
  });

  it.each(TRANSLATED)('%s has exactly the keys, list lengths and placeholders of English', (l) => {
    const [reference, actual] = [shape(en), shape(DICTS[l])];
    expect({ missing: Object.keys(reference).filter((k) => !(k in actual)), extra: Object.keys(actual).filter((k) => !(k in reference)) }).toEqual({ missing: [], extra: [] });
    expect(actual).toEqual(reference);
    expect(placeholders(DICTS[l])).toEqual(placeholders(en));
  });

  it.each(LOCALES)('%s has no empty strings', (l) => {
    for (const s of leaves(DICTS[l])) expect(s.trim().length).toBeGreaterThan(0);
  });

  it('translates every error code in every language', () => {
    expect(Object.keys(en.errors).sort()).toEqual([...ERROR_CODES].sort());
    for (const l of TRANSLATED) for (const code of ERROR_CODES) expect(DICTS[l].errors[code], `${l} ${code}`).not.toBe(en.errors[code]);
  });

  it('actually translates the interface text', () => {
    const share = (d: Dict, script: RegExp) => leaves(d).filter((s) => script.test(s)).length / leaves(d).length;
    expect(share(ko, /[가-힣]/)).toBeGreaterThan(0.85);
    expect(share(ja, /[ぁ-んァ-ヶ一-龠]/)).toBeGreaterThan(0.85);
    expect(share(ja, /[가-힣]/)).toBe(0);
    expect(share(es, /[가-힣ぁ-んァ-ヶ一-龠]/)).toBe(0);
    const english = leaves(en);
    expect(leaves(es).filter((s, i) => s !== english[i]).length / english.length).toBeGreaterThan(0.9);
  });

  it('labels all six quote statuses and every audit action', () => {
    expect(Object.keys(en.status).sort()).toEqual(['accepted', 'draft', 'expired', 'revision_requested', 'sent', 'viewed']);
    expect(en.status.revision_requested).toBe('Revision Requested');
    expect([ko, ja, es].map((d) => d.status.accepted)).toEqual(['승인 완료', '承認済み', 'Aceptado']);
    expect(en.auditActions['quote.accepted']).toBe('Quote accepted & signed');
  });

  it('advertises the plan limits that the code enforces', () => {
    for (const l of LOCALES) {
      const p = DICTS[l].pricing;
      expect([p.free.name, p.pro.name, p.business.name]).toEqual(['Free', 'Pro', 'Business']);
      expect(p.free.features[0]).toMatch(/\b3(?!\d)/);
      expect(p.pro.features[0]).toMatch(/\b50(?!\d)/);
    }
    expect(en.pricing.pro.features.join('|')).toMatch(/50 active quotes.*Custom logo.*CSV export/);
    expect(en.pricing.business.features.join('|')).toMatch(/Unlimited quotes.*Optional add-ons.*Audit log export/);
    expect(ko.pricing.business.features.join('|')).toMatch(/무제한.*선택 옵션.*감사 로그/);
    expect(ja.pricing.business.features.join('|')).toMatch(/無制限.*オプション.*監査ログ/);
    expect(es.pricing.business.features.join('|')).toMatch(/ilimitados.*Extras opcionales.*auditoría/);
  });
});

describe('locale helpers', () => {
  it('validates locales and error codes', () => {
    for (const l of LOCALES) expect(isLocale(l)).toBe(true);
    for (const v of ['jp', 'EN', '', null, undefined]) expect(isLocale(v)).toBe(false);
    expect(isErrorCode('quote_expired')).toBe(true);
    expect(isErrorCode('toString')).toBe(false);
  });

  it('stores records and emails in English or Korean only', () => {
    expect(LOCALES.map(toLocale)).toEqual(['en', 'ko', 'en', 'en']);
    expect(LOCALES.filter(isStoredLocale)).toEqual(['en', 'ko']);
  });

  it.each(['/dashboard', '/q/abc.def?ok=1', '/'])('keeps same-site path %s', (p) => expect(safeNextPath(p)).toBe(p));
  it.each(['//evil.com', 'https://evil.com', '/\\evil.com', 'javascript:alert(1)', '', null, undefined, '/a\nb'])('replaces unsafe redirect target %j', (p) => expect(safeNextPath(p)).toBe('/'));

  it('formats sizes and timestamps', () => {
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(1536)).toBe('1.5 KB');
    expect(formatBytes(5 * 1024 * 1024)).toBe('5.0 MB');
    expect(formatDateTime(Date.UTC(2026, 11, 25, 9, 5))).toBe('2026-12-25 09:05');
  });
});

describe('legal pages', () => {
  it.each(DOCS)('%s has the same sections and paragraphs in every language, translated', (doc) => {
    const e = getLegal(doc, 'en');
    expect(e.sections.length).toBeGreaterThanOrEqual(5);
    for (const l of TRANSLATED) {
      const c = getLegal(doc, l);
      expect(c.sections.map((s) => s.body.length), l).toEqual(e.sections.map((s) => s.body.length));
      const [original, translated] = [leaves(e), leaves(c)];
      translated.forEach((s, i) => {
        expect(s.trim(), l).not.toBe('');
        if (s !== '3. Cookies') expect(s, l).not.toBe(original[i]); // The same word in Spanish.
      });
    }
    expect(getLegal(doc, 'ko').title).toMatch(/[가-힣]/);
    expect(getLegal(doc, 'ja').title).toMatch(/[ぁ-んァ-ヶ一-龠]/);
    for (const l of ['en', 'es'] as const) expect(getLegal(doc, l).title).not.toMatch(/[가-힣ぁ-んァ-ヶ一-龠]/);
  });

  it('names all four languages in the cookie section', () => {
    const cookies = (l: Locale) => getLegal('privacy', l).sections[2]!.body.join();
    expect(cookies('en')).toContain('English, Korean, Japanese or Spanish');
    expect(cookies('ko')).toContain('영어/한국어/일본어/스페인어');
    expect(cookies('ja')).toContain('英語、韓国語、日本語、スペイン語');
    expect(cookies('es')).toContain('inglés, coreano, japonés o español');
  });

  it('carries the registered business details', () => {
    expect(BUSINESS).toMatchObject({
      name: '해인링크 (HAEIN LINK)',
      representative: '손동현 (Donghyun Son)',
      regNo: '253-46-00451',
      address: '서울특별시 구로구 가마산로 280, 14층 1404호 (08302)',
      email: 'gaiceson@gmail.com',
    });
  });

  it('states prices, deadlines and the contact address identically in every language', () => {
    for (const l of LOCALES) {
      const text = (doc: LegalDoc) => JSON.stringify(getLegal(doc, l));
      expect(text('terms'), l).toMatch(/USD 49.*USD 99.*30.*12/s);
      expect(text('privacy'), l).toMatch(/SHA-256.*30/s);
      expect(text('refund'), l).toMatch(/\b14.*\b7(?!\d).*5\D+10/s);
      for (const doc of DOCS) expect(text(doc), `${l} ${doc}`).toContain(BUSINESS.email);
    }
  });
});

describe('email templates', () => {
  const vars: { [K in EmailTemplate]: EmailVars[K] } = {
    quote_sent: { workspaceName: 'Haein', clientName: 'Jordan', number: 'Q-0007', title: 'Website redesign', total: '$1,650.00', validUntil: '2027-04-09', link: 'https://x/q/t' },
    quote_viewed: { clientName: 'Acme Inc.', number: 'Q-0007', title: 'Website redesign', link: 'https://x/dashboard/quotes/1' },
    quote_accepted: { clientName: 'Acme Inc.', signerName: 'Jordan Lee', number: 'Q-0007', title: 'Website redesign', total: '$1,650.00', link: 'https://x/dashboard/quotes/1' },
    quote_signed_copy: { workspaceName: 'Haein', signerName: 'Jordan Lee', number: 'Q-0007', title: 'Website redesign', total: '$1,650.00', docHash: 'ab'.repeat(32), link: 'https://x/q/t/certificate' },
    revision_requested: { clientName: 'Acme Inc.', number: 'Q-0007', title: 'Website redesign', comment: 'Please split phase 2', link: 'https://x/dashboard/quotes/1' },
  };

  it.each(Object.keys(vars) as EmailTemplate[])('%s renders in English and Korean with its link and quote number', (template) => {
    const e = renderEmail(template, 'en', vars[template] as never);
    const k = renderEmail(template, 'ko', vars[template] as never);
    for (const mail of [e, k]) {
      expect(mail.body).toContain(vars[template].link);
      expect(mail.subject).toContain('Q-0007');
    }
    expect(k.subject).toMatch(/[가-힣]/);
    expect(e.subject).not.toMatch(/[가-힣]/);
  });

  it('tells the client the total and validity, and omits validity when there is none', () => {
    expect(renderEmail('quote_sent', 'en', vars.quote_sent).body).toContain('Total: $1,650.00 (valid until 2027-04-09)');
    expect(renderEmail('quote_sent', 'ko', vars.quote_sent).body).toContain('유효기간 2027-04-09까지');
    expect(renderEmail('quote_sent', 'en', { ...vars.quote_sent, validUntil: null }).body).not.toContain('valid until');
  });

  it('passes the revision comment and the document hash through verbatim', () => {
    expect(renderEmail('revision_requested', 'ko', vars.revision_requested).body).toContain('Please split phase 2');
    expect(renderEmail('quote_signed_copy', 'en', vars.quote_signed_copy).body).toContain(`Document SHA-256: ${'ab'.repeat(32)}`);
  });

  it('keeps subjects on one line even with hostile names (header injection)', () => {
    const { subject } = renderEmail('quote_sent', 'en', { ...vars.quote_sent, title: 'x\r\nBcc: attacker@evil.com' });
    expect(subject).not.toMatch(/[\r\n]/);
  });
});
