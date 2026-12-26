import Link from 'next/link';
import { notFound } from 'next/navigation';
import { archiveQuoteAction, deleteDraftAction, duplicateQuoteAction, regenerateLinkAction, resendEmailAction, sendQuoteAction } from '@/app/actions';
import { Flash, type SearchParams } from '@/components/Flash';
import { StatusBadge } from '@/components/StatusBadge';
import { listEntityAudit, type AuditAction } from '@/lib/audit';
import { requireAuth } from '@/lib/auth/current';
import { displayStatus, todayIso } from '@/lib/dates';
import { getDb } from '@/lib/db';
import { formatDateTime } from '@/lib/i18n';
import { getI18n } from '@/lib/i18n/server';
import { formatMoney, formatPercent, formatQuantity } from '@/lib/money';
import { lineTotal } from '@/lib/quote-math';
import { clientEmailState } from '@/lib/email/send';
import { getQuoteDetail, quoteLink, quotePath } from '@/lib/services/quotes';

export default async function QuoteDetailPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<SearchParams> }) {
  const { workspace } = await requireAuth();
  const { id } = await params;
  const db = getDb();
  const detail = getQuoteDetail(db, workspace.id, id);
  if (!detail) notFound();
  const { quote, items, totals, signature, revisions } = detail;
  const { d } = await getI18n();
  const t = d.quotes.detail;
  const b = d.builder;
  const status = displayStatus(quote, todayIso());
  const archived = quote.archived_at !== null;
  const money = (minor: number) => formatMoney(minor, quote.currency);
  const activity = listEntityAudit(db, workspace.id, quote.id);
  const path = quotePath(db, quote);
  const when = (ms: number | null) => (ms === null ? d.common.none : `${formatDateTime(ms)} UTC`);
  const editable = !archived && quote.status !== 'accepted';
  const email = clientEmailState(db, quote);
  const emailReason = email?.state === 'canceled' && email.reason ? ((t.emailReason as Record<string, string>)[email.reason] ?? t.emailReason.other) : null;
  const action = (fn: (form: FormData) => Promise<void>, label: string, cls = 'btn btn-ghost btn-sm') => (
    <form action={fn}>
      <input type="hidden" name="id" value={quote.id} />
      <button className={cls}>{label}</button>
    </form>
  );

  return (
    <div className="stack">
      <header className="page-head">
        <p className="small" style={{ margin: 0 }}>
          <Link href="/dashboard/quotes">← {d.quotes.title}</Link>
        </p>
        <div className="row between">
          <h1 style={{ margin: 0 }}>
            <span className="mono muted">{quote.number}</span> {quote.title}
          </h1>
          <span className="row">
            <span data-testid="quote-status">
              <StatusBadge d={d} status={status} />
            </span>
            {archived && <span className="tag">{d.quotes.archivedTag}</span>}
          </span>
        </div>
        <p className="muted" style={{ margin: '6px 0 0' }}>
          {quote.client_name}
          {quote.client_company ? ` · ${quote.client_company}` : ''}
          {quote.client_email ? ` · ${quote.client_email}` : ''}
        </p>
      </header>
      <Flash d={d} params={await searchParams} />

      <section className="card">
        <div className="row" data-testid="quote-actions">
          {editable && (
            <Link href={`/dashboard/quotes/${quote.id}/edit`} className="btn btn-sm">
              {t.edit}
            </Link>
          )}
          {!archived && quote.status === 'draft' && action(sendQuoteAction, t.send, 'btn btn-sm btn-accept')}
          {!archived && quote.status === 'revision_requested' && action(sendQuoteAction, t.resend, 'btn btn-sm btn-accept')}
          {!archived && (quote.status === 'sent' || quote.status === 'viewed') && quote.client_email && action(resendEmailAction, t.resendEmail)}
          {!archived && quote.status !== 'draft' && action(regenerateLinkAction, t.regenerate)}
          {action(duplicateQuoteAction, t.duplicate)}
          {!archived && action(archiveQuoteAction, t.archive)}
          {quote.status === 'draft' && quote.sent_at === null && action(deleteDraftAction, t.deleteDraft, 'btn btn-reject btn-sm')}
        </div>
      </section>

      <div className="grid-2">
        <section className="card">
          <h2>{t.magicLink}</h2>
          {archived ? (
            <>
              <p className="notice" data-testid="link-disabled">
                {t.linkArchived}
              </p>
              {signature && (
                <Link href={`/dashboard/quotes/${quote.id}/certificate`} className="btn btn-sm" data-testid="certificate-link">
                  {t.certificate}
                </Link>
              )}
            </>
          ) : quote.status === 'draft' ? (
            <>
              <p className="muted">{t.linkDraft}</p>
              <Link href={path} className="btn btn-ghost btn-sm" data-testid="preview-link">
                {t.preview}
              </Link>
            </>
          ) : (
            <>
              <input type="text" readOnly className="linkbox" value={quoteLink(db, quote)} aria-label={t.magicLink} data-testid="magic-link" />
              <p className="hint">{t.magicLinkHint}</p>
              <div className="row" style={{ marginTop: 10 }}>
                <Link href={path} className="btn btn-ghost btn-sm" data-testid="preview-link">
                  {t.preview}
                </Link>
                {signature && (
                  <Link href={`/dashboard/quotes/${quote.id}/certificate`} className="btn btn-sm" data-testid="certificate-link">
                    {t.certificate}
                  </Link>
                )}
              </div>
            </>
          )}
        </section>

        <section className="card">
          <h2>{t.tracking}</h2>
          <dl className="meta">
            <div>
              <dt>{t.sentAt}</dt>
              <dd>{when(quote.sent_at)}</dd>
            </div>
            <div>
              <dt>{t.firstViewed}</dt>
              <dd data-testid="first-viewed">{quote.first_viewed_at === null ? t.notViewed : when(quote.first_viewed_at)}</dd>
            </div>
            <div>
              <dt>{t.lastViewed}</dt>
              <dd>{when(quote.last_viewed_at)}</dd>
            </div>
            <div>
              <dt>{t.viewCount}</dt>
              <dd data-testid="view-count">{quote.view_count}</dd>
            </div>
            <div>
              <dt>{d.quotes.validUntil}</dt>
              <dd>{quote.valid_until ?? d.common.none}</dd>
            </div>
            <div>
              <dt>{t.revisionNo}</dt>
              <dd>{quote.revision}</dd>
            </div>
            {email && (
              <div>
                <dt>{t.clientEmail}</dt>
                <dd data-testid="client-email-state" data-state={email.state}>
                  {t.emailState[email.state]}
                  {emailReason ? ` (${emailReason})` : ''}
                  {email.at !== null ? ` · ${formatDateTime(email.at)} UTC` : ''}
                </dd>
              </div>
            )}
          </dl>
        </section>
      </div>

      {revisions.length > 0 && (
        <section className="card">
          <h2>{t.revisions}</h2>
          {revisions.map((r) => (
            <div key={r.id} className="revision" data-testid="revision-request">
              <p className="small muted" style={{ margin: 0 }}>
                {formatDateTime(r.created_at)} UTC · {r.author || quote.client_name} · {t.revisionNo} {r.quote_revision}
                {r.ip ? ` · ${r.ip}` : ''}
                {r.recipient_gen > 0 && r.recipient_gen !== quote.recipient_gen && (
                  <>
                    {' '}
                    <span className="tag" data-testid="previous-recipient">
                      {t.previousRecipient}
                    </span>
                  </>
                )}
              </p>
              <p className="terms" style={{ margin: '4px 0 0' }}>
                {r.comment}
              </p>
            </div>
          ))}
        </section>
      )}

      {signature && (
        <section className="card" data-testid="signature-card">
          <h2>{t.signature}</h2>
          <dl className="meta">
            <div>
              <dt>{t.signedBy}</dt>
              <dd data-testid="signed-by">
                {signature.signer_name}
                {signature.signer_title ? `, ${signature.signer_title}` : ''}
              </dd>
            </div>
            <div>
              <dt>{t.signedAt}</dt>
              <dd>{when(signature.signed_at)}</dd>
            </div>
            <div>
              <dt>{t.signedIp}</dt>
              <dd className="mono">{signature.ip ?? d.common.none}</dd>
            </div>
            <div>
              <dt>{t.method}</dt>
              <dd>{d.cert.methods[signature.kind]}</dd>
            </div>
            <div className="wide">
              <dt>{t.docHash}</dt>
              <dd className="mono hash" data-testid="doc-hash">
                {signature.doc_hash}
              </dd>
            </div>
          </dl>
        </section>
      )}

      <section className="card">
        <div className="table-wrap">
          <table className="quote-table">
            <thead>
              <tr>
                <th>{b.itemName}</th>
                <th className="num">{b.quantity}</th>
                <th className="num">{b.unitPrice}</th>
                <th className="num">{b.amount}</th>
              </tr>
            </thead>
            <tbody>
              {items.map((i) => (
                <tr key={i.id} data-testid="item-row" data-kind={i.kind} className={i.kind === 'addon' && !i.selected ? 'muted' : undefined}>
                  <td>
                    <strong>{i.name}</strong>{' '}
                    {i.kind === 'addon' && (
                      <span className="tag" data-testid="addon-tag" data-selected={Boolean(i.selected)}>
                        {d.cert.addonTag} {i.selected ? '✓' : '—'}
                      </span>
                    )}
                    {i.description && <div className="muted small">{i.description}</div>}
                  </td>
                  <td className="num">{formatQuantity(i.quantity_milli)}</td>
                  <td className="num">{money(i.unit_price)}</td>
                  <td className="num">{money(lineTotal(i))}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <dl className="totals">
          <dt>{b.subtotal}</dt>
          <dd>{money(totals.subtotal)}</dd>
          {totals.discount > 0 && (
            <>
              <dt>{b.discount}</dt>
              <dd>−{money(totals.discount)}</dd>
            </>
          )}
          {quote.tax_rate_bp > 0 && (
            <>
              <dt>
                {b.tax} ({formatPercent(quote.tax_rate_bp)}%)
              </dt>
              <dd>{money(totals.tax)}</dd>
            </>
          )}
          <dt className="grand">{b.total}</dt>
          <dd className="grand" data-testid="quote-total">
            {money(totals.total)}
          </dd>
        </dl>
        {quote.terms && (
          <>
            <h3>{b.terms}</h3>
            <p className="terms">{quote.terms}</p>
          </>
        )}
      </section>

      <section className="card">
        <h2>{t.activity}</h2>
        {activity.length === 0 ? (
          <p className="empty">{t.activityEmpty}</p>
        ) : (
          <div className="table-wrap">
            <table>
              <tbody>
                {activity.map((a) => (
                  <tr key={a.id} data-testid="activity-row" data-action={a.action}>
                    <td className="small" style={{ whiteSpace: 'nowrap' }}>
                      {formatDateTime(a.created_at)}
                    </td>
                    <td>{d.auditActions[a.action as AuditAction] ?? a.action}</td>
                    <td className="small">
                      <span className="tag">{d.audit.actorTypes[a.actor_type]}</span> {a.actor_label}
                    </td>
                    <td className="mono">{a.ip ?? d.common.none}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
