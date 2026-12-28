import { QuoteBuilder } from '@/components/QuoteBuilder';
import { requireAuth } from '@/lib/auth/current';
import { addDays, todayIso } from '@/lib/dates';
import { getI18n } from '@/lib/i18n/server';
import { limitsFor } from '@/lib/plans';
import type { QuoteFormValues } from '@/lib/services/quotes';
import { toLocale } from '@/lib/validate';

export default async function NewQuotePage() {
  const { workspace } = await requireAuth();
  const { d, locale } = await getI18n();
  const today = todayIso();
  const initial: QuoteFormValues = {
    title: '',
    clientName: '',
    clientCompany: '',
    clientEmail: '',
    locale: toLocale(locale),
    currency: locale === 'ko' ? 'KRW' : 'USD',
    taxRate: '',
    discountType: 'none',
    discountValue: '',
    validUntil: addDays(today, 30),
    terms: '',
    items: [{ kind: 'line', name: '', description: '', quantity: '1', unitPrice: '', selected: false }],
  };

  return (
    <div className="stack">
      <header className="page-head">
        <h1>{d.builder.newTitle}</h1>
      </header>
      <QuoteBuilder initial={initial} isDraft addonsAllowed={limitsFor(workspace).addons} today={today} cancelHref="/dashboard/quotes" />
    </div>
  );
}
