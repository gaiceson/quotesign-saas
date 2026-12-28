import type { Metadata } from 'next';
import type { CSSProperties } from 'react';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { Flash, type SearchParams } from '@/components/Flash';
import { I18nProvider } from '@/components/I18nProvider';
import { LangSelect } from '@/components/LangSelect';
import { QuotePortal, type PortalMode } from '@/components/QuotePortal';
import { LegalLinks } from '@/components/SiteChrome';
import { StatusBadge } from '@/components/StatusBadge';
import { getAuth, requestIp } from '@/lib/auth/current';
import { displayStatus, todayIso } from '@/lib/dates';
import { getDb } from '@/lib/db';
import { getPortalI18n } from '@/lib/i18n/server';
import { getBranding } from '@/lib/services/branding';
import { lastRevisionRequest, recordView } from '@/lib/services/portal';
import { resolveQuote } from '@/lib/services/quotes';

export async function generateMetadata({ params }: { params: Promise<{ token: string }> }): Promise<Metadata> {
  const portal = resolveQuote(getDb(), (await params).token);
  const { d } = await getPortalI18n(portal?.quote.locale ?? 'en');
  // "same-origin": the link never reaches another site, and the signing form still states its Origin.
  return { title: d.meta.quote, robots: { index: false, follow: false }, referrer: 'same-origin' };
}

/** Login-free client portal. The token in the URL is the only credential. */
export default async function QuotePortalPage({ params, searchParams }: { params: Promise<{ token: string }>; searchParams: Promise<SearchParams> }) {
  const { token } = await params;
  const db = getDb();
  const portal = resolveQuote(db, token);
  if (!portal) notFound();
  const { quote, workspace, items } = portal;

  // Members of the sending workspace preview the quote without being counted as a client view.
  const auth = await getAuth();
  const isOwner = auth?.workspace.id === workspace.id;
  if (quote.status === 'draft' && !isOwner) notFound();
  if (!isOwner) recordView(db, portal, await requestIp());

  const { d, locale } = await getPortalI18n(quote.locale);
  const t = d.portal;
  const status = displayStatus(quote, todayIso());
  const mode: PortalMode = isOwner ? 'preview' : status === 'sent' || status === 'viewed' ? 'open' : status === 'expired' ? 'expired' : 'locked';
  const branding = getBranding(workspace);
  const accent = branding.color ? ({ '--portal-accent': branding.color } as CSSProperties) : undefined;
  const lastRequest = status === 'revision_requested' ? lastRevisionRequest(db, quote) : null;

  return (
    <I18nProvider locale={locale} d={d}>
      <div className="portal" style={accent} lang={locale}>
        <header className="portal-head">
          <div className="narrow">
            {/* eslint-disable-next-line @next/next/no-img-element -- tenant logo served from a token-authorised route */}
            {branding.hasLogo && <img src={`/api/q/${token}/logo`} alt="" />}
            <span className="portal-org" data-testid="portal-org">
              {workspace.name}
            </span>
            <span className="grow" />
            <LangSelect />
          </div>
        </header>

        <main id="main" className="narrow stack" style={{ padding: '28px 0 48px' }}>
          {isOwner && (
            <p className="notice" data-testid="preview-notice">
              {quote.status === 'draft' ? t.previewDraft : t.previewOwner}
            </p>
          )}
          <Flash d={d} params={await searchParams} />

          <section className="card quote-head">
            <div className="row between">
              <span className="mono muted" data-testid="quote-number">
                {quote.number}
              </span>
              <StatusBadge d={d} status={status} />
            </div>
            <h1>{quote.title}</h1>
            <dl className="meta">
              <div>
                <dt>{t.quoteFrom}</dt>
                <dd>{workspace.name}</dd>
              </div>
              <div>
                <dt>{t.preparedFor}</dt>
                <dd data-testid="client-name">
                  {quote.client_name}
                  {quote.client_company ? ` · ${quote.client_company}` : ''}
                </dd>
              </div>
              {quote.valid_until && (
                <div>
                  <dt>{t.validUntil}</dt>
                  <dd>{quote.valid_until}</dd>
                </div>
              )}
            </dl>
          </section>

          {status === 'accepted' && (
            <div className="flash flash-ok" data-testid="accepted-notice">
              {t.statusAccepted}{' '}
              <Link href={`/q/${token}/certificate`} data-testid="certificate-link">
                {t.viewCertificate}
              </Link>
            </div>
          )}
          {status === 'expired' && (
            <p className="reason" data-testid="expired-notice">
              <strong>
                {t.statusExpired} {quote.valid_until}.
              </strong>{' '}
              {t.statusExpiredHint}
            </p>
          )}
          {status === 'revision_requested' && (
            <div className="notice" data-testid="revision-notice">
              <p style={{ marginBottom: lastRequest ? undefined : 0 }}>{t.statusRevision}</p>
              {lastRequest && (
                <p className="terms" style={{ margin: 0 }}>
                  <strong>{t.yourRequest}:</strong> {lastRequest.comment}
                </p>
              )}
            </div>
          )}

          <QuotePortal
            token={token}
            revision={quote.revision}
            mode={mode}
            currency={quote.currency}
            pricing={{ discount_type: quote.discount_type, discount_value: quote.discount_value, tax_rate_bp: quote.tax_rate_bp }}
            items={items.map((i) => ({ id: i.id, kind: i.kind, name: i.name, description: i.description, quantity_milli: i.quantity_milli, unit_price: i.unit_price, selected: Boolean(i.selected) }))}
            terms={quote.terms}
            defaultSigner={quote.client_name}
          />

          <footer className="small muted row no-print">
            <span>
              {t.poweredBy} <Link href="/">QuoteSign</Link>
            </span>
            <span>{t.privacyNote}</span>
            <LegalLinks d={d} />
          </footer>
        </main>
      </div>
    </I18nProvider>
  );
}
