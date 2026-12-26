import type { Db } from '../db';
import { AppError } from '../errors';
import { newId } from '../ids';
import { logAudit } from '../audit';
import { displayStatus, todayIso } from '../dates';
import { formatMoney } from '../money';
import { computeTotals, lineTotal, type Totals } from '../quote-math';
import { rateLimit } from '../rate-limit';
import { sha256Hex } from '../tokens';
import { optionalText, requireText } from '../validate';
import { CLIENT_LINK, queueEmail } from '../email/send';
import { inspectPng } from '../files/image';
import { listOwners } from './auth';
import { dashboardLink, resolveQuote, type PortalContext } from './quotes';
import type { QuoteItemRow, QuoteRow, RevisionRow, SignatureRow, WorkspaceRow } from '../types';

// ── View tracking ────────────────────────────────────────────────────

/** Repeat visits from the same IP within this window count as one view. */
export const VIEW_WINDOW_SEC = 5 * 60;

/**
 * Records that the client opened the quote: bumps the view counter, stamps the
 * first/last view time, moves Sent → Viewed and writes an audit entry with the
 * client IP. The first view also notifies the workspace. Returns whether a new
 * view was counted.
 */
export function recordView(db: Db, ctx: PortalContext, ip: string, now: number = Date.now()): boolean {
  const { workspace } = ctx;
  return db
    .transaction(() => {
      // The caller's copy may be stale (the page awaits between loading and recording), so read the row again.
      const quote = db.prepare('SELECT * FROM quotes WHERE id = ?').get(ctx.quote.id) as QuoteRow | undefined;
      if (!quote || quote.archived_at !== null) return false;
      // The link this visitor opened was replaced in the meantime (new link, or the quote now belongs to
      // another client): whatever they loaded, it is not a view of the current quote.
      if (quote.token_version !== ctx.quote.token_version || quote.recipient_gen !== ctx.quote.recipient_gen) return false;
      if (quote.status !== 'sent' && quote.status !== 'viewed' && quote.status !== 'revision_requested') return false;
      // Keyed by delivery and recipient too: opening a re-sent quote counts even right after viewing the
      // previous version, and a new recipient's first view counts even from the IP the earlier one used.
      if (!rateLimit(db, `view:${quote.id}:${quote.sent_at ?? 0}:${quote.recipient_gen}:${ip}`, 1, VIEW_WINDOW_SEC, now).ok) return false;
      const row = db
        .prepare(
          `UPDATE quotes SET view_count = view_count + 1, first_viewed_at = COALESCE(first_viewed_at, ?), last_viewed_at = ?,
                  status = CASE WHEN status = 'sent' THEN 'viewed' ELSE status END
           WHERE id = ? RETURNING view_count`,
        )
        .get(now, now, quote.id) as { view_count: number };
      logAudit(db, {
        workspaceId: workspace.id,
        actor: { type: 'client', label: quote.client_name, ip },
        action: 'quote.viewed',
        entityType: 'quote',
        entityId: quote.id,
        detail: `${quote.number} · view #${row.view_count}`,
        now,
      });
      if (quote.first_viewed_at === null) {
        for (const owner of listOwners(db, workspace.id)) {
          queueEmail(db, {
            workspaceId: workspace.id,
            to: owner.email,
            template: 'quote_viewed',
            locale: owner.locale,
            vars: { clientName: quote.client_company || quote.client_name, number: quote.number, title: quote.title, link: dashboardLink(quote.id) },
          });
        }
      }
      return true;
    })
    .immediate();
}

// ── Signature image ──────────────────────────────────────────────────

export const MAX_SIGNATURE_BYTES = 256 * 1024;
/** The signature pad is 600 × 180; this leaves room for high-density canvases without accepting decompression bombs. */
const SIGNATURE_LIMITS = { maxDimension: 2000, maxDecodedBytes: 8 * 1024 * 1024 };
/** Fewer visible pixels than this is a stray dot or an empty pad, not a signature (a 10-pixel stroke already has more). */
export const MIN_SIGNATURE_INK = 30;
const DATA_URL_RE = /^data:image\/png;base64,([A-Za-z0-9+/]+={0,2})$/;

/**
 * Decodes the `data:image/png;base64,…` produced by the signature canvas.
 * The payload must be a complete PNG that actually decodes (chunk checksums and
 * pixel data are verified), in the format a canvas produces, with sane
 * dimensions; the MIME label alone is never trusted. Throws `signature_required`
 * when nothing visible was drawn: an empty string, an untouched canvas, or
 * strokes that would not show on the white certificate.
 */
export function parseSignatureImage(dataUrl: unknown): Buffer {
  if (typeof dataUrl !== 'string' || !dataUrl.trim()) throw new AppError('signature_required');
  // Base64 inflates by 4/3; reject oversized input before decoding it.
  if (dataUrl.length > MAX_SIGNATURE_BYTES * 1.4) throw new AppError('signature_invalid');
  const m = DATA_URL_RE.exec(dataUrl.trim());
  if (!m) throw new AppError('signature_invalid');
  const bytes = Buffer.from(m[1]!, 'base64');
  if (bytes.length > MAX_SIGNATURE_BYTES) throw new AppError('signature_invalid');
  const image = inspectPng(bytes, SIGNATURE_LIMITS);
  if (!image || image.ink === null) throw new AppError('signature_invalid');
  if (image.ink < MIN_SIGNATURE_INK) throw new AppError('signature_required');
  return bytes;
}

// ── Document snapshot & hash ─────────────────────────────────────────

/** The exact document the client agreed to. Its JSON serialisation is what gets hashed. */
export interface QuoteSnapshot {
  v: 1;
  quote: { id: string; number: string; title: string; revision: number; currency: string; validUntil: string | null; terms: string };
  seller: { workspaceId: string; name: string };
  client: { name: string; company: string; email: string };
  items: { kind: string; name: string; description: string; quantityMilli: number; unitPrice: number; total: number; selected: boolean }[];
  pricing: { discountType: string; discountValue: number; taxRateBp: number };
  totals: Totals;
}

/** Key order is fixed by construction, so the same quote and selection always serialise identically. */
export function buildSnapshot(quote: QuoteRow, workspace: WorkspaceRow, items: readonly QuoteItemRow[], selectedAddonIds: ReadonlySet<string>): QuoteSnapshot {
  return {
    v: 1,
    quote: { id: quote.id, number: quote.number, title: quote.title, revision: quote.revision, currency: quote.currency, validUntil: quote.valid_until, terms: quote.terms },
    seller: { workspaceId: workspace.id, name: workspace.name },
    client: { name: quote.client_name, company: quote.client_company, email: quote.client_email },
    items: items.map((i) => ({
      kind: i.kind,
      name: i.name,
      description: i.description,
      quantityMilli: i.quantity_milli,
      unitPrice: i.unit_price,
      total: lineTotal(i),
      selected: i.kind === 'line' || selectedAddonIds.has(i.id),
    })),
    pricing: { discountType: quote.discount_type, discountValue: quote.discount_value, taxRateBp: quote.tax_rate_bp },
    totals: computeTotals(items, selectedAddonIds, quote),
  };
}

/** True while the stored snapshot still hashes to the recorded document hash (tamper check). */
export function verifySignature(signature: Pick<SignatureRow, 'snapshot' | 'doc_hash'>): boolean {
  return sha256Hex(signature.snapshot) === signature.doc_hash;
}

export function parseSnapshot(signature: Pick<SignatureRow, 'snapshot'>): QuoteSnapshot {
  return JSON.parse(signature.snapshot) as QuoteSnapshot;
}

// ── Accept & sign ────────────────────────────────────────────────────

export interface AcceptInput {
  token: string;
  /** Quote revision the client was looking at. */
  revision: number;
  /** Ids of the optional add-ons the client left ticked. */
  addonIds: readonly string[];
  signerName: unknown;
  signerTitle?: unknown;
  kind: unknown;
  /** `data:image/png;base64,…` from the canvas (drawn signatures). */
  signatureData?: unknown;
  /** Typed signature text (typed signatures). */
  typedSignature?: unknown;
  consent: boolean;
  ip: string;
  userAgent?: string | null;
  now?: number;
}

/**
 * One-click acceptance. Atomically freezes the client's add-on selection,
 * stores the signature with timestamp, IP and the SHA-256 of the signed
 * document, and marks the quote Accepted. A quote can be accepted exactly once.
 */
export function acceptQuote(db: Db, input: AcceptInput): { signatureId: string; docHash: string; total: number } {
  const now = input.now ?? Date.now();
  if (!input.consent) throw new AppError('consent_required');
  const signerName = requireText(input.signerName, 120, 'signer_required');
  const signerTitle = optionalText(input.signerTitle, 100);
  const kind = input.kind === 'typed' ? 'typed' : 'drawn';
  const image = kind === 'drawn' ? parseSignatureImage(input.signatureData) : null;
  const typedText = kind === 'typed' ? requireText(input.typedSignature, 100, 'signature_required') : null;

  return db
    .transaction(() => {
      const ctx = resolveQuote(db, input.token);
      if (!ctx || ctx.quote.status === 'draft') throw new AppError('link_invalid');
      const { quote, workspace, items } = ctx;
      if (quote.status === 'accepted') throw new AppError('already_accepted');
      if (quote.status === 'revision_requested') throw new AppError('invalid_state');
      if (displayStatus(quote, todayIso(now)) === 'expired') throw new AppError('quote_expired');
      if (quote.revision !== input.revision) throw new AppError('quote_changed');

      const addonIds = new Set(items.filter((i) => i.kind === 'addon').map((i) => i.id));
      const selected = new Set(input.addonIds);
      for (const id of selected) if (!addonIds.has(id)) throw new AppError('invalid_input');

      const snapshot = JSON.stringify(buildSnapshot(quote, workspace, items, selected));
      const docHash = sha256Hex(snapshot);
      const total = computeTotals(items, selected, quote).total;
      const signatureId = newId();

      const res = db.prepare(`UPDATE quotes SET status = 'accepted', accepted_at = ?, updated_at = ? WHERE id = ? AND status IN ('sent','viewed') AND revision = ?`).run(now, now, quote.id, quote.revision);
      if (res.changes !== 1) throw new AppError('invalid_state');
      const mark = db.prepare('UPDATE quote_items SET selected = ? WHERE id = ?');
      for (const id of addonIds) mark.run(selected.has(id) ? 1 : 0, id);
      db.prepare(
        `INSERT INTO signatures (id, quote_id, workspace_id, signer_name, signer_title, kind, image, typed_text, doc_hash, snapshot, total, ip, user_agent, signed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(signatureId, quote.id, workspace.id, signerName, signerTitle, kind, image, typedText, docHash, snapshot, total, input.ip, (input.userAgent ?? '').slice(0, 300), now);

      const money = formatMoney(total, quote.currency);
      logAudit(db, {
        workspaceId: workspace.id,
        actor: { type: 'client', label: signerTitle ? `${signerName}, ${signerTitle}` : signerName, ip: input.ip },
        action: 'quote.accepted',
        entityType: 'quote',
        entityId: quote.id,
        detail: `${quote.number} · ${money} · ${kind} signature · record ${signatureId} · sha256:${docHash}`,
        now,
      });

      const clientLabel = quote.client_company || quote.client_name;
      for (const owner of listOwners(db, workspace.id)) {
        queueEmail(db, {
          workspaceId: workspace.id,
          to: owner.email,
          template: 'quote_accepted',
          locale: owner.locale,
          vars: { clientName: clientLabel, signerName, number: quote.number, title: quote.title, total: money, link: dashboardLink(quote.id) },
        });
      }
      if (quote.client_email) {
        queueEmail(db, {
          workspaceId: workspace.id,
          to: quote.client_email,
          template: 'quote_signed_copy',
          locale: quote.locale,
          vars: { workspaceName: workspace.name, signerName, number: quote.number, title: quote.title, total: money, docHash, link: `${CLIENT_LINK}/certificate` },
          quote: { id: quote.id, recipientGen: quote.recipient_gen },
        });
      }
      return { signatureId, docHash, total };
    })
    .immediate();
}

// ── Request revision ─────────────────────────────────────────────────

/**
 * The client asks for changes instead of signing. Locks signing until the seller re-sends.
 * `revision` is the version the client was looking at; a request written against an
 * older version is refused so it cannot block a newer quote the client has not seen.
 */
/** The change request the current recipient is waiting on. Requests of an earlier recipient stay with the workspace. */
export function lastRevisionRequest(db: Db, quote: Pick<QuoteRow, 'id' | 'recipient_gen'>): RevisionRow | null {
  return (db.prepare('SELECT * FROM quote_revisions WHERE quote_id = ? AND recipient_gen = ? ORDER BY id DESC LIMIT 1').get(quote.id, quote.recipient_gen) as RevisionRow | undefined) ?? null;
}

export function requestRevision(db: Db, input: { token: string; revision?: number; comment: unknown; author?: unknown; ip: string; now?: number }): void {
  const now = input.now ?? Date.now();
  const raw = typeof input.comment === 'string' ? input.comment.replace(/\r\n?/g, '\n').trim() : '';
  if (!raw) throw new AppError('comment_required');
  if (raw.length > 2000) throw new AppError('invalid_input');
  const author = optionalText(input.author, 100);

  db.transaction(() => {
    const ctx = resolveQuote(db, input.token);
    if (!ctx || ctx.quote.status === 'draft') throw new AppError('link_invalid');
    const { quote, workspace } = ctx;
    if (quote.status === 'accepted') throw new AppError('already_accepted');
    if (quote.status !== 'sent' && quote.status !== 'viewed') throw new AppError('invalid_state');
    if (input.revision !== undefined && input.revision !== quote.revision) throw new AppError('quote_changed');

    db.prepare(`UPDATE quotes SET status = 'revision_requested', updated_at = ? WHERE id = ?`).run(now, quote.id);
    db.prepare('INSERT INTO quote_revisions (quote_id, workspace_id, author, comment, quote_revision, recipient_gen, ip, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
      quote.id,
      workspace.id,
      author,
      raw,
      quote.revision,
      quote.recipient_gen,
      input.ip,
      now,
    );
    logAudit(db, {
      workspaceId: workspace.id,
      actor: { type: 'client', label: author || quote.client_name, ip: input.ip },
      action: 'quote.revision_requested',
      entityType: 'quote',
      entityId: quote.id,
      detail: `${quote.number} · ${raw}`,
      now,
    });
    for (const owner of listOwners(db, workspace.id)) {
      queueEmail(db, {
        workspaceId: workspace.id,
        to: owner.email,
        template: 'revision_requested',
        locale: owner.locale,
        vars: { clientName: quote.client_company || quote.client_name, number: quote.number, title: quote.title, comment: raw, link: dashboardLink(quote.id) },
      });
    }
  }).immediate();
}
