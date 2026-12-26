import type { Db } from '../db';
import { logAudit } from '../audit';
import { billingConfigured, createCheckout, CreemRejected, fetchSubscription, planForProduct, upgradeSubscription, type PaidPlan, type RemoteSubscription } from './creem';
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
  /** Recorded, but the workspace is paying for another renewing subscription as well. */
  | 'duplicate_subscription'
  | 'recorded'
  | 'duplicate'
  /**
   * Nothing could be concluded yet: Creem could not be asked, does not know the subscription, or it is
   * one of QuoteSign's on a product that is not configured. The event is kept and tried again.
   */
  | 'pending'
  | 'ignored_unknown_workspace'
  | 'ignored_unknown_product'
  | 'ignored_out_of_order';

/** Outcomes that a later delivery may still turn into something else. (`ignored_unknown_subscription` was written by an earlier version.) */
const RETRYABLE: ReadonlySet<string> = new Set(['pending', 'ignored_unknown_workspace', 'ignored_unknown_product', 'ignored_unknown_subscription']);
const RETRYABLE_SQL = [...RETRYABLE].map((o) => `'${o}'`).join(',');
/**
 * A renewing plan stays valid for this long after the period Creem last confirmed. It covers the days
 * in which Creem retries a failed payment, and it means a subscription that is never heard of again
 * ends on its own.
 */
export const RENEWAL_GRACE_MS = 7 * 24 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
/** Events that could not be acted on are retried for this long. */
const PENDING_EVENT_MS = 30 * DAY_MS;
/** An upgrade Creem was asked for counts as "being confirmed" for this long; after that the owner may ask again. */
export const PENDING_UPGRADE_MS = 60 * 60 * 1000;
/** A purchase is never decided on a partial look at a workspace's subscriptions: beyond this many, it is refused. */
const RECONCILE_LIMIT = 25;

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
function hintOf(event: CreemEvent): { subscriptionId: string | null; workspaceId: string | null } {
  const obj = event.object ?? {};
  return {
    subscriptionId: obj.object === 'subscription' ? idOf(obj.id) : idOf(obj.subscription),
    workspaceId: metadataValue(obj, 'workspace_id'),
  };
}

function workspaceById(db: Db, id: string | null): WorkspaceRow | null {
  return id ? ((db.prepare('SELECT * FROM workspaces WHERE id = ?').get(id) as WorkspaceRow | undefined) ?? null) : null;
}

/**
 * The workspace a subscription was sold to. Only ever what its checkout wrote on it
 * (`metadata.workspace_id`): Creem's own record first, else what the verified events about the
 * subscription said, when they all say the same. Nothing is guessed from who the customer is — a
 * customer may pay for several workspaces — and a workspace that is named but does not exist is no
 * owner at all.
 */
function namedOwner(db: Db, id: string, remote: RemoteSubscription, hint: string | null): WorkspaceRow | null {
  if (remote.workspaceId) return workspaceById(db, remote.workspaceId);
  const said = new Set<string>(hint ? [hint] : []);
  const stored = db.prepare('SELECT DISTINCT workspace_hint AS w FROM billing_events WHERE subscription_id = ? AND workspace_hint IS NOT NULL LIMIT 3').all(id) as { w: string }[];
  for (const row of stored) said.add(row.w);
  return said.size === 1 ? workspaceById(db, [...said][0]!) : null;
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

const RANK = { free: 0, pro: 1, business: 2 } as const;

// ── One subscription at a time, in the order Creem was asked ─────────────────────────────────────

const turns = new Map<string, Promise<unknown>>();

/**
 * Runs `task` when everything queued earlier for the same subscription has finished. A lookup at
 * Creem and the recording of its answer are one turn, so an answer is never recorded after a newer
 * one. (This holds within one server process, which is how QuoteSign is run; `lookup_seq` below
 * keeps a second process from putting an older answer over a newer one.)
 */
function inTurn<T>(subscriptionId: string, task: () => Promise<T>): Promise<T> {
  const run = (turns.get(subscriptionId) ?? Promise.resolve()).then(task);
  const settled = run.then(
    () => undefined,
    () => undefined,
  );
  turns.set(subscriptionId, settled);
  void settled.then(() => {
    if (turns.get(subscriptionId) === settled) turns.delete(subscriptionId);
  });
  return run;
}

/** A number that only grows, taken right before Creem is asked: the order of answers, independent of any clock. */
function nextSeq(db: Db): number {
  const row = db.prepare(`INSERT INTO app_meta (key, value) VALUES ('billing_lookup_seq', '1') ON CONFLICT(key) DO UPDATE SET value = CAST(value AS INTEGER) + 1 RETURNING value`).get() as { value: string | number };
  return Number(row.value);
}

interface Applied {
  outcome: BillingOutcome;
  workspaceId: string | null;
}

/** Records what Creem says about a subscription and works out its workspace's plan again. Must run inside a transaction. */
function applySnapshot(db: Db, id: string, remote: RemoteSubscription, hint: string | null, env: Env, seq: number, at: number, source: 'Creem' | Actor): Applied {
  const known = getSubscription(db, id);
  const plan = planForProduct(remote.productId, env);
  const state = stateOf(remote.status);
  const periodEnd = Number.isFinite(remote.periodEnd) ? remote.periodEnd : null;
  // A subscription belongs to the workspace it was first bound to, for good.
  const owner = known?.workspace_id ? workspaceById(db, known.workspace_id) : namedOwner(db, id, remote, hint);
  const stale = known !== null && seq <= known.lookup_seq;

  if (!plan) {
    // Some other product of the Creem account: none of QuoteSign's business.
    if (!known && !owner) return { outcome: 'ignored_unknown_product', workspaceId: null };
    if (stale) return { outcome: 'ignored_out_of_order', workspaceId: owner?.id ?? null };
    if (known && state === 'canceled') {
      // Over, whatever it was sold as last: it gives what it was known to give, no longer than Creem says.
      const renewingBefore = owner ? renewingSubscriptions(db, owner.id, at) : undefined;
      const paidThrough = known.paid_through === null || periodEnd === null ? known.paid_through : Math.min(known.paid_through, periodEnd);
      db.prepare(`UPDATE billing_subscriptions SET state = 'canceled', period_end = ?, paid_through = ?, event_at = ?, lookup_seq = ?, unresolved = NULL, pending_plan = NULL, pending_since = NULL WHERE id = ?`).run(
        periodEnd,
        paidThrough,
        at,
        seq,
        id,
      );
      if (owner) refreshEntitlement(db, owner.id, at, source, renewingBefore);
      return { outcome: 'recorded', workspaceId: owner?.id ?? null };
    }
    // One of QuoteSign's subscriptions on a product that is not CREEM_PRODUCT_PRO / _BUSINESS: most likely
    // the configuration is wrong. Nothing is concluded, and it is asked again once that is corrected.
    console.error(`[quotesign:billing] subscription ${id} of workspace ${owner?.id ?? '?'} is on product ${remote.productId ?? '?'}, which is not a configured plan; check CREEM_PRODUCT_PRO / CREEM_PRODUCT_BUSINESS`);
    if (known) db.prepare(`UPDATE billing_subscriptions SET unresolved = 'product', lookup_seq = ? WHERE id = ?`).run(seq, id);
    return { outcome: 'pending', workspaceId: owner?.id ?? null };
  }

  if (stale) {
    // Too late to say what the subscription is — but whose it is does not go out of date.
    if (owner && !known.workspace_id) {
      db.prepare('UPDATE billing_subscriptions SET workspace_id = ? WHERE id = ? AND workspace_id IS NULL').run(owner.id, id);
      refreshEntitlement(db, owner.id, at, source, renewingSubscriptions(db, owner.id, at));
    }
    return { outcome: 'ignored_out_of_order', workspaceId: owner?.id ?? null };
  }

  const renewingBefore = owner ? renewingSubscriptions(db, owner.id, at) : undefined;
  // An upgrade that was asked for is confirmed once Creem shows that plan (or a better one), and given up on after an hour.
  let pendingPlan = known?.pending_plan ?? null;
  let gaveUp: string | null = null;
  if (pendingPlan && RANK[plan] >= RANK[pendingPlan]) pendingPlan = null;
  else if (pendingPlan && at - (known?.pending_since ?? 0) >= PENDING_UPGRADE_MS) {
    gaveUp = pendingPlan;
    pendingPlan = null;
  }
  db.prepare(
    `INSERT INTO billing_subscriptions (id, workspace_id, state, plan, event_at, period_end, paid_through, created_at, lookup_seq, checked_at)
     VALUES (@id, @owner, @state, @plan, @at, @periodEnd, @paidThrough, @at, @seq, @at)
     ON CONFLICT(id) DO UPDATE SET
       workspace_id = COALESCE(billing_subscriptions.workspace_id, excluded.workspace_id),
       state = excluded.state, plan = excluded.plan, event_at = excluded.event_at, period_end = excluded.period_end, paid_through = excluded.paid_through,
       lookup_seq = excluded.lookup_seq, unresolved = NULL,
       pending_plan = @pendingPlan, pending_since = CASE WHEN @pendingPlan IS NULL THEN NULL ELSE billing_subscriptions.pending_since END`,
  ).run({ id, owner: owner?.id ?? null, state, plan, at, periodEnd, paidThrough: paidThroughOf(state, remote.periodEnd), seq, pendingPlan });
  // Paid for, owner not known: kept, and asked about again by the daily job, until something says whose it is.
  if (!owner) return { outcome: 'ignored_unknown_workspace', workspaceId: null };

  if (remote.customerId && remote.customerId !== owner.billing_customer_id) db.prepare('UPDATE workspaces SET billing_customer_id = ? WHERE id = ?').run(remote.customerId, owner.id);
  const after = refreshEntitlement(db, owner.id, at, source, renewingBefore) ?? owner;
  if (gaveUp) {
    const detail = `upgrade to ${gaveUp} was requested, but subscription ${id} still shows ${plan} an hour later; it can be requested again`;
    logAudit(db, { workspaceId: owner.id, actor: { type: 'system', label: 'QuoteSign' }, action: 'billing.plan_changed', entityType: 'workspace', entityId: owner.id, detail, now: at });
    console.error(`[quotesign:billing] workspace ${owner.id}: ${detail}`);
  }
  let outcome: BillingOutcome;
  if (duplicateSubscriptions(db, after, at).some((s) => s.id === id)) outcome = 'duplicate_subscription';
  else if (after.billing_subscription_id !== id) outcome = 'recorded';
  else if (effectivePlan(after, at) === 'free') outcome = effectivePlan(owner, at) === 'free' ? 'recorded' : 'plan_revoked';
  else outcome = state === 'active' ? 'plan_granted' : state === 'canceling' ? 'cancel_scheduled' : 'access_until_period_end';
  return { outcome, workspaceId: owner.id };
}

/**
 * Asks Creem about one subscription and records the answer. Call it through `inspect`, or from inside
 * the subscription's turn.
 *
 * Throws `billing_failed` when Creem cannot be reached; nothing is changed then, except that the
 * attempt is noted. When Creem does not know the subscription, nothing is concluded either — not
 * that it is over, not that it never existed: the result is `pending` and it stays marked unresolved.
 */
async function inspectNow(db: Db, id: string, hint: string | null, env: Env, fetchImpl: typeof fetch, now: number | undefined, source: 'Creem' | Actor): Promise<Applied> {
  const at = now ?? Date.now();
  const seq = nextSeq(db);
  // Noted before asking, whatever comes of it: the daily job takes the ones it tried longest ago first.
  db.prepare('UPDATE billing_subscriptions SET checked_at = ? WHERE id = ?').run(at, id);
  db.prepare(`UPDATE billing_events SET attempted_at = ? WHERE subscription_id = ? AND outcome = 'pending'`).run(at, id);
  // Only events that are here before Creem is asked are answered by what it says now: one that arrives
  // while the answer is on its way may be about something that answer does not show yet.
  const waiting = db.prepare(`SELECT id FROM billing_events WHERE subscription_id = ? AND outcome = 'pending'`).all(id) as { id: string }[];
  const remote = await fetchSubscription(id, env, fetchImpl);
  return db
    .transaction((): Applied => {
      let applied: Applied;
      if (remote) applied = applySnapshot(db, id, remote, hint, env, seq, at, source);
      else {
        const known = getSubscription(db, id);
        if (known && seq > known.lookup_seq) db.prepare(`UPDATE billing_subscriptions SET unresolved = 'missing', lookup_seq = ? WHERE id = ?`).run(seq, id);
        applied = { outcome: 'pending', workspaceId: known?.workspace_id ?? null };
      }
      const settle =
        applied.outcome === 'pending'
          ? db.prepare(`UPDATE billing_events SET workspace_id = COALESCE(workspace_id, @workspace) WHERE id = @id AND outcome = 'pending'`)
          : db.prepare(`UPDATE billing_events SET outcome = @outcome, workspace_id = COALESCE(@workspace, workspace_id) WHERE id = @id AND outcome = 'pending'`);
      for (const event of waiting) settle.run({ id: event.id, outcome: applied.outcome, workspace: applied.workspaceId });
      return applied;
    })
    .immediate();
}

function inspect(db: Db, id: string, hint: string | null, env: Env, fetchImpl: typeof fetch, now: number | undefined, source: 'Creem' | Actor): Promise<Applied> {
  return inTurn(id, () => inspectNow(db, id, hint, env, fetchImpl, now, source));
}

/**
 * Handles one verified Creem webhook.
 *
 * An event is only a notice that something happened to a subscription. What the subscription is —
 * its status, product and paid period — is read from Creem's API at that moment, so the result does
 * not depend on the order events are delivered in, on events that are lost, or on old events that are
 * sent again (Creem gives a resent event a new id and time). Nothing in the event's own copy of the
 * subscription is trusted beyond which subscription and workspace it is about.
 *
 * QuoteSign never changes or cancels a subscription from here; it only records.
 *
 * The event is written down as `pending` before Creem is asked, so a purchase that is started
 * meanwhile knows about it, and it is completed only by a lookup that concluded something: a failed
 * or late attempt never overwrites that. Idempotent per event id, also for deliveries that overlap.
 * Returns `pending` (or throws `billing_failed`, when Creem cannot be reached) while nothing could be
 * concluded: the webhook is then answered with an error so that Creem delivers it again, and the
 * daily job and the next purchase attempt retry it as well.
 */
export async function handleBillingEvent(db: Db, event: CreemEvent, env: Env = process.env, fetchImpl: typeof fetch = fetch, now?: number): Promise<BillingOutcome> {
  const hint = hintOf(event);
  const subscriptionId = hint.subscriptionId;
  const workspaceId = subscriptionId ? (workspaceById(db, hint.workspaceId)?.id ?? getSubscription(db, subscriptionId)?.workspace_id ?? null) : null;
  const claimed =
    db
      .prepare(
        `INSERT INTO billing_events (id, event_type, workspace_id, outcome, payload, subscription_id, workspace_hint, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO NOTHING`,
      )
      .run(event.id, event.eventType, workspaceId, subscriptionId ? 'pending' : 'recorded', JSON.stringify(event).slice(0, 100_000), subscriptionId, hint.workspaceId, now ?? Date.now()).changes === 1;
  if (!subscriptionId) return claimed ? 'recorded' : 'duplicate';
  return inTurn(subscriptionId, async (): Promise<BillingOutcome> => {
    const prior = db.prepare('SELECT outcome FROM billing_events WHERE id = ?').get(event.id) as { outcome: string } | undefined;
    if (prior && !RETRYABLE.has(prior.outcome)) return 'duplicate';
    const applied = await inspectNow(db, subscriptionId, hint.workspaceId, env, fetchImpl, now, 'Creem');
    // (Events that were `pending` are completed with the lookup; this is for one that had been set aside and was delivered again.)
    if (applied.outcome !== 'pending') {
      db.prepare(`UPDATE billing_events SET outcome = ?, workspace_id = COALESCE(?, workspace_id) WHERE id = ? AND outcome IN (${RETRYABLE_SQL})`).run(applied.outcome, applied.workspaceId, event.id);
    }
    return applied.outcome;
  });
}

/**
 * Daily upkeep, read-only at Creem. Looked up again are:
 *  - subscriptions that events are still waiting for (Creem was unreachable, or did not know them yet);
 *  - subscriptions whose paid time is about to run out, or has, so a renewal whose webhook was lost
 *    still extends the plan (and one that quietly ended is recorded as such);
 *  - subscriptions with an upgrade that Creem has not shown yet;
 *  - subscriptions that are paid for but have no workspace yet.
 * Those tried longest ago come first and every attempt is noted, so ones that keep failing cannot
 * keep the others from their turn. One failure never holds up the rest.
 */
export async function runBillingMaintenance(db: Db, env: Env = process.env, fetchImpl: typeof fetch = fetch, now?: number, limit = 50): Promise<{ events: number; subscriptions: number }> {
  const done = { events: 0, subscriptions: 0 };
  if (!billingConfigured(env)) return done;
  const at = now ?? Date.now();
  const tried = new Set<string>();
  const ask = async (id: string): Promise<BillingOutcome | null> => {
    tried.add(id);
    try {
      return (await inspect(db, id, null, env, fetchImpl, now, 'Creem')).outcome;
    } catch (e) {
      if (!(e instanceof AppError)) console.error(`[quotesign:billing] could not look up subscription ${id}:`, e);
      return null;
    }
  };

  const waiting = db
    .prepare(
      `SELECT subscription_id AS id FROM billing_events
        WHERE outcome = 'pending' AND subscription_id IS NOT NULL AND created_at > ?
        GROUP BY subscription_id ORDER BY MIN(COALESCE(attempted_at, 0)), MIN(created_at), subscription_id LIMIT ?`,
    )
    .all(at - PENDING_EVENT_MS, limit) as { id: string }[];
  const stillWaiting = db.prepare(`SELECT COUNT(*) AS n FROM billing_events WHERE subscription_id = ? AND outcome = 'pending'`);
  for (const { id } of waiting) {
    const before = (stillWaiting.get(id) as { n: number }).n;
    await ask(id);
    done.events += before - (stillWaiting.get(id) as { n: number }).n;
  }

  const due = db
    .prepare(
      `SELECT id FROM billing_subscriptions
        WHERE (state <> 'canceled' OR pending_plan IS NOT NULL)
          AND (workspace_id IS NULL OR pending_plan IS NOT NULL OR paid_through IS NULL OR paid_through <= ?)
          AND (pending_plan IS NOT NULL OR COALESCE(checked_at, 0) <= ?)
        ORDER BY COALESCE(checked_at, 0), id LIMIT ?`,
    )
    .all(at + 2 * DAY_MS, at - DAY_MS / 2, limit) as { id: string }[];
  for (const { id } of due) {
    if (tried.has(id)) continue;
    const outcome = await ask(id);
    if (outcome !== null && outcome !== 'pending') done.subscriptions += 1;
  }
  return done;
}

/** True while the workspace is on a subscription that gives it a plan and has not been cancelled outright: one that can be upgraded in place. */
export function hasLiveSubscription(ws: WorkspaceRow, now: number = Date.now()): boolean {
  return Boolean(ws.billing_subscription_id) && effectivePlan(ws, now) !== 'free' && (ws.plan_status === 'active' || ws.plan_status === 'canceling');
}

/**
 * For the billing page. While an upgrade is waiting to be confirmed, Creem is asked again when the
 * page is opened (at most every 30 seconds), so the customer does not wait for a webhook or the
 * daily job. Returns the workspace as it is afterwards and the plan still being waited for, if any.
 */
export async function confirmPendingUpgrade(db: Db, ws: WorkspaceRow, env: Env = process.env, fetchImpl: typeof fetch = fetch, now?: number): Promise<{ workspace: WorkspaceRow; pendingPlan: PaidPlan | null }> {
  const sub = getSubscription(db, ws.billing_subscription_id);
  if (!sub?.pending_plan) return { workspace: ws, pendingPlan: null };
  if (billingConfigured(env) && (sub.checked_at ?? 0) <= (now ?? Date.now()) - 30_000) {
    try {
      await inspect(db, sub.id, null, env, fetchImpl, now, 'Creem');
    } catch (e) {
      if (!(e instanceof AppError)) throw e;
    }
  }
  return { workspace: workspaceById(db, ws.id) ?? ws, pendingPlan: getSubscription(db, sub.id)?.pending_plan ?? null };
}

/**
 * `pending`: Creem was asked for the upgrade, but its record does not show the new plan yet.
 * `reconciled`: the workspace turned out to have a running subscription that already covers the request.
 */
export type PlanChange = { kind: 'checkout'; url: string } | { kind: 'upgraded'; plan: PaidPlan } | { kind: 'pending' } | { kind: 'reconciled'; plan: PaidPlan };

/**
 * Brings the records of a workspace that has no usable plan up to date before anything is sold to it.
 * Creem is asked about every subscription of the workspace that is not known to be over, and about
 * every subscription an event that names the workspace is still waiting for — including an event
 * whose own lookup is under way at this moment. `unresolved`: at least one of them could not be
 * settled (Creem does not know it, or its product is not configured).
 * Throws `billing_failed`, so that nothing is sold, while Creem cannot be reached, and
 * `billing_unresolved` when there are more than can be checked in one go.
 */
async function reconcile(db: Db, workspace: WorkspaceRow, source: Actor, env: Env, fetchImpl: typeof fetch, now: number | undefined): Promise<{ workspace: WorkspaceRow; unresolved: boolean }> {
  const ids = db
    .prepare(
      `SELECT id FROM billing_subscriptions WHERE workspace_id = @ws AND (state <> 'canceled' OR pending_plan IS NOT NULL)
       UNION
       SELECT subscription_id FROM billing_events
        WHERE outcome = 'pending' AND subscription_id IS NOT NULL AND created_at > @since
          AND (workspace_id = @ws OR workspace_hint = @ws OR subscription_id IN (SELECT id FROM billing_subscriptions WHERE workspace_id = @ws))
       LIMIT @limit`,
    )
    .all({ ws: workspace.id, since: (now ?? Date.now()) - PENDING_EVENT_MS, limit: RECONCILE_LIMIT + 1 }) as { id: string }[];
  if (ids.length > RECONCILE_LIMIT) throw new AppError('billing_unresolved');
  let unresolved = false;
  for (const { id } of ids) {
    if ((await inspect(db, id, null, env, fetchImpl, now, source)).outcome === 'pending') unresolved = true;
  }
  return { workspace: workspaceById(db, workspace.id) ?? workspace, unresolved };
}

/**
 * Starts a purchase of `plan` for a workspace.
 *  - On a running subscription → that same subscription is upgraded in place, so the customer never
 *    has two. That an upgrade was asked for is recorded before Creem is called, and what the plan is
 *    afterwards is read back from Creem; until it shows, the result is `pending` and Creem is not
 *    asked for the same upgrade twice.
 *  - Otherwise the workspace's records are brought up to date first (see `reconcile`):
 *      · a subscription is running after all (its webhook was lost, or is being handled right now)
 *        → the plan is restored, nothing is sold;
 *      · something could not be settled → nothing is sold (`billing_unresolved`);
 *      · a subscription is neither running nor over — overdue with the payment being retried,
 *        paused — → nothing is sold (`billing_recover`): it could start charging again next to a new
 *        one. The customer settles or cancels it in the customer portal. QuoteSign cancels nothing;
 *      · none of that → a new Creem checkout (the plan is granted later, by webhook).
 * Downgrades and cancellations go through the customer portal.
 */
export async function startPlanChange(
  db: Db,
  initial: WorkspaceRow,
  actor: Actor & { email: string },
  plan: PaidPlan,
  env: Env = process.env,
  fetchImpl: typeof fetch = fetch,
  now?: number,
): Promise<PlanChange> {
  const clock = () => now ?? Date.now();
  let workspace = initial;
  let restored = false;
  if (!hasLiveSubscription(workspace, clock())) {
    const checked = await reconcile(db, workspace, actor, env, fetchImpl, now);
    workspace = checked.workspace;
    restored = hasLiveSubscription(workspace, clock());
    if (!restored) {
      if (checked.unresolved) throw new AppError('billing_unresolved');
      // A subscription that is ending by itself (`canceling`) will not charge again; anything else that is not over might.
      if (subscriptionsOf(db, workspace.id).some((s) => s.state !== 'canceled' && s.state !== 'canceling')) throw new AppError('billing_recover');
      return { kind: 'checkout', url: await createCheckout({ plan, workspaceId: workspace.id, email: actor.email }, env, fetchImpl) };
    }
  }
  const current = effectivePlan(workspace, clock());
  if (RANK[plan] <= RANK[current]) {
    if (restored && current !== 'free') return { kind: 'reconciled', plan: current };
    throw new AppError('invalid_state');
  }
  const subscriptionId = workspace.billing_subscription_id!;
  // The request, Creem's answer and the reading back are one turn: nothing else is recorded for the subscription in between.
  return inTurn(subscriptionId, async (): Promise<PlanChange> => {
    const readBack = async () => {
      try {
        await inspectNow(db, subscriptionId, null, env, fetchImpl, now, actor);
      } catch (e) {
        if (!(e instanceof AppError)) throw e;
      }
    };
    const planNow = () => effectivePlan(workspaceById(db, workspace.id) ?? workspace, clock());
    const result = (): PlanChange => (planNow() === plan ? { kind: 'upgraded', plan } : { kind: 'pending' });
    if (getSubscription(db, subscriptionId)?.pending_plan) {
      await readBack();
      if (getSubscription(db, subscriptionId)?.pending_plan || RANK[planNow()] >= RANK[plan]) return result();
    }
    db.prepare('UPDATE billing_subscriptions SET pending_plan = ?, pending_since = ? WHERE id = ?').run(plan, clock(), subscriptionId);
    try {
      await upgradeSubscription({ subscriptionId, plan }, env, fetchImpl);
    } catch (e) {
      // Creem said no: nothing is waiting to be confirmed. Any other failure leaves open whether it went through.
      if (e instanceof CreemRejected) db.prepare('UPDATE billing_subscriptions SET pending_plan = NULL, pending_since = NULL WHERE id = ?').run(subscriptionId);
      throw e;
    }
    await readBack();
    return result();
  });
}
