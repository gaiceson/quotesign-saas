import { notFound, redirect } from 'next/navigation';
import { QuoteBuilder } from '@/components/QuoteBuilder';
import { requireAuth } from '@/lib/auth/current';
import { todayIso } from '@/lib/dates';
import { getDb } from '@/lib/db';
import { getI18n } from '@/lib/i18n/server';
import { limitsFor } from '@/lib/plans';
import { getQuoteDetail, toFormValues } from '@/lib/services/quotes';

export default async function EditQuotePage({ params }: { params: Promise<{ id: string }> }) {
  const { workspace } = await requireAuth();
  const { id } = await params;
  const detail = getQuoteDetail(getDb(), workspace.id, id);
  if (!detail) notFound();
  const { quote, items } = detail;
  // Accepted and archived quotes are immutable.
  if (quote.status === 'accepted' || quote.archived_at !== null) redirect(`/dashboard/quotes/${quote.id}?error=invalid_state`);
  const { d } = await getI18n();
  const isDraft = quote.status === 'draft';

  return (
    <div className="stack">
      <header className="page-head">
        <h1>
          {d.builder.editTitle} <span className="mono muted">{quote.number}</span>
        </h1>
        {!isDraft && <p className="muted">{d.builder.editSentHint}</p>}
      </header>
      <QuoteBuilder
        t={d.builder}
        errors={d.errors}
        initial={toFormValues(quote, items)}
        quoteId={quote.id}
        isDraft={isDraft}
        // Keep existing add-ons editable after a downgrade; the server still enforces the plan on save.
        addonsAllowed={limitsFor(workspace).addons || items.some((i) => i.kind === 'addon')}
        today={todayIso()}
        cancelHref={`/dashboard/quotes/${quote.id}`}
      />
    </div>
  );
}
