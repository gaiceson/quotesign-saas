import type { Metadata } from 'next';
import type { CSSProperties } from 'react';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { Flash, type SearchParams } from '@/components/Flash';
import { I18nProvider } from '@/components/I18nProvider';
import { LangSelect } from '@/components/LangSelect';
import { CertificateView } from '@/components/CertificateView';
import { PrintButton } from '@/components/PrintButton';
import { getDb } from '@/lib/db';
import { getPortalI18n } from '@/lib/i18n/server';
import { getBranding } from '@/lib/services/branding';
import { parseSnapshot } from '@/lib/services/portal';
import { resolveQuote } from '@/lib/services/quotes';

export async function generateMetadata({ params }: { params: Promise<{ token: string }> }): Promise<Metadata> {
  const portal = resolveQuote(getDb(), (await params).token);
  const { d } = await getPortalI18n(portal?.quote.locale ?? 'en');
  // "same-origin": the link never reaches another site, and the signing form still states its Origin.
  return { title: d.meta.certificate, robots: { index: false, follow: false }, referrer: 'same-origin' };
}

/** Print-ready proof of acceptance for whoever holds the client link. */
export default async function CertificatePage({ params, searchParams }: { params: Promise<{ token: string }>; searchParams: Promise<SearchParams> }) {
  const { token } = await params;
  const portal = resolveQuote(getDb(), token);
  if (!portal?.signature) notFound();
  const { quote, workspace, signature } = portal;
  const { d, locale } = await getPortalI18n(quote.locale);
  const t = d.cert;
  const snap = parseSnapshot(signature);
  const branding = getBranding(workspace);
  const accent = branding.color ? ({ '--portal-accent': branding.color } as CSSProperties) : undefined;

  return (
    <I18nProvider locale={locale} d={d}>
      <div className="portal certificate" style={accent} lang={locale}>
        <header className="portal-head">
          <div className="narrow">
            {/* eslint-disable-next-line @next/next/no-img-element -- tenant logo served from a token-authorised route */}
            {branding.hasLogo && <img src={`/api/q/${token}/logo`} alt="" />}
            <span className="portal-org">{snap.seller.name}</span>
            <span className="grow" />
            <LangSelect />
          </div>
        </header>

        <main id="main" className="narrow stack" style={{ padding: '28px 0 48px' }}>
          <div className="no-print">
            <Flash d={d} params={await searchParams} />
          </div>
          <div className="row between no-print">
            <Link href={`/q/${token}`}>← {t.backToQuote}</Link>
            <PrintButton />
          </div>

          <CertificateView d={d} signature={signature} fallbackCurrency={quote.currency} />
        </main>
      </div>
    </I18nProvider>
  );
}
