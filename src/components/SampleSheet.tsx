import type { Dict } from '@/lib/i18n';
import { formatMoney } from '@/lib/money';
import { sampleAmounts } from '@/lib/sample-quote';
import type { Locale } from '@/lib/types';

/** Static illustration of the page a client signs. */
export function SampleSheet({ d, locale }: { d: Dict; locale: Locale }) {
  const t = d.landing.sample;
  const s = sampleAmounts(locale);
  const total = s.lines.reduce((a, b) => a + b, 0) + s.addons.reduce((a, [price, on]) => a + (on ? price : 0), 0);
  return (
  <div className="sheet" aria-hidden="true">
    <p className="sheet-title">{t.title}</p>
    <ul>
      {t.lines.map((name, i) => (
        <li key={name}>
          <span>{name}</span>
          <span className="num">{formatMoney(s.lines[i] ?? 0, s.currency)}</span>
        </li>
      ))}
      {t.addons.map((name, i) => {
        const [price, on] = s.addons[i] ?? [0, false];
        return (
          <li key={name} className={on ? 'sheet-addon on' : 'sheet-addon'}>
            <span>
              <span className="tick">{on ? '✓' : ''}</span> {name} <span className="tag">{t.optional}</span>
            </span>
            <span className="num">+{formatMoney(price, s.currency)}</span>
          </li>
        );
      })}
    </ul>
    <div className="sheet-total">
      <span>{t.total}</span>
      <strong>{formatMoney(total, s.currency)}</strong>
    </div>
    <div className="sheet-sign">
      <span className="scribble">Jordan Lee</span>
      <span className="btn btn-sm btn-accept">{t.sign}</span>
    </div>
  </div>
  );
}
