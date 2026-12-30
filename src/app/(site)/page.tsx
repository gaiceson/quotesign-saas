import Link from 'next/link';
import { PricingCards } from '@/components/PricingCards';
import { SampleSheet } from '@/components/SampleSheet';
import { getI18n } from '@/lib/i18n/server';

export default async function LandingPage() {
  const { d, locale } = await getI18n();
  const l = d.landing;
  return (
    <>
      <div className="wrap hero">
        <div>
          <span className="eyebrow">{l.eyebrow}</span>
          <h1>{l.heroTitle}</h1>
          <p className="lede">{l.heroSub}</p>
          <div className="row">
            <Link href="/signup" className="btn btn-lg">
              {l.ctaPrimary}
            </Link>
            <Link href="/#pricing" className="btn btn-lg btn-ghost">
              {l.ctaSecondary}
            </Link>
          </div>
          <p className="muted small" style={{ marginTop: 14 }}>
            {l.noCard}
          </p>
        </div>
        <SampleSheet d={d} locale={locale} />
      </div>

      <section className="section" id="features">
        <div className="wrap">
          <p className="muted">{l.audience}</p>
          <h2>{l.featuresTitle}</h2>
          <div className="grid-3">
            {l.features.map((f) => (
              <div className="card" key={f.title}>
                <h3>{f.title}</h3>
                <p className="muted" style={{ margin: 0 }}>
                  {f.body}
                </p>
              </div>
            ))}
          </div>
        </div>
      </section>

      <section className="section">
        <div className="wrap">
          <h2>{l.howTitle}</h2>
          <div className="grid-3">
            {l.steps.map((step, i) => (
              <div key={step.title}>
                <div className="step-num">{String(i + 1).padStart(2, '0')}</div>
                <h3>{step.title}</h3>
                <p className="muted">{step.body}</p>
              </div>
            ))}
          </div>
        </div>
      </section>

      <section className="section" id="pricing">
        <div className="wrap">
          <h2>{l.pricingTitle}</h2>
          <p className="muted">{l.pricingSub}</p>
          <PricingCards d={d} />
        </div>
      </section>
    </>
  );
}
