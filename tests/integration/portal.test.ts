import { deflateSync } from 'node:zlib';
import { beforeEach, describe, expect, it } from 'vitest';
import type { Db } from '@/lib/db';
import { listEntityAudit } from '@/lib/audit';
import sharp from 'sharp';
import { CLIENT_LINK } from '@/lib/email/send';
import { sha256Hex } from '@/lib/tokens';
import { MAX_SIGNATURE_BYTES, MIN_SIGNATURE_INK, VIEW_WINDOW_SEC, buildSnapshot, parseSignatureImage, parseSnapshot, recordView, requestRevision, verifySignature } from '@/lib/services/portal';
import { archiveQuote, countActiveQuotes, resolveQuote, sendQuote, updateQuote } from '@/lib/services/quotes';
import { DAY, EXE, JPG, NOW, PNG, SIGNATURE, accept, addonId, count, dataUrl, detailOf, expectCode, makePng, makeRgbPng, makeScenario, outbox, pngChunk, PNG_SIGNATURE, quoteInput, RGB_INK, testDb, type Scenario } from '../helpers';

let db: Db;
beforeEach(() => {
  db = testDb();
});

const CLIENT_IP = '198.51.100.24';
const ihdr = (width: number, height: number) => {
  const b = Buffer.alloc(13);
  b.writeUInt32BE(width, 0);
  b.writeUInt32BE(height, 4);
  b.set([8, 6, 0, 0, 0], 8);
  return b;
};
const corrupt = (bytes: Buffer, at: number) => {
  const copy = Buffer.from(bytes);
  copy[at] = copy[at]! ^ 0xff;
  return copy;
};
const view = (s: Scenario, ip = CLIENT_IP, now = NOW + 60_000) => recordView(db, resolveQuote(db, s.token)!, ip, now);

describe('view tracking', () => {
  it('moves Sent → Viewed and records the first view', async () => {
    const s = await makeScenario(db);
    expect(view(s)).toBe(true);
    expect(detailOf(db, s).quote).toMatchObject({ status: 'viewed', view_count: 1, first_viewed_at: NOW + 60_000, last_viewed_at: NOW + 60_000 });
    expect(listEntityAudit(db, s.workspace.id, s.quoteId)[0]).toMatchObject({ action: 'quote.viewed', actor_type: 'client', actor_label: 'Jordan Lee', ip: CLIENT_IP });
  });

  it('counts repeat visits from one IP once per window', async () => {
    const s = await makeScenario(db);
    const t0 = NOW + 60_000;
    expect(view(s, CLIENT_IP, t0)).toBe(true);
    expect(view(s, CLIENT_IP, t0 + 1000)).toBe(false);
    expect(view(s, CLIENT_IP, t0 + VIEW_WINDOW_SEC * 1000 - 1)).toBe(false);
    expect(view(s, CLIENT_IP, t0 + VIEW_WINDOW_SEC * 1000)).toBe(true);
    expect(detailOf(db, s).quote).toMatchObject({ view_count: 2, first_viewed_at: t0, last_viewed_at: t0 + VIEW_WINDOW_SEC * 1000 });
  });

  it('counts different visitors separately', async () => {
    const s = await makeScenario(db);
    view(s, '198.51.100.1');
    view(s, '198.51.100.2');
    view(s, '2001:db8::7');
    expect(detailOf(db, s).quote.view_count).toBe(3);
    expect(count(db, 'audit_logs', `action = 'quote.viewed'`)).toBe(3);
  });

  it('notifies the workspace on the first view only', async () => {
    const s = await makeScenario(db);
    view(s, '198.51.100.1');
    view(s, '198.51.100.2');
    const mails = outbox(db, 'quote_viewed');
    expect(mails).toHaveLength(1);
    expect(mails[0]).toMatchObject({ to_email: s.user.email });
    expect(mails[0]!.subject).toContain('Acme Inc.');
    expect(mails[0]!.body).toContain(`/dashboard/quotes/${s.quoteId}`);
  });

  it('does not track drafts or accepted quotes', async () => {
    const draft = await makeScenario(db, { send: false });
    expect(view(draft)).toBe(false);
    expect(detailOf(db, draft).quote).toMatchObject({ status: 'draft', view_count: 0 });

    const done = await makeScenario(db);
    accept(db, done);
    expect(view(done)).toBe(false);
    expect(detailOf(db, done).quote).toMatchObject({ status: 'accepted', view_count: 0 });
  });

  it('counts the first look at a re-sent quote even right after viewing the previous one', async () => {
    const s = await makeScenario(db);
    const t0 = NOW + 60_000;
    expect(view(s, CLIENT_IP, t0)).toBe(true);
    updateQuote(db, s.workspace, s.actor, s.quoteId, quoteInput({ taxRate: '5' }), { send: true, now: t0 + 30_000 });
    expect(detailOf(db, s).quote.status).toBe('sent');
    expect(view(s, CLIENT_IP, t0 + 60_000)).toBe(true);
    expect(detailOf(db, s).quote).toMatchObject({ status: 'viewed', view_count: 2 });
  });

  it('decides on the stored quote, not on the caller’s stale copy', async () => {
    const s = await makeScenario(db);
    const [first, second] = [resolveQuote(db, s.token)!, resolveQuote(db, s.token)!];
    // Two requests loaded the quote before either recorded its view.
    expect(recordView(db, first, '198.51.100.1', NOW)).toBe(true);
    expect(recordView(db, second, '198.51.100.2', NOW)).toBe(true);
    expect(outbox(db, 'quote_viewed')).toHaveLength(1);
    // A page loaded before the quote was archived must not count a view afterwards.
    const stale = resolveQuote(db, s.token)!;
    archiveQuote(db, s.workspace.id, s.actor, s.quoteId, NOW);
    expect(recordView(db, stale, '198.51.100.3', NOW)).toBe(false);
    expect(detailOf(db, s).quote.view_count).toBe(2);
  });

  it('keeps one quote’s views apart from another’s', async () => {
    const a = await makeScenario(db);
    const b = await makeScenario(db);
    view(a);
    expect(view(b)).toBe(true);
    expect(detailOf(db, a).quote.view_count).toBe(1);
    expect(detailOf(db, b).quote.view_count).toBe(1);
  });
});

describe('signature image', () => {
  it('accepts a real PNG data URL', () => {
    expect(parseSignatureImage(SIGNATURE).equals(PNG)).toBe(true);
  });

  it('treats an untouched (fully transparent) canvas as no signature', async () => {
    await expectCode(() => parseSignatureImage(dataUrl(makePng(600, 180, { ink: false }))), 'signature_required');
  });

  /** A 600×180 canvas with `pixels` pixels of one colour on a transparent background. */
  const stroke = (rgba: [number, number, number, number], pixels: number) => {
    const stride = 600 * 4 + 1;
    const raw = Buffer.alloc(stride * 180);
    for (let i = 0; i < pixels; i++) raw.set(rgba, 90 * stride + 1 + i * 4);
    return dataUrl(Buffer.concat([PNG_SIGNATURE, pngChunk('IHDR', ihdr(600, 180)), pngChunk('IDAT', deflateSync(raw)), pngChunk('IEND', Buffer.alloc(0))]));
  };

  it.each([
    ['white ink', stroke([255, 255, 255, 255], 400)],
    ['ink that is fully transparent', stroke([0, 0, 0, 0], 400)],
    ['ink too faint to see on paper', stroke([0, 0, 0, 40], 400)],
    ['a light grey smudge', stroke([230, 230, 230, 255], 400)],
    ['a single dot', stroke([22, 32, 46, 255], MIN_SIGNATURE_INK - 1)],
  ])('treats %s as no signature', async (_label, v) => {
    await expectCode(() => parseSignatureImage(v), 'signature_required');
  });

  it('accepts the smallest mark that counts as a signature, in any dark colour', () => {
    expect(() => parseSignatureImage(stroke([22, 32, 46, 255], MIN_SIGNATURE_INK))).not.toThrow();
    expect(() => parseSignatureImage(stroke([0, 0, 160, 255], 200))).not.toThrow();
    expect(() => parseSignatureImage(stroke([0, 0, 0, 128], 200))).not.toThrow();
  });

  it('rejects a signature whose ink a tRNS chunk can make invisible', async () => {
    // An RGB image with a dark stroke is a signature …
    expect(parseSignatureImage(dataUrl(makeRgbPng())).length).toBeGreaterThan(0);
    // … unless the file also declares a colour transparent (here: the stroke itself).
    await expectCode(() => parseSignatureImage(dataUrl(makeRgbPng(600, 180, RGB_INK))), 'signature_invalid');
    await expectCode(() => parseSignatureImage(dataUrl(makeRgbPng(600, 180, [255, 255, 255]))), 'signature_invalid');
  });

  it('rejects PNG variants the signature pad never produces, since their ink cannot be checked', async () => {
    const drawn = sharp(PNG);
    await expectCode(async () => parseSignatureImage(dataUrl(await drawn.clone().png({ palette: true }).toBuffer())), 'signature_invalid');
    await expectCode(async () => parseSignatureImage(dataUrl(await drawn.clone().png({ progressive: true }).toBuffer())), 'signature_invalid');
    await expectCode(async () => parseSignatureImage(dataUrl(await drawn.clone().toColourspace('rgb16').png().toBuffer())), 'signature_invalid');
    // Re-encoded by another encoder with other filters and compression, the same drawing is still accepted.
    const reencoded = await drawn.clone().png({ compressionLevel: 9, adaptiveFiltering: true }).toBuffer();
    expect(parseSignatureImage(dataUrl(reencoded)).equals(reencoded)).toBe(true);
  });

  it('accepts a signer whose name is as long as a client name may be', async () => {
    const s = await makeScenario(db, { input: { clientName: 'N'.repeat(120) } });
    accept(db, s, { signerName: 'N'.repeat(120) });
    expect(detailOf(db, s).signature!.signer_name).toHaveLength(120);
  });

  it.each([undefined, null, '', '   ', 42])('requires a signature (%j)', async (v) => {
    await expectCode(() => parseSignatureImage(v), 'signature_required');
  });

  it.each([
    ['a JPEG labelled as PNG', dataUrl(JPG)],
    ['an executable labelled as PNG', dataUrl(EXE)],
    ['a JPEG data URL', dataUrl(JPG, 'image/jpeg')],
    ['an SVG data URL', `data:image/svg+xml;base64,${Buffer.from('<svg onload="alert(1)"/>').toString('base64')}`],
    ['text that is not a data URL', 'hello'],
    ['invalid base64', 'data:image/png;base64,@@@@'],
    ['a truncated PNG', dataUrl(PNG.subarray(0, 20))],
    ['a PNG cut off before its end marker', dataUrl(PNG.subarray(0, PNG.length - 12))],
    ['a PNG with a corrupted checksum', dataUrl(corrupt(PNG, 30))],
    ['a PNG whose pixel data is too short for its size', dataUrl(Buffer.concat([PNG_SIGNATURE, pngChunk('IHDR', ihdr(600, 180)), pngChunk('IDAT', deflateSync(Buffer.alloc(16))), pngChunk('IEND', Buffer.alloc(0))]))],
    ['a PNG whose pixel data is not zlib', dataUrl(Buffer.concat([PNG_SIGNATURE, pngChunk('IHDR', ihdr(4, 4)), pngChunk('IDAT', Buffer.from('not compressed')), pngChunk('IEND', Buffer.alloc(0))]))],
    ['a PNG with data appended after its end', dataUrl(Buffer.concat([PNG, Buffer.from('<script>alert(1)</script>')]))],
    ['a PNG without pixel data', dataUrl(Buffer.concat([PNG_SIGNATURE, pngChunk('IHDR', ihdr(4, 4)), pngChunk('IEND', Buffer.alloc(0))]))],
    ['a PNG with a zero dimension', dataUrl(makePng(0, 180))],
    ['an oversized canvas', dataUrl(makePng(4000, 180))],
    ['a PNG above the size cap', dataUrl(Buffer.concat([PNG, Buffer.alloc(MAX_SIGNATURE_BYTES)]))],
    ['an absurdly long payload', `data:image/png;base64,${'A'.repeat(MAX_SIGNATURE_BYTES * 2)}`],
  ])('rejects %s', async (_label, v) => {
    await expectCode(() => parseSignatureImage(v), 'signature_invalid');
  });
});

describe('accept & sign', () => {
  it('records the signature, timestamp, IP and document hash', async () => {
    const s = await makeScenario(db);
    view(s);
    const res = accept(db, s);
    const d = detailOf(db, s);
    expect(d.quote).toMatchObject({ status: 'accepted', accepted_at: NOW + 3_600_000 });
    expect(d.signature).toMatchObject({ id: res.signatureId, signer_name: 'Jordan Lee', signer_title: 'COO', kind: 'drawn', typed_text: null, ip: CLIENT_IP, user_agent: 'vitest', signed_at: NOW + 3_600_000, total: 165_000, doc_hash: res.docHash });
    expect(Buffer.from(d.signature!.image!).equals(PNG)).toBe(true);
    expect(res.docHash).toMatch(/^[0-9a-f]{64}$/);
    expect(res.docHash).toBe(sha256Hex(d.signature!.snapshot));
    expect(verifySignature(d.signature!)).toBe(true);
  });

  it('writes the acceptance to the audit log with the client IP and hash', async () => {
    const s = await makeScenario(db);
    const { docHash } = accept(db, s);
    const [entry] = listEntityAudit(db, s.workspace.id, s.quoteId);
    expect(entry).toMatchObject({ action: 'quote.accepted', actor_type: 'client', actor_label: 'Jordan Lee, COO', ip: CLIENT_IP, created_at: NOW + 3_600_000 });
    expect(entry!.detail).toContain('$1,650.00');
    expect(entry!.detail).toContain(`sha256:${docHash}`);
    expect(entry!.detail).toContain(`record ${detailOf(db, s).signature!.id}`);
  });

  it('accepts a typed signature without an image', async () => {
    const s = await makeScenario(db);
    accept(db, s, { kind: 'typed', typedSignature: '  Jordan   Lee ', signatureData: '' });
    expect(detailOf(db, s).signature).toMatchObject({ kind: 'typed', typed_text: 'Jordan Lee', image: null });
  });

  it('freezes the add-ons the client chose and prices them in', async () => {
    const s = await makeScenario(db, { plan: 'business' });
    const [maintenance, priority] = [addonId(s.detail, 'maintenance'), addonId(s.detail, 'Priority')];
    // The client unticks the pre-selected add-on and ticks the other one.
    const res = accept(db, s, { addonIds: [priority] });
    expect(res.total).toBe(220_000); // (1,500 + 500) × 1.10
    const d = detailOf(db, s);
    expect(Object.fromEntries(d.items.filter((i) => i.kind === 'addon').map((i) => [i.id, i.selected]))).toEqual({ [maintenance]: 0, [priority]: 1 });
    expect(d.totals.total).toBe(220_000);
    expect(d.signature!.total).toBe(220_000);
  });

  it.each([
    ['none', [] as string[], 165_000],
    ['the default one', ['maintenance'], 198_000],
    ['both', ['maintenance', 'Priority'], 253_000],
  ])('totals correctly with %s of the add-ons selected', async (_label, parts, total) => {
    const s = await makeScenario(db, { plan: 'business' });
    const res = accept(db, s, { addonIds: parts.map((p) => addonId(s.detail, p)) });
    expect(res.total).toBe(total);
    expect(parseSnapshot(detailOf(db, s).signature!).totals.total).toBe(total);
  });

  it('snapshots exactly what was signed', async () => {
    const s = await makeScenario(db, { plan: 'business' });
    accept(db, s, { addonIds: [addonId(s.detail, 'Priority')] });
    const snap = parseSnapshot(detailOf(db, s).signature!);
    expect(snap).toMatchObject({
      v: 1,
      quote: { id: s.quoteId, number: 'Q-0001', title: 'Website redesign', revision: 1, currency: 'USD', validUntil: '2027-04-09', terms: '50% due on signature.' },
      seller: { workspaceId: s.workspace.id, name: s.workspace.name },
      client: { name: 'Jordan Lee', company: 'Acme Inc.', email: 'jordan@acme.example' },
      pricing: { discountType: 'none', discountValue: 0, taxRateBp: 1000 },
      totals: { lines: 150_000, addons: 50_000, subtotal: 200_000, discount: 0, tax: 20_000, total: 220_000 },
    });
    expect(snap.items.map((i) => [i.kind, i.name, i.total, i.selected])).toEqual([
      ['line', 'Design', 100_000, true],
      ['line', 'Development', 50_000, true],
      ['addon', 'Monthly maintenance', 30_000, false],
      ['addon', 'Priority delivery', 50_000, true],
    ]);
  });

  it('hashes deterministically and differently per selection', async () => {
    const s = await makeScenario(db, { plan: 'business' });
    const ctx = resolveQuote(db, s.token)!;
    const hash = (ids: string[]) => sha256Hex(JSON.stringify(buildSnapshot(ctx.quote, ctx.workspace, ctx.items, new Set(ids))));
    const priority = addonId(s.detail, 'Priority');
    expect(hash([priority])).toBe(hash([priority]));
    expect(hash([priority])).not.toBe(hash([]));
    expect(accept(db, s, { addonIds: [priority] }).docHash).toBe(hash([priority]));
  });

  it('detects tampering with the stored record', async () => {
    const s = await makeScenario(db);
    accept(db, s);
    const sig = detailOf(db, s).signature!;
    expect(verifySignature({ ...sig, snapshot: sig.snapshot.replace('165000', '100') })).toBe(false);
    expect(verifySignature({ ...sig, doc_hash: '0'.repeat(64) })).toBe(false);
  });

  it('can be accepted exactly once', async () => {
    const s = await makeScenario(db);
    accept(db, s);
    await expectCode(() => accept(db, s, { signerName: 'Someone Else' }), 'already_accepted');
    expect(count(db, 'signatures')).toBe(1);
    expect(detailOf(db, s).signature!.signer_name).toBe('Jordan Lee');
  });

  it('refuses a stale page after the seller edited the quote', async () => {
    const s = await makeScenario(db);
    updateQuote(db, s.workspace, s.actor, s.quoteId, quoteInput({ items: [{ kind: 'line', name: 'Design', quantity: '1', unitPrice: '9000' }] }), { now: NOW });
    await expectCode(() => accept(db, s, { revision: 1 }), 'quote_changed');
    expect(detailOf(db, s).quote.status).toBe('sent');
    expect(accept(db, s, { revision: 2 }).total).toBe(990_000);
  });

  it('refuses expired quotes but still accepts on the last valid day', async () => {
    const s = await makeScenario(db, { input: { validUntil: '2027-03-12' } });
    await expectCode(() => accept(db, s, { now: NOW + 3 * DAY }), 'quote_expired');
    expect(count(db, 'signatures')).toBe(0);
    expect(accept(db, s, { now: NOW + 2 * DAY }).total).toBe(165_000);
  });

  it.each([
    ['consent', { consent: false }, 'consent_required'],
    ['a signer name', { signerName: '  ' }, 'signer_required'],
    ['a drawn signature', { signatureData: '' }, 'signature_required'],
    ['a valid image', { signatureData: dataUrl(JPG) }, 'signature_invalid'],
    ['typed text for a typed signature', { kind: 'typed', typedSignature: ' ' }, 'signature_required'],
    ['a sane signer name', { signerName: 'x'.repeat(121) }, 'invalid_input'],
    ['ink on the canvas', { signatureData: dataUrl(makePng(600, 180, { ink: false })) }, 'signature_required'],
  ] as const)('requires %s', async (_label, overrides, code) => {
    const s = await makeScenario(db);
    await expectCode(() => accept(db, s, overrides as never), code);
    expect(detailOf(db, s).quote.status).toBe('sent');
    expect(count(db, 'signatures')).toBe(0);
  });

  it('rejects add-on ids that do not belong to the quote', async () => {
    const mine = await makeScenario(db, { plan: 'business' });
    const other = await makeScenario(db, { plan: 'business' });
    await expectCode(() => accept(db, mine, { addonIds: [addonId(other.detail, 'Priority')] }), 'invalid_input');
    // Regular lines are not optional, so their ids are not valid selections either.
    await expectCode(() => accept(db, mine, { addonIds: [mine.detail.items[0]!.id] }), 'invalid_input');
    expect(count(db, 'signatures')).toBe(0);
  });

  it('refuses drafts, archived quotes and forged links', async () => {
    const draft = await makeScenario(db, { send: false });
    await expectCode(() => accept(db, draft), 'link_invalid');

    const archived = await makeScenario(db);
    archiveQuote(db, archived.workspace.id, archived.actor, archived.quoteId, NOW);
    await expectCode(() => accept(db, archived), 'link_invalid');

    const live = await makeScenario(db);
    await expectCode(() => accept(db, live, { token: `${live.quoteId}.${'A'.repeat(43)}` }), 'link_invalid');
    expect(count(db, 'signatures')).toBe(0);
  });

  it('emails the workspace and sends the client a signed copy', async () => {
    const s = await makeScenario(db);
    const { docHash } = accept(db, s);
    const [toOwner] = outbox(db, 'quote_accepted');
    expect(toOwner).toMatchObject({ to_email: s.user.email, locale: 'en' });
    expect(toOwner!.body).toContain('$1,650.00');
    const [toClient] = outbox(db, 'quote_signed_copy');
    expect(toClient).toMatchObject({ to_email: 'jordan@acme.example' });
    expect(toClient!.body).toContain(docHash);
    // The certificate link is filled in at delivery; the stored body never holds the token.
    expect(toClient!.body).toContain(`${CLIENT_LINK}/certificate`);
    expect(toClient!.body).not.toContain(s.token);
  });

  it('localises both emails independently', async () => {
    const s = await makeScenario(db, { locale: 'ko', input: { locale: 'en' } });
    accept(db, s);
    expect(outbox(db, 'quote_accepted')[0]).toMatchObject({ locale: 'ko' });
    expect(outbox(db, 'quote_accepted')[0]!.subject).toMatch(/[가-힣]/);
    expect(outbox(db, 'quote_signed_copy')[0]).toMatchObject({ locale: 'en' });
  });

  it('skips the signed copy when the client has no email', async () => {
    const s = await makeScenario(db, { input: { clientEmail: '' } });
    accept(db, s);
    expect(outbox(db, 'quote_signed_copy')).toHaveLength(0);
    expect(outbox(db, 'quote_accepted')).toHaveLength(1);
  });

  it('frees the active-quote slot', async () => {
    const s = await makeScenario(db);
    expect(countActiveQuotes(db, s.workspace.id)).toBe(1);
    accept(db, s);
    expect(countActiveQuotes(db, s.workspace.id)).toBe(0);
  });

  it('truncates an oversized user agent instead of failing', async () => {
    const s = await makeScenario(db);
    accept(db, s, { userAgent: 'u'.repeat(5000) });
    expect(detailOf(db, s).signature!.user_agent).toHaveLength(300);
  });
});

describe('request revision', () => {
  const ask = (s: Scenario, overrides: Partial<Parameters<typeof requestRevision>[1]> = {}) =>
    requestRevision(db, { token: s.token, comment: 'Can we split the payment in three?', author: 'Jordan', ip: CLIENT_IP, now: NOW + 7_200_000, ...overrides });

  it('stores the comment and flags the quote', async () => {
    const s = await makeScenario(db);
    ask(s);
    const d = detailOf(db, s);
    expect(d.quote.status).toBe('revision_requested');
    expect(d.revisions).toHaveLength(1);
    expect(d.revisions[0]).toMatchObject({ author: 'Jordan', comment: 'Can we split the payment in three?', quote_revision: 1, ip: CLIENT_IP, created_at: NOW + 7_200_000 });
    expect(listEntityAudit(db, s.workspace.id, s.quoteId)[0]).toMatchObject({ action: 'quote.revision_requested', actor_type: 'client', actor_label: 'Jordan', ip: CLIENT_IP });
  });

  it('emails the workspace with the comment', async () => {
    const s = await makeScenario(db);
    ask(s, { comment: 'Line one\r\nLine two' });
    const [mail] = outbox(db, 'revision_requested');
    expect(mail).toMatchObject({ to_email: s.user.email });
    expect(mail!.body).toContain('Line one\nLine two');
    expect(detailOf(db, s).revisions[0]!.comment).toBe('Line one\nLine two');
  });

  it('keeps the whole comment in the audit trail', async () => {
    const s = await makeScenario(db);
    const comment = 'Please revise. '.repeat(133).trim();
    expect(comment.length).toBeGreaterThan(1900);
    ask(s, { comment });
    expect(listEntityAudit(db, s.workspace.id, s.quoteId)[0]!.detail).toContain(comment);
  });

  it('refuses a request written against a version the client is no longer looking at', async () => {
    const s = await makeScenario(db);
    updateQuote(db, s.workspace, s.actor, s.quoteId, quoteInput({ taxRate: '5' }), { now: NOW });
    await expectCode(() => ask(s, { revision: 1 }), 'quote_changed');
    expect(detailOf(db, s).quote.status).toBe('sent');
    expect(count(db, 'quote_revisions')).toBe(0);
    ask(s, { revision: 2 });
    expect(detailOf(db, s).revisions[0]).toMatchObject({ quote_revision: 2 });
  });

  it('falls back to the client name when no author is given', async () => {
    const s = await makeScenario(db);
    ask(s, { author: '' });
    expect(listEntityAudit(db, s.workspace.id, s.quoteId)[0]!.actor_label).toBe('Jordan Lee');
  });

  it.each([
    ['an empty comment', { comment: '   ' }, 'comment_required'],
    ['a missing comment', { comment: undefined }, 'comment_required'],
    ['an overlong comment', { comment: 'x'.repeat(2001) }, 'invalid_input'],
    ['an overlong author', { author: 'x'.repeat(101) }, 'invalid_input'],
  ] as const)('rejects %s', async (_label, overrides, code) => {
    const s = await makeScenario(db);
    await expectCode(() => ask(s, overrides), code);
    expect(detailOf(db, s).quote.status).toBe('sent');
    expect(count(db, 'quote_revisions')).toBe(0);
  });

  it('locks signing until the seller sends the quote again', async () => {
    const s = await makeScenario(db);
    ask(s);
    await expectCode(() => accept(db, s), 'invalid_state');
    await expectCode(() => ask(s), 'invalid_state');

    updateQuote(db, s.workspace, s.actor, s.quoteId, quoteInput({ terms: 'Three instalments.' }), { send: true, now: NOW + 3 * 3_600_000 });
    expect(detailOf(db, s).quote).toMatchObject({ status: 'sent', revision: 2 });
    expect(accept(db, s, { now: NOW + 4 * 3_600_000 }).total).toBe(165_000);
    expect(detailOf(db, s).revisions).toHaveLength(1);
  });

  it('can be re-sent unchanged after a revision request', async () => {
    const s = await makeScenario(db);
    ask(s);
    sendQuote(db, s.workspace, s.actor, s.quoteId, NOW + 3 * 3_600_000);
    expect(detailOf(db, s).quote).toMatchObject({ status: 'sent', revision: 1 });
    expect(outbox(db, 'quote_sent')).toHaveLength(2);
  });

  it('still tracks views while a revision is pending', async () => {
    const s = await makeScenario(db);
    ask(s);
    expect(view(s)).toBe(true);
    expect(detailOf(db, s).quote).toMatchObject({ status: 'revision_requested', view_count: 1 });
  });

  it('is refused on accepted quotes, drafts and bad links', async () => {
    const done = await makeScenario(db);
    accept(db, done);
    await expectCode(() => ask(done), 'already_accepted');

    const draft = await makeScenario(db, { send: false });
    await expectCode(() => ask(draft), 'link_invalid');
    await expectCode(() => ask(draft, { token: 'garbage' }), 'link_invalid');
    expect(count(db, 'quote_revisions')).toBe(0);
  });
});
