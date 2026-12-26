import type { Db } from '../db';
import { billingConfigured, createCheckout, fetchSubscription, planForProduct, upgradeSubscription, type PaidPlan, type RemoteSubscription } from './creem';
import { duplicateSubscriptions, getSubscription, refreshEntitlement, renewingSubscriptions, subscriptionsOf, type SubscriptionState } from './entitlement';
import { AppError } from '../errors';
import { effectivePlan } from '../plans';
import type { Actor, WorkspaceRow } from '../types';

type Env = Record<string, string | undefined>;

export interface CreemEvent {
  id: string;
  eventType: string;
  created_at?: number;
  object?: Record<string, unknown>;
}

export type BillingOutcome =
  | 'plan_granted'
  | 'plan_revoked'
  | 'cancel_scheduled'
  | 'access_until_period_end'
  /** Recorded, but the workspace runs on another subscription it is paying for as well. */
  | 'duplicate_subscription'
  | 'recorded'
  | 'duplicate'
  /** Creem could not be asked about the subscription; the event is kept and tried again. */
  | 'pending'
  | 'ignored_unknown_workspace'
  | 'ignored_unknown_product'
  | 'ignored_unknown_subscription'
  | 'ignored_out_of_order';

/** Outcomes that a later delivery, the daily job or the next purchase attempt may still turn into something else. */
const RETRYABLE: ReadonlySet<string> = new Set<BillingOutcome>(['pending', 'ignored_unknown_workspace', 'ignored_unknown_product', 'ignored_unknown_subscription']);
/**
 * A renewing plan stays valid for this long after the period Creem last confirmed. It covers the days
 * in which Creem retries a failed payment, and it means a subscription that is never heard of again
 * ends on its own.
 */
export const RENEWAL_GRACE_MS = 7 * 24 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

function rec(v: unknown): Record<string, unknown> | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

/** Creem expands relations inconsistently: a field may be an id string or an object with `id`. */
function idOf(v: unknown): string | null {
  if (typeof v === 'string' && v) return v;
  const id = rec(v)?.id;
  return typeof id === 'string' && id ? id : null;
}

function metadataValue(obj: Record<string, unknown>, key: string): string | null {
  for (const holder of [obj, rec(obj.subscription), rec(obj.order)]) {
    const v = rec(holder?.metadata)?.[key];
    if (typeof v === 'string' && v) return v;
  }
  return null;
}

export function isCreemEvent(v: unknown): v is CreemEvent {
  const e = rec(v);
  return Boolean(e && typeof e.id === 'string' && e.id && typeof e.eventType === 'string' && e.eventType);
}

/** What an event says about whose subscription it concerns. Nothing else in it is used. */
interface Hint {
  subscriptionId: string | null;
  workspaceId: string | null;
  customerId: string | null;
}

function hintOf(event: CreemEvent): Hint {
  const obj = event.object ?? {};
  return {
    subscriptionId: obj.object === 'subscription' ? idOf(obj.id) : idOf(obj.subscription),
    workspaceId: metadataValue(obj, 'workspace_id'),
    customerId: idOf(obj.customer),
  };
}

function workspaceById(db: Db, id: string | null): WorkspaceRow | null {
  return id ? ((db.prepare('SELECT * FROM workspaces WHERE id = ?').get(id) as WorkspaceRow | undefined) ?? null) : null;
}

/** The workspace a subscription that has no owner yet belongs to: the one its checkout named, else the customer's only workspace. */
function findOwner(db: Db, workspaceId: string | null, customerId: string | null): WorkspaceRow | null {
  const named = workspaceById(db, workspaceId);
  if (named) return named;
  if (!customerId) return null;
  // Only when unambiguous: a customer with several workspaces is never guessed at.
  const owned = db.prepare('SELECT * FROM workspaces WHERE billing_customer_id = ? LIMIT 2').all(customerId) as WorkspaceRow[];
  return owned.length === 1 ? owned[0]! : null;
}

function stateOf(status: string): SubscriptionState {
  // `past_due`: a payment failed and Creem is retrying it; the subscription goes on meanwhile.
  if (status === 'active' || status === 'trialing' || status === 'past_due') return 'active';
  if (status === 'scheduled_cancel') return 'canceling';
  if (status === 'canceled') return 'canceled';
  if (status === 'paused') return 'paused';
  return 'expired';
}

/**
 * Until when a subscription gives its plan. Always a date Creem stated: a renewing subscription is
 * good for its period plus the grace window, one that is ending or over for exactly its period, and
 * one without a period (or paused, or in a state QuoteSign does not know) for nothing.
 */
function paidThroughOf(state: SubscriptionState, periodEnd: number): number | null {
  if (!Number.isFinite(periodEnd)) return null;
  if (state === 'active') return periodEnd + RENEWAL_GRACE_MS;
  return state === 'canceling' || state === 'canceled' ? periodEnd : null;
}

interface Applied {
  outcome: BillingOutcome;
  workspaceId: string | null;
}

/**
 * Records what Creem says about a subscription right now and works out its workspace's plan again.
 * `asOf` is when Creem was asked: a record made from a later answer is never overwritten by an
 * earlier one. Must run inside a transaction.
 */
function applySnapshot(db: Db, id: string, remote: RemoteSubscription, hint: Omit<Hint, 'subscriptionId'>, env: Env, asOf: number, source: 'Creem' | Actor): Applied {
  const known = getSubscription(db, id);
  // Not one of QuoteSign's products (the Creem account may sell others): none of its business.
  const plan = planForProduct(remote.productId, env);
  if (!plan) return { outcome: 'ignored_unknown_product', workspaceId: known?.workspace_id ?? null };
  if (known && asOf < known.event_at) return { outcome: 'ignored_out_of_order', workspaceId: known.workspace_id };

  // A subscription belongs to the workspace it was first bound to, for good.
  const owner = known?.workspace_id ? workspaceById(db, known.workspace_id) : findOwner(db, remote.workspaceId ?? hint.workspaceId, remote.customerId ?? hint.customerId);
  const renewingBefore = owner ? renewingSubscriptions(db, owner.id, asOf) : undefined;
  const state = stateOf(remote.status);
  const periodEnd = Number.isFinite(remote.periodEnd) ? remote.periodEnd : null;
  db.prepare(
    `INSERT INTO billing_subscriptions (id, workspace_id, state, plan, event_at, period_end, paid_through, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       workspace_id = COALESCE(billing_subscriptions.workspace_id, excluded.workspace_id),
       state = excluded.state, plan = excluded.plan, event_at = excluded.event_at, period_end = excluded.period_end, paid_through = excluded.paid_through`,
  ).run(id, owner?.id ?? null, state, plan, asOf, periodEnd, paidThroughOf(state, remote.periodEnd), asOf);
  // Kept without an owner: the next event that names the workspace binds it, with whatever it is worth then.
  if (!owner) return { outcome: 'ignored_unknown_workspace', workspaceId: null };

  const customerId = remote.customerId ?? hint.customerId;
  if (customerId && customerId !== owner.billing_customer_id) db.prepare('UPDATE workspaces SET billing_customer_id = ? WHERE id = ?').run(customerId, owner.id);
  const after = refreshEntitlement(db, owner.id, asOf, source, renewingBefore) ?? owner;
  let outcome: BillingOutcome;
  if (after.billing_subscription_id !== id) outcome = duplicateSubscriptions(db, after, asOf).some((s) => s.id === id) ? 'duplicate_subscription' : 'recorded';
  else if (effectivePlan(after, asOf) === 'free') outcome = effectivePlan(owner, asOf) === 'free' ? 'recorded' : 'plan_revoked';
  else outcome = state === 'active' ? 'plan_granted' : state === 'canceling' ? 'cancel_scheduled' : 'access_until_period_end';
  return { outcome, workspaceId: owner.id };
}

function recordEvent(db: Db, event: CreemEvent, outcome: BillingOutcome, workspaceId: string | null, now: number): void {
  db.prepare(
    `INSERT INTO billing_events (id, event_type, workspace_id, outcome, payload, created_at) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET workspace_id = excluded.workspace_id, outcome = excluded.outcome`,
  ).run(event.id, event.eventType, workspaceId, outcome, JSON.stringify(event).slice(0, 100_000), now);
}

/**
 * Handles one verified Creem webhook.
 *
 * An event is only a notice that something happened to a subscription. What the subscription is —
 * its status, product and paid period — is read from Creem's API at that moment, so the result does
 * not depend on the order events are delivered in, on events that are lost, or on old events that are
 * sent again (Creem gives a resent event a new id and time). Nothing in the event's own copy of the
 * subscription is trusted beyond which subscription, workspace and customer it is about.
 *
 * QuoteSign never changes or cancels a subscription from here; it only records.
 *
 * Idempotent per event id. When Creem cannot be asked, the event is stored as `pending` and the error
 * is thrown, so the webhook is answered with an error and Creem delivers it again; the daily job and
 * the next purchase attempt retry it as well.
 */
export async function handleBillingEvent(db: Db, event: CreemEvent, env: Env = process.env, fetchImpl: typeof fetch = fetch, now: number = Date.now()): Promise<BillingOutcome> {
  const prior = db.prepare('SELECT outcome FROM billing_events WHERE id = ?').get(event.id) as { outcome: string } | undefined;
  if (prior && !RETRYABLE.has(prior.outcome)) return 'duplicate';
  const hint = hintOf(event);
  if (!hint.subscriptionId) {
    recordEvent(db, event, 'recorded', null, now);
    return 'recorded';
  }
  const subscriptionId = hint.subscriptionId;
  let remote: RemoteSubscription | null;
  try {
    remote = await fetchSubscription(subscriptionId, env, fetchImpl);
  } catch (e) {
    recordEvent(db, event, 'pending', workspaceById(db, hint.workspaceId)?.id ?? getSubscription(db, subscriptionId)?.workspace_id ?? null, now);
    throw e;
  }
  return db
    .transaction((): BillingOutcome => {
      // Creem's API does not know it (another account or mode, for instance): nothing is concluded from that.
      const applied: Applied = remote ? applySnapshot(db, subscriptionId, remote, hint, env, now, 'Creem') : { outcome: 'ignored_unknown_subscription', workspaceId: null };
      recordEvent(db, event, applied.outcome, applied.workspaceId, now);
      return applied.outcome;
    })
    .immediate();
}

function pendingEvents(db: Db, now: number, workspaceId: string | null, limit: number): CreemEvent[] {
  const rows = db
    .prepare(`SELECT payload FROM billing_events WHERE outcome = 'pending' AND created_at > ? AND (? IS NULL OR workspace_id = ?) ORDER BY created_at, id LIMIT ?`)
    .all(now - 30 * DAY_MS, workspaceId, workspaceId, limit) as { payload: string }[];
  const events: CreemEvent[] = [];
  for (const row of rows) {
    try {
      const event: unknown = JSON.parse(row.payload);
      if (isCreemEvent(event)) events.push(event);
    } catch {
      // Stored cut off (an oversized payload): its subscription is picked up by the next event about it.
    }
  }
  return events;
}

/**
 * Daily upkeep, read-only at Creem:
 *  - events that could not be handled because Creem was unreachable are handled now;
 *  - subscriptions whose paid time is about to run out, or has, are looked up again, so a renewal
 *    whose webhook was lost still extends the plan (and one that quietly ended is recorded as such).
 * One failure never holds up the rest.
 */
export async function runBillingMaintenance(db: Db, env: Env = process.env, fetchImpl: typeof fetch = fetch, now: number = Date.now(), limit = 50): Promise<{ events: number; subscriptions: number }> {
  const done = { events: 0, subscriptions: 0 };
  if (!billingConfigured(env)) return done;
  for (const event of pendingEvents(db, now, null, limit)) {
    try {
      if ((await handleBillingEvent(db, event, env, fetchImpl, now)) !== 'pending') done.events += 1;
    } catch (e) {
      if (!(e instanceof AppError)) console.error(`[quotesign:billing] could not process stored event ${event.id}:`, e);
    }
  }
  const due = db
    .prepare(
      `SELECT id FROM billing_subscriptions
        WHERE workspace_id IS NOT NULL AND state <> 'canceled' AND (paid_through IS NULL OR paid_through <= ?) AND event_at <= ?
        ORDER BY event_at, id LIMIT ?`,
    )
    .all(now + 2 * DAY_MS, now - DAY_MS / 2, limit) as { id: string }[];
  for (const { id } of due) {
    try {
      const remote = await fetchSubscription(id, env, fetchImpl);
      if (!remote) continue;
      db.transaction(() => applySnapshot(db, id, remote, { workspaceId: null, customerId: null }, env, now, 'Creem')).immediate();
      done.subscriptions += 1;
    } catch (e) {
      if (!(e instanceof AppError)) console.error(`[quotesign:billing] could not look up subscription ${id}:`, e);
    }
  }
  return done;
}

/** True while the workspace is on a subscription that gives it a plan and has not been cancelled outright: one that can be upgraded in place. */
export function hasLiveSubscription(ws: WorkspaceRow, now: number = Date.now()): boolean {
  return Boolean(ws.billing_subscription_id) && effectivePlan(ws, now) !== 'free' && (ws.plan_status === 'active' || ws.plan_status === 'canceling');
}

/**
 * `pending`: Creem accepted the upgrade, but its record does not show the new plan yet; the webhook will.
 * `reconciled`: the workspace turned out to have a running subscription that already covers the request.
 */
export type PlanChange = { kind: 'checkout'; url: string } | { kind: 'upgraded'; plan: PaidPlan } | { kind: 'pending' } | { kind: 'reconciled'; plan: PaidPlan };

const RANK = { free: 0, pro: 1, business: 2 } as const;

/**
 * Brings the records of a workspace that has no usable plan up to date before anything is sold to it:
 * events that are still waiting are handled, and every subscription of the workspace that Creem has
 * not called cancelled is looked up. One that Creem does not know any more is recorded as over.
 * Throws `billing_failed`, so that nothing is sold, while Creem cannot be reached.
 */
async function reconcile(db: Db, workspace: WorkspaceRow, source: Actor, env: Env, fetchImpl: typeof fetch, now: number): Promise<WorkspaceRow> {
  for (const event of pendingEvents(db, now, workspace.id, 10)) await handleBillingEvent(db, event, env, fetchImpl, now);
  const open = subscriptionsOf(db, workspace.id)
    // (One that an event handled just now already brought up to date is not asked about twice.)
    .filter((s) => s.state !== 'canceled' && s.event_at < now)
    .sort((a, b) => b.event_at - a.event_at)
    .slice(0, 5);
  for (const sub of open) {
    const remote = await fetchSubscription(sub.id, env, fetchImpl);
    db.transaction(() => {
      if (remote) return void applySnapshot(db, sub.id, remote, { workspaceId: null, customerId: null }, env, now, source);
      const renewingBefore = renewingSubscriptions(db, workspace.id, now);
      db.prepare(`UPDATE billing_subscriptions SET state = 'canceled', paid_through = NULL, event_at = ? WHERE id = ? AND event_at <= ?`).run(now, sub.id, now);
      refreshEntitlement(db, workspace.id, now, source, renewingBefore);
    }).immediate();
  }
  return workspaceById(db, workspace.id) ?? workspace;
}

/**
 * Starts a purchase of `plan` for a workspace.
 *  - On a running subscription → that same subscription is upgraded in place, so the customer never
 *    has two. What the plan is afterwards is read back from Creem.
 *  - Otherwise Creem is asked first about every subscription the workspace has that is not known to
 *    be over (see `reconcile`):
 *      · one is running after all (its renewal webhook was lost) → the plan is restored, nothing is sold;
 *      · one is neither running nor over — overdue with the payment being retried, paused — → nothing
 *        is sold (`billing_recover`): it could start charging again next to a new one. The customer
 *        settles or cancels it in the customer portal. QuoteSign cancels nothing on its own;
 *      · none → a new Creem checkout (the plan is granted later, by webhook).
 * Downgrades and cancellations go through the customer portal.
 */
export async function startPlanChange(
  db: Db,
  initial: WorkspaceRow,
  actor: Actor & { email: string },
  plan: PaidPlan,
  env: Env = process.env,
  fetchImpl: typeof fetch = fetch,
  now: number = Date.now(),
): Promise<PlanChange> {
  let workspace = initial;
  let restored = false;
  if (!hasLiveSubscription(workspace, now)) {
    workspace = await reconcile(db, workspace, actor, env, fetchImpl, now);
    restored = hasLiveSubscription(workspace, now);
    if (!restored) {
      // A subscription that is ending by itself (`canceling`) will not charge again; anything else that is not over might.
      if (subscriptionsOf(db, workspace.id).some((s) => s.state !== 'canceled' && s.state !== 'canceling')) throw new AppError('billing_recover');
      return { kind: 'checkout', url: await createCheckout({ plan, workspaceId: workspace.id, email: actor.email }, env, fetchImpl) };
    }
  }
  const current = effectivePlan(workspace, now);
  if (RANK[plan] <= RANK[current]) {
    if (restored && current !== 'free') return { kind: 'reconciled', plan: current };
    throw new AppError('invalid_state');
  }
  const subscriptionId = workspace.billing_subscription_id!;
  await upgradeSubscription({ subscriptionId, plan }, env, fetchImpl);
  try {
    const remote = await fetchSubscription(subscriptionId, env, fetchImpl);
    if (remote) db.transaction(() => applySnapshot(db, subscriptionId, remote, { workspaceId: null, customerId: null }, env, now, actor)).immediate();
  } catch (e) {
    if (!(e instanceof AppError)) throw e;
  }
  const after = workspaceById(db, workspace.id) ?? workspace;
  return effectivePlan(after, now) === plan ? { kind: 'upgraded', plan } : { kind: 'pending' };
}
