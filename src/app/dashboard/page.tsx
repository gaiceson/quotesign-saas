import Link from 'next/link';
import { Flash, type SearchParams } from '@/components/Flash';
import { Onboarding } from '@/components/Onboarding';
import { StatusBadge } from '@/components/StatusBadge';
import { requireAuth } from '@/lib/auth/current';
import { getDb } from '@/lib/db';
import { getI18n } from '@/lib/i18n/server';
import { CURRENCIES, formatMoney } from '@/lib/money';
import { limitsFor } from '@/lib/plans';
import { listQuotes, quoteStats } from '@/lib/services/quotes';
import type { DisplayStatus } from '@/lib/types';

const PIPELINE: DisplayStatus[] = ['draft', 'sent', 'viewed', 'revision_requested', 'accepted', 'expired'];

export default async function OverviewPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const { user, workspace } = await requireAuth();
  const { d } = await getI18n();
  const t = d.dash;
  const db = getDb();
  const stats = quoteStats(db, workspace.id);
  const recent = listQuotes(db, workspace.id, 'all', undefined, 6);
  const limit = limitsFor(workspace).activeQuotes;
  const accepted = CURRENCIES.filter((c) => stats.acceptedValue[c]).map((c) => formatMoney(stats.acceptedValue[c]!, c));

  const summary = (
    <>
      <div className="stats">
        <div className="card stat">
          <div className="num" data-testid="stat-active">
            {stats.active}
          </div>
          <div className="lbl">{t.activeQuotes}</div>
        </div>
        <div className="card stat">
          <div className="num" data-testid="stat-awaiting">
            {stats.awaiting}
          </div>
          <div className="lbl">{t.awaiting}</div>
        </div>
        <div className="card stat">
          <div className="num" data-testid="stat-revision">
            {stats.counts.revision_requested}
          </div>
          <div className="lbl">{t.revision}</div>
        </div>
        <div className="card stat">
          <div className="num" data-testid="stat-accepted">
            {stats.counts.accepted}
          </div>
          <div className="lbl">{t.accepted}</div>
        </div>
        <div className="card stat">
          <div className="num" data-testid="stat-winrate">
            {stats.winRate === null ? d.common.none : `${stats.winRate}%`}
          </div>
          <div className="lbl">
            {t.winRate} · {t.winRateHint}
          </div>
        </div>
      </div>

      <div className="grid-2">
        <section className="card">
          <h2>{t.pipeline}</h2>
          <ul className="pipeline">
            {PIPELINE.map((s) => (
              <li key={s}>
                <Link href={`/dashboard/quotes?status=${s}`}>
                  <StatusBadge d={d} status={s} />
                </Link>
                <strong data-testid={`count-${s}`}>{stats.counts[s]}</strong>
              </li>
            ))}
          </ul>
          <p className="small muted" style={{ margin: '12px 0 0' }}>
            {t.acceptedValue}: <strong data-testid="accepted-value">{accepted.length ? accepted.join(' · ') : d.common.none}</strong>
          </p>
        </section>

        <section className="card">
          <h2>{t.planUsage}</h2>
          <p style={{ margin: 0 }} data-testid="quote-usage">
            <strong>
              {stats.active} / {Number.isFinite(limit) ? limit : t.unlimited}
            </strong>{' '}
            {t.usage}
          </p>
          {Number.isFinite(limit) && (
            <div className="progress" style={{ marginTop: 10 }}>
              <span style={{ width: `${Math.min(100, Math.round((stats.active / limit) * 100))}%` }} />
            </div>
          )}
        </section>
      </div>
    </>
  );

  return (
    <div className="stack">
      <header className="page-head row between">
        <div>
          <h1>{t.title}</h1>
          <p className="muted">
            {t.welcome}, {user.name}.
          </p>
        </div>
        <Link href="/dashboard/quotes/new" className="btn">
          + {d.quotes.new}
        </Link>
      </header>
      <Flash d={d} params={await searchParams} />

      {recent.length === 0 ? (
        <>
          <Onboarding d={d} />
          <details className="summary" data-testid="empty-summary">
            <summary>{t.showSummary}</summary>
            <div className="stack">{summary}</div>
          </details>
        </>
      ) : (
        <>
          {summary}
          <section className="card">
            <h2>{t.recent}</h2>
            <div className="table-wrap">
              <table>
                <tbody>
                  {recent.map((q) => (
                    <tr key={q.id} data-testid="recent-row">
                      <td className="mono">{q.number}</td>
                      <td>
                        <Link href={`/dashboard/quotes/${q.id}`}>{q.title}</Link>
                        <div className="small muted">{q.client_company || q.client_name}</div>
                      </td>
                      <td>
                        <StatusBadge d={d} status={q.display} />
                      </td>
                      <td className="num">{formatMoney(q.total, q.currency)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        </>
      )}
    </div>
  );
}
