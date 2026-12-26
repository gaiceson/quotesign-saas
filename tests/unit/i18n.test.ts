import { describe, expect, it } from 'vitest';
import { ERROR_CODES, isErrorCode } from '@/lib/errors';
import { renderEmail, type EmailTemplate, type EmailVars } from '@/lib/email/templates';
import { DEFAULT_LOCALE, formatBytes, formatDateTime, getDict, isLocale, safeNextPath } from '@/lib/i18n';
import { en } from '@/lib/i18n/en';
import { ko } from '@/lib/i18n/ko';
import { BUSINESS, getLegal, type LegalDoc } from '@/lib/i18n/legal';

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

describe('dictionaries', () => {
  it('defaults to English', () => {
    expect(DEFAULT_LOCALE).toBe('en');
    expect(getDict('en')).toBe(en);
    expect(getDict('ko')).toBe(ko);
  });

  it('Korean mirrors the English structure exactly (keys and list lengths)', () => {
    expect(shape(ko)).toEqual(shape(en));
  });

  it('has no empty strings in either language', () => {
    for (const s of [...leaves(en), ...leaves(ko)]) expect(s.trim().length).toBeGreaterThan(0);
  });

  it('translates every error code in both languages', () => {
    for (const code of ERROR_CODES) {
      expect(en.errors[code]).toBeTruthy();
      expect(ko.errors[code]).toBeTruthy();
      expect(ko.errors[code]).not.toBe(en.errors[code]);
    }
    expect(Object.keys(en.errors).sort()).toEqual([...ERROR_CODES].sort());
  });

  it('actually translates Korean UI text (contains Hangul)', () => {
    const hangul = leaves(ko).filter((s) => /[가-힣]/.test(s)).length;
    expect(hangul / leaves(ko).length).toBeGreaterThan(0.85);
  });

  it('labels all six quote statuses and every audit action', () => {
    expect(Object.keys(en.status).sort()).toEqual(['accepted', 'draft', 'expired', 'revision_requested', 'sent', 'viewed']);
    expect(en.status.revision_requested).toBe('Revision Requested');
    expect(ko.status.accepted).toBe('승인 완료');
    expect(Object.keys(ko.auditActions).sort()).toEqual(Object.keys(en.auditActions).sort());
    expect(en.auditActions['quote.accepted']).toBe('Quote accepted & signed');
  });

  it('advertises the plan limits that the code enforces', () => {
    expect(en.pricing.free.features.join('|')).toContain('3 active quotes');
    expect(en.pricing.pro.features.join('|')).toMatch(/50 active quotes.*Custom logo.*CSV export/);
    expect(en.pricing.business.features.join('|')).toMatch(/Unlimited quotes.*Optional add-ons.*Audit log export/);
    expect(ko.pricing.business.features.join('|')).toMatch(/무제한.*선택 옵션.*감사 로그/);
  });
});

describe('locale helpers', () => {
  it('validates locales and error codes', () => {
    expect(isLocale('ko')).toBe(true);
    expect(isLocale('jp')).toBe(false);
    expect(isErrorCode('quote_expired')).toBe(true);
    expect(isErrorCode('toString')).toBe(false);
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
  it.each(DOCS)('%s exists in English and Korean with real content', (doc) => {
    const e = getLegal(doc, 'en');
    const k = getLegal(doc, 'ko');
    expect(e.sections.length).toBeGreaterThanOrEqual(5);
    expect(k.sections.length).toBe(e.sections.length);
    expect(k.title).toMatch(/[가-힣]/);
    expect(e.title).not.toMatch(/[가-힣]/);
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

  it('states plan prices and the refund window consistently', () => {
    expect(JSON.stringify(getLegal('terms', 'en'))).toMatch(/USD 49.*USD 99/s);
    expect(JSON.stringify(getLegal('terms', 'ko'))).toMatch(/USD 49.*USD 99/s);
    expect(JSON.stringify(getLegal('refund', 'en'))).toMatch(/14 days/);
    expect(JSON.stringify(getLegal('refund', 'ko'))).toMatch(/14일/);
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
