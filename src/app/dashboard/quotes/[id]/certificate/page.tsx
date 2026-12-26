import Link from 'next/link';
import { notFound } from 'next/navigation';
import { CertificateView } from '@/components/CertificateView';
import { PrintButton } from '@/components/PrintButton';
import { requireAuth } from '@/lib/auth/current';
import { getDb } from '@/lib/db';
import { getI18n } from '@/lib/i18n/server';
import { getQuoteDetail } from '@/lib/services/quotes';

/**
 * The seller's own copy of the signed certificate. Unlike the client link it
 * keeps working after the quote is archived or its link is regenerated, so the
 * evidence of acceptance is never lost to housekeeping.
 */
export default async function QuoteCertificatePage({ params }: { params: Promise<{ id: string }> }) {
  const { workspace } = await requireAuth();
  const { id } = await params;
  const detail = getQuoteDetail(getDb(), workspace.id, id);
  if (!detail?.signature) notFound();
  const { d } = await getI18n();

  return (
    <div className="stack certificate">
      <div className="row between no-print">
        <Link href={`/dashboard/quotes/${detail.quote.id}`}>← {d.cert.backToQuote}</Link>
        <PrintButton label={d.cert.print} />
      </div>
      <CertificateView d={d} signature={detail.signature} fallbackCurrency={detail.quote.currency} />
    </div>
  );
}
