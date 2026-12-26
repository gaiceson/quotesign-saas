import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { POST } from '@/app/api/webhooks/billing/route';
import { setDbForTests, type Db } from '@/lib/db';
import { listAudit } from '@/lib/audit';
import { signCreemPayload } from '@/lib/billing/creem';
import { duplicateSubscriptions } from '@/lib/billing/entitlement';
import { crowdedWorkspaces, openBillingItems, resolutionsOf, resolveSubscription } from '@/lib/billing/operator';
import { CHECKOUT_REUSE_MS, hasUnsettledBilling, confirmPendingUpgrade, handleBillingEvent, hasLiveSubscription, isCreemEvent, PENDING_UPGRADE_MS, RENEWAL_GRACE_MS, runBillingMaintenance, startPlanChange, type CreemEvent } from '@/lib/billing/webhook';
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
/** Something that happens at Creem right after it carried out an upgrade. */
let afterUpgrade: (() => void) | null;
/** Number of checkouts Creem has opened; each has a URL of its own once `distinctCheckouts` is set. */
let checkoutsOpened: number;
let distinctCheckouts: boolean;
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
      afterUpgrade?.();
      return Response.json({ id: upgrade[1], object: 'subscription', status: 'active', product: { id: product } });
    }
    if (url.endsWith('/v1/checkouts') && method === 'POST') {
      checkoutsOpened += 1;
      return Response.json({ checkout_url: distinctCheckouts ? `https://checkout.creem.io/ch_${checkoutsOpened}` : 'https://checkout.creem.io/ch_9' });
    }
    return new Response('unexpected request', { status: 500 });
  });
}

beforeEach(async () => {
  db = testDb();
  t = await makeTenant(db);
  creem = {};
  upgradeShows = true;
  upgradeStatus = 200;
  afterUpgrade = null;
  checkoutsOpened = 0;
  distinctCheckouts = false;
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
type Upkeep = { lookup_seq: number; checked_at: number | null; unresolved: string | null; pending_plan: string | null; pending_since: number | null };
const upkeep = (id = 'sub_1') => db.prepare('SELECT lookup_seq, checked_at, unresolved, pending_plan, pending_since FROM billing_subscriptions WHERE id = ?').get(id) as Upkeep | undefined;
const events = () => db.prepare('SELECT event_type, outcome, workspace_id FROM billing_events ORDER BY rowid').all() as { event_type: string; outcome: string; workspace_id: string | null }[];
const audit = () => listAudit(db, t.workspace.id).filter((a) => a.action === 'billing.plan_changed');
/** Lets everything that is ready to run, run. */
const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
/**
 * Creem's API with slow answers: what it says is fixed at the moment it is asked, and the answer
 * arrives only when the test releases it (oldest first).
 */
function slowCreem() {
  const held: (() => void)[] = [];
  const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
    const res = await api(url, init);
    await new Promise<void>((resolve) => held.push(resolve));
    return res;
  });
  const release = () => held.shift()?.();
  /** Lets every answer through, oldest first, until `work` is done. */
  const finish = async <T>(work: Promise<T>): Promise<T> => {
    let done = false;
    void work.then(
      () => (done = true),
      () => (done = true),
    );
    while (!done) {
      await settle();
      release();
    }
    return work;
  };
  return { fetchImpl: fetchImpl as unknown as typeof fetch, release, finish, onTheWay: () => held.length };
}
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
/** A purchase started by the owner of a workspace. */
const buyAs = (who: Tenant, plan: 'pro' | 'business', now = NOW) => startPlanChange(db, wsOf(who.workspace.id), { ...who.actor, email: who.user.email }, plan, API_ENV, api as unknown as typeof fetch, now);
const CHECKOUT = { kind: 'checkout', url: 'https://checkout.creem.io/ch_9' };
/** The n-th checkout Creem opened in a test that sets `distinctCheckouts`. */
const checkoutNo = (no: number) => ({ kind: 'checkout', url: `https://checkout.creem.io/ch_${no}` });
const dispute = (id = 'sub_1') => db.prepare('SELECT unresolved, disputed_workspace_id, owner_confirmed_at FROM billing_subscriptions WHERE id = ?').get(id) as { unresolved: string | null; disputed_workspace_id: string | null; owner_confirmed_at: number | null };
const auditOf = (who: Tenant) => listAudit(db, who.workspace.id).filter((a) => a.action === 'billing.plan_changed');
const DISPUTED = 'subscription sub_1: the payment records also attribute it to another workspace; plan changes are on hold until support has checked it';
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

  it('concludes nothing from a subscription Creem’s API does not know, and keeps the event until it does', async () => {
    await sell();
    delete creem.sub_1;
    const e = event();
    expect(await deliver(e)).toBe('pending');
    expect(ws()).toMatchObject({ plan: 'pro', plan_status: 'active' });
    expect(ledger()).toMatchObject({ state: 'active', paid_through: END + GRACE });
    expect(upkeep()).toMatchObject({ unresolved: 'missing' });
    expect(events()[1]).toMatchObject({ outcome: 'pending', workspace_id: t.workspace.id });
    // Sent again once Creem knows it, the same event is processed.
    creem.sub_1 = { status: 'canceled', periodEnd: NOW - DAY };
    expect(await deliver(e, NOW + 1000)).toBe('plan_revoked');
    expect(upkeep()).toMatchObject({ unresolved: null });
    expect(events()[1]).toMatchObject({ outcome: 'plan_revoked' });
  });

  it('keeps a first checkout that Creem’s API does not show yet, and grants the plan when it does', async () => {
    expect(await deliver(event('checkout.completed'))).toBe('pending');
    expect(ledger()).toBeUndefined();
    expect(ws().plan).toBe('free');
    expect(events()).toEqual([{ event_type: 'checkout.completed', outcome: 'pending', workspace_id: t.workspace.id }]);
    // Nobody delivers it again; the daily job asks.
    creem.sub_1 = { status: 'active' };
    expect(await runBillingMaintenance(db, API_ENV, api as unknown as typeof fetch, NOW + DAY)).toEqual({ events: 1, subscriptions: 0 });
    expect(ws()).toMatchObject({ plan: 'pro', plan_status: 'active', billing_subscription_id: 'sub_1' });
    expect(events()).toEqual([{ event_type: 'checkout.completed', outcome: 'plan_granted', workspace_id: t.workspace.id }]);
  });

  it('records the end of a subscription also when its product is no longer one of the plans', async () => {
    await sell();
    creem.sub_1 = { status: 'canceled', product: 'prod_retired', periodEnd: NOW - DAY };
    expect(await deliver(event('subscription.canceled'), NOW + 1000)).toBe('recorded');
    expect(ledger()).toMatchObject({ state: 'canceled', plan: 'pro', paid_through: NOW - DAY });
    expect(ws()).toMatchObject({ plan: 'free', plan_status: 'canceled' });
  });

  it('decides nothing about one of its own subscriptions that is on a product it is not configured for', async () => {
    quiet();
    await sell();
    creem.sub_1 = { status: 'active', product: 'prod_typo' };
    expect(await deliver(event('subscription.update'), NOW + 1000)).toBe('pending');
    // Neither taken away nor believed: what was known stands until the configuration is put right.
    expect(ledger()).toMatchObject({ state: 'active', plan: 'pro', paid_through: END + GRACE });
    expect(upkeep()).toMatchObject({ unresolved: 'product' });
    expect(ws().plan).toBe('pro');
    const fixed = { ...API_ENV, CREEM_PRODUCT_BUSINESS: 'prod_typo' };
    expect(await runBillingMaintenance(db, fixed, api as unknown as typeof fetch, NOW + DAY)).toEqual({ events: 1, subscriptions: 0 });
    expect(ws().plan).toBe('business');
    expect(upkeep()).toMatchObject({ unresolved: null });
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

  it('asks Creem about a subscription once at a time, so two overlapping notices are recorded in the order it was asked', async () => {
    await sell('sub_1', 'prod_pro', NOW);
    const slow = slowCreem();
    // Creem is asked while the subscription is still Pro; the answer takes its time.
    const first = handleBillingEvent(db, event('subscription.update'), API_ENV, slow.fetchImpl, NOW + 1000);
    await settle();
    expect(slow.onTheWay()).toBe(1);
    // Meanwhile it is upgraded, and the notice about that arrives in the same millisecond.
    creem.sub_1 = { status: 'active', product: 'prod_biz' };
    const second = handleBillingEvent(db, event('subscription.update'), API_ENV, slow.fetchImpl, NOW + 1000);
    await settle();
    // Creem is not asked a second time before the first answer is in.
    expect(slow.onTheWay()).toBe(1);
    expect(slow.fetchImpl).toHaveBeenCalledTimes(1);
    slow.release();
    expect(await first).toBe('plan_granted');
    expect(ws().plan).toBe('pro');
    await settle();
    expect(slow.fetchImpl).toHaveBeenCalledTimes(2);
    slow.release();
    expect(await second).toBe('plan_granted');
    expect(ws().plan).toBe('business');
    expect(ledger()).toMatchObject({ plan: 'business' });
  });

  it('numbers every question to Creem, whatever the clock says', async () => {
    await sell();
    const before = upkeep()!.lookup_seq;
    // The same instant, and then a clock that went backwards.
    await change('sub_1', { product: 'prod_biz' }, NOW);
    expect(ws().plan).toBe('business');
    await change('sub_1', { product: 'prod_pro' }, NOW - 5000);
    expect(ws().plan).toBe('pro');
    expect(upkeep()!.lookup_seq).toBe(before + 2);
  });

  it('does not put an answer over one that another server process recorded from a later question', async () => {
    await sell('sub_1', 'prod_biz');
    // As if a second process had asked Creem after this one and recorded its answer first.
    db.prepare('UPDATE billing_subscriptions SET lookup_seq = lookup_seq + 10').run();
    creem.sub_1 = { status: 'active', product: 'prod_pro' };
    expect(await deliver(event('subscription.update'), NOW + 5000)).toBe('ignored_out_of_order');
    expect(ws().plan).toBe('business');
    expect(ledger()).toMatchObject({ plan: 'business', event_at: NOW });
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

  it('handles two overlapping deliveries of the same event once', async () => {
    creem.sub_1 = { status: 'active' };
    const slow = slowCreem();
    const e = event('checkout.completed');
    const both = [handleBillingEvent(db, e, API_ENV, slow.fetchImpl, NOW), handleBillingEvent(db, e, API_ENV, slow.fetchImpl, NOW)];
    await settle();
    expect(slow.onTheWay()).toBe(1);
    slow.release();
    expect(await Promise.all(both)).toEqual(['plan_granted', 'duplicate']);
    expect(slow.fetchImpl).toHaveBeenCalledTimes(1);
    expect(events()).toEqual([{ event_type: 'checkout.completed', outcome: 'plan_granted', workspace_id: t.workspace.id }]);
  });

  it.each([
    ['cannot reach Creem', [503, 200]],
    ['is handled', [200, 503]],
  ])('ends up handled, once, when two deliveries of one event overlap and the first %s', async (_label, statuses) => {
    quiet();
    creem.sub_1 = { status: 'active' };
    const flaky = vi.fn(async (url: string, init?: RequestInit) => (statuses[flaky.mock.calls.length - 1] === 200 ? api(url, init) : new Response('no', { status: 503 })));
    const e = event('checkout.completed');
    const results = await Promise.allSettled([handleBillingEvent(db, e, API_ENV, flaky as unknown as typeof fetch, NOW), handleBillingEvent(db, e, API_ENV, flaky as unknown as typeof fetch, NOW)]);
    expect(results.map((r) => (r.status === 'fulfilled' ? r.value : 'failed')).sort()).toEqual(statuses[0] === 200 ? ['duplicate', 'plan_granted'] : ['failed', 'plan_granted']);
    expect(events()).toEqual([{ event_type: 'checkout.completed', outcome: 'plan_granted', workspace_id: t.workspace.id }]);
    expect(ws().plan).toBe('pro');
  });

  it('records every event with its outcome', async () => {
    quiet();
    await sell();
    // Something else the same Creem account sells: it names no QuoteSign workspace.
    creem.sub_x = { status: 'active', product: 'prod_unknown', workspace: null };
    await deliver(event('subscription.paid', { sub: 'sub_x', workspace: null }));
    await deliver(event('checkout.completed', { sub: null }));
    expect(events()).toEqual([
      { event_type: 'checkout.completed', outcome: 'plan_granted', workspace_id: t.workspace.id },
      { event_type: 'subscription.paid', outcome: 'ignored_unknown_product', workspace_id: null },
      { event_type: 'checkout.completed', outcome: 'recorded', workspace_id: null },
    ]);
  });

  it('can retry an event whose stored copy was cut off', async () => {
    quiet();
    creem.sub_1 = 503;
    const e = event('checkout.completed');
    (e.object as Record<string, unknown>).note = 'x'.repeat(105_000);
    await expectCode(() => deliver(e), 'billing_failed');
    const stored = db.prepare('SELECT payload, subscription_id, workspace_hint FROM billing_events').get() as { payload: string; subscription_id: string; workspace_hint: string };
    expect(() => JSON.parse(stored.payload)).toThrow();
    expect(stored).toMatchObject({ subscription_id: 'sub_1', workspace_hint: t.workspace.id });
    creem.sub_1 = { status: 'active' };
    expect(await runBillingMaintenance(db, API_ENV, api as unknown as typeof fetch, NOW + DAY)).toEqual({ events: 1, subscriptions: 0 });
    expect(ws().plan).toBe('pro');
  });

  it('completes an event that an earlier version kept without what a retry needs, when Creem delivers it again', async () => {
    // Stored cut off, before the subscription and workspace were kept apart from the payload.
    db.prepare(`INSERT INTO billing_events (id, event_type, outcome, payload, created_at) VALUES ('evt_legacy', 'checkout.completed', 'pending', '{"id":"evt_legacy","eventType":"checkout.compl', ?)`).run(NOW - DAY);
    creem.sub_1 = { status: 'active', workspace: null };
    expect(await deliver({ ...event('checkout.completed'), id: 'evt_legacy' })).toBe('plan_granted');
    expect(db.prepare(`SELECT outcome, subscription_id, workspace_hint, workspace_id FROM billing_events WHERE id = 'evt_legacy'`).get()).toEqual({
      outcome: 'plan_granted',
      subscription_id: 'sub_1',
      workspace_hint: t.workspace.id,
      workspace_id: t.workspace.id,
    });
    expect(ws()).toMatchObject({ plan: 'pro', billing_subscription_id: 'sub_1' });
    expect(count(db, 'billing_events')).toBe(1);
  });

  it('does not call an event handled on the strength of an answer that is older than one which settled nothing', async () => {
    await sell();
    // (Another process asked later and was told Creem does not know the subscription.)
    db.prepare(`UPDATE billing_subscriptions SET lookup_seq = lookup_seq + 10, unresolved = 'missing'`).run();
    expect(await deliver(event('subscription.paid'), NOW + 1000)).toBe('pending');
    expect(events().at(-1)).toMatchObject({ event_type: 'subscription.paid', outcome: 'pending' });
  });
});

describe('whose subscription it is', () => {
  it('goes by the workspace Creem has on the subscription, before what the event says', async () => {
    quiet();
    const other = await makeTenant(db);
    creem.sub_1 = { status: 'active', workspace: t.workspace.id };
    expect(await deliver(event('checkout.completed', { workspace: other.workspace.id }))).toBe('plan_granted');
    expect(ws().plan).toBe('pro');
    expect(wsOf(other.workspace.id).plan).toBe('free');
    // …but the two do not agree, and that is on record.
    expect(dispute()).toMatchObject({ unresolved: 'owner', disputed_workspace_id: other.workspace.id });
  });

  it('uses the workspace the event names when Creem’s record names none', async () => {
    creem.sub_1 = { status: 'active', workspace: null };
    expect(await deliver(event('checkout.completed'))).toBe('plan_granted');
    expect(ledger()).toMatchObject({ workspace_id: t.workspace.id });
  });

  it('never works out the workspace from who the customer is', async () => {
    quiet();
    const other = await makeTenant(db);
    await sell();
    // The same customer pays for a second subscription. For the moment nothing says for which workspace.
    creem.sub_2 = { status: 'active', product: 'prod_biz', workspace: null, customer: 'cust_1' };
    expect(await deliver(event('subscription.paid', { sub: 'sub_2', workspace: null }), NOW + 1000)).toBe('ignored_unknown_workspace');
    expect(ledger('sub_2')).toMatchObject({ workspace_id: null, state: 'active', plan: 'business' });
    expect(ws()).toMatchObject({ plan: 'pro', billing_subscription_id: 'sub_1' });
    expect(duplicateSubscriptions(db, ws(), NOW)).toEqual([]);
    // Creem's record turns out to name the other workspace: that is whose it is.
    creem.sub_2 = { status: 'active', product: 'prod_biz', workspace: other.workspace.id, customer: 'cust_1' };
    expect(await runBillingMaintenance(db, API_ENV, api as unknown as typeof fetch, NOW + DAY)).toEqual({ events: 0, subscriptions: 1 });
    expect(ledger('sub_2')).toMatchObject({ workspace_id: other.workspace.id });
    expect(wsOf(other.workspace.id)).toMatchObject({ plan: 'business', billing_subscription_id: 'sub_2' });
    expect(ws()).toMatchObject({ plan: 'pro', billing_subscription_id: 'sub_1' });
  });

  it('gives a subscription to nobody while the workspace it names does not exist', async () => {
    quiet();
    await sell();
    // Creem's record names a workspace QuoteSign does not have; the customer is the one of an existing workspace.
    creem.sub_2 = { status: 'active', product: 'prod_biz', workspace: 'ws_missing', customer: 'cust_1' };
    expect(await deliver(event('checkout.completed', { sub: 'sub_2', workspace: t.workspace.id }), NOW + 1000)).toBe('ignored_unknown_workspace');
    expect(ledger('sub_2')).toMatchObject({ workspace_id: null });
    expect(ws()).toMatchObject({ plan: 'pro', billing_subscription_id: 'sub_1' });
  });

  it('does not attribute a subscription about which the events disagree', async () => {
    quiet();
    const other = await makeTenant(db);
    creem.sub_1 = 503;
    await expectCode(() => deliver(event('checkout.completed', { workspace: other.workspace.id })), 'billing_failed');
    creem.sub_1 = { status: 'active', workspace: null };
    expect(await deliver(event('subscription.paid'), NOW + 1000)).toBe('ignored_unknown_workspace');
    expect(ledger()).toMatchObject({ workspace_id: null });
    expect(dispute()).toMatchObject({ unresolved: 'owner' });
    // One of the two is paying for it: neither is sold another one.
    api.mockClear();
    await expectCode(() => buyAs(t, 'pro', NOW + 2000), 'billing_unresolved');
    await expectCode(() => buyAs(other, 'pro', NOW + 3000), 'billing_unresolved');
    expect(calls()).toEqual(lookups('sub_1', 'sub_1'));
    expect(openBillingItems(db)).toEqual([expect.objectContaining({ subscriptionId: 'sub_1', workspaceId: null, state: 'active', plan: 'pro', unresolved: 'owner', pendingEvents: 0 })]);
    expect(openBillingItems(db)[0]!.namedWorkspaces.sort()).toEqual([t.workspace.id, other.workspace.id].sort());
    // The operator finds out whose it is.
    resolveSubscription(db, 'sub_1', { kind: 'owner', workspaceId: other.workspace.id }, 'customer confirmed by email', NOW + 4000);
    expect(wsOf(other.workspace.id)).toMatchObject({ plan: 'pro', billing_subscription_id: 'sub_1' });
    // It stays on the list until Creem has been asked what it is now.
    expect(openBillingItems(db).map((i) => i.subscriptionId)).toEqual(['sub_1']);
    expect(await runBillingMaintenance(db, API_ENV, api as unknown as typeof fetch, NOW + 4500)).toEqual({ events: 0, subscriptions: 1 });
    expect(openBillingItems(db)).toEqual([]);
    api.mockClear();
    expect(await buyAs(t, 'pro', NOW + 5000)).toEqual(CHECKOUT);
    expect(calls()).toEqual(['POST /v1/checkouts']);
  });

  it.each(['the one that names the workspace', 'the one that does not'])('binds the workspace when two events overlap and %s is first', async (firstOne) => {
    creem.sub_1 = { status: 'active', workspace: null };
    const slow = slowCreem();
    const named = () => handleBillingEvent(db, event('checkout.completed'), API_ENV, slow.fetchImpl, NOW);
    const bare = () => handleBillingEvent(db, event('subscription.paid', { workspace: null }), API_ENV, slow.fetchImpl, NOW);
    const [early, late] = firstOne.includes('names') ? [named, bare] : [bare, named];
    // The second one arrives while Creem's answer to the first is on its way.
    const both = [early()];
    await settle();
    both.push(late());
    await settle();
    expect(slow.onTheWay()).toBe(1);
    slow.release();
    await settle();
    slow.release();
    expect(await Promise.all(both)).toEqual(['plan_granted', 'plan_granted']);
    expect(ledger()).toMatchObject({ workspace_id: t.workspace.id });
    expect(ws()).toMatchObject({ plan: 'pro', billing_subscription_id: 'sub_1' });
  });

  it('lets an answer that comes too late to say what the subscription is still say whose it is', async () => {
    quiet();
    creem.sub_1 = { status: 'active', workspace: null };
    expect(await deliver(event('subscription.paid', { workspace: null }))).toBe('ignored_unknown_workspace');
    // (A later answer was recorded by another process meanwhile.)
    db.prepare('UPDATE billing_subscriptions SET lookup_seq = lookup_seq + 10').run();
    expect(await deliver(event('checkout.completed'), NOW + 1000)).toBe('ignored_out_of_order');
    expect(ledger()).toMatchObject({ workspace_id: t.workspace.id, event_at: NOW });
    expect(ws()).toMatchObject({ plan: 'pro', billing_subscription_id: 'sub_1' });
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
    quiet();
    const other = await makeTenant(db);
    await sell();
    // Everything now points at the other workspace; the subscription stays where it was first bound.
    creem.sub_1 = { status: 'active', product: 'prod_biz', periodEnd: END + 30 * DAY, workspace: other.workspace.id };
    expect(await deliver(event('subscription.update', { workspace: other.workspace.id }), NOW + 1000)).toBe('plan_granted');
    expect(wsOf(other.workspace.id)).toMatchObject({ plan: 'free', billing_subscription_id: null });
    // …and while it is unclear whose it is, it gives the workspace that has it no more than it did: not Business, not another month.
    expect(ws()).toMatchObject({ plan: 'pro', plan_expires_at: END + GRACE, billing_subscription_id: 'sub_1' });
    expect(ledger()).toMatchObject({ workspace_id: t.workspace.id, plan: 'pro', period_end: END + 30 * DAY, paid_through: END + GRACE });
    // Support confirms that it is this workspace's: the daily job then records what Creem says in full.
    resolveSubscription(db, 'sub_1', { kind: 'owner', workspaceId: t.workspace.id }, 'checked the invoice', NOW + 2000);
    expect(await runBillingMaintenance(db, API_ENV, api as unknown as typeof fetch, NOW + 3000)).toEqual({ events: 0, subscriptions: 1 });
    expect(ws()).toMatchObject({ plan: 'business', plan_expires_at: END + 30 * DAY + GRACE, billing_subscription_id: 'sub_1' });
    expect(wsOf(other.workspace.id).plan).toBe('free');
  });

  it('keeps a dispute when a later answer merely leaves the workspace out', async () => {
    quiet();
    const other = await makeTenant(db);
    await sell();
    creem.sub_1 = { status: 'active', workspace: other.workspace.id };
    await deliver(event('subscription.update', { workspace: null }), NOW + 1000);
    creem.sub_1 = { status: 'active', workspace: null };
    await deliver(event('subscription.paid', { workspace: null }), NOW + 2000);
    expect(dispute()).toMatchObject({ unresolved: 'owner', disputed_workspace_id: other.workspace.id });
    await expectCode(() => buyAs(t, 'business', NOW + 3000), 'billing_unresolved');
    await expectCode(() => buyAs(other, 'pro', NOW + 4000), 'billing_unresolved');
    expect(audit().filter((a) => a.detail === DISPUTED)).toHaveLength(1);
  });

  it('keeps a cancelled subscription with paid time left on hold as well while the records disagree about it', async () => {
    quiet();
    const other = await makeTenant(db);
    await sell();
    creem.sub_1 = { status: 'canceled', workspace: other.workspace.id };
    await deliver(event('subscription.canceled', { workspace: null }), NOW + 1000);
    expect(ws()).toMatchObject({ plan: 'pro', plan_status: 'canceled', plan_expires_at: END });
    expect(dispute()).toMatchObject({ unresolved: 'owner', disputed_workspace_id: other.workspace.id });
    expect(openBillingItems(db, NOW + 2000).map((i) => i.subscriptionId)).toEqual(['sub_1']);
    await expectCode(() => buyAs(other, 'pro', NOW + 2000), 'billing_unresolved');
    await expectCode(() => buyAs(t, 'business', NOW + 3000), 'billing_unresolved');
    // Once the paid time is used up, nobody gets anything from it and nothing is held back.
    expect(openBillingItems(db, END + DAY)).toEqual([]);
    api.mockClear();
    expect(await buyAs(other, 'pro', END + DAY)).toEqual(CHECKOUT);
    expect(calls()).toEqual(['POST /v1/checkouts']);
  });

  it('puts a subscription that the records attribute to two workspaces on hold for both, and says so once', async () => {
    quiet();
    const other = await makeTenant(db);
    await sell();
    creem.sub_1 = { status: 'active', workspace: other.workspace.id };
    await deliver(event('subscription.update', { workspace: null }), NOW + 1000);
    await deliver(event('subscription.paid', { workspace: null }), NOW + 2000);
    expect(dispute()).toMatchObject({ unresolved: 'owner', disputed_workspace_id: other.workspace.id });
    expect(audit().filter((a) => a.detail === DISPUTED)).toHaveLength(1);
    expect(audit()[0]).toMatchObject({ actor_type: 'system', actor_label: 'QuoteSign' });
    // The workspace that has it keeps its plan, but nothing is sold to either before someone has looked.
    expect(ws()).toMatchObject({ plan: 'pro', billing_subscription_id: 'sub_1' });
    api.mockClear();
    await expectCode(() => buyAs(t, 'business', NOW + 3000), 'billing_unresolved');
    await expectCode(() => buyAs(other, 'pro', NOW + 4000), 'billing_unresolved');
    expect(calls().filter((c) => c.startsWith('POST '))).toEqual([]);
    expect(auditOf(other)).toEqual([]);
    // Creem's record is corrected: the hold ends by itself.
    creem.sub_1 = { status: 'active', workspace: t.workspace.id };
    expect(await buyAs(t, 'business', NOW + 5000)).toEqual({ kind: 'upgraded', plan: 'business' });
    expect(dispute()).toMatchObject({ unresolved: null, disputed_workspace_id: null });
  });

  it('never writes who started a purchase into another workspace’s audit log', async () => {
    quiet();
    const other = await makeTenant(db);
    // A notice that names this workspace is waiting; Creem's own record names the other one.
    creem.sub_1 = 503;
    await expectCode(() => deliver(event('checkout.completed')), 'billing_failed');
    creem.sub_1 = { status: 'active', workspace: other.workspace.id };
    await expectCode(() => buyAs(t, 'pro', NOW + 1000), 'billing_unresolved');
    // The other workspace got its plan through this purchase attempt's lookup — as far as its log goes, from Creem.
    expect(wsOf(other.workspace.id)).toMatchObject({ plan: 'pro', billing_subscription_id: 'sub_1' });
    const theirs = auditOf(other);
    expect(theirs.map((a) => a.detail)).toEqual(expect.arrayContaining(['free → pro (subscription sub_1: active)', DISPUTED]));
    for (const entry of theirs) expect(entry).toMatchObject({ actor_type: 'system' });
    expect(JSON.stringify(listAudit(db, other.workspace.id))).not.toContain(t.user.email);
    expect(JSON.stringify(listAudit(db, other.workspace.id))).not.toContain(t.actor.label);
    // In its own workspace a restored plan is still attributed to the user who asked.
    const mine = await makeTenant(db);
    creem.sub_9 = { status: 'active', workspace: mine.workspace.id };
    db.prepare(`INSERT INTO billing_subscriptions (id, workspace_id, state, plan, event_at, created_at) VALUES ('sub_9', ?, 'paused', 'pro', ?, ?)`).run(mine.workspace.id, NOW, NOW);
    expect(await buyAs(mine, 'pro', NOW + 2000)).toEqual({ kind: 'reconciled', plan: 'pro' });
    expect(auditOf(mine)[0]).toMatchObject({ actor_type: 'user', actor_label: mine.actor.label });
  });

  it('asks again about a cancelled subscription nobody owns yet while it has paid time left', async () => {
    quiet();
    creem.sub_1 = { status: 'canceled', product: 'prod_biz', workspace: null };
    expect(await deliver(event('subscription.canceled', { workspace: null }))).toBe('ignored_unknown_workspace');
    expect(ledger()).toMatchObject({ workspace_id: null, state: 'canceled', paid_through: END });
    // Creem's record names the workspace later on; no webhook says so.
    creem.sub_1 = { status: 'canceled', product: 'prod_biz', workspace: t.workspace.id };
    expect(await runBillingMaintenance(db, API_ENV, api as unknown as typeof fetch, NOW + DAY)).toEqual({ events: 0, subscriptions: 1 });
    expect(ws()).toMatchObject({ plan: 'business', plan_status: 'canceled', plan_expires_at: END, billing_subscription_id: 'sub_1' });
    // Once the time is used up there is nothing left to ask about.
    api.mockClear();
    db.prepare('UPDATE billing_subscriptions SET workspace_id = NULL').run();
    expect(await runBillingMaintenance(db, API_ENV, api as unknown as typeof fetch, END + DAY)).toEqual({ events: 0, subscriptions: 0 });
    expect(api).not.toHaveBeenCalled();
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

  it('keeps a purchase made on a product that is not configured, and grants it once the configuration is corrected', async () => {
    quiet();
    creem.sub_1 = { status: 'active', product: 'prod_new' };
    const e = event('checkout.completed');
    expect(await deliver(e)).toBe('pending');
    // Nothing was decided on the way: no owner fixed, no plan given.
    expect(ledger()).toBeUndefined();
    expect(ws().plan).toBe('free');
    const fixed = { ...API_ENV, CREEM_PRODUCT_BUSINESS: 'prod_new' };
    // Nobody has to send it again.
    expect(await runBillingMaintenance(db, fixed, api as unknown as typeof fetch, NOW + DAY)).toEqual({ events: 1, subscriptions: 0 });
    expect(ws().plan).toBe('business');
    expect(await handleBillingEvent(db, e, fixed, api as unknown as typeof fetch, NOW + 2 * DAY)).toBe('duplicate');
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

  it('reports two renewing subscriptions also while the workspace runs on a third that is ending', async () => {
    quiet();
    await sell('sub_biz', 'prod_biz');
    await change('sub_biz', { status: 'canceled', periodEnd: NOW + 10 * DAY }, NOW + 1000, 'subscription.canceled');
    creem.sub_a = { status: 'active', product: 'prod_pro' };
    expect(await deliver(event('checkout.completed', { sub: 'sub_a' }), NOW + 2000)).toBe('recorded');
    expect(duplicateSubscriptions(db, ws(), NOW + 2000)).toEqual([]);
    creem.sub_b = { status: 'active', product: 'prod_pro', periodEnd: END + 5 * DAY };
    expect(await deliver(event('checkout.completed', { sub: 'sub_b' }), NOW + 3000)).toBe('recorded');
    // Business is what the workspace has; of the two Pro subscriptions that renew, one is one too many.
    expect(ws()).toMatchObject({ plan: 'business', billing_subscription_id: 'sub_biz' });
    expect(duplicateSubscriptions(db, ws(), NOW + 3000).map((s) => s.id)).toEqual(['sub_a']);
    expect(audit().filter((a) => a.detail.startsWith('also paying')).map((a) => a.detail)).toEqual([
      'also paying for sub_a (pro) while running on subscription sub_biz (business); cancel what is not wanted in the customer portal',
    ]);
    // After Business has run out the workspace is on the Pro subscription paid for longest; the other is still reported.
    const after = getWorkspace(db, t.workspace.id, NOW + 10 * DAY)!;
    expect(after).toMatchObject({ plan: 'pro', billing_subscription_id: 'sub_b' });
    expect(duplicateSubscriptions(db, after, NOW + 10 * DAY).map((s) => s.id)).toEqual(['sub_a']);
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
      expect(ledger('sub_2')).toMatchObject({ state: 'active', paid_through: END + 30 * DAY + GRACE });
      expect(upkeep('sub_2')).toMatchObject({ unresolved: 'missing' });
    });

    it('gets round to every subscription, also when more are due than one run takes and some never answer', async () => {
      quiet();
      // Three subscriptions are due. Creem never knows the first two; the third renewed without a word.
      for (const id of ['sub_a', 'sub_b', 'sub_c']) await sell(id);
      delete creem.sub_a;
      delete creem.sub_b;
      creem.sub_c = { status: 'active', periodEnd: END + 30 * DAY };
      api.mockClear();
      const run = (now: number) => runBillingMaintenance(db, API_ENV, api as unknown as typeof fetch, now, 2);
      expect(await run(END + GRACE - DAY)).toEqual({ events: 0, subscriptions: 0 });
      expect(calls()).toEqual(lookups('sub_a', 'sub_b'));
      // The next day the one that has not had its turn comes first.
      api.mockClear();
      expect(await run(END + GRACE)).toEqual({ events: 0, subscriptions: 1 });
      expect(calls()).toEqual(lookups('sub_c', 'sub_a'));
      expect(ledger('sub_c')).toMatchObject({ paid_through: END + 30 * DAY + GRACE });
    });

    it('gets round to every waiting event, also when more are waiting than one run takes', async () => {
      quiet();
      for (const id of ['sub_a', 'sub_b', 'sub_c']) {
        creem[id] = 503;
        await expectCode(() => deliver(event('checkout.completed', { sub: id })), 'billing_failed');
      }
      creem.sub_c = { status: 'active' };
      const run = (now: number) => runBillingMaintenance(db, API_ENV, api as unknown as typeof fetch, now, 2);
      expect(await run(NOW + DAY)).toEqual({ events: 0, subscriptions: 0 });
      expect(await run(NOW + 2 * DAY)).toEqual({ events: 1, subscriptions: 0 });
      expect(ws()).toMatchObject({ plan: 'pro', billing_subscription_id: 'sub_c' });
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
  /** A day after the plan lapsed locally: no renewal was ever heard of. */
  const LATER = END + GRACE + DAY;

  it('opens a new checkout when the workspace has no subscription', async () => {
    expect(await buy('pro')).toEqual(CHECKOUT);
    expect(calls()).toEqual(['POST /v1/checkouts']);
    const body = JSON.parse((api.mock.calls[0]![1] as RequestInit).body as string) as { product_id: string; metadata: Record<string, string> };
    expect(body).toMatchObject({ product_id: 'prod_pro', metadata: { workspace_id: t.workspace.id, plan_tier: 'pro' } });
    expect(ws().plan).toBe('free'); // granted later, by webhook
  });

  it('opens one checkout for two clicks at the same moment, and hands that one out again for a while', async () => {
    distinctCheckouts = true;
    expect(await Promise.all([buy('pro'), buy('pro')])).toEqual([checkoutNo(1), checkoutNo(1)]);
    expect(calls()).toEqual(['POST /v1/checkouts']);
    expect(await buy('pro', NOW + CHECKOUT_REUSE_MS - 1)).toEqual(checkoutNo(1));
    expect(calls()).toHaveLength(1);
    // Another plan, or later on: a checkout of its own.
    expect(await buy('business', NOW + 1000)).toEqual(checkoutNo(2));
    expect(await buy('pro', NOW + CHECKOUT_REUSE_MS)).toEqual(checkoutNo(3));
    expect(await buy('business', NOW + 2000)).toEqual(checkoutNo(2));
    expect(calls()).toEqual(['POST /v1/checkouts', 'POST /v1/checkouts', 'POST /v1/checkouts']);
    // Once a payment has arrived, the checkout for that plan has done its work; the other one is still the one that is open.
    await sell('sub_1', 'prod_pro', NOW + CHECKOUT_REUSE_MS + 1000);
    expect(db.prepare('SELECT plan FROM billing_checkouts').all()).toEqual([{ plan: 'business' }]);
    // The daily job does not keep checkouts that are no longer handed out.
    await runBillingMaintenance(db, API_ENV, api as unknown as typeof fetch, NOW + CHECKOUT_REUSE_MS + 1000);
    expect(count(db, 'billing_checkouts')).toBe(0);
  });

  it('does not send the customer to a checkout when the payment arrives while Creem is opening it', async () => {
    creem.sub_1 = { status: 'active' };
    const slow = slowCreem();
    const purchase = startPlanChange(db, ws(), buyer(), 'pro', API_ENV, slow.fetchImpl, NOW);
    await settle();
    expect(calls()).toEqual(['POST /v1/checkouts']);
    // The checkout from another tab was paid a moment ago; its notice arrives now.
    const paid = handleBillingEvent(db, event('checkout.completed'), API_ENV, slow.fetchImpl, NOW + 500);
    await settle();
    // The new checkout is open, Creem answers about the subscription, and the purchase looks once more.
    expect(await slow.finish(Promise.all([purchase, paid]))).toEqual([{ kind: 'reconciled', plan: 'pro' }, 'plan_granted']);
    expect(count(db, 'billing_checkouts')).toBe(0);
    expect(calls().filter((c) => c.startsWith('POST '))).toEqual(['POST /v1/checkouts']);
  });

  it('opens a new checkout instead of handing out one that was opened for another product', async () => {
    distinctCheckouts = true;
    expect(await buy('pro')).toEqual(checkoutNo(1));
    expect(await buy('pro', NOW + 1000, { ...API_ENV, CREEM_PRODUCT_PRO: 'prod_pro_2027' })).toEqual(checkoutNo(2));
    expect(calls()).toEqual(['POST /v1/checkouts', 'POST /v1/checkouts']);
    expect(JSON.parse((api.mock.calls[1]![1] as RequestInit).body as string)).toMatchObject({ product_id: 'prod_pro_2027' });
    expect(await buy('pro', NOW + 2000, { ...API_ENV, CREEM_PRODUCT_PRO: 'prod_pro_2027' })).toEqual(checkoutNo(2));
    expect(calls()).toHaveLength(2);
  });

  it('says that the lesser plan is active when its payment arrives while a checkout for the higher one is being opened', async () => {
    creem.sub_1 = { status: 'active' };
    const slow = slowCreem();
    const purchase = startPlanChange(db, ws(), buyer(), 'business', API_ENV, slow.fetchImpl, NOW);
    await settle();
    // In another tab the Pro checkout was paid a moment ago.
    const paid = handleBillingEvent(db, event('checkout.completed'), API_ENV, slow.fetchImpl, NOW + 500);
    await settle();
    expect(await slow.finish(Promise.all([purchase, paid]))).toEqual([{ kind: 'reconciled', plan: 'pro' }, 'plan_granted']);
    // Business is an upgrade of that subscription now, not a second one: no checkout is handed out or kept.
    expect(count(db, 'billing_checkouts')).toBe(0);
    expect(calls().filter((c) => c.startsWith('POST '))).toEqual(['POST /v1/checkouts']);
  });

  it('upgrades the running subscription in place and reads the result back from Creem', async () => {
    await sell();
    api.mockClear();
    expect(await buy('business', NOW + 5000)).toEqual({ kind: 'upgraded', plan: 'business' });
    // Asked first what the subscription is, then for the upgrade, then what came of it.
    expect(calls()).toEqual([...lookups('sub_1'), 'POST /v1/subscriptions/sub_1/upgrade', ...lookups('sub_1')]);
    expect(JSON.parse((api.mock.calls[1]![1] as RequestInit).body as string)).toEqual({ product_id: 'prod_biz', update_behavior: 'proration-charge-immediately' });
    expect(ws()).toMatchObject({ plan: 'business', plan_status: 'active', plan_expires_at: END + GRACE, billing_subscription_id: 'sub_1' });
    expect(audit()[0]).toMatchObject({ actor_type: 'user', actor_label: t.actor.label, detail: 'pro → business (subscription sub_1: active)' });
    expect(count(db, 'billing_subscriptions')).toBe(1);
    // The webhook Creem sends for the upgrade agrees.
    expect(await deliver(event('subscription.update'), NOW + 6000)).toBe('plan_granted');
    expect(ws().plan).toBe('business');
  });

  it('leaves the plan untouched, and nothing waiting, when Creem refuses the upgrade', async () => {
    quiet();
    await sell();
    upgradeStatus = 422;
    await expectCode(() => buy('business', NOW + 5000), 'billing_failed');
    expect(ws()).toMatchObject({ plan: 'pro', plan_status: 'active' });
    expect(upkeep()).toMatchObject({ pending_plan: null, pending_since: null });
    // Asking again is possible at once.
    upgradeStatus = 200;
    expect(await buy('business', NOW + 6000)).toEqual({ kind: 'upgraded', plan: 'business' });
  });

  it('remembers an upgrade when it is not known whether Creem carried it out', async () => {
    quiet();
    await sell();
    upgradeStatus = 502;
    await expectCode(() => buy('business', NOW + 5000), 'billing_failed');
    expect(upkeep()).toMatchObject({ pending_plan: 'business', pending_since: NOW + 5000 });
    // It did go through. Nothing announces it; the daily job finds out although the plan is paid for weeks ahead.
    creem.sub_1 = { status: 'active', product: 'prod_biz' };
    expect(await runBillingMaintenance(db, API_ENV, api as unknown as typeof fetch, NOW + 10_000)).toEqual({ events: 0, subscriptions: 1 });
    expect(ws().plan).toBe('business');
    expect(upkeep()).toMatchObject({ pending_plan: null, pending_since: null });
  });

  describe('when Creem accepted the upgrade but does not show it', () => {
    it.each<[string, () => void]>([
      ['its record does not show the new plan yet', () => (upgradeShows = false)],
      ['it cannot be asked afterwards', () => (afterUpgrade = () => (creem.sub_1 = 503))],
    ])('reports it as pending while %s, and the webhook settles it', async (_label, arrange) => {
      quiet();
      await sell();
      arrange();
      expect(await buy('business', NOW + 5000)).toEqual({ kind: 'pending' });
      expect(ws().plan).toBe('pro');
      expect(upkeep()).toMatchObject({ pending_plan: 'business', pending_since: NOW + 5000 });
      creem.sub_1 = { status: 'active', product: 'prod_biz' };
      expect(await deliver(event('subscription.update'), NOW + 6000)).toBe('plan_granted');
      expect(ws().plan).toBe('business');
      expect(upkeep()).toMatchObject({ pending_plan: null });
    });

    it('finds out by itself when no webhook ever comes', async () => {
      quiet();
      await sell();
      afterUpgrade = () => (creem.sub_1 = 503);
      expect(await buy('business', NOW + 5000)).toEqual({ kind: 'pending' });
      // Paid for a month ahead: nothing else would make the daily job look at it.
      creem.sub_1 = { status: 'active', product: 'prod_biz' };
      expect(await runBillingMaintenance(db, API_ENV, api as unknown as typeof fetch, NOW + 60_000)).toEqual({ events: 0, subscriptions: 1 });
      expect(ws().plan).toBe('business');
      expect(audit()[0]).toMatchObject({ actor_label: 'Creem', detail: 'pro → business (subscription sub_1: active)' });
    });

    it('asks Creem again when the owner opens the billing page, at most every half minute', async () => {
      quiet();
      await sell();
      afterUpgrade = () => (creem.sub_1 = 503);
      expect(await buy('business', NOW + 5000)).toEqual({ kind: 'pending' });
      creem.sub_1 = { status: 'active', product: 'prod_biz' };
      api.mockClear();
      const page = (now: number) => confirmPendingUpgrade(db, ws(), API_ENV, api as unknown as typeof fetch, now);
      expect(await page(NOW + 20_000)).toMatchObject({ pendingPlan: 'business', workspace: { plan: 'pro' } });
      expect(api).not.toHaveBeenCalled();
      expect(await page(NOW + 40_000)).toMatchObject({ pendingPlan: null, workspace: { plan: 'business' } });
      expect(calls()).toEqual(lookups('sub_1'));
      // Nothing is waiting any more: the page asks nothing.
      api.mockClear();
      expect(await page(NOW + 80_000)).toMatchObject({ pendingPlan: null, workspace: { plan: 'business' } });
      expect(api).not.toHaveBeenCalled();
    });

    it('asks Creem once when the billing page is opened several times at the same moment', async () => {
      quiet();
      await sell();
      afterUpgrade = () => (creem.sub_1 = 503);
      expect(await buy('business', NOW + 5000)).toEqual({ kind: 'pending' });
      creem.sub_1 = { status: 'active', product: 'prod_biz' };
      api.mockClear();
      const before = ws();
      const pages = await Promise.all(Array.from({ length: 5 }, () => confirmPendingUpgrade(db, before, API_ENV, api as unknown as typeof fetch, NOW + 40_000)));
      expect(calls()).toEqual(lookups('sub_1'));
      for (const page of pages) expect(page).toMatchObject({ pendingPlan: null, workspace: { plan: 'business' } });
    });

    it('asks Creem once for several page views at the same moment also while it still does not show the upgrade', async () => {
      quiet();
      await sell();
      upgradeShows = false;
      expect(await buy('business', NOW + 5000)).toEqual({ kind: 'pending' });
      api.mockClear();
      const before = ws();
      const pages = await Promise.all(Array.from({ length: 5 }, () => confirmPendingUpgrade(db, before, API_ENV, api as unknown as typeof fetch, NOW + 40_000)));
      expect(calls()).toEqual(lookups('sub_1'));
      for (const page of pages) expect(page).toMatchObject({ pendingPlan: 'business', workspace: { plan: 'pro' } });
    });

    it('says so when Creem took the upgrade but the subscription then shows neither the new plan nor anything to wait for', async () => {
      quiet();
      await sell();
      afterUpgrade = () => (creem.sub_1 = { status: 'canceled', product: 'prod_gone', periodEnd: END });
      await expectCode(() => buy('business', NOW + 5000), 'billing_unconfirmed');
      // Nothing is said to be "being confirmed" that is not on record as such.
      expect(upkeep()).toMatchObject({ pending_plan: null, pending_since: null });
      expect(await confirmPendingUpgrade(db, ws(), API_ENV, api as unknown as typeof fetch, NOW + 6000)).toMatchObject({ pendingPlan: null, workspace: { plan: 'pro' } });
    });

    it('keeps waiting, and says so, while Creem shows the new plan without any paid time on it', async () => {
      quiet();
      await sell();
      // Right after the upgrade Creem's record has the Business product, but no period and a state that gives nothing.
      afterUpgrade = () => (creem.sub_1 = { status: 'incomplete', product: 'prod_biz', periodEnd: null });
      expect(await buy('business', NOW + 5000)).toEqual({ kind: 'pending' });
      expect(upkeep()).toMatchObject({ pending_plan: 'business', pending_since: NOW + 5000 });
      expect(await confirmPendingUpgrade(db, ws(), API_ENV, api as unknown as typeof fetch, NOW + 5000)).toMatchObject({ pendingPlan: 'business' });
      // Nothing more is sold meanwhile.
      api.mockClear();
      expect(await buy('business', NOW + 60_000)).toEqual({ kind: 'pending' });
      expect(calls()).toEqual(lookups('sub_1'));
      creem.sub_1 = { status: 'active', product: 'prod_biz' };
      expect(await deliver(event('subscription.update'), NOW + 70_000)).toBe('plan_granted');
      expect(ws().plan).toBe('business');
      expect(upkeep()).toMatchObject({ pending_plan: null });
    });

    it('keeps the period Creem stated before when an answer about a running subscription leaves it out', async () => {
      await sell();
      expect(await change('sub_1', { periodEnd: null })).toBe('plan_granted');
      expect(ledger()).toMatchObject({ state: 'active', period_end: END, paid_through: END + GRACE });
      expect(ws()).toMatchObject({ plan: 'pro', plan_expires_at: END + GRACE });
    });

    it('does not send the same upgrade to Creem twice while it is waiting', async () => {
      quiet();
      await sell();
      upgradeShows = false;
      expect(await buy('business', NOW + 5000)).toEqual({ kind: 'pending' });
      api.mockClear();
      expect(await buy('business', NOW + 60_000)).toEqual({ kind: 'pending' });
      expect(calls()).toEqual(lookups('sub_1'));
    });

    it.each<[string, boolean]>([
      ['Creem shows the upgrade at once', true],
      ['Creem does not show it yet', false],
    ])('sends one upgrade to Creem for two clicks at the same moment, when %s', async (_label, shows) => {
      quiet();
      await sell();
      upgradeShows = shows;
      api.mockClear();
      // Both requests were started from the same page: both saw Pro.
      const results = await Promise.all([buy('business', NOW + 5000), buy('business', NOW + 5000)]);
      expect(results).toEqual(shows ? [{ kind: 'upgraded', plan: 'business' }, { kind: 'upgraded', plan: 'business' }] : [{ kind: 'pending' }, { kind: 'pending' }]);
      expect(calls().filter((c) => c.startsWith('POST '))).toEqual(['POST /v1/subscriptions/sub_1/upgrade']);
    });

    it('holds back an upgrade of another subscription while one is waiting', async () => {
      quiet();
      await sell();
      upgradeShows = false;
      expect(await buy('business', NOW + 5000)).toEqual({ kind: 'pending' });
      // Meanwhile the workspace turns out to run on a second subscription: the first one is cancelled, with time left.
      await change('sub_1', { status: 'canceled', periodEnd: NOW + 10 * DAY }, NOW + 5500, 'subscription.canceled');
      expect(await sell('sub_2', 'prod_pro', NOW + 6000)).toBe('plan_granted');
      expect(ws()).toMatchObject({ plan: 'pro', billing_subscription_id: 'sub_2' });
      expect(upkeep('sub_1')).toMatchObject({ pending_plan: 'business' });
      api.mockClear();
      expect(await buy('business', NOW + 60_000)).toEqual({ kind: 'pending' });
      expect(calls().filter((c) => c.startsWith('POST '))).toEqual([]);
      expect(await confirmPendingUpgrade(db, ws(), API_ENV, api as unknown as typeof fetch, NOW + 120_000)).toMatchObject({ pendingPlan: 'business' });
    });

    it('gives up waiting after an hour, says so, and lets the owner ask again', async () => {
      quiet();
      await sell();
      upgradeShows = false;
      expect(await buy('business', NOW + 5000)).toEqual({ kind: 'pending' });
      api.mockClear();
      upgradeShows = true;
      expect(await buy('business', NOW + 5000 + PENDING_UPGRADE_MS)).toEqual({ kind: 'upgraded', plan: 'business' });
      expect(calls()).toEqual([...lookups('sub_1'), 'POST /v1/subscriptions/sub_1/upgrade', ...lookups('sub_1')]);
      expect(audit().map((a) => a.detail)).toContain('upgrade to business was requested, but an hour later subscription sub_1 shows pro (active); it can be requested again');
      expect(upkeep()).toMatchObject({ pending_plan: null });
    });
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

    it.each<[string, Remote]>([
      ['overdue', { status: 'past_due' }],
      ['cancelled', { status: 'canceled', periodEnd: END }],
    ])('sells nothing on the strength of an answer (%s) that a payment overtook, and the payment stands', async (_label, first) => {
      // The lookup sees the old state; the notice of the payment arrives while that answer is on its way.
      creem.sub_1 = first;
      const slow = slowCreem();
      const purchase = startPlanChange(db, ws(), buyer(), 'pro', API_ENV, slow.fetchImpl, LATER);
      await settle();
      expect(slow.onTheWay()).toBe(1);
      creem.sub_1 = { status: 'active', periodEnd: END + 30 * DAY };
      const paid = handleBillingEvent(db, event('subscription.paid'), API_ENV, slow.fetchImpl, LATER + 500);
      await settle();
      // The purchase notices the payment and asks again before it decides anything.
      expect(await slow.finish(purchase)).toEqual({ kind: 'reconciled', plan: 'pro' });
      expect(await paid).toBe('plan_granted');
      expect(ws()).toMatchObject({ plan: 'pro', plan_status: 'active', plan_expires_at: END + 30 * DAY + GRACE });
      expect(calls()).toEqual(lookups('sub_1', 'sub_1', 'sub_1'));
    });

    it('records it as over and opens a checkout when Creem says it is cancelled', async () => {
      creem.sub_1 = { status: 'canceled', periodEnd: END };
      expect(await buy('pro', LATER)).toEqual(CHECKOUT);
      expect(calls()).toEqual([...lookups('sub_1'), 'POST /v1/checkouts']);
      expect(ws()).toMatchObject({ plan: 'free', plan_status: 'canceled' });
      expect(ledger()).toMatchObject({ state: 'canceled' });
      // Next time there is nothing left to ask, and the checkout that is open is handed out again.
      api.mockClear();
      expect(await buy('pro', LATER + 1000)).toEqual(CHECKOUT);
      expect(calls()).toEqual([]);
      expect(await buy('pro', LATER + CHECKOUT_REUSE_MS)).toEqual(CHECKOUT);
      expect(calls()).toEqual(['POST /v1/checkouts']);
    });

    it('sells nothing, and writes nothing off, while Creem does not know the subscription', async () => {
      delete creem.sub_1;
      await expectCode(() => buy('pro', LATER), 'billing_unresolved');
      await expectCode(() => buy('pro', LATER + 1000), 'billing_unresolved');
      expect(calls()).toEqual(lookups('sub_1', 'sub_1'));
      // Not known there is not the same as over: it may charge again, so it is kept as it was.
      expect(ledger()).toMatchObject({ state: 'active', plan: 'pro', paid_through: END + GRACE });
      expect(upkeep()).toMatchObject({ unresolved: 'missing' });
      // Once Creem answers, the purchase goes the way that answer says.
      creem.sub_1 = { status: 'canceled', periodEnd: END };
      expect(await buy('pro', LATER + 2000)).toEqual(CHECKOUT);
    });

    it('sells nothing while the subscription is on a product that is not configured', async () => {
      quiet();
      creem.sub_1 = { status: 'active', product: 'prod_typo', periodEnd: END + 30 * DAY };
      await expectCode(() => buy('pro', LATER), 'billing_unresolved');
      expect(calls()).toEqual(lookups('sub_1'));
    });

    it('sells nothing while Creem cannot be reached', async () => {
      quiet();
      creem.sub_1 = 500;
      await expectCode(() => buy('pro', LATER), 'billing_failed');
      expect(calls()).toEqual(lookups('sub_1'));
      expect(ledger()).toMatchObject({ state: 'active' });
    });

    it('asks about every subscription of the workspace that is not over, however many', async () => {
      quiet();
      // Seven more subscriptions over the years, all paused when last heard of. The oldest has been resumed, on Business.
      const add = db.prepare(`INSERT INTO billing_subscriptions (id, workspace_id, state, plan, event_at, created_at) VALUES (?, ?, 'paused', 'pro', ?, ?)`);
      for (let i = 0; i < 7; i += 1) {
        add.run(`sub_old_${i}`, t.workspace.id, NOW + i, NOW + i);
        creem[`sub_old_${i}`] = { status: 'paused' };
      }
      creem.sub_old_0 = { status: 'active', product: 'prod_biz', periodEnd: LATER + 20 * DAY };
      creem.sub_1 = { status: 'canceled', periodEnd: END };
      expect(await buy('pro', LATER)).toEqual({ kind: 'reconciled', plan: 'business' });
      expect(calls().sort()).toEqual(lookups('sub_1', ...Array.from({ length: 7 }, (_, i) => `sub_old_${i}`)).sort());
      expect(ws()).toMatchObject({ plan: 'business', billing_subscription_id: 'sub_old_0' });
    });

    it('refuses to decide on a partial look when there are more subscriptions than it checks in one go', async () => {
      const add = db.prepare(`INSERT INTO billing_subscriptions (id, workspace_id, state, plan, event_at, created_at) VALUES (?, ?, 'paused', 'pro', ?, ?)`);
      for (let i = 0; i < 25; i += 1) add.run(`sub_old_${i}`, t.workspace.id, NOW, NOW);
      await expectCode(() => buy('pro', LATER), 'billing_unresolved');
      expect(api).not.toHaveBeenCalled();
    });
  });

  it('waits for a payment whose webhook is being handled at that very moment instead of selling the same thing twice', async () => {
    creem.sub_1 = { status: 'active' };
    const slow = slowCreem();
    // The webhook has arrived; Creem's answer about the subscription is still on its way.
    const webhook = handleBillingEvent(db, event('checkout.completed'), API_ENV, slow.fetchImpl, NOW);
    await settle();
    expect(events()).toEqual([{ event_type: 'checkout.completed', outcome: 'pending', workspace_id: t.workspace.id }]);
    expect(ws().plan).toBe('free');
    // The customer is back on the billing page, sees Free and clicks again.
    const purchase = startPlanChange(db, ws(), buyer(), 'pro', API_ENV, slow.fetchImpl, NOW + 1000);
    await settle();
    slow.release();
    expect(await webhook).toBe('plan_granted');
    await settle();
    slow.release();
    expect(await purchase).toEqual({ kind: 'reconciled', plan: 'pro' });
    expect(calls()).toEqual(lookups('sub_1', 'sub_1'));
  });

  it('sells nothing while a payment that names the workspace cannot be settled', async () => {
    // A checkout was completed, but Creem's API does not show its subscription.
    expect(await deliver(event('checkout.completed'))).toBe('pending');
    api.mockClear();
    await expectCode(() => buy('pro', NOW + 60_000), 'billing_unresolved');
    expect(calls()).toEqual(lookups('sub_1'));
    // However long ago that was: the customer may be paying for it.
    api.mockClear();
    await expectCode(() => buy('pro', NOW + 400 * DAY), 'billing_unresolved');
    expect(calls()).toEqual(lookups('sub_1'));
    // An operator who has looked it up in Creem closes it; then a purchase is possible again.
    expect(resolveSubscription(db, 'sub_1', { kind: 'over' }, 'not in the Creem dashboard', NOW + 400 * DAY)).toEqual({ workspaces: [t.workspace.id], closedEvents: 1 });
    expect(events()).toEqual([{ event_type: 'checkout.completed', outcome: 'dismissed', workspace_id: t.workspace.id }]);
    api.mockClear();
    expect(await buy('pro', NOW + 400 * DAY)).toEqual(CHECKOUT);
    expect(calls()).toEqual(['POST /v1/checkouts']);
    expect(audit()[0]).toMatchObject({ actor_type: 'system', actor_label: 'QuoteSign support', detail: 'subscription sub_1: closed by support as over; it gives nothing beyond the time already paid for' });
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

  it('leaves nothing waiting when an upgrade cannot even be asked for', async () => {
    await sell();
    api.mockClear();
    await expectCode(() => buy('business', NOW + 5000, { ...API_ENV, CREEM_PRODUCT_BUSINESS: undefined }), 'billing_not_configured');
    expect(api).not.toHaveBeenCalled();
    expect(upkeep()).toMatchObject({ pending_plan: null, pending_since: null });
  });
});

describe('nothing is sold while a payment is unsettled, also to a workspace on a running plan', () => {
  it('holds an upgrade back while a payment notice for another subscription is waiting', async () => {
    await sell();
    // A second checkout was completed; Creem's API does not show its subscription yet.
    expect(await deliver(event('checkout.completed', { sub: 'sub_2' }), NOW + 1000)).toBe('pending');
    api.mockClear();
    await expectCode(() => buyAs(t, 'business', NOW + 2000), 'billing_unresolved');
    expect(calls().sort()).toEqual(lookups('sub_1', 'sub_2'));
    expect(upkeep()).toMatchObject({ pending_plan: null });
    // It turns out to be the Business plan the customer is asking for.
    creem.sub_2 = { status: 'active', product: 'prod_biz' };
    api.mockClear();
    expect(await buyAs(t, 'business', NOW + 3000)).toMatchObject({ plan: 'business' });
    expect(calls().filter((c) => c.startsWith('POST '))).toEqual([]);
    expect(ws()).toMatchObject({ plan: 'business', billing_subscription_id: 'sub_2' });
  });

  it('does not upgrade a subscription Creem does not know at the moment', async () => {
    await sell();
    delete creem.sub_1;
    api.mockClear();
    await expectCode(() => buyAs(t, 'business', NOW + 2000), 'billing_unresolved');
    expect(calls()).toEqual(lookups('sub_1'));
    expect(upkeep()).toMatchObject({ unresolved: 'missing', pending_plan: null });
    expect(ws()).toMatchObject({ plan: 'pro', plan_status: 'active' });
  });

  it('does not upgrade next to another subscription that is paused and could start charging again', async () => {
    quiet();
    await sell();
    await sell('sub_2', 'prod_biz', NOW + 1000);
    await change('sub_2', { status: 'paused' }, NOW + 2000, 'subscription.paused');
    expect(ws()).toMatchObject({ plan: 'pro', billing_subscription_id: 'sub_1' });
    api.mockClear();
    await expectCode(() => buyAs(t, 'business', NOW + 3000), 'billing_recover');
    expect(calls().sort()).toEqual(lookups('sub_1', 'sub_2'));
    // Once it is over, the upgrade goes through.
    await change('sub_2', { status: 'canceled', periodEnd: NOW }, NOW + 4000, 'subscription.canceled');
    expect(await buyAs(t, 'business', NOW + 5000)).toEqual({ kind: 'upgraded', plan: 'business' });
  });

  it('does not upgrade a subscription that turns out to be over', async () => {
    await sell();
    creem.sub_1 = { status: 'canceled', periodEnd: END };
    api.mockClear();
    // Paid time is left, so the workspace is still on Pro; a new plan is a new subscription.
    expect(await buyAs(t, 'business', NOW + 2000)).toEqual(CHECKOUT);
    expect(calls()).toEqual([...lookups('sub_1'), 'POST /v1/checkouts']);
  });
});

describe('what an operator can decide', () => {
  const SUPPORT = { actor_type: 'system', actor_label: 'QuoteSign support' };

  it('moves a subscription to the workspace it belongs to, and keeps it there whatever the records say', async () => {
    quiet();
    const other = await makeTenant(db);
    await sell();
    expect(resolveSubscription(db, 'sub_1', { kind: 'owner', workspaceId: other.workspace.id }, 'paid by the other company, see ticket 12', NOW + 1000).workspaces.sort()).toEqual([t.workspace.id, other.workspace.id].sort());
    expect(ws()).toMatchObject({ plan: 'free', plan_status: 'none', plan_expires_at: null, billing_subscription_id: null });
    expect(wsOf(other.workspace.id)).toMatchObject({ plan: 'pro', plan_status: 'active', plan_expires_at: END + GRACE, billing_subscription_id: 'sub_1' });
    expect(audit()[0]).toMatchObject({ ...SUPPORT, detail: 'subscription sub_1: support found that it belongs to another workspace' });
    expect(auditOf(other).map((a) => a.detail)).toEqual(expect.arrayContaining(['subscription sub_1: assigned to this workspace by support', 'free → pro (subscription sub_1: active)']));
    // Why, and for whom, is kept for operators only.
    expect(resolutionsOf(db, 'sub_1')).toEqual([{ subscription_id: 'sub_1', action: 'owner', workspace_id: other.workspace.id, reason: 'paid by the other company, see ticket 12', created_at: NOW + 1000 }]);
    for (const who of [t, other]) expect(JSON.stringify(listAudit(db, who.workspace.id))).not.toContain('ticket 12');
    // Creem's record still names the first workspace: no dispute, no way back.
    expect(await deliver(event('subscription.paid'), NOW + 2000)).toBe('plan_granted');
    expect(ledger()).toMatchObject({ workspace_id: other.workspace.id });
    expect(dispute()).toMatchObject({ unresolved: null, disputed_workspace_id: null, owner_confirmed_at: NOW + 1000 });
    expect(ws().plan).toBe('free');
    // Both can buy again.
    api.mockClear();
    expect(await buyAs(t, 'pro', NOW + 3000)).toEqual(CHECKOUT);
    expect(await buyAs(other, 'business', NOW + 4000)).toEqual({ kind: 'upgraded', plan: 'business' });
  });

  it('leaves a workspace that loses a subscription on the other one it pays for', async () => {
    quiet();
    const other = await makeTenant(db);
    await sell('sub_1', 'prod_biz');
    await sell('sub_2', 'prod_pro', NOW + 1000);
    resolveSubscription(db, 'sub_1', { kind: 'owner', workspaceId: other.workspace.id }, 'wrong workspace', NOW + 2000);
    expect(ws()).toMatchObject({ plan: 'pro', billing_subscription_id: 'sub_2' });
    expect(wsOf(other.workspace.id)).toMatchObject({ plan: 'business', billing_subscription_id: 'sub_1' });
  });

  it('names the owner of a subscription Creem cannot be asked about yet, and the plan follows when it can', async () => {
    expect(await deliver(event('checkout.completed', { workspace: null }))).toBe('pending');
    expect(openBillingItems(db)).toEqual([{ subscriptionId: 'sub_1', workspaceId: null, state: null, plan: null, unresolved: null, disputedWorkspaceId: null, namedWorkspaces: [], pendingEvents: 1 }]);
    resolveSubscription(db, 'sub_1', { kind: 'owner', workspaceId: t.workspace.id }, 'receipt forwarded by the customer', NOW + 1000);
    expect(ledger()).toMatchObject({ workspace_id: t.workspace.id, state: 'expired', plan: null, paid_through: null });
    expect(ws().plan).toBe('free');
    // Still not settled: nothing is sold meanwhile.
    await expectCode(() => buyAs(t, 'pro', NOW + 2000), 'billing_unresolved');
    creem.sub_1 = { status: 'active', workspace: null };
    expect(await runBillingMaintenance(db, API_ENV, api as unknown as typeof fetch, NOW + DAY)).toEqual({ events: 1, subscriptions: 0 });
    expect(ws()).toMatchObject({ plan: 'pro', plan_status: 'active', billing_subscription_id: 'sub_1' });
    expect(openBillingItems(db)).toEqual([]);
  });

  it('closes a subscription as over: paid time stays, nothing more is waited for', async () => {
    await sell();
    delete creem.sub_1;
    const notice = event('subscription.update');
    expect(await deliver(notice, NOW + 1000)).toBe('pending');
    await expectCode(() => buyAs(t, 'business', NOW + 2000), 'billing_unresolved');
    expect(resolveSubscription(db, 'sub_1', { kind: 'over' }, 'deleted in Creem', NOW + 3000)).toEqual({ workspaces: [t.workspace.id], closedEvents: 1 });
    expect(ledger()).toMatchObject({ state: 'canceled', plan: 'pro', paid_through: END });
    expect(upkeep()).toMatchObject({ unresolved: null, pending_plan: null });
    expect(ws()).toMatchObject({ plan: 'pro', plan_status: 'canceled', plan_expires_at: END });
    expect(audit().map((a) => a.detail)).toContain('subscription sub_1: closed by support as over; it gives nothing beyond the time already paid for');
    // Creem sending the closed notice again changes nothing; a new plan is a new subscription.
    api.mockClear();
    expect(await deliver(notice, NOW + 3500)).toBe('duplicate');
    expect(api).not.toHaveBeenCalled();
    expect(ledger()).toMatchObject({ state: 'canceled', paid_through: END });
    expect(await buyAs(t, 'business', NOW + 4000)).toEqual(CHECKOUT);
    expect(calls()).toEqual(['POST /v1/checkouts']);
  });

  it('releases the workspace a waiting notice names once the subscription is confirmed to be another one’s', async () => {
    const other = await makeTenant(db);
    // A checkout notice names this workspace; Creem does not know its subscription.
    expect(await deliver(event('checkout.completed'))).toBe('pending');
    await expectCode(() => buyAs(t, 'pro', NOW + 1000), 'billing_unresolved');
    resolveSubscription(db, 'sub_1', { kind: 'owner', workspaceId: other.workspace.id }, 'their card, their invoice', NOW + 2000);
    // It is the other workspace's business now…
    api.mockClear();
    expect(await buyAs(t, 'pro', NOW + 3000)).toEqual(CHECKOUT);
    expect(calls()).toEqual(['POST /v1/checkouts']);
    await expectCode(() => buyAs(other, 'pro', NOW + 4000), 'billing_unresolved');
    // …also when Creem sends another notice with the old name on it.
    expect(await deliver(event('subscription.paid'), NOW + 5000)).toBe('pending');
    expect(events().at(-1)).toMatchObject({ outcome: 'pending', workspace_id: other.workspace.id });
    expect(hasUnsettledBilling(db, t.workspace.id, NOW + 5000)).toBe(false);
    expect(hasUnsettledBilling(db, other.workspace.id, NOW + 5000)).toBe(true);
  });

  it('is not undone by an answer from Creem that was asked for before the decision', async () => {
    await sell();
    creem.sub_1 = { status: 'active', product: 'prod_biz' };
    const slow = slowCreem();
    const notice = handleBillingEvent(db, event('subscription.update'), API_ENV, slow.fetchImpl, NOW + 1000);
    await settle();
    expect(slow.onTheWay()).toBe(1);
    resolveSubscription(db, 'sub_1', { kind: 'over' }, 'refunded and deleted', NOW + 2000);
    expect(await slow.finish(notice)).toBe('ignored_out_of_order');
    expect(ledger()).toMatchObject({ state: 'canceled', plan: 'pro', paid_through: END });
    expect(ws()).toMatchObject({ plan: 'pro', plan_status: 'canceled', plan_expires_at: END });
    expect(events().at(-1)).toMatchObject({ event_type: 'subscription.update', outcome: 'dismissed' });
    // What Creem says when it is asked after the decision counts again.
    expect(await deliver(event('subscription.paid'), NOW + 3000)).toBe('plan_granted');
    expect(ws()).toMatchObject({ plan: 'business', plan_status: 'active' });
  });

  it.each<[string, boolean]>([
    ['nothing but its notice is on record', false],
    ['it is on record without an owner', true],
  ])('is not undone by an earlier answer either when %s', async (_label, onRecord) => {
    quiet();
    if (onRecord) {
      creem.sub_1 = { status: 'canceled', product: 'prod_biz', workspace: null };
      await deliver(event('subscription.canceled', { workspace: null }));
    }
    creem.sub_1 = { status: 'active', product: 'prod_biz' };
    const slow = slowCreem();
    const notice = handleBillingEvent(db, event('checkout.completed'), API_ENV, slow.fetchImpl, NOW + 1000);
    await settle();
    expect(slow.onTheWay()).toBe(1);
    expect(resolveSubscription(db, 'sub_1', { kind: 'over' }, 'chargeback', NOW + 2000).closedEvents).toBe(1);
    expect(await slow.finish(notice)).toBe('ignored_out_of_order');
    expect(ledger()).toMatchObject({ workspace_id: null, state: 'canceled' });
    expect(ws()).toMatchObject({ plan: 'free', billing_subscription_id: null });
    expect(events().at(-1)).toMatchObject({ event_type: 'checkout.completed', outcome: 'dismissed' });
    expect(hasUnsettledBilling(db, t.workspace.id, NOW + 3000)).toBe(false);
  });

  it('ends the hold on a workspace that an old notice names once the subscription is closed as over', async () => {
    quiet();
    const other = await makeTenant(db);
    // The subscription is this workspace's; one signed notice about it names the other one.
    creem.sub_1 = { status: 'active', workspace: null };
    await deliver(event('checkout.completed'));
    await deliver(event('subscription.update', { workspace: other.workspace.id }), NOW + 1000);
    creem.sub_1 = { status: 'canceled', workspace: null };
    await deliver(event('subscription.canceled', { workspace: null }), NOW + 2000);
    expect(hasUnsettledBilling(db, other.workspace.id, NOW + 3000)).toBe(true);
    resolveSubscription(db, 'sub_1', { kind: 'over' }, 'cancelled and refunded', NOW + 3000);
    expect(openBillingItems(db, NOW + 4000)).toEqual([]);
    expect(hasUnsettledBilling(db, t.workspace.id, NOW + 4000)).toBe(false);
    expect(hasUnsettledBilling(db, other.workspace.id, NOW + 4000)).toBe(false);
    delete creem.sub_1;
    api.mockClear();
    expect(await buyAs(other, 'pro', NOW + 5000)).toEqual(CHECKOUT);
    expect(calls()).toEqual(['POST /v1/checkouts']);
    // A later notice about the closed subscription does not start the dispute again.
    creem.sub_1 = { status: 'canceled', workspace: null };
    await deliver(event('subscription.update', { workspace: null }), NOW + 6000);
    expect(dispute()).toMatchObject({ unresolved: null, disputed_workspace_id: null });
  });

  it('asks Creem again after the owner of a disputed subscription was confirmed, until that has worked, and sells nothing meanwhile', async () => {
    quiet();
    const other = await makeTenant(db);
    await sell();
    // Cancelled, upgraded to Business before that, paid for 50 days — and Creem's record names the other workspace.
    creem.sub_1 = { status: 'canceled', product: 'prod_biz', periodEnd: NOW + 50 * DAY, workspace: other.workspace.id };
    await deliver(event('subscription.canceled', { workspace: null }), NOW + 1000);
    expect(ledger()).toMatchObject({ workspace_id: t.workspace.id, plan: 'pro', period_end: NOW + 50 * DAY, paid_through: END + GRACE });
    resolveSubscription(db, 'sub_1', { kind: 'owner', workspaceId: other.workspace.id }, 'their invoice', NOW + 2000);
    expect(wsOf(other.workspace.id)).toMatchObject({ plan: 'pro', plan_expires_at: END + GRACE });
    expect(openBillingItems(db, NOW + 2000).map((i) => i.subscriptionId)).toEqual(['sub_1']);
    // The first attempt fails; so does a purchase that depends on it.
    const record = creem.sub_1;
    creem.sub_1 = 503;
    api.mockClear();
    expect(await runBillingMaintenance(db, API_ENV, api as unknown as typeof fetch, NOW + DAY)).toEqual({ events: 0, subscriptions: 0 });
    await expectCode(() => buyAs(other, 'business', NOW + DAY + 1000), 'billing_failed');
    expect(calls()).toEqual(lookups('sub_1', 'sub_1'));
    // The next day it works: what was paid for is all there.
    creem.sub_1 = record;
    expect(await runBillingMaintenance(db, API_ENV, api as unknown as typeof fetch, NOW + 2 * DAY)).toEqual({ events: 0, subscriptions: 1 });
    expect(wsOf(other.workspace.id)).toMatchObject({ plan: 'business', plan_status: 'canceled', plan_expires_at: NOW + 50 * DAY, billing_subscription_id: 'sub_1' });
    expect(openBillingItems(db, NOW + 2 * DAY)).toEqual([]);
    // …and it is not asked about day after day from then on.
    api.mockClear();
    await runBillingMaintenance(db, API_ENV, api as unknown as typeof fetch, NOW + 3 * DAY);
    expect(api).not.toHaveBeenCalled();
  });

  it('keeps a disputed subscription on hold for as long as Creem says it is paid for, not only for as long as it gives a plan here', async () => {
    quiet();
    const other = await makeTenant(db);
    await sell('sub_1', 'prod_pro', NOW, { periodEnd: NOW + DAY });
    creem.sub_1 = { status: 'canceled', product: 'prod_biz', periodEnd: NOW + 30 * DAY, workspace: other.workspace.id };
    await deliver(event('subscription.canceled', { workspace: null }), NOW + 1000);
    // What it gives here ends with what was known before…
    expect(ledger()).toMatchObject({ plan: 'pro', paid_through: NOW + DAY + GRACE, period_end: NOW + 30 * DAY });
    expect(effectivePlan(ws(), NOW + 9 * DAY)).toBe('free');
    // …but somebody has paid for three more weeks of it.
    expect(openBillingItems(db, NOW + 9 * DAY).map((i) => i.subscriptionId)).toEqual(['sub_1']);
    await expectCode(() => buyAs(t, 'business', NOW + 9 * DAY), 'billing_unresolved');
    await expectCode(() => buyAs(other, 'business', NOW + 9 * DAY + 1000), 'billing_unresolved');
    expect(calls().filter((c) => c.startsWith('POST '))).toEqual([]);
  });

  it('shows a workspace that is over the limit through waiting notices alone', async () => {
    for (let i = 0; i < 26; i += 1) await deliver(event('checkout.completed', { sub: `sub_new_${i}` }));
    await expectCode(() => buyAs(t, 'pro', NOW + 1000), 'billing_unresolved');
    expect(crowdedWorkspaces(db, NOW + 1000)).toEqual([expect.objectContaining({ workspaceId: t.workspace.id })]);
    expect(crowdedWorkspaces(db, NOW + 1000)[0]!.subscriptions).toHaveLength(26);
  });

  it('lets a subscription be closed as over after its owner was confirmed, which ends everything that waited for it', async () => {
    expect(await deliver(event('checkout.completed', { workspace: null }))).toBe('pending');
    resolveSubscription(db, 'sub_1', { kind: 'owner', workspaceId: t.workspace.id }, 'looked like theirs', NOW + 1000);
    // Creem still does not know it.
    expect(await runBillingMaintenance(db, API_ENV, api as unknown as typeof fetch, NOW + DAY)).toEqual({ events: 0, subscriptions: 0 });
    await expectCode(() => buyAs(t, 'pro', NOW + DAY + 1000), 'billing_unresolved');
    // It turns out to have been deleted.
    resolveSubscription(db, 'sub_1', { kind: 'over' }, 'deleted test subscription', NOW + DAY + 2000);
    expect(openBillingItems(db, NOW + DAY + 3000)).toEqual([]);
    expect(hasUnsettledBilling(db, t.workspace.id, NOW + DAY + 3000)).toBe(false);
    api.mockClear();
    expect(await runBillingMaintenance(db, API_ENV, api as unknown as typeof fetch, NOW + 2 * DAY)).toEqual({ events: 0, subscriptions: 0 });
    expect(api).not.toHaveBeenCalled();
    expect(await buyAs(t, 'pro', NOW + 2 * DAY + 1000)).toEqual(CHECKOUT);
    expect(calls()).toEqual(['POST /v1/checkouts']);
  });

  it('gives no more on a subscription that was closed as over while Creem shows it cancelled, whatever else a later answer says', async () => {
    quiet();
    const other = await makeTenant(db);
    await sell('sub_1', 'prod_pro', NOW, { periodEnd: NOW + DAY });
    creem.sub_1 = { status: 'canceled', product: 'prod_biz', periodEnd: NOW + 50 * DAY, workspace: other.workspace.id };
    await deliver(event('subscription.canceled', { workspace: null }), NOW + 1000);
    resolveSubscription(db, 'sub_1', { kind: 'over' }, 'refunded', NOW + 2000);
    const closed = { workspace_id: t.workspace.id, state: 'canceled', plan: 'pro', paid_through: NOW + DAY + GRACE };
    expect(ledger()).toMatchObject(closed);
    // The same cancelled Business record is read again.
    await deliver(event('subscription.update', { workspace: null }), NOW + 3000);
    expect(ledger()).toMatchObject(closed);
    expect(ws()).toMatchObject({ plan: 'pro', plan_status: 'canceled', plan_expires_at: NOW + DAY + GRACE });
    expect(wsOf(other.workspace.id).plan).toBe('free');
    expect(dispute()).toMatchObject({ unresolved: null, disputed_workspace_id: null });
    // Only a subscription that Creem shows running is open again.
    creem.sub_1 = { status: 'active', product: 'prod_biz', periodEnd: NOW + 50 * DAY, workspace: t.workspace.id };
    await deliver(event('subscription.active', { workspace: null }), NOW + 4000);
    expect(ws()).toMatchObject({ plan: 'business', plan_status: 'active', plan_expires_at: NOW + 50 * DAY + GRACE });
  });

  it('gives nothing on a subscription that was closed as over before it was ever on record, while Creem shows it cancelled', async () => {
    quiet();
    expect(await deliver(event('checkout.completed'))).toBe('pending');
    resolveSubscription(db, 'sub_1', { kind: 'over' }, 'charged back', NOW + 1000);
    // Creem knows it after all: cancelled, on Business, with paid time on it, for this workspace.
    creem.sub_1 = { status: 'canceled', product: 'prod_biz', periodEnd: NOW + 20 * DAY };
    await deliver(event('subscription.canceled'), NOW + 2000);
    expect(ledger()).toMatchObject({ workspace_id: null, state: 'canceled', paid_through: null });
    expect(ws()).toMatchObject({ plan: 'free', billing_subscription_id: null });
    expect(openBillingItems(db, NOW + 3000)).toEqual([]);
    expect(hasUnsettledBilling(db, t.workspace.id, NOW + 3000)).toBe(false);
  });

  it('keeps asking after an owner was confirmed while the cancelled subscription is on a product that is not configured', async () => {
    quiet();
    const other = await makeTenant(db);
    await sell();
    creem.sub_1 = { status: 'canceled', product: 'prod_biz', periodEnd: NOW + 30 * DAY, workspace: other.workspace.id };
    await deliver(event('subscription.canceled', { workspace: null }), NOW + 1000);
    resolveSubscription(db, 'sub_1', { kind: 'owner', workspaceId: other.workspace.id }, 'their invoice', NOW + 2000);
    // The first time Creem is asked, the Business product id is mistyped in the configuration.
    const typo = { ...API_ENV, CREEM_PRODUCT_BUSINESS: 'prod_typo' };
    expect(await runBillingMaintenance(db, typo, api as unknown as typeof fetch, NOW + DAY)).toEqual({ events: 0, subscriptions: 1 });
    expect(wsOf(other.workspace.id)).toMatchObject({ plan: 'pro' });
    expect(openBillingItems(db, NOW + DAY).map((i) => i.subscriptionId)).toEqual(['sub_1']);
    expect(hasUnsettledBilling(db, other.workspace.id, NOW + DAY)).toBe(true);
    // Corrected: the daily job alone puts it right.
    expect(await runBillingMaintenance(db, API_ENV, api as unknown as typeof fetch, NOW + 2 * DAY)).toEqual({ events: 0, subscriptions: 1 });
    expect(wsOf(other.workspace.id)).toMatchObject({ plan: 'business', plan_status: 'canceled', plan_expires_at: NOW + 30 * DAY });
    expect(openBillingItems(db, NOW + 2 * DAY)).toEqual([]);
    expect(hasUnsettledBilling(db, other.workspace.id, NOW + 2 * DAY)).toBe(false);
  });

  it('does not hand out the checkout again that a subscription assigned by support was bought through', async () => {
    quiet();
    distinctCheckouts = true;
    expect(await buyAs(t, 'pro')).toEqual(checkoutNo(1));
    // It was paid, but nothing says for which workspace.
    creem.sub_1 = { status: 'active', workspace: null };
    expect(await deliver(event('checkout.completed', { workspace: null }), NOW + 1000)).toBe('ignored_unknown_workspace');
    resolveSubscription(db, 'sub_1', { kind: 'owner', workspaceId: t.workspace.id }, 'receipt', NOW + 2000);
    expect(count(db, 'billing_checkouts')).toBe(0);
    // Cancelled the same minute; buying again is a new checkout.
    await change('sub_1', { status: 'canceled' }, NOW + 3000, 'subscription.canceled');
    expect(await buyAs(t, 'pro', NOW + 4000)).toEqual(checkoutNo(2));
  });

  it('lists a workspace that is over the limit only as the other party of disputes', async () => {
    quiet();
    const other = await makeTenant(db);
    const add = db.prepare(`INSERT INTO billing_subscriptions (id, workspace_id, state, plan, event_at, created_at, unresolved, disputed_workspace_id) VALUES (?, ?, 'paused', 'pro', ?, ?, 'owner', ?)`);
    for (let i = 0; i < 26; i += 1) add.run(`sub_old_${i}`, t.workspace.id, NOW, NOW, other.workspace.id);
    expect(crowdedWorkspaces(db, NOW).map((w) => w.workspaceId).sort()).toEqual([t.workspace.id, other.workspace.id].sort());
  });

  it('keeps the reason for closing a subscription nobody owns, and stops asking about it', async () => {
    quiet();
    creem.sub_1 = { status: 'canceled', product: 'prod_biz', workspace: null };
    await deliver(event('subscription.canceled', { workspace: null }));
    expect(openBillingItems(db, NOW + 500).map((i) => i.subscriptionId)).toEqual(['sub_1']);
    expect(resolveSubscription(db, 'sub_1', { kind: 'over' }, 'test purchase by staff', NOW + 1000)).toEqual({ workspaces: [], closedEvents: 0 });
    expect(resolutionsOf(db, 'sub_1')).toEqual([{ subscription_id: 'sub_1', action: 'over', workspace_id: null, reason: 'test purchase by staff', created_at: NOW + 1000 }]);
    expect(openBillingItems(db, NOW + 2000)).toEqual([]);
    api.mockClear();
    expect(await runBillingMaintenance(db, API_ENV, api as unknown as typeof fetch, NOW + DAY)).toEqual({ events: 0, subscriptions: 0 });
    expect(api).not.toHaveBeenCalled();
  });

  it('shows a workspace that has more open subscriptions than a purchase checks, so they can be closed', async () => {
    const add = db.prepare(`INSERT INTO billing_subscriptions (id, workspace_id, state, plan, event_at, created_at) VALUES (?, ?, 'paused', 'pro', ?, ?)`);
    for (let i = 0; i < 26; i += 1) add.run(`sub_old_${String(i).padStart(2, '0')}`, t.workspace.id, NOW, NOW);
    await expectCode(() => buyAs(t, 'pro'), 'billing_unresolved');
    expect(openBillingItems(db, NOW)).toEqual([]);
    const crowded = crowdedWorkspaces(db, NOW);
    expect(crowded).toHaveLength(1);
    expect(crowded[0]).toMatchObject({ workspaceId: t.workspace.id });
    expect(crowded[0]!.subscriptions).toHaveLength(26);
    expect(crowded[0]!.subscriptions[0]).toEqual({ id: 'sub_old_00', state: 'paused' });
    // Closing what is over in Creem brings the rest within reach.
    resolveSubscription(db, 'sub_old_00', { kind: 'over' }, 'ended in 2024', NOW);
    expect(crowdedWorkspaces(db, NOW)).toEqual([]);
  });

  it('wants a reason, a workspace that exists and a subscription that is on record', async () => {
    await sell();
    expect(() => resolveSubscription(db, 'sub_1', { kind: 'over' }, '  ', NOW)).toThrow(/reason/);
    expect(() => resolveSubscription(db, 'sub_1', { kind: 'owner', workspaceId: 'ws_nowhere' }, 'x', NOW)).toThrow(/no workspace/);
    expect(() => resolveSubscription(db, 'sub_nowhere', { kind: 'over' }, 'x', NOW)).toThrow(/Nothing is on record/);
    expect(ledger()).toMatchObject({ workspace_id: t.workspace.id, state: 'active' });
    expect(audit()).toHaveLength(1);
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

  it('acknowledges an event about another product with 200 so Creem stops retrying', async () => {
    quiet();
    creem.sub_1 = { status: 'active', product: 'prod_unknown', workspace: null };
    const res = await send(JSON.stringify(event('checkout.completed', { workspace: null })));
    expect(res.status).toBe(200);
    expect((await res.json()).outcome).toBe('ignored_unknown_product');
  });

  it.each<[string, () => void]>([
    ['Creem’s API does not know the subscription', () => delete creem.sub_1],
    ['the purchase is on a product that is not configured', () => (creem.sub_1 = { status: 'active', product: 'prod_typo' })],
  ])('answers 503 when %s, so that the event is sent again', async (_label, arrange) => {
    quiet();
    arrange();
    const body = JSON.stringify(event('checkout.completed'));
    const res = await send(body);
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'pending' });
    expect(count(db, 'billing_events', `outcome = 'pending'`)).toBe(1);
    creem.sub_1 = { status: 'active' };
    const again = await send(body);
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual({ received: true, outcome: 'plan_granted' });
    expect(count(db, 'billing_events')).toBe(1);
  });

  it('acknowledges a paid subscription it cannot attribute with 200, keeps it, and says so loudly', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    creem.sub_1 = { status: 'active', workspace: null };
    const res = await send(JSON.stringify(event('checkout.completed', { workspace: null })));
    expect(res.status).toBe(200);
    expect((await res.json()).outcome).toBe('ignored_unknown_workspace');
    expect(ledger()).toMatchObject({ workspace_id: null, plan: 'pro' });
    expect(error).toHaveBeenCalledTimes(1);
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
