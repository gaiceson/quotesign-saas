import Link from 'next/link';
import { countAudit, listAudit, type AuditAction } from '@/lib/audit';
import type { SearchParams } from '@/components/Flash';
import { requireAuth } from '@/lib/auth/current';
import { getDb } from '@/lib/db';
import { formatDateTime } from '@/lib/i18n';
import { getI18n } from '@/lib/i18n/server';
import { limitsFor } from '@/lib/plans';

const PAGE_SIZE = 100;

export default async function AuditPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const { workspace } = await requireAuth();
  const { d } = await getI18n();
  const t = d.audit;
  const db = getDb();
  const total = countAudit(db, workspace.id);
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const requested = Number((await searchParams).page);
  const page = Number.isInteger(requested) && requested >= 1 ? Math.min(requested, pages) : 1;
  const rows = listAudit(db, workspace.id, PAGE_SIZE, (page - 1) * PAGE_SIZE);
  const canExport = limitsFor(workspace).auditExport;

  return (
    <div className="stack">
      <header className="page-head row between">
        <div>
          <h1>{t.title}</h1>
          <p className="muted">{t.subtitle}</p>
        </div>
        {canExport ? (
          <a href="/api/export/audit" className="btn btn-ghost btn-sm" data-testid="audit-export">
            {t.export}
          </a>
        ) : (
          <span className="small muted" data-testid="audit-export-locked">
            {t.exportLocked}
          </span>
        )}
      </header>

      <section className="card">
        {rows.length === 0 ? (
          <p className="empty">{t.empty}</p>
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>{t.when}</th>
                  <th>{t.actor}</th>
                  <th>{t.action}</th>
                  <th>{t.detail}</th>
                  <th>{t.ip}</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.id} data-testid="audit-row" data-action={r.action}>
                    <td className="small" style={{ whiteSpace: 'nowrap' }}>
                      {formatDateTime(r.created_at)}
                    </td>
                    <td>
                      <span className="tag">{t.actorTypes[r.actor_type]}</span> <span className="small">{r.actor_label}</span>
                    </td>
                    <td>{d.auditActions[r.action as AuditAction] ?? r.action}</td>
                    <td className="small" style={{ overflowWrap: 'anywhere' }}>
                      {r.detail}
                    </td>
                    <td className="mono">{r.ip ?? d.common.none}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {pages > 1 && (
          <nav className="row between" style={{ marginTop: 14 }} aria-label={t.title} data-testid="audit-pages">
            {page > 1 ? <Link href={`/dashboard/audit?page=${page - 1}`}>{t.newer}</Link> : <span />}
            <span className="small muted">
              {page} / {pages}
            </span>
            {page < pages ? <Link href={`/dashboard/audit?page=${page + 1}`}>{t.older}</Link> : <span />}
          </nav>
        )}
      </section>
    </div>
  );
}
