import type { Db } from '../db';
import { logAudit } from '../audit';
import { billingConfigured, cancelSubscription, createCheckout, fetchSubscription, periodEndOf, planForProduct, upgradeSubscription, type PaidPlan, type RemoteSubscription } from './creem';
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
  | 'recorded'
  | 'duplicate'
  | 'ignored_unknown_workspace'
  | 'ignored_unknown_product'
  | 'ignored_inactive_status'
  | 'ignored_other_subscription'
  | 'ignored_period_ended'
  | 'ignored_out_of_order';

/** Events that prove an active, paid (or trialing) subscription. */
const GRANT = new Set(['checkout.completed', 'subscription.active', 'subscription.paid', 'subscription.trialing', 'subscription.update']);
/** Events that end entitlement immediately (Creem may still retry the payment afterwards). */
const REVOKE = new Set(['subscription.expired', 'subscription.paused']);
/** Outcomes caused by configuration or data that can be corrected; a redelivery is processed again. */
const RETRYABLE: ReadonlySet<string> = new Set<BillingOutcome>(['ignored_unknown_workspace', 'ignored_unknown_product']);
/**
 * A paid plan stays valid for this long after the period Creem last confirmed.
 * Every renewal pushes the date forward, so a subscription whose final
 * cancellation / expiry webhook never arrives still ends on its own.
 */
export const RENEWAL_GRACE_MS = 7 * 24 * 60 * 60 * 1000;
/** Plans are billed monthly. Used only for an event that proves a payment but states no period end. */
export const ASSUMED_PERIOD_MS = 31 * 24 * 60 * 60 * 1000;

type SubscriptionState = 'active' | 'canceling' | 'canceled' | 'paused' | 'expired' | 'superseded';

/**
 * Ledger row for one Creem subscription. `workspace_id` is its owner and never
 * changes once known. `state` / `event_at` are the latest lifecycle event seen,
 * recorded even while the subscription backs no workspace, so events are
 * ordered per subscription regardless of the order they are delivered in.
 * `superseded`: the workspace runs on another subscription and this one is to
 * be cancelled at Creem. Only `canceled` means Creem itself said it is over.
 */
interface SubscriptionRow {
  id: string;
  workspace_id: string | null;
  state: SubscriptionState;
  event_at: number;
  period_end: number | null;
  cancel_requested_at: number | null;
}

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

function getSubscription(db: Db, id: string | null): SubscriptionRow | null {
  if (!id) return null;
  return (db.prepare('SELECT * FROM billing_subscriptions WHERE id = ?').get(id) as SubscriptionRow | undefined) ?? null;
}

function saveSubscription(db: Db, id: string, workspaceId: string | null, state: SubscriptionState, eventAt: number, periodEnd: number, now: number): void {
  db.prepare(
    `INSERT INTO billing_subscriptions (id, workspace_id, state, event_at, period_end, created_at) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       workspace_id = COALESCE(billing_subscriptions.workspace_id, excluded.workspace_id),
       state = excluded.state, event_at = excluded.event_at, period_end = COALESCE(excluded.period_end, billing_subscriptions.period_end)`,
  ).run(id, workspaceId, state, eventAt, Number.isFinite(periodEnd) ? periodEnd : null, now);
}

/**
 * A subscription belongs to the workspace it was first bound to. That binding
 * wins over event metadata, so one subscription can never unlock a second
 * workspace (the column on `workspaces` is also UNIQUE).
 */
function findWorkspace(db: Db, obj: Record<string, unknown>, sub: SubscriptionRow | null, subscriptionId: string | null, customerId: string | null): WorkspaceRow | null {
  const byId = (id: string | null) => (id ? ((db.prepare('SELECT * FROM workspaces WHERE id = ?').get(id) as WorkspaceRow | undefined) ?? null) : null);
  if (sub?.workspace_id) return byId(sub.workspace_id);
  if (subscriptionId) {
    const ws = db.prepare('SELECT * FROM workspaces WHERE billing_subscription_id = ?').get(subscriptionId) as WorkspaceRow | undefined;
    if (ws) return ws;
  }
  const byMeta = byId(metadataValue(obj, 'workspace_id'));
  if (byMeta) return byMeta;
  if (customerId) {
    // Only when unambiguous: a customer with several workspaces is never guessed at.
    const owned = db.prepare('SELECT * FROM workspaces WHERE billing_customer_id = ? LIMIT 2').all(customerId) as WorkspaceRow[];
    if (owned.length === 1) return owned[0]!;
  }
  return null;
}

/**
 * True while the workspace is backed by a subscription that is still running
 * (active, or cancelling at period end). Only then does "a different
 * subscription id" mean "a superseded one".
 */
export function hasLiveSubscription(ws: WorkspaceRow, now: number = Date.now()): boolean {
  return Boolean(ws.billing_subscription_id) && effectivePlan(ws, now) !== 'free' && (ws.plan_status === 'active' || ws.plan_status === 'canceling');
}

/** Queues a subscription for cancellation at Creem: the workspace runs (or keeps running) on another one. */
function markSuperseded(db: Db, id: string, workspaceId: string, eventAt: number, now: number): void {
  db.prepare(
    `INSERT INTO billing_subscriptions (id, workspace_id, state, event_at, created_at) VALUES (?, ?, 'superseded', ?, ?)
     ON CONFLICT(id) DO UPDATE SET state = 'superseded', workspace_id = COALESCE(billing_subscriptions.workspace_id, excluded.workspace_id),
       cancel_requested_at = NULL, cancel_attempts = 0, cancel_next_at = 0`,
  ).run(id, workspaceId, eventAt, now);
}

function decide(db: Db, event: CreemEvent, env: Env, now: number): { outcome: BillingOutcome; workspaceId: string | null } {
  const obj = event.object ?? {};
  const isCheckout = obj.object === 'checkout';
  const subscriptionId = isCheckout ? idOf(obj.subscription) : obj.object === 'subscription' ? idOf(obj.id) : idOf(obj.subscription);
  const customerId = idOf(obj.customer);
  const productId = idOf(obj.product) ?? idOf(rec(obj.order)?.product) ?? idOf(rec(obj.subscription)?.product);
  const status = typeof obj.status === 'string' ? obj.status : null;
  const stated = periodEndOf(obj);
  const periodEnd = Number.isFinite(stated) ? stated : periodEndOf(rec(obj.subscription));
  const eventAt = typeof event.created_at === 'number' && Number.isFinite(event.created_at) ? event.created_at : now;

  const type = event.eventType;
  const grant = GRANT.has(type);
  const relevant = grant || REVOKE.has(type) || type === 'subscription.canceled' || type === 'subscription.scheduled_cancel';
  if (!relevant) return { outcome: 'recorded', workspaceId: null };

  const sub = getSubscription(db, subscriptionId);
  const auditFor = (ws: WorkspaceRow) => (detail: string) =>
    logAudit(db, { workspaceId: ws.id, actor: { type: 'system', label: 'Creem' }, action: 'billing.plan_changed', entityType: 'workspace', entityId: ws.id, detail, now });

  // Webhooks are retried and may arrive late or in the wrong order. Each subscription has its own
  // clock: an event older than the newest one already seen for it never changes its state. On a tie
  // the event that ends or winds down the subscription wins over the one that grants it.
  if (sub && (eventAt < sub.event_at || (grant && eventAt === sub.event_at && sub.state !== 'active'))) {
    // It can still say whose subscription this is, when the newer event could not.
    if (grant && sub.workspace_id === null && sub.state !== 'superseded') return claimOwnerless(db, sub, findWorkspace(db, obj, sub, sub.id, customerId), customerId, productId, env, now);
    return { outcome: 'ignored_out_of_order', workspaceId: sub.workspace_id };
  }

  const ws = findWorkspace(db, obj, sub, subscriptionId, customerId);
  const audit = ws ? auditFor(ws) : () => {};

  if (grant) {
    if (!ws) return { outcome: 'ignored_unknown_workspace', workspaceId: null };
    const boundId = ws.billing_subscription_id;
    const otherSubscription = Boolean(boundId && subscriptionId && boundId !== subscriptionId);
    // The workspace clock orders the events of the subscription the workspace runs on.
    if (!otherSubscription && eventAt < ws.billing_event_at) return { outcome: 'ignored_out_of_order', workspaceId: ws.id };
    if (type === 'subscription.update' && status !== 'active' && status !== 'trialing') return { outcome: 'ignored_inactive_status', workspaceId: ws.id };
    if (sub?.state === 'superseded') return { outcome: 'ignored_other_subscription', workspaceId: ws.id };
    const purchase = type === 'checkout.completed';
    // A checkout starts a subscription. One that names a subscription already known to have ended or
    // to be winding down is an old event sent again (Creem stamps a resent event with a new time),
    // not a purchase: it neither revives that subscription nor replaces the current one.
    if (purchase && sub && sub.state !== 'active') return { outcome: 'ignored_out_of_order', workspaceId: ws.id };

    const provesPayment = purchase || type === 'subscription.paid';
    const wasLive = hasLiveSubscription(ws, now);
    if (otherSubscription && wasLive) {
      // Only a checkout for a subscription never seen before, completed after the last event of the
      // running one, moves a workspace off a subscription that is still live. Anything else about
      // another subscription leaves the plan alone — and if it proves that this workspace is paying
      // for that subscription too, the duplicate is queued for cancellation.
      const newPurchase = purchase && !sub && eventAt >= ws.billing_event_at;
      if (!newPurchase) {
        const ours = sub ? sub.workspace_id === ws.id : purchase;
        if (provesPayment && ours && subscriptionId) {
          markSuperseded(db, subscriptionId, ws.id, eventAt, now);
          audit(`subscription ${subscriptionId} was also paid for while ${boundId} is running; it is being cancelled`);
        }
        return { outcome: 'ignored_other_subscription', workspaceId: ws.id };
      }
    }
    const plan = planForProduct(productId, env);
    if (!plan) return { outcome: 'ignored_unknown_product', workspaceId: ws.id };

    // Paid through the period Creem states, plus a grace window. An event without a period keeps the
    // date already confirmed for this subscription; a payment without one counts as one billing month.
    const confirmed = !otherSubscription && ws.plan !== 'free' ? ws.plan_expires_at : null;
    const granted = Number.isFinite(periodEnd) ? periodEnd + RENEWAL_GRACE_MS : !provesPayment && confirmed !== null ? confirmed : eventAt + ASSUMED_PERIOD_MS + RENEWAL_GRACE_MS;
    // A period that is already over grants nothing (e.g. an old event resent months later).
    if (granted <= now) return { outcome: 'ignored_period_ended', workspaceId: ws.id };
    // While a subscription keeps running, the period Creem has stated for it only moves forward: an
    // old notice sent again cannot shorten what a later renewal confirmed. (A date that was only
    // assumed is replaced by the first stated one. Ending early is what the wind-down events are for.)
    const known = !otherSubscription && sub?.state === 'active' && ws.plan !== 'free' && ws.plan_status === 'active' ? (sub.period_end ?? NaN) : NaN;
    const latestPeriodEnd = Number.isFinite(known) && !(periodEnd > known) ? known : periodEnd;
    const paidThrough = Number.isFinite(latestPeriodEnd) ? Math.max(granted, latestPeriodEnd + RENEWAL_GRACE_MS) : granted;

    db.prepare(
      `UPDATE workspaces SET plan = ?, plan_status = 'active', plan_expires_at = ?, billing_event_at = ?,
              billing_customer_id = COALESCE(?, billing_customer_id), billing_subscription_id = COALESCE(?, billing_subscription_id)
       WHERE id = ?`,
    ).run(plan, paidThrough, eventAt, customerId, subscriptionId, ws.id);
    if (subscriptionId) saveSubscription(db, subscriptionId, ws.id, 'active', eventAt, latestPeriodEnd, now);
    if (ws.plan !== plan || ws.plan_status !== 'active') audit(`${ws.plan} → ${plan} (${type})`);
    if (otherSubscription && boundId && subscriptionId) {
      // The workspace moved to another subscription. Unless Creem itself said the previous one was
      // cancelled, it may still charge (it is live, or a failed payment is being retried): it is
      // cancelled at Creem by cancelSupersededSubscriptions right after this transaction.
      if (getSubscription(db, boundId)?.state !== 'canceled') {
        markSuperseded(db, boundId, ws.id, ws.billing_event_at, now);
        audit(
          wasLive
            ? `subscription ${boundId} was replaced by ${subscriptionId} while still live; it is being cancelled`
            : `subscription ${boundId} was replaced by ${subscriptionId}; it is being cancelled in case it can still charge`,
        );
      }
    }
    return { outcome: 'plan_granted', workspaceId: ws.id };
  }

  // ── Everything below ends or winds down a subscription ──
  const state: SubscriptionState = type === 'subscription.scheduled_cancel' ? 'canceling' : type === 'subscription.paused' ? 'paused' : type === 'subscription.expired' ? 'expired' : 'canceled';
  // Remember it on the subscription even when no workspace is affected (yet), so an older
  // payment event that is delivered afterwards cannot bring the subscription back to life.
  if (subscriptionId && sub?.state !== 'superseded') saveSubscription(db, subscriptionId, ws?.id ?? null, state, eventAt, periodEnd, now);
  if (!ws) return { outcome: 'ignored_unknown_workspace', workspaceId: null };

  const endsLater = (type === 'subscription.canceled' || type === 'subscription.scheduled_cancel') && Number.isFinite(periodEnd) && periodEnd > now;
  const bound = !subscriptionId || ws.billing_subscription_id === subscriptionId;
  if (!bound) {
    // About a subscription that does not back this workspace: the old one after a switch, or one
    // whose payment event has not been delivered yet. In the second case a cancellation that
    // still has paid time left is itself proof of that time, so the customer gets it.
    const adoptable = endsLater && sub?.state !== 'superseded' && !hasLiveSubscription(ws, now);
    if (!adoptable) return { outcome: 'ignored_other_subscription', workspaceId: ws.id };
    const plan = planForProduct(productId, env);
    if (!plan) return { outcome: 'ignored_unknown_product', workspaceId: ws.id };
    adopt(db, ws, subscriptionId!, plan, state, periodEnd, eventAt, customerId);
    audit(`${ws.plan} → ${plan} (${type}); access until ${new Date(periodEnd).toISOString().slice(0, 10)}`);
    return { outcome: state === 'canceling' ? 'cancel_scheduled' : 'access_until_period_end', workspaceId: ws.id };
  }
  if (eventAt < ws.billing_event_at) return { outcome: 'ignored_out_of_order', workspaceId: ws.id };

  if (type === 'subscription.scheduled_cancel') {
    // Keep the paid-through date: access ends then even if the final cancellation webhook is lost.
    db.prepare(`UPDATE workspaces SET plan_status = 'canceling', plan_expires_at = COALESCE(?, plan_expires_at), billing_event_at = ? WHERE id = ?`).run(
      Number.isFinite(periodEnd) ? periodEnd : null,
      eventAt,
      ws.id,
    );
    return { outcome: 'cancel_scheduled', workspaceId: ws.id };
  }

  if (endsLater) {
    // Cancelled mid-period: the customer keeps what they paid for until the period ends.
    db.prepare(`UPDATE workspaces SET plan_status = 'canceled', plan_expires_at = ?, billing_event_at = ? WHERE id = ?`).run(periodEnd, eventAt, ws.id);
    if (ws.plan !== 'free') audit(`${ws.plan} cancelled; access until ${new Date(periodEnd).toISOString().slice(0, 10)}`);
    return { outcome: 'access_until_period_end', workspaceId: ws.id };
  }

  db.prepare(`UPDATE workspaces SET plan = 'free', plan_status = ?, plan_expires_at = NULL, billing_event_at = ? WHERE id = ?`).run(state, eventAt, ws.id);
  if (ws.plan !== 'free') audit(`${ws.plan} → free (${type})`);
  return { outcome: 'plan_revoked', workspaceId: ws.id };
}

/** Puts a workspace on a subscription that is winding down, for the time that is already paid. */
function adopt(db: Db, ws: WorkspaceRow, subscriptionId: string, plan: PaidPlan, state: SubscriptionState, periodEnd: number, eventAt: number, customerId: string | null): void {
  db.prepare(
    `UPDATE workspaces SET plan = ?, plan_status = ?, plan_expires_at = ?, billing_event_at = ?, billing_customer_id = COALESCE(?, billing_customer_id), billing_subscription_id = ?
     WHERE id = ?`,
  ).run(plan, state, periodEnd, eventAt, customerId, subscriptionId, ws.id);
}

/**
 * A wind-down was recorded for a subscription nobody could be found for (its event named no
 * workspace), and now an older event of the same subscription does name one. The lifecycle state
 * stays as the newer event left it; the older event only supplies the owner — and with it the paid
 * time a cancellation still had left.
 */
function claimOwnerless(
  db: Db,
  sub: SubscriptionRow,
  ws: WorkspaceRow | null,
  customerId: string | null,
  productId: string | null,
  env: Env,
  now: number,
): { outcome: BillingOutcome; workspaceId: string | null } {
  if (!ws) return { outcome: 'ignored_unknown_workspace', workspaceId: null };
  db.prepare('UPDATE billing_subscriptions SET workspace_id = ? WHERE id = ? AND workspace_id IS NULL').run(ws.id, sub.id);
  const paidTimeLeft = (sub.state === 'canceling' || sub.state === 'canceled') && sub.period_end !== null && sub.period_end > now;
  const plan = planForProduct(productId, env);
  if (!paidTimeLeft || !plan || hasLiveSubscription(ws, now)) return { outcome: 'ignored_out_of_order', workspaceId: ws.id };
  adopt(db, ws, sub.id, plan, sub.state, sub.period_end!, sub.event_at, customerId);
  logAudit(db, {
    workspaceId: ws.id,
    actor: { type: 'system', label: 'Creem' },
    action: 'billing.plan_changed',
    entityType: 'workspace',
    entityId: ws.id,
    detail: `${ws.plan} → ${plan} (subscription ${sub.id} is ${sub.state === 'canceling' ? 'set to cancel' : 'cancelled'}); access until ${new Date(sub.period_end!).toISOString().slice(0, 10)}`,
    now,
  });
  return { outcome: sub.state === 'canceling' ? 'cancel_scheduled' : 'access_until_period_end', workspaceId: ws.id };
}

/**
 * Applies one verified Creem webhook. Idempotent: the event id is claimed in
 * `billing_events` inside the same transaction as the plan change, so a
 * redelivered event is a no-op and a crash mid-way leaves nothing half-applied.
 * The exception is an event that was ignored for a correctable reason (unknown
 * product id or workspace): resending it from Creem after fixing the
 * configuration processes it again.
 */
export function processBillingEvent(db: Db, event: CreemEvent, env: Env = process.env, now: number = Date.now()): BillingOutcome {
  return db
    .transaction((): BillingOutcome => {
      const prior = db.prepare('SELECT outcome FROM billing_events WHERE id = ?').get(event.id) as { outcome: string } | undefined;
      if (prior && !RETRYABLE.has(prior.outcome)) return 'duplicate';
      const { outcome, workspaceId } = decide(db, event, env, now);
      db.prepare(
        `INSERT INTO billing_events (id, event_type, workspace_id, outcome, payload, created_at) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET workspace_id = excluded.workspace_id, outcome = excluded.outcome, created_at = excluded.created_at`,
      ).run(event.id, event.eventType, workspaceId, outcome, JSON.stringify(event).slice(0, 100_000), now);
      return outcome;
    })
    .immediate();
}

/** Statuses in which Creem keeps a subscription going (and keeps charging for it, unless it is set to cancel). */
const RUNNING: ReadonlySet<string> = new Set(['active', 'trialing', 'scheduled_cancel']);
const CANCEL_RETRY_MS = 5 * 60 * 1000;
const CANCEL_RETRY_MAX_MS = 12 * 60 * 60 * 1000;

/**
 * Until when a subscription that Creem reports as running is paid for, or NaN when it is winding
 * down without saying until when. A running subscription is good for at least a little longer
 * whatever period it states (a renewal may be in progress); one that is set to cancel ends exactly
 * when it says.
 */
function remotePaidThrough(remote: RemoteSubscription, now: number): number {
  const stated = Number.isFinite(remote.periodEnd) ? remote.periodEnd : NaN;
  return remote.status === 'scheduled_cancel' ? stated : Math.max(Number.isFinite(stated) ? stated : 0, now) + RENEWAL_GRACE_MS;
}

function systemAudit(db: Db, workspaceId: string, detail: string, now: number): void {
  logAudit(db, { workspaceId, actor: { type: 'system', label: 'QuoteSign' }, action: 'billing.plan_changed', entityType: 'workspace', entityId: workspaceId, detail, now });
}

/**
 * Deals with one subscription that was queued for cancellation. Returns true once nothing is left
 * to do for it. Creem's present state decides, not the order webhooks happened to arrive in:
 *  - it is cancelled only while the subscription the workspace runs on is confirmed to be running;
 *  - if that one is not running but the queued one is, the workspace is put back on the queued one
 *    instead (the "replacement" was an old event sent again, or has since ended);
 *  - a subscription Creem already ended, or no longer knows, needs nothing.
 */
async function settleSuperseded(db: Db, sub: { id: string; workspace_id: string | null }, env: Env, fetchImpl: typeof fetch, now: number): Promise<boolean> {
  const done = (detail: string | null): boolean => {
    const res = db.prepare(`UPDATE billing_subscriptions SET cancel_requested_at = ? WHERE id = ? AND state = 'superseded' AND cancel_requested_at IS NULL`).run(now, sub.id);
    if (res.changes === 1 && detail && sub.workspace_id) systemAudit(db, sub.workspace_id, detail, now);
    return true;
  };
  const ws = sub.workspace_id ? ((db.prepare('SELECT * FROM workspaces WHERE id = ?').get(sub.workspace_id) as WorkspaceRow | undefined) ?? null) : null;
  const currentId = ws?.billing_subscription_id ?? null;
  // Without a different subscription to stay on there is no replacement to speak of: leave it alone.
  if (!ws || !currentId || currentId === sub.id) return false;

  const current = await fetchSubscription(currentId, env, fetchImpl);
  const old = await fetchSubscription(sub.id, env, fetchImpl);
  const oldEnded = old === null || old.status === 'canceled';
  if (current === null || !RUNNING.has(current.status)) {
    if (oldEnded || !RUNNING.has(old.status)) return oldEnded ? done(null) : false;
    const plan = planForProduct(old.productId, env);
    const paidThrough = remotePaidThrough(old, now);
    if (!plan || !(paidThrough > now)) return false;
    return db
      .transaction((): boolean => {
        const status = old.status === 'scheduled_cancel' ? 'canceling' : 'active';
        const res = db
          .prepare('UPDATE workspaces SET plan = ?, plan_status = ?, plan_expires_at = ?, billing_event_at = MAX(billing_event_at, ?), billing_subscription_id = ? WHERE id = ? AND billing_subscription_id = ?')
          .run(plan, status, paidThrough, now, sub.id, ws.id, currentId);
        if (res.changes !== 1) return false;
        db.prepare(`UPDATE billing_subscriptions SET state = ?, event_at = ?, period_end = ?, cancel_requested_at = NULL, cancel_attempts = 0, cancel_next_at = 0 WHERE id = ?`).run(
          status,
          now,
          Number.isFinite(old.periodEnd) ? old.periodEnd : null,
          sub.id,
        );
        saveSubscription(db, currentId, ws.id, current === null || current.status === 'canceled' ? 'canceled' : 'expired', now, NaN, now);
        systemAudit(db, ws.id, `subscription ${currentId} is not running at Creem (${current?.status ?? 'unknown'}); the workspace stays on ${sub.id} (${plan}), which was not cancelled`, now);
        return true;
      })
      .immediate();
  }
  if (oldEnded) return done(null);
  if (!(await cancelSubscription(sub.id, env, fetchImpl))) return false;
  return done(`replaced subscription ${sub.id} cancelled at Creem; refund its last charge there if the customer paid twice`);
}

/**
 * Cancels, at Creem, subscriptions that a workspace no longer runs on but that could still charge,
 * so a customer who paid twice is not billed twice from then on. Started after every webhook and
 * run by the daily job. One that cannot be settled is tried again later, with growing pauses, so
 * that it never holds up the others. Money already charged for a replaced subscription is refunded
 * by hand. Returns how many were settled.
 */
export async function cancelSupersededSubscriptions(db: Db, env: Env = process.env, fetchImpl: typeof fetch = fetch, now: number = Date.now(), limit = 20): Promise<number> {
  if (!billingConfigured(env)) return 0;
  const pending = db
    .prepare(`SELECT id, workspace_id, cancel_attempts FROM billing_subscriptions WHERE state = 'superseded' AND cancel_requested_at IS NULL AND cancel_next_at <= ? ORDER BY cancel_next_at, created_at, id LIMIT ?`)
    .all(now, limit) as { id: string; workspace_id: string | null; cancel_attempts: number }[];
  let settled = 0;
  for (const sub of pending) {
    let ok = false;
    try {
      ok = await settleSuperseded(db, sub, env, fetchImpl, now);
    } catch (e) {
      if (!(e instanceof AppError)) console.error(`[quotesign:billing] could not settle replaced subscription ${sub.id}:`, e);
    }
    if (ok) {
      settled += 1;
      continue;
    }
    const attempts = sub.cancel_attempts + 1;
    const wait = Math.min(CANCEL_RETRY_MAX_MS, CANCEL_RETRY_MS * 2 ** Math.min(attempts - 1, 10));
    db.prepare(`UPDATE billing_subscriptions SET cancel_attempts = ?, cancel_next_at = ? WHERE id = ? AND state = 'superseded' AND cancel_requested_at IS NULL`).run(attempts, now + wait, sub.id);
    if (attempts === 5 || attempts % 25 === 0) {
      console.error(`[quotesign:billing] replaced subscription ${sub.id} is still not cancelled after ${attempts} attempts; check it in the Creem dashboard`);
    }
  }
  return settled;
}

/**
 * `pending`: Creem accepted the upgrade, but newer webhook state took precedence locally.
 * `reconciled`: the workspace turned out to have a running subscription that already covers the request.
 */
export type PlanChange = { kind: 'checkout'; url: string } | { kind: 'upgraded'; plan: PaidPlan } | { kind: 'pending' } | { kind: 'reconciled'; plan: PaidPlan };

const RANK = { free: 0, pro: 1, business: 2 } as const;

/**
 * The workspace has a subscription that no longer gives it a plan, and Creem has not said that it
 * was cancelled: a renewal notice may have been lost, a failed payment may still be retried, it may
 * be paused. Before another subscription is sold on top of it, Creem is asked:
 *  - still running → the plan is restored, nothing is sold;
 *  - ended, or unknown to Creem → recorded as ended;
 *  - anything in between (past due, paused, expired but retrying…) → it is cancelled at Creem first,
 *    so it cannot start charging again next to the new one.
 * Fails with `billing_failed`, selling nothing, while Creem cannot be reached or does not confirm.
 * Returns the workspace as it stands afterwards.
 */
async function reconcile(db: Db, workspace: WorkspaceRow, env: Env, fetchImpl: typeof fetch, now: number): Promise<WorkspaceRow> {
  const subscriptionId = workspace.billing_subscription_id;
  // "canceled" is Creem's own word that the subscription is over.
  if (subscriptionId === null || workspace.plan_status === 'canceled' || workspace.plan_status === 'none') return workspace;
  const remote = await fetchSubscription(subscriptionId, env, fetchImpl);
  const paidThrough = remote !== null && RUNNING.has(remote.status) ? remotePaidThrough(remote, now) : NaN;
  const running = remote !== null && paidThrough > now;
  const plan = running ? planForProduct(remote.productId, env) : null;
  // Still charging, but for a product this installation does not know: selling another subscription
  // on top would bill the customer twice. An operator has to look at it.
  if (running && !plan) {
    console.error(`[quotesign:billing] subscription ${subscriptionId} is running at Creem for an unknown product (${remote.productId ?? 'none'})`);
    throw new AppError('billing_failed');
  }
  const cancelledNow = !running && remote !== null && remote.status !== 'canceled';
  if (cancelledNow && !(await cancelSubscription(subscriptionId, env, fetchImpl))) throw new AppError('billing_failed');

  return db
    .transaction((): WorkspaceRow => {
      // Apply only to the state that was looked up; a webhook that arrived meanwhile is newer.
      const unchanged = 'id = ? AND billing_subscription_id = ? AND billing_event_at = ?';
      const key = [workspace.id, subscriptionId, workspace.billing_event_at];
      // What Creem said just now is newer than any webhook still on its way: both clocks move to now.
      const at = Math.max(now, workspace.billing_event_at);
      if (running && plan) {
        const status = remote.status === 'scheduled_cancel' ? 'canceling' : 'active';
        const res = db.prepare(`UPDATE workspaces SET plan = ?, plan_status = ?, plan_expires_at = ?, billing_event_at = ? WHERE ${unchanged}`).run(plan, status, paidThrough, at, ...key);
        // A webhook changed the picture while Creem was being asked. Nothing is sold on a guess.
        if (res.changes !== 1) throw new AppError('billing_failed');
        saveSubscription(db, subscriptionId, workspace.id, status, at, remote.periodEnd, now);
        systemAudit(db, workspace.id, `${effectivePlan(workspace, now)} → ${plan} (subscription ${subscriptionId} confirmed with Creem)`, now);
      } else {
        const res = db.prepare(`UPDATE workspaces SET plan = 'free', plan_status = 'canceled', plan_expires_at = NULL, billing_event_at = ? WHERE ${unchanged}`).run(at, ...key);
        if (res.changes === 1) {
          db.prepare(`UPDATE billing_subscriptions SET state = 'canceled', event_at = ? WHERE id = ? AND state <> 'superseded'`).run(at, subscriptionId);
          if (cancelledNow) systemAudit(db, workspace.id, `subscription ${subscriptionId} (${remote.status}) cancelled at Creem before a new purchase`, now);
        }
      }
      return db.prepare('SELECT * FROM workspaces WHERE id = ?').get(workspace.id) as WorkspaceRow;
    })
    .immediate();
}

/**
 * Starts a purchase of `plan` for a workspace.
 *  - No running subscription → a new Creem checkout (the plan is granted later by webhook).
 *    If the workspace still has a subscription Creem has not called cancelled, Creem is asked
 *    first (see `reconcile`): one that is running is restored instead of selling a second one.
 *  - Running subscription → that same subscription is upgraded in place, so the
 *    customer is never billed for two subscriptions at once. Creem's API
 *    response is authoritative, so the plan is applied immediately.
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
    workspace = await reconcile(db, workspace, env, fetchImpl, now);
    restored = hasLiveSubscription(workspace, now);
    if (!restored) return { kind: 'checkout', url: await createCheckout({ plan, workspaceId: workspace.id, email: actor.email }, env, fetchImpl) };
  }
  const current = effectivePlan(workspace, now);
  if (RANK[plan] <= RANK[current]) {
    if (restored && current !== 'free') return { kind: 'reconciled', plan: current };
    throw new AppError('invalid_state');
  }
  const upgraded = await upgradeSubscription({ subscriptionId: workspace.billing_subscription_id!, plan }, env, fetchImpl);
  const paidThrough = Number.isFinite(upgraded.periodEnd) ? upgraded.periodEnd + RENEWAL_GRACE_MS : null;
  // A webhook may have been applied while we were waiting on Creem. Apply the upgrade only to
  // the exact billing state we started from; otherwise the webhook's (newer) state stands and
  // Creem's own `subscription.update` for this upgrade reconciles the plan.
  const after = db.transaction((): WorkspaceRow => {
    const res = db
      .prepare(
        // The paid-through date is replaced only by one Creem states; an upgrade never removes it.
        `UPDATE workspaces SET plan = ?, plan_status = 'active', plan_expires_at = COALESCE(?, plan_expires_at), billing_event_at = MAX(billing_event_at, ?)
         WHERE id = ? AND billing_subscription_id = ? AND billing_event_at = ?`,
      )
      .run(plan, paidThrough, now, workspace.id, workspace.billing_subscription_id, workspace.billing_event_at);
    if (res.changes === 1) {
      logAudit(db, { workspaceId: workspace.id, actor, action: 'billing.plan_changed', entityType: 'workspace', entityId: workspace.id, detail: `${workspace.plan} → ${plan} (subscription upgrade)`, now });
    }
    return db.prepare('SELECT * FROM workspaces WHERE id = ?').get(workspace.id) as WorkspaceRow;
  })();
  return effectivePlan(after, now) === plan ? { kind: 'upgraded', plan } : { kind: 'pending' };
}
