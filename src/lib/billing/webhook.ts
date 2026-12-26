import type { Db } from '../db';
import { logAudit } from '../audit';
import { billingConfigured, createCheckout, creemApiBase, CreemRejected, fetchSubscription, planForProduct, productForPlan, upgradeSubscription, type PaidPlan, type RemoteSubscription } from './creem';
import { duplicateSubscriptions, entitles, getSubscription, refreshEntitlement, renewingSubscriptions, subscriptionsOf, type SubscriptionState } from './entitlement';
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
/** The daily job retries events that could not be acted on for this long. (A purchase looks at them however old they are.) */
const PENDING_EVENT_MS = 30 * DAY_MS;
/** An upgrade Creem was asked for counts as "being confirmed" for this long; after that the owner may ask again. */
export const PENDING_UPGRADE_MS = 60 * 60 * 1000;
/** A purchase is never decided on a partial look at a workspace's subscriptions: beyond this many, it is refused. */
export const RECONCILE_LIMIT = 25;
/** A checkout that was opened for a workspace and plan is handed out again for this long instead of opening another one. */
export const CHECKOUT_REUSE_MS = 10 * 60 * 1000;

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

/** The workspaces that the verified events about a subscription name (`metadata.workspace_id`), as stored when they arrived. */
function hintedWorkspaces(db: Db, id: string): string[] {
  return (db.prepare('SELECT DISTINCT workspace_hint AS w FROM billing_events WHERE subscription_id = ? AND workspace_hint IS NOT NULL LIMIT 5').all(id) as { w: string }[]).map((row) => row.w);
}

/**
 * The workspace a subscription was sold to. Only ever what its checkout wrote on it
 * (`metadata.workspace_id`): Creem's own record first, else what the verified events about the
 * subscription said, when they all say the same. Nothing is guessed from who the customer is — a
 * customer may pay for several workspaces — and a workspace that is named but does not exist is no
 * owner at all.
 */
function namedOwner(db: Db, id: string, remote: RemoteSubscription): WorkspaceRow | null {
  if (remote.workspaceId) return workspaceById(db, remote.workspaceId);
  const said = hintedWorkspaces(db, id);
  return said.length === 1 ? workspaceById(db, said[0]!) : null;
}

/**
 * A workspace other than `ownerId` that Creem's record, or a verified event, attributes the
 * subscription to. When there is one, whose subscription it is cannot be told from the records: it
 * stays where it is, and nothing more is sold to any workspace involved until an operator has decided.
 */
function otherClaimant(db: Db, id: string, remote: RemoteSubscription, ownerId: string | null): string | null {
  const named = [...(remote.workspaceId ? [remote.workspaceId] : []), ...hintedWorkspaces(db, id)].filter((w) => w !== ownerId);
  // Without an owner, one name is simply the owner-to-be; two are a contradiction.
  if (!ownerId && new Set(named).size < 2) return null;
  return named.find((w) => workspaceById(db, w) !== null) ?? null;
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
function paidThroughOf(state: SubscriptionState, periodEnd: number | null): number | null {
  if (periodEnd === null) return null;
  if (state === 'active') return periodEnd + RENEWAL_GRACE_MS;
  return state === 'canceling' || state === 'canceled' ? periodEnd : null;
}

const RANK = { free: 0, pro: 1, business: 2 } as const;

/** Who an entry in the audit log is attributed to: Creem, or a user — but a user only in their own workspace's log. */
type Source = 'Creem' | { actor: Actor; workspaceId: string };

// ── One thing at a time ──────────────────────────────────────────────────────────────────────────

const turns = new Map<string, Promise<unknown>>();

/**
 * Runs `task` when everything queued earlier under the same key has finished. Keys are
 * `subscription:<id>` — a lookup at Creem and the recording of its answer are one turn, so an answer
 * is never recorded after a newer one — and `workspace:<id>` for purchases, so two purchases for one
 * workspace are decided one after the other. A purchase takes subscription turns while it holds its
 * workspace's; nothing takes them the other way round.
 * (This holds within one server process, which is how QuoteSign is run; `lookup_seq` below keeps a
 * second process from putting an older answer over a newer one.)
 */
function inTurn<T>(key: string, task: () => Promise<T>): Promise<T> {
  const run = (turns.get(key) ?? Promise.resolve()).then(task);
  const settled = run.then(
    () => undefined,
    () => undefined,
  );
  turns.set(key, settled);
  void settled.then(() => {
    if (turns.get(key) === settled) turns.delete(key);
  });
  return run;
}

function inSubscriptionTurn<T>(subscriptionId: string, task: () => Promise<T>): Promise<T> {
  return inTurn(`subscription:${subscriptionId}`, task);
}

/**
 * A number that only grows, taken right before Creem is asked: the order of answers, independent of
 * any clock. An operator's decision takes one too, so an answer that was asked for before the
 * decision does not undo it.
 */
export function nextSeq(db: Db): number {
  const row = db.prepare(`INSERT INTO app_meta (key, value) VALUES ('billing_lookup_seq', '1') ON CONFLICT(key) DO UPDATE SET value = CAST(value AS INTEGER) + 1 RETURNING value`).get() as { value: string | number };
  return Number(row.value);
}

interface Applied {
  outcome: BillingOutcome;
  workspaceId: string | null;
}

/** Records what Creem says about a subscription and works out its workspace's plan again. Must run inside a transaction. */
function applySnapshot(db: Db, id: string, remote: RemoteSubscription, env: Env, seq: number, at: number, source: Source): Applied {
  const known = getSubscription(db, id);
  const plan = planForProduct(remote.productId, env);
  const state = stateOf(remote.status);
  // What an operator closed as over stays as it was closed for as long as Creem shows it cancelled: whose
  // it is, and at most what it gave. Only a subscription that Creem shows running is open again.
  const closedOver = known !== null && known.closed_at !== null && state === 'canceled';
  // A subscription belongs to the workspace it was first bound to, until an operator says otherwise.
  const owner = known?.workspace_id ? workspaceById(db, known.workspace_id) : closedOver ? null : namedOwner(db, id, remote);
  const by: 'Creem' | Actor = typeof source === 'string' || owner?.id !== source.workspaceId ? 'Creem' : source.actor;
  const stale = known !== null && seq <= known.lookup_seq;
  // Too late to say what the subscription is. If the newer answer settled nothing either, this one is not the last word.
  const late = (): Applied => ({ outcome: known?.unresolved === 'missing' || known?.unresolved === 'product' ? 'pending' : 'ignored_out_of_order', workspaceId: owner?.id ?? null });

  if (!plan) {
    // Some other product of the Creem account: none of QuoteSign's business. (A row without plan or owner is
    // only the mark an operator left when closing notices about it.)
    if ((!known || (known.plan === null && known.workspace_id === null)) && !owner) return { outcome: 'ignored_unknown_product', workspaceId: null };
    if (stale) return late();
    if (known && state === 'canceled') {
      // Over, whatever it was sold as last: it gives what it was known to give, no longer than Creem says.
      const renewingBefore = owner ? renewingSubscriptions(db, owner.id, at) : undefined;
      const stated = Number.isFinite(remote.periodEnd) ? remote.periodEnd : null;
      const paidThrough = known.paid_through === null || stated === null ? known.paid_through : Math.min(known.paid_through, stated);
      // An operator confirmed the owner and what it is worth was to be read from Creem: that cannot be done while
      // the product is not a configured plan. As long as Creem says there is paid time on it, it is asked again.
      const stillOwed = known.needs_recheck === 1 && (stated ?? known.period_end ?? 0) > at;
      if (stillOwed) console.error(`[quotesign:billing] subscription ${id} is cancelled on product ${remote.productId ?? '?'}, which is not a configured plan; what it still gives cannot be worked out — check CREEM_PRODUCT_PRO / CREEM_PRODUCT_BUSINESS, or close it with npm run billing:resolve`);
      // (Whose it is stays in dispute if it was: the time left on it still goes to somebody.)
      db.prepare(
        `UPDATE billing_subscriptions
            SET state = 'canceled', period_end = COALESCE(?, period_end), paid_through = ?, event_at = ?, lookup_seq = ?, needs_recheck = ?,
                unresolved = CASE WHEN disputed_workspace_id IS NOT NULL THEN 'owner' END, pending_plan = NULL, pending_since = NULL
          WHERE id = ?`,
      ).run(stated, paidThrough, at, seq, stillOwed ? 1 : 0, id);
      if (owner) refreshEntitlement(db, owner.id, at, by, renewingBefore);
      return { outcome: 'recorded', workspaceId: owner?.id ?? null };
    }
    // One of QuoteSign's subscriptions on a product that is not CREEM_PRODUCT_PRO / _BUSINESS: most likely
    // the configuration is wrong. Nothing is concluded, and it is asked again once that is corrected.
    console.error(`[quotesign:billing] subscription ${id} of workspace ${owner?.id ?? '?'} is on product ${remote.productId ?? '?'}, which is not a configured plan; check CREEM_PRODUCT_PRO / CREEM_PRODUCT_BUSINESS`);
    if (known) db.prepare(`UPDATE billing_subscriptions SET unresolved = 'product', lookup_seq = ? WHERE id = ?`).run(seq, id);
    return { outcome: 'pending', workspaceId: owner?.id ?? null };
  }

  if (stale) {
    // …but whose it is does not go out of date — unless an operator has closed it since the question was asked.
    if (owner && !known.workspace_id && known.closed_at === null) {
      db.prepare('UPDATE billing_subscriptions SET workspace_id = ? WHERE id = ? AND workspace_id IS NULL').run(owner.id, id);
      refreshEntitlement(db, owner.id, at, by, renewingSubscriptions(db, owner.id, at));
    }
    return late();
  }

  // A renewing subscription whose answer leaves out the period keeps the one Creem stated before.
  const periodEnd = Number.isFinite(remote.periodEnd) ? remote.periodEnd : state === 'active' ? (known?.period_end ?? null) : null;
  const renewingBefore = owner ? renewingSubscriptions(db, owner.id, at) : undefined;
  // A dispute, once there is one, lasts until the records positively agree again or an operator has
  // decided: an answer that merely leaves the workspace out settles nothing.
  const standing = remote.workspaceId === null && known?.disputed_workspace_id ? (workspaceById(db, known.disputed_workspace_id)?.id ?? null) : null;
  // An operator's word ends it for good: the owner they confirmed, or — for as long as it stays over — that it is over.
  const decided = Boolean(known?.owner_confirmed_at) || closedOver;
  const claimant = decided ? null : (otherClaimant(db, id, remote, owner?.id ?? null) ?? standing);
  // While it is in dispute, a subscription gives the workspace that has it no more than it did before:
  // not a higher plan, not more time. (`period_end` is still what Creem states, so the dispute is known to
  // matter for as long as somebody has paid time on it.) What Creem says in full is recorded once the dispute is over.
  // The same goes for a subscription an operator closed as over (a mark left for one that was never on record gives nothing).
  const held = known !== null && ((claimant !== null && owner !== null) || closedOver);
  const granted = held && known.plan !== null && RANK[known.plan] < RANK[plan] ? known.plan : plan;
  const stated = paidThroughOf(state, periodEnd);
  const paidThrough = !held ? stated : known.plan === null || known.paid_through === null || stated === null ? null : Math.min(known.paid_through, stated);
  // An upgrade that was asked for is confirmed once Creem shows that plan (or a better one) with time
  // paid on it, and given up on after an hour.
  let pendingPlan = known?.pending_plan ?? null;
  let gaveUp: string | null = null;
  if (pendingPlan && RANK[granted] >= RANK[pendingPlan] && paidThrough !== null && paidThrough > at) pendingPlan = null;
  else if (pendingPlan && at - (known?.pending_since ?? 0) >= PENDING_UPGRADE_MS) {
    gaveUp = pendingPlan;
    pendingPlan = null;
  }
  db.prepare(
    `INSERT INTO billing_subscriptions (id, workspace_id, state, plan, event_at, period_end, paid_through, created_at, lookup_seq, checked_at, unresolved, disputed_workspace_id)
     VALUES (@id, @owner, @state, @plan, @at, @periodEnd, @paidThrough, @at, @seq, @at, @unresolved, @claimant)
     ON CONFLICT(id) DO UPDATE SET
       workspace_id = COALESCE(billing_subscriptions.workspace_id, excluded.workspace_id),
       state = excluded.state, plan = excluded.plan, event_at = excluded.event_at, period_end = excluded.period_end, paid_through = excluded.paid_through,
       lookup_seq = excluded.lookup_seq, unresolved = excluded.unresolved, disputed_workspace_id = excluded.disputed_workspace_id,
       closed_at = CASE WHEN excluded.state = 'canceled' THEN billing_subscriptions.closed_at END, needs_recheck = 0,
       pending_plan = @pendingPlan, pending_since = CASE WHEN @pendingPlan IS NULL THEN NULL ELSE billing_subscriptions.pending_since END`,
  ).run({ id, owner: owner?.id ?? null, state, plan: granted, at, periodEnd, paidThrough, seq, pendingPlan, unresolved: claimant ? 'owner' : null, claimant });
  // The checkout for this plan that was open for the workspace has done its work.
  if (owner && (!known || known.plan === null || known.workspace_id === null)) db.prepare('DELETE FROM billing_checkouts WHERE workspace_id = ? AND plan = ?').run(owner.id, plan);
  if (claimant && !known?.disputed_workspace_id) {
    console.error(`[quotesign:billing] subscription ${id} is attributed to more than one workspace (${owner?.id ?? 'no owner yet'}, ${claimant}); nothing more is sold to them until an operator has decided (npm run billing:resolve)`);
    if (owner) {
      const detail = `subscription ${id}: the payment records also attribute it to another workspace; plan changes are on hold until support has checked it`;
      logAudit(db, { workspaceId: owner.id, actor: { type: 'system', label: 'QuoteSign' }, action: 'billing.plan_changed', entityType: 'workspace', entityId: owner.id, detail, now: at });
    }
  }
  // Paid for, owner not known: kept, and asked about again by the daily job, until something says whose it is.
  if (!owner) return { outcome: 'ignored_unknown_workspace', workspaceId: null };

  if (remote.customerId && remote.customerId !== owner.billing_customer_id) db.prepare('UPDATE workspaces SET billing_customer_id = ? WHERE id = ?').run(remote.customerId, owner.id);
  const after = refreshEntitlement(db, owner.id, at, by, renewingBefore) ?? owner;
  if (gaveUp) {
    const detail = `upgrade to ${gaveUp} was requested, but an hour later subscription ${id} shows ${granted} (${state}); it can be requested again`;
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
async function inspectNow(db: Db, id: string, env: Env, fetchImpl: typeof fetch, now: number | undefined, source: Source): Promise<Applied> {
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
      if (remote) applied = applySnapshot(db, id, remote, env, seq, at, source);
      else {
        const known = getSubscription(db, id);
        if (known && seq > known.lookup_seq) db.prepare(`UPDATE billing_subscriptions SET unresolved = 'missing', lookup_seq = ? WHERE id = ?`).run(seq, id);
        applied = { outcome: 'pending', workspaceId: known?.workspace_id ?? null };
      }
      const settle =
        applied.outcome === 'pending'
          ? db.prepare(`UPDATE billing_events SET workspace_id = COALESCE(workspace_id, @workspace) WHERE id = @id AND outcome = 'pending'`)
          : db.prepare(`UPDATE billing_events SET outcome = @outcome, workspace_id = COALESCE(@workspace, workspace_id) WHERE id = @id AND outcome = 'pending'`);
      for (const event of waiting) settle.run(applied.outcome === 'pending' ? { id: event.id, workspace: applied.workspaceId } : { id: event.id, outcome: applied.outcome, workspace: applied.workspaceId });
      return applied;
    })
    .immediate();
}

function inspect(db: Db, id: string, env: Env, fetchImpl: typeof fetch, now: number | undefined, source: Source): Promise<Applied> {
  return inSubscriptionTurn(id, () => inspectNow(db, id, env, fetchImpl, now, source));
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
  const onRecord = getSubscription(db, subscriptionId);
  // Whom the event concerns: the owner an operator confirmed, else the workspace it names, else the owner on record.
  const workspaceId = !subscriptionId ? null : onRecord?.owner_confirmed_at ? onRecord.workspace_id : (workspaceById(db, hint.workspaceId)?.id ?? onRecord?.workspace_id ?? null);
  const claimed =
    db
      .prepare(
        `INSERT INTO billing_events (id, event_type, workspace_id, outcome, payload, subscription_id, workspace_hint, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO NOTHING`,
      )
      .run(event.id, event.eventType, workspaceId, subscriptionId ? 'pending' : 'recorded', JSON.stringify(event).slice(0, 100_000), subscriptionId, hint.workspaceId, now ?? Date.now()).changes === 1;
  if (!subscriptionId) return claimed ? 'recorded' : 'duplicate';
  if (!claimed) {
    // An event kept by an earlier version may lack what a retry needs; this delivery has it in full.
    db.prepare(
      `UPDATE billing_events SET subscription_id = COALESCE(subscription_id, ?), workspace_hint = COALESCE(workspace_hint, ?), workspace_id = COALESCE(workspace_id, ?)
        WHERE id = ? AND outcome IN (${RETRYABLE_SQL})`,
    ).run(subscriptionId, hint.workspaceId, workspaceId, event.id);
  }
  return inSubscriptionTurn(subscriptionId, async (): Promise<BillingOutcome> => {
    const prior =db.prepare('SELECT outcome FROM billing_events WHERE id = ?').get(event.id) as { outcome: string } | undefined;
    if (prior && !RETRYABLE.has(prior.outcome)) return 'duplicate';
    const applied = await inspectNow(db, subscriptionId, env, fetchImpl, now, 'Creem');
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
 *  - subscriptions that are paid for but have no workspace yet, also cancelled ones with time left;
 *  - subscriptions whose owner an operator has confirmed, until Creem has been asked successfully what
 *    they are now (while one is in dispute, less than Creem says may be on record).
 * Those tried longest ago come first and every attempt is noted, so ones that keep failing cannot
 * keep the others from their turn. One failure never holds up the rest.
 */
export async function runBillingMaintenance(db: Db, env: Env = process.env, fetchImpl: typeof fetch = fetch, now?: number, limit = 50): Promise<{ events: number; subscriptions: number }> {
  const done = { events: 0, subscriptions: 0 };
  const at = now ?? Date.now();
  // Checkouts that are no longer handed out are not kept.
  db.prepare('DELETE FROM billing_checkouts WHERE created_at <= ?').run(at - CHECKOUT_REUSE_MS);
  if (!billingConfigured(env)) return done;
  const tried = new Set<string>();
  const ask = async (id: string): Promise<BillingOutcome | null> => {
    tried.add(id);
    try {
      return (await inspect(db, id, env, fetchImpl, now, 'Creem')).outcome;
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
        WHERE (needs_recheck = 1
               OR ((state <> 'canceled' OR pending_plan IS NOT NULL OR (workspace_id IS NULL AND paid_through > @now AND closed_at IS NULL))
                   AND (workspace_id IS NULL OR pending_plan IS NOT NULL OR paid_through IS NULL OR paid_through <= @soon)))
          AND (pending_plan IS NOT NULL OR COALESCE(checked_at, 0) <= @rested)
        ORDER BY COALESCE(checked_at, 0), id LIMIT @limit`,
    )
    .all({ now: at, soon: at + 2 * DAY_MS, rested: at - DAY_MS / 2, limit }) as { id: string }[];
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
 * For the billing page. While an upgrade of any of the workspace's subscriptions is waiting to be
 * confirmed, Creem is asked again when the page is opened (at most every 30 seconds, however many
 * times it is opened at once), so the customer does not wait for a webhook or the daily job.
 * Returns the workspace as it is afterwards and the plan still being waited for, if any.
 */
export async function confirmPendingUpgrade(db: Db, ws: WorkspaceRow, env: Env = process.env, fetchImpl: typeof fetch = fetch, now?: number): Promise<{ workspace: WorkspaceRow; pendingPlan: PaidPlan | null }> {
  const waiting = () => subscriptionsOf(db, ws.id).filter((s) => s.pending_plan !== null);
  if (billingConfigured(env)) {
    for (const { id } of waiting()) {
      await inSubscriptionTurn(id, async () => {
        // Looked at again here: someone else in the queue may just have asked.
        const sub = getSubscription(db, id);
        if (!sub?.pending_plan || (sub.checked_at ?? 0) > (now ?? Date.now()) - 30_000) return;
        try {
          await inspectNow(db, id, env, fetchImpl, now, 'Creem');
        } catch (e) {
          if (!(e instanceof AppError)) throw e;
        }
      });
    }
  }
  return { workspace: workspaceById(db, ws.id) ?? ws, pendingPlan: waiting()[0]?.pending_plan ?? null };
}

/**
 * `pending`: Creem was asked for an upgrade whose result its record does not show yet.
 * `reconciled`: the workspace turned out to have a running subscription that already covers the request.
 */
export type PlanChange = { kind: 'checkout'; url: string } | { kind: 'upgraded'; plan: PaidPlan } | { kind: 'pending' } | { kind: 'reconciled'; plan: PaidPlan };

/**
 * Payment notices still waiting that concern workspace @ws (`e` is the event, `s` its subscription's
 * row, if any): those that name it or were attributed to it, and those about its subscriptions. Once
 * an operator has confirmed whose a subscription is, its notices concern that workspace only,
 * whatever they name.
 */
const WAITING_FOR = `
  e.outcome = 'pending' AND e.subscription_id IS NOT NULL
  AND CASE WHEN s.owner_confirmed_at IS NOT NULL THEN s.workspace_id = @ws
           ELSE (e.workspace_id = @ws OR e.workspace_hint = @ws OR COALESCE(s.workspace_id = @ws, 0)) END`;
/** Whether a subscription still gives something to somebody or may charge: not cancelled, or cancelled with time left on it according to Creem. */
const MATTERS = `(s.state <> 'canceled' OR MAX(COALESCE(s.paid_through, 0), COALESCE(s.period_end, 0)) > @now)`;
/**
 * Subscriptions of other workspaces, or of none, that the records also attribute to @ws — unless an
 * operator has confirmed the owner or closed the subscription as over.
 */
const ALSO_ATTRIBUTED = `
  s.owner_confirmed_at IS NULL AND s.closed_at IS NULL AND (s.workspace_id IS NULL OR s.workspace_id <> @ws) AND ${MATTERS}
  AND (s.disputed_workspace_id = @ws OR EXISTS (SELECT 1 FROM billing_events h WHERE h.subscription_id = s.id AND h.workspace_hint = @ws))`;

/** Subscriptions Creem has to be asked about before anything is sold to a workspace. */
const OPEN_ITEMS = `
  SELECT s.id FROM billing_subscriptions s
   WHERE s.workspace_id = @ws AND (s.state <> 'canceled' OR s.pending_plan IS NOT NULL OR s.needs_recheck = 1 OR (s.disputed_workspace_id IS NOT NULL AND ${MATTERS}))
  UNION
  SELECT s.id FROM billing_subscriptions s WHERE ${ALSO_ATTRIBUTED}
  UNION
  SELECT e.subscription_id FROM billing_events e LEFT JOIN billing_subscriptions s ON s.id = e.subscription_id WHERE ${WAITING_FOR}`;

/** Ids of all subscriptions a purchase for the workspace would ask Creem about. */
export function subscriptionsToCheck(db: Db, workspaceId: string, now: number = Date.now()): string[] {
  return (db.prepare(`${OPEN_ITEMS} ORDER BY 1`).all({ ws: workspaceId, now }) as { id: string }[]).map((row) => row.id);
}

/**
 * Whether something about the workspace's payments is not settled: a notice still waiting, a
 * subscription Creem could not say anything conclusive about, or one that the records attribute to
 * this workspace and to another (also a cancelled one, for as long as it has paid time left), or one
 * whose owner an operator confirmed and that Creem has not been asked about since.
 * Reads the database only.
 */
export function hasUnsettledBilling(db: Db, workspaceId: string, now: number = Date.now()): boolean {
  const row = db
    .prepare(
      `SELECT 1 AS n FROM billing_events e LEFT JOIN billing_subscriptions s ON s.id = e.subscription_id WHERE ${WAITING_FOR}
       UNION ALL
       SELECT 1 FROM billing_subscriptions s
        WHERE s.workspace_id = @ws
          AND ((s.state <> 'canceled' AND s.unresolved IS NOT NULL) OR s.needs_recheck = 1 OR (s.disputed_workspace_id IS NOT NULL AND ${MATTERS}))
       UNION ALL
       SELECT 1 FROM billing_subscriptions s WHERE ${ALSO_ATTRIBUTED}
       LIMIT 1`,
    )
    .get({ ws: workspaceId, now });
  return row !== undefined;
}

/**
 * Brings the records of a workspace up to date before anything is sold to it. Creem is asked about
 * every subscription of the workspace that is not known to be over, about every subscription a
 * payment notice that names the workspace is still waiting for — however old, and including one
 * whose own lookup is under way at this moment — and about every subscription the records also
 * attribute to it. Whatever arrives while that is going on is looked at as well.
 * Throws `billing_failed`, so that nothing is sold, while Creem cannot be reached, and
 * `billing_unresolved` when there is more than can be checked in one go.
 */
async function bringUpToDate(db: Db, workspaceId: string, source: Source, env: Env, fetchImpl: typeof fetch, now: number | undefined): Promise<void> {
  const open = db.prepare(`${OPEN_ITEMS} LIMIT @limit`);
  const newestEvent = db.prepare('SELECT COALESCE(MAX(rowid), 0) AS n FROM billing_events WHERE subscription_id = ?');
  /** Per subscription: the newest event about it that was there when Creem was last asked. */
  const asked = new Map<string, number>();
  for (let pass = 0; ; pass += 1) {
    const ids = (open.all({ ws: workspaceId, now: now ?? Date.now(), limit: RECONCILE_LIMIT + 1 }) as { id: string }[]).map((row) => row.id);
    if (ids.length > RECONCILE_LIMIT) throw new AppError('billing_unresolved');
    const todo = ids.filter((id) => !asked.has(id) || (newestEvent.get(id) as { n: number }).n > asked.get(id)!);
    if (todo.length === 0) return;
    // Things keep arriving: not the moment to sell anything.
    if (pass === 3) throw new AppError('billing_unresolved');
    for (const id of todo) {
      asked.set(id, (newestEvent.get(id) as { n: number }).n);
      await inspect(db, id, env, fetchImpl, now, source);
    }
  }
}

/**
 * Starts a purchase of `plan` for a workspace. Purchases for one workspace are decided one at a time.
 *
 * First the workspace's records are brought up to date (see `bringUpToDate`) — also when it is on a
 * running plan. Then, from what is on record at that moment:
 *  - something about its payments is not settled (a notice still waiting, a subscription Creem does
 *    not know or that is on a product that is not configured, one that is attributed to two
 *    workspaces) → nothing is sold (`billing_unresolved`);
 *  - an upgrade of any of its subscriptions is waiting to be confirmed → `pending`, and Creem is not
 *    asked for anything;
 *  - a subscription is running and covers the request (its webhook was lost, or it was upgraded in
 *    another tab) → the plan is restored, nothing is sold;
 *  - a subscription is running on a lower plan → that same subscription is upgraded in place, so the
 *    customer never has two. That an upgrade was asked for is recorded before Creem is called, and
 *    what the plan is afterwards is read back from Creem;
 *  - a subscription is neither running nor over — overdue with the payment being retried, paused —
 *    → nothing is sold (`billing_recover`): it could start charging again next to a new one. The
 *    customer settles or cancels it in the customer portal. QuoteSign cancels nothing;
 *  - none of that → a new Creem checkout (the plan is granted later, by webhook).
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
  // Before anything is written down or asked: can a purchase be carried out at all?
  if (!billingConfigured(env) || !productForPlan(plan, env)) throw new AppError('billing_not_configured');
  const clock = () => now ?? Date.now();
  const had = hasLiveSubscription(initial, clock()) ? effectivePlan(initial, clock()) : 'free';
  if (RANK[plan] <= RANK[had]) throw new AppError('invalid_state');
  const source: Source = { actor, workspaceId: initial.id };

  return inTurn(`workspace:${initial.id}`, async (): Promise<PlanChange> => {
    await bringUpToDate(db, initial.id, source, env, fetchImpl, now);

    // From here to the request to Creem nothing is awaited but the subscription's own turn.
    const covered = (workspace: WorkspaceRow): PlanChange | null => {
      const current = effectivePlan(workspace, clock());
      if (!hasLiveSubscription(workspace, clock()) || current === 'free' || RANK[plan] > RANK[current]) return null;
      return had !== 'free' && current === plan ? { kind: 'upgraded', plan } : { kind: 'reconciled', plan: current };
    };
    /** What the records say right now: an answer for the customer, or what may be asked of Creem. Reads the database only. */
    const standing = (): PlanChange | { kind: 'sell' } | { kind: 'upgrade'; workspace: WorkspaceRow } => {
      if (hasUnsettledBilling(db, initial.id, clock())) throw new AppError('billing_unresolved');
      const mine = subscriptionsOf(db, initial.id);
      if (mine.some((s) => s.pending_plan !== null)) return { kind: 'pending' };
      const workspace = workspaceById(db, initial.id) ?? initial;
      const already = covered(workspace);
      if (already) return already;
      if (hasLiveSubscription(workspace, clock())) return { kind: 'upgrade', workspace };
      // A subscription that is ending by itself (`canceling`) will not charge again; anything else that is not over might.
      if (mine.some((s) => s.state !== 'canceled' && s.state !== 'canceling')) throw new AppError('billing_recover');
      return { kind: 'sell' };
    };
    const first = standing();
    if (first.kind === 'sell') {
      // One checkout per workspace and plan at a time: a second click, or a second tab, gets the one that is
      // open — as long as it is for the product and the Creem account that are configured now.
      const product = `${creemApiBase(env)} ${productForPlan(plan, env)}`;
      const open = db.prepare('SELECT url, created_at, product FROM billing_checkouts WHERE workspace_id = ? AND plan = ?').get(initial.id, plan) as { url: string; created_at: number; product: string | null } | undefined;
      if (open && open.product === product && open.created_at <= clock() && clock() - open.created_at < CHECKOUT_REUSE_MS) return { kind: 'checkout', url: open.url };
      const url = await createCheckout({ plan, workspaceId: initial.id, email: actor.email }, env, fetchImpl);
      // A payment may have arrived while Creem was opening the checkout: whatever is new is looked at, and the
      // customer is sent to the checkout only if the records still say that there is something to buy.
      await bringUpToDate(db, initial.id, source, env, fetchImpl, now);
      const second = standing();
      // A lesser plan was paid for meanwhile (another tab): that is what the customer is told. The plan asked
      // for here is an upgrade of that subscription now, which they can ask for from the billing page.
      if (second.kind === 'upgrade') return { kind: 'reconciled', plan: effectivePlan(second.workspace, clock()) as PaidPlan };
      if (second.kind !== 'sell') return second;
      db.prepare(
        `INSERT INTO billing_checkouts (workspace_id, plan, url, created_at, product) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(workspace_id, plan) DO UPDATE SET url = excluded.url, created_at = excluded.created_at, product = excluded.product`,
      ).run(initial.id, plan, url, clock(), product);
      return { kind: 'checkout', url };
    }
    if (first.kind !== 'upgrade') return first;

    const workspace = first.workspace;
    const subscriptionId = workspace.billing_subscription_id!;
    // Another subscription of the workspace that is neither giving a plan nor over — paused, overdue — could
    // start charging again next to the upgraded one: that is settled first, in the customer portal.
    const dormant = () => subscriptionsOf(db, initial.id).some((s) => s.id !== subscriptionId && s.state !== 'canceled' && s.state !== 'canceling' && !entitles(s, clock()));
    if (dormant()) throw new AppError('billing_recover');
    // The request, Creem's answer and the reading back are one turn: nothing else is recorded for the subscription in between.
    return inSubscriptionTurn(subscriptionId, async (): Promise<PlanChange> => {
      // A webhook may have been recorded while this waited for its turn: everything is looked at once more.
      const latest = workspaceById(db, initial.id) ?? workspace;
      const done = covered(latest);
      if (done) return done;
      if (hasUnsettledBilling(db, initial.id, clock()) || latest.billing_subscription_id !== subscriptionId || !hasLiveSubscription(latest, clock())) throw new AppError('billing_unresolved');
      if (dormant()) throw new AppError('billing_recover');
      if (subscriptionsOf(db, initial.id).some((s) => s.pending_plan !== null)) return { kind: 'pending' };

      db.prepare('UPDATE billing_subscriptions SET pending_plan = ?, pending_since = ? WHERE id = ?').run(plan, clock(), subscriptionId);
      try {
        await upgradeSubscription({ subscriptionId, plan }, env, fetchImpl);
      } catch (e) {
        // Creem said no: nothing is waiting to be confirmed. Any other failure leaves open whether it went through.
        if (e instanceof CreemRejected) db.prepare('UPDATE billing_subscriptions SET pending_plan = NULL, pending_since = NULL WHERE id = ?').run(subscriptionId);
        throw e;
      }
      try {
        await inspectNow(db, subscriptionId, env, fetchImpl, now, source);
      } catch (e) {
        if (!(e instanceof AppError)) throw e;
      }
      // "Being confirmed" is only ever said while that is on record, so that the billing page says the same.
      if (getSubscription(db, subscriptionId)?.pending_plan != null) return { kind: 'pending' };
      if (effectivePlan(workspaceById(db, initial.id) ?? latest, clock()) === plan) return { kind: 'upgraded', plan };
      // Creem took the request, and what it shows now is neither the new plan nor something to wait for.
      console.error(`[quotesign:billing] workspace ${initial.id}: upgrade of subscription ${subscriptionId} to ${plan} was accepted, but the subscription does not show it and is not waited for`);
      throw new AppError('billing_unconfirmed');
    });
  });
}
