import type { Db } from '../db';
import { logAudit } from '../audit';
import { getSubscription, refreshEntitlement, renewingSubscriptions, subscriptionsOf } from './entitlement';
import { nextSeq, RECONCILE_LIMIT, subscriptionsToCheck } from './webhook';

/**
 * What an operator decides about a subscription that QuoteSign could not settle by itself, after
 * looking it up in the Creem dashboard:
 *  - `over`: it does not exist (any more), or is none of QuoteSign's. It gives nothing beyond the time
 *    already recorded as paid, and the payment notices waiting for it are closed.
 *  - `owner`: it belongs to this workspace, whatever else the records say.
 */
export type Resolution = { kind: 'over' } | { kind: 'owner'; workspaceId: string };

export interface OpenBillingItem {
  subscriptionId: string;
  workspaceId: string | null;
  state: string | null;
  plan: string | null;
  unresolved: string | null;
  disputedWorkspaceId: string | null;
  /** Workspaces the payment notices about it name. */
  namedWorkspaces: string[];
  pendingEvents: number;
}

export interface ResolutionRecord {
  subscription_id: string;
  action: 'over' | 'owner';
  workspace_id: string | null;
  reason: string;
  created_at: number;
}

const SUPPORT = { type: 'system', label: 'QuoteSign support' } as const;

function exists(db: Db, workspaceId: string): boolean {
  return db.prepare('SELECT 1 FROM workspaces WHERE id = ?').get(workspaceId) !== undefined;
}

function named(db: Db, subscriptionId: string): string[] {
  return (db.prepare('SELECT DISTINCT workspace_hint AS w FROM billing_events WHERE subscription_id = ? AND workspace_hint IS NOT NULL ORDER BY 1').all(subscriptionId) as { w: string }[]).map((row) => row.w);
}

function pendingEvents(db: Db, subscriptionId: string): number {
  return (db.prepare(`SELECT COUNT(*) AS n FROM billing_events WHERE subscription_id = ? AND outcome = 'pending'`).get(subscriptionId) as { n: number }).n;
}

/**
 * Everything that keeps purchases on hold somewhere: unsettled subscriptions, ones attributed to two
 * workspaces (also cancelled ones, while they have paid time left), ones without an owner, and
 * notices still waiting.
 */
export function openBillingItems(db: Db, now: number = Date.now()): OpenBillingItem[] {
  const ids = db
    .prepare(
      `SELECT id FROM billing_subscriptions
        WHERE (state <> 'canceled' AND (unresolved IS NOT NULL OR workspace_id IS NULL))
           OR needs_recheck = 1
           OR (MAX(COALESCE(paid_through, 0), COALESCE(period_end, 0)) > @now AND (disputed_workspace_id IS NOT NULL OR (workspace_id IS NULL AND closed_at IS NULL)))
       UNION
       SELECT subscription_id FROM billing_events WHERE outcome = 'pending' AND subscription_id IS NOT NULL
       ORDER BY 1`,
    )
    .all({ now }) as { id: string }[];
  return ids.map(({ id }) => {
    const sub = getSubscription(db, id);
    return {
      subscriptionId: id,
      workspaceId: sub?.workspace_id ?? null,
      state: sub?.state ?? null,
      plan: sub?.plan ?? null,
      unresolved: sub?.unresolved ?? null,
      disputedWorkspaceId: sub?.disputed_workspace_id ?? null,
      namedWorkspaces: named(db, id),
      pendingEvents: pendingEvents(db, id),
    };
  });
}

/**
 * Workspaces with more open subscriptions than a purchase checks in one go: their purchases are
 * refused although none of the subscriptions is unsettled by itself. Close the ones that are over
 * in Creem (`over`) until the rest fits.
 */
export function crowdedWorkspaces(db: Db, now: number = Date.now()): { workspaceId: string; subscriptions: { id: string; state: string | null }[] }[] {
  // Every workspace, by the same rule a purchase uses: owners, workspaces that notices name, and claimants in a dispute alike.
  const owners = db.prepare('SELECT id FROM workspaces ORDER BY id').all() as { id: string }[];
  return owners
    .map(({ id }) => ({ workspaceId: id, subscriptions: subscriptionsToCheck(db, id, now).map((sub) => ({ id: sub, state: getSubscription(db, sub)?.state ?? null })) }))
    .filter((w) => w.subscriptions.length > RECONCILE_LIMIT);
}

/** What operators decided about a subscription so far, oldest first, with their reasons. Never shown to tenants. */
export function resolutionsOf(db: Db, subscriptionId: string): ResolutionRecord[] {
  return db.prepare('SELECT subscription_id, action, workspace_id, reason, created_at FROM billing_resolutions WHERE subscription_id = ? ORDER BY id').all(subscriptionId) as ResolutionRecord[];
}

/**
 * Records an operator's decision about one subscription, in one transaction. Nothing is changed at Creem.
 *
 * The reason is kept in `billing_resolutions`, for operators only: it may name people or companies.
 * Every workspace the records connect the subscription with gets an entry in its audit log that says
 * what was decided, in general terms.
 *
 * The decision takes a place in the order of Creem's answers, so an answer that was asked for before
 * it does not undo it. What Creem says when it is asked afterwards is recorded as usual (a
 * subscription closed here is open again if Creem then shows it running); only who owns it stays as
 * decided.
 */
export function resolveSubscription(db: Db, subscriptionId: string, resolution: Resolution, reason: string, now: number = Date.now()): { workspaces: string[]; closedEvents: number } {
  const why = reason.trim();
  if (!why) throw new Error('A reason is required: it is kept with the decision.');
  if (resolution.kind === 'owner' && !exists(db, resolution.workspaceId)) throw new Error(`There is no workspace ${resolution.workspaceId}.`);

  return db
    .transaction(() => {
      const known = getSubscription(db, subscriptionId);
      const waiting = pendingEvents(db, subscriptionId);
      if (!known && waiting === 0) throw new Error(`Nothing is on record about subscription ${subscriptionId}.`);

      const implicated = new Set<string>();
      const eventWorkspaces = db.prepare('SELECT DISTINCT workspace_id AS w FROM billing_events WHERE subscription_id = ? AND workspace_id IS NOT NULL').all(subscriptionId) as { w: string }[];
      for (const id of [known?.workspace_id, known?.disputed_workspace_id, ...named(db, subscriptionId), ...eventWorkspaces.map((row) => row.w)]) {
        if (id && exists(db, id)) implicated.add(id);
      }
      const note = (workspaceId: string, detail: string) => logAudit(db, { workspaceId, actor: SUPPORT, action: 'billing.plan_changed', entityType: 'workspace', entityId: workspaceId, detail, now });
      const seq = nextSeq(db);
      db.prepare('INSERT INTO billing_resolutions (subscription_id, action, workspace_id, reason, created_at) VALUES (?, ?, ?, ?, ?)').run(
        subscriptionId,
        resolution.kind,
        resolution.kind === 'owner' ? resolution.workspaceId : null,
        why,
        now,
      );

      if (resolution.kind === 'over') {
        db.prepare(
          `UPDATE billing_subscriptions
              SET state = 'canceled', unresolved = NULL, disputed_workspace_id = NULL, pending_plan = NULL, pending_since = NULL, needs_recheck = 0, lookup_seq = ?, closed_at = ?,
                  paid_through = CASE WHEN paid_through IS NULL OR period_end IS NULL THEN paid_through ELSE MIN(paid_through, period_end) END
            WHERE id = ?`,
        ).run(seq, now, subscriptionId);
        // Nothing on record yet but the notices: a mark is left, so that an answer from Creem that is already on its way does not open it after all.
        if (!known) db.prepare(`INSERT INTO billing_subscriptions (id, state, event_at, created_at, lookup_seq, closed_at) VALUES (?, 'canceled', ?, ?, ?, ?)`).run(subscriptionId, now, now, seq, now);
        const closedEvents = db.prepare(`UPDATE billing_events SET outcome = 'dismissed' WHERE subscription_id = ? AND outcome = 'pending'`).run(subscriptionId).changes;
        if (known?.workspace_id) refreshEntitlement(db, known.workspace_id, now, 'QuoteSign');
        for (const id of implicated) note(id, `subscription ${subscriptionId}: closed by support as over; it gives nothing beyond the time already paid for`);
        return { workspaces: [...implicated], closedEvents };
      }

      const target = resolution.workspaceId;
      implicated.add(target);
      const previous = known?.workspace_id ?? null;
      if (!known) {
        // Not heard of from Creem yet: kept as a subscription of this workspace that gives nothing, until Creem says what it is.
        db.prepare(`INSERT INTO billing_subscriptions (id, workspace_id, state, event_at, created_at, owner_confirmed_at, lookup_seq, needs_recheck) VALUES (?, ?, 'expired', ?, ?, ?, ?, 1)`).run(subscriptionId, target, now, now, now, seq);
      } else {
        const renewingBefore = renewingSubscriptions(db, target, now);
        // Creem is to be asked what the subscription is now — while it was in dispute, no more than it gave
        // before was recorded — and until that has succeeded, nothing is sold to its workspace.
        db.prepare(
          `UPDATE billing_subscriptions
              SET workspace_id = ?, owner_confirmed_at = ?, disputed_workspace_id = NULL, lookup_seq = ?, checked_at = NULL, closed_at = NULL, needs_recheck = 1,
                  unresolved = CASE WHEN unresolved = 'owner' THEN NULL ELSE unresolved END
            WHERE id = ?`,
        ).run(target, now, seq, subscriptionId);
        // A checkout that is still open for the plan this subscription was bought as has been used.
        if (known.plan) db.prepare('DELETE FROM billing_checkouts WHERE workspace_id = ? AND plan = ?').run(target, known.plan);
        if (previous && previous !== target) {
          if (subscriptionsOf(db, previous).length > 0) refreshEntitlement(db, previous, now, 'QuoteSign');
          else {
            // It ran on nothing else: back to the free plan.
            db.prepare(`UPDATE workspaces SET plan = 'free', plan_status = 'none', plan_expires_at = NULL, billing_subscription_id = NULL WHERE id = ? AND billing_subscription_id = ?`).run(previous, subscriptionId);
          }
        }
        refreshEntitlement(db, target, now, 'QuoteSign', renewingBefore);
      }
      db.prepare('UPDATE billing_events SET workspace_id = ? WHERE subscription_id = ?').run(target, subscriptionId);
      for (const id of implicated) {
        note(id, id === target ? `subscription ${subscriptionId}: assigned to this workspace by support` : `subscription ${subscriptionId}: support found that it belongs to another workspace`);
      }
      return { workspaces: [...implicated], closedEvents: 0 };
    })
    .immediate();
}
