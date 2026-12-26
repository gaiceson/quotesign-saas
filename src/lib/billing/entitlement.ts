import type { Db } from '../db';
import { logAudit } from '../audit';
import { effectivePlan } from '../plans';
import type { Actor, WorkspaceRow } from '../types';

export type PaidTier = 'pro' | 'business';
/**
 * What Creem last said about a subscription:
 *  - `active`: it keeps renewing (also while a failed payment is being retried);
 *  - `canceling`: it ends at the end of the paid period;
 *  - `canceled`: over — the only state Creem never leaves again;
 *  - `paused`, `expired`: gives no access, but is not over either.
 */
export type SubscriptionState = 'active' | 'canceling' | 'canceled' | 'paused' | 'expired';

/**
 * Ledger row for one Creem subscription, as of the last time Creem was asked about it (`event_at`).
 * `workspace_id` is its owner and never changes once known. `paid_through` is until when it gives
 * its `plan`; null when it gives none.
 *
 * `lookup_seq` orders the answers Creem gave (see `nextSeq`), `checked_at` is when it was last asked,
 * whatever came of it. `unresolved` says why the last answer settled nothing: Creem did not know the
 * subscription (`missing`), it is on a product that is not configured (`product`), or the records
 * attribute it to `disputed_workspace_id` as well as to its owner (`owner`) — which lasts until an
 * operator has decided (`owner_confirmed_at`, see operator.ts). `pending_plan` is an upgrade that was
 * asked for and that Creem's record has not shown yet.
 */
export interface SubscriptionRow {
  id: string;
  workspace_id: string | null;
  state: SubscriptionState;
  plan: PaidTier | null;
  event_at: number;
  period_end: number | null;
  paid_through: number | null;
  created_at: number;
  lookup_seq: number;
  checked_at: number | null;
  unresolved: 'missing' | 'product' | 'owner' | null;
  pending_plan: PaidTier | null;
  pending_since: number | null;
  disputed_workspace_id: string | null;
  owner_confirmed_at: number | null;
  /** When an operator closed it as over; the daily job then leaves it alone until Creem is heard from about it. */
  closed_at: number | null;
  /** 1 after an operator confirmed the owner, until Creem has been asked successfully what the subscription is now. */
  needs_recheck: number;
}

const RANK: Record<PaidTier, number> = { pro: 1, business: 2 };

export function getSubscription(db: Db, id: string | null): SubscriptionRow | null {
  if (!id) return null;
  return (db.prepare('SELECT * FROM billing_subscriptions WHERE id = ?').get(id) as SubscriptionRow | undefined) ?? null;
}

export function subscriptionsOf(db: Db, workspaceId: string): SubscriptionRow[] {
  return db.prepare('SELECT * FROM billing_subscriptions WHERE workspace_id = ? ORDER BY id').all(workspaceId) as SubscriptionRow[];
}

/** Whether a subscription gives its plan right now. A cancelled one still does until the time already paid for is used up. */
export function entitles(sub: SubscriptionRow, now: number): boolean {
  return sub.plan !== null && sub.paid_through !== null && sub.paid_through > now && (sub.state === 'active' || sub.state === 'canceling' || sub.state === 'canceled');
}

/** Which of two subscriptions that give a plan gives more: the higher plan, then one that keeps renewing, then the one paid for longest. */
function better(a: SubscriptionRow, b: SubscriptionRow): number {
  return RANK[b.plan!] - RANK[a.plan!] || Number(b.state === 'active') - Number(a.state === 'active') || b.paid_through! - a.paid_through! || a.id.localeCompare(b.id);
}

/**
 * Renewing subscriptions the workspace is charged for beyond the one it needs: a workspace needs one
 * that renews, and every further one is paid for nothing. Which one counts as needed: the one the
 * workspace runs on if that renews, else the best of them (it takes over when the current one, which
 * is ending, has run out). QuoteSign never cancels anything at Creem by itself; these are shown to the
 * owner, who cancels what they do not want in the customer portal.
 */
export function duplicateSubscriptions(db: Db, ws: Pick<WorkspaceRow, 'id' | 'billing_subscription_id'>, now: number = Date.now()): SubscriptionRow[] {
  const renewing = subscriptionsOf(db, ws.id)
    .filter((s) => s.state === 'active' && entitles(s, now))
    .sort(better);
  if (renewing.length < 2) return [];
  const needed = renewing.find((s) => s.id === ws.billing_subscription_id) ?? renewing[0]!;
  return renewing.filter((s) => s !== needed);
}

/** Ids of the workspace's subscriptions that are paid up and keep renewing. More than one means it is paying twice. */
export function renewingSubscriptions(db: Db, workspaceId: string, now: number): Set<string> {
  return new Set(subscriptionsOf(db, workspaceId).filter((s) => s.state === 'active' && entitles(s, now)).map((s) => s.id));
}

/**
 * Sets a workspace's plan from the subscriptions recorded for it. The plan is never stored on the
 * strength of one event: whichever of its subscriptions gives the most right now decides — the higher
 * plan first, then one that keeps renewing, then the one paid for longest — so the result does not
 * depend on the order in which subscriptions were heard about, and time that was paid for is never
 * dropped in favour of something lesser.
 *
 * A workspace without any recorded subscription is left alone (never billed, or a plan set by hand).
 * `renewingBefore`: what `renewingSubscriptions` returned before the records were changed; a second
 * paid subscription that appears since then is written to the audit log, once.
 */
export function refreshEntitlement(db: Db, workspaceId: string, now: number = Date.now(), source: 'Creem' | 'QuoteSign' | Actor = 'QuoteSign', renewingBefore?: ReadonlySet<string>): WorkspaceRow | null {
  const ws = (db.prepare('SELECT * FROM workspaces WHERE id = ?').get(workspaceId) as WorkspaceRow | undefined) ?? null;
  if (!ws) return null;
  const subs = subscriptionsOf(db, workspaceId);
  if (subs.length === 0) return ws;

  const best = subs.filter((s) => entitles(s, now)).sort(better)[0];
  // With nothing giving a plan, the workspace stays attached to the subscription most likely to matter
  // next: one that is not over, most recently heard about.
  const last = subs.slice().sort((a, b) => Number(b.state !== 'canceled') - Number(a.state !== 'canceled') || b.event_at - a.event_at || a.id.localeCompare(b.id))[0]!;
  const next = best
    ? { plan: best.plan!, status: best.state as string, expires: best.paid_through, sub: best.id }
    : { plan: 'free' as const, status: last.state === 'canceled' || last.state === 'paused' ? last.state : 'expired', expires: null, sub: last.id };

  const before = effectivePlan(ws, now);
  const changed = ws.plan !== next.plan || ws.plan_status !== next.status || ws.plan_expires_at !== next.expires || ws.billing_subscription_id !== next.sub;
  if (changed) {
    db.prepare('UPDATE workspaces SET plan = ?, plan_status = ?, plan_expires_at = ?, billing_subscription_id = ?, billing_event_at = MAX(billing_event_at, ?) WHERE id = ?').run(
      next.plan,
      next.status,
      next.expires,
      next.sub,
      now,
      ws.id,
    );
  }
  const audit = (detail: string) => logAudit(db, { workspaceId: ws.id, actor: typeof source === 'string' ? { type: 'system', label: source } : source, action: 'billing.plan_changed', entityType: 'workspace', entityId: ws.id, detail, now });
  const until = next.expires !== null && next.status !== 'active' ? `; access until ${new Date(next.expires).toISOString().slice(0, 10)}` : '';
  if (before !== next.plan) audit(`${before} → ${next.plan} (subscription ${next.sub}: ${next.status}${until})`);
  else if (changed && next.plan !== 'free' && (ws.plan_status !== next.status || ws.billing_subscription_id !== next.sub)) audit(`${next.plan} (subscription ${next.sub}: ${next.status}${until})`);

  const extras = duplicateSubscriptions(db, { id: ws.id, billing_subscription_id: next.sub }, now);
  if (renewingBefore && extras.length > 0 && [...renewingSubscriptions(db, ws.id, now)].some((id) => !renewingBefore.has(id))) {
    const list = extras.map((s) => `${s.id} (${s.plan})`).join(', ');
    audit(`also paying for ${list} while running on subscription ${next.sub} (${next.plan}); cancel what is not wanted in the customer portal`);
    console.warn(`[quotesign:billing] workspace ${ws.id} pays for several subscriptions: ${next.sub} (in use), ${list}`);
  }
  return changed ? ((db.prepare('SELECT * FROM workspaces WHERE id = ?').get(ws.id) as WorkspaceRow | undefined) ?? null) : ws;
}

/**
 * The workspace with the plan it has right now. When the subscription it ran on has run out, another
 * one it pays for may take over (e.g. Business was cancelled and Pro bought for afterwards); that is
 * worked out here, from local records only, the first time the workspace is loaded after the date.
 */
export function withCurrentPlan(db: Db, ws: WorkspaceRow, now: number = Date.now()): WorkspaceRow {
  const lapsed = ws.plan !== 'free' && ws.plan_expires_at !== null && ws.plan_expires_at <= now && ws.billing_subscription_id !== null;
  return lapsed ? (refreshEntitlement(db, ws.id, now) ?? ws) : ws;
}
