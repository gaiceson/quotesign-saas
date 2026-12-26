import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Db } from '@/lib/db';
import { CLIENT_LINK, clientEmailState, emailDeliveryEnabled, MAX_EMAIL_ATTEMPTS, pruneOutbox, queueEmail, retryPendingEmails, scrubLinks } from '@/lib/email/send';
import { renameWorkspace } from '@/lib/services/branding';
import { archiveQuote, regenerateLink, resendQuoteEmail, updateQuote, type QuoteInput } from '@/lib/services/quotes';
import { accept, count, DAY, makeScenario, NOW, outbox, quoteInput, testDb } from '../helpers';

const RESEND = { EMAIL_DRIVER: 'resend', RESEND_API_KEY: 're_test', EMAIL_FROM: 'QuoteSign <no-reply@example.com>', NODE_ENV: 'test' };
const MSG = {
  workspaceId: null,
  to: 'owner@example.com',
  template: 'quote_viewed' as const,
  locale: 'en' as const,
  vars: { clientName: 'Acme Inc.', number: 'Q-0001', title: 'Website redesign', link: 'https://x/dashboard/quotes/abc' },
};
const MIN = 60_000;

const ok = () => vi.fn(async () => Response.json({ id: 'email_1' }));
const down = () => vi.fn(async () => new Response('unavailable', { status: 503 }));
const asFetch = (f: unknown) => f as typeof fetch;

let db: Db;
beforeEach(() => {
  db = testDb();
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

const row = (id: number) => db.prepare('SELECT status, attempts, error FROM email_outbox WHERE id = ?').get(id) as { status: string; attempts: number; error: string | null };
const settled = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('email outbox', () => {
  it('only records the message with the log driver', async () => {
    const fetchMock = ok();
    const id = queueEmail(db, MSG, { EMAIL_DRIVER: 'log', NODE_ENV: 'test' }, asFetch(fetchMock));
    expect(row(id)).toMatchObject({ status: 'logged', attempts: 0 });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await retryPendingEmails(db, { EMAIL_DRIVER: 'log' }, asFetch(fetchMock))).toEqual({ sent: 0, failed: 0 });
  });

  it('falls back to the log driver when resend is selected but not fully configured', () => {
    const id = queueEmail(db, MSG, { EMAIL_DRIVER: 'resend', NODE_ENV: 'test' }, asFetch(ok()));
    expect(row(id).status).toBe('logged');
  });

  it('delivers through Resend and marks the row sent', async () => {
    const fetchMock = ok();
    const id = queueEmail(db, MSG, RESEND, asFetch(fetchMock));
    await settled();
    expect(row(id)).toMatchObject({ status: 'sent', attempts: 1, error: null });
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://api.resend.com/emails');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer re_test');
    expect(JSON.parse(init.body as string)).toMatchObject({ from: RESEND.EMAIL_FROM, to: ['owner@example.com'] });
  });

  it('keeps a failed delivery in the outbox and retries it later', async () => {
    const id = queueEmail(db, MSG, RESEND, asFetch(down()));
    await settled();
    expect(row(id)).toMatchObject({ status: 'failed', attempts: 1 });
    expect(row(id).error).toContain('503');

    expect(await retryPendingEmails(db, RESEND, asFetch(ok()))).toEqual({ sent: 1, failed: 0 });
    expect(row(id)).toMatchObject({ status: 'sent', attempts: 2, error: null });
    // Nothing left to do on the next run.
    const again = ok();
    expect(await retryPendingEmails(db, RESEND, asFetch(again))).toEqual({ sent: 0, failed: 0 });
    expect(again).not.toHaveBeenCalled();
  });

  it('picks up rows stranded in "queued" by a restart, but not ones still in flight', async () => {
    const now = Date.now();
    db.prepare(`INSERT INTO email_outbox (to_email, template, locale, subject, body, status, created_at) VALUES ('a@example.com', 'quote_viewed', 'en', 's', 'b', 'queued', ?)`).run(now - 10 * MIN);
    db.prepare(`INSERT INTO email_outbox (to_email, template, locale, subject, body, status, created_at) VALUES ('b@example.com', 'quote_viewed', 'en', 's', 'b', 'queued', ?)`).run(now - 1000);
    const fetchMock = ok();
    expect(await retryPendingEmails(db, RESEND, asFetch(fetchMock), now)).toEqual({ sent: 1, failed: 0 });
    expect(JSON.parse((fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].body as string).to).toEqual(['a@example.com']);
  });

  it('gives up after the maximum number of attempts and on week-old messages', async () => {
    const id = queueEmail(db, MSG, RESEND, asFetch(down()));
    await settled();
    for (let i = 1; i < MAX_EMAIL_ATTEMPTS; i++) expect(await retryPendingEmails(db, RESEND, asFetch(down()))).toEqual({ sent: 0, failed: 1 });
    expect(row(id).attempts).toBe(MAX_EMAIL_ATTEMPTS);
    const fetchMock = ok();
    expect(await retryPendingEmails(db, RESEND, asFetch(fetchMock))).toEqual({ sent: 0, failed: 0 });

    db.prepare(`INSERT INTO email_outbox (to_email, template, locale, subject, body, status, created_at) VALUES ('old@example.com', 'quote_viewed', 'en', 's', 'b', 'failed', ?)`).run(Date.now() - 8 * 24 * 60 * MIN);
    expect(await retryPendingEmails(db, RESEND, asFetch(fetchMock))).toEqual({ sent: 0, failed: 0 });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('sends each message once when two retry runs overlap', async () => {
    const ids = [queueEmail(db, MSG, RESEND, asFetch(down())), queueEmail(db, { ...MSG, to: 'second@example.com' }, RESEND, asFetch(down()))];
    await settled();
    const fetchMock = ok();
    const runs = await Promise.all([retryPendingEmails(db, RESEND, asFetch(fetchMock)), retryPendingEmails(db, RESEND, asFetch(fetchMock))]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(runs[0].sent + runs[1].sent).toBe(2);
    for (const id of ids) expect(row(id)).toMatchObject({ status: 'sent', attempts: 2 });
  });

  it('does not let a delivery that outlived its lease overwrite a later result', async () => {
    let release!: (r: Response) => void;
    const slow = vi.fn(() => new Promise<Response>((resolve) => (release = resolve)));
    const id = queueEmail(db, MSG, RESEND, asFetch(slow));
    // Still in flight: the retry job must not touch it yet.
    expect(await retryPendingEmails(db, RESEND, asFetch(ok()))).toEqual({ sent: 0, failed: 0 });
    // Lease expired: the retry job takes over and succeeds.
    expect(await retryPendingEmails(db, RESEND, asFetch(ok()), Date.now() + 5 * MIN)).toEqual({ sent: 1, failed: 0 });
    release(new Response('late failure', { status: 503 }));
    await settled();
    expect(row(id)).toMatchObject({ status: 'sent', attempts: 2, error: null });
  });

  it('starts delivering only after the surrounding transaction has committed', async () => {
    const fetchMock = ok();
    let id = 0;
    db.transaction(() => {
      id = queueEmail(db, MSG, RESEND, asFetch(fetchMock));
      expect(row(id)).toMatchObject({ status: 'queued', attempts: 0 });
    })();
    expect(fetchMock).not.toHaveBeenCalled();
    await settled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(row(id)).toMatchObject({ status: 'sent', attempts: 1 });
  });

  it('sends nothing when the surrounding transaction rolls back', async () => {
    const fetchMock = ok();
    expect(() =>
      db.transaction(() => {
        queueEmail(db, MSG, RESEND, asFetch(fetchMock));
        throw new Error('the quote could not be saved');
      })(),
    ).toThrow('the quote could not be saved');
    await settled();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(count(db, 'email_outbox')).toBe(0);
    expect(await retryPendingEmails(db, RESEND, asFetch(fetchMock), Date.now() + 10 * MIN)).toEqual({ sent: 0, failed: 0 });
  });

  it('survives a network exception without throwing into the caller', async () => {
    const id = queueEmail(db, MSG, RESEND, asFetch(vi.fn(async () => Promise.reject(new Error('ECONNRESET')))));
    await settled();
    expect(row(id)).toMatchObject({ status: 'failed', attempts: 1 });
    expect(row(id).error).toContain('ECONNRESET');
  });
});

describe('emails that carry a client link', () => {
  const LINK = /\/q\/[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}/;
  let network: ReturnType<typeof ok>;
  type Sent = Awaited<ReturnType<typeof sentQuote>>;

  /** A sent quote whose "your quote is ready" email is in the outbox; `impl` answers the delivery. */
  async function sentQuote(impl: ReturnType<typeof ok>, input: Partial<QuoteInput> = {}) {
    network = impl;
    vi.stubGlobal('fetch', impl);
    for (const [k, v] of Object.entries(RESEND)) vi.stubEnv(k, v);
    const s = await makeScenario(db, { input });
    await settled();
    return s;
  }
  const first = () => outbox(db, 'quote_sent')[0]!;
  const texts = (impl: ReturnType<typeof ok>) => impl.mock.calls.map((c) => (JSON.parse((c as unknown as [string, RequestInit])[1].body as string) as { text: string }).text);
  // Like the daily job: the same environment (APP_URL, APP_SECRET) the quote was sent under.
  const retry = (impl = ok(), now?: number) => retryPendingEmails(db, process.env, asFetch(impl), now).then((r) => ({ ...r, calls: impl.mock.calls.length, texts: texts(impl) }));
  const rows = (template: string) => db.prepare('SELECT status, error, body, subject FROM email_outbox WHERE template = ? ORDER BY id').all(template) as { status: string; error: string | null; body: string; subject: string }[];

  // The quotes of these tests are valid until 2027-04-09; the clock must not decide the outcome.
  beforeEach(() => void vi.useFakeTimers({ now: NOW, toFake: ['Date'] }));
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it('stores a placeholder instead of the link and fills the link in at delivery', async () => {
    const s = await sentQuote(ok());
    expect(texts(network)[0]).toContain(`https://quotesign.test/q/${s.token}\n`);
    expect(texts(network)[0]).not.toContain(CLIENT_LINK);
    expect(first()).toMatchObject({ status: 'sent' });
    expect(first().body).toContain(CLIENT_LINK);
    expect(first().body).not.toMatch(LINK);
  });

  it('keeps no link in the outbox for any driver or state', async () => {
    const logged = await makeScenario(db);
    const failed = await sentQuote(down());
    accept(db, failed);
    await settled();
    expect(outbox(db, 'quote_sent').map((r) => r.status)).toEqual(['logged', 'failed']);
    expect(outbox(db, 'quote_signed_copy')[0]!.body).toContain(`${CLIENT_LINK}/certificate`);
    for (const r of db.prepare('SELECT body, subject, error FROM email_outbox').all() as { body: string; subject: string; error: string | null }[]) {
      expect(`${r.subject}\n${r.body}\n${r.error ?? ''}`).not.toMatch(LINK);
    }
    expect(JSON.stringify(db.prepare('SELECT * FROM email_outbox').all())).not.toContain(logged.token.split('.')[1]);
  });

  it('delivers a failed email on retry, with the link', async () => {
    const s = await sentQuote(down());
    expect(first()).toMatchObject({ status: 'failed' });
    const result = await retry();
    expect(result).toMatchObject({ sent: 1, failed: 0, calls: 1 });
    expect(result.texts[0]).toContain(`/q/${s.token}`);
    expect(first()).toMatchObject({ status: 'sent', error: null });
    expect(first().body).not.toMatch(LINK);
  });

  it.each([
    ['its recipient was changed', 'recipient_changed', (s: Sent) => void updateQuote(db, s.workspace, s.actor, s.quoteId, quoteInput({ clientEmail: 'blake@other.example' }), { now: NOW })],
    ['it was archived', 'quote_archived', (s: Sent) => void archiveQuote(db, s.workspace.id, s.actor, s.quoteId, NOW)],
    ['it was already signed', 'not_awaiting_signature', (s: Sent) => void accept(db, s)],
    ['it was deleted', 'quote_deleted', (s: Sent) => void db.prepare('DELETE FROM quotes WHERE id = ?').run(s.quoteId)],
  ])('never delivers a failed invitation late once %s', async (_label, reason, change) => {
    const s = await sentQuote(down());
    change(s);
    await settled();
    const before = outbox(db, 'quote_sent').length;
    const result = await retry();
    expect(result.calls).toBe(outbox(db).filter((r) => r.status === 'sent').length);
    expect(result.texts.join('\n')).not.toContain('Review it, choose any optional items');
    expect(rows('quote_sent')[0]).toMatchObject({ status: 'canceled', error: reason });
    expect(outbox(db, 'quote_sent')).toHaveLength(before);
    // A canceled row is final.
    expect(await retry()).toMatchObject({ sent: 0, failed: 0, calls: 0 });
  });

  it('does not deliver an invitation after the quote has expired', async () => {
    await sentQuote(down(), { validUntil: '2027-03-11' });
    const result = await retry(ok(), NOW + 2 * DAY);
    expect(result).toMatchObject({ sent: 0, failed: 0, calls: 0 });
    expect(rows('quote_sent')[0]).toMatchObject({ status: 'canceled', error: 'quote_expired' });
  });

  it('delivers only the newest of several pending invitations', async () => {
    const s = await sentQuote(down());
    resendQuoteEmail(db, s.workspace, s.actor, s.quoteId, NOW);
    await settled();
    expect(rows('quote_sent').map((r) => r.status)).toEqual(['failed', 'failed']);
    const result = await retry();
    expect(result).toMatchObject({ sent: 1, failed: 0, calls: 1 });
    expect(rows('quote_sent').map((r) => [r.status, r.error])).toEqual([
      ['canceled', 'replaced'],
      ['sent', null],
    ]);
  });

  it('delivers a pending invitation with the new details after the quote was edited without re-sending', async () => {
    const s = await sentQuote(down());
    expect(updateQuote(db, s.workspace, s.actor, s.quoteId, quoteInput({ title: 'Website rebuild', taxRate: '0' }), { now: NOW })).toEqual({ linkReplaced: false });
    const result = await retry();
    expect(result).toMatchObject({ sent: 1, failed: 0, calls: 1 });
    expect(result.texts[0]).toContain('"Website rebuild"');
    expect(result.texts[0]).toContain('Total: $1,500.00');
    expect(result.texts[0]).not.toContain('Website redesign');
    expect(result.texts[0]).toContain(`/q/${s.token}`);
    expect(rows('quote_sent')[0]).toMatchObject({ status: 'sent', error: null });
    expect(rows('quote_sent')[0]!.subject).toContain('Website rebuild');
  });

  it('delivers a pending invitation under the new name after the workspace was renamed', async () => {
    const s = await sentQuote(down());
    renameWorkspace(db, s.workspace.id, 'Northwind Studio', NOW);
    const result = await retry();
    expect(result).toMatchObject({ sent: 1, calls: 1 });
    expect(result.texts[0]).toContain('Northwind Studio has sent you quote');
    expect(result.texts[0]).toContain(`/q/${s.token}`);
  });

  it('delivers a pending invitation with the new link after the link was regenerated', async () => {
    const s = await sentQuote(down());
    const link = regenerateLink(db, s.workspace.id, s.actor, s.quoteId);
    const result = await retry();
    expect(result).toMatchObject({ sent: 1, calls: 1 });
    expect(result.texts[0]).toContain(`${link}\n`);
    expect(result.texts[0]).not.toContain(s.token);
  });

  it('delivers a signed copy that failed with the link that is valid when it finally goes out', async () => {
    const s = await sentQuote(ok());
    vi.stubGlobal('fetch', down());
    accept(db, s);
    await settled();
    expect(rows('quote_signed_copy')[0]).toMatchObject({ status: 'failed' });
    const link = regenerateLink(db, s.workspace.id, s.actor, s.quoteId);
    const result = await retry();
    const copy = result.texts.find((t) => t.includes('Document SHA-256'))!;
    expect(copy).toContain(`${link}/certificate`);
    expect(copy).not.toContain(s.token);
    expect(rows('quote_signed_copy')[0]).toMatchObject({ status: 'sent' });
  });

  it('does not send a signed copy for a quote that is not signed', async () => {
    const s = await sentQuote(ok());
    const id = queueEmail(
      db,
      {
        workspaceId: s.workspace.id,
        to: 'jordan@acme.example',
        template: 'quote_signed_copy',
        locale: 'en',
        vars: { workspaceName: 'W', signerName: 'Jordan Lee', number: 'Q-0001', title: 'T', total: '$1.00', docHash: 'abc', link: `${CLIENT_LINK}/certificate` },
        quote: { id: s.quoteId, recipientGen: 1 },
      },
      RESEND,
      asFetch(network),
    );
    await settled();
    expect(row(id)).toMatchObject({ status: 'canceled', error: 'not_signed' });
    expect(network).toHaveBeenCalledTimes(1);
  });

  it('reports what happened to the client email of a quote', async () => {
    const draft = await makeScenario(db, { send: false });
    expect(clientEmailState(db, draft.detail.quote)).toBeNull();
    const logged = await makeScenario(db);
    expect(clientEmailState(db, logged.detail.quote)).toMatchObject({ state: 'not_configured', template: 'quote_sent' });

    const delivered = await sentQuote(ok());
    expect(clientEmailState(db, delivered.detail.quote)).toMatchObject({ state: 'delivered', template: 'quote_sent', reason: null });

    const pending = await sentQuote(down());
    expect(clientEmailState(db, pending.detail.quote)).toMatchObject({ state: 'pending' });
    expect(clientEmailState(db, pending.detail.quote)!.reason).toContain('503');
    db.prepare('UPDATE email_outbox SET attempts = ? WHERE quote_id = ?').run(MAX_EMAIL_ATTEMPTS, pending.quoteId);
    expect(clientEmailState(db, pending.detail.quote)).toMatchObject({ state: 'failed' });

    const canceled = await sentQuote(down());
    archiveQuote(db, canceled.workspace.id, canceled.actor, canceled.quoteId, NOW);
    await retry();
    expect(clientEmailState(db, canceled.detail.quote)).toMatchObject({ state: 'canceled', reason: 'quote_archived' });
    expect(emailDeliveryEnabled(RESEND)).toBe(true);
    expect(emailDeliveryEnabled({ EMAIL_DRIVER: 'log' })).toBe(false);
    expect(emailDeliveryEnabled({ EMAIL_DRIVER: 'resend' })).toBe(false);
  });

  it('reports the email state for the current recipient only', async () => {
    const s = await sentQuote(ok());
    expect(clientEmailState(db, s.detail.quote)).toMatchObject({ state: 'delivered' });
    // Re-addressed without sending: what the previous client received says nothing about the new one.
    updateQuote(db, s.workspace, s.actor, s.quoteId, quoteInput({ clientName: 'Blake Roe', clientEmail: 'blake@other.example' }), { now: NOW });
    const readdressed = db.prepare('SELECT id, recipient_gen FROM quotes WHERE id = ?').get(s.quoteId) as { id: string; recipient_gen: number };
    expect(readdressed.recipient_gen).toBe(2);
    expect(clientEmailState(db, readdressed)).toEqual({ state: 'unsent', template: 'quote_sent', at: null, reason: null });
    // Once it is sent to the new client, that email is what counts.
    resendQuoteEmail(db, s.workspace, s.actor, s.quoteId, NOW);
    await settled();
    expect(clientEmailState(db, readdressed)).toMatchObject({ state: 'delivered', at: NOW });
    expect(outbox(db, 'quote_sent').map((m) => [m.to_email, m.recipient_gen])).toEqual([
      ['jordan@acme.example', 1],
      ['blake@other.example', 2],
    ]);
  });

  it('stops calling an email pending once it is too old to be retried', async () => {
    const s = await sentQuote(down());
    expect(clientEmailState(db, s.detail.quote, NOW + 6 * DAY)).toMatchObject({ state: 'pending' });
    // A week on, the retry job no longer picks it up — with attempts to spare.
    expect(clientEmailState(db, s.detail.quote, NOW + 7 * DAY)).toMatchObject({ state: 'failed' });
    expect(first().attempts).toBeLessThan(MAX_EMAIL_ATTEMPTS);
    expect(await retry(ok(), NOW + 7 * DAY)).toMatchObject({ sent: 0, calls: 0 });
  });

  it('scrubs every client link and nothing else', () => {
    const token = `${'a'.repeat(22)}.${'B'.repeat(43)}`;
    expect(scrubLinks(`Open https://x.test/q/${token} or https://x.test/q/${token}/certificate`)).toBe('Open https://x.test/q/[link removed] or https://x.test/q/[link removed]/certificate');
    expect(scrubLinks('https://x.test/dashboard/quotes/abc and /q/short.token')).toBe('https://x.test/dashboard/quotes/abc and /q/short.token');
  });

  it('prunes outbox rows after the retention period', async () => {
    await sentQuote(ok());
    const total = count(db, 'email_outbox');
    expect(pruneOutbox(db, Date.now() + 89 * DAY)).toBe(0);
    expect(pruneOutbox(db, Date.now() + 91 * DAY)).toBe(total);
    expect(count(db, 'email_outbox')).toBe(0);
  });
});
