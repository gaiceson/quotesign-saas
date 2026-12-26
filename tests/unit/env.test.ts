import { describe, expect, it } from 'vitest';
import { allowSignup, billingProvider, getAppUrl, normalizeOrigin, validateEnv, isPlaceholder, secretEnv } from '@/lib/env';

const GOOD = {
  NODE_ENV: 'production',
  APP_URL: 'https://quotesign.aiautodeck.com',
  APP_SECRET: 'x'.repeat(48),
  DATABASE_URL: 'file:./.data/quotesign.db',
  STORAGE_DRIVER: 'local',
  UPLOAD_DIR: './.data/uploads',
  BILLING_PROVIDER: 'creem',
  CREEM_API_KEY: 'creem_live_abc',
  CREEM_WEBHOOK_SECRET: 'webhook-secret-abc',
  CREEM_PRODUCT_PRO: 'prod_pro',
  CREEM_PRODUCT_BUSINESS: 'prod_biz',
  BILLING_PORTAL_URL: 'https://www.creem.io/my-orders/login',
  EMAIL_DRIVER: 'resend',
  RESEND_API_KEY: 're_x',
  EMAIL_FROM: 'QuoteSign <no-reply@example.com>',
  CRON_SECRET: 'cron',
};

describe('normalizeOrigin', () => {
  it.each([
    ['https://quotesign.aiautodeck.com', 'https://quotesign.aiautodeck.com'],
    ['https://quotesign.aiautodeck.com/', 'https://quotesign.aiautodeck.com'],
    ['https://quotesign.aiautodeck.com/dashboard?x=1#y', 'https://quotesign.aiautodeck.com'],
    ['  https://Example.COM:8443/path  ', 'https://example.com:8443'],
    ['quotesign.aiautodeck.com', 'https://quotesign.aiautodeck.com'],
    ['http://localhost:3902/', 'http://localhost:3902'],
  ])('reduces %s to its origin', (input, expected) => {
    expect(normalizeOrigin(input)).toBe(expected);
  });

  it.each([[''], ['   '], [undefined], [null], ['ftp://example.com'], ['javascript://alert(1)'], ['https://']])('rejects %s', (input) => {
    expect(normalizeOrigin(input)).toBeNull();
  });
});

describe('getAppUrl', () => {
  it('uses the normalized APP_URL', () => {
    expect(getAppUrl({ APP_URL: 'https://quotesign.aiautodeck.com/some/path/' })).toBe('https://quotesign.aiautodeck.com');
  });
  it('falls back to localhost when APP_URL is missing or invalid', () => {
    expect(getAppUrl({})).toBe('http://localhost:3902');
    expect(getAppUrl({ APP_URL: 'ftp://nope' })).toBe('http://localhost:3902');
  });
});

describe('allowSignup', () => {
  it('is open by default', () => expect(allowSignup({})).toBe(true));
  it.each(['false', 'FALSE', '0', 'no', 'off', ' false '])('is closed for %s', (v) => expect(allowSignup({ ALLOW_SIGNUP: v })).toBe(false));
  it.each(['true', '1', 'yes', 'garbage'])('stays open for %s', (v) => expect(allowSignup({ ALLOW_SIGNUP: v })).toBe(true));
});

describe('billingProvider', () => {
  it('recognises creem case-insensitively and nothing else', () => {
    expect(billingProvider({ BILLING_PROVIDER: 'Creem' })).toBe('creem');
    expect(billingProvider({ BILLING_PROVIDER: 'stripe' })).toBeNull();
    expect(billingProvider({})).toBeNull();
  });
});

describe('validateEnv', () => {
  it('returns no warnings for a complete production configuration', () => {
    expect(validateEnv(GOOD)).toEqual([]);
  });

  it('never throws on an empty environment and flags the essentials', () => {
    const w = validateEnv({}).join('\n');
    expect(w).toMatch(/APP_URL is not set/);
    expect(w).toMatch(/APP_SECRET is not set/);
    expect(w).toMatch(/BILLING_PROVIDER is not set/);
  });

  it('warns when APP_URL had to be normalized', () => {
    expect(validateEnv({ ...GOOD, APP_URL: 'https://quotesign.aiautodeck.com/' }).join('\n')).toMatch(/normalized to origin/);
  });

  it('warns about a non-https APP_URL in production', () => {
    expect(validateEnv({ ...GOOD, APP_URL: 'http://quotesign.aiautodeck.com' }).join('\n')).toMatch(/not https/);
  });

  it('warns about an invalid APP_URL', () => {
    expect(validateEnv({ ...GOOD, APP_URL: 'ftp://x' }).join('\n')).toMatch(/not a valid http\(s\) URL/);
  });

  it('warns about a short APP_SECRET', () => {
    expect(validateEnv({ ...GOOD, APP_SECRET: 'short' }).join('\n')).toMatch(/shorter than 32/);
  });

  it.each(['CREEM_API_KEY', 'CREEM_WEBHOOK_SECRET', 'CREEM_PRODUCT_PRO', 'CREEM_PRODUCT_BUSINESS', 'BILLING_PORTAL_URL'])('warns when %s is missing for creem billing', (key) => {
    expect(validateEnv({ ...GOOD, [key]: undefined }).join('\n')).toContain(key);
  });

  it('ignores values left at their .env.example placeholder and says so', () => {
    const example = {
      ...GOOD,
      APP_SECRET: 'replace-with-a-long-random-string-of-48-chars-or-more',
      CREEM_API_KEY: 'replace-with-your-creem-api-key',
      CREEM_WEBHOOK_SECRET: 'replace-with-your-creem-webhook-secret',
      CREEM_PRODUCT_PRO: 'replace-with-your-creem-pro-product-id',
      CREEM_PRODUCT_BUSINESS: 'replace-with-your-creem-business-product-id',
      CRON_SECRET: 'replace-with-a-random-cron-secret',
    };
    const w = validateEnv(example);
    for (const name of ['APP_SECRET', 'CREEM_API_KEY', 'CREEM_WEBHOOK_SECRET', 'CREEM_PRODUCT_PRO', 'CREEM_PRODUCT_BUSINESS', 'CRON_SECRET']) {
      expect(w).toContain(`${name} still has its .env.example placeholder value; it is ignored and treated as not set.`);
      expect(secretEnv(name, example)).toBe('');
    }
    const text = w.join('\n');
    expect(text).toMatch(/APP_SECRET is not set/);
    expect(text).toMatch(/CREEM_WEBHOOK_SECRET is not set; .*rejects every webhook/);
    expect(text).toMatch(/CRON_SECRET is not set/);
    // Identical placeholders are reported as missing, not as "identical products".
    expect(text).not.toMatch(/identical/);
  });

  it.each([
    ['replace-with-your-creem-api-key', true],
    ['  Replace-With-anything', true],
    ['creem_live_abc', false],
    ['please-replace-with-x', false],
    ['', false],
    [undefined, false],
  ])('isPlaceholder(%j) is %s', (value, expected) => {
    expect(isPlaceholder(value)).toBe(expected);
  });

  it('reads a real secret trimmed', () => {
    expect(secretEnv('CRON_SECRET', { CRON_SECRET: '  a-real-cron-secret  ' })).toBe('a-real-cron-secret');
    expect(secretEnv('CRON_SECRET', {})).toBe('');
  });

  it('warns about a test-mode Creem key in production', () => {
    expect(validateEnv({ ...GOOD, CREEM_API_KEY: 'creem_test_abc' }).join('\n')).toMatch(/test-mode key/);
  });

  it('warns when both products share one id', () => {
    expect(validateEnv({ ...GOOD, CREEM_PRODUCT_BUSINESS: 'prod_pro' }).join('\n')).toMatch(/identical/);
  });

  it('warns about unsupported billing, storage and email drivers', () => {
    const w = validateEnv({ ...GOOD, BILLING_PROVIDER: 'stripe', STORAGE_DRIVER: 's3', EMAIL_DRIVER: 'smtp' }).join('\n');
    expect(w).toMatch(/BILLING_PROVIDER "stripe" is not supported/);
    expect(w).toMatch(/STORAGE_DRIVER "s3" is not supported/);
    expect(w).toMatch(/EMAIL_DRIVER "smtp" is not supported/);
  });

  it('warns about a non-file DATABASE_URL', () => {
    expect(validateEnv({ ...GOOD, DATABASE_URL: 'postgres://x' }).join('\n')).toMatch(/file: scheme/);
  });
});
