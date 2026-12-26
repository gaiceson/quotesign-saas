import { beforeEach, describe, expect, it } from 'vitest';
import type { Db } from '@/lib/db';
import { listAudit, listEntityAudit } from '@/lib/audit';
import { LIMITS } from '@/lib/rate-limit';
import {
  archiveQuote,
  countActiveQuotes,
  createQuote,
  deleteDraft,
  duplicateQuote,
  getQuote,
  getQuoteDetail,
  listQuotes,
  listQuotesPage,
  quoteLink,
  quotesCsvRows,
  quoteStats,
  regenerateLink,
  resendQuoteEmail,
  resolveQuote,
  sendQuote,
  toFormValues,
  updateQuote,
} from '@/lib/services/quotes';
import { CLIENT_LINK } from '@/lib/email/send';
import { lastRevisionRequest, recordView, requestRevision } from '@/lib/services/portal';
import { renameWorkspace } from '@/lib/services/branding';
import { ADDONS, NOW, DAY, accept, count, detailOf, expectCode, makeScenario, makeTenant, outbox, quoteInput, reload, setPlan, testDb } from '../helpers';

let db: Db;
beforeEach(() => {
  db = testDb();
});

const TODAY = '2027-03-10';

describe('creating quotes', () => {
  it('creates a numbered draft with its items and totals', async () => {
    const t = await makeTenant(db);
    const id = createQuote(db, t.workspace, t.actor, quoteInput(), { now: NOW });
    const d = getQuoteDetail(db, t.workspace.id, id)!;
    expect(d.quote).toMatchObject({ number: 'Q-0001', status: 'draft', revision: 1, currency: 'USD', tax_rate_bp: 1000, valid_until: '2027-04-09', sent_at: null, created_by: t.user.id });
    expect(d.items.map((i) => [i.kind, i.name, i.quantity_milli, i.unit_price])).toEqual([
      ['line', 'Design', 1000, 100_000],
      ['line', 'Development', 2000, 25_000],
    ]);
    expect(d.totals).toEqual({ lines: 150_000, addons: 0, subtotal: 150_000, discount: 0, tax: 15_000, total: 165_000 });
    expect(outbox(db)).toHaveLength(0);
    expect(listAudit(db, t.workspace.id).map((a) => a.action)).toContain('quote.created');
  });

  it('numbers quotes sequentially per workspace', async () => {
    const a = await makeTenant(db);
    const b = await makeTenant(db);
    const numbers = [a, a, b].map((t) => getQuote(db, t.workspace.id, createQuote(db, t.workspace, t.actor, quoteInput(), { now: NOW }))!.number);
    expect(numbers).toEqual(['Q-0001', 'Q-0002', 'Q-0001']);
  });

  it('keeps numbering after a draft is deleted', async () => {
    const t = await makeTenant(db);
    const first = createQuote(db, t.workspace, t.actor, quoteInput(), { now: NOW });
    deleteDraft(db, t.workspace.id, t.actor, first);
    const second = createQuote(db, t.workspace, t.actor, quoteInput(), { now: NOW });
    expect(getQuote(db, t.workspace.id, second)!.number).toBe('Q-0002');
  });

  it('sends on creation: issues the magic link and emails the client', async () => {
    const s = await makeScenario(db);
    expect(s.detail.quote).toMatchObject({ status: 'sent', sent_at: NOW });
    const [mail] = outbox(db, 'quote_sent');
    expect(mail).toMatchObject({ to_email: 'jordan@acme.example', locale: 'en' });
    expect(mail!.subject).toContain('Q-0001');
    expect(mail!.body).toContain('$1,650.00');
    // The link itself is never stored; it is filled in when the email is delivered.
    expect(mail!.body).toContain(CLIENT_LINK);
    expect(mail!.body).not.toContain(s.token);
    expect(db.prepare('SELECT quote_id, recipient_gen FROM email_outbox WHERE template = ?').get('quote_sent')).toEqual({ quote_id: s.quoteId, recipient_gen: 1 });
    expect(listEntityAudit(db, s.workspace.id, s.quoteId).map((a) => a.action)).toEqual(['quote.sent', 'quote.created']);
  });

  it('sends without an email when the client has no address on file', async () => {
    const s = await makeScenario(db, { input: { clientEmail: '' } });
    expect(s.detail.quote.status).toBe('sent');
    expect(outbox(db)).toHaveLength(0);
    expect(resolveQuote(db, s.token)).not.toBeNull();
  });

  it('writes the client email in the quote language', async () => {
    await makeScenario(db, { input: { locale: 'ko', currency: 'KRW', items: [{ kind: 'line', name: '디자인', quantity: '1', unitPrice: '1,200,000' }] } });
    const [mail] = outbox(db, 'quote_sent');
    expect(mail!.locale).toBe('ko');
    expect(mail!.subject).toMatch(/[가-힣]/);
    expect(mail!.body).toContain('₩1,320,000');
  });

  it('stores fractional quantities and rounds the line total', async () => {
    const t = await makeTenant(db);
    const id = createQuote(db, t.workspace, t.actor, quoteInput({ taxRate: '', items: [{ kind: 'line', name: 'Hours', quantity: '1.5', unitPrice: '99.99' }] }), { now: NOW });
    const d = getQuoteDetail(db, t.workspace.id, id)!;
    expect(d.items[0]).toMatchObject({ quantity_milli: 1500, unit_price: 9_999 });
    expect(d.totals.total).toBe(14_999);
  });

  it('applies percentage and fixed discounts before tax', async () => {
    const t = await makeTenant(db);
    const pct = createQuote(db, t.workspace, t.actor, quoteInput({ discountType: 'percent', discountValue: '10' }), { now: NOW });
    const fixed = createQuote(db, t.workspace, t.actor, quoteInput({ discountType: 'fixed', discountValue: '200' }), { now: NOW });
    expect(getQuoteDetail(db, t.workspace.id, pct)!.totals).toMatchObject({ discount: 15_000, tax: 13_500, total: 148_500 });
    expect(getQuoteDetail(db, t.workspace.id, fixed)!.totals).toMatchObject({ discount: 20_000, tax: 13_000, total: 143_000 });
  });

  it('treats an empty or zero discount as no discount', async () => {
    const t = await makeTenant(db);
    const id = createQuote(db, t.workspace, t.actor, quoteInput({ discountType: 'percent', discountValue: '0' }), { now: NOW });
    expect(getQuote(db, t.workspace.id, id)).toMatchObject({ discount_type: 'none', discount_value: 0 });
  });

  it('normalises the client email and collapses whitespace in names', async () => {
    const t = await makeTenant(db);
    const id = createQuote(db, t.workspace, t.actor, quoteInput({ clientEmail: '  Jordan@ACME.example ', title: '  Website   redesign ' }), { now: NOW });
    expect(getQuote(db, t.workspace.id, id)).toMatchObject({ client_email: 'jordan@acme.example', title: 'Website redesign' });
  });

  const line = { kind: 'line', name: 'Work', quantity: '1', unitPrice: '100' };
  it.each([
    ['no items', { items: [] }, 'items_required'],
    ['items that are not a list', { items: 'nope' }, 'invalid_input'],
    ['an unknown item kind', { items: [{ ...line, kind: 'bonus' }] }, 'invalid_input'],
    ['an unnamed item', { items: [{ ...line, name: ' ' }] }, 'name_required'],
    ['a zero quantity', { items: [{ ...line, quantity: '0' }] }, 'quantity_invalid'],
    ['a negative quantity', { items: [{ ...line, quantity: '-1' }] }, 'quantity_invalid'],
    ['a too precise quantity', { items: [{ ...line, quantity: '1.2345' }] }, 'quantity_invalid'],
    ['a non-numeric price', { items: [{ ...line, unitPrice: 'abc' }] }, 'amount_invalid'],
    ['a negative price', { items: [{ ...line, unitPrice: '-5' }] }, 'amount_invalid'],
    ['fractional won', { currency: 'KRW', items: [{ ...line, unitPrice: '10.5' }] }, 'amount_invalid'],
    ['an absurd line total', { items: [{ ...line, quantity: '1000000', unitPrice: '999999999' }] }, 'amount_too_large'],
    ['more than 100 items', { items: Array.from({ length: 101 }, () => line) }, 'too_many_items'],
    ['an unsupported currency', { currency: 'JPY' }, 'currency_invalid'],
    ['a tax rate above 100%', { taxRate: '101' }, 'tax_invalid'],
    ['a non-numeric tax rate', { taxRate: 'ten' }, 'tax_invalid'],
    ['a discount above 100%', { discountType: 'percent', discountValue: '150' }, 'discount_invalid'],
    ['a malformed discount', { discountType: 'fixed', discountValue: '1.999' }, 'discount_invalid'],
    ['an impossible date', { validUntil: '2027-02-30' }, 'date_invalid'],
    ['a date in the past', { validUntil: '2027-03-09' }, 'date_past'],
    ['a malformed client email', { clientEmail: 'not-an-email' }, 'email_invalid'],
    ['a missing title', { title: '' }, 'name_required'],
    ['a missing client name', { clientName: '   ' }, 'name_required'],
    ['overlong terms', { terms: 'x'.repeat(5001) }, 'invalid_input'],
  ] as const)('rejects %s', async (_label, overrides, code) => {
    const t = await makeTenant(db);
    await expectCode(() => createQuote(db, t.workspace, t.actor, quoteInput(overrides as never), { now: NOW }), code);
    expect(count(db, 'quotes')).toBe(0);
    expect(count(db, 'quote_items')).toBe(0);
  });

  it('accepts a quote that is valid until today', async () => {
    const t = await makeTenant(db);
    const id = createQuote(db, t.workspace, t.actor, quoteInput({ validUntil: TODAY }), { send: true, now: NOW });
    expect(listQuotes(db, t.workspace.id, 'all', TODAY)[0]).toMatchObject({ id, display: 'sent' });
  });
});

describe('plan limits', () => {
  it('stops Free workspaces at 3 active quotes', async () => {
    const t = await makeTenant(db);
    for (let i = 0; i < 3; i++) createQuote(db, t.workspace, t.actor, quoteInput(), { now: NOW });
    await expectCode(() => createQuote(db, t.workspace, t.actor, quoteInput(), { now: NOW }), 'limit_quotes');
    expect(countActiveQuotes(db, t.workspace.id)).toBe(3);
  });

  it('frees a slot when a quote is accepted or archived', async () => {
    const s = await makeScenario(db);
    const second = createQuote(db, s.workspace, s.actor, quoteInput(), { now: NOW });
    createQuote(db, s.workspace, s.actor, quoteInput(), { now: NOW });
    await expectCode(() => createQuote(db, s.workspace, s.actor, quoteInput(), { now: NOW }), 'limit_quotes');

    accept(db, s);
    createQuote(db, s.workspace, s.actor, quoteInput(), { now: NOW });
    await expectCode(() => createQuote(db, s.workspace, s.actor, quoteInput(), { now: NOW }), 'limit_quotes');

    archiveQuote(db, s.workspace.id, s.actor, second, NOW);
    createQuote(db, s.workspace, s.actor, quoteInput(), { now: NOW });
    expect(countActiveQuotes(db, s.workspace.id)).toBe(3);
  });

  it('allows 50 active quotes on Pro and no cap on Business', async () => {
    const pro = await makeTenant(db, { plan: 'pro' });
    for (let i = 0; i < 50; i++) createQuote(db, pro.workspace, pro.actor, quoteInput(), { now: NOW });
    await expectCode(() => createQuote(db, pro.workspace, pro.actor, quoteInput(), { now: NOW }), 'limit_quotes');

    const biz = await makeTenant(db, { plan: 'business' });
    for (let i = 0; i < 60; i++) createQuote(db, biz.workspace, biz.actor, quoteInput(), { now: NOW });
    expect(countActiveQuotes(db, biz.workspace.id)).toBe(60);
  });

  it('applies the Free limit again once a cancelled plan has run out', async () => {
    const t = await makeTenant(db, { plan: 'pro' });
    for (let i = 0; i < 3; i++) createQuote(db, t.workspace, t.actor, quoteInput(), { now: NOW });
    db.prepare('UPDATE workspaces SET plan_expires_at = ? WHERE id = ?').run(NOW - 1, t.workspace.id);
    const lapsed = reload(db, t);
    await expectCode(() => createQuote(db, lapsed.workspace, lapsed.actor, quoteInput(), { now: NOW }), 'limit_quotes');
  });

  it.each(['free', 'pro'] as const)('reserves optional add-ons for Business (%s is refused)', async (plan) => {
    const t = await makeTenant(db, { plan });
    await expectCode(() => createQuote(db, t.workspace, t.actor, quoteInput({ items: [...(quoteInput().items as unknown[]), ...ADDONS] }), { now: NOW }), 'plan_required');
    expect(count(db, 'quotes')).toBe(0);
  });

  it('lets Business add optional add-ons with a seller default', async () => {
    const s = await makeScenario(db, { plan: 'business' });
    expect(s.detail.items.filter((i) => i.kind === 'addon').map((i) => [i.name, i.selected])).toEqual([
      ['Monthly maintenance', 1],
      ['Priority delivery', 0],
    ]);
    // Only the pre-selected add-on counts towards the quoted total.
    expect(s.detail.totals).toEqual({ lines: 150_000, addons: 30_000, subtotal: 180_000, discount: 0, tax: 18_000, total: 198_000 });
    expect(outbox(db, 'quote_sent')[0]!.body).toContain('$1,980.00');
  });

  it('requires at least one regular line even when add-ons are present', async () => {
    const t = await makeTenant(db, { plan: 'business' });
    await expectCode(() => createQuote(db, t.workspace, t.actor, quoteInput({ items: ADDONS }), { now: NOW }), 'items_required');
  });

  it('never marks a regular line as an optional selection', async () => {
    const t = await makeTenant(db);
    const id = createQuote(db, t.workspace, t.actor, quoteInput({ items: [{ kind: 'line', name: 'Work', quantity: '1', unitPrice: '10', selected: true }] }), { now: NOW });
    expect(getQuoteDetail(db, t.workspace.id, id)!.items[0]!.selected).toBe(0);
  });
});

describe('editing and sending', () => {
  it('replaces the content and bumps the revision', async () => {
    const s = await makeScenario(db, { send: false });
    updateQuote(db, s.workspace, s.actor, s.quoteId, quoteInput({ title: 'Website rebuild', items: [{ kind: 'line', name: 'Everything', quantity: '1', unitPrice: '2000' }] }), { now: NOW + 1 });
    const d = detailOf(db, s);
    expect(d.quote).toMatchObject({ title: 'Website rebuild', revision: 2, status: 'draft', updated_at: NOW + 1 });
    expect(d.items.map((i) => i.name)).toEqual(['Everything']);
    expect(d.totals.total).toBe(220_000);
    expect(count(db, 'quote_items')).toBe(1);
  });

  it('keeps the previous content when an edit is invalid', async () => {
    const s = await makeScenario(db, { send: false });
    await expectCode(() => updateQuote(db, s.workspace, s.actor, s.quoteId, quoteInput({ items: [] }), { now: NOW }), 'items_required');
    expect(detailOf(db, s)).toMatchObject({ quote: { revision: 1 }, totals: { total: 165_000 } });
  });

  it('can save and send in one step', async () => {
    const s = await makeScenario(db, { send: false });
    updateQuote(db, s.workspace, s.actor, s.quoteId, quoteInput({ title: 'Final offer' }), { send: true, now: NOW });
    expect(detailOf(db, s).quote).toMatchObject({ status: 'sent', revision: 2, sent_at: NOW });
    expect(outbox(db, 'quote_sent')[0]!.subject).toContain('Final offer');
  });

  it('sends a draft and refuses to send it twice', async () => {
    const s = await makeScenario(db, { send: false });
    expect(outbox(db)).toHaveLength(0);
    sendQuote(db, s.workspace, s.actor, s.quoteId, NOW);
    expect(detailOf(db, s).quote.status).toBe('sent');
    expect(outbox(db, 'quote_sent')).toHaveLength(1);
    await expectCode(() => sendQuote(db, s.workspace, s.actor, s.quoteId, NOW), 'invalid_state');
  });

  it('refuses to send a draft whose validity date has passed', async () => {
    const s = await makeScenario(db, { send: false });
    await expectCode(() => sendQuote(db, s.workspace, s.actor, s.quoteId, NOW + 40 * DAY), 'date_past');
    expect(detailOf(db, s).quote.status).toBe('draft');
  });

  it('makes accepted quotes immutable', async () => {
    const s = await makeScenario(db);
    accept(db, s);
    await expectCode(() => updateQuote(db, s.workspace, s.actor, s.quoteId, quoteInput({ title: 'Changed after signing' }), { now: NOW }), 'invalid_state');
    await expectCode(() => sendQuote(db, s.workspace, s.actor, s.quoteId, NOW), 'invalid_state');
    await expectCode(() => deleteDraft(db, s.workspace.id, s.actor, s.quoteId), 'invalid_state');
    expect(detailOf(db, s).quote).toMatchObject({ title: 'Website redesign', status: 'accepted' });
  });

  it('keeps add-ons a Business workspace saved from being edited in after a downgrade', async () => {
    const s = await makeScenario(db, { plan: 'business' });
    setPlan(db, s.workspace.id, 'free');
    const downgraded = reload(db, s);
    const withAddons = { items: [...(quoteInput().items as unknown[]), ...ADDONS] };
    await expectCode(() => updateQuote(db, downgraded.workspace, s.actor, s.quoteId, quoteInput(withAddons), { now: NOW }), 'plan_required');
    await expectCode(() => duplicateQuote(db, downgraded.workspace, s.actor, s.quoteId, NOW), 'plan_required');
    expect(detailOf(db, s).items).toHaveLength(4);
  });

  it('does not let a downgraded workspace issue a draft that still contains add-ons', async () => {
    const s = await makeScenario(db, { plan: 'business', send: false });
    setPlan(db, s.workspace.id, 'pro');
    const downgraded = reload(db, s);
    await expectCode(() => sendQuote(db, downgraded.workspace, s.actor, s.quoteId, NOW), 'plan_required');
    expect(detailOf(db, s).quote).toMatchObject({ status: 'draft', sent_at: null });
    // Removing the add-ons makes it sendable again.
    updateQuote(db, downgraded.workspace, s.actor, s.quoteId, quoteInput(), { send: true, now: NOW });
    expect(detailOf(db, s).quote.status).toBe('sent');
  });

  it('lets a quote that was issued with add-ons be re-sent after a downgrade', async () => {
    const s = await makeScenario(db, { plan: 'business' });
    requestRevision(db, { token: s.token, comment: 'Please extend the deadline', ip: '198.51.100.24', now: NOW });
    setPlan(db, s.workspace.id, 'free');
    sendQuote(db, reload(db, s).workspace, s.actor, s.quoteId, NOW);
    expect(detailOf(db, s).quote.status).toBe('sent');
  });

  it('re-sends the email within one per-quote allowance that includes the first send', async () => {
    const s = await makeScenario(db);
    const [limit] = LIMITS.quoteEmail;
    for (let i = 1; i < limit; i++) resendQuoteEmail(db, s.workspace, s.actor, s.quoteId, NOW);
    await expectCode(() => resendQuoteEmail(db, s.workspace, s.actor, s.quoteId, NOW), 'rate_limited');
    expect(outbox(db, 'quote_sent')).toHaveLength(limit);
    expect(count(db, 'audit_logs', `action = 'quote.email_sent'`)).toBe(limit - 1);
  });

  it('applies the same email allowance to Save & send, and keeps the quote unchanged when it is exhausted', async () => {
    const s = await makeScenario(db);
    const [limit, windowSec] = LIMITS.quoteEmail;
    for (let i = 1; i < limit; i++) updateQuote(db, s.workspace, s.actor, s.quoteId, quoteInput({ title: `Offer ${i}` }), { send: true, now: NOW });
    await expectCode(() => updateQuote(db, s.workspace, s.actor, s.quoteId, quoteInput({ title: 'One too many' }), { send: true, now: NOW }), 'rate_limited');
    expect(outbox(db, 'quote_sent')).toHaveLength(limit);
    expect(detailOf(db, s).quote).toMatchObject({ title: `Offer ${limit - 1}`, revision: limit });
    // Saving without sending is never blocked, and the allowance comes back with the next window.
    updateQuote(db, s.workspace, s.actor, s.quoteId, quoteInput({ title: 'Saved only' }), { now: NOW });
    updateQuote(db, s.workspace, s.actor, s.quoteId, quoteInput({ title: 'Next hour' }), { send: true, now: NOW + windowSec * 1000 });
    expect(outbox(db, 'quote_sent')).toHaveLength(limit + 1);
  });

  it('does not email-limit quotes that have no client address', async () => {
    const s = await makeScenario(db, { input: { clientEmail: '' } });
    for (let i = 0; i < LIMITS.quoteEmail[0] + 2; i++) updateQuote(db, s.workspace, s.actor, s.quoteId, quoteInput({ clientEmail: '', title: `Offer ${i}` }), { send: true, now: NOW });
    expect(detailOf(db, s).quote.status).toBe('sent');
  });

  it('issues a new link when an already-sent quote is re-addressed to another client', async () => {
    const s = await makeScenario(db);
    const saved = updateQuote(db, s.workspace, s.actor, s.quoteId, quoteInput({ clientName: 'Blake Roe', clientCompany: 'Other Co', clientEmail: 'blake@other.example' }), { send: true, now: NOW });
    expect(saved).toEqual({ linkReplaced: true });
    // The first client's link must neither show nor sign the second client's quote.
    expect(resolveQuote(db, s.token)).toBeNull();
    await expectCode(() => accept(db, s), 'link_invalid');
    const d = detailOf(db, s);
    expect(d.quote).toMatchObject({ token_version: 2, recipient_gen: 2, client_name: 'Blake Roe', status: 'sent' });
    const fresh = quoteLink(db, d.quote);
    expect(outbox(db, 'quote_sent').at(-1)).toMatchObject({ to_email: 'blake@other.example' });
    expect(db.prepare('SELECT recipient_gen FROM email_outbox WHERE template = ? ORDER BY id DESC').get('quote_sent')).toEqual({ recipient_gen: 2 });
    expect(resolveQuote(db, fresh.split('/q/')[1]!)?.quote.client_name).toBe('Blake Roe');
    const entry = listEntityAudit(db, s.workspace.id, s.quoteId).find((a) => a.action === 'quote.recipient_changed')!;
    expect(entry.detail).toBe('Q-0001 · Jordan Lee / Acme Inc. / jordan@acme.example → Blake Roe / Other Co / blake@other.example · new link issued, tracking reset');
  });

  it.each([
    ['name', { clientName: 'Jordan A. Lee' }],
    ['company', { clientCompany: 'Acme Holdings' }],
    ['email address', { clientEmail: 'jordan.lee@acme.example' }],
  ])('treats a changed client %s as a new recipient', async (_label, patch) => {
    const s = await makeScenario(db);
    expect(updateQuote(db, s.workspace, s.actor, s.quoteId, quoteInput(patch), { now: NOW })).toEqual({ linkReplaced: true });
    expect(resolveQuote(db, s.token)).toBeNull();
    expect(detailOf(db, s).quote).toMatchObject({ token_version: 2, recipient_gen: 2 });
  });

  it('starts tracking over for the new recipient and keeps the first one’s activity to the workspace', async () => {
    const s = await makeScenario(db);
    const opened = resolveQuote(db, s.token)!;
    expect(recordView(db, opened, '198.51.100.24', NOW + 60_000)).toBe(true);
    requestRevision(db, { token: s.token, comment: 'Our budget is 1,200 — confidential', author: 'Jordan', ip: '198.51.100.24', now: NOW + 120_000 });
    expect(detailOf(db, s).quote).toMatchObject({ status: 'revision_requested', view_count: 1 });
    expect(lastRevisionRequest(db, detailOf(db, s).quote)).toMatchObject({ comment: 'Our budget is 1,200 — confidential' });

    expect(updateQuote(db, s.workspace, s.actor, s.quoteId, quoteInput({ clientName: 'Blake Roe', clientEmail: 'blake@other.example' }), { now: NOW + 180_000 })).toEqual({ linkReplaced: true });
    const d = detailOf(db, s);
    expect(d.quote).toMatchObject({ status: 'sent', view_count: 0, first_viewed_at: null, last_viewed_at: null, recipient_gen: 2 });
    // The new recipient is never shown what the first one wrote …
    expect(lastRevisionRequest(db, d.quote)).toBeNull();
    // … while the workspace keeps it, marked as belonging to the earlier recipient.
    expect(d.revisions).toHaveLength(1);
    expect(d.revisions[0]).toMatchObject({ recipient_gen: 1 });
    // A page the first recipient still has open no longer counts as a view of this quote.
    expect(recordView(db, opened, '198.51.100.99', NOW + 240_000)).toBe(false);
    expect(detailOf(db, s).quote.view_count).toBe(0);

    // The new recipient's first view counts even from the address the first one used a moment ago (same office, same NAT).
    const fresh = resolveQuote(db, quoteLink(db, d.quote).split('/q/')[1]!)!;
    expect(recordView(db, fresh, '198.51.100.24', NOW + 300_000)).toBe(true);
    expect(recordView(db, fresh, '198.51.100.24', NOW + 301_000)).toBe(false);
    requestRevision(db, { token: quoteLink(db, d.quote).split('/q/')[1]!, comment: 'Can we start in May?', ip: '203.0.113.50', now: NOW + 360_000 });
    expect(lastRevisionRequest(db, detailOf(db, s).quote)).toMatchObject({ comment: 'Can we start in May?', recipient_gen: 2 });
    expect(detailOf(db, s).quote).toMatchObject({ status: 'revision_requested', view_count: 1, first_viewed_at: NOW + 300_000 });
    expect(outbox(db, 'quote_viewed')).toHaveLength(2);
  });

  it('does not count a view through a link that was regenerated after the page was loaded', async () => {
    const s = await makeScenario(db);
    const opened = resolveQuote(db, s.token)!;
    regenerateLink(db, s.workspace.id, s.actor, s.quoteId);
    expect(recordView(db, opened, '198.51.100.24', NOW + 60_000)).toBe(false);
    expect(detailOf(db, s).quote).toMatchObject({ status: 'sent', view_count: 0 });
  });

  it('keeps the link when only the content changes, and for drafts', async () => {
    const s = await makeScenario(db);
    updateQuote(db, s.workspace, s.actor, s.quoteId, quoteInput({ title: 'New title', taxRate: '5' }), { now: NOW });
    expect(resolveQuote(db, s.token)?.quote.title).toBe('New title');
    const draft = await makeScenario(db, { send: false });
    updateQuote(db, draft.workspace, draft.actor, draft.quoteId, quoteInput({ clientName: 'Someone Else' }), { now: NOW });
    expect(detailOf(db, draft).quote.token_version).toBe(1);
  });

  it('refuses to re-send drafts and quotes without a client email', async () => {
    const draft = await makeScenario(db, { send: false });
    await expectCode(() => resendQuoteEmail(db, draft.workspace, draft.actor, draft.quoteId, NOW), 'invalid_state');
    const noEmail = await makeScenario(db, { input: { clientEmail: '' } });
    await expectCode(() => resendQuoteEmail(db, noEmail.workspace, noEmail.actor, noEmail.quoteId, NOW), 'email_required');
  });

  it('pre-fills the builder with exactly what was saved', async () => {
    const s = await makeScenario(db, { plan: 'business', input: { taxRate: '7.5', discountType: 'fixed', discountValue: '99.90' } });
    const values = toFormValues(s.detail.quote, s.detail.items);
    expect(values).toMatchObject({ title: 'Website redesign', currency: 'USD', taxRate: '7.5', discountType: 'fixed', discountValue: '99.90', validUntil: '2027-04-09' });
    expect(values.items[1]).toEqual({ kind: 'line', name: 'Development', description: '', quantity: '2', unitPrice: '250.00', selected: false });
    expect(values.items[2]).toMatchObject({ kind: 'addon', unitPrice: '300.00', selected: true });
    // Saving the pre-filled values back must not change the money.
    updateQuote(db, s.workspace, s.actor, s.quoteId, values, { now: NOW });
    expect(detailOf(db, s).totals).toEqual(s.detail.totals);
  });
});

describe('magic links', () => {
  it('resolves the issued link and nothing else', async () => {
    const s = await makeScenario(db);
    expect(resolveQuote(db, s.token)?.quote.id).toBe(s.quoteId);
    const [id, sig] = s.token.split('.') as [string, string];
    const flipped = `${id}.${sig.slice(0, -1)}${sig.endsWith('A') ? 'B' : 'A'}`;
    for (const bad of ['', 'nope', id, `${id}.`, flipped, `${'x'.repeat(22)}.${sig}`, `${s.token}x`, `../${s.token}`]) expect(resolveQuote(db, bad)).toBeNull();
  });

  it('does not accept a token signed for another quote', async () => {
    const a = await makeScenario(db);
    const b = await makeScenario(db);
    const swapped = `${a.quoteId}.${b.token.split('.')[1]}`;
    expect(resolveQuote(db, swapped)).toBeNull();
  });

  it('revokes the old link when a new one is generated', async () => {
    const s = await makeScenario(db);
    const link = regenerateLink(db, s.workspace.id, s.actor, s.quoteId);
    expect(resolveQuote(db, s.token)).toBeNull();
    const fresh = link.slice(link.indexOf('/q/') + 3);
    expect(fresh).not.toBe(s.token);
    expect(resolveQuote(db, fresh)?.quote.id).toBe(s.quoteId);
    expect(link).toBe(quoteLink(db, detailOf(db, s).quote));
    await expectCode(() => accept(db, s), 'link_invalid');
  });

  it('has no link to regenerate for a draft', async () => {
    const s = await makeScenario(db, { send: false });
    await expectCode(() => regenerateLink(db, s.workspace.id, s.actor, s.quoteId), 'invalid_state');
  });

  it('disables the link when the quote is archived', async () => {
    const s = await makeScenario(db);
    archiveQuote(db, s.workspace.id, s.actor, s.quoteId, NOW);
    expect(resolveQuote(db, s.token)).toBeNull();
    await expectCode(() => archiveQuote(db, s.workspace.id, s.actor, s.quoteId, NOW), 'invalid_state');
    await expectCode(() => updateQuote(db, s.workspace, s.actor, s.quoteId, quoteInput(), { now: NOW }), 'invalid_state');
  });
});

describe('duplicate, archive and delete', () => {
  it('copies any quote into a fresh draft', async () => {
    const s = await makeScenario(db, { plan: 'business' });
    accept(db, s);
    const copyId = duplicateQuote(db, s.workspace, s.actor, s.quoteId, NOW);
    const copy = getQuoteDetail(db, s.workspace.id, copyId)!;
    expect(copy.quote).toMatchObject({ number: 'Q-0002', status: 'draft', revision: 1, view_count: 0, sent_at: null, accepted_at: null, title: 'Website redesign' });
    expect(copy.items.map((i) => [i.kind, i.name, i.unit_price])).toEqual(s.detail.items.map((i) => [i.kind, i.name, i.unit_price]));
    expect(copy.signature).toBeNull();
    expect(copy.items.every((i) => !s.detail.items.some((o) => o.id === i.id))).toBe(true);
  });

  it('drops an expired validity date from the copy', async () => {
    const s = await makeScenario(db);
    const copyId = duplicateQuote(db, s.workspace, s.actor, s.quoteId, NOW + 60 * DAY);
    expect(getQuote(db, s.workspace.id, copyId)!.valid_until).toBeNull();
  });

  it('counts a duplicate against the plan limit', async () => {
    const s = await makeScenario(db);
    duplicateQuote(db, s.workspace, s.actor, s.quoteId, NOW);
    duplicateQuote(db, s.workspace, s.actor, s.quoteId, NOW);
    await expectCode(() => duplicateQuote(db, s.workspace, s.actor, s.quoteId, NOW), 'limit_quotes');
  });

  it('deletes only drafts that were never sent', async () => {
    const draft = await makeScenario(db, { send: false });
    deleteDraft(db, draft.workspace.id, draft.actor, draft.quoteId);
    expect(count(db, 'quotes', 'id = ?', draft.quoteId)).toBe(0);
    expect(count(db, 'quote_items', 'quote_id = ?', draft.quoteId)).toBe(0);
    expect(listAudit(db, draft.workspace.id)[0]).toMatchObject({ action: 'quote.deleted', entity_id: draft.quoteId });

    const sent = await makeScenario(db);
    await expectCode(() => deleteDraft(db, sent.workspace.id, sent.actor, sent.quoteId), 'invalid_state');
  });

  it('keeps the signed record when an accepted quote is archived', async () => {
    const s = await makeScenario(db);
    accept(db, s);
    archiveQuote(db, s.workspace.id, s.actor, s.quoteId, NOW);
    expect(detailOf(db, s).signature).not.toBeNull();
    expect(listQuotes(db, s.workspace.id, 'archived', TODAY).map((q) => q.id)).toEqual([s.quoteId]);
    expect(listQuotes(db, s.workspace.id, 'all', TODAY)).toHaveLength(0);
  });
});

describe('listing, stats and CSV', () => {
  async function pipeline() {
    const s = await makeScenario(db, { plan: 'pro' });
    const make = (overrides = {}, send = true) => createQuote(db, s.workspace, s.actor, quoteInput(overrides), { send, now: NOW });
    const draft = make({}, false);
    const expired = make({ validUntil: '2027-03-12' });
    const won = make({ currency: 'KRW', taxRate: '', items: [{ kind: 'line', name: '컨설팅', quantity: '1', unitPrice: '2,000,000' }] });
    const wonDetail = getQuoteDetail(db, s.workspace.id, won)!;
    accept(db, { ...s, quoteId: won, detail: wonDetail, token: quoteLink(db, wonDetail.quote).split('/q/')[1]! });
    return { s, draft, expired, won };
  }

  it('derives the display status, newest first', async () => {
    const { s, draft, expired, won } = await pipeline();
    const later = '2027-03-13';
    const rows = listQuotes(db, s.workspace.id, 'all', later);
    expect(rows.map((r) => r.number)).toEqual(['Q-0004', 'Q-0003', 'Q-0002', 'Q-0001']);
    expect(Object.fromEntries(rows.map((r) => [r.id, r.display]))).toEqual({ [s.quoteId]: 'sent', [draft]: 'draft', [expired]: 'expired', [won]: 'accepted' });
    expect(rows.find((r) => r.id === won)!.total).toBe(2_000_000);
  });

  it('pages through the list and reports the full count', async () => {
    const { s, draft, expired, won } = await pipeline();
    const later = '2027-03-13';
    const page = (offset: number, limit = 3, filter: Parameters<typeof listQuotesPage>[2] = 'all') => listQuotesPage(db, s.workspace.id, filter, later, { limit, offset });
    expect(page(0).rows.map((r) => r.id)).toEqual([won, expired, draft]);
    expect(page(0).total).toBe(4);
    expect(page(3).rows.map((r) => r.id)).toEqual([s.quoteId]);
    expect(page(8)).toEqual({ rows: [], total: 4 });
    expect(page(-5, 1).rows.map((r) => r.id)).toEqual([won]);
    // Counted after the status filter, so the page count matches what is shown.
    expect(page(0, 3, 'expired')).toMatchObject({ total: 1 });
    expect(listQuotesPage(db, s.workspace.id, 'all', later).rows).toHaveLength(4);
    // Nothing is cut off silently however many quotes there are.
    setPlan(db, s.workspace.id, 'business');
    const ws = reload(db, s).workspace;
    db.transaction(() => {
      for (let i = 0; i < 520; i++) createQuote(db, ws, s.actor, quoteInput({ title: `Bulk ${i}` }), { send: false, now: NOW + i });
    })();
    expect(listQuotesPage(db, ws.id, 'all', later, { limit: 50, offset: 500 })).toMatchObject({ total: 524 });
    expect(listQuotesPage(db, ws.id, 'all', later, { limit: 50, offset: 500 }).rows).toHaveLength(24);
    expect(listQuotes(db, ws.id, 'all', later)).toHaveLength(524);
  });

  it('filters by status', async () => {
    const { s, draft, expired, won } = await pipeline();
    const later = '2027-03-13';
    const ids = (f: Parameters<typeof listQuotes>[2]) => listQuotes(db, s.workspace.id, f, later).map((r) => r.id);
    expect(ids('draft')).toEqual([draft]);
    expect(ids('expired')).toEqual([expired]);
    expect(ids('accepted')).toEqual([won]);
    expect(ids('sent')).toEqual([s.quoteId]);
    expect(ids('viewed')).toEqual([]);
    expect(ids('archived')).toEqual([]);
    // Before the validity date passes, the same quote is still simply "sent".
    expect(listQuotes(db, s.workspace.id, 'expired', TODAY)).toHaveLength(0);
  });

  it('summarises the pipeline', async () => {
    const { s } = await pipeline();
    const stats = quoteStats(db, s.workspace.id, '2027-03-13');
    expect(stats.counts).toEqual({ draft: 1, sent: 1, viewed: 0, accepted: 1, revision_requested: 0, expired: 1 });
    expect(stats).toMatchObject({ active: 3, awaiting: 1, acceptedValue: { KRW: 2_000_000 }, winRate: 33 });
  });

  it('never drops a live quote behind a pile of archived ones', async () => {
    const t = await makeTenant(db, { plan: 'business' });
    const old = createQuote(db, t.workspace, t.actor, quoteInput({ title: 'Still open' }), { send: true, now: NOW - DAY });
    const insert = db.prepare(`INSERT INTO quotes (id, workspace_id, number, title, client_name, currency, status, archived_at, created_at, updated_at) VALUES (?, ?, ?, 'Old', 'X', 'USD', 'sent', ?, ?, ?)`);
    db.transaction(() => {
      for (let i = 0; i < 2100; i++) insert.run(`archived-${String(i).padStart(13, '0')}`, t.workspace.id, `A-${i}`, NOW, NOW, NOW);
    })();
    expect(listQuotes(db, t.workspace.id, 'all', TODAY).map((q) => q.id)).toEqual([old]);
    expect(listQuotes(db, t.workspace.id, 'sent', TODAY, 500).map((q) => q.id)).toEqual([old]);
    expect(quoteStats(db, t.workspace.id, TODAY)).toMatchObject({ active: 1, awaiting: 1 });
    // The export contains every row, the page view only as many as it asked for.
    expect(listQuotes(db, t.workspace.id, 'archived', TODAY)).toHaveLength(2100);
    expect(listQuotes(db, t.workspace.id, 'archived', TODAY, 500)).toHaveLength(500);
    expect(quotesCsvRows([...listQuotes(db, t.workspace.id, 'all', TODAY), ...listQuotes(db, t.workspace.id, 'archived', TODAY)]).rows).toHaveLength(2101);
  });

  it('translates only the CSV headings', async () => {
    const { s } = await pipeline();
    const rows = listQuotes(db, s.workspace.id, 'all', TODAY);
    const korean = quotesCsvRows(rows, ['견적번호', '제목']);
    expect(korean.header).toEqual(['견적번호', '제목']);
    expect(korean.rows).toEqual(quotesCsvRows(rows).rows);
  });

  it('has no win rate before anything is sent', async () => {
    const t = await makeTenant(db);
    createQuote(db, t.workspace, t.actor, quoteInput(), { now: NOW });
    expect(quoteStats(db, t.workspace.id, TODAY)).toMatchObject({ active: 1, winRate: null, acceptedValue: {} });
  });

  it('exports one CSV row per quote with plain decimal totals', async () => {
    const { s } = await pipeline();
    const csv = quotesCsvRows(listQuotes(db, s.workspace.id, 'all', '2027-03-13'));
    expect(csv.header.slice(0, 8)).toEqual(['Number', 'Title', 'Status', 'Client', 'Company', 'Email', 'Currency', 'Total']);
    expect(csv.rows).toHaveLength(4);
    expect(csv.rows.every((r) => r.length === csv.header.length)).toBe(true);
    const byNumber = Object.fromEntries(csv.rows.map((r) => [r[0], r]));
    expect(byNumber['Q-0001']!.slice(2, 10)).toEqual(['sent', 'Jordan Lee', 'Acme Inc.', 'jordan@acme.example', 'USD', '1650.00', '10', '2027-04-09']);
    expect(byNumber['Q-0004']!.slice(6, 9)).toEqual(['KRW', '2000000', '0']);
    expect(byNumber['Q-0004']![2]).toBe('accepted');
    expect(byNumber['Q-0003']![2]).toBe('expired');
    expect(byNumber['Q-0001']![12]).toBe(new Date(NOW).toISOString());
  });
});

describe('seller identity', () => {
  it('bumps the revision of quotes out for signature when the workspace is renamed', async () => {
    const s = await makeScenario(db);
    const draft = createQuote(db, s.workspace, s.actor, quoteInput(), { now: NOW });
    renameWorkspace(db, s.workspace.id, 'Renamed Studio', NOW + 1000);
    expect(detailOf(db, s).quote.revision).toBe(2);
    expect(getQuote(db, s.workspace.id, draft)!.revision).toBe(1);
    // A client who still has the old name on screen is asked to review again…
    await expectCode(() => accept(db, s, { revision: 1 }), 'quote_changed');
    // …and what they then sign names the seller they were shown.
    accept(db, s, { revision: 2 });
    expect(JSON.parse(detailOf(db, s).signature!.snapshot).seller.name).toBe('Renamed Studio');
  });

  it('leaves quotes alone when the name does not change, and never touches accepted ones', async () => {
    const s = await makeScenario(db);
    renameWorkspace(db, s.workspace.id, s.workspace.name, NOW);
    expect(detailOf(db, s).quote.revision).toBe(1);
    accept(db, s);
    const before = detailOf(db, s).signature!;
    renameWorkspace(db, s.workspace.id, 'Another Name', NOW);
    expect(detailOf(db, s).quote.revision).toBe(1);
    expect(detailOf(db, s).signature).toEqual(before);
  });
});

describe('tenant isolation', () => {
  it('never exposes or modifies another workspace’s quote', async () => {
    const mine = await makeScenario(db);
    const other = await makeTenant(db, { plan: 'business' });
    const before = JSON.stringify(detailOf(db, mine));

    expect(getQuote(db, other.workspace.id, mine.quoteId)).toBeNull();
    expect(getQuoteDetail(db, other.workspace.id, mine.quoteId)).toBeNull();
    expect(listQuotes(db, other.workspace.id, 'all', TODAY)).toHaveLength(0);
    expect(quoteStats(db, other.workspace.id, TODAY).active).toBe(0);
    expect(listEntityAudit(db, other.workspace.id, mine.quoteId)).toHaveLength(0);

    await expectCode(() => updateQuote(db, other.workspace, other.actor, mine.quoteId, quoteInput({ title: 'Hijacked' }), { now: NOW }), 'not_found');
    await expectCode(() => sendQuote(db, other.workspace, other.actor, mine.quoteId, NOW), 'not_found');
    await expectCode(() => resendQuoteEmail(db, other.workspace, other.actor, mine.quoteId, NOW), 'not_found');
    await expectCode(() => regenerateLink(db, other.workspace.id, other.actor, mine.quoteId), 'not_found');
    await expectCode(() => archiveQuote(db, other.workspace.id, other.actor, mine.quoteId, NOW), 'not_found');
    await expectCode(() => deleteDraft(db, other.workspace.id, other.actor, mine.quoteId), 'not_found');
    await expectCode(() => duplicateQuote(db, other.workspace, other.actor, mine.quoteId, NOW), 'not_found');

    expect(JSON.stringify(detailOf(db, mine))).toBe(before);
    expect(resolveQuote(db, mine.token)?.workspace.id).toBe(mine.workspace.id);
    expect(count(db, 'audit_logs', 'workspace_id = ?', other.workspace.id)).toBe(count(db, 'audit_logs', `workspace_id = ? AND action = 'workspace.created'`, other.workspace.id));
  });

  it('removes a workspace’s quotes, items and signatures with the workspace', async () => {
    const s = await makeScenario(db, { plan: 'business' });
    accept(db, s);
    const keep = await makeScenario(db);
    db.prepare('DELETE FROM workspaces WHERE id = ?').run(s.workspace.id);
    expect(count(db, 'quotes')).toBe(1);
    expect(count(db, 'quote_items')).toBe(2);
    expect(count(db, 'signatures')).toBe(0);
    expect(getQuote(db, keep.workspace.id, keep.quoteId)).not.toBeNull();
  });
});
