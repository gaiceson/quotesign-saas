import type { Db } from '../db';
import { logAudit } from '../audit';
import { cancelSubscription, createCheckout, fetchSubscription, periodEndOf, planForProduct, upgradeSubscription, type PaidPlan } from './creem';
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
/** Events that end entitlement immediately. */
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
  // Webhooks are retried and may arrive late or in the wrong order. Each subscription has its own
  // clock: an event older than the newest one already seen for it never applies. On a tie the
  // event that ends or winds down the subscription wins over the one that grants it.
  if (sub && (eventAt < sub.event_at || (grant && eventAt === sub.event_at && sub.state !== 'active'))) {
    return { outcome: 'ignored_out_of_order', workspaceId: sub.workspace_id };
  }

  const ws = findWorkspace(db, obj, sub, subscriptionId, customerId);
  const audit = (detail: string) => {
    if (ws) logAudit(db, { workspaceId: ws.id, actor: { type: 'system', label: 'Creem' }, action: 'billing.plan_changed', entityType: 'workspace', entityId: ws.id, detail, now });
  };

  if (grant) {
    if (!ws) return { outcome: 'ignored_unknown_workspace', workspaceId: null };
    if (eventAt < ws.billing_event_at) return { outcome: 'ignored_out_of_order', workspaceId: ws.id };
    if (type === 'subscription.update' && status !== 'active' && status !== 'trialing') return { outcome: 'ignored_inactive_status', workspaceId: ws.id };

    const otherSubscription = Boolean(ws.billing_subscription_id && subscriptionId && ws.billing_subscription_id !== subscriptionId);
    const replacesLive = otherSubscription && hasLiveSubscription(ws, now);
    // Only a completed checkout may move a workspace onto a different subscription while its
    // current one is still live. Otherwise a routine renewal of a superseded subscription
    // (e.g. the old Pro plan, after switching to Business) would overwrite the newer plan.
    if (sub?.state === 'superseded' || (replacesLive && type !== 'checkout.completed')) return { outcome: 'ignored_other_subscription', workspaceId: ws.id };
    const plan = planForProduct(productId, env);
    if (!plan) return { outcome: 'ignored_unknown_product', workspaceId: ws.id };

    // Paid through the period Creem states, plus a grace window. An event without a period keeps the
    // date already confirmed for this subscription; a payment without one counts as one billing month.
    const provesPayment = type === 'checkout.completed' || type === 'subscription.paid';
    const confirmed = !otherSubscription && ws.plan !== 'free' ? ws.plan_expires_at : null;
    const paidThrough = Number.isFinite(periodEnd) ? periodEnd + RENEWAL_GRACE_MS : !provesPayment && confirmed !== null ? confirmed : eventAt + ASSUMED_PERIOD_MS + RENEWAL_GRACE_MS;
    // A period that is already over grants nothing (e.g. an old event resent months later).
    if (paidThrough <= now) return { outcome: 'ignored_period_ended', workspaceId: ws.id };

    db.prepare(
      `UPDATE workspaces SET plan = ?, plan_status = 'active', plan_expires_at = ?, billing_event_at = ?,
              billing_customer_id = COALESCE(?, billing_customer_id), billing_subscription_id = COALESCE(?, billing_subscription_id)
       WHERE id = ?`,
    ).run(plan, paidThrough, eventAt, customerId, subscriptionId, ws.id);
    if (subscriptionId) saveSubscription(db, subscriptionId, ws.id, 'active', eventAt, periodEnd, now);
    if (ws.plan !== plan || ws.plan_status !== 'active') audit(`${ws.plan} → ${plan} (${type})`);
    if (replacesLive) {
      // Two checkouts were paid for one workspace. The newer one wins; the older one is cancelled
      // at Creem by cancelSupersededSubscriptions right after this transaction.
      db.prepare(
        `INSERT INTO billing_subscriptions (id, workspace_id, state, event_at, created_at) VALUES (?, ?, 'superseded', ?, ?)
         ON CONFLICT(id) DO UPDATE SET state = 'superseded'`,
      ).run(ws.billing_subscription_id, ws.id, ws.billing_event_at, now);
      audit(`subscription ${ws.billing_subscription_id} was replaced by ${subscriptionId} while still live; it is being cancelled`);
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
    const adoptable = endsLater && sub?.state !== 'superseded' && !hasLiveSubscription(ws, now) && eventAt >= ws.billing_event_at;
    if (!adoptable) return { outcome: 'ignored_other_subscription', workspaceId: ws.id };
    const plan = planForProduct(productId, env);
    if (!plan) return { outcome: 'ignored_unknown_product', workspaceId: ws.id };
    db.prepare(
      `UPDATE workspaces SET plan = ?, plan_status = ?, plan_expires_at = ?, billing_event_at = ?, billing_customer_id = COALESCE(?, billing_customer_id), billing_subscription_id = ?
       WHERE id = ?`,
    ).run(plan, state, periodEnd, eventAt, customerId, subscriptionId, ws.id);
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

/**
 * Cancels, at Creem, subscriptions that a newer checkout replaced, so a customer
 * who paid twice is not billed twice from then on. Called after every webhook and
 * by the daily job, which retries the ones Creem could not be reached for.
 * Money already charged for the replaced subscription is refunded by hand.
 */
export async function cancelSupersededSubscriptions(db: Db, env: Env = process.env, fetchImpl: typeof fetch = fetch, now: number = Date.now()): Promise<number> {
  const pending = db.prepare(`SELECT id, workspace_id FROM billing_subscriptions WHERE state = 'superseded' AND cancel_requested_at IS NULL ORDER BY created_at LIMIT 20`).all() as {
    id: string;
    workspace_id: string | null;
  }[];
  let cancelled = 0;
  for (const sub of pending) {
    if (!(await cancelSubscription(sub.id, env, fetchImpl))) continue;
    const res = db.prepare('UPDATE billing_subscriptions SET cancel_requested_at = ? WHERE id = ? AND cancel_requested_at IS NULL').run(now, sub.id);
    if (res.changes !== 1) continue;
    cancelled += 1;
    if (sub.workspace_id) {
      logAudit(db, {
        workspaceId: sub.workspace_id,
        actor: { type: 'system', label: 'QuoteSign' },
        action: 'billing.plan_changed',
        entityType: 'workspace',
        entityId: sub.workspace_id,
        detail: `replaced subscription ${sub.id} cancelled at Creem; refund its last charge there if the customer paid twice`,
        now,
      });
    }
  }
  return cancelled;
}

/**
 * `pending`: Creem accepted the upgrade, but newer webhook state took precedence locally.
 * `reconciled`: the workspace turned out to have a running subscription that already covers the request.
 */
export type PlanChange = { kind: 'checkout'; url: string } | { kind: 'upgraded'; plan: PaidPlan } | { kind: 'pending' } | { kind: 'reconciled'; plan: PaidPlan };

const RANK = { free: 0, pro: 1, business: 2 } as const;

/**
 * The workspace's own records say its subscription lapsed, but no webhook ever
 * said it ended (a renewal notice may simply have been lost). Asks Creem before
 * a second subscription is sold on top of one that is still charging. Returns
 * the workspace as it stands afterwards.
 */
async function reconcile(db: Db, workspace: WorkspaceRow, env: Env, fetchImpl: typeof fetch, now: number): Promise<WorkspaceRow> {
  const subscriptionId = workspace.billing_subscription_id;
  if (subscriptionId === null || (workspace.plan_status !== 'active' && workspace.plan_status !== 'canceling')) return workspace;
  const remote = await fetchSubscription(subscriptionId, env, fetchImpl);
  const running = remote !== null && (remote.status === 'active' || remote.status === 'trialing' || remote.status === 'scheduled_cancel');
  const plan = running ? planForProduct(remote.productId, env) : null;
  // Still charging, but for a product this installation does not know: selling another subscription
  // on top would bill the customer twice. An operator has to look at it.
  if (running && !plan) {
    console.error(`[quotesign:billing] subscription ${subscriptionId} is running at Creem for an unknown product (${remote.productId ?? 'none'})`);
    throw new AppError('billing_failed');
  }
  const canceling = remote?.status === 'scheduled_cancel';
  const stated = remote && Number.isFinite(remote.periodEnd) ? remote.periodEnd : NaN;
  // A subscription Creem reports as running is paid for at least a little longer, whatever period
  // it states (a renewal may be in progress); one that is winding down ends exactly when it says.
  const paidThrough = canceling ? stated : Math.max(Number.isFinite(stated) ? stated : 0, now) + RENEWAL_GRACE_MS;
  return db
    .transaction((): WorkspaceRow => {
      // Apply only to the state that was looked up; a webhook that arrived meanwhile is newer.
      const unchanged = 'id = ? AND billing_subscription_id = ? AND billing_event_at = ?';
      const key = [workspace.id, subscriptionId, workspace.billing_event_at];
      if (plan && paidThrough > now) {
        const res = db.prepare(`UPDATE workspaces SET plan = ?, plan_status = ?, plan_expires_at = ? WHERE ${unchanged}`).run(plan, canceling ? 'canceling' : 'active', paidThrough, ...key);
        if (res.changes === 1) {
          const detail = `${effectivePlan(workspace, now)} → ${plan} (subscription ${subscriptionId} confirmed with Creem)`;
          logAudit(db, { workspaceId: workspace.id, actor: { type: 'system', label: 'QuoteSign' }, action: 'billing.plan_changed', entityType: 'workspace', entityId: workspace.id, detail, now });
        }
      } else {
        // Creem confirms it is over (or does not know it): stop treating it as possibly alive.
        db.prepare(`UPDATE workspaces SET plan = 'free', plan_status = 'expired', plan_expires_at = NULL WHERE ${unchanged}`).run(...key);
        db.prepare(`UPDATE billing_subscriptions SET state = 'expired' WHERE id = ? AND state IN ('active','canceling')`).run(subscriptionId);
      }
      return db.prepare('SELECT * FROM workspaces WHERE id = ?').get(workspace.id) as WorkspaceRow;
    })
    .immediate();
}

/**
 * Starts a purchase of `plan` for a workspace.
 *  - No running subscription → a new Creem checkout (the plan is granted later by webhook).
 *    If the workspace has a subscription that merely lapsed locally, Creem is asked first;
 *    when it is still running the plan is restored instead of selling a second one.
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
