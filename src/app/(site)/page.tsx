import Link from 'next/link';
import { PricingCards } from '@/components/PricingCards';
import { getI18n } from '@/lib/i18n/server';
import { formatMoney, type Currency } from '@/lib/money';

/** Static illustration of a quote: [line prices], [add-on price, ticked?]. */
const SAMPLE: Record<'en' | 'ko', { currency: Currency; lines: number[]; addons: [number, boolean][] }> = {
  en: { currency: 'USD', lines: [240_000, 380_000, 920_000], addons: [[45_000, true], [150_000, false]] },
  ko: { currency: 'KRW', lines: [3_000_000, 4_500_000, 11_000_000], addons: [[550_000, true], [1_800_000, false]] },
};

export default async function LandingPage() {
  const { d, locale } = await getI18n();
  const l = d.landing;
  const s = SAMPLE[locale === 'ko' ? 'ko' : 'en'];
  const total = s.lines.reduce((a, b) => a + b, 0) + s.addons.reduce((a, [price, on]) => a + (on ? price : 0), 0);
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
        <div className="sheet" aria-hidden="true">
          <p className="sheet-title">{l.sample.title}</p>
          <ul>
            {l.sample.lines.map((name, i) => (
              <li key={name}>
                <span>{name}</span>
                <span className="num">{formatMoney(s.lines[i] ?? 0, s.currency)}</span>
              </li>
            ))}
            {l.sample.addons.map((name, i) => {
              const [price, on] = s.addons[i] ?? [0, false];
              return (
                <li key={name} className={on ? 'sheet-addon on' : 'sheet-addon'}>
                  <span>
                    <span className="tick">{on ? '✓' : ''}</span> {name} <span className="tag">{l.sample.optional}</span>
                  </span>
                  <span className="num">+{formatMoney(price, s.currency)}</span>
                </li>
              );
            })}
          </ul>
          <div className="sheet-total">
            <span>{l.sample.total}</span>
            <strong>{formatMoney(total, s.currency)}</strong>
          </div>
          <div className="sheet-sign">
            <span className="scribble">Jordan Lee</span>
            <span className="btn btn-sm btn-accept">{l.sample.sign}</span>
          </div>
        </div>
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
