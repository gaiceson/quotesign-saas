import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { POST } from '@/app/api/webhooks/billing/route';
import { setDbForTests, type Db } from '@/lib/db';
import { listAudit } from '@/lib/audit';
import { signCreemPayload } from '@/lib/billing/creem';
import { duplicateSubscriptions } from '@/lib/billing/entitlement';
import { handleBillingEvent, hasLiveSubscription, isCreemEvent, RENEWAL_GRACE_MS, runBillingMaintenance, startPlanChange, type CreemEvent } from '@/lib/billing/webhook';
import { effectivePlan, limitsFor } from '@/lib/plans';
import { getWorkspace } from '@/lib/services/auth';
import type { WorkspaceRow } from '@/lib/types';
import { count, expectCode, makeTenant, testDb, type Tenant } from '../helpers';

const NOW = Date.UTC(2026, 11, 25, 12);
const DAY = 86_400_000;
const GRACE = RENEWAL_GRACE_MS;
/** The period end Creem states unless a test says otherwise. */
const END = NOW + 30 * DAY;
const API_ENV = {
  APP_URL: 'https://quotesign.test',
  BILLING_PROVIDER: 'creem',
  CREEM_API_KEY: 'creem_live_key',
  CREEM_WEBHOOK_SECRET: 'integration-test-webhook-secret',
  CREEM_PRODUCT_PRO: 'prod_pro',
  CREEM_PRODUCT_BUSINESS: 'prod_biz',
};

/** What Creem's API says about a subscription. `null` leaves a field out; a number is an HTTP error status. */
type Remote = { status: string; product?: string; periodEnd?: number | null; workspace?: string | null; customer?: string | null } | number;

let db: Db;
let t: Tenant;
let n = 0;
/** Creem's own records, by subscription id. Ids that are not listed are unknown to Creem (404). */
let creem: Record<string, Remote>;
/** Whether Creem's record shows the new product right after an upgrade call. */
let upgradeShows: boolean;
let upgradeStatus: number;
let api: ReturnType<typeof creemApi>;

function creemApi() {
  return vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    const lookup = /\/v1\/subscriptions\?subscription_id=([^&]+)$/.exec(url);
    if (lookup && method === 'GET') {
      const id = decodeURIComponent(lookup[1]!);
      const r = creem[id] ?? 404;
      if (typeof r === 'number') return new Response('no', { status: r });
      return Response.json({
        id,
        object: 'subscription',
        status: r.status,
        product: { id: r.product ?? 'prod_pro', object: 'product' },
        ...(r.customer === null ? {} : { customer: { id: r.customer ?? 'cust_1', object: 'customer' } }),
        ...(r.periodEnd === null ? {} : { current_period_end_date: new Date(r.periodEnd ?? END).toISOString() }),
        ...(r.workspace === null ? {} : { metadata: { workspace_id: r.workspace ?? t.workspace.id, plan_tier: 'pro' } }),
      });
    }
    const upgrade = /\/v1\/subscriptions\/([^/]+)\/upgrade$/.exec(url);
    if (upgrade && method === 'POST') {
      if (upgradeStatus !== 200) return new Response('no', { status: upgradeStatus });
      const product = (JSON.parse(init!.body as string) as { product_id: string }).product_id;
      const r = creem[upgrade[1]!];
      if (upgradeShows && typeof r === 'object') r.product = product;
      return Response.json({ id: upgrade[1], object: 'subscription', status: 'active', product: { id: product } });
    }
    if (url.endsWith('/v1/checkouts') && method === 'POST') return Response.json({ checkout_url: 'https://checkout.creem.io/ch_9' });
    return new Response('unexpected request', { status: 500 });
  });
}

beforeEach(async () => {
  db = testDb();
  t = await makeTenant(db);
  creem = {};
  upgradeShows = true;
  upgradeStatus = 200;
  api = creemApi();
});
afterEach(() => void vi.restoreAllMocks());

/** The stored row, without the plan hand-over that loading a workspace through the application can do. */
const wsOf = (id: string) => db.prepare('SELECT * FROM workspaces WHERE id = ?').get(id) as WorkspaceRow;
const ws = () => wsOf(t.workspace.id);
const calls = () => api.mock.calls.map((c) => `${(c[1] as RequestInit | undefined)?.method ?? 'GET'} ${(c[0] as string).replace('https://api.creem.io', '')}`);
const lookups = (...ids: string[]) => ids.map((id) => `GET /v1/subscriptions?subscription_id=${id}`);
type Ledger = { workspace_id: string | null; state: string; plan: string | null; event_at: number; period_end: number | null; paid_through: number | null };
const ledger = (id = 'sub_1') => db.prepare('SELECT workspace_id, state, plan, event_at, period_end, paid_through FROM billing_subscriptions WHERE id = ?').get(id) as Ledger | undefined;
const audit = () => listAudit(db, t.workspace.id).filter((a) => a.action === 'billing.plan_changed');
const quiet = () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
};

/**
 * A webhook. What it says about the subscription's status, product or period is deliberately
 * unrelated to what `creem` holds: only Creem's API counts. `workspace: null` / `customer: null`
 * leave the event without that hint.
 */
function event(eventType = 'subscription.paid', o: { sub?: string | null; workspace?: string | null; customer?: string | null; product?: string } = {}): CreemEvent {
  n += 1;
  const sub = o.sub === undefined ? 'sub_1' : o.sub;
  const metadata = o.workspace === null ? {} : { metadata: { workspace_id: o.workspace ?? t.workspace.id, plan_tier: 'business' } };
  const customer = o.customer === null ? {} : { customer: { id: o.customer ?? 'cust_1', object: 'customer', email: 'owner@example.com' } };
  const product = { id: o.product ?? 'prod_from_event', object: 'product' };
  if (eventType === 'checkout.completed') {
    return { id: `evt_${n}`, eventType, created_at: 1, object: { id: `ch_${n}`, object: 'checkout', status: 'completed', product, ...customer, ...(sub ? { subscription: { id: sub, object: 'subscription' } } : {}), ...metadata } };
  }
  return { id: `evt_${n}`, eventType, created_at: 1, object: { id: sub, object: 'subscription', status: 'canceled', product, current_period_end_date: '2001-01-01T00:00:00.000Z', ...customer, ...metadata } };
}
const deliver = (e: CreemEvent, now = NOW) => handleBillingEvent(db, e, API_ENV, api as unknown as typeof fetch, now);
/** Creem starts a subscription and tells QuoteSign about the checkout. */
function sell(sub = 'sub_1', product = 'prod_pro', now = NOW, remote: Partial<Exclude<Remote, number>> = {}) {
  creem[sub] = { status: 'active', product, ...remote };
  return deliver(event('checkout.completed', { sub }), now);
}
/** Creem's record changes and a webhook about it arrives. */
function change(sub: string, patch: Partial<Exclude<Remote, number>>, now = NOW + 1000, type = 'subscription.update') {
  creem[sub] = { ...(creem[sub] as Exclude<Remote, number>), ...patch };
  return deliver(event(type, { sub, workspace: null }), now);
}

describe('the plan is what Creem says the subscription is', () => {
  it('a checkout for the Pro product puts the workspace on Pro, through the paid period plus a grace window', async () => {
    expect(await sell()).toBe('plan_granted');
    expect(ws()).toMatchObject({ plan: 'pro', plan_status: 'active', plan_expires_at: END + GRACE, billing_customer_id: 'cust_1', billing_subscription_id: 'sub_1' });
    expect(ledger()).toEqual({ workspace_id: t.workspace.id, state: 'active', plan: 'pro', event_at: NOW, period_end: END, paid_through: END + GRACE });
    expect(audit()[0]).toMatchObject({ actor_type: 'system', actor_label: 'Creem', detail: 'free → pro (subscription sub_1: active)' });
    expect(calls()).toEqual(lookups('sub_1'));
    expect(limitsFor(ws(), NOW).activeQuotes).toBe(50);
    expect(hasLiveSubscription(ws(), NOW)).toBe(true);
  });

  it('the Business product gives Business', async () => {
    expect(await sell('sub_1', 'prod_biz')).toBe('plan_granted');
    expect(ws()).toMatchObject({ plan: 'business', plan_status: 'active' });
    expect(limitsFor(ws(), NOW).addons).toBe(true);
  });

  it.each(['subscription.active', 'subscription.paid', 'subscription.trialing', 'subscription.update', 'subscription.expired', 'subscription.canceled', 'subscription.something_new'])(
    'any event about the subscription (%s) leads to the same result, taken from Creem',
    async (type) => {
      creem.sub_1 = { status: 'active' };
      expect(await deliver(event(type))).toBe('plan_granted');
      expect(ws()).toMatchObject({ plan: 'pro', plan_status: 'active', plan_expires_at: END + GRACE });
    },
  );

  it('takes nothing but the ids from the event itself', async () => {
    // The event claims Business, cancelled, long over. Creem says: Pro, active.
    creem.sub_1 = { status: 'active', product: 'prod_pro' };
    expect(await deliver(event('subscription.canceled', { product: 'prod_biz' }))).toBe('plan_granted');
    expect(ws()).toMatchObject({ plan: 'pro', plan_status: 'active', plan_expires_at: END + GRACE });
  });

  it('ignores a subscription for a product that is not QuoteSign’s, even of a known customer', async () => {
    quiet();
    await sell();
    // The same Creem account sells something else to the same customer.
    creem.sub_other = { status: 'active', product: 'prod_another_app', workspace: null, customer: 'cust_1' };
    expect(await deliver(event('checkout.completed', { sub: 'sub_other', workspace: null }))).toBe('ignored_unknown_product');
    expect(await deliver(event('subscription.canceled', { sub: 'sub_other', workspace: null }))).toBe('ignored_unknown_product');
    expect(ledger('sub_other')).toBeUndefined();
    expect(count(db, 'billing_subscriptions')).toBe(1);
    expect(ws()).toMatchObject({ plan: 'pro', billing_subscription_id: 'sub_1' });
    expect(duplicateSubscriptions(db, ws(), NOW)).toEqual([]);
  });

  it('records an event that is about no subscription without asking Creem anything', async () => {
    expect(await deliver(event('checkout.completed', { sub: null }))).toBe('recorded');
    expect(await deliver({ id: 'evt_refund', eventType: 'refund.created', object: { id: 'ref_1', object: 'refund' } })).toBe('recorded');
    expect(await deliver({ id: 'evt_bare', eventType: 'ping' })).toBe('recorded');
    expect(api).not.toHaveBeenCalled();
    expect(count(db, 'billing_events', `outcome = 'recorded'`)).toBe(3);
    expect(ws().plan).toBe('free');
  });

  it('concludes nothing from a subscription Creem’s API does not know', async () => {
    await sell();
    delete creem.sub_1;
    const e = event();
    expect(await deliver(e)).toBe('ignored_unknown_subscription');
    expect(ws()).toMatchObject({ plan: 'pro', plan_status: 'active' });
    expect(ledger()).toMatchObject({ state: 'active' });
    // Sent again once Creem knows it, the same event is processed.
    creem.sub_1 = { status: 'canceled', periodEnd: NOW - DAY };
    expect(await deliver(e, NOW + 1000)).toBe('plan_revoked');
  });
});

describe('paid-through date', () => {
  it('ends the plan by itself when nothing more is heard', async () => {
    await sell();
    expect(effectivePlan(ws(), END + GRACE - 1)).toBe('pro');
    expect(effectivePlan(ws(), END + GRACE)).toBe('free');
    expect(hasLiveSubscription(ws(), END + GRACE)).toBe(false);
  });

  it('moves forward with every renewal', async () => {
    await sell();
    expect(await change('sub_1', { periodEnd: END + 30 * DAY }, NOW + 30 * DAY, 'subscription.paid')).toBe('plan_granted');
    expect(ws().plan_expires_at).toBe(END + 30 * DAY + GRACE);
    expect(ledger()).toMatchObject({ period_end: END + 30 * DAY, event_at: NOW + 30 * DAY });
    // A renewal changes nothing worth an audit entry.
    expect(audit()).toHaveLength(1);
  });

  it('never grants a plan without an end date', async () => {
    expect(await sell('sub_1', 'prod_pro', NOW, { periodEnd: null })).toBe('recorded');
    expect(ws()).toMatchObject({ plan: 'free', plan_status: 'expired', plan_expires_at: null, billing_subscription_id: 'sub_1' });
    expect(ledger()).toMatchObject({ state: 'active', plan: 'pro', paid_through: null });
    expect(count(db, 'workspaces', `plan <> 'free' AND plan_expires_at IS NULL`)).toBe(0);
  });

  it('keeps the plan while Creem retries an overdue payment, for the grace window and no longer', async () => {
    await sell();
    // The period ran out three days ago; Creem still shows the subscription as active, or as past due.
    for (const status of ['active', 'past_due']) {
      expect(await change('sub_1', { status }, END + 3 * DAY)).toBe('plan_granted');
      expect(ws()).toMatchObject({ plan: 'pro', plan_status: 'active', plan_expires_at: END + GRACE });
    }
    // Asked again after the window: asking does not extend anything.
    expect(await change('sub_1', { status: 'past_due' }, END + GRACE + DAY)).toBe('recorded');
    expect(ws()).toMatchObject({ plan: 'free', plan_status: 'expired', plan_expires_at: null });
    expect(ledger()).toMatchObject({ state: 'active', paid_through: END + GRACE });
    // The retried payment goes through.
    expect(await change('sub_1', { status: 'active', periodEnd: END + 30 * DAY }, END + GRACE + 2 * DAY, 'subscription.paid')).toBe('plan_granted');
    expect(ws()).toMatchObject({ plan: 'pro', plan_status: 'active', plan_expires_at: END + 30 * DAY + GRACE });
  });

  it('a scheduled cancellation ends exactly with the paid period, and can be withdrawn', async () => {
    await sell();
    expect(await change('sub_1', { status: 'scheduled_cancel' })).toBe('cancel_scheduled');
    expect(ws()).toMatchObject({ plan: 'pro', plan_status: 'canceling', plan_expires_at: END });
    expect(audit()[0]!.detail).toBe('pro (subscription sub_1: canceling; access until 2027-01-24)');
    expect(hasLiveSubscription(ws(), NOW)).toBe(true);
    expect(effectivePlan(ws(), END)).toBe('free');
    expect(await change('sub_1', { status: 'active' }, NOW + 2000)).toBe('plan_granted');
    expect(ws()).toMatchObject({ plan: 'pro', plan_status: 'active', plan_expires_at: END + GRACE });
  });

  it('keeps paid access until the period end when cancelled mid-period', async () => {
    await sell('sub_1', 'prod_biz');
    expect(await change('sub_1', { status: 'canceled' }, NOW + 1000, 'subscription.canceled')).toBe('access_until_period_end');
    expect(ws()).toMatchObject({ plan: 'business', plan_status: 'canceled', plan_expires_at: END });
    expect(audit()[0]!.detail).toBe('business (subscription sub_1: canceled; access until 2027-01-24)');
    expect(hasLiveSubscription(ws(), NOW)).toBe(false);
    expect(effectivePlan(ws(), END - 1)).toBe('business');
    expect(effectivePlan(ws(), END)).toBe('free');
  });

  it.each<[string, Partial<Exclude<Remote, number>>, string]>([
    ['cancelled with its period over', { status: 'canceled', periodEnd: NOW - DAY }, 'canceled'],
    ['cancelled without a period', { status: 'canceled', periodEnd: null }, 'canceled'],
    ['paused', { status: 'paused' }, 'paused'],
    ['in a state QuoteSign does not know', { status: 'unpaid' }, 'expired'],
  ])('ends the plan at once when the subscription is %s', async (_label, patch, status) => {
    await sell();
    expect(await change('sub_1', patch)).toBe('plan_revoked');
    expect(ws()).toMatchObject({ plan: 'free', plan_status: status, plan_expires_at: null, billing_subscription_id: 'sub_1' });
    expect(audit()[0]!.detail).toBe(`pro → free (subscription sub_1: ${status})`);
    expect(limitsFor(ws(), NOW).activeQuotes).toBe(3);
  });

  it('gives the plan back when a paused subscription is resumed', async () => {
    await sell();
    await change('sub_1', { status: 'paused' });
    expect(await change('sub_1', { status: 'active' }, NOW + 2000)).toBe('plan_granted');
    expect(ws()).toMatchObject({ plan: 'pro', plan_status: 'active', plan_expires_at: END + GRACE });
  });
});

describe('order of delivery, lost and repeated events', () => {
  it('ends up the same whichever of two events arrives first', async () => {
    // Creem already holds the final state: paid, then cancelled with time left.
    for (const order of [
      ['subscription.paid', 'subscription.canceled'],
      ['subscription.canceled', 'subscription.paid'],
    ]) {
      db = testDb();
      t = await makeTenant(db);
      creem = { sub_1: { status: 'canceled', periodEnd: END } };
      for (const type of order) expect(await deliver(event(type))).toBe('access_until_period_end');
      expect(ws()).toMatchObject({ plan: 'pro', plan_status: 'canceled', plan_expires_at: END });
    }
  });

  it('an old checkout that is sent again does not undo an upgrade', async () => {
    const original = event('checkout.completed', { product: 'prod_pro' });
    creem.sub_1 = { status: 'active', product: 'prod_pro' };
    await deliver(original);
    await change('sub_1', { product: 'prod_biz' });
    expect(ws().plan).toBe('business');
    // Creem gives a resent event a new id and a new time; its content is the old one.
    expect(await deliver({ ...original, id: 'evt_resent', created_at: NOW + 5000 }, NOW + 5000)).toBe('plan_granted');
    expect(ws()).toMatchObject({ plan: 'business', plan_status: 'active' });
    expect(audit().map((a) => a.detail)).toEqual(['pro → business (subscription sub_1: active)', 'free → pro (subscription sub_1: active)']);
  });

  it('an old payment notice that is sent again does not revive a cancelled subscription', async () => {
    await sell();
    await change('sub_1', { status: 'canceled', periodEnd: NOW - DAY });
    expect(await deliver(event('subscription.paid'), NOW + 5000)).toBe('recorded');
    expect(ws()).toMatchObject({ plan: 'free', plan_status: 'canceled' });
  });

  it('an old cancellation that is sent again does not end a subscription that was resumed', async () => {
    await sell();
    await change('sub_1', { status: 'scheduled_cancel' });
    await change('sub_1', { status: 'active' }, NOW + 2000);
    expect(await deliver(event('subscription.scheduled_cancel'), NOW + 5000)).toBe('plan_granted');
    expect(ws()).toMatchObject({ plan: 'pro', plan_status: 'active', plan_expires_at: END + GRACE });
  });

  it('never replaces a newer answer from Creem with an older one', async () => {
    await sell('sub_1', 'prod_pro', NOW);
    // Two lookups overlap: the one started later is recorded first.
    expect(await change('sub_1', { product: 'prod_biz' }, NOW + 10_000)).toBe('plan_granted');
    creem.sub_1 = { status: 'active', product: 'prod_pro' };
    expect(await deliver(event('subscription.update'), NOW + 5000)).toBe('ignored_out_of_order');
    expect(ws().plan).toBe('business');
    expect(ledger()).toMatchObject({ plan: 'business', event_at: NOW + 10_000 });
  });

  it('processes a redelivered event exactly once', async () => {
    creem.sub_1 = { status: 'active' };
    const e = event('checkout.completed');
    expect(await deliver(e)).toBe('plan_granted');
    creem.sub_1 = { status: 'active', product: 'prod_biz' };
    expect(await deliver(e, NOW + 1000)).toBe('duplicate');
    expect(calls()).toHaveLength(1);
    expect(ws().plan).toBe('pro');
    expect(count(db, 'billing_events')).toBe(1);
  });

  it('records every event with its outcome', async () => {
    quiet();
    await sell();
    creem.sub_x = { status: 'active', product: 'prod_unknown' };
    await deliver(event('subscription.paid', { sub: 'sub_x' }));
    await deliver(event('checkout.completed', { sub: null }));
    expect(db.prepare('SELECT event_type, outcome, workspace_id FROM billing_events ORDER BY rowid').all()).toEqual([
      { event_type: 'checkout.completed', outcome: 'plan_granted', workspace_id: t.workspace.id },
      { event_type: 'subscription.paid', outcome: 'ignored_unknown_product', workspace_id: null },
      { event_type: 'checkout.completed', outcome: 'recorded', workspace_id: null },
    ]);
  });
});

describe('whose subscription it is', () => {
  it('goes by the workspace Creem has on the subscription, before what the event says', async () => {
    const other = await makeTenant(db);
    creem.sub_1 = { status: 'active', workspace: t.workspace.id };
    expect(await deliver(event('checkout.completed', { workspace: other.workspace.id }))).toBe('plan_granted');
    expect(ws().plan).toBe('pro');
    expect(wsOf(other.workspace.id).plan).toBe('free');
  });

  it('uses the event’s workspace when Creem’s record names none, and then the customer', async () => {
    creem.sub_1 = { status: 'active', workspace: null };
    expect(await deliver(event('checkout.completed'))).toBe('plan_granted');
    expect(ledger()).toMatchObject({ workspace_id: t.workspace.id });
    // A second subscription that names no workspace anywhere: the customer has exactly one.
    creem.sub_2 = { status: 'active', product: 'prod_biz', workspace: null };
    expect(await deliver(event('subscription.paid', { sub: 'sub_2', workspace: null }))).toBe('plan_granted');
    expect(ledger('sub_2')).toMatchObject({ workspace_id: t.workspace.id });
  });

  it('never guesses between two workspaces of one customer', async () => {
    quiet();
    const other = await makeTenant(db);
    db.prepare(`UPDATE workspaces SET billing_customer_id = 'cust_1'`).run();
    creem.sub_1 = { status: 'active', workspace: null };
    expect(await deliver(event('subscription.paid', { workspace: null }))).toBe('ignored_unknown_workspace');
    expect(ws().plan).toBe('free');
    expect(wsOf(other.workspace.id).plan).toBe('free');
  });

  it('never lets one subscription unlock a second workspace', async () => {
    const other = await makeTenant(db);
    await sell();
    // Everything now points at the other workspace; the subscription stays where it was first bound.
    creem.sub_1 = { status: 'active', product: 'prod_biz', workspace: other.workspace.id };
    expect(await deliver(event('subscription.update', { workspace: other.workspace.id }), NOW + 1000)).toBe('plan_granted');
    expect(ws()).toMatchObject({ plan: 'business', billing_subscription_id: 'sub_1' });
    expect(wsOf(other.workspace.id)).toMatchObject({ plan: 'free', billing_subscription_id: null });
    expect(ledger()).toMatchObject({ workspace_id: t.workspace.id });
  });

  it('keeps a subscription it cannot attribute and hands it to its workspace when an event names it, at what it is worth then', async () => {
    quiet();
    // A cancellation with paid time left, about a subscription nothing is known of yet.
    creem.sub_1 = { status: 'canceled', product: 'prod_biz', workspace: null, customer: 'cust_unknown' };
    const first = event('subscription.canceled', { workspace: null, customer: null });
    expect(await deliver(first)).toBe('ignored_unknown_workspace');
    expect(ledger()).toMatchObject({ workspace_id: null, state: 'canceled', plan: 'business', paid_through: END });
    expect(ws().plan).toBe('free');
    // Its (older) payment event is delivered afterwards and names the workspace.
    expect(await deliver(event('subscription.paid'), NOW + 1000)).toBe('access_until_period_end');
    // The plan is the one Creem states now, not whatever the older event carried.
    expect(ws()).toMatchObject({ plan: 'business', plan_status: 'canceled', plan_expires_at: END, billing_subscription_id: 'sub_1' });
    expect(ledger()).toMatchObject({ workspace_id: t.workspace.id });
  });

  it('processes an event again once the reason it was ignored has been fixed', async () => {
    quiet();
    creem.sub_1 = { status: 'active', product: 'prod_new' };
    const e = event('checkout.completed');
    expect(await deliver(e)).toBe('ignored_unknown_product');
    // Nothing was decided on the way: no owner fixed, no plan given.
    expect(ledger()).toBeUndefined();
    expect(ws().plan).toBe('free');
    const fixed = { ...API_ENV, CREEM_PRODUCT_BUSINESS: 'prod_new' };
    expect(await handleBillingEvent(db, e, fixed, api as unknown as typeof fetch, NOW + 1000)).toBe('plan_granted');
    expect(ws().plan).toBe('business');
    expect(count(db, 'billing_events')).toBe(1);
  });

  it('processes an event again once its workspace exists', async () => {
    quiet();
    creem.sub_1 = { status: 'active', workspace: 'ws_later', customer: 'cust_later' };
    const e = event('checkout.completed', { workspace: 'ws_later', customer: 'cust_later' });
    expect(await deliver(e)).toBe('ignored_unknown_workspace');
    db.prepare(`INSERT INTO workspaces (id, name, created_at) VALUES ('ws_later', 'Later', ?)`).run(NOW);
    expect(await deliver(e, NOW + 1000)).toBe('plan_granted');
    expect(wsOf('ws_later')).toMatchObject({ plan: 'pro', billing_subscription_id: 'sub_1' });
  });
});

describe('two subscriptions for one workspace', () => {
  const second = (product = 'prod_biz', now = NOW + 1000, type = 'checkout.completed') => {
    creem.sub_2 = { status: 'active', product, periodEnd: END + 5 * DAY };
    return deliver(event(type, { sub: 'sub_2' }), now);
  };

  it('runs on the higher plan and tells the owner about the other one, without touching either at Creem', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await sell();
    expect(await second()).toBe('plan_granted');
    expect(ws()).toMatchObject({ plan: 'business', plan_status: 'active', plan_expires_at: END + 5 * DAY + GRACE, billing_subscription_id: 'sub_2' });
    expect(ledger('sub_1')).toMatchObject({ state: 'active', plan: 'pro', paid_through: END + GRACE });
    expect(duplicateSubscriptions(db, ws(), NOW).map((s) => s.id)).toEqual(['sub_1']);
    expect(audit().map((a) => a.detail)).toEqual([
      'also paying for sub_1 (pro) while running on subscription sub_2 (business); cancel what is not wanted in the customer portal',
      'pro → business (subscription sub_2: active)',
      'free → pro (subscription sub_1: active)',
    ]);
    expect(warn).toHaveBeenCalledTimes(1);
    // QuoteSign only ever reads.
    expect(calls()).toEqual(lookups('sub_1', 'sub_2'));
  });

  it.each<[string, [string, string][]]>([
    ['Pro first', [['sub_1', 'checkout.completed'], ['sub_2', 'checkout.completed']]],
    ['Business first', [['sub_2', 'checkout.completed'], ['sub_1', 'checkout.completed']]],
    ['a renewal of the first in between', [['sub_1', 'checkout.completed'], ['sub_1', 'subscription.paid'], ['sub_2', 'checkout.completed']]],
    ['the second known only from a payment notice', [['sub_1', 'checkout.completed'], ['sub_2', 'subscription.paid']]],
    ['everything late and backwards', [['sub_2', 'subscription.paid'], ['sub_1', 'subscription.paid'], ['sub_2', 'checkout.completed'], ['sub_1', 'checkout.completed']]],
  ])('ends up the same whatever the order of delivery: %s', async (_label, deliveries) => {
    quiet();
    creem = { sub_1: { status: 'active', product: 'prod_pro' }, sub_2: { status: 'active', product: 'prod_biz', periodEnd: END + 5 * DAY } };
    let at = NOW;
    for (const [sub, type] of deliveries) await deliver(event(type, { sub }), (at += 1000));
    expect(ws()).toMatchObject({ plan: 'business', plan_status: 'active', plan_expires_at: END + 5 * DAY + GRACE, billing_subscription_id: 'sub_2' });
    expect(duplicateSubscriptions(db, ws(), at).map((s) => s.id)).toEqual(['sub_1']);
    expect(audit().filter((a) => a.detail.startsWith('also paying'))).toHaveLength(1);
    expect(calls().every((c) => c.startsWith('GET '))).toBe(true);
  });

  it('reports a second subscription that does not change the plan', async () => {
    quiet();
    await sell('sub_1', 'prod_biz');
    expect(await second('prod_pro', NOW + 1000, 'subscription.paid')).toBe('duplicate_subscription');
    expect(ws()).toMatchObject({ plan: 'business', billing_subscription_id: 'sub_1' });
    expect(ledger('sub_2')).toMatchObject({ workspace_id: t.workspace.id, state: 'active', plan: 'pro' });
    expect(duplicateSubscriptions(db, ws(), NOW).map((s) => s.id)).toEqual(['sub_2']);
    expect(audit()[0]!.detail).toBe('also paying for sub_2 (pro) while running on subscription sub_1 (business); cancel what is not wanted in the customer portal');
  });

  it('between two of the same plan, runs on the one paid for longest', async () => {
    quiet();
    await sell();
    expect(await second('prod_pro')).toBe('plan_granted');
    expect(ws()).toMatchObject({ plan: 'pro', billing_subscription_id: 'sub_2', plan_expires_at: END + 5 * DAY + GRACE });
    expect(duplicateSubscriptions(db, ws(), NOW).map((s) => s.id)).toEqual(['sub_1']);
  });

  it('says so once, not at every renewal', async () => {
    quiet();
    await sell();
    await second();
    await change('sub_1', { periodEnd: END + 30 * DAY }, NOW + 2000, 'subscription.paid');
    await change('sub_2', { periodEnd: END + 35 * DAY }, NOW + 3000, 'subscription.paid');
    expect(audit().filter((a) => a.detail.startsWith('also paying'))).toHaveLength(1);
  });

  it('stops reporting it once the owner has cancelled one of them', async () => {
    quiet();
    await sell();
    await second();
    expect(await change('sub_1', { status: 'canceled', periodEnd: NOW }, NOW + 2000, 'subscription.canceled')).toBe('recorded');
    expect(ws()).toMatchObject({ plan: 'business', billing_subscription_id: 'sub_2' });
    expect(duplicateSubscriptions(db, ws(), NOW + 2000)).toEqual([]);
  });

  it('does not call an intended change of plan a duplicate', async () => {
    // Business is set to end with its period; Pro was bought to follow it.
    await sell('sub_1', 'prod_biz');
    await change('sub_1', { status: 'scheduled_cancel' });
    creem.sub_2 = { status: 'active', product: 'prod_pro', periodEnd: END + 5 * DAY };
    expect(await deliver(event('checkout.completed', { sub: 'sub_2' }), NOW + 2000)).toBe('recorded');
    expect(ws()).toMatchObject({ plan: 'business', plan_status: 'canceling', plan_expires_at: END, billing_subscription_id: 'sub_1' });
    expect(duplicateSubscriptions(db, ws(), NOW + 2000)).toEqual([]);
    expect(audit().some((a) => a.detail.startsWith('also paying'))).toBe(false);
  });

  it('hands over to the other subscription when the one in use runs out, without any event', async () => {
    await sell('sub_1', 'prod_biz');
    await change('sub_1', { status: 'canceled', periodEnd: NOW + 10 * DAY }, NOW + 1000, 'subscription.canceled');
    creem.sub_2 = { status: 'active', product: 'prod_pro', periodEnd: END + 5 * DAY };
    await deliver(event('checkout.completed', { sub: 'sub_2' }), NOW + 2000);
    // Business was paid for ten more days: it is not dropped for the lesser plan.
    expect(ws()).toMatchObject({ plan: 'business', plan_status: 'canceled', plan_expires_at: NOW + 10 * DAY, billing_subscription_id: 'sub_1' });
    expect(getWorkspace(db, t.workspace.id, NOW + 10 * DAY - 1)).toMatchObject({ plan: 'business' });
    const after = getWorkspace(db, t.workspace.id, NOW + 10 * DAY)!;
    expect(after).toMatchObject({ plan: 'pro', plan_status: 'active', plan_expires_at: END + 5 * DAY + GRACE, billing_subscription_id: 'sub_2' });
    expect(effectivePlan(after, NOW + 10 * DAY)).toBe('pro');
    expect(audit()[0]).toMatchObject({ actor_label: 'QuoteSign', detail: 'free → pro (subscription sub_2: active)' });
    expect(calls()).toHaveLength(3);
  });

  it('never lets a late cancellation of a lesser subscription replace time that was paid for', async () => {
    quiet();
    // Business: cancelled with 30 days left.
    await sell('sub_2', 'prod_biz');
    await change('sub_2', { status: 'canceled' }, NOW + 1000, 'subscription.canceled');
    // An older Pro subscription's cancellation, with two days left, arrives only now.
    creem.sub_1 = { status: 'canceled', product: 'prod_pro', periodEnd: NOW + 2 * DAY };
    expect(await deliver(event('subscription.canceled', { sub: 'sub_1' }), NOW + 2000)).toBe('recorded');
    expect(ws()).toMatchObject({ plan: 'business', plan_status: 'canceled', plan_expires_at: END, billing_subscription_id: 'sub_2' });
    expect(effectivePlan(getWorkspace(db, t.workspace.id, NOW + 3 * DAY)!, NOW + 3 * DAY)).toBe('business');
  });

  it('accepts a brand-new subscription once the previous one has ended', async () => {
    await sell();
    await change('sub_1', { status: 'canceled', periodEnd: NOW }, NOW + 1000, 'subscription.canceled');
    expect(ws()).toMatchObject({ plan: 'free', plan_status: 'canceled' });
    creem.sub_2 = { status: 'active', product: 'prod_pro' };
    expect(await deliver(event('checkout.completed', { sub: 'sub_2' }), NOW + 2000)).toBe('plan_granted');
    expect(ws()).toMatchObject({ plan: 'pro', plan_status: 'active', billing_subscription_id: 'sub_2' });
    expect(duplicateSubscriptions(db, ws(), NOW + 2000)).toEqual([]);
  });
});

describe('when Creem cannot be asked', () => {
  it('keeps the event, changes nothing, and handles it when it is delivered again', async () => {
    quiet();
    creem.sub_1 = 503;
    const e = event('checkout.completed');
    await expectCode(() => deliver(e), 'billing_failed');
    expect(ws().plan).toBe('free');
    expect(ledger()).toBeUndefined();
    expect(db.prepare('SELECT outcome, workspace_id FROM billing_events').all()).toEqual([{ outcome: 'pending', workspace_id: t.workspace.id }]);
    creem.sub_1 = { status: 'active' };
    expect(await deliver(e, NOW + 60_000)).toBe('plan_granted');
    expect(ws().plan).toBe('pro');
    expect(db.prepare('SELECT outcome FROM billing_events').all()).toEqual([{ outcome: 'plan_granted' }]);
  });

  it('is not configured without an API key, and says so instead of guessing', async () => {
    await expectCode(() => handleBillingEvent(db, event('checkout.completed'), { ...API_ENV, CREEM_API_KEY: '' }, api as unknown as typeof fetch, NOW), 'billing_not_configured');
    expect(api).not.toHaveBeenCalled();
    expect(ws().plan).toBe('free');
  });

  describe('the daily job', () => {
    const maintain = (now: number, env: Record<string, string | undefined> = API_ENV) => runBillingMaintenance(db, env, api as unknown as typeof fetch, now);

    it('handles events that were kept', async () => {
      quiet();
      creem.sub_1 = 500;
      await expectCode(() => deliver(event('checkout.completed')), 'billing_failed');
      // Still down: nothing is lost.
      expect(await maintain(NOW + DAY)).toEqual({ events: 0, subscriptions: 0 });
      expect(count(db, 'billing_events', `outcome = 'pending'`)).toBe(1);
      creem.sub_1 = { status: 'active' };
      expect(await maintain(NOW + 2 * DAY)).toEqual({ events: 1, subscriptions: 0 });
      expect(ws()).toMatchObject({ plan: 'pro', plan_status: 'active' });
      expect(await maintain(NOW + 3 * DAY)).toEqual({ events: 0, subscriptions: 0 });
    });

    it('extends a plan whose renewal webhook was lost', async () => {
      await sell();
      // Creem renewed; QuoteSign never heard. One day before the plan would lapse:
      creem.sub_1 = { status: 'active', periodEnd: END + 30 * DAY };
      expect(await maintain(END + GRACE - DAY)).toEqual({ events: 0, subscriptions: 1 });
      expect(ws()).toMatchObject({ plan: 'pro', plan_status: 'active', plan_expires_at: END + 30 * DAY + GRACE });
    });

    it('records a subscription that ended without a word', async () => {
      await sell();
      creem.sub_1 = { status: 'canceled', periodEnd: END };
      expect(await maintain(END + GRACE - DAY)).toEqual({ events: 0, subscriptions: 1 });
      expect(ws()).toMatchObject({ plan: 'free', plan_status: 'canceled', plan_expires_at: null });
      // What is over is not asked about again.
      api.mockClear();
      expect(await maintain(END + GRACE + 5 * DAY)).toEqual({ events: 0, subscriptions: 0 });
      expect(api).not.toHaveBeenCalled();
    });

    it('asks only about subscriptions whose paid time is running out, and not twice in a row', async () => {
      await sell();
      api.mockClear();
      expect(await maintain(NOW + 10 * DAY)).toEqual({ events: 0, subscriptions: 0 });
      expect(api).not.toHaveBeenCalled();
      expect(await maintain(END + GRACE - DAY)).toEqual({ events: 0, subscriptions: 1 });
      expect(await maintain(END + GRACE - DAY + 3_600_000)).toEqual({ events: 0, subscriptions: 0 });
      expect(calls()).toEqual(lookups('sub_1'));
    });

    it('is not held up by one subscription that cannot be looked up, and never changes anything at Creem', async () => {
      quiet();
      await sell('sub_1');
      const other = await makeTenant(db);
      creem.sub_2 = { status: 'active', workspace: other.workspace.id, customer: 'cust_2' };
      await deliver(event('checkout.completed', { sub: 'sub_2', workspace: other.workspace.id, customer: 'cust_2' }));
      creem.sub_1 = 500;
      creem.sub_2 = { status: 'active', workspace: other.workspace.id, customer: 'cust_2', periodEnd: END + 30 * DAY };
      api.mockClear();
      expect(await maintain(END + GRACE)).toEqual({ events: 0, subscriptions: 1 });
      expect(wsOf(other.workspace.id).plan_expires_at).toBe(END + 30 * DAY + GRACE);
      expect(calls()).toEqual(lookups('sub_1', 'sub_2'));
      // A subscription Creem does not know is left as it is.
      delete creem.sub_2;
      expect(await maintain(END + 30 * DAY + GRACE)).toEqual({ events: 0, subscriptions: 0 });
      expect(ledger('sub_2')).toMatchObject({ state: 'active' });
    });

    it('does nothing while billing is not configured', async () => {
      await sell();
      api.mockClear();
      expect(await maintain(END + GRACE, { ...API_ENV, CREEM_API_KEY: '' })).toEqual({ events: 0, subscriptions: 0 });
      expect(api).not.toHaveBeenCalled();
    });
  });
});

describe('startPlanChange (checkout, in-place upgrade, or neither)', () => {
  const buyer = () => ({ ...t.actor, email: t.user.email });
  const buy = (plan: 'pro' | 'business', now = NOW, env: Record<string, string | undefined> = API_ENV) => startPlanChange(db, ws(), buyer(), plan, env, api as unknown as typeof fetch, now);
  const CHECKOUT = { kind: 'checkout', url: 'https://checkout.creem.io/ch_9' };
  /** A day after the plan lapsed locally: no renewal was ever heard of. */
  const LATER = END + GRACE + DAY;

  it('opens a new checkout when the workspace has no subscription', async () => {
    expect(await buy('pro')).toEqual(CHECKOUT);
    expect(calls()).toEqual(['POST /v1/checkouts']);
    const body = JSON.parse((api.mock.calls[0]![1] as RequestInit).body as string) as { product_id: string; metadata: Record<string, string> };
    expect(body).toMatchObject({ product_id: 'prod_pro', metadata: { workspace_id: t.workspace.id, plan_tier: 'pro' } });
    expect(ws().plan).toBe('free'); // granted later, by webhook
  });

  it('upgrades the running subscription in place and reads the result back from Creem', async () => {
    await sell();
    api.mockClear();
    expect(await buy('business', NOW + 5000)).toEqual({ kind: 'upgraded', plan: 'business' });
    expect(calls()).toEqual(['POST /v1/subscriptions/sub_1/upgrade', ...lookups('sub_1')]);
    expect(JSON.parse((api.mock.calls[0]![1] as RequestInit).body as string)).toEqual({ product_id: 'prod_biz', update_behavior: 'proration-charge-immediately' });
    expect(ws()).toMatchObject({ plan: 'business', plan_status: 'active', plan_expires_at: END + GRACE, billing_subscription_id: 'sub_1' });
    expect(audit()[0]).toMatchObject({ actor_type: 'user', actor_label: t.actor.label, detail: 'pro → business (subscription sub_1: active)' });
    expect(count(db, 'billing_subscriptions')).toBe(1);
    // The webhook Creem sends for the upgrade agrees.
    expect(await deliver(event('subscription.update'), NOW + 6000)).toBe('plan_granted');
    expect(ws().plan).toBe('business');
  });

  it('leaves the plan untouched when Creem rejects the upgrade', async () => {
    quiet();
    await sell();
    upgradeStatus = 422;
    await expectCode(() => buy('business', NOW + 5000), 'billing_failed');
    expect(ws()).toMatchObject({ plan: 'pro', plan_status: 'active' });
  });

  it.each<[string, () => void]>([
    ['its record does not show the new plan yet', () => (upgradeShows = false)],
    ['it cannot be asked afterwards', () => (creem.sub_1 = 503)],
  ])('reports the upgrade as pending when Creem accepted it but %s', async (_label, arrange) => {
    quiet();
    await sell();
    arrange();
    expect(await buy('business', NOW + 5000)).toEqual({ kind: 'pending' });
    expect(ws().plan).toBe('pro');
    // The webhook settles it.
    creem.sub_1 = { status: 'active', product: 'prod_biz' };
    expect(await deliver(event('subscription.update'), NOW + 6000)).toBe('plan_granted');
    expect(ws().plan).toBe('business');
  });

  it('refuses a same-tier or lower-tier "upgrade" without calling Creem', async () => {
    await sell('sub_1', 'prod_biz');
    api.mockClear();
    await expectCode(() => buy('business'), 'invalid_state');
    await expectCode(() => buy('pro'), 'invalid_state');
    expect(api).not.toHaveBeenCalled();
  });

  it('sells a new subscription to a workspace whose only one is over, with or without paid time left', async () => {
    await sell();
    await change('sub_1', { status: 'canceled' }, NOW + 1000, 'subscription.canceled');
    api.mockClear();
    // Cancelled, access until the period end: buying again is allowed, and nothing needs looking up.
    expect(ws()).toMatchObject({ plan: 'pro', plan_status: 'canceled' });
    expect(await buy('business', NOW + 2000)).toEqual(CHECKOUT);
    expect(await buy('pro', END + DAY)).toEqual(CHECKOUT);
    expect(calls()).toEqual(['POST /v1/checkouts', 'POST /v1/checkouts']);
  });

  describe('when the plan lapsed locally but nothing said the subscription ended', () => {
    beforeEach(async () => {
      await sell();
      api.mockClear();
      expect(hasLiveSubscription(ws(), LATER)).toBe(false);
    });

    it('restores the plan instead of selling a second subscription when Creem says it is still running', async () => {
      creem.sub_1 = { status: 'active', periodEnd: END + 30 * DAY };
      expect(await buy('pro', LATER)).toEqual({ kind: 'reconciled', plan: 'pro' });
      expect(calls()).toEqual(lookups('sub_1'));
      expect(ws()).toMatchObject({ plan: 'pro', plan_status: 'active', plan_expires_at: END + 30 * DAY + GRACE });
      expect(audit()[0]).toMatchObject({ actor_type: 'user', detail: 'free → pro (subscription sub_1: active)' });
    });

    it('upgrades that same subscription when a higher plan was asked for', async () => {
      creem.sub_1 = { status: 'active', periodEnd: END + 30 * DAY };
      expect(await buy('business', LATER)).toEqual({ kind: 'upgraded', plan: 'business' });
      expect(calls()).toEqual([...lookups('sub_1'), 'POST /v1/subscriptions/sub_1/upgrade', ...lookups('sub_1')]);
      expect(ws()).toMatchObject({ plan: 'business', billing_subscription_id: 'sub_1' });
    });

    it('restores a subscription that is ending only until the date it ends', async () => {
      creem.sub_1 = { status: 'scheduled_cancel', periodEnd: LATER + 5 * DAY };
      expect(await buy('pro', LATER)).toEqual({ kind: 'reconciled', plan: 'pro' });
      expect(ws()).toMatchObject({ plan: 'pro', plan_status: 'canceling', plan_expires_at: LATER + 5 * DAY });
    });

    it.each<[string, Remote]>([
      ['overdue, with Creem still retrying the payment', { status: 'past_due' }],
      ['shown as active although its period is long over', { status: 'active' }],
      ['paused', { status: 'paused' }],
      ['in a state QuoteSign does not know', { status: 'unpaid' }],
      ['active without any period', { status: 'active', periodEnd: null }],
    ])('sells nothing, and cancels nothing, while the old subscription is %s', async (_label, remote) => {
      creem.sub_1 = remote;
      await expectCode(() => buy('pro', LATER), 'billing_recover');
      await expectCode(() => buy('business', LATER + 1000), 'billing_recover');
      // Asked, and nothing else: no checkout, no cancellation, no change of any kind at Creem.
      expect(calls()).toEqual(lookups('sub_1', 'sub_1'));
      expect(ws()).toMatchObject({ plan: 'free', billing_subscription_id: 'sub_1' });
      // Clicking again does not buy time either.
      expect(effectivePlan(ws(), LATER + 1000)).toBe('free');
    });

    it('lets a payment that came through meanwhile stand', async () => {
      // The lookup sees "past due"; the renewal is recorded while the answer is on its way.
      creem.sub_1 = { status: 'past_due' };
      const slow = vi.fn(async (url: string, init?: RequestInit) => {
        const res = await api(url, init);
        if (slow.mock.calls.length === 1) {
          creem.sub_1 = { status: 'active', periodEnd: END + 30 * DAY };
          await deliver(event('subscription.paid'), LATER + 500);
        }
        return res;
      });
      expect(await startPlanChange(db, ws(), buyer(), 'pro', API_ENV, slow as unknown as typeof fetch, LATER)).toEqual({ kind: 'reconciled', plan: 'pro' });
      expect(ws()).toMatchObject({ plan: 'pro', plan_status: 'active', plan_expires_at: END + 30 * DAY + GRACE });
      expect(calls().every((c) => c.startsWith('GET '))).toBe(true);
    });

    it.each<[string, Remote | undefined]>([
      ['cancelled', { status: 'canceled', periodEnd: END }],
      ['unknown to Creem', undefined],
    ])('records it as over and opens a checkout when it is %s', async (_label, remote) => {
      if (remote) creem.sub_1 = remote;
      else delete creem.sub_1;
      expect(await buy('pro', LATER)).toEqual(CHECKOUT);
      expect(calls()).toEqual([...lookups('sub_1'), 'POST /v1/checkouts']);
      expect(ws()).toMatchObject({ plan: 'free', plan_status: 'canceled' });
      expect(ledger()).toMatchObject({ state: 'canceled' });
      // Next time there is nothing left to ask.
      api.mockClear();
      expect(await buy('pro', LATER + 1000)).toEqual(CHECKOUT);
      expect(calls()).toEqual(['POST /v1/checkouts']);
    });

    it('sells nothing while Creem cannot be reached', async () => {
      quiet();
      creem.sub_1 = 500;
      await expectCode(() => buy('pro', LATER), 'billing_failed');
      expect(calls()).toEqual(lookups('sub_1'));
      expect(ledger()).toMatchObject({ state: 'active' });
    });

    it('asks about every subscription of the workspace that is not over', async () => {
      quiet();
      creem.sub_2 = { status: 'active', product: 'prod_pro', periodEnd: END };
      await deliver(event('subscription.paid', { sub: 'sub_2' }), NOW + 1000);
      api.mockClear();
      creem.sub_1 = { status: 'canceled', periodEnd: END };
      creem.sub_2 = { status: 'paused' };
      await expectCode(() => buy('pro', LATER), 'billing_recover');
      expect(calls().sort()).toEqual(lookups('sub_1', 'sub_2'));
    });
  });

  it('handles a payment whose webhook is still waiting instead of selling the same thing twice', async () => {
    quiet();
    creem.sub_1 = 503;
    await expectCode(() => deliver(event('checkout.completed')), 'billing_failed');
    // The customer is back on the billing page, sees Free and clicks again.
    creem.sub_1 = { status: 'active' };
    api.mockClear();
    expect(await buy('pro', NOW + 60_000)).toEqual({ kind: 'reconciled', plan: 'pro' });
    expect(calls()).toEqual(lookups('sub_1'));
    expect(ws()).toMatchObject({ plan: 'pro', plan_status: 'active' });
  });

  it('refuses to start a checkout that the webhook could never complete', async () => {
    for (const broken of [{ ...API_ENV, CREEM_WEBHOOK_SECRET: '' }, { ...API_ENV, CREEM_WEBHOOK_SECRET: 'replace-with-your-creem-webhook-secret' }, { ...API_ENV, CREEM_PRODUCT_BUSINESS: 'prod_pro' }]) {
      await expectCode(() => buy('pro', NOW, broken), 'billing_not_configured');
    }
    await expectCode(() => buy('pro', NOW, { ...API_ENV, CREEM_API_KEY: undefined }), 'billing_not_configured');
    expect(api).not.toHaveBeenCalled();
  });
});

describe('POST /api/webhooks/billing', () => {
  const SECRET = API_ENV.CREEM_WEBHOOK_SECRET;

  beforeEach(() => {
    setDbForTests(db);
    for (const [k, v] of Object.entries(API_ENV)) vi.stubEnv(k, v);
    vi.stubGlobal('fetch', api);
    // The route reads the real clock.
    vi.useFakeTimers({ now: NOW + 60_000, toFake: ['Date'] });
    creem.sub_1 = { status: 'active', product: 'prod_biz' };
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
    const res = await send(JSON.stringify(event('checkout.completed')));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ received: true, outcome: 'plan_granted' });
    expect(ws()).toMatchObject({ plan: 'business', plan_expires_at: END + GRACE });
    expect(ledger()).toMatchObject({ event_at: NOW + 60_000 });
  });

  it('answers 503 while Creem cannot be asked, so that the event is sent again, and handles it then', async () => {
    quiet();
    creem.sub_1 = 502;
    const body = JSON.stringify(event('checkout.completed'));
    const res = await send(body);
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'billing_failed' });
    expect(ws().plan).toBe('free');
    expect(count(db, 'billing_events', `outcome = 'pending'`)).toBe(1);
    creem.sub_1 = { status: 'active' };
    const again = await send(body);
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual({ received: true, outcome: 'plan_granted' });
    expect(ws().plan).toBe('pro');
  });

  it('answers a redelivery with 200 and outcome "duplicate"', async () => {
    const body = JSON.stringify(event('checkout.completed'));
    await send(body);
    const res = await send(body);
    expect(res.status).toBe(200);
    expect((await res.json()).outcome).toBe('duplicate');
    expect(count(db, 'billing_events')).toBe(1);
  });

  it('rejects a missing, wrong or body-mismatched signature with 401, before asking Creem anything', async () => {
    const body = JSON.stringify(event('checkout.completed'));
    expect((await send(body, null)).status).toBe(401);
    expect((await send(body, 'a'.repeat(64))).status).toBe(401);
    expect((await send(body.replace('sub_1', 'sub_2'), signCreemPayload(body, SECRET))).status).toBe(401);
    expect((await send(body, signCreemPayload(body, 'attacker-secret'))).status).toBe(401);
    expect(ws().plan).toBe('free');
    expect(count(db, 'billing_events')).toBe(0);
    expect(api).not.toHaveBeenCalled();
  });

  it('returns 503 when the webhook secret or provider is not configured', async () => {
    vi.stubEnv('CREEM_WEBHOOK_SECRET', '');
    expect((await send(JSON.stringify(event('checkout.completed')), signCreemPayload('x', ''))).status).toBe(503);
    vi.stubEnv('CREEM_WEBHOOK_SECRET', SECRET);
    vi.stubEnv('BILLING_PROVIDER', '');
    expect((await send(JSON.stringify(event('checkout.completed')))).status).toBe(503);
  });

  it('returns 400 for signed but malformed payloads', async () => {
    expect((await send('not json')).status).toBe(400);
    expect((await send(JSON.stringify({ eventType: 'checkout.completed' }))).status).toBe(400);
    expect((await send('[]')).status).toBe(400);
  });

  it('acknowledges ignored events with 200 so Creem stops retrying', async () => {
    quiet();
    creem.sub_1 = { status: 'active', product: 'prod_unknown' };
    const res = await send(JSON.stringify(event('checkout.completed')));
    expect(res.status).toBe(200);
    expect((await res.json()).outcome).toBe('ignored_unknown_product');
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
