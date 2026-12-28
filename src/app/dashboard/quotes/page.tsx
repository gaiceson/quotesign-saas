import Link from 'next/link';
import { Flash, type SearchParams } from '@/components/Flash';
import { StatusBadge } from '@/components/StatusBadge';
import { requireAuth } from '@/lib/auth/current';
import { getDb } from '@/lib/db';
import { getI18n } from '@/lib/i18n/server';
import { formatMoney } from '@/lib/money';
import { limitsFor } from '@/lib/plans';
import { countActiveQuotes, listQuotesPage, QUOTE_FILTERS, type QuoteFilter } from '@/lib/services/quotes';

const PAGE_SIZE = 50;

export default async function QuotesPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const { workspace } = await requireAuth();
  const { d } = await getI18n();
  const t = d.quotes;
  const params = await searchParams;
  const filter: QuoteFilter = QUOTE_FILTERS.find((f) => f === params.status) ?? 'all';
  const db = getDb();
  const requested = Math.max(1, Math.floor(Number(params.page)) || 1);
  let { rows, total } = listQuotesPage(db, workspace.id, filter, undefined, { limit: PAGE_SIZE, offset: (requested - 1) * PAGE_SIZE });
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const page = Math.min(requested, pages);
  // A page number past the end (e.g. after archiving the last quote on it) shows the last page instead of nothing.
  if (page !== requested) ({ rows, total } = listQuotesPage(db, workspace.id, filter, undefined, { limit: PAGE_SIZE, offset: (page - 1) * PAGE_SIZE }));
  const pageHref = (n: number) => `/dashboard/quotes?${new URLSearchParams({ ...(filter === 'all' ? {} : { status: filter }), ...(n > 1 ? { page: String(n) } : {}) })}`;
  const limits = limitsFor(workspace);
  const label = (f: QuoteFilter) => (f === 'all' ? t.filterAll : f === 'archived' ? t.filterArchived : d.status[f]);

  return (
    <div className="stack">
      <header className="page-head row between">
        <div>
          <h1>{t.title}</h1>
          <p className="muted">{t.subtitle}</p>
        </div>
        <div className="row">
          {limits.csvExport ? (
            <a href="/api/export/quotes" className="btn btn-ghost btn-sm" data-testid="quotes-export">
              {t.export}
            </a>
          ) : (
            <span className="small muted" data-testid="quotes-export-locked">
              {t.exportLocked}
            </span>
          )}
          <Link href="/dashboard/quotes/new" className="btn" data-testid="new-quote">
            + {t.new}
          </Link>
        </div>
      </header>
      <Flash d={d} params={params} />

      <div className="row between">
        <nav className="tabs" aria-label={t.statusLabel}>
          {QUOTE_FILTERS.map((f) => (
            <Link key={f} href={f === 'all' ? '/dashboard/quotes' : `/dashboard/quotes?status=${f}`} aria-current={f === filter ? 'page' : undefined}>
              {label(f)}
            </Link>
          ))}
        </nav>
        <span className="small muted" data-testid="quote-usage">
          {countActiveQuotes(db, workspace.id)} / {Number.isFinite(limits.activeQuotes) ? limits.activeQuotes : d.dash.unlimited} {d.dash.usage}
        </span>
      </div>

      <section className="card">
        {rows.length === 0 ? (
          <p className="empty">{filter === 'all' ? d.dash.recentEmpty : t.empty}</p>
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>{t.number}</th>
                  <th>{t.quote}</th>
                  <th>{t.client}</th>
                  <th>{t.statusLabel}</th>
                  <th className="num">{t.total}</th>
                  <th className="num">{t.views}</th>
                  <th>{t.validUntil}</th>
                  <th>{t.created}</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((q) => (
                  <tr key={q.id} data-testid="quote-row" data-status={q.display}>
                    <td className="mono">{q.number}</td>
                    <td>
                      <Link href={`/dashboard/quotes/${q.id}`}>{q.title}</Link>
                    </td>
                    <td>
                      {q.client_name}
                      {q.client_company && <div className="small muted">{q.client_company}</div>}
                    </td>
                    <td>
                      <StatusBadge d={d} status={q.display} />
                      {q.archived_at !== null && <span className="tag"> {t.archivedTag}</span>}
                    </td>
                    <td className="num">{formatMoney(q.total, q.currency)}</td>
                    <td className="num">{q.view_count}</td>
                    <td className="small">{q.valid_until ?? d.common.none}</td>
                    <td className="small">{new Date(q.created_at).toISOString().slice(0, 10)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            {pages > 1 && (
              <nav className="row between" style={{ marginTop: 14 }} aria-label={t.title} data-testid="quote-pages">
                {page > 1 ? <Link href={pageHref(page - 1)}>{t.newer}</Link> : <span />}
                <span className="small muted">
                  {page} / {pages} · {total}
                </span>
                {page < pages ? <Link href={pageHref(page + 1)}>{t.older}</Link> : <span />}
              </nav>
            )}
          </div>
        )}
      </section>
    </div>
  );
}
