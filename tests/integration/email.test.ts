import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Db } from '@/lib/db';
import { MAX_EMAIL_ATTEMPTS, pruneOutbox, queueEmail, retryPendingEmails, scrubLinks } from '@/lib/email/send';
import { archiveQuote, regenerateLink, updateQuote } from '@/lib/services/quotes';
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

  /** A sent quote whose "your quote is ready" email is in the outbox; `impl` answers the delivery. */
  async function sentQuote(impl: ReturnType<typeof ok>) {
    network = impl;
    vi.stubGlobal('fetch', impl);
    for (const [k, v] of Object.entries(RESEND)) vi.stubEnv(k, v);
    const s = await makeScenario(db);
    await settled();
    return s;
  }
  const first = () => outbox(db, 'quote_sent')[0]!;
  const retry = (impl = ok()) => retryPendingEmails(db, RESEND, asFetch(impl)).then((r) => ({ ...r, calls: impl.mock.calls.length }));

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it('removes the link from the stored body once the email is out', async () => {
    const s = await sentQuote(ok());
    const delivered = JSON.parse((network.mock.calls[0] as unknown as [string, RequestInit])[1].body as string) as { text: string };
    expect(delivered.text).toContain(`/q/${s.token}`);
    expect(first()).toMatchObject({ status: 'sent' });
    expect(first().body).not.toMatch(LINK);
    expect(first().body).toContain('/q/[link removed]');
    expect(first().body).not.toContain(s.token);
  });

  it('keeps the body of a failed email so it can be retried, then scrubs it', async () => {
    const s = await sentQuote(down());
    expect(first()).toMatchObject({ status: 'failed' });
    expect(first().body).toContain(s.token);
    expect(await retry()).toEqual({ sent: 1, failed: 0, calls: 1 });
    expect(first().body).not.toContain(s.token);
  });

  it.each([
    ['the quote was edited', (s: Awaited<ReturnType<typeof sentQuote>>) => void updateQuote(db, s.workspace, s.actor, s.quoteId, quoteInput({ taxRate: '5' }), { now: NOW })],
    ['its link was replaced', (s: Awaited<ReturnType<typeof sentQuote>>) => void regenerateLink(db, s.workspace.id, s.actor, s.quoteId)],
    ['it was archived', (s: Awaited<ReturnType<typeof sentQuote>>) => void archiveQuote(db, s.workspace.id, s.actor, s.quoteId, NOW)],
    ['it was already signed', (s: Awaited<ReturnType<typeof sentQuote>>) => void accept(db, s)],
    ['it was deleted', (s: Awaited<ReturnType<typeof sentQuote>>) => void db.prepare('DELETE FROM quotes WHERE id = ?').run(s.quoteId)],
  ])('never delivers a failed quote email late once %s', async (_label, change) => {
    const s = await sentQuote(down());
    change(s);
    await settled();
    const before = outbox(db, 'quote_sent').length;
    const result = await retry();
    expect(result.calls).toBe(outbox(db).filter((r) => r.status === 'sent').length);
    expect(first()).toMatchObject({ status: 'canceled', error: 'superseded' });
    expect(first().body).not.toContain(s.token);
    expect(outbox(db, 'quote_sent')).toHaveLength(before);
    // A canceled row is final.
    expect(await retry()).toEqual({ sent: 0, failed: 0, calls: 0 });
  });

  it('still retries a failed email for a quote that has not changed', async () => {
    await sentQuote(down());
    expect(await retry()).toEqual({ sent: 1, failed: 0, calls: 1 });
    expect(first()).toMatchObject({ status: 'sent', error: null });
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
