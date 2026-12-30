import type { Db } from '../db';
import { AppError } from '../errors';
import { getAppUrl } from '../env';
import { newId } from '../ids';
import { logAudit } from '../audit';
import { displayStatus, isPastDate, isValidDate, todayIso } from '../dates';
import { formatMoney, isCurrency, minorToDecimal, parseDecimal, parseMoney, formatPercent, formatQuantity, type Currency } from '../money';
import { limitsFor } from '../plans';
import { withCurrentPlan } from '../billing/entitlement';
import { computeTotals, defaultSelection, lineTotal, MAX_ITEMS, MAX_LINE_TOTAL, MAX_QUANTITY_MILLI, type DiscountType, type ItemKind, type Totals } from '../quote-math';
import { hit } from '../rate-limit';
import { getDict } from '../i18n';
import { sampleQuoteInput } from '../sample-quote';
import { getSecret, parseQuoteToken, signQuoteToken, verifyQuoteToken } from '../tokens';
import { normalizeEmail, optionalText, requireText, toLocale } from '../validate';
import { CLIENT_LINK, queueEmail, refreshPendingEmail } from '../email/send';
import type { EmailVars } from '../email/templates';
import type { Actor, DisplayStatus, Locale, StoredLocale, QuoteItemRow, QuoteRow, RevisionRow, SignatureRow, WorkspaceRow } from '../types';

// ── Links ────────────────────────────────────────────────────────────

/** Path of the client portal for a quote, e.g. `/q/<id>.<signature>`. */
export function quotePath(db: Db, quote: Pick<QuoteRow, 'id' | 'token_version'>): string {
  return `/q/${signQuoteToken(getSecret(db), quote.id, quote.token_version)}`;
}

export function quoteLink(db: Db, quote: Pick<QuoteRow, 'id' | 'token_version'>): string {
  return `${getAppUrl()}${quotePath(db, quote)}`;
}

export function dashboardLink(quoteId: string): string {
  return `${getAppUrl()}/dashboard/quotes/${quoteId}`;
}

// ── Input validation ─────────────────────────────────────────────────

export interface QuoteInput {
  title: unknown;
  clientName: unknown;
  clientCompany?: unknown;
  clientEmail?: unknown;
  locale?: unknown;
  currency: unknown;
  /** Percent, e.g. "10" or "7.5". */
  taxRate?: unknown;
  discountType?: unknown;
  /** Percent for `percent`, an amount in the quote currency for `fixed`. */
  discountValue?: unknown;
  /** `YYYY-MM-DD` or empty. */
  validUntil?: unknown;
  terms?: unknown;
  /** Array of `{ kind, name, description, quantity, unitPrice, selected }`. */
  items: unknown;
}

interface NormalizedItem {
  kind: ItemKind;
  name: string;
  description: string;
  quantity_milli: number;
  unit_price: number;
  selected: 0 | 1;
}

interface NormalizedQuote {
  title: string;
  client_name: string;
  client_company: string;
  client_email: string;
  locale: StoredLocale;
  currency: Currency;
  tax_rate_bp: number;
  discount_type: DiscountType;
  discount_value: number;
  valid_until: string | null;
  terms: string;
  items: NormalizedItem[];
}

const str = (v: unknown): string => (typeof v === 'string' ? v : typeof v === 'number' && Number.isFinite(v) ? String(v) : '');

function normalizeItems(raw: unknown, currency: Currency, addonsAllowed: boolean): NormalizedItem[] {
  if (!Array.isArray(raw)) throw new AppError('invalid_input');
  if (raw.length > MAX_ITEMS) throw new AppError('too_many_items');
  const items = raw.map((r): NormalizedItem => {
    const o = (r && typeof r === 'object' ? r : {}) as Record<string, unknown>;
    if (o.kind !== 'line' && o.kind !== 'addon') throw new AppError('invalid_input');
    const quantity = parseDecimal(str(o.quantity), 3);
    if (quantity === null || quantity <= 0 || quantity > MAX_QUANTITY_MILLI) throw new AppError('quantity_invalid');
    const unitPrice = parseMoney(str(o.unitPrice), currency);
    if (unitPrice === null) throw new AppError('amount_invalid');
    if (lineTotal({ quantity_milli: quantity, unit_price: unitPrice }) > MAX_LINE_TOTAL) throw new AppError('amount_too_large');
    return {
      kind: o.kind,
      name: requireText(o.name, 200),
      description: optionalText(o.description, 500),
      quantity_milli: quantity,
      unit_price: unitPrice,
      selected: o.kind === 'addon' && (o.selected === true || o.selected === 1 || o.selected === 'on') ? 1 : 0,
    };
  });
  if (!items.some((i) => i.kind === 'line')) throw new AppError('items_required');
  if (!addonsAllowed && items.some((i) => i.kind === 'addon')) throw new AppError('plan_required');
  return items;
}

/** Validates and converts form input into storable integers. Throws a translatable AppError. */
export function normalizeQuoteInput(input: QuoteInput, opts: { addonsAllowed: boolean; today: string }): NormalizedQuote {
  const title = requireText(input.title, 160);
  const clientName = requireText(input.clientName, 120);
  const clientCompany = optionalText(input.clientCompany, 120);
  const clientEmail = str(input.clientEmail).trim() ? normalizeEmail(input.clientEmail) : '';
  if (!isCurrency(input.currency)) throw new AppError('currency_invalid');
  const currency = input.currency;

  const taxRaw = str(input.taxRate).trim();
  const taxRateBp = taxRaw ? parseDecimal(taxRaw, 2) : 0;
  if (taxRateBp === null || taxRateBp > 10_000) throw new AppError('tax_invalid');

  let discountType: DiscountType = input.discountType === 'percent' || input.discountType === 'fixed' ? input.discountType : 'none';
  let discountValue = 0;
  if (discountType !== 'none') {
    const raw = str(input.discountValue).trim();
    const parsed = raw ? (discountType === 'percent' ? parseDecimal(raw, 2) : parseMoney(raw, currency)) : 0;
    if (parsed === null || (discountType === 'percent' && parsed > 10_000)) throw new AppError('discount_invalid');
    discountValue = parsed;
    if (discountValue === 0) discountType = 'none';
  }

  const validRaw = str(input.validUntil).trim();
  if (validRaw && !isValidDate(validRaw)) throw new AppError('date_invalid');
  if (validRaw && isPastDate(validRaw, opts.today)) throw new AppError('date_past');

  const terms = str(input.terms).replace(/\r\n?/g, '\n').trim();
  if (terms.length > 5000) throw new AppError('invalid_input');

  return {
    title,
    client_name: clientName,
    client_company: clientCompany,
    client_email: clientEmail,
    locale: toLocale(input.locale),
    currency,
    tax_rate_bp: taxRateBp,
    discount_type: discountType,
    discount_value: discountValue,
    valid_until: validRaw || null,
    terms,
    items: normalizeItems(input.items, currency, opts.addonsAllowed),
  };
}

// ── Reads ────────────────────────────────────────────────────────────

/** Active = still in play: not archived and not yet accepted (drafts and expired quotes count). */
export function countActiveQuotes(db: Db, workspaceId: string): number {
  return (db.prepare(`SELECT COUNT(*) AS n FROM quotes WHERE workspace_id = ? AND archived_at IS NULL AND status <> 'accepted'`).get(workspaceId) as { n: number }).n;
}

/** Which steps the workspace has ever completed; archived quotes count too. */
export function quoteProgress(db: Db, workspaceId: string): { created: boolean; sent: boolean; signed: boolean } {
  const row = db.prepare(`SELECT COUNT(*) AS created, COUNT(sent_at) AS sent, COUNT(accepted_at) AS signed FROM quotes WHERE workspace_id = ?`).get(workspaceId) as Record<'created' | 'sent' | 'signed', number>;
  return { created: row.created > 0, sent: row.sent > 0, signed: row.signed > 0 };
}

export function getQuote(db: Db, workspaceId: string, quoteId: string): QuoteRow | null {
  return (db.prepare('SELECT * FROM quotes WHERE id = ? AND workspace_id = ?').get(quoteId, workspaceId) as QuoteRow | undefined) ?? null;
}

function loadItems(db: Db, quoteId: string): QuoteItemRow[] {
  return db.prepare('SELECT * FROM quote_items WHERE quote_id = ? ORDER BY sort').all(quoteId) as QuoteItemRow[];
}

function loadSignature(db: Db, quoteId: string): SignatureRow | null {
  return (db.prepare('SELECT * FROM signatures WHERE quote_id = ?').get(quoteId) as SignatureRow | undefined) ?? null;
}

/** Totals with the add-ons that are currently ticked (seller defaults, or the client's choice once accepted). */
export function quoteTotals(quote: QuoteRow, items: readonly QuoteItemRow[]): Totals {
  return computeTotals(items, defaultSelection(items), quote);
}

export interface QuoteDetail {
  quote: QuoteRow;
  items: QuoteItemRow[];
  totals: Totals;
  signature: SignatureRow | null;
  revisions: RevisionRow[];
}

export function getQuoteDetail(db: Db, workspaceId: string, quoteId: string): QuoteDetail | null {
  const quote = getQuote(db, workspaceId, quoteId);
  if (!quote) return null;
  const items = loadItems(db, quote.id);
  return {
    quote,
    items,
    totals: quoteTotals(quote, items),
    signature: loadSignature(db, quote.id),
    revisions: db.prepare('SELECT * FROM quote_revisions WHERE quote_id = ? ORDER BY id DESC').all(quote.id) as RevisionRow[],
  };
}

function mustGet(db: Db, workspaceId: string, quoteId: string): QuoteRow {
  const quote = getQuote(db, workspaceId, quoteId);
  if (!quote) throw new AppError('not_found');
  return quote;
}

export type QuoteFilter = 'all' | 'archived' | DisplayStatus;
export const QUOTE_FILTERS: readonly QuoteFilter[] = ['all', 'draft', 'sent', 'viewed', 'accepted', 'revision_requested', 'expired', 'archived'];

export interface QuoteListRow extends QuoteRow {
  display: DisplayStatus;
  total: number;
}

/**
 * Quotes of one workspace, newest first. `all` hides archived quotes; `archived`
 * shows only those. Archived-or-not is decided in SQL and the status filter is
 * applied before `limit`, so a pile of archived or accepted quotes can never
 * push a live one out of the result. Without `limit` every match is returned
 * (statistics and CSV export must be complete).
 */
export function listQuotes(db: Db, workspaceId: string, filter: QuoteFilter = 'all', today: string = todayIso(), limit?: number): QuoteListRow[] {
  return listQuotesPage(db, workspaceId, filter, today, { limit }).rows;
}

/**
 * One page of `listQuotes` plus the number of quotes matching the filter, so
 * every quote stays reachable from the dashboard however many there are.
 * Totals are computed only for the rows on the page.
 */
export function listQuotesPage(
  db: Db,
  workspaceId: string,
  filter: QuoteFilter = 'all',
  today: string = todayIso(),
  page: { limit?: number; offset?: number } = {},
): { rows: QuoteListRow[]; total: number } {
  const archived = filter === 'archived';
  const quotes = db
    .prepare(`SELECT * FROM quotes WHERE workspace_id = ? AND archived_at IS ${archived ? 'NOT NULL' : 'NULL'} ORDER BY created_at DESC, number DESC`)
    .all(workspaceId) as QuoteRow[];
  const matching = quotes.map((q) => ({ q, display: displayStatus(q, today) })).filter(({ display }) => archived || filter === 'all' || display === filter);
  const offset = Math.max(0, page.offset ?? 0);
  const slice = matching.slice(offset, page.limit === undefined ? undefined : offset + page.limit);
  const items = db.prepare('SELECT * FROM quote_items WHERE quote_id = ? ORDER BY sort');
  return { rows: slice.map(({ q, display }): QuoteListRow => ({ ...q, display, total: quoteTotals(q, items.all(q.id) as QuoteItemRow[]).total })), total: matching.length };
}

export interface QuoteStats {
  active: number;
  counts: Record<DisplayStatus, number>;
  /** Sent or viewed, still valid: waiting for the client's signature. */
  awaiting: number;
  /** Accepted totals per currency (minor units). */
  acceptedValue: Partial<Record<Currency, number>>;
  /** Accepted ÷ (accepted + expired + awaiting + revision requested), in percent; null when nothing was sent yet. */
  winRate: number | null;
}

export function quoteStats(db: Db, workspaceId: string, today: string = todayIso()): QuoteStats {
  const rows = listQuotes(db, workspaceId, 'all', today);
  const counts: Record<DisplayStatus, number> = { draft: 0, sent: 0, viewed: 0, accepted: 0, revision_requested: 0, expired: 0 };
  const acceptedValue: Partial<Record<Currency, number>> = {};
  for (const r of rows) {
    counts[r.display] += 1;
    if (r.display === 'accepted') acceptedValue[r.currency] = (acceptedValue[r.currency] ?? 0) + r.total;
  }
  const sentTotal = rows.length - counts.draft;
  return {
    active: countActiveQuotes(db, workspaceId),
    counts,
    awaiting: counts.sent + counts.viewed,
    acceptedValue,
    winRate: sentTotal > 0 ? Math.round((counts.accepted / sentTotal) * 100) : null,
  };
}

/** Column headings of the quotes CSV; the i18n dictionaries translate them in this order. */
export const QUOTES_CSV_HEADER = ['Number', 'Title', 'Status', 'Client', 'Company', 'Email', 'Currency', 'Total', 'Tax %', 'Valid until', 'Views', 'First viewed (UTC)', 'Sent (UTC)', 'Accepted (UTC)', 'Created (UTC)', 'Archived'];

/** Rows for the CSV export (Pro and Business). Values stay language-neutral; only `header` is translated. */
export function quotesCsvRows(rows: readonly QuoteListRow[], header: readonly string[] = QUOTES_CSV_HEADER): { header: string[]; rows: unknown[][] } {
  const iso = (ms: number | null) => (ms === null ? '' : new Date(ms).toISOString());
  return {
    header: [...header],
    rows: rows.map((q) => [
      q.number,
      q.title,
      q.display,
      q.client_name,
      q.client_company,
      q.client_email,
      q.currency,
      minorToDecimal(q.total, q.currency),
      formatPercent(q.tax_rate_bp),
      q.valid_until ?? '',
      q.view_count,
      iso(q.first_viewed_at),
      iso(q.sent_at),
      iso(q.accepted_at),
      iso(q.created_at),
      q.archived_at === null ? 'no' : 'yes',
    ]),
  };
}

// ── Writes ───────────────────────────────────────────────────────────

function insertItems(db: Db, quoteId: string, workspaceId: string, items: readonly NormalizedItem[]): void {
  const stmt = db.prepare('INSERT INTO quote_items (id, quote_id, workspace_id, kind, name, description, quantity_milli, unit_price, selected, sort) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
  items.forEach((it, i) => stmt.run(newId(), quoteId, workspaceId, it.kind, it.name, it.description, it.quantity_milli, it.unit_price, it.selected, i));
}

/** Content of the "your quote is ready" email. The link is filled in at delivery, never stored. */
function invitationVars(db: Db, workspaceName: string, quote: QuoteRow): EmailVars['quote_sent'] {
  return {
    workspaceName,
    clientName: quote.client_name,
    number: quote.number,
    title: quote.title,
    total: formatMoney(quoteTotals(quote, loadItems(db, quote.id)).total, quote.currency),
    validUntil: quote.valid_until,
    link: CLIENT_LINK,
  };
}

function emailQuote(db: Db, workspace: WorkspaceRow, quote: QuoteRow): void {
  queueEmail(db, {
    workspaceId: workspace.id,
    to: quote.client_email,
    template: 'quote_sent',
    locale: quote.locale,
    vars: invitationVars(db, workspace.name, quote),
    quote: { id: quote.id, recipientGen: quote.recipient_gen },
  });
}

/**
 * Brings invitations that are still waiting to be delivered up to date with
 * their quotes (after an edit that was saved without sending, or a workspace
 * rename), so a delayed email describes what the link will actually show.
 */
export function refreshPendingInvitations(db: Db, workspaceId: string, quoteId?: string): void {
  const workspace = db.prepare('SELECT name FROM workspaces WHERE id = ?').get(workspaceId) as { name: string } | undefined;
  if (!workspace) return;
  const quotes = db
    .prepare(
      `SELECT q.* FROM quotes q
       WHERE q.workspace_id = ? AND (? IS NULL OR q.id = ?) AND q.status IN ('sent','viewed') AND q.archived_at IS NULL
         AND EXISTS (SELECT 1 FROM email_outbox e WHERE e.quote_id = q.id AND e.template = 'quote_sent' AND e.status IN ('queued','failed'))`,
    )
    .all(workspaceId, quoteId ?? null, quoteId ?? null) as QuoteRow[];
  for (const quote of quotes) refreshPendingEmail(db, quote.id, 'quote_sent', quote.locale, invitationVars(db, workspace.name, quote));
}

/** Marks a quote as sent (issuing its magic link) and emails the client when an address is on file. */
function dispatch(db: Db, workspace: WorkspaceRow, actor: Actor, quoteId: string, now: number): void {
  db.prepare(`UPDATE quotes SET status = 'sent', sent_at = ?, updated_at = ? WHERE id = ? AND workspace_id = ?`).run(now, now, quoteId, workspace.id);
  const quote = mustGet(db, workspace.id, quoteId);
  logAudit(db, { workspaceId: workspace.id, actor, action: 'quote.sent', entityType: 'quote', entityId: quote.id, detail: `${quote.number} → ${quote.client_email || quote.client_name}`, now });
  if (quote.client_email) {
    // Same allowance as "Email link again": saving & sending repeatedly must not mail-bomb the client either.
    if (!hit(db, 'quoteEmail', quote.id, now).ok) throw new AppError('rate_limited');
    emailQuote(db, workspace, quote);
  }
}

function insertQuote(db: Db, workspace: WorkspaceRow, actor: Actor, n: NormalizedQuote, now: number): QuoteRow {
  if (countActiveQuotes(db, workspace.id) >= limitsFor(workspace, now).activeQuotes) throw new AppError('limit_quotes');
  const { seq } = db.prepare('UPDATE workspaces SET quote_seq = quote_seq + 1 WHERE id = ? RETURNING quote_seq AS seq').get(workspace.id) as { seq: number };
  const id = newId();
  db.prepare(
    `INSERT INTO quotes (id, workspace_id, number, title, client_name, client_company, client_email, locale, currency, tax_rate_bp, discount_type, discount_value, valid_until, terms, created_by, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    workspace.id,
    `Q-${String(seq).padStart(4, '0')}`,
    n.title,
    n.client_name,
    n.client_company,
    n.client_email,
    n.locale,
    n.currency,
    n.tax_rate_bp,
    n.discount_type,
    n.discount_value,
    n.valid_until,
    n.terms,
    actor.userId ?? null,
    now,
    now,
  );
  insertItems(db, id, workspace.id, n.items);
  return mustGet(db, workspace.id, id);
}

/** Creates a quote as a draft, or creates and sends it in one step (`send`). Returns the quote id. */
export function createQuote(db: Db, workspace: WorkspaceRow, actor: Actor, input: QuoteInput, opts: { send?: boolean; now?: number } = {}): string {
  const now = opts.now ?? Date.now();
  const n = normalizeQuoteInput(input, { addonsAllowed: limitsFor(workspace, now).addons, today: todayIso(now) });
  return db
    .transaction(() => {
      const quote = insertQuote(db, workspace, actor, n, now);
      logAudit(db, { workspaceId: workspace.id, actor, action: 'quote.created', entityType: 'quote', entityId: quote.id, detail: `${quote.number} · ${quote.title} → ${quote.client_name}`, now });
      if (opts.send) dispatch(db, workspace, actor, quote.id, now);
      return quote.id;
    })
    .immediate();
}

/**
 * One-click example for a workspace without quotes: a sent quote with a working
 * client link and nobody to email. If there is a quote already (a double click,
 * an outdated page) nothing is created and the latest quote is returned.
 */
export function createSampleQuote(db: Db, workspace: WorkspaceRow, actor: Actor, locale: Locale, now: number = Date.now()): { id: string; created: boolean } {
  const today = todayIso(now);
  return db
    .transaction(() => {
      const [latest] = listQuotes(db, workspace.id, 'all', today, 1);
      if (latest) return { id: latest.id, created: false };
      const input = sampleQuoteInput(getDict(locale), locale, { addons: limitsFor(workspace, now).addons, today });
      return { id: createQuote(db, workspace, actor, input, { send: true, now }), created: true };
    })
    .immediate();
}

/**
 * Replaces a quote's content. Every edit bumps `revision`, so a client who
 * still has the previous version open cannot sign content they did not see.
 * Changing who an already-sent quote is addressed to starts over for the new
 * client: the magic link is replaced, view tracking is reset and a pending
 * revision request is closed, so the previous recipient can neither read nor
 * sign the quote and nothing they wrote or did is shown to — or counted for —
 * the new one. (The seller keeps the full history.) Accepted quotes are immutable.
 * Returns whether the client link was replaced.
 */
export function updateQuote(db: Db, workspace: WorkspaceRow, actor: Actor, quoteId: string, input: QuoteInput, opts: { send?: boolean; now?: number } = {}): { linkReplaced: boolean } {
  const now = opts.now ?? Date.now();
  const n = normalizeQuoteInput(input, { addonsAllowed: limitsFor(workspace, now).addons, today: todayIso(now) });
  return db.transaction(() => {
    const quote = mustGet(db, workspace.id, quoteId);
    if (quote.status === 'accepted' || quote.archived_at !== null) throw new AppError('invalid_state');
    db.prepare(
      `UPDATE quotes SET title = ?, client_name = ?, client_company = ?, client_email = ?, locale = ?, currency = ?, tax_rate_bp = ?, discount_type = ?, discount_value = ?,
              valid_until = ?, terms = ?, revision = revision + 1, updated_at = ?
       WHERE id = ? AND workspace_id = ?`,
    ).run(n.title, n.client_name, n.client_company, n.client_email, n.locale, n.currency, n.tax_rate_bp, n.discount_type, n.discount_value, n.valid_until, n.terms, now, quote.id, workspace.id);
    db.prepare('DELETE FROM quote_items WHERE quote_id = ?').run(quote.id);
    insertItems(db, quote.id, workspace.id, n.items);
    logAudit(db, { workspaceId: workspace.id, actor, action: 'quote.updated', entityType: 'quote', entityId: quote.id, detail: `${quote.number} · revision ${quote.revision + 1}`, now });
    const recipientChanged = n.client_name !== quote.client_name || n.client_company !== quote.client_company || n.client_email !== quote.client_email;
    const linkReplaced = recipientChanged && quote.status !== 'draft';
    if (linkReplaced) {
      db.prepare(
        `UPDATE quotes SET token_version = token_version + 1, recipient_gen = recipient_gen + 1, view_count = 0, first_viewed_at = NULL, last_viewed_at = NULL,
                status = CASE WHEN status IN ('viewed','revision_requested') THEN 'sent' ELSE status END
         WHERE id = ? AND workspace_id = ?`,
      ).run(quote.id, workspace.id);
      const who = (name: string, company: string, email: string) => [name, company, email].filter(Boolean).join(' / ');
      logAudit(db, {
        workspaceId: workspace.id,
        actor,
        action: 'quote.recipient_changed',
        entityType: 'quote',
        entityId: quote.id,
        detail: `${quote.number} · ${who(quote.client_name, quote.client_company, quote.client_email)} → ${who(n.client_name, n.client_company, n.client_email)} · new link issued, tracking reset`,
        now,
      });
    }
    if (opts.send) dispatch(db, workspace, actor, quote.id, now);
    else if (!linkReplaced) refreshPendingInvitations(db, workspace.id, quote.id);
    return { linkReplaced };
  }).immediate();
}

/** Sends a draft, or re-sends a quote after a revision request, without editing it. */
export function sendQuote(db: Db, workspace: WorkspaceRow, actor: Actor, quoteId: string, now: number = Date.now()): void {
  db.transaction(() => {
    const quote = mustGet(db, workspace.id, quoteId);
    if ((quote.status !== 'draft' && quote.status !== 'revision_requested') || quote.archived_at !== null) throw new AppError('invalid_state');
    if (isPastDate(quote.valid_until, todayIso(now))) throw new AppError('date_past');
    // Add-ons are a Business feature when a quote is first issued. Quotes that already went out keep theirs.
    const hasAddons = Boolean(db.prepare(`SELECT 1 FROM quote_items WHERE quote_id = ? AND kind = 'addon' LIMIT 1`).get(quote.id));
    if (quote.sent_at === null && hasAddons && !limitsFor(workspace, now).addons) throw new AppError('plan_required');
    dispatch(db, workspace, actor, quote.id, now);
  }).immediate();
}

/** Emails the magic link again (rate-limited per quote). */
export function resendQuoteEmail(db: Db, workspace: WorkspaceRow, actor: Actor, quoteId: string, now: number = Date.now()): void {
  db.transaction(() => {
    const quote = mustGet(db, workspace.id, quoteId);
    if ((quote.status !== 'sent' && quote.status !== 'viewed') || quote.archived_at !== null) throw new AppError('invalid_state');
    if (!quote.client_email) throw new AppError('email_required');
    if (!hit(db, 'quoteEmail', quote.id, now).ok) throw new AppError('rate_limited');
    emailQuote(db, workspace, quote);
    logAudit(db, { workspaceId: workspace.id, actor, action: 'quote.email_sent', entityType: 'quote', entityId: quote.id, detail: `${quote.number} → ${quote.client_email}`, now });
  }).immediate();
}

/** Revokes the current magic link by bumping the token version. Returns the new link. */
export function regenerateLink(db: Db, workspaceId: string, actor: Actor, quoteId: string): string {
  return db
    .transaction(() => {
      const quote = mustGet(db, workspaceId, quoteId);
      if (quote.status === 'draft' || quote.archived_at !== null) throw new AppError('invalid_state');
      const version = quote.token_version + 1;
      db.prepare('UPDATE quotes SET token_version = ? WHERE id = ? AND workspace_id = ?').run(version, quote.id, workspaceId);
      logAudit(db, { workspaceId, actor, action: 'quote.link_regenerated', entityType: 'quote', entityId: quote.id, detail: quote.number });
      return quoteLink(db, { id: quote.id, token_version: version });
    })
    .immediate();
}

/** Archiving frees an "active quote" slot and disables the magic link. Signed records are kept. */
export function archiveQuote(db: Db, workspaceId: string, actor: Actor, quoteId: string, now: number = Date.now()): void {
  db.transaction(() => {
    const quote = mustGet(db, workspaceId, quoteId);
    if (quote.archived_at !== null) throw new AppError('invalid_state');
    db.prepare('UPDATE quotes SET archived_at = ? WHERE id = ? AND workspace_id = ?').run(now, quote.id, workspaceId);
    logAudit(db, { workspaceId, actor, action: 'quote.archived', entityType: 'quote', entityId: quote.id, detail: `${quote.number} · ${quote.title}`, now });
  }).immediate();
}

/** Only drafts that were never sent can be deleted; everything else is archived to preserve the trail. */
export function deleteDraft(db: Db, workspaceId: string, actor: Actor, quoteId: string): void {
  db.transaction(() => {
    const quote = mustGet(db, workspaceId, quoteId);
    if (quote.status !== 'draft' || quote.sent_at !== null) throw new AppError('invalid_state');
    db.prepare('DELETE FROM quotes WHERE id = ? AND workspace_id = ?').run(quote.id, workspaceId);
    logAudit(db, { workspaceId, actor, action: 'quote.deleted', entityType: 'quote', entityId: quote.id, detail: `${quote.number} · ${quote.title}` });
  }).immediate();
}

/** Copies a quote (any status) into a fresh draft with a new number. Returns the new id. */
export function duplicateQuote(db: Db, workspace: WorkspaceRow, actor: Actor, quoteId: string, now: number = Date.now()): string {
  return db
    .transaction(() => {
      const source = mustGet(db, workspace.id, quoteId);
      const items = loadItems(db, source.id);
      if (!limitsFor(workspace, now).addons && items.some((i) => i.kind === 'addon')) throw new AppError('plan_required');
      const copy = insertQuote(
        db,
        workspace,
        actor,
        {
          ...source,
          valid_until: isPastDate(source.valid_until, todayIso(now)) ? null : source.valid_until,
          items: items.map((i) => ({ kind: i.kind, name: i.name, description: i.description, quantity_milli: i.quantity_milli, unit_price: i.unit_price, selected: i.selected ? 1 : 0 })),
        },
        now,
      );
      logAudit(db, { workspaceId: workspace.id, actor, action: 'quote.duplicated', entityType: 'quote', entityId: copy.id, detail: `${source.number} → ${copy.number}`, now });
      return copy.id;
    })
    .immediate();
}

// ── Magic-link resolution ────────────────────────────────────────────

export interface PortalContext {
  quote: QuoteRow;
  workspace: WorkspaceRow;
  items: QuoteItemRow[];
  signature: SignatureRow | null;
}

/**
 * Resolves a magic-link token to its quote. Returns null for malformed, forged,
 * revoked (old token version) or archived links — callers must not reveal which.
 * Drafts resolve too (the owner can preview them); callers decide who may see one.
 */
export function resolveQuote(db: Db, token: string): PortalContext | null {
  const parsed = parseQuoteToken(token);
  if (!parsed) return null;
  const quote = db.prepare('SELECT * FROM quotes WHERE id = ?').get(parsed.quoteId) as QuoteRow | undefined;
  // Verify against a dummy version when the quote is unknown so timing does not reveal existence.
  const valid = verifyQuoteToken(getSecret(db), token, quote?.token_version ?? 0);
  if (!quote || !valid || quote.archived_at !== null) return null;
  const workspace = withCurrentPlan(db, db.prepare('SELECT * FROM workspaces WHERE id = ?').get(quote.workspace_id) as WorkspaceRow);
  return { quote, workspace, items: loadItems(db, quote.id), signature: loadSignature(db, quote.id) };
}

/** Values for pre-filling the quote builder form. */
export function toFormValues(quote: QuoteRow, items: readonly QuoteItemRow[]) {
  return {
    title: quote.title,
    clientName: quote.client_name,
    clientCompany: quote.client_company,
    clientEmail: quote.client_email,
    locale: quote.locale,
    currency: quote.currency,
    taxRate: quote.tax_rate_bp ? formatPercent(quote.tax_rate_bp) : '',
    discountType: quote.discount_type,
    discountValue: quote.discount_type === 'percent' ? formatPercent(quote.discount_value) : quote.discount_type === 'fixed' ? minorToDecimal(quote.discount_value, quote.currency) : '',
    validUntil: quote.valid_until ?? '',
    terms: quote.terms,
    items: items.map((i) => ({
      kind: i.kind,
      name: i.name,
      description: i.description,
      quantity: formatQuantity(i.quantity_milli),
      unitPrice: minorToDecimal(i.unit_price, quote.currency),
      selected: Boolean(i.selected),
    })),
  };
}

export type QuoteFormValues = ReturnType<typeof toFormValues>;
