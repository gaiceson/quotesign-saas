import type { Db } from './db';
import type { Actor, AuditRow } from './types';

export type AuditAction =
  | 'account.login_connected'
  | 'workspace.created'
  | 'workspace.branding_updated'
  | 'quote.created'
  | 'quote.updated'
  | 'quote.sent'
  | 'quote.email_sent'
  | 'quote.viewed'
  | 'quote.accepted'
  | 'quote.revision_requested'
  | 'quote.link_regenerated'
  | 'quote.recipient_changed'
  | 'quote.duplicated'
  | 'quote.archived'
  | 'quote.deleted'
  | 'billing.plan_changed';

export function logAudit(
  db: Db,
  entry: { workspaceId: string; actor: Actor; action: AuditAction; entityType: string; entityId: string; detail?: string; now?: number },
): void {
  db.prepare(
    `INSERT INTO audit_logs (workspace_id, actor_type, actor_label, action, entity_type, entity_id, detail, ip, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    entry.workspaceId,
    entry.actor.type,
    entry.actor.label.slice(0, 300),
    entry.action,
    entry.entityType,
    entry.entityId,
    (entry.detail ?? '').slice(0, 2500),
    entry.actor.ip ?? null,
    entry.now ?? Date.now(),
  );
}

export function listAudit(db: Db, workspaceId: string, limit = 200, offset = 0): AuditRow[] {
  return db.prepare('SELECT * FROM audit_logs WHERE workspace_id = ? ORDER BY id DESC LIMIT ? OFFSET ?').all(workspaceId, limit, offset) as AuditRow[];
}

export function countAudit(db: Db, workspaceId: string): number {
  return (db.prepare('SELECT COUNT(*) AS n FROM audit_logs WHERE workspace_id = ?').get(workspaceId) as { n: number }).n;
}

/** Activity for a single quote (views, signature, revision requests, edits). */
export function listEntityAudit(db: Db, workspaceId: string, entityId: string, limit = 100): AuditRow[] {
  return db.prepare('SELECT * FROM audit_logs WHERE workspace_id = ? AND entity_id = ? ORDER BY id DESC LIMIT ?').all(workspaceId, entityId, limit) as AuditRow[];
}
