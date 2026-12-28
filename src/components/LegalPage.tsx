import { getDict } from '@/lib/i18n';
import { BUSINESS, getLegal, LEGAL_UPDATED, type LegalDoc } from '@/lib/i18n/legal';

/** The English original is the text that applies, whatever language the interface is in. */
export function LegalPage({ doc }: { doc: LegalDoc }) {
  const d = getDict('en');
  const content = getLegal(doc, 'en');
  return (
    <article className="narrow legal section" lang="en">
      <h1>{content.title}</h1>
      <p className="muted small">
        {d.legal.lastUpdated}: {LEGAL_UPDATED}
      </p>
      <p>{content.intro}</p>
      {content.sections.map((s) => (
        <section key={s.heading}>
          <h2>{s.heading}</h2>
          {s.body.map((p) => (
            <p key={p}>{p}</p>
          ))}
        </section>
      ))}
      <section>
        <h2>{d.legal.businessInfo}</h2>
        <dl>
          <dt>{d.footer.company}</dt>
          <dd>{BUSINESS.name}</dd>
          <dt>{d.footer.representative}</dt>
          <dd>{BUSINESS.representative}</dd>
          <dt>{d.footer.regNo}</dt>
          <dd>{BUSINESS.regNo}</dd>
          <dt>{d.footer.address}</dt>
          <dd>
            {BUSINESS.address}
            <br />
            {BUSINESS.addressEn}
          </dd>
          <dt>{d.footer.contact}</dt>
          <dd>
            <a href={`mailto:${BUSINESS.email}`}>{BUSINESS.email}</a>
          </dd>
        </dl>
      </section>
    </article>
  );
}
