import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { POST } from '@/app/api/webhooks/billing/route';
import { setDbForTests, type Db } from '@/lib/db';
import { listAudit } from '@/lib/audit';
import { signCreemPayload } from '@/lib/billing/creem';
import { ASSUMED_PERIOD_MS, cancelSupersededSubscriptions, hasLiveSubscription, isCreemEvent, processBillingEvent, RENEWAL_GRACE_MS, startPlanChange, type CreemEvent } from '@/lib/billing/webhook';
import { effectivePlan, limitsFor } from '@/lib/plans';
import { count, expectCode, makeTenant, reload, testDb, type Tenant } from '../helpers';

const ENV = { CREEM_PRODUCT_PRO: 'prod_pro', CREEM_PRODUCT_BUSINESS: 'prod_biz' };
const NOW = Date.UTC(2026, 11, 25, 12);
const DAY = 86_400_000;

let db: Db;
let t: Tenant;
let n = 0;
beforeEach(async () => {
  db = testDb();
  t = await makeTenant(db);
});

const ws = () => reload(db, t).workspace;

function checkout(product = 'prod_pro', patch: Partial<CreemEvent> = {}, workspaceId = t.workspace.id): CreemEvent {
  n += 1;
  return {
    id: `evt_checkout_${n}`,
    eventType: 'checkout.completed',
    created_at: NOW,
    object: {
      id: 'ch_1',
      object: 'checkout',
      status: 'completed',
      product: { id: product, object: 'product' },
      customer: { id: 'cust_1', object: 'customer', email: 'owner@example.com' },
      subscription: { id: 'sub_1', object: 'subscription', product, metadata: { workspace_id: workspaceId, plan_tier: 'pro' } },
      metadata: { workspace_id: workspaceId, plan_tier: 'pro' },
    },
    ...patch,
  };
}

/** `periodEnd: null` leaves the period out, as some Creem events do. */
function subscription(eventType: string, o: { product?: string; sub?: string; status?: string; at?: number; periodEnd?: number | null; metadata?: Record<string, string> | null } = {}): CreemEvent {
  n += 1;
  return {
    id: `evt_sub_${n}`,
    eventType,
    created_at: o.at ?? NOW + 1000,
    object: {
      id: o.sub ?? 'sub_1',
      object: 'subscription',
      status: o.status ?? 'active',
      product: { id: o.product ?? 'prod_pro', object: 'product' },
      customer: { id: 'cust_1', object: 'customer' },
      ...(o.periodEnd === null ? {} : { current_period_end_date: new Date(o.periodEnd ?? NOW + 30 * DAY).toISOString() }),
      ...(o.metadata === null ? {} : { metadata: o.metadata ?? { workspace_id: t.workspace.id } }),
    },
  };
}

const run = (event: CreemEvent, now = NOW) => processBillingEvent(db, event, ENV, now);
/** One paid month that states no period end, plus the grace window. */
const ASSUMED = ASSUMED_PERIOD_MS + RENEWAL_GRACE_MS;
const ledger = (id = 'sub_1') => db.prepare('SELECT workspace_id, state, event_at, period_end, cancel_requested_at FROM billing_subscriptions WHERE id = ?').get(id) as
  | { workspace_id: string | null; state: string; event_at: number; period_end: number | null; cancel_requested_at: number | null }
  | undefined;
const API_ENV = { ...ENV, BILLING_PROVIDER: 'creem', CREEM_API_KEY: 'creem_live_key', CREEM_WEBHOOK_SECRET: 'integration-test-webhook-secret' };
type Remote = string | number | { status: string; product?: string; periodEnd?: number };
/**
 * Creem's subscription API: looks up `subs` (a status, an HTTP error status, or details; unknown ids are 404)
 * and answers cancellations with `cancel`.
 */
function creemApi(subs: Record<string, Remote>, cancel: number | ((id: string) => number) = 200) {
  return vi.fn(async (url: string, init?: RequestInit) => {
    const lookup = /\/v1\/subscriptions\?subscription_id=([^&]+)$/.exec(url);
    if (lookup) {
      const remote = subs[decodeURIComponent(lookup[1]!)] ?? 404;
      if (typeof remote === 'number') return new Response('no', { status: remote });
      const r = typeof remote === 'string' ? { status: remote } : remote;
      return Response.json({
        id: lookup[1],
        object: 'subscription',
        status: r.status,
        product: { id: r.product ?? 'prod_pro' },
        ...('periodEnd' in r && r.periodEnd ? { current_period_end_date: new Date(r.periodEnd).toISOString() } : {}),
      });
    }
    const cancelled = /\/v1\/subscriptions\/([^/]+)\/cancel$/.exec(url);
    if (cancelled && init?.method === 'POST') {
      const status = typeof cancel === 'number' ? cancel : cancel(cancelled[1]!);
      return status === 200 ? Response.json({ id: cancelled[1], status: 'canceled' }) : new Response('no', { status });
    }
    return new Response('unexpected request', { status: 500 });
  });
}
const calls = (api: ReturnType<typeof creemApi>) => api.mock.calls.map((c) => `${(c[1] as RequestInit | undefined)?.method ?? 'GET'} ${(c[0] as string).replace('https://api.creem.io', '')}`);
const sweep = (api: ReturnType<typeof creemApi>, now = NOW + 5000) => cancelSupersededSubscriptions(db, API_ENV, api as unknown as typeof fetch, now);

/** A second checkout: a new subscription `sub` for `product`, paid at `at`. */
function secondCheckout(product = 'prod_biz', at = NOW + 1000, sub = 'sub_2', workspaceId = t.workspace.id): CreemEvent {
  const event = checkout(product, { created_at: at }, workspaceId);
  (event.object!.subscription as { id: string }).id = sub;
  return event;
}

describe('plan promotion', () => {
  it('checkout.completed for CREEM_PRODUCT_PRO upgrades the workspace to Pro', () => {
    expect(run(checkout('prod_pro'))).toBe('plan_granted');
    expect(ws()).toMatchObject({ plan: 'pro', plan_status: 'active', plan_expires_at: NOW + ASSUMED, billing_customer_id: 'cust_1', billing_subscription_id: 'sub_1' });
    expect(ledger()).toMatchObject({ workspace_id: t.workspace.id, state: 'active', event_at: NOW });
    expect(limitsFor(ws(), NOW).activeQuotes).toBe(50);
    expect(listAudit(db, t.workspace.id)[0]).toMatchObject({ action: 'billing.plan_changed', actor_type: 'system', detail: 'free → pro (checkout.completed)' });
  });

  it('CREEM_PRODUCT_BUSINESS upgrades to Business', () => {
    expect(run(checkout('prod_biz'))).toBe('plan_granted');
    expect(ws().plan).toBe('business');
    expect(limitsFor(ws(), NOW)).toMatchObject({ addons: true, auditExport: true });
  });

  it.each(['subscription.active', 'subscription.paid', 'subscription.trialing'])('%s also grants the plan', (type) => {
    expect(run(subscription(type))).toBe('plan_granted');
    expect(ws().plan).toBe('pro');
  });

  it('decides by product id, never by the plan_tier metadata', () => {
    const event = checkout('prod_pro');
    (event.object!.metadata as Record<string, string>).plan_tier = 'business';
    run(event);
    expect(ws().plan).toBe('pro');
  });

  it('ignores unknown products without changing the plan', () => {
    expect(run(checkout('prod_someone_else'))).toBe('ignored_unknown_product');
    expect(ws().plan).toBe('free');
  });

  it('ignores events that cannot be attributed to a workspace', () => {
    expect(run(checkout('prod_pro', {}, 'ws_does_not_exist'))).toBe('ignored_unknown_workspace');
    expect(count(db, 'workspaces', `plan != 'free'`)).toBe(0);
    expect(count(db, 'billing_events')).toBe(1);
  });

  it('finds the workspace by subscription id when a later event carries no metadata', () => {
    run(checkout('prod_pro'));
    expect(run(subscription('subscription.paid', { product: 'prod_biz', metadata: null }))).toBe('plan_granted');
    expect(ws().plan).toBe('business');
  });

  it('upgrades only the workspace named in the metadata', async () => {
    const other = await makeTenant(db);
    run(checkout('prod_biz'));
    expect(reload(db, other).workspace.plan).toBe('free');
  });

  it('subscription.update syncs an active subscription but ignores inactive ones', () => {
    run(checkout('prod_pro'));
    expect(run(subscription('subscription.update', { product: 'prod_biz', status: 'active' }))).toBe('plan_granted');
    expect(ws().plan).toBe('business');
    expect(run(subscription('subscription.update', { product: 'prod_pro', status: 'canceled', at: NOW + 5000 }))).toBe('ignored_inactive_status');
    expect(ws().plan).toBe('business');
  });
});

describe('paid-through date', () => {
  it('keeps a paid plan only through the confirmed period plus a grace window', () => {
    run(checkout('prod_pro'));
    const periodEnd = NOW + 30 * DAY;
    run(subscription('subscription.paid', { periodEnd }));
    expect(ws()).toMatchObject({ plan: 'pro', plan_status: 'active', plan_expires_at: periodEnd + RENEWAL_GRACE_MS });
    // The final cancellation / expiry webhook never arrives: the plan still ends by itself.
    expect(effectivePlan(ws(), periodEnd + RENEWAL_GRACE_MS - 1)).toBe('pro');
    expect(effectivePlan(ws(), periodEnd + RENEWAL_GRACE_MS)).toBe('free');
  });

  it('moves the date forward with every renewal', () => {
    run(checkout('prod_pro'));
    run(subscription('subscription.paid', { periodEnd: NOW + 30 * DAY }));
    run(subscription('subscription.paid', { periodEnd: NOW + 60 * DAY, at: NOW + 30 * DAY }), NOW + 30 * DAY);
    expect(ws().plan_expires_at).toBe(NOW + 60 * DAY + RENEWAL_GRACE_MS);
    expect(effectivePlan(ws(), NOW + 50 * DAY)).toBe('pro');
  });

  it('never grants a paid plan without an end date', () => {
    // A payment that states no period counts as one billing month.
    run(checkout('prod_pro'));
    expect(ws().plan_expires_at).toBe(NOW + ASSUMED);
    expect(effectivePlan(ws(), NOW + ASSUMED - 1)).toBe('pro');
    expect(effectivePlan(ws(), NOW + ASSUMED)).toBe('free');
    for (const type of ['subscription.active', 'subscription.paid', 'subscription.trialing', 'subscription.update']) {
      db.prepare(`UPDATE workspaces SET plan = 'free', plan_status = 'none', plan_expires_at = NULL WHERE id = ?`).run(t.workspace.id);
      expect(run(subscription(type, { periodEnd: null, at: NOW + 10 * DAY }), NOW + 10 * DAY)).toBe('plan_granted');
      expect(ws()).toMatchObject({ plan: 'pro', plan_expires_at: NOW + 10 * DAY + ASSUMED });
    }
    expect(count(db, 'workspaces', `plan != 'free' AND plan_expires_at IS NULL`)).toBe(0);
  });

  it('grants nothing for a period that is already over', () => {
    expect(run(subscription('subscription.paid', { periodEnd: NOW - RENEWAL_GRACE_MS }))).toBe('ignored_period_ended');
    expect(ws()).toMatchObject({ plan: 'free', plan_expires_at: null, billing_subscription_id: null });
    // Within the grace window it still counts.
    expect(run(subscription('subscription.paid', { periodEnd: NOW - RENEWAL_GRACE_MS + 1, at: NOW + 2000 }))).toBe('plan_granted');
    expect(ws()).toMatchObject({ plan: 'pro', plan_expires_at: NOW + 1 });
  });

  it('does not let an old renewal notice shorten or end a running plan', () => {
    run(checkout('prod_pro'));
    run(subscription('subscription.paid', { periodEnd: NOW + 30 * DAY }));
    expect(run(subscription('subscription.paid', { periodEnd: NOW - 30 * DAY, at: NOW + 5000 }))).toBe('ignored_period_ended');
    expect(ws()).toMatchObject({ plan: 'pro', plan_status: 'active', plan_expires_at: NOW + 30 * DAY + RENEWAL_GRACE_MS });
  });

  it('does not let an old notice that is sent again shorten a period a later renewal confirmed', () => {
    run(checkout('prod_pro'));
    run(subscription('subscription.paid', { periodEnd: NOW + 30 * DAY }));
    run(subscription('subscription.paid', { periodEnd: NOW + 60 * DAY, at: NOW + 30 * DAY }), NOW + 30 * DAY);
    // Resent from the Creem dashboard: new event id, new timestamp, the period it had back then.
    expect(run(subscription('subscription.paid', { periodEnd: NOW + 30 * DAY, at: NOW + 31 * DAY }), NOW + 31 * DAY)).toBe('plan_granted');
    expect(run(subscription('subscription.active', { periodEnd: null, at: NOW + 32 * DAY }), NOW + 32 * DAY)).toBe('plan_granted');
    expect(ws()).toMatchObject({ plan: 'pro', plan_expires_at: NOW + 60 * DAY + RENEWAL_GRACE_MS });
    expect(ledger()).toMatchObject({ state: 'active', period_end: NOW + 60 * DAY });
    // A date that was only assumed gives way to the first one Creem states, even if that is earlier.
    const other = secondCheckout('prod_pro', NOW, 'sub_7', 'ws_assumed');
    db.prepare(`INSERT INTO workspaces (id, name, created_at) VALUES ('ws_assumed', 'Assumed', ?)`).run(NOW);
    run(other);
    run(subscription('subscription.paid', { sub: 'sub_7', periodEnd: NOW + 28 * DAY, at: NOW + 1000, metadata: null }));
    expect(db.prepare(`SELECT plan_expires_at FROM workspaces WHERE id = 'ws_assumed'`).get()).toEqual({ plan_expires_at: NOW + 28 * DAY + RENEWAL_GRACE_MS });
  });

  it('grants nothing when a payment event is finally processed after its month has passed', () => {
    // The product id was misconfigured when the customer paid; the operator resends the event a quarter later.
    const paid = checkout('prod_new_pro');
    expect(run(paid)).toBe('ignored_unknown_product');
    const later = NOW + 90 * DAY;
    expect(processBillingEvent(db, paid, { ...ENV, CREEM_PRODUCT_PRO: 'prod_new_pro' }, later)).toBe('ignored_period_ended');
    expect(ws()).toMatchObject({ plan: 'free', plan_expires_at: null });
  });

  it('keeps the confirmed date when a later status event states no period', () => {
    run(checkout('prod_pro'));
    run(subscription('subscription.paid', { periodEnd: NOW + 30 * DAY }));
    const confirmed = NOW + 30 * DAY + RENEWAL_GRACE_MS;
    expect(run(subscription('subscription.active', { periodEnd: null, at: NOW + 2000 }))).toBe('plan_granted');
    expect(run(subscription('subscription.update', { periodEnd: null, product: 'prod_biz', at: NOW + 3000 }))).toBe('plan_granted');
    expect(ws()).toMatchObject({ plan: 'business', plan_expires_at: confirmed });
    // A payment is different: it buys a month from when it was made.
    expect(run(subscription('subscription.paid', { periodEnd: null, product: 'prod_biz', at: NOW + 20 * DAY }), NOW + 20 * DAY)).toBe('plan_granted');
    expect(ws().plan_expires_at).toBe(NOW + 20 * DAY + ASSUMED);
  });

  it('reads the period from the last transaction when the subscription itself states none', () => {
    const event = subscription('subscription.paid', { periodEnd: null });
    event.object!.last_transaction = { id: 'tran_1', period_end: NOW + 28 * DAY };
    expect(run(event)).toBe('plan_granted');
    expect(ws().plan_expires_at).toBe(NOW + 28 * DAY + RENEWAL_GRACE_MS);
    const viaCheckout = secondCheckout('prod_biz', NOW + 2000, 'sub_1');
    (viaCheckout.object!.subscription as Record<string, unknown>).current_period_end_date = new Date(NOW + 29 * DAY).toISOString();
    expect(run(viaCheckout)).toBe('plan_granted');
    expect(ws()).toMatchObject({ plan: 'business', plan_expires_at: NOW + 29 * DAY + RENEWAL_GRACE_MS });
  });

  it('remembers the period end of a scheduled cancellation', () => {
    run(checkout('prod_pro'));
    const periodEnd = NOW + 12 * DAY;
    expect(run(subscription('subscription.scheduled_cancel', { periodEnd, at: NOW + 2000 }))).toBe('cancel_scheduled');
    expect(ws()).toMatchObject({ plan: 'pro', plan_status: 'canceling', plan_expires_at: periodEnd });
    // Access ends on that date even if the closing subscription.canceled is lost.
    expect(effectivePlan(ws(), periodEnd - 1)).toBe('pro');
    expect(effectivePlan(ws(), periodEnd)).toBe('free');
    expect(limitsFor(ws(), periodEnd)).toEqual(limitsFor({ plan: 'free', plan_expires_at: null }));
  });

  it('resumes a cancellation that was withdrawn', () => {
    run(checkout('prod_pro'));
    run(subscription('subscription.scheduled_cancel', { periodEnd: NOW + 12 * DAY, at: NOW + 2000 }));
    expect(run(subscription('subscription.paid', { periodEnd: NOW + 42 * DAY, at: NOW + 3000 }))).toBe('plan_granted');
    expect(ws()).toMatchObject({ plan_status: 'active', plan_expires_at: NOW + 42 * DAY + RENEWAL_GRACE_MS });
  });
});

describe('event ordering and ownership', () => {
  it.each([
    ['subscription.canceled', 'canceled', 'access_until_period_end'],
    ['subscription.scheduled_cancel', 'canceling', 'cancel_scheduled'],
  ])('%s that overtakes its own payment event still gives the customer the time they paid for', (type, state, outcome) => {
    const periodEnd = NOW + 20 * DAY;
    // Delivered first, although it happened later.
    expect(run(subscription(type, { status: state === 'canceled' ? 'canceled' : 'scheduled_cancel', periodEnd, at: NOW + 5000 }))).toBe(outcome);
    expect(ws()).toMatchObject({ plan: 'pro', plan_status: state, plan_expires_at: periodEnd, billing_subscription_id: 'sub_1', billing_event_at: NOW + 5000 });
    expect(listAudit(db, t.workspace.id)[0]!.detail).toBe(`free → pro (${type}); access until 2027-01-14`);
    // The payment that happened before it arrives afterwards and must not re-activate the subscription.
    const paid = subscription('subscription.paid', { periodEnd, at: NOW + 1000 });
    expect(run(paid)).toBe('ignored_out_of_order');
    expect(run(paid)).toBe('duplicate');
    expect(ws()).toMatchObject({ plan: 'pro', plan_status: state, plan_expires_at: periodEnd });
    expect(effectivePlan(ws(), periodEnd - 1)).toBe('pro');
    expect(effectivePlan(ws(), periodEnd)).toBe('free');
    expect(ledger()).toMatchObject({ workspace_id: t.workspace.id, state, event_at: NOW + 5000 });
  });

  it.each([
    ['subscription.expired', 'expired'],
    ['subscription.paused', 'paused'],
    ['subscription.canceled', 'canceled'],
  ])('%s delivered before the payment it follows leaves the workspace on Free for good', (type, state) => {
    expect(run(subscription(type, { status: state, periodEnd: NOW - 1000, at: NOW + 5000 }))).toBe('ignored_other_subscription');
    expect(ws()).toMatchObject({ plan: 'free', plan_status: 'none', billing_event_at: 0 });
    expect(ledger()).toMatchObject({ state, event_at: NOW + 5000 });
    // Its payment and checkout (both older) arrive late: the subscription is already over.
    const paid = subscription('subscription.paid', { at: NOW + 1000 });
    expect(run(paid)).toBe('ignored_out_of_order');
    expect(run(checkout('prod_pro', { created_at: NOW }))).toBe('ignored_out_of_order');
    expect(run(paid)).toBe('duplicate');
    expect(ws()).toMatchObject({ plan: 'free', billing_subscription_id: null });
    // Only something that really happened afterwards (the customer resumed) brings it back.
    expect(run(subscription('subscription.paid', { at: NOW + 9000 }))).toBe('plan_granted');
    expect(ws()).toMatchObject({ plan: 'pro', billing_subscription_id: 'sub_1' });
  });

  it('lets the event that ends a subscription win over a grant with the same timestamp, in either order', () => {
    const at = NOW + 5000;
    const ended = () => subscription('subscription.expired', { status: 'expired', at });
    const paid = () => subscription('subscription.paid', { at });
    expect(run(ended())).toBe('ignored_other_subscription');
    expect(run(paid())).toBe('ignored_out_of_order');
    expect(ws().plan).toBe('free');

    db.prepare('DELETE FROM billing_subscriptions').run();
    expect(run(paid())).toBe('plan_granted');
    expect(run(ended())).toBe('plan_revoked');
    expect(ws()).toMatchObject({ plan: 'free', plan_status: 'expired' });
  });

  it('does not adopt a cancellation for another subscription while the workspace runs on a live one', () => {
    run(checkout('prod_pro'));
    expect(run(subscription('subscription.canceled', { sub: 'sub_9', product: 'prod_biz', status: 'canceled', periodEnd: NOW + 20 * DAY, at: NOW + 5000 }))).toBe('ignored_other_subscription');
    expect(ws()).toMatchObject({ plan: 'pro', plan_status: 'active', billing_subscription_id: 'sub_1' });
  });

  it('does not adopt a cancellation for a product it does not sell, or one it cannot attribute', () => {
    expect(run(subscription('subscription.canceled', { product: 'prod_other', status: 'canceled', periodEnd: NOW + 20 * DAY }))).toBe('ignored_unknown_product');
    expect(run(subscription('subscription.canceled', { sub: 'sub_7', status: 'canceled', periodEnd: NOW + 20 * DAY, metadata: null }))).toBe('ignored_unknown_workspace');
    expect(ws()).toMatchObject({ plan: 'free', billing_subscription_id: null });
  });

  it('never lets one subscription unlock a second workspace', async () => {
    const other = await makeTenant(db);
    run(checkout('prod_pro'));
    // Same subscription, replayed with another workspace in its metadata.
    expect(run(checkout('prod_biz', { created_at: NOW + 1000 }, other.workspace.id))).toBe('plan_granted');
    expect(run(subscription('subscription.paid', { product: 'prod_biz', at: NOW + 2000, metadata: { workspace_id: other.workspace.id } }))).toBe('plan_granted');
    expect(reload(db, other).workspace).toMatchObject({ plan: 'free', billing_subscription_id: null });
    expect(ws()).toMatchObject({ plan: 'business', billing_subscription_id: 'sub_1' });
    expect(count(db, 'workspaces', `billing_subscription_id = 'sub_1'`)).toBe(1);
    // The database refuses it as well.
    expect(() => db.prepare(`UPDATE workspaces SET billing_subscription_id = 'sub_1' WHERE id = ?`).run(other.workspace.id)).toThrow(/UNIQUE/);
  });

  it('keeps a subscription with the workspace it was first bound to, whatever happens to that workspace later', async () => {
    const other = await makeTenant(db);
    run(checkout('prod_pro'));
    run(secondCheckout('prod_biz', NOW + 1000));
    expect(ws().billing_subscription_id).toBe('sub_2');
    // sub_1 no longer backs the first workspace, but it still cannot be moved to another one.
    expect(run(secondCheckout('prod_biz', NOW + 2000, 'sub_1', other.workspace.id))).toBe('ignored_other_subscription');
    expect(run(subscription('subscription.paid', { product: 'prod_biz', at: NOW + 3000, metadata: { workspace_id: other.workspace.id } }))).toBe('ignored_other_subscription');
    expect(reload(db, other).workspace).toMatchObject({ plan: 'free', billing_subscription_id: null });
    expect(ledger('sub_1')).toMatchObject({ workspace_id: t.workspace.id, state: 'superseded' });
  });
});

describe('a second checkout while a subscription is still being billed', () => {
  beforeEach(() => {
    run(checkout('prod_pro'));
  });

  it('moves the workspace to the new subscription and marks the old one for cancellation', () => {
    expect(run(secondCheckout())).toBe('plan_granted');
    expect(ws()).toMatchObject({ plan: 'business', billing_subscription_id: 'sub_2' });
    expect(ledger('sub_1')).toMatchObject({ workspace_id: t.workspace.id, state: 'superseded', cancel_requested_at: null });
    expect(ledger('sub_2')).toMatchObject({ workspace_id: t.workspace.id, state: 'active' });
    expect(listAudit(db, t.workspace.id).map((a) => a.detail)).toContain('subscription sub_1 was replaced by sub_2 while still live; it is being cancelled');
  });

  it('cancels the replaced subscription at Creem, once, after confirming that the new one is running', async () => {
    run(secondCheckout());
    const api = creemApi({ sub_1: 'active', sub_2: 'active' });
    expect(await sweep(api)).toBe(1);
    expect(calls(api)).toEqual(['GET /v1/subscriptions?subscription_id=sub_2', 'GET /v1/subscriptions?subscription_id=sub_1', 'POST /v1/subscriptions/sub_1/cancel']);
    const [, init] = api.mock.calls[2] as unknown as [string, RequestInit];
    expect((init.headers as Record<string, string>)['x-api-key']).toBe('creem_live_key');
    expect(JSON.parse(init.body as string)).toEqual({ mode: 'immediate' });
    expect(ledger('sub_1')).toMatchObject({ state: 'superseded', cancel_requested_at: NOW + 5000 });
    expect(listAudit(db, t.workspace.id)[0]).toMatchObject({ actor_type: 'system', detail: 'replaced subscription sub_1 cancelled at Creem; refund its last charge there if the customer paid twice' });
    // Nothing left to cancel, and the subscription the workspace runs on is never touched.
    const again = creemApi({ sub_1: 'canceled', sub_2: 'active' });
    expect(await sweep(again)).toBe(0);
    expect(again).not.toHaveBeenCalled();
    expect(ws()).toMatchObject({ plan: 'business', plan_status: 'active', billing_subscription_id: 'sub_2' });
  });

  it('cancels the right one whichever checkout webhook is delivered first', async () => {
    // Two checkouts were paid, at NOW (sub_1) and NOW + 1000 (sub_2). This time the newer one arrives first.
    const other = await makeTenant(db);
    expect(run(secondCheckout('prod_biz', NOW + 1000, 'sub_b', other.workspace.id))).toBe('plan_granted');
    expect(run(secondCheckout('prod_pro', NOW, 'sub_a', other.workspace.id))).toBe('ignored_other_subscription');
    expect(reload(db, other).workspace).toMatchObject({ plan: 'business', billing_subscription_id: 'sub_b' });
    // The one that lost is on record and queued, not forgotten.
    expect(ledger('sub_a')).toMatchObject({ workspace_id: other.workspace.id, state: 'superseded', cancel_requested_at: null });
    expect(listAudit(db, other.workspace.id).map((a) => a.detail)).toContain('subscription sub_a was also paid for while sub_b is running; it is being cancelled');
    const api = creemApi({ sub_a: 'active', sub_b: 'active', sub_1: 'active' });
    expect(await sweep(api)).toBe(1);
    expect(calls(api)).toContain('POST /v1/subscriptions/sub_a/cancel');
    expect(calls(api)).not.toContain('POST /v1/subscriptions/sub_b/cancel');
    // Its own later events change nothing.
    expect(run(subscription('subscription.paid', { sub: 'sub_a', at: NOW + 9000, metadata: { workspace_id: other.workspace.id } }))).toBe('ignored_other_subscription');
    expect(reload(db, other).workspace).toMatchObject({ plan: 'business', billing_subscription_id: 'sub_b' });
  });

  it('does not treat an old checkout that is sent again as a new purchase', async () => {
    // Pro (sub_1) is cancelled mid-period, then the customer buys Business (sub_2).
    run(subscription('subscription.canceled', { status: 'canceled', periodEnd: NOW + 10 * DAY, at: NOW + 1000 }));
    expect(run(secondCheckout('prod_biz', NOW + 2000))).toBe('plan_granted');
    expect(ledger('sub_1')).toMatchObject({ state: 'canceled' });
    // An operator resends the original Pro checkout; Creem gives it a new id and a new timestamp.
    const resent = checkout('prod_pro', { created_at: NOW + 3 * DAY });
    expect(run(resent, NOW + 3 * DAY)).toBe('ignored_out_of_order');
    expect(ws()).toMatchObject({ plan: 'business', plan_status: 'active', billing_subscription_id: 'sub_2' });
    expect(ledger('sub_2')).toMatchObject({ state: 'active', cancel_requested_at: null });
    const api = creemApi({ sub_1: 'canceled', sub_2: 'active' });
    expect(await sweep(api, NOW + 3 * DAY)).toBe(0);
    expect(calls(api).filter((c) => c.startsWith('POST'))).toEqual([]);
    // Nor does it bring back a subscription that ended, when nothing else is running.
    run(subscription('subscription.canceled', { sub: 'sub_2', product: 'prod_biz', status: 'canceled', periodEnd: NOW, at: NOW + 4 * DAY }), NOW + 4 * DAY);
    expect(run(checkout('prod_pro', { created_at: NOW + 5 * DAY }), NOW + 5 * DAY)).toBe('ignored_out_of_order');
    expect(ws()).toMatchObject({ plan: 'free', billing_subscription_id: 'sub_2' });
  });

  it('never cancels a subscription unless the one replacing it is running at Creem', async () => {
    run(secondCheckout());
    // The "replacement" turns out to be dead at Creem while the replaced one is alive and paid.
    const api = creemApi({ sub_1: { status: 'active', product: 'prod_pro', periodEnd: NOW + 20 * DAY }, sub_2: 'canceled' });
    expect(await sweep(api)).toBe(1);
    expect(calls(api)).toEqual(['GET /v1/subscriptions?subscription_id=sub_2', 'GET /v1/subscriptions?subscription_id=sub_1']);
    // The workspace is put back on the subscription that is really paying.
    expect(ws()).toMatchObject({ plan: 'pro', plan_status: 'active', billing_subscription_id: 'sub_1', plan_expires_at: NOW + 20 * DAY + RENEWAL_GRACE_MS });
    expect(ledger('sub_1')).toMatchObject({ state: 'active', cancel_requested_at: null });
    expect(ledger('sub_2')).toMatchObject({ state: 'canceled' });
    expect(listAudit(db, t.workspace.id)[0]!.detail).toBe('subscription sub_2 is not running at Creem (canceled); the workspace stays on sub_1 (pro), which was not cancelled');
    // Its renewals count again.
    expect(run(subscription('subscription.paid', { periodEnd: NOW + 50 * DAY, at: NOW + 20 * DAY }), NOW + 20 * DAY)).toBe('plan_granted');
  });

  it('leaves both alone while Creem cannot say which one is running', async () => {
    run(secondCheckout());
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    for (const api of [creemApi({ sub_1: 'active', sub_2: 503 }), creemApi({ sub_1: 503, sub_2: 'active' }), creemApi({ sub_1: 'past_due', sub_2: 'past_due' })]) {
      expect(await sweep(api, NOW + 30 * DAY)).toBe(0);
      expect(calls(api).filter((c) => c.startsWith('POST'))).toEqual([]);
      db.prepare('UPDATE billing_subscriptions SET cancel_next_at = 0').run();
    }
    spy.mockRestore();
    expect(ws()).toMatchObject({ plan: 'business', billing_subscription_id: 'sub_2' });
    expect(ledger('sub_1')).toMatchObject({ state: 'superseded', cancel_requested_at: null });
  });

  it('keeps trying until Creem confirms, with growing pauses', async () => {
    run(secondCheckout());
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const failing = creemApi({ sub_1: 'active', sub_2: 'active' }, 503);
    expect(await sweep(failing, NOW + 5000)).toBe(0);
    expect(ledger('sub_1')).toMatchObject({ cancel_requested_at: null });
    const attempt = () => db.prepare(`SELECT cancel_attempts AS attempts, cancel_next_at AS next FROM billing_subscriptions WHERE id = 'sub_1'`).get() as { attempts: number; next: number };
    expect(attempt()).toEqual({ attempts: 1, next: NOW + 5000 + 5 * 60_000 });
    // Not due yet: nothing is asked.
    const early = creemApi({ sub_1: 'active', sub_2: 'active' });
    expect(await sweep(early, NOW + 60_000)).toBe(0);
    expect(early).not.toHaveBeenCalled();
    expect(await sweep(creemApi({ sub_1: 'active', sub_2: 'active' }, 503), NOW + DAY)).toBe(0);
    expect(attempt()).toEqual({ attempts: 2, next: NOW + DAY + 10 * 60_000 });
    // Without API access nothing is attempted or recorded as done.
    expect(await cancelSupersededSubscriptions(db, ENV, creemApi({ sub_1: 'active', sub_2: 'active' }) as unknown as typeof fetch, NOW + 2 * DAY)).toBe(0);
    spy.mockRestore();
    expect(await sweep(creemApi({ sub_1: 'active', sub_2: 'active' }), NOW + 2 * DAY)).toBe(1);
    expect(ledger('sub_1')).toMatchObject({ cancel_requested_at: NOW + 2 * DAY });
    // A subscription Creem no longer knows, or has already ended, needs no cancelling.
    run(secondCheckout('prod_biz', NOW + 3 * DAY, 'sub_3'), NOW + 3 * DAY);
    const gone = creemApi({ sub_2: 404, sub_3: 'active' });
    expect(await sweep(gone, NOW + 3 * DAY)).toBe(1);
    expect(calls(gone).filter((c) => c.startsWith('POST'))).toEqual([]);
    expect(ledger('sub_2')).toMatchObject({ state: 'superseded', cancel_requested_at: NOW + 3 * DAY });
  });

  it('does not let subscriptions that cannot be cancelled hold up the others', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const insert = db.prepare(`INSERT INTO billing_subscriptions (id, workspace_id, state, event_at, created_at) VALUES (?, ?, 'superseded', ?, ?)`);
    for (let i = 0; i < 25; i++) insert.run(`stuck_${String(i).padStart(2, '0')}`, t.workspace.id, NOW, NOW - 1000 + i);
    const api = (ok: string[]) => creemApi(Object.fromEntries([['sub_1', 'active'], ['sub_2', 'active'], ...Array.from({ length: 25 }, (_, i) => [`stuck_${String(i).padStart(2, '0')}`, 'active'])]), (id) => (ok.includes(id) ? 200 : 503));
    expect(await sweep(api([]), NOW + 1000)).toBe(0);
    // A new one is queued behind twenty-five that keep failing.
    run(secondCheckout('prod_biz', NOW + 2000), NOW + 2000);
    const next = api(['sub_1']);
    expect(await sweep(next, NOW + 3000)).toBe(1);
    expect(calls(next)).toContain('POST /v1/subscriptions/sub_1/cancel');
    expect(ledger('sub_1')).toMatchObject({ cancel_requested_at: NOW + 3000 });
    spy.mockRestore();
  });

  it('ignores everything the replaced subscription reports afterwards, including its own cancellation', () => {
    run(secondCheckout());
    expect(run(subscription('subscription.canceled', { sub: 'sub_1', status: 'canceled', periodEnd: NOW + 20 * DAY, at: NOW + 6000 }))).toBe('ignored_other_subscription');
    expect(run(subscription('subscription.paid', { sub: 'sub_1', at: NOW + 7000 }))).toBe('ignored_other_subscription');
    expect(run(secondCheckout('prod_pro', NOW + 8000, 'sub_1'))).toBe('ignored_other_subscription');
    expect(ws()).toMatchObject({ plan: 'business', plan_status: 'active', billing_subscription_id: 'sub_2' });
    expect(ledger('sub_1')).toMatchObject({ state: 'superseded' });
  });

  it('queues nothing when the new checkout follows a subscription that Creem cancelled', async () => {
    run(subscription('subscription.canceled', { status: 'canceled', periodEnd: NOW - 1000, at: NOW + 1000 }));
    run(secondCheckout('prod_biz', NOW + 2000));
    expect(ledger('sub_1')).toMatchObject({ state: 'canceled' });
    expect(listAudit(db, t.workspace.id).some((a) => a.detail?.includes('replaced'))).toBe(false);
    const api = creemApi({ sub_1: 'canceled', sub_2: 'active' });
    expect(await sweep(api)).toBe(0);
    expect(api).not.toHaveBeenCalled();
  });

  it('cancels an expired or paused subscription that was replaced, because Creem may still retry its payment', async () => {
    run(subscription('subscription.expired', { status: 'expired', at: NOW + 1000 }));
    expect(ws()).toMatchObject({ plan: 'free', plan_status: 'expired' });
    expect(run(secondCheckout('prod_biz', NOW + 2000))).toBe('plan_granted');
    expect(ledger('sub_1')).toMatchObject({ state: 'superseded', cancel_requested_at: null });
    expect(listAudit(db, t.workspace.id).map((a) => a.detail)).toContain('subscription sub_1 was replaced by sub_2; it is being cancelled in case it can still charge');
    // The retried payment of the old subscription succeeds before the cancellation got through.
    expect(run(subscription('subscription.paid', { sub: 'sub_1', at: NOW + 3000 }))).toBe('ignored_other_subscription');
    expect(ws()).toMatchObject({ plan: 'business', billing_subscription_id: 'sub_2' });
    const api = creemApi({ sub_1: 'active', sub_2: 'active' });
    expect(await sweep(api)).toBe(1);
    expect(calls(api)).toContain('POST /v1/subscriptions/sub_1/cancel');
  });

  it('queues a subscription of the same workspace that turns out to be paid for next to the running one', async () => {
    // sub_9 was this workspace's subscription once; the ledger knows it, the workspace has moved on.
    db.prepare(`INSERT INTO billing_subscriptions (id, workspace_id, state, event_at, created_at) VALUES ('sub_9', ?, 'expired', ?, ?)`).run(t.workspace.id, NOW - DAY, NOW - DAY);
    expect(run(subscription('subscription.paid', { sub: 'sub_9', at: NOW + 4000, metadata: null }))).toBe('ignored_other_subscription');
    expect(ws()).toMatchObject({ plan: 'pro', billing_subscription_id: 'sub_1' });
    expect(ledger('sub_9')).toMatchObject({ state: 'superseded', cancel_requested_at: null });
    // A status event of a subscription nobody here has seen proves no payment: it is only ignored.
    expect(run(subscription('subscription.active', { sub: 'sub_x', product: 'prod_biz', at: NOW + 5000 }))).toBe('ignored_other_subscription');
    expect(ledger('sub_x')).toBeUndefined();
  });
});

describe('idempotency (billing_events)', () => {
  it('processes an event again once the reason it was ignored has been fixed', () => {
    // The product id was not configured yet when the payment came in.
    const paid = checkout('prod_new_pro');
    expect(run(paid)).toBe('ignored_unknown_product');
    expect(ws().plan).toBe('free');
    // The operator fixes CREEM_PRODUCT_PRO and resends the event from Creem.
    expect(processBillingEvent(db, paid, { ...ENV, CREEM_PRODUCT_PRO: 'prod_new_pro' }, NOW)).toBe('plan_granted');
    expect(ws().plan).toBe('pro');
    expect(db.prepare('SELECT outcome FROM billing_events WHERE id = ?').get(paid.id)).toEqual({ outcome: 'plan_granted' });
    expect(count(db, 'billing_events')).toBe(1);
    // From here on it is an ordinary duplicate.
    expect(processBillingEvent(db, paid, { ...ENV, CREEM_PRODUCT_PRO: 'prod_new_pro' }, NOW)).toBe('duplicate');
  });

  it('processes an event again once its workspace exists', () => {
    const orphan = checkout('prod_pro', {}, 'ws_restored_later');
    expect(run(orphan)).toBe('ignored_unknown_workspace');
    expect(run(orphan)).toBe('ignored_unknown_workspace');
    expect(count(db, 'billing_events')).toBe(1);
    // The workspace appears (e.g. restored from a backup) and the event is resent.
    db.prepare(`INSERT INTO workspaces (id, name, created_at) VALUES ('ws_restored_later', 'Restored', ?)`).run(NOW);
    expect(run(orphan)).toBe('plan_granted');
    expect(db.prepare(`SELECT plan, billing_subscription_id FROM workspaces WHERE id = 'ws_restored_later'`).get()).toEqual({ plan: 'pro', billing_subscription_id: 'sub_1' });
    expect(db.prepare('SELECT outcome, workspace_id FROM billing_events WHERE id = ?').get(orphan.id)).toEqual({ outcome: 'plan_granted', workspace_id: 'ws_restored_later' });
    expect(run(orphan)).toBe('duplicate');
    expect(count(db, 'billing_events')).toBe(1);
    expect(ws().plan).toBe('free');
  });

  it('remembers a wind-down it could not attribute, so that an older payment cannot revive the subscription', () => {
    const orphan = subscription('subscription.expired', { status: 'expired', at: NOW + 5000, metadata: { workspace_id: 'ws_restored_later' } });
    expect(run(orphan)).toBe('ignored_unknown_workspace');
    expect(ledger()).toMatchObject({ workspace_id: null, state: 'expired', event_at: NOW + 5000 });
    // The older payment says whose subscription it is, but it stays ended.
    expect(run(subscription('subscription.paid', { at: NOW + 1000 }))).toBe('ignored_out_of_order');
    expect(ledger()).toMatchObject({ workspace_id: t.workspace.id, state: 'expired' });
    expect(ws()).toMatchObject({ plan: 'free', billing_subscription_id: null });
    // Resending the wind-down once the workspace is known still changes no plan: there was none to end.
    expect(run(orphan)).toBe('ignored_other_subscription');
    expect(run(orphan)).toBe('duplicate');
    expect(ws().plan).toBe('free');
  });

  it.each([
    ['subscription.scheduled_cancel', 'scheduled_cancel', 'canceling', 'cancel_scheduled', 'set to cancel'],
    ['subscription.canceled', 'canceled', 'canceled', 'access_until_period_end', 'cancelled'],
  ])('gives the paid time of an unattributed %s to the workspace its older payment names', (type, status, state, outcome, wording) => {
    const periodEnd = NOW + 30 * DAY;
    // The wind-down arrives first and names no workspace at all.
    expect(run(subscription(type, { status, periodEnd, at: NOW + 5000, metadata: null }))).toBe('ignored_unknown_workspace');
    expect(ledger()).toMatchObject({ workspace_id: null, state, period_end: periodEnd });
    expect(ws().plan).toBe('free');
    // The payment that happened before it arrives afterwards, with the workspace in its metadata.
    const paid = subscription('subscription.paid', { periodEnd, at: NOW + 1000 });
    expect(run(paid)).toBe(outcome);
    expect(ws()).toMatchObject({ plan: 'pro', plan_status: state, plan_expires_at: periodEnd, billing_subscription_id: 'sub_1', billing_event_at: NOW + 5000 });
    expect(ledger()).toMatchObject({ workspace_id: t.workspace.id, state, event_at: NOW + 5000 });
    expect(listAudit(db, t.workspace.id)[0]!.detail).toBe(`free → pro (subscription sub_1 is ${wording}); access until 2027-01-24`);
    expect(effectivePlan(ws(), periodEnd - 1)).toBe('pro');
    expect(effectivePlan(ws(), periodEnd)).toBe('free');
    expect(run(paid)).toBe('duplicate');
    // It is winding down: the subscription is not active again, and a later stale payment changes nothing.
    expect(run(subscription('subscription.paid', { periodEnd, at: NOW + 2000 }))).toBe('ignored_out_of_order');
    expect(ws()).toMatchObject({ plan_status: state, plan_expires_at: periodEnd });
  });

  it('does not hand a cancelled subscription to a workspace that is running on another one', () => {
    run(checkout('prod_pro'));
    // No metadata, but the customer is known: it is this workspace's, and this workspace is busy.
    expect(run(subscription('subscription.canceled', { sub: 'sub_8', product: 'prod_biz', status: 'canceled', periodEnd: NOW + 30 * DAY, at: NOW + 5000, metadata: null }))).toBe('ignored_other_subscription');
    expect(run(subscription('subscription.paid', { sub: 'sub_8', product: 'prod_biz', at: NOW + 1000 }))).toBe('ignored_out_of_order');
    expect(ws()).toMatchObject({ plan: 'pro', billing_subscription_id: 'sub_1' });
    expect(ledger('sub_8')).toMatchObject({ workspace_id: t.workspace.id, state: 'canceled' });
  });

  it('processes a redelivered event exactly once', () => {
    const event = checkout('prod_pro');
    expect(run(event)).toBe('plan_granted');
    db.prepare(`UPDATE workspaces SET plan = 'free' WHERE id = ?`).run(t.workspace.id); // would be re-upgraded if replayed
    expect(run(event)).toBe('duplicate');
    expect(ws().plan).toBe('free');
    expect(count(db, 'billing_events')).toBe(1);
    expect(listAudit(db, t.workspace.id).filter((a) => a.action === 'billing.plan_changed')).toHaveLength(1);
  });

  it('records every event with its outcome, including irrelevant ones', () => {
    n += 1;
    expect(run({ id: `evt_refund_${n}`, eventType: 'refund.created', created_at: NOW, object: { id: 'ref_1', object: 'refund' } })).toBe('recorded');
    expect(db.prepare('SELECT event_type, outcome FROM billing_events').all()).toEqual([{ event_type: 'refund.created', outcome: 'recorded' }]);
    expect(ws().plan).toBe('free');
  });
});

describe('cancellation and expiry', () => {
  beforeEach(() => {
    run(checkout('prod_pro'));
  });

  it('keeps paid access until the period end when cancelled mid-period', () => {
    const periodEnd = NOW + 10 * DAY;
    expect(run(subscription('subscription.canceled', { status: 'canceled', periodEnd }))).toBe('access_until_period_end');
    expect(ws()).toMatchObject({ plan: 'pro', plan_status: 'canceled', plan_expires_at: periodEnd });
    expect(effectivePlan(ws(), periodEnd - 1)).toBe('pro');
    expect(effectivePlan(ws(), periodEnd)).toBe('free');
  });

  it('downgrades immediately when the cancellation takes effect at period end', () => {
    expect(run(subscription('subscription.canceled', { status: 'canceled', periodEnd: NOW - 1000 }))).toBe('plan_revoked');
    expect(ws()).toMatchObject({ plan: 'free', plan_status: 'canceled' });
    expect(listAudit(db, t.workspace.id)[0]!.detail).toBe('pro → free (subscription.canceled)');
  });

  it.each([
    ['subscription.expired', 'expired'],
    ['subscription.paused', 'paused'],
  ])('%s downgrades to Free', (type, status) => {
    expect(run(subscription(type))).toBe('plan_revoked');
    expect(ws()).toMatchObject({ plan: 'free', plan_status: status });
  });

  it('marks a scheduled cancellation without removing access', () => {
    expect(run(subscription('subscription.scheduled_cancel'))).toBe('cancel_scheduled');
    expect(ws()).toMatchObject({ plan: 'pro', plan_status: 'canceling' });
  });

  it('restores the plan when a payment arrives after an expiry', () => {
    run(subscription('subscription.expired', { at: NOW + 1000 }));
    expect(run(subscription('subscription.paid', { at: NOW + 2000 }))).toBe('plan_granted');
    expect(ws()).toMatchObject({ plan: 'pro', plan_status: 'active' });
  });

  /** A second checkout (new subscription sub_2 for Business) while Pro subscription sub_1 is still running. */
  function switchToBusinessViaNewCheckout() {
    const event = checkout('prod_biz', { created_at: NOW + 1000 });
    (event.object!.subscription as { id: string }).id = 'sub_2';
    expect(run(event)).toBe('plan_granted');
    expect(ws()).toMatchObject({ plan: 'business', billing_subscription_id: 'sub_2' });
  }

  it('ignores the old subscription being cancelled after a switch to a new one', () => {
    switchToBusinessViaNewCheckout();
    expect(run(subscription('subscription.canceled', { sub: 'sub_1', status: 'canceled', periodEnd: NOW - 1, at: NOW + 2000 }))).toBe('ignored_other_subscription');
    expect(ws().plan).toBe('business');
  });

  it.each(['subscription.paid', 'subscription.active', 'subscription.update'])('a later %s of the superseded subscription cannot overwrite the newer plan', (type) => {
    switchToBusinessViaNewCheckout();
    // Genuinely newer event (a renewal of the old Pro subscription), so the timestamp guard alone would not stop it.
    expect(run(subscription(type, { sub: 'sub_1', product: 'prod_pro', at: NOW + 40 * DAY }), NOW + 40 * DAY)).toBe('ignored_other_subscription');
    expect(ws()).toMatchObject({ plan: 'business', billing_subscription_id: 'sub_2' });
  });

  it('only a completed checkout may replace a live subscription', () => {
    expect(run(subscription('subscription.active', { sub: 'sub_2', product: 'prod_biz', at: NOW + 1000 }))).toBe('ignored_other_subscription');
    expect(ws()).toMatchObject({ plan: 'pro', billing_subscription_id: 'sub_1' });
  });

  it('accepts a brand-new subscription once the previous one has ended', () => {
    run(subscription('subscription.expired', { at: NOW + 1000 }));
    expect(run(subscription('subscription.active', { sub: 'sub_2', product: 'prod_biz', at: NOW + 2000 }))).toBe('plan_granted');
    expect(ws()).toMatchObject({ plan: 'business', billing_subscription_id: 'sub_2' });
  });

  it('ignores a stale event that arrives after a newer one', () => {
    run(subscription('subscription.paid', { at: NOW + 60_000 }));
    expect(run(subscription('subscription.expired', { at: NOW + 30_000 }))).toBe('ignored_out_of_order');
    expect(ws().plan).toBe('pro');
  });
});

describe('startPlanChange (checkout vs. in-place upgrade)', () => {
  const BILLING_ENV = { ...ENV, APP_URL: 'https://quotesign.test', BILLING_PROVIDER: 'creem', CREEM_API_KEY: 'creem_live_key', CREEM_WEBHOOK_SECRET: 'integration-test-webhook-secret' };
  const buyer = () => ({ ...t.actor, email: t.user.email });

  it('opens a new checkout when the workspace has no running subscription', async () => {
    const fetchMock = vi.fn(async () => Response.json({ checkout_url: 'https://checkout.creem.io/ch_9' }));
    const res = await startPlanChange(db, ws(), buyer(), 'pro', BILLING_ENV, fetchMock as unknown as typeof fetch, NOW);
    expect(res).toEqual({ kind: 'checkout', url: 'https://checkout.creem.io/ch_9' });
    expect((fetchMock.mock.calls[0] as unknown as [string])[0]).toBe('https://api.creem.io/v1/checkouts');
    expect(ws().plan).toBe('free'); // granted later, by webhook
  });

  it('upgrades the existing subscription in place instead of creating a second one', async () => {
    run(checkout('prod_pro'));
    const paidThrough = ws().plan_expires_at;
    expect(paidThrough).toBe(NOW + ASSUMED);
    const fetchMock = vi.fn(async () => Response.json({ id: 'sub_1', object: 'subscription', status: 'active', product: { id: 'prod_biz' } }));
    const res = await startPlanChange(db, ws(), buyer(), 'business', BILLING_ENV, fetchMock as unknown as typeof fetch, NOW + 5000);
    expect(res).toEqual({ kind: 'upgraded', plan: 'business' });
    // Creem stated no period: the date already paid for stays, it is never removed.
    expect(ws().plan_expires_at).toBe(paidThrough);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://api.creem.io/v1/subscriptions/sub_1/upgrade');
    expect(JSON.parse(init.body as string)).toEqual({ product_id: 'prod_biz', update_behavior: 'proration-charge-immediately' });
    expect(ws()).toMatchObject({ plan: 'business', plan_status: 'active', billing_subscription_id: 'sub_1' });
    expect(listAudit(db, t.workspace.id)[0]!.detail).toBe('pro → business (subscription upgrade)');
    // The confirming webhook for the same subscription is consistent with the applied state.
    expect(run(subscription('subscription.update', { product: 'prod_biz', at: NOW + 6000 }))).toBe('plan_granted');
    expect(ws().plan).toBe('business');
  });

  it('takes the paid-through date from the upgrade response when Creem states one', async () => {
    run(checkout('prod_pro'));
    const periodEnd = NOW + 25 * DAY;
    const fetchMock = vi.fn(async () => Response.json({ id: 'sub_1', status: 'active', product: { id: 'prod_biz' }, current_period_end_date: new Date(periodEnd).toISOString() }));
    expect(await startPlanChange(db, ws(), buyer(), 'business', BILLING_ENV, fetchMock as unknown as typeof fetch, NOW + 5000)).toEqual({ kind: 'upgraded', plan: 'business' });
    expect(ws()).toMatchObject({ plan: 'business', plan_expires_at: periodEnd + RENEWAL_GRACE_MS });
    expect(effectivePlan(ws(), periodEnd + RENEWAL_GRACE_MS)).toBe('free');
  });

  it('leaves the plan untouched when Creem rejects or does not confirm the upgrade', async () => {
    run(checkout('prod_pro'));
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    for (const impl of [async () => new Response('no', { status: 422 }), async () => Response.json({ id: 'sub_1', product: { id: 'prod_pro' } })]) {
      await expectCode(() => startPlanChange(db, ws(), buyer(), 'business', BILLING_ENV, impl as unknown as typeof fetch, NOW + 5000), 'billing_failed');
    }
    spy.mockRestore();
    expect(ws()).toMatchObject({ plan: 'pro', billing_subscription_id: 'sub_1' });
  });

  it('never overwrites a webhook that was applied while the upgrade call was in flight', async () => {
    const upgraded = () => Response.json({ id: 'sub_1', object: 'subscription', status: 'active', product: { id: 'prod_biz' } });

    // The subscription is revoked while we wait on Creem: the revocation stands.
    run(checkout('prod_pro'));
    const revokedMeanwhile = vi.fn(async () => {
      run(subscription('subscription.expired', { status: 'expired', at: NOW + 6000 }), NOW + 6000);
      return upgraded();
    });
    expect(await startPlanChange(db, ws(), buyer(), 'business', BILLING_ENV, revokedMeanwhile as unknown as typeof fetch, NOW + 5000)).toEqual({ kind: 'pending' });
    expect(ws()).toMatchObject({ plan: 'free', plan_status: 'expired' });
    expect(listAudit(db, t.workspace.id).some((a) => a.detail?.includes('subscription upgrade'))).toBe(false);

    // Creem's own confirmation arrives first: already applied, reported as success, audited once.
    run(subscription('subscription.paid', { at: NOW + 7000 }), NOW + 7000);
    const confirmedMeanwhile = vi.fn(async () => {
      run(subscription('subscription.update', { product: 'prod_biz', at: NOW + 9000 }), NOW + 9000);
      return upgraded();
    });
    expect(await startPlanChange(db, ws(), buyer(), 'business', BILLING_ENV, confirmedMeanwhile as unknown as typeof fetch, NOW + 8000)).toEqual({ kind: 'upgraded', plan: 'business' });
    expect(ws()).toMatchObject({ plan: 'business', plan_status: 'active', billing_event_at: NOW + 9000 });
    expect(listAudit(db, t.workspace.id).filter((a) => a.detail?.startsWith('pro → business')).length).toBe(1);
  });

  it('refuses a same-tier or lower-tier "upgrade" without calling Creem', async () => {
    run(checkout('prod_biz'));
    const fetchMock = vi.fn();
    await expectCode(() => startPlanChange(db, ws(), buyer(), 'pro', BILLING_ENV, fetchMock as unknown as typeof fetch, NOW), 'invalid_state');
    await expectCode(() => startPlanChange(db, ws(), buyer(), 'business', BILLING_ENV, fetchMock as unknown as typeof fetch, NOW), 'invalid_state');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('treats a cancelled-and-lapsed subscription as gone and starts a fresh checkout', async () => {
    run(checkout('prod_pro'));
    run(subscription('subscription.canceled', { status: 'canceled', periodEnd: NOW + DAY, at: NOW + 1000 }));
    expect(hasLiveSubscription(ws(), NOW + 2000)).toBe(false);
    const fetchMock = vi.fn(async () => Response.json({ checkout_url: 'https://checkout.creem.io/ch_10' }));
    expect((await startPlanChange(db, ws(), buyer(), 'business', BILLING_ENV, fetchMock as unknown as typeof fetch, NOW + 2 * DAY)).kind).toBe('checkout');
    // Creem itself said it ended: there is nothing to ask.
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect((fetchMock.mock.calls[0] as unknown as [string])[0]).toBe('https://api.creem.io/v1/checkouts');
  });

  describe('when the plan lapsed locally but no webhook ever said the subscription ended', () => {
    const LATER = NOW + 45 * DAY;
    /** Answers the subscription lookup with `remote`, and everything else as Creem would. */
    const creem = (remote: Record<string, unknown> | number) =>
      vi.fn(async (url: string) => {
        if (url.includes('/v1/subscriptions?')) return typeof remote === 'number' ? new Response('no', { status: remote }) : Response.json({ id: 'sub_1', object: 'subscription', ...remote });
        if (url.endsWith('/upgrade')) return Response.json({ id: 'sub_1', status: 'active', product: { id: 'prod_biz' }, current_period_end_date: new Date(LATER + 20 * DAY).toISOString() });
        return Response.json({ checkout_url: 'https://checkout.creem.io/ch_11' });
      });
    const urls = (mock: ReturnType<typeof creem>) => mock.mock.calls.map((c) => (c as unknown as [string])[0].replace('https://api.creem.io', ''));
    const change = (plan: 'pro' | 'business', mock: ReturnType<typeof creem>) => startPlanChange(db, ws(), buyer(), plan, BILLING_ENV, mock as unknown as typeof fetch, LATER);

    beforeEach(() => {
      run(checkout('prod_pro'));
      expect(effectivePlan(ws(), LATER)).toBe('free');
      expect(hasLiveSubscription(ws(), LATER)).toBe(false);
    });

    it('restores the plan instead of selling a second subscription when Creem says it is still running', async () => {
      const mock = creem({ status: 'active', product: { id: 'prod_pro' }, current_period_end_date: new Date(LATER + 20 * DAY).toISOString() });
      expect(await change('pro', mock)).toEqual({ kind: 'reconciled', plan: 'pro' });
      expect(urls(mock)).toEqual(['/v1/subscriptions?subscription_id=sub_1']);
      expect(ws()).toMatchObject({ plan: 'pro', plan_status: 'active', plan_expires_at: LATER + 20 * DAY + RENEWAL_GRACE_MS, billing_subscription_id: 'sub_1' });
      expect(listAudit(db, t.workspace.id)[0]).toMatchObject({ actor_type: 'system', detail: 'free → pro (subscription sub_1 confirmed with Creem)' });
    });

    it('upgrades that same subscription when a higher plan was asked for', async () => {
      const mock = creem({ status: 'active', product: 'prod_pro', current_period_end_date: new Date(LATER + 20 * DAY).toISOString() });
      expect(await change('business', mock)).toEqual({ kind: 'upgraded', plan: 'business' });
      expect(urls(mock)).toEqual(['/v1/subscriptions?subscription_id=sub_1', '/v1/subscriptions/sub_1/upgrade']);
      expect(ws()).toMatchObject({ plan: 'business', billing_subscription_id: 'sub_1' });
    });

    it('restores a subscription that is winding down only until the date it ends', async () => {
      const mock = creem({ status: 'scheduled_cancel', product: { id: 'prod_biz' }, current_period_end_date: new Date(LATER + 3 * DAY).toISOString() });
      expect(await change('pro', mock)).toEqual({ kind: 'reconciled', plan: 'business' });
      expect(ws()).toMatchObject({ plan: 'business', plan_status: 'canceling', plan_expires_at: LATER + 3 * DAY });
    });

    it('treats a running subscription without a usable period as paid for a few more days', async () => {
      const mock = creem({ status: 'active', product: { id: 'prod_pro' } });
      expect(await change('pro', mock)).toEqual({ kind: 'reconciled', plan: 'pro' });
      expect(ws().plan_expires_at).toBe(LATER + RENEWAL_GRACE_MS);
    });

    it.each([
      ['has been cancelled', { status: 'canceled', product: { id: 'prod_pro' } }],
      ['is unknown to Creem', 404],
    ])('opens a new checkout when the old subscription %s', async (_label, remote) => {
      const mock = creem(remote as Record<string, unknown> | number);
      expect(await change('business', mock)).toEqual({ kind: 'checkout', url: 'https://checkout.creem.io/ch_11' });
      expect(urls(mock)).toEqual(['/v1/subscriptions?subscription_id=sub_1', '/v1/checkouts']);
      expect(ws()).toMatchObject({ plan: 'free', plan_status: 'canceled', plan_expires_at: null, billing_event_at: LATER });
      expect(ledger()).toMatchObject({ state: 'canceled', event_at: LATER });
      // The next purchase does not ask again.
      const next = creem(404);
      await change('pro', next);
      expect(urls(next)).toEqual(['/v1/checkouts']);
    });

    it.each([
      ['is past due and may still be charged', { status: 'past_due', product: { id: 'prod_pro' } }],
      ['has expired but may still be retried', { status: 'expired', product: { id: 'prod_pro' } }],
      ['is paused', { status: 'paused', product: { id: 'prod_pro' } }],
      ['is winding down and already past its end', { status: 'scheduled_cancel', product: { id: 'prod_pro' }, current_period_end_date: new Date(NOW).toISOString() }],
    ])('cancels the old subscription first when it %s', async (_label, remote) => {
      const mock = creem(remote);
      expect(await change('business', mock)).toEqual({ kind: 'checkout', url: 'https://checkout.creem.io/ch_11' });
      expect(urls(mock)).toEqual(['/v1/subscriptions?subscription_id=sub_1', '/v1/subscriptions/sub_1/cancel', '/v1/checkouts']);
      expect(ws()).toMatchObject({ plan: 'free', plan_status: 'canceled' });
      expect(ledger()).toMatchObject({ state: 'canceled' });
      expect(listAudit(db, t.workspace.id)[0]!.detail).toBe(`subscription sub_1 (${remote.status}) cancelled at Creem before a new purchase`);
      // Its payment recovering afterwards (it was cancelled, so this is a stale event) changes nothing,
      // and the new subscription takes over without anything left to cancel.
      expect(run(subscription('subscription.paid', { at: LATER - 1000 }), LATER + 1000)).toBe('ignored_out_of_order');
      expect(run(secondCheckout('prod_biz', LATER + 2000), LATER + 2000)).toBe('plan_granted');
      expect(ledger()).toMatchObject({ state: 'canceled' });
      expect(await sweep(creemApi({ sub_1: 'canceled', sub_2: 'active' }), LATER + 3000)).toBe(0);
    });

    it('sells nothing when the old subscription can still charge and Creem does not confirm its cancellation', async () => {
      const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const mock = vi.fn(async (url: string) => (url.includes('/v1/subscriptions?') ? Response.json({ id: 'sub_1', status: 'past_due', product: { id: 'prod_pro' } }) : new Response('down', { status: 503 })));
      await expectCode(() => startPlanChange(db, ws(), buyer(), 'business', BILLING_ENV, mock as unknown as typeof fetch, LATER), 'billing_failed');
      spy.mockRestore();
      expect(urls(mock as unknown as ReturnType<typeof creem>)).toEqual(['/v1/subscriptions?subscription_id=sub_1', '/v1/subscriptions/sub_1/cancel']);
      expect(ws()).toMatchObject({ plan: 'pro', plan_status: 'active', billing_subscription_id: 'sub_1' });
    });

    it('asks Creem about a subscription that expired or was paused, too, before selling another', async () => {
      run(subscription('subscription.expired', { status: 'expired', at: NOW + 31 * DAY }), NOW + 31 * DAY);
      expect(ws()).toMatchObject({ plan: 'free', plan_status: 'expired' });
      // The retried payment went through in the meantime; its webhook is still on the way.
      const mock = creem({ status: 'active', product: { id: 'prod_pro' }, current_period_end_date: new Date(LATER + 20 * DAY).toISOString() });
      expect(await change('pro', mock)).toEqual({ kind: 'reconciled', plan: 'pro' });
      expect(urls(mock)).toEqual(['/v1/subscriptions?subscription_id=sub_1']);
      expect(ws()).toMatchObject({ plan: 'pro', plan_status: 'active', billing_subscription_id: 'sub_1' });
    });

    it('is not undone by an older webhook that arrives after Creem confirmed the subscription', async () => {
      const mock = creem({ status: 'active', product: { id: 'prod_pro' }, current_period_end_date: new Date(LATER + 20 * DAY).toISOString() });
      expect(await change('pro', mock)).toEqual({ kind: 'reconciled', plan: 'pro' });
      expect(ws()).toMatchObject({ billing_event_at: LATER });
      expect(ledger()).toMatchObject({ state: 'active', event_at: LATER, period_end: LATER + 20 * DAY });
      // An expiry notice from a week earlier, delayed until now.
      expect(run(subscription('subscription.expired', { status: 'expired', at: LATER - 7 * DAY }), LATER + 1000)).toBe('ignored_out_of_order');
      expect(ws()).toMatchObject({ plan: 'pro', plan_status: 'active', plan_expires_at: LATER + 20 * DAY + RENEWAL_GRACE_MS });
      // One that really happened afterwards still applies.
      expect(run(subscription('subscription.expired', { status: 'expired', at: LATER + 2 * DAY }), LATER + 2 * DAY)).toBe('plan_revoked');
    });

    it.each([
      ['Creem cannot be reached', 503],
      ['Creem answers without a status', {}],
      ['the subscription runs for a product this installation does not know', { status: 'active', product: { id: 'prod_legacy' } }],
    ])('sells nothing while %s', async (_label, remote) => {
      const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const mock = creem(remote as Record<string, unknown> | number);
      await expectCode(() => change('business', mock), 'billing_failed');
      spy.mockRestore();
      expect(urls(mock)).toEqual(['/v1/subscriptions?subscription_id=sub_1']);
      expect(ws()).toMatchObject({ plan: 'pro', plan_status: 'active', billing_subscription_id: 'sub_1' });
    });

    it('lets a webhook that arrives during the lookup stand', async () => {
      const mock = vi.fn(async (url: string) => {
        if (!url.includes('/v1/subscriptions?')) return Response.json({ checkout_url: 'https://checkout.creem.io/ch_12' });
        run(subscription('subscription.expired', { status: 'expired', at: LATER + 1 }), LATER + 1);
        return Response.json({ id: 'sub_1', status: 'active', product: { id: 'prod_pro' }, current_period_end_date: new Date(LATER + 20 * DAY).toISOString() });
      });
      // Creem said "running" a moment before a webhook said "expired": nothing is sold on that; the customer tries again.
      const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
      await expectCode(() => startPlanChange(db, ws(), buyer(), 'pro', BILLING_ENV, mock as unknown as typeof fetch, LATER), 'billing_failed');
      spy.mockRestore();
      expect(mock).toHaveBeenCalledTimes(1);
      expect(ws()).toMatchObject({ plan: 'free', plan_status: 'expired' });
      expect(ledger()).toMatchObject({ state: 'expired', event_at: LATER + 1 });
    });
  });

  it('refuses to start a checkout that the webhook could never complete', async () => {
    const fetchMock = vi.fn();
    for (const broken of [{ ...BILLING_ENV, CREEM_WEBHOOK_SECRET: '' }, { ...BILLING_ENV, CREEM_WEBHOOK_SECRET: 'replace-with-your-creem-webhook-secret' }, { ...BILLING_ENV, CREEM_PRODUCT_BUSINESS: 'prod_pro' }]) {
      await expectCode(() => startPlanChange(db, ws(), buyer(), 'pro', broken, fetchMock as unknown as typeof fetch, NOW), 'billing_not_configured');
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('reports billing_not_configured without an API key', async () => {
    await expectCode(() => startPlanChange(db, ws(), buyer(), 'pro', ENV, vi.fn() as unknown as typeof fetch, NOW), 'billing_not_configured');
  });
});

describe('POST /api/webhooks/billing', () => {
  const SECRET = 'test-webhook-secret';

  beforeEach(() => {
    setDbForTests(db);
    vi.stubEnv('BILLING_PROVIDER', 'creem');
    vi.stubEnv('CREEM_WEBHOOK_SECRET', SECRET);
    vi.stubEnv('CREEM_PRODUCT_PRO', 'prod_pro');
    vi.stubEnv('CREEM_PRODUCT_BUSINESS', 'prod_biz');
    // The route reads the real clock, and a payment only counts while its period lasts.
    vi.useFakeTimers({ now: NOW + 60_000, toFake: ['Date'] });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    setDbForTests(undefined);
  });

  function send(body: string, signature: string | null = signCreemPayload(body, SECRET)) {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (signature !== null) headers['creem-signature'] = signature;
    return POST(new Request('https://quotesign.test/api/webhooks/billing', { method: 'POST', body, headers }));
  }

  it('accepts a correctly signed event and upgrades the plan', async () => {
    const res = await send(JSON.stringify(checkout('prod_biz')));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ received: true, outcome: 'plan_granted' });
    expect(ws().plan).toBe('business');
  });

  it('starts cancelling a subscription the checkout just replaced, without holding up or failing the webhook', async () => {
    vi.stubEnv('CREEM_API_KEY', 'creem_live_key');
    const settled = () => new Promise((resolve) => setTimeout(resolve, 20));
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const api = creemApi({ sub_1: 'active', sub_2: 'active' });
    const slow = vi.fn(async (url: string, init?: RequestInit) => {
      await gate;
      return api(url, init);
    });
    vi.stubGlobal('fetch', slow);
    await send(JSON.stringify(checkout('prod_pro')));
    expect(slow).not.toHaveBeenCalled();
    // Creem is slow to answer; the webhook is acknowledged regardless.
    const res = await send(JSON.stringify(secondCheckout()));
    expect(await res.json()).toEqual({ received: true, outcome: 'plan_granted' });
    expect(ledger('sub_1')).toMatchObject({ state: 'superseded', cancel_requested_at: null });
    release();
    await settled();
    expect(calls(api)).toEqual(['GET /v1/subscriptions?subscription_id=sub_2', 'GET /v1/subscriptions?subscription_id=sub_1', 'POST /v1/subscriptions/sub_1/cancel']);
    expect(ledger('sub_1')).toMatchObject({ state: 'superseded', cancel_requested_at: NOW + 60_000 });

    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.stubGlobal('fetch', vi.fn(async () => Promise.reject(new Error('ECONNRESET'))));
    const third = await send(JSON.stringify(secondCheckout('prod_pro', NOW + 2000, 'sub_3')));
    expect(third.status).toBe(200);
    await settled();
    expect(ledger('sub_2')).toMatchObject({ state: 'superseded', cancel_requested_at: null });
    spy.mockRestore();
  });

  it('answers a redelivery with 200 and outcome "duplicate"', async () => {
    const body = JSON.stringify(checkout('prod_pro'));
    await send(body);
    const res = await send(body);
    expect(res.status).toBe(200);
    expect((await res.json()).outcome).toBe('duplicate');
    expect(count(db, 'billing_events')).toBe(1);
  });

  it('rejects a missing, wrong or body-mismatched signature with 401', async () => {
    const body = JSON.stringify(checkout('prod_biz'));
    expect((await send(body, null)).status).toBe(401);
    expect((await send(body, 'a'.repeat(64))).status).toBe(401);
    expect((await send(body.replace('prod_biz', 'prod_pro'), signCreemPayload(body, SECRET))).status).toBe(401);
    expect((await send(body, signCreemPayload(body, 'attacker-secret'))).status).toBe(401);
    expect(ws().plan).toBe('free');
    expect(count(db, 'billing_events')).toBe(0);
  });

  it('returns 503 when the webhook secret or provider is not configured', async () => {
    vi.stubEnv('CREEM_WEBHOOK_SECRET', '');
    expect((await send(JSON.stringify(checkout()), signCreemPayload('x', ''))).status).toBe(503);
    vi.stubEnv('CREEM_WEBHOOK_SECRET', SECRET);
    vi.stubEnv('BILLING_PROVIDER', '');
    expect((await send(JSON.stringify(checkout()))).status).toBe(503);
  });

  it('returns 400 for signed but malformed payloads', async () => {
    expect((await send('not json')).status).toBe(400);
    expect((await send(JSON.stringify({ eventType: 'checkout.completed' }))).status).toBe(400);
    expect((await send('[]')).status).toBe(400);
  });

  it('acknowledges ignored events with 200 so Creem stops retrying', async () => {
    const spy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const res = await send(JSON.stringify(checkout('prod_unknown')));
    expect(res.status).toBe(200);
    expect((await res.json()).outcome).toBe('ignored_unknown_product');
    spy.mockRestore();
  });

  it('rejects oversized bodies with 413', async () => {
    const body = JSON.stringify({ id: 'evt_big', eventType: 'x', pad: 'p'.repeat(1024 * 1024 + 10) });
    expect((await send(body)).status).toBe(413);
  });
});

describe('isCreemEvent', () => {
  it('requires a string id and eventType', () => {
    expect(isCreemEvent({ id: 'evt_1', eventType: 'checkout.completed' })).toBe(true);
    expect(isCreemEvent({ id: '', eventType: 'x' })).toBe(false);
    expect(isCreemEvent({ id: 1, eventType: 'x' })).toBe(false);
    expect(isCreemEvent(null)).toBe(false);
    expect(isCreemEvent('evt_1')).toBe(false);
  });
});
