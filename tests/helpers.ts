import { crc32, deflateSync } from 'node:zlib';
import { openDb, type Db } from '@/lib/db';
import { AppError, type ErrorCode } from '@/lib/errors';
import type { Plan } from '@/lib/plans';
import { getWorkspace, signup } from '@/lib/services/auth';
import { acceptQuote, type AcceptInput } from '@/lib/services/portal';
import { createQuote, getQuoteDetail, quotePath, type QuoteDetail, type QuoteInput } from '@/lib/services/quotes';
import type { Actor, StoredLocale, UserRow, WorkspaceRow } from '@/lib/types';

export function testDb(): Db {
  return openDb(':memory:');
}

/** Fixed "now" so date-dependent behaviour is deterministic: 2027-03-10 12:00 UTC. */
export const NOW = Date.UTC(2027, 2, 10, 12);
export const DAY = 86_400_000;

/** A PNG chunk with a real CRC (computed by Node's zlib, independently of the app's own implementation). */
export function pngChunk(type: string, data: Buffer): Buffer {
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const frame = Buffer.alloc(8);
  frame.writeUInt32BE(data.length, 0);
  frame.writeUInt32BE(crc32(body), 4);
  return Buffer.concat([frame.subarray(0, 4), body, frame.subarray(4)]);
}

export const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/**
 * A real, decodable 8-bit RGBA PNG of the given dimensions: transparent, with a
 * short opaque stroke unless `ink` is false (an untouched signature canvas).
 */
export function makePng(width = 600, height = 180, opts: { ink?: boolean } = {}): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr.set([8, 6, 0, 0, 0], 8);
  const stride = width * 4 + 1;
  const raw = Buffer.alloc(Math.max(0, stride * height));
  if (opts.ink !== false) for (let x = 0; x < Math.min(width, 40); x++) raw.set([22, 32, 46, 255], Math.floor(height / 2) * stride + 1 + x * 4);
  return Buffer.concat([PNG_SIGNATURE, pngChunk('IHDR', ihdr), pngChunk('IDAT', deflateSync(raw)), pngChunk('IEND', Buffer.alloc(0))]);
}

/**
 * A real, decodable 8-bit RGB PNG without an alpha channel: white, with a dark stroke of 120 pixels.
 * `transparent` adds a tRNS chunk that declares one colour fully transparent.
 */
export const RGB_INK: [number, number, number] = [22, 32, 46];
export function makeRgbPng(width = 600, height = 180, transparent?: readonly [number, number, number]): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr.set([8, 2, 0, 0, 0], 8);
  const stride = width * 3 + 1;
  const raw = Buffer.alloc(stride * height, 0xff);
  for (let y = 0; y < height; y++) raw[y * stride] = 0;
  for (let row = 0; row < 3; row++) for (let x = 0; x < Math.min(width, 40); x++) raw.set(RGB_INK, (Math.floor(height / 2) + row) * stride + 1 + x * 3);
  const trns = transparent ? [pngChunk('tRNS', Buffer.from(transparent.flatMap((v) => [0, v])))] : [];
  return Buffer.concat([PNG_SIGNATURE, pngChunk('IHDR', ihdr), ...trns, pngChunk('IDAT', deflateSync(raw)), pngChunk('IEND', Buffer.alloc(0))]);
}

/** A 4 × 4 indexed (palette) PNG with valid checksums, with or without the palette it needs. */
export function makeIndexedPng(palette: boolean): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(4, 0);
  ihdr.writeUInt32BE(4, 4);
  ihdr.set([8, 3, 0, 0, 0], 8);
  const plte = palette ? [pngChunk('PLTE', Buffer.from([31, 78, 121, 255, 255, 255]))] : [];
  return Buffer.concat([PNG_SIGNATURE, pngChunk('IHDR', ihdr), ...plte, pngChunk('IDAT', deflateSync(Buffer.alloc(20))), pngChunk('IEND', Buffer.alloc(0))]);
}

/**
 * A real 64 × 24 baseline JPEG (flat colour, 4:2:0), encoded by libvips. Kept
 * inline so fixtures stay synchronous; tests/unit/image.test.ts checks that an
 * independent decoder still reads it.
 */
export const JPG = Buffer.from(
  '/9j/2wBDAA0JCgsKCA0LCgsODg0PEyAVExISEyccHhcgLikxMC4pLSwzOko+MzZGNywtQFdBRkxOUlNSMj5aYVpQYEpRUk//2wBDAQ4ODhMREyYVFSZPNS01T09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT0//wAARCAAYAEADASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAb/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFgEBAQEAAAAAAAAAAAAAAAAAAAQF/8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAwDAQACEQMRAD8AmwGigAAAAAAAAAAAAAAf/9k=',
  'base64',
);
const JPG_FRAME_HEADER = JPG.indexOf(Buffer.from([0xff, 0xc0]));

/**
 * The JPG fixture with other dimensions written into its frame header. The
 * file stays well-formed, but its scan no longer matches the stated size, so use
 * it only to exercise size limits — never as an example of a valid picture.
 */
export function jpgClaiming(width: number, height: number): Buffer {
  const copy = Buffer.from(JPG);
  copy.writeUInt16BE(height, JPG_FRAME_HEADER + 5);
  copy.writeUInt16BE(width, JPG_FRAME_HEADER + 7);
  return copy;
}

/** Where the entropy-coded picture data of a JPEG starts (right after its first scan header). */
function jpgScanStart(file: Buffer): number {
  const sos = file.indexOf(Buffer.from([0xff, 0xda]));
  return sos + 2 + file.readUInt16BE(sos + 2);
}

/** A JPEG whose picture data stops half way; headers and end marker are intact, so only decoding reveals it. */
export function jpgCutScan(file: Buffer = JPG): Buffer {
  const start = jpgScanStart(file);
  return Buffer.concat([file.subarray(0, start + Math.floor((file.length - 2 - start) / 2)), file.subarray(-2)]);
}

/** A JPEG whose picture data was overwritten; headers, length and end marker are intact. */
export function jpgGarbledScan(file: Buffer = JPG): Buffer {
  const copy = Buffer.from(file);
  copy.fill(0xaa, jpgScanStart(file) + 8, file.length - 2);
  return copy;
}

export const PNG = makePng();
export const EXE = Buffer.concat([Buffer.from('MZ'), Buffer.alloc(64, 0)]);
export const dataUrl = (bytes: Buffer, mime = 'image/png') => `data:${mime};base64,${bytes.toString('base64')}`;
export const SIGNATURE = dataUrl(PNG);

let seq = 0;

export interface Tenant {
  workspace: WorkspaceRow;
  user: UserRow;
  actor: Actor;
}

export async function makeTenant(db: Db, opts: { plan?: Plan; locale?: StoredLocale; name?: string } = {}): Promise<Tenant> {
  seq += 1;
  const email = `owner${seq}@example.com`;
  const { userId, workspaceId } = await signup(db, { email, password: 'correct horse battery', name: `Owner ${seq}`, workspaceName: opts.name ?? `Workspace ${seq}`, locale: opts.locale ?? 'en' });
  if (opts.plan && opts.plan !== 'free') setPlan(db, workspaceId, opts.plan);
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(userId) as UserRow;
  return { workspace: getWorkspace(db, workspaceId)!, user, actor: { type: 'user', label: email, userId, ip: '203.0.113.7' } };
}

export function setPlan(db: Db, workspaceId: string, plan: Plan): void {
  db.prepare(`UPDATE workspaces SET plan = ?, plan_status = ? WHERE id = ?`).run(plan, plan === 'free' ? 'none' : 'active', workspaceId);
}

export function reload(db: Db, t: Tenant): Tenant {
  return { ...t, workspace: getWorkspace(db, t.workspace.id)! };
}

/** $1,000.00 + 2 × $250.00 = $1,500.00 before tax; valid for 30 days from NOW. */
export function quoteInput(overrides: Partial<QuoteInput> = {}): QuoteInput {
  return {
    title: 'Website redesign',
    clientName: 'Jordan Lee',
    clientCompany: 'Acme Inc.',
    clientEmail: 'jordan@acme.example',
    locale: 'en',
    currency: 'USD',
    taxRate: '10',
    discountType: 'none',
    discountValue: '',
    validUntil: '2027-04-09',
    terms: '50% due on signature.',
    items: [
      { kind: 'line', name: 'Design', description: 'UX and UI', quantity: '1', unitPrice: '1000' },
      { kind: 'line', name: 'Development', description: '', quantity: '2', unitPrice: '250' },
    ],
    ...overrides,
  };
}

/** Two optional add-ons: maintenance ($300, pre-selected) and priority delivery ($500). */
export const ADDONS = [
  { kind: 'addon', name: 'Monthly maintenance', description: 'Per month', quantity: '1', unitPrice: '300', selected: true },
  { kind: 'addon', name: 'Priority delivery', description: '', quantity: '1', unitPrice: '500', selected: false },
];

export interface Scenario extends Tenant {
  quoteId: string;
  token: string;
  detail: QuoteDetail;
}

/** A tenant with one quote that has been sent to the client (Business tenants also get the two add-ons). */
export async function makeScenario(db: Db, opts: { plan?: Plan; locale?: StoredLocale; input?: Partial<QuoteInput>; send?: boolean } = {}): Promise<Scenario> {
  const t = await makeTenant(db, opts);
  const base = quoteInput(opts.input);
  const input = opts.plan === 'business' && !opts.input?.items ? { ...base, items: [...(base.items as unknown[]), ...ADDONS] } : base;
  const quoteId = createQuote(db, t.workspace, t.actor, input, { send: opts.send ?? true, now: NOW });
  const detail = getQuoteDetail(db, t.workspace.id, quoteId)!;
  return { ...t, quoteId, detail, token: quotePath(db, detail.quote).slice('/q/'.length) };
}

export function detailOf(db: Db, s: { workspace: WorkspaceRow; quoteId: string }): QuoteDetail {
  return getQuoteDetail(db, s.workspace.id, s.quoteId)!;
}

export function addonId(detail: QuoteDetail, part: string): string {
  const found = detail.items.find((i) => i.kind === 'addon' && i.name.includes(part));
  if (!found) throw new Error(`No add-on matching "${part}"`);
  return found.id;
}

/** Accepts a scenario's quote with a drawn signature unless overridden. */
export function accept(db: Db, s: Scenario, overrides: Partial<AcceptInput> = {}) {
  return acceptQuote(db, {
    token: s.token,
    revision: detailOf(db, s).quote.revision,
    addonIds: [],
    signerName: 'Jordan Lee',
    signerTitle: 'COO',
    kind: 'drawn',
    signatureData: SIGNATURE,
    consent: true,
    ip: '198.51.100.24',
    userAgent: 'vitest',
    now: NOW + 3_600_000,
    ...overrides,
  });
}

/** Asserts that `fn` fails with the given AppError code (sync or async). */
export async function expectCode(fn: () => unknown, code: ErrorCode): Promise<void> {
  let caught: unknown;
  try {
    await fn();
  } catch (e) {
    caught = e;
  }
  if (!(caught instanceof AppError)) throw new Error(`Expected AppError("${code}") but got ${caught === undefined ? 'no error' : String(caught)}`);
  if (caught.code !== code) throw new Error(`Expected AppError("${code}") but got AppError("${caught.code}")`);
}

export function count(db: Db, table: string, where = '1=1', ...params: unknown[]): number {
  return (db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`).get(...params) as { n: number }).n;
}

export interface OutboxRow {
  to_email: string;
  template: string;
  locale: string;
  subject: string;
  body: string;
  status: string;
  attempts: number;
  quote_id: string | null;
  recipient_gen: number | null;
}

export function outbox(db: Db, template?: string): OutboxRow[] {
  return (template ? db.prepare('SELECT * FROM email_outbox WHERE template = ? ORDER BY id').all(template) : db.prepare('SELECT * FROM email_outbox ORDER BY id').all()) as OutboxRow[];
}
