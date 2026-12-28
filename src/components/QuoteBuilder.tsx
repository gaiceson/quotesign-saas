'use client';

import Link from 'next/link';
import { useActionState, useMemo, useRef, useState, type ChangeEvent } from 'react';
import { saveQuoteAction, type SaveQuoteState } from '@/app/actions';
import { CURRENCIES, formatMoney, parseDecimal, parseMoney, type Currency } from '@/lib/money';
import { computeTotals, lineTotal, MAX_ITEMS, type DiscountType, type ItemKind } from '@/lib/quote-math';
import type { QuoteFormValues } from '@/lib/services/quotes';
import { useI18n } from './I18nProvider';

interface Row {
  key: number;
  kind: ItemKind;
  name: string;
  description: string;
  quantity: string;
  unitPrice: string;
  selected: boolean;
}

const INITIAL: SaveQuoteState = { error: null };

/**
 * Quote editor: client details, line items, optional add-ons, tax, discount and
 * terms, with a live summary. Rows are posted as one JSON field; the server
 * re-validates and recomputes everything.
 */
export function QuoteBuilder({
  initial,
  quoteId,
  isDraft,
  addonsAllowed,
  today,
  cancelHref,
}: {
  initial: QuoteFormValues;
  quoteId?: string;
  isDraft: boolean;
  addonsAllowed: boolean;
  today: string;
  cancelHref: string;
}) {
  const { d } = useI18n();
  const t = d.builder;
  const [state, formAction, pending] = useActionState(saveQuoteAction, INITIAL);
  const nextKey = useRef(initial.items.length);
  const [rows, setRows] = useState<Row[]>(() => initial.items.map((it, key) => ({ ...it, key })));
  const [currency, setCurrency] = useState<Currency>(initial.currency);
  const [taxRate, setTaxRate] = useState(initial.taxRate);
  const [discountType, setDiscountType] = useState<DiscountType>(initial.discountType);
  const [discountValue, setDiscountValue] = useState(initial.discountValue);
  // Controlled on purpose: React resets uncontrolled fields after a form action, which would wipe the form on a validation error.
  const [text, setText] = useState({
    title: initial.title,
    validUntil: initial.validUntil,
    clientName: initial.clientName,
    clientCompany: initial.clientCompany,
    clientEmail: initial.clientEmail,
    locale: initial.locale as string,
    terms: initial.terms,
  });
  const bind = (key: keyof typeof text) => ({
    name: key,
    value: text[key],
    onChange: (e: ChangeEvent<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>) => setText((prev) => ({ ...prev, [key]: e.target.value })),
  });

  const priced = useMemo(
    () => rows.map((r) => ({ id: String(r.key), kind: r.kind, quantity_milli: parseDecimal(r.quantity, 3) ?? 0, unit_price: parseMoney(r.unitPrice, currency) ?? 0 })),
    [rows, currency],
  );
  const totals = useMemo(() => {
    const discount = discountType === 'percent' ? (parseDecimal(discountValue, 2) ?? 0) : discountType === 'fixed' ? (parseMoney(discountValue, currency) ?? 0) : 0;
    return computeTotals(
      priced,
      rows.filter((r) => r.kind === 'addon' && r.selected).map((r) => String(r.key)),
      { discount_type: discountType, discount_value: Math.min(discount, discountType === 'percent' ? 10_000 : Number.MAX_SAFE_INTEGER), tax_rate_bp: Math.min(parseDecimal(taxRate, 2) ?? 0, 10_000) },
    );
  }, [priced, rows, discountType, discountValue, taxRate, currency]);

  const add = (kind: ItemKind) => setRows((rs) => (rs.length >= MAX_ITEMS ? rs : [...rs, { key: nextKey.current++, kind, name: '', description: '', quantity: '1', unitPrice: '', selected: false }]));
  const remove = (key: number) => setRows((rs) => rs.filter((r) => r.key !== key));
  const patch = (key: number, change: Partial<Row>) => setRows((rs) => rs.map((r) => (r.key === key ? { ...r, ...change } : r)));
  const payload = JSON.stringify(rows.map(({ kind, name, description, quantity, unitPrice, selected }) => ({ kind, name, description, quantity, unitPrice, selected })));
  const section = (kind: ItemKind) => {
    const list = rows.filter((r) => r.kind === kind);
    return (
      <div className="items" data-testid={`rows-${kind}`}>
        {list.map((r, i) => {
          const n = i + 1;
          return (
            <div className="item-row" key={r.key} data-testid={`row-${kind}`}>
              <input type="text" aria-label={`${t.itemName} ${n}`} placeholder={t.itemName} required maxLength={200} value={r.name} onChange={(e) => patch(r.key, { name: e.target.value })} />
              <input type="text" aria-label={`${t.itemDescription} ${n}`} placeholder={t.itemDescription} maxLength={500} value={r.description} onChange={(e) => patch(r.key, { description: e.target.value })} />
              <input type="text" inputMode="decimal" aria-label={`${t.quantity} ${n}`} placeholder={t.quantity} required value={r.quantity} onChange={(e) => patch(r.key, { quantity: e.target.value })} />
              <input type="text" inputMode="decimal" aria-label={`${t.unitPrice} ${n}`} placeholder={t.unitPrice} required value={r.unitPrice} onChange={(e) => patch(r.key, { unitPrice: e.target.value })} />
              <output className="item-amount" aria-label={`${t.amount} ${n}`}>
                {formatMoney(lineTotal(priced.find((p) => p.id === String(r.key))!), currency)}
              </output>
              {kind === 'addon' && (
                <label className="check">
                  <input type="checkbox" checked={r.selected} onChange={(e) => patch(r.key, { selected: e.target.checked })} /> {t.preselected}
                </label>
              )}
              <button type="button" className="btn btn-ghost btn-sm" onClick={() => remove(r.key)} aria-label={`${t.remove} ${n}`}>
                {t.remove}
              </button>
            </div>
          );
        })}
      </div>
    );
  };

  return (
    <form action={formAction} className="stack builder">
      {quoteId && <input type="hidden" name="id" value={quoteId} />}
      <input type="hidden" name="items" value={payload} readOnly />

      {state.error && (
        <p className="flash flash-error" role="alert" data-testid="flash-error">
          {d.errors[state.error]}
        </p>
      )}

      <section className="card">
        <h2>{t.sectionQuote}</h2>
        <div className="form-grid">
          <div style={{ gridColumn: '1 / -1' }}>
            <label htmlFor="title">{t.title}</label>
            <input id="title" type="text" required maxLength={160} placeholder={t.titlePlaceholder} {...bind('title')} />
          </div>
          <div>
            <label htmlFor="currency">{t.currency}</label>
            <select id="currency" name="currency" value={currency} onChange={(e) => setCurrency(e.target.value as Currency)}>
              {CURRENCIES.map((c) => (
                <option key={c} value={c}>
                  {c}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label htmlFor="validUntil">{t.validUntil}</label>
            <input id="validUntil" type="date" min={today} {...bind('validUntil')} />
          </div>
        </div>
      </section>

      <section className="card">
        <h2>{t.sectionClient}</h2>
        <div className="form-grid">
          <div>
            <label htmlFor="clientName">{t.clientName}</label>
            <input id="clientName" type="text" required maxLength={120} placeholder={t.clientNamePlaceholder} {...bind('clientName')} />
          </div>
          <div>
            <label htmlFor="clientCompany">{t.clientCompany}</label>
            <input id="clientCompany" type="text" maxLength={120} placeholder={t.clientCompanyPlaceholder} {...bind('clientCompany')} />
          </div>
          <div>
            <label htmlFor="clientEmail">{t.clientEmail}</label>
            <input id="clientEmail" type="email" maxLength={254} placeholder={t.clientEmailPlaceholder} {...bind('clientEmail')} aria-describedby="clientEmail-hint" />
            <p className="hint" id="clientEmail-hint">
              {t.clientEmailHint}
            </p>
          </div>
          <div>
            <label htmlFor="locale">{t.locale}</label>
            <select id="locale" {...bind('locale')}>
              <option value="en">English</option>
              <option value="ko">한국어</option>
            </select>
          </div>
        </div>
      </section>

      <section className="card">
        <h2>{t.sectionItems}</h2>
        {section('line')}
        <button type="button" className="btn btn-ghost btn-sm" onClick={() => add('line')}>
          + {t.addItem}
        </button>
      </section>

      <section className="card">
        <h2>{t.sectionAddons}</h2>
        {addonsAllowed ? (
          <>
            <p className="muted small">{t.addonsHint}</p>
            {section('addon')}
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => add('addon')}>
              + {t.addAddon}
            </button>
          </>
        ) : (
          <div className="notice" data-testid="addons-locked">
            <p>{t.addonsLocked}</p>
            <Link href="/dashboard/billing" className="btn btn-sm">
              Business →
            </Link>
          </div>
        )}
      </section>

      <section className="card">
        <h2>{t.sectionPricing}</h2>
        <div className="form-grid">
          <div>
            <label htmlFor="taxRate">{t.taxRate}</label>
            <input id="taxRate" name="taxRate" type="text" inputMode="decimal" placeholder="0" value={taxRate} onChange={(e) => setTaxRate(e.target.value)} />
          </div>
          <div>
            <label htmlFor="discountType">{t.discountType}</label>
            <select id="discountType" name="discountType" value={discountType} onChange={(e) => setDiscountType(e.target.value as DiscountType)}>
              <option value="none">{t.discountNone}</option>
              <option value="percent">{t.discountPercent}</option>
              <option value="fixed">{t.discountFixed}</option>
            </select>
          </div>
          {discountType !== 'none' && (
            <div>
              <label htmlFor="discountValue">{t.discountValue}</label>
              <input id="discountValue" name="discountValue" type="text" inputMode="decimal" placeholder={discountType === 'percent' ? '10' : '100'} value={discountValue} onChange={(e) => setDiscountValue(e.target.value)} />
            </div>
          )}
          <div style={{ gridColumn: '1 / -1' }}>
            <label htmlFor="terms">{t.terms}</label>
            <textarea id="terms" rows={5} maxLength={5000} placeholder={t.termsPlaceholder} {...bind('terms')} />
          </div>
        </div>
      </section>

      <section className="card">
        <h2>{t.summary}</h2>
        <dl className="totals" data-testid="builder-totals">
          <dt>{t.subtotal}</dt>
          <dd>{formatMoney(totals.subtotal, currency)}</dd>
          {totals.discount > 0 && (
            <>
              <dt>{t.discount}</dt>
              <dd>−{formatMoney(totals.discount, currency)}</dd>
            </>
          )}
          {totals.tax > 0 && (
            <>
              <dt>{t.tax}</dt>
              <dd>{formatMoney(totals.tax, currency)}</dd>
            </>
          )}
          <dt className="grand">{t.total}</dt>
          <dd className="grand" data-testid="builder-total">
            {formatMoney(totals.total, currency)}
          </dd>
        </dl>
        <div className="row" style={{ marginTop: 16 }}>
          <button className="btn btn-ghost" type="submit" name="intent" value="draft" disabled={pending}>
            {isDraft ? t.saveDraft : t.saveChanges}
          </button>
          <button className="btn" type="submit" name="intent" value="send" disabled={pending}>
            {t.saveAndSend}
          </button>
          <Link href={cancelHref} className="small">
            {t.cancel}
          </Link>
        </div>
      </section>
    </form>
  );
}
