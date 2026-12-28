import Link from 'next/link';
import { createSampleQuoteAction } from '@/app/actions';
import type { Dict } from '@/lib/i18n';

const STEP_LINKS = ['/dashboard/quotes/new', '/dashboard/quotes', '/dashboard/audit'];

/** What the service does and how to start, shown while a workspace has no quotes. */
export function Onboarding({ d }: { d: Dict }) {
  const t = d.dash.onboarding;
  return (
    <section className="card onboarding" data-testid="onboarding">
      <h2>{t.title}</h2>
      <p>{t.intro}</p>
      <ol className="step-cards">
        {t.steps.map((step, i) => (
          <li key={step.title}>
            <Link href={STEP_LINKS[i]!} data-testid={`onboarding-step-${i + 1}`}>
              <span className="step-badge" aria-hidden="true">
                {i + 1}
              </span>
              <strong>{step.title}</strong>
              <span className="small muted">{step.body}</span>
            </Link>
          </li>
        ))}
      </ol>
      <div className="row">
        <Link href="/dashboard/quotes/new" className="btn btn-lg" data-testid="onboarding-create">
          + {t.create}
        </Link>
        <form action={createSampleQuoteAction}>
          <button className="btn btn-lg btn-ghost" data-testid="onboarding-sample">
            {t.trySample}
          </button>
        </form>
      </div>
      <p className="hint">{t.sampleHint}</p>
    </section>
  );
}
