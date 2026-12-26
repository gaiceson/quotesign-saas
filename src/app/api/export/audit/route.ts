import { listAudit } from '@/lib/audit';
import { getAuth } from '@/lib/auth/current';
import { csvResponse, toCsv } from '@/lib/csv';
import { todayIso } from '@/lib/dates';
import { getDb } from '@/lib/db';
import { getI18n } from '@/lib/i18n/server';
import { limitsFor } from '@/lib/plans';

export const dynamic = 'force-dynamic';

const BATCH = 5_000;
const text = (body: string, status: number) => new Response(body, { status, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' } });

/** CSV export of the complete audit log, newest first (Business). */
export async function GET() {
  const { d } = await getI18n();
  const auth = await getAuth();
  if (!auth) return text(d.csv.unauthorized, 401);
  if (!limitsFor(auth.workspace).auditExport) return text(d.csv.upgradeRequired, 403);
  const db = getDb();
  const rows: unknown[][] = [];
  for (let offset = 0; ; offset += BATCH) {
    const batch = listAudit(db, auth.workspace.id, BATCH, offset);
    for (const r of batch) rows.push([new Date(r.created_at).toISOString(), r.actor_type, r.actor_label, r.action, r.entity_type, r.entity_id, r.detail, r.ip ?? '']);
    if (batch.length < BATCH) break;
  }
  return csvResponse(`quotesign-audit-${todayIso()}.csv`, toCsv(d.csv.audit, rows));
}
