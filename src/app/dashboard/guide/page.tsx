import Link from 'next/link';
import { createSampleQuoteAction } from '@/app/actions';
import { ContactButton } from '@/components/ContactButton';
import { SampleSheet } from '@/components/SampleSheet';
import { requireAuth } from '@/lib/auth/current';
import { getDb } from '@/lib/db';
import { getI18n } from '@/lib/i18n/server';
import { listQuotes, quoteProgress, quotePath } from '@/lib/services/quotes';

const STEP_LINKS = ['/dashboard/settings', '/dashboard/quotes/new', '/dashboard/quotes', '/dashboard/quotes?status=accepted'];

export default async function GuidePage() {
  const { user, workspace } = await requireAuth();
  const { d, locale } = await getI18n();
  const t = d.guide;
  const db = getDb();
  const progress = quoteProgress(db, workspace.id);
  // A social sign-up names the workspace after the user until they enter their company.
  const done = [workspace.name !== user.name || workspace.brand_logo_key !== null, progress.created, progress.sent, progress.signed];
  const [latest] = listQuotes(db, workspace.id, 'all', undefined, 1);
  const faqLinks: Record<number, [string, string]> = { 3: ['/terms', d.footer.terms], 4: ['/dashboard/billing', d.nav.billing] };

  return (
    <div className="stack guide">
      <header className="page-head">
        <h1>{t.title}</h1>
        <p className="muted">{t.subtitle}</p>
      </header>

      <section data-testid="guide-glossary">
        <h2>{t.glossaryTitle}</h2>
        <dl className="grid-3 glossary">
          {t.glossary.map((g) => (
            <div className="card" key={g.term}>
              <dt>{g.term}</dt>
              <dd className="muted">{g.body}</dd>
            </div>
          ))}
        </dl>
      </section>

      <section className="card" data-testid="guide-checklist">
        <h2>{t.checklistTitle}</h2>
        <ol className="checklist">
          {t.checklist.map((step, i) => (
            <li key={step.title} data-testid={`guide-step-${i + 1}`} data-done={done[i]}>
              <span className={done[i] ? 'step-badge done' : 'step-badge'} aria-hidden="true">
                {done[i] ? '✓' : i + 1}
              </span>
              <div>
                <strong>{step.title}</strong> {done[i] && <span className="tag">{t.done}</span>}
                <p className="small muted">{step.body}</p>
              </div>
              <Link href={STEP_LINKS[i]!} className="btn btn-ghost btn-sm" aria-label={`${t.go}: ${step.title}`}>
                {t.go} →
              </Link>
            </li>
          ))}
        </ol>
      </section>

      <section className="card grid-2 guide-preview" data-testid="guide-preview">
        <div>
          <h2>{t.previewTitle}</h2>
          <p>{t.previewBody}</p>
          <ul className="tip-list">
            {t.previewPoints.map((p) => (
              <li key={p}>{p}</li>
            ))}
          </ul>
          {latest ? (
            <Link href={quotePath(db, latest)} className="btn" data-testid="guide-preview-link">
              {d.quotes.detail.preview}
            </Link>
          ) : (
            <form action={createSampleQuoteAction}>
              <button className="btn" data-testid="guide-sample">
                {d.dash.onboarding.trySample}
              </button>
              <p className="hint">{d.dash.onboarding.sampleHint}</p>
            </form>
          )}
        </div>
        <SampleSheet d={d} locale={locale} />
      </section>

      <section className="card" data-testid="guide-faq">
        <h2>{t.faqTitle}</h2>
        {t.faq.map((f, i) => (
          <details className="faq" key={f.q}>
            <summary>{f.q}</summary>
            <p>
              {f.a}{' '}
              {faqLinks[i] && <Link href={faqLinks[i][0]}>{faqLinks[i][1]}</Link>}
            </p>
          </details>
        ))}
        <div className="row between guide-contact">
          <span>{t.contactPrompt}</span>
          <ContactButton className="btn btn-sm" />
        </div>
      </section>
    </div>
  );
}
