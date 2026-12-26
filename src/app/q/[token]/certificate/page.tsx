import type { Metadata } from 'next';
import type { CSSProperties } from 'react';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { Flash, type SearchParams } from '@/components/Flash';
import { LangToggle } from '@/components/LangToggle';
import { PrintButton } from '@/components/PrintButton';
import { getDb } from '@/lib/db';
import { getPortalI18n } from '@/lib/i18n/server';
import { formatMoney, formatPercent, formatQuantity, isCurrency } from '@/lib/money';
import { getBranding } from '@/lib/services/branding';
import { parseSnapshot, verifySignature } from '@/lib/services/portal';
import { resolveQuote } from '@/lib/services/quotes';

export const metadata: Metadata = { title: 'Signed certificate', robots: { index: false, follow: false }, referrer: 'no-referrer' };

/**
 * Print-ready proof of acceptance. Everything shown comes from the snapshot
 * stored at signing time — never from the live quote — so it always matches
 * the recorded SHA-256.
 */
export default async function CertificatePage({ params, searchParams }: { params: Promise<{ token: string }>; searchParams: Promise<SearchParams> }) {
  const { token } = await params;
  const portal = resolveQuote(getDb(), token);
  if (!portal?.signature) notFound();
  const { quote, workspace, signature } = portal;
  const { d, locale } = await getPortalI18n(quote.locale);
  const t = d.cert;
  const p = d.portal;
  const snap = parseSnapshot(signature);
  const currency = isCurrency(snap.quote.currency) ? snap.quote.currency : quote.currency;
  const money = (minor: number) => formatMoney(minor, currency);
  const accepted = snap.items.filter((i) => i.selected);
  const declined = snap.items.filter((i) => !i.selected);
  const intact = verifySignature(signature);
  const branding = getBranding(workspace);
  const accent = branding.color ? ({ '--portal-accent': branding.color } as CSSProperties) : undefined;

  return (
    <div className="portal certificate" style={accent} lang={locale}>
      <header className="portal-head">
        <div className="narrow">
          {/* eslint-disable-next-line @next/next/no-img-element -- tenant logo served from a token-authorised route */}
          {branding.hasLogo && <img src={`/api/q/${token}/logo`} alt="" />}
          <span className="portal-org">{snap.seller.name}</span>
          <span className="grow" />
          <span className="no-print">
            <LangToggle locale={locale} label={d.common.language} />
          </span>
        </div>
      </header>

      <main id="main" className="narrow stack" style={{ padding: '28px 0 48px' }}>
        <div className="no-print">
          <Flash d={d} params={await searchParams} />
        </div>
        <div className="row between no-print">
          <Link href={`/q/${token}`}>← {t.backToQuote}</Link>
          <PrintButton label={t.print} />
        </div>

        <section className="card" data-testid="certificate">
          <p className="eyebrow">QuoteSign</p>
          <h1>{t.title}</h1>
          <p className="muted">{t.subtitle}</p>
          <dl className="meta">
            <div>
              <dt>{t.quote}</dt>
              <dd>
                <span className="mono">{snap.quote.number}</span> · {snap.quote.title}
              </dd>
            </div>
            <div>
              <dt>{t.seller}</dt>
              <dd>{snap.seller.name}</dd>
            </div>
            <div>
              <dt>{t.client}</dt>
              <dd>
                {snap.client.name}
                {snap.client.company ? ` · ${snap.client.company}` : ''}
              </dd>
            </div>
            {snap.quote.validUntil && (
              <div>
                <dt>{p.validUntil}</dt>
                <dd>{snap.quote.validUntil}</dd>
              </div>
            )}
          </dl>
        </section>

        <section className="card">
          <h2>{t.acceptedItems}</h2>
          <div className="table-wrap">
            <table className="quote-table">
              <thead>
                <tr>
                  <th>{p.item}</th>
                  <th className="num">{p.quantity}</th>
                  <th className="num">{p.unitPrice}</th>
                  <th className="num">{p.amount}</th>
                </tr>
              </thead>
              <tbody>
                {accepted.map((i, n) => (
                  <tr key={n} data-testid="cert-item" data-kind={i.kind}>
                    <td>
                      <strong>{i.name}</strong> {i.kind === 'addon' && <span className="tag">{t.addonTag}</span>}
                      {i.description && <div className="muted small">{i.description}</div>}
                    </td>
                    <td className="num">{formatQuantity(i.quantityMilli)}</td>
                    <td className="num">{money(i.unitPrice)}</td>
                    <td className="num">{money(i.total)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <dl className="totals">
            <dt>{p.subtotal}</dt>
            <dd>{money(snap.totals.subtotal)}</dd>
            {snap.totals.discount > 0 && (
              <>
                <dt>{p.discount}</dt>
                <dd>−{money(snap.totals.discount)}</dd>
              </>
            )}
            {snap.pricing.taxRateBp > 0 && (
              <>
                <dt>
                  {p.tax} ({formatPercent(snap.pricing.taxRateBp)}%)
                </dt>
                <dd>{money(snap.totals.tax)}</dd>
              </>
            )}
            <dt className="grand">{p.total}</dt>
            <dd className="grand" data-testid="cert-total">
              {money(snap.totals.total)}
            </dd>
          </dl>
          {declined.length > 0 && (
            <p className="muted small" data-testid="cert-declined">
              {t.declinedAddons}: {declined.map((i) => i.name).join(', ')}
            </p>
          )}
        </section>

        {snap.quote.terms && (
          <section className="card">
            <h2>{p.terms}</h2>
            <p className="terms">{snap.quote.terms}</p>
          </section>
        )}

        <section className="card">
          <h2>{t.signatureBlock}</h2>
          <div className="sig-view" data-testid="cert-signature" data-kind={signature.kind}>
            {signature.kind === 'drawn' && signature.image ? (
              // eslint-disable-next-line @next/next/no-img-element -- inline PNG captured from the signature canvas
              <img src={`data:image/png;base64,${Buffer.from(signature.image).toString('base64')}`} alt={`${t.signatureBlock}: ${signature.signer_name}`} />
            ) : (
              <span className="typed-signature">{signature.typed_text}</span>
            )}
          </div>
          <dl className="meta audit-meta">
            <div>
              <dt>{t.signer}</dt>
              <dd data-testid="cert-signer">{signature.signer_name}</dd>
            </div>
            {signature.signer_title && (
              <div>
                <dt>{t.signerTitle}</dt>
                <dd>{signature.signer_title}</dd>
              </div>
            )}
            <div>
              <dt>{t.signedAt}</dt>
              <dd data-testid="cert-signed-at">{new Date(signature.signed_at).toISOString()}</dd>
            </div>
            <div>
              <dt>{t.ip}</dt>
              <dd className="mono" data-testid="cert-ip">
                {signature.ip ?? d.common.none}
              </dd>
            </div>
            <div>
              <dt>{t.method}</dt>
              <dd>{t.methods[signature.kind]}</dd>
            </div>
            <div>
              <dt>{t.revisionNo}</dt>
              <dd>{snap.quote.revision}</dd>
            </div>
            <div>
              <dt>{t.recordId}</dt>
              <dd className="mono">{signature.id}</dd>
            </div>
            <div className="wide">
              <dt>{t.docHash}</dt>
              <dd className="mono hash" data-testid="cert-hash">
                {signature.doc_hash}
              </dd>
            </div>
          </dl>
          <p className={intact ? 'small ok-text' : 'flash flash-error'} data-testid="cert-integrity" data-intact={intact}>
            {intact ? `✓ ${t.verified}` : t.tampered}
          </p>
          <p className="hint">{t.footnote}</p>
        </section>
      </main>
    </div>
  );
}
