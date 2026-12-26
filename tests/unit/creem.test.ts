import { describe, expect, it, vi } from 'vitest';
import {
  billingConfigured,
  billingPortalUrl,
  buildCheckoutPayload,
  cancelSubscription,
  createCheckout,
  creemApiBase,
  creemWebhookSecret,
  fetchSubscription,
  periodEndOf,
  planForProduct,
  productForPlan,
  signCreemPayload,
  upgradeSubscription,
  verifyCreemSignature,
} from '@/lib/billing/creem';
import { expectCode } from '../helpers';

const ENV = {
  APP_URL: 'https://quotesign.aiautodeck.com/',
  BILLING_PROVIDER: 'creem',
  CREEM_API_KEY: 'creem_live_key',
  CREEM_WEBHOOK_SECRET: 'unit-test-webhook-secret',
  CREEM_PRODUCT_PRO: 'prod_pro',
  CREEM_PRODUCT_BUSINESS: 'prod_biz',
};
const INPUT = { plan: 'pro' as const, workspaceId: 'ws_123', email: 'owner@example.com' };

describe('creem-signature', () => {
  const body = '{"id":"evt_1","eventType":"checkout.completed"}';

  it('is hex HMAC-SHA256 of the raw body (known vector)', () => {
    // RFC 4231 test case 2
    expect(signCreemPayload('what do ya want for nothing?', 'Jefe')).toBe('5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843');
  });

  it('accepts a valid signature, case-insensitively', () => {
    const sig = signCreemPayload(body, 'whsec');
    expect(verifyCreemSignature(body, sig, 'whsec')).toBe(true);
    expect(verifyCreemSignature(body, sig.toUpperCase(), 'whsec')).toBe(true);
  });

  it('rejects a tampered body, a wrong secret and missing values', () => {
    const sig = signCreemPayload(body, 'whsec');
    expect(verifyCreemSignature(body + ' ', sig, 'whsec')).toBe(false);
    expect(verifyCreemSignature(body, sig, 'other')).toBe(false);
    expect(verifyCreemSignature(body, null, 'whsec')).toBe(false);
    expect(verifyCreemSignature(body, '', 'whsec')).toBe(false);
    expect(verifyCreemSignature(body, 'deadbeef', 'whsec')).toBe(false);
    expect(verifyCreemSignature(body, signCreemPayload(body, ''), '')).toBe(false);
  });
});

describe('product ↔ plan mapping', () => {
  it('maps CREEM_PRODUCT_PRO to pro and CREEM_PRODUCT_BUSINESS to business', () => {
    expect(planForProduct('prod_pro', ENV)).toBe('pro');
    expect(planForProduct('prod_biz', ENV)).toBe('business');
    expect(productForPlan('pro', ENV)).toBe('prod_pro');
    expect(productForPlan('business', ENV)).toBe('prod_biz');
  });

  it('returns null for unknown or missing products', () => {
    expect(planForProduct('prod_other', ENV)).toBeNull();
    expect(planForProduct(null, ENV)).toBeNull();
    expect(planForProduct('', {})).toBeNull();
    expect(planForProduct(undefined, { CREEM_PRODUCT_PRO: undefined })).toBeNull();
    expect(productForPlan('business', {})).toBeNull();
  });
});

describe('api base & configuration', () => {
  it('picks the test API for test keys and honours an override', () => {
    expect(creemApiBase(ENV)).toBe('https://api.creem.io');
    expect(creemApiBase({ CREEM_API_KEY: 'creem_test_x' })).toBe('https://test-api.creem.io');
    expect(creemApiBase({ CREEM_API_BASE: 'https://mock.local/' })).toBe('https://mock.local');
  });

  it('is configured only when a payment can also be turned into a plan', () => {
    expect(billingConfigured(ENV)).toBe(true);
    expect(billingConfigured({ ...ENV, BILLING_PROVIDER: undefined })).toBe(false);
    // Without any one of these a customer could pay and stay on Free.
    for (const key of ['CREEM_API_KEY', 'CREEM_WEBHOOK_SECRET', 'CREEM_PRODUCT_PRO', 'CREEM_PRODUCT_BUSINESS']) {
      expect(billingConfigured({ ...ENV, [key]: undefined }), key).toBe(false);
      expect(billingConfigured({ ...ENV, [key]: '  ' }), key).toBe(false);
    }
    expect(billingConfigured({ ...ENV, CREEM_PRODUCT_BUSINESS: ENV.CREEM_PRODUCT_PRO })).toBe(false);
  });

  it('treats the .env.example placeholders as not configured', () => {
    const example = {
      ...ENV,
      CREEM_API_KEY: 'replace-with-your-creem-api-key',
      CREEM_WEBHOOK_SECRET: 'replace-with-your-creem-webhook-secret',
      CREEM_PRODUCT_PRO: 'replace-with-your-creem-pro-product-id',
      CREEM_PRODUCT_BUSINESS: 'replace-with-your-creem-business-product-id',
    };
    expect(billingConfigured(example)).toBe(false);
    for (const key of ['CREEM_API_KEY', 'CREEM_WEBHOOK_SECRET', 'CREEM_PRODUCT_PRO', 'CREEM_PRODUCT_BUSINESS'] as const) expect(billingConfigured({ ...ENV, [key]: example[key] }), key).toBe(false);
    expect(creemWebhookSecret(example)).toBe('');
    expect(creemWebhookSecret(ENV)).toBe('unit-test-webhook-secret');
    expect(productForPlan('pro', example)).toBeNull();
    expect(planForProduct('replace-with-your-creem-pro-product-id', example)).toBeNull();
  });

  it('grants no plan for a product id that both plans share', async () => {
    const same = { ...ENV, CREEM_PRODUCT_BUSINESS: 'prod_pro' };
    expect(planForProduct('prod_pro', same)).toBeNull();
    await expectCode(() => buildCheckoutPayload(INPUT, same), 'billing_not_configured');
  });

  it('exposes BILLING_PORTAL_URL only when it is a valid https URL', () => {
    expect(billingPortalUrl({ BILLING_PORTAL_URL: 'https://www.creem.io/my-orders/login' })).toBe('https://www.creem.io/my-orders/login');
    expect(billingPortalUrl({ BILLING_PORTAL_URL: 'javascript:alert(1)' })).toBeNull();
    expect(billingPortalUrl({ BILLING_PORTAL_URL: 'http://insecure.example' })).toBeNull();
    expect(billingPortalUrl({})).toBeNull();
  });
});

describe('checkout', () => {
  it('sends metadata[workspace_id] and metadata[plan_tier] with a normalized success URL', () => {
    expect(buildCheckoutPayload(INPUT, ENV)).toEqual({
      product_id: 'prod_pro',
      request_id: 'ws_123:pro',
      success_url: 'https://quotesign.aiautodeck.com/dashboard/billing?ok=checkout',
      customer: { email: 'owner@example.com' },
      metadata: { workspace_id: 'ws_123', plan_tier: 'pro' },
    });
    expect(buildCheckoutPayload({ ...INPUT, plan: 'business' }, ENV)).toMatchObject({ product_id: 'prod_biz', metadata: { plan_tier: 'business' } });
  });

  it('fails with billing_not_configured when anything is missing', async () => {
    await expectCode(() => buildCheckoutPayload(INPUT, {}), 'billing_not_configured');
    await expectCode(() => buildCheckoutPayload(INPUT, { ...ENV, CREEM_PRODUCT_PRO: undefined }), 'billing_not_configured');
    await expectCode(() => buildCheckoutPayload(INPUT, { ...ENV, CREEM_API_KEY: undefined }), 'billing_not_configured');
    await expectCode(() => buildCheckoutPayload(INPUT, { ...ENV, CREEM_WEBHOOK_SECRET: undefined }), 'billing_not_configured');
    await expectCode(() => buildCheckoutPayload(INPUT, { ...ENV, CREEM_WEBHOOK_SECRET: 'replace-with-your-creem-webhook-secret' }), 'billing_not_configured');
  });

  it('POSTs to /v1/checkouts with the API key and returns checkout_url', async () => {
    const fetchMock = vi.fn(async () => Response.json({ checkout_url: 'https://checkout.creem.io/ch_1' }));
    const url = await createCheckout(INPUT, ENV, fetchMock as unknown as typeof fetch);
    expect(url).toBe('https://checkout.creem.io/ch_1');
    const [endpoint, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(endpoint).toBe('https://api.creem.io/v1/checkouts');
    expect(init.method).toBe('POST');
    expect((init.headers as Record<string, string>)['x-api-key']).toBe('creem_live_key');
    expect(JSON.parse(init.body as string).metadata).toEqual({ workspace_id: 'ws_123', plan_tier: 'pro' });
  });

  it.each([
    ['an HTTP error', async () => new Response('nope', { status: 500 })],
    ['a missing checkout_url', async () => Response.json({})],
    ['a non-https checkout_url', async () => Response.json({ checkout_url: 'javascript:alert(1)' })],
    ['a network failure', async () => Promise.reject(new Error('ECONNRESET'))],
  ])('maps %s to billing_failed', async (_label, impl) => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    await expectCode(() => createCheckout(INPUT, ENV, impl as unknown as typeof fetch), 'billing_failed');
    spy.mockRestore();
  });
});

describe('subscriptions', () => {
  const END = Date.UTC(2027, 0, 25, 12);
  const asFetch = (f: unknown) => f as typeof fetch;
  const quiet = () => vi.spyOn(console, 'error').mockImplementation(() => {});

  it('reads the period end from the subscription, else from its last transaction', () => {
    expect(periodEndOf({ current_period_end_date: '2027-01-25T12:00:00.000Z' })).toBe(END);
    expect(periodEndOf({ current_period_end_date: '2027-01-25T12:00:00.000Z', last_transaction: { period_end: 1 } })).toBe(END);
    expect(periodEndOf({ last_transaction: { period_end: END } })).toBe(END);
    expect(periodEndOf({ current_period_end_date: 'soon', last_transaction: { period_end: END } })).toBe(END);
    for (const none of [null, undefined, {}, { current_period_end_date: null }, { last_transaction: 'tran_1' }, { last_transaction: { period_end: '2027-01-25' } }, { last_transaction: { period_end: Infinity } }]) {
      expect(periodEndOf(none as Record<string, unknown> | null)).toBeNaN();
    }
  });

  it('upgrades in place and reports the period Creem states afterwards', async () => {
    const fetchMock = vi.fn(async () => Response.json({ id: 'sub_1', product: { id: 'prod_biz' }, current_period_end_date: new Date(END).toISOString() }));
    expect(await upgradeSubscription({ subscriptionId: 'sub/1', plan: 'business' }, ENV, asFetch(fetchMock))).toEqual({ periodEnd: END });
    expect((fetchMock.mock.calls[0] as unknown as [string])[0]).toBe('https://api.creem.io/v1/subscriptions/sub%2F1/upgrade');
    const bare = vi.fn(async () => Response.json({ id: 'sub_1', product: 'prod_biz' }));
    expect((await upgradeSubscription({ subscriptionId: 'sub_1', plan: 'business' }, ENV, asFetch(bare))).periodEnd).toBeNaN();
  });

  it('looks a subscription up by id', async () => {
    const fetchMock = vi.fn(async () => Response.json({ id: 'sub_1', status: 'scheduled_cancel', product: { id: 'prod_pro' }, last_transaction: { period_end: END } }));
    expect(await fetchSubscription('sub 1', ENV, asFetch(fetchMock))).toEqual({ status: 'scheduled_cancel', productId: 'prod_pro', periodEnd: END });
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://api.creem.io/v1/subscriptions?subscription_id=sub%201');
    expect(init.method).toBe('GET');
    expect((init.headers as Record<string, string>)['x-api-key']).toBe('creem_live_key');
    expect(await fetchSubscription('sub_1', ENV, asFetch(vi.fn(async () => Response.json({ status: 'active', product: 'prod_biz' }))))).toMatchObject({ status: 'active', productId: 'prod_biz' });
  });

  it('tells "Creem does not know it" apart from "Creem could not be asked"', async () => {
    expect(await fetchSubscription('sub_1', ENV, asFetch(vi.fn(async () => new Response('not found', { status: 404 }))))).toBeNull();
    const spy = quiet();
    for (const impl of [async () => new Response('down', { status: 503 }), async () => new Response('denied', { status: 401 }), async () => Response.json({ id: 'sub_1' }), async () => new Response('<html>'), async () => Promise.reject(new Error('ECONNRESET'))]) {
      await expectCode(() => fetchSubscription('sub_1', ENV, asFetch(vi.fn(impl))), 'billing_failed');
    }
    spy.mockRestore();
    const never = vi.fn();
    await expectCode(() => fetchSubscription('sub_1', { ...ENV, CREEM_API_KEY: undefined }, asFetch(never)), 'billing_not_configured');
    expect(never).not.toHaveBeenCalled();
  });

  it('cancels immediately and reports whether Creem confirmed it', async () => {
    const fetchMock = vi.fn(async () => Response.json({ id: 'sub_1', status: 'canceled' }));
    expect(await cancelSubscription('sub_1', ENV, asFetch(fetchMock))).toBe(true);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://api.creem.io/v1/subscriptions/sub_1/cancel');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body as string)).toEqual({ mode: 'immediate' });
    // Already gone at Creem counts as cancelled; anything else is tried again later.
    expect(await cancelSubscription('sub_1', ENV, asFetch(vi.fn(async () => new Response('gone', { status: 404 }))))).toBe(true);
    const spy = quiet();
    expect(await cancelSubscription('sub_1', ENV, asFetch(vi.fn(async () => new Response('down', { status: 500 }))))).toBe(false);
    expect(await cancelSubscription('sub_1', ENV, asFetch(vi.fn(async () => Promise.reject(new Error('timeout')))))).toBe(false);
    spy.mockRestore();
    const never = vi.fn();
    expect(await cancelSubscription('sub_1', { ...ENV, CREEM_WEBHOOK_SECRET: undefined }, asFetch(never))).toBe(false);
    expect(never).not.toHaveBeenCalled();
  });
});
