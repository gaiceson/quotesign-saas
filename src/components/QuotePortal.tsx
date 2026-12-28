'use client';

import { useMemo, useState, type FormEvent } from 'react';
import { formatMoney, formatPercent, formatQuantity, type Currency } from '@/lib/money';
import { computeTotals, lineTotal, type ItemKind, type Pricing } from '@/lib/quote-math';
import { useI18n } from './I18nProvider';
import { SignaturePad } from './SignaturePad';

export interface PortalItem {
  id: string;
  kind: ItemKind;
  name: string;
  description: string;
  quantity_milli: number;
  unit_price: number;
  selected: boolean;
}

/**
 * - `open`: the client can toggle add-ons, sign, or request a revision.
 * - `preview`: add-ons toggle (to try the maths) but nothing can be submitted.
 * - `expired`: read-only, but a revision (extension) can still be requested.
 * - `locked`: read-only (accepted, or waiting on a requested revision).
 */
export type PortalMode = 'open' | 'preview' | 'expired' | 'locked';

const SIGN_FORM = 'sign-form';

export function QuotePortal({
  token,
  revision,
  mode,
  currency,
  pricing,
  items,
  terms,
  defaultSigner,
}: {
  token: string;
  revision: number;
  mode: PortalMode;
  currency: Currency;
  pricing: Pricing;
  items: PortalItem[];
  terms: string;
  defaultSigner: string;
}) {
  const { d } = useI18n();
  const t = d.portal;
  const [selected, setSelected] = useState<Set<string>>(() => new Set(items.filter((i) => i.kind === 'addon' && i.selected).map((i) => i.id)));
  const [signMode, setSignMode] = useState<'drawn' | 'typed'>('drawn');
  const [hasInk, setHasInk] = useState(false);
  const [signError, setSignError] = useState(false);
  const totals = useMemo(() => computeTotals(items, selected, pricing), [items, selected, pricing]);
  const lines = items.filter((i) => i.kind === 'line');
  const addons = items.filter((i) => i.kind === 'addon');
  const canToggle = mode === 'open' || mode === 'preview';
  const money = (minor: number) => formatMoney(minor, currency);

  const toggle = (id: string, on: boolean) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (on) next.add(id);
      else next.delete(id);
      return next;
    });

  const onSign = (e: FormEvent<HTMLFormElement>) => {
    if (signMode === 'drawn' && !hasInk) {
      e.preventDefault();
      setSignError(true);
    }
  };

  return (
    <>
      <section className="card">
        <div className="table-wrap">
          <table className="quote-table">
            <thead>
              <tr>
                <th>{t.item}</th>
                <th className="num">{t.quantity}</th>
                <th className="num">{t.unitPrice}</th>
                <th className="num">{t.amount}</th>
              </tr>
            </thead>
            <tbody>
              {lines.map((i) => (
                <tr key={i.id} data-testid="line-item">
                  <td>
                    <strong>{i.name}</strong>
                    {i.description && <div className="muted small">{i.description}</div>}
                  </td>
                  <td className="num">{formatQuantity(i.quantity_milli)}</td>
                  <td className="num">{money(i.unit_price)}</td>
                  <td className="num">{money(lineTotal(i))}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        {addons.length > 0 && (
          <div className="addons" data-testid="addons">
            <h2>{t.addonsTitle}</h2>
            {canToggle && <p className="muted small">{t.addonsHint}</p>}
            {addons.map((i) => {
              const on = selected.has(i.id);
              return (
                <label key={i.id} className={`addon${on ? ' addon-on' : ''}`} data-testid="addon" data-selected={on}>
                  <input type="checkbox" name="addon" value={i.id} form={SIGN_FORM} checked={on} disabled={!canToggle} onChange={(e) => toggle(i.id, e.target.checked)} />
                  <span className="grow">
                    <strong>{i.name}</strong>
                    {i.description && <span className="muted small"> — {i.description}</span>}
                    {i.quantity_milli !== 1000 && (
                      <span className="muted small">
                        {' '}
                        ({formatQuantity(i.quantity_milli)} × {money(i.unit_price)})
                      </span>
                    )}
                  </span>
                  <span className="num">+{money(lineTotal(i))}</span>
                </label>
              );
            })}
          </div>
        )}

        <dl className="totals" data-testid="totals" aria-live="polite">
          <dt>{t.subtotal}</dt>
          <dd data-testid="subtotal">{money(totals.subtotal)}</dd>
          {totals.discount > 0 && (
            <>
              <dt>
                {t.discount}
                {pricing.discount_type === 'percent' ? ` (${formatPercent(pricing.discount_value)}%)` : ''}
              </dt>
              <dd data-testid="discount">−{money(totals.discount)}</dd>
            </>
          )}
          {pricing.tax_rate_bp > 0 && (
            <>
              <dt>
                {t.tax} ({formatPercent(pricing.tax_rate_bp)}%)
              </dt>
              <dd data-testid="tax">{money(totals.tax)}</dd>
            </>
          )}
          <dt className="grand">{t.total}</dt>
          <dd className="grand" data-testid="total">
            {money(totals.total)}
          </dd>
        </dl>
      </section>

      {terms && (
        <section className="card">
          <h2>{t.terms}</h2>
          <p className="terms" data-testid="terms">
            {terms}
          </p>
        </section>
      )}

      {mode === 'open' && (
        <section className="card sign" id="sign">
          <h2>{t.signTitle}</h2>
          <p className="muted">{t.signIntro}</p>
          <form id={SIGN_FORM} method="post" action={`/api/q/${token}/sign`} onSubmit={onSign}>
            <input type="hidden" name="revision" value={revision} />
            <div className="form-grid">
              <div>
                <label htmlFor="signerName">{t.signerName}</label>
                <input id="signerName" name="signerName" type="text" required maxLength={120} autoComplete="name" placeholder={t.signerNamePlaceholder} defaultValue={defaultSigner} />
              </div>
              <div>
                <label htmlFor="signerTitle">{t.signerTitle}</label>
                <input id="signerTitle" name="signerTitle" type="text" maxLength={100} autoComplete="organization-title" placeholder={t.signerTitlePlaceholder} />
              </div>
            </div>

            <fieldset className="sig-mode">
              <legend>{t.signatureLabel}</legend>
              <label className="check">
                <input type="radio" name="signatureKind" value="drawn" checked={signMode === 'drawn'} onChange={() => setSignMode('drawn')} /> {t.modeDraw}
              </label>
              <label className="check">
                <input type="radio" name="signatureKind" value="typed" checked={signMode === 'typed'} onChange={() => setSignMode('typed')} /> {t.modeType}
              </label>
            </fieldset>

            <div hidden={signMode !== 'drawn'}>
              <p className="hint">{t.drawHint}</p>
              <SignaturePad
                name="signatureData"
                label={t.signatureLabel}
                clearLabel={t.clear}
                onInkChange={(ink) => {
                  setHasInk(ink);
                  if (ink) setSignError(false);
                }}
              />
            </div>
            {signMode === 'typed' && (
              <div className="field">
                <label htmlFor="typedSignature">{t.typedLabel}</label>
                <input id="typedSignature" name="typedSignature" type="text" className="typed-signature" required maxLength={100} autoComplete="off" placeholder={t.signerNamePlaceholder} />
              </div>
            )}
            {signError && (
              <p className="flash flash-error" role="alert" data-testid="sign-error">
                {d.errors.signature_required}
              </p>
            )}

            <label className="check consent">
              <input type="checkbox" name="consent" required /> <span>{t.consent}</span>
            </label>
            <div className="row" style={{ marginTop: 14 }}>
              <button className="btn btn-lg btn-accept" data-testid="accept-button">
                {t.acceptCta} · {money(totals.total)}
              </button>
            </div>
            <p className="hint">{t.acceptNote}</p>
          </form>
        </section>
      )}

      {(mode === 'open' || mode === 'expired') && (
        <section className="card">
          <details data-testid="revision-box">
            <summary>
              <strong>{t.revisionTitle}</strong>
            </summary>
            <p className="muted" style={{ marginTop: 10 }}>
              {t.revisionIntro}
            </p>
            <form method="post" action={`/api/q/${token}/revision`}>
              <input type="hidden" name="revision" value={revision} />
              <div className="field">
                <label htmlFor="revisionAuthor">{t.revisionName}</label>
                <input id="revisionAuthor" name="author" type="text" maxLength={100} autoComplete="name" placeholder={t.signerNamePlaceholder} />
              </div>
              <div className="field">
                <label htmlFor="revisionComment">{t.revisionComment}</label>
                <textarea id="revisionComment" name="comment" rows={4} required maxLength={2000} placeholder={t.revisionPlaceholder} />
              </div>
              <button className="btn btn-ghost">{t.revisionCta}</button>
            </form>
          </details>
        </section>
      )}
    </>
  );
}
