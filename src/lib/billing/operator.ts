import type { Db } from '../db';
import { logAudit } from '../audit';
import { getSubscription, refreshEntitlement, renewingSubscriptions, subscriptionsOf } from './entitlement';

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

const OPERATOR = { type: 'system', label: 'QuoteSign operator' } as const;

function exists(db: Db, workspaceId: string): boolean {
  return db.prepare('SELECT 1 FROM workspaces WHERE id = ?').get(workspaceId) !== undefined;
}

function named(db: Db, subscriptionId: string): string[] {
  return (db.prepare('SELECT DISTINCT workspace_hint AS w FROM billing_events WHERE subscription_id = ? AND workspace_hint IS NOT NULL ORDER BY 1').all(subscriptionId) as { w: string }[]).map((row) => row.w);
}

function pendingEvents(db: Db, subscriptionId: string): number {
  return (db.prepare(`SELECT COUNT(*) AS n FROM billing_events WHERE subscription_id = ? AND outcome = 'pending'`).get(subscriptionId) as { n: number }).n;
}

/** Everything that keeps purchases on hold somewhere: unsettled subscriptions, ones without an owner, and notices still waiting. */
export function openBillingItems(db: Db): OpenBillingItem[] {
  const ids = db
    .prepare(
      `SELECT id FROM billing_subscriptions WHERE state <> 'canceled' AND (unresolved IS NOT NULL OR workspace_id IS NULL)
       UNION
       SELECT subscription_id FROM billing_events WHERE outcome = 'pending' AND subscription_id IS NOT NULL
       ORDER BY 1`,
    )
    .all() as { id: string }[];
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
 * Records an operator's decision about one subscription, in one transaction, with an entry in the
 * audit log of every workspace the records connect it with. Nothing is changed at Creem.
 *
 * Whatever Creem says about the subscription later is still recorded as usual; only who owns it stays
 * as decided here.
 */
export function resolveSubscription(db: Db, subscriptionId: string, resolution: Resolution, reason: string, now: number = Date.now()): { workspaces: string[]; closedEvents: number } {
  const why = reason.trim();
  if (!why) throw new Error('A reason is required: it goes into the audit log.');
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
      const note = (workspaceId: string, detail: string) => logAudit(db, { workspaceId, actor: OPERATOR, action: 'billing.plan_changed', entityType: 'workspace', entityId: workspaceId, detail, now });
      let closedEvents = 0;

      if (resolution.kind === 'over') {
        db.prepare(
          `UPDATE billing_subscriptions
              SET state = 'canceled', unresolved = NULL, disputed_workspace_id = NULL, pending_plan = NULL, pending_since = NULL,
                  paid_through = CASE WHEN paid_through IS NULL OR period_end IS NULL THEN paid_through ELSE MIN(paid_through, period_end) END
            WHERE id = ?`,
        ).run(subscriptionId);
        closedEvents = db.prepare(`UPDATE billing_events SET outcome = 'dismissed' WHERE subscription_id = ? AND outcome = 'pending'`).run(subscriptionId).changes;
        if (known?.workspace_id) refreshEntitlement(db, known.workspace_id, now, 'QuoteSign');
        for (const id of implicated) note(id, `subscription ${subscriptionId}: closed by the operator as over (${why}); it gives nothing beyond the time already paid for`);
        return { workspaces: [...implicated], closedEvents };
      }

      const target = resolution.workspaceId;
      implicated.add(target);
      const previous = known?.workspace_id ?? null;
      if (!known) {
        // Not heard of from Creem yet: kept as a subscription of this workspace that gives nothing, until Creem says what it is.
        db.prepare(`INSERT INTO billing_subscriptions (id, workspace_id, state, event_at, created_at, owner_confirmed_at) VALUES (?, ?, 'expired', ?, ?, ?)`).run(subscriptionId, target, now, now, now);
      } else {
        const renewingBefore = renewingSubscriptions(db, target, now);
        db.prepare(
          `UPDATE billing_subscriptions
              SET workspace_id = ?, owner_confirmed_at = ?, disputed_workspace_id = NULL, unresolved = CASE WHEN unresolved = 'owner' THEN NULL ELSE unresolved END
            WHERE id = ?`,
        ).run(target, now, subscriptionId);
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
        note(id, id === target ? `subscription ${subscriptionId}: assigned to this workspace by the operator (${why})` : `subscription ${subscriptionId}: the operator found that it belongs to another workspace (${why})`);
      }
      return { workspaces: [...implicated], closedEvents };
    })
    .immediate();
}
