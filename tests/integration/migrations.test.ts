import Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { migrate, type Db } from '@/lib/db';
import { MIGRATIONS } from '@/lib/db/schema';
import { CLIENT_LINK, clientEmailState, retryPendingEmails } from '@/lib/email/send';
import { handleBillingEvent } from '@/lib/billing/webhook';
import { resolveSubscription } from '@/lib/billing/operator';
import { listAudit } from '@/lib/audit';
import { refreshEntitlement } from '@/lib/billing/entitlement';
import { getWorkspace, signup } from '@/lib/services/auth';
import { createQuote, getQuoteDetail, quoteLink, resolveQuote, updateQuote } from '@/lib/services/quotes';
import { lastRevisionRequest, recordView, requestRevision } from '@/lib/services/portal';
import { signQuoteToken, getSecret } from '@/lib/tokens';
import { NOW, quoteInput } from '../helpers';

const DAY = 86_400_000;
const T0 = NOW - 10 * DAY;
const QUOTE = 'q'.repeat(22);
const QUOTE2 = 'r'.repeat(22);
const QUOTE3 = 's'.repeat(22);
const GONE = 'x'.repeat(22);
const LINK = /\/q\/[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}/;

/**
 * A database exactly as the first released version created it, with data in it.
 * `duplicates: false` leaves out the rows the pre-release build's unique index would have refused.
 */
function releasedV1(extraDdl = '', duplicates = true): Db {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  db.exec(MIGRATIONS[0] as string);
  if (extraDdl) db.exec(extraDdl);
  db.pragma('user_version = 1');

  const ws = db.prepare(`INSERT INTO workspaces (id, name, plan, plan_status, plan_expires_at, billing_customer_id, billing_subscription_id, billing_event_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  // The first release did not stop one subscription from ending up on two workspaces.
  // Here the older row only has a stale reference to it; the newer one is the customer paying for it.
  ws.run('ws_a', 'Alpha', 'free', 'expired', null, 'cust_a', 'sub_dup', T0, T0);
  ws.run('ws_b', 'Beta', 'business', 'active', null, 'cust_b', duplicates ? 'sub_dup' : 'sub_b', T0 + 1000, T0);
  ws.run('ws_c', 'Gamma', 'pro', 'canceling', T0 + 20 * DAY, 'cust_c', 'sub_c', T0 + 2000, T0);
  ws.run('ws_d', 'Delta', 'free', 'none', null, null, null, 0, T0);
  ws.run('ws_e', 'Epsilon', 'free', 'expired', null, 'cust_e', 'sub_e', T0 + 3000, T0);
  // Both look paid: the one billing spoke to last keeps the subscription.
  ws.run('ws_f', 'Phi', 'pro', 'active', null, 'cust_f', 'sub_two', T0 + 500, T0);
  ws.run('ws_g', 'Gamma Two', 'pro', 'active', null, 'cust_g', duplicates ? 'sub_two' : 'sub_g', T0 + 900, T0);
  // Paid through billing, but the event carried no subscription id.
  ws.run('ws_h', 'Eta', 'business', 'active', null, 'cust_h', null, T0 + 100, T0);
  // Set by an operator, never touched by billing.
  ws.run('ws_i', 'Iota', 'pro', 'none', null, null, null, 0, T0);

  db.prepare(`INSERT INTO users (id, workspace_id, email, name, password_hash, created_at) VALUES ('u_a', 'ws_a', 'owner@alpha.example', 'Owner', 'x', ?)`).run(T0);
  const quote = db.prepare(
    `INSERT INTO quotes (id, workspace_id, number, title, client_name, client_company, client_email, currency, valid_until, status, sent_at, created_at, updated_at)
     VALUES (?, 'ws_a', ?, 'Website redesign', ?, 'Acme Inc.', ?, 'USD', '2027-04-09', 'revision_requested', ?, ?, ?)`,
  );
  const item = db.prepare(`INSERT INTO quote_items (id, quote_id, workspace_id, kind, name, quantity_milli, unit_price, sort) VALUES (?, ?, 'ws_a', 'line', 'Design', 1000, 100000, 0)`);
  const revision = db.prepare(`INSERT INTO quote_revisions (quote_id, workspace_id, author, comment, quote_revision, ip, created_at) VALUES (?, 'ws_a', ?, ?, 1, '198.51.100.24', ?)`);
  const audit = db.prepare(`INSERT INTO audit_logs (workspace_id, actor_type, actor_label, action, entity_type, entity_id, detail, created_at) VALUES ('ws_a', 'user', 'owner@alpha.example', ?, 'quote', ?, '', ?)`);
  // Alice asked for a change; afterwards the seller re-addressed the quote to Bob without sending it again.
  // (The first release kept the link when the client was changed: Alice's still opens the quote.)
  quote.run(QUOTE, 'Q-0001', 'Bob', 'bob@acme.example', T0, T0, T0 + 5000);
  item.run('i_1', QUOTE);
  audit.run('quote.sent', QUOTE, T0);
  revision.run(QUOTE, 'Alice', 'Our budget is 1,200 — confidential', T0 + 1000);
  audit.run('quote.updated', QUOTE, T0 + 5000);
  // Carol's quote was edited as a draft, then sent; she asked for a change and nothing happened to it since.
  quote.run(QUOTE2, 'Q-0002', 'Carol', 'carol@acme.example', T0, T0, T0);
  item.run('i_2', QUOTE2);
  audit.run('quote.updated', QUOTE2, T0 - 1000);
  audit.run('quote.sent', QUOTE2, T0);
  revision.run(QUOTE2, 'Carol', 'Please add hosting', T0 + 1000);
  // Dave's quote was edited after sending too, but its link was replaced afterwards.
  quote.run(QUOTE3, 'Q-0003', 'Dave', 'dave@acme.example', T0, T0, T0 + 6000);
  item.run('i_3', QUOTE3);
  audit.run('quote.sent', QUOTE3, T0);
  audit.run('quote.updated', QUOTE3, T0 + 5000);
  audit.run('quote.link_regenerated', QUOTE3, T0 + 6000);
  db.prepare(`UPDATE quotes SET token_version = 2, status = 'viewed', view_count = 3 WHERE id = ?`).run(QUOTE3);

  const link = (id: string) => `https://quotesign.test/q/${signQuoteToken(getSecret(db), id, 1)}`;
  const mail = db.prepare(`INSERT INTO email_outbox (workspace_id, to_email, template, locale, subject, body, status, attempts, created_at) VALUES (?, ?, ?, 'en', 'Quote Q-0001', ?, ?, ?, ?)`);
  mail.run('ws_a', 'alice@acme.example', 'quote_sent', `Sign here:\n\n${link(QUOTE)}\n\nThanks`, 'sent', 1, T0);
  mail.run('ws_a', 'alice@acme.example', 'quote_sent', `Sign here:\n\n${link(QUOTE)}\n\nThanks`, 'logged', 0, T0);
  // Written for Alice and for the offer as it was then; still waiting when the server is upgraded.
  mail.run('ws_a', 'alice@acme.example', 'quote_sent', `Offer A, total $1,000.00. Sign here:\n\n${link(QUOTE)}\n\nThanks`, 'failed', 1, NOW - DAY);
  mail.run('ws_a', 'alice@acme.example', 'quote_signed_copy', `Your copy:\n\n${link(QUOTE)}/certificate\n`, 'queued', 0, NOW - DAY);
  mail.run('ws_a', 'casey@gone.example', 'quote_sent', `Sign here:\n\n${link(GONE)}\n`, 'failed', 1, NOW - DAY);
  mail.run('ws_a', 'owner@alpha.example', 'quote_viewed', 'Opened: https://quotesign.test/dashboard/quotes/abc', 'failed', 1, NOW - DAY);
  // A notification to ANOTHER workspace whose client pasted Alpha's quote link into a comment.
  mail.run('ws_b', 'owner@beta.example', 'revision_requested', `Client wrote: see ${link(QUOTE)} for what we want`, 'failed', 1, NOW - DAY);
  // Cancelled long ago, with the reason as the older versions wrote it.
  mail.run('ws_a', 'old@acme.example', 'quote_sent', 'An older invitation', 'canceled', 1, T0);
  db.prepare(`UPDATE email_outbox SET error = 'quote archived' WHERE to_email = 'old@acme.example'`).run();
  return db;
}

const LEDGER_COLUMNS = ['id', 'workspace_id', 'state', 'event_at', 'period_end', 'created_at', 'plan', 'paid_through', 'lookup_seq', 'checked_at', 'unresolved', 'pending_plan', 'pending_since', 'disputed_workspace_id', 'owner_confirmed_at', 'closed_at', 'needs_recheck'];
const columns = (db: Db, table: string) => (db.pragma(`table_info(${table})`) as { name: string }[]).map((c) => c.name);
type Mail = { id: number; workspace_id: string; template: string; status: string; error: string | null; body: string; quote_id: string | null; recipient_gen: number | null };
const outbox = (db: Db) => db.prepare('SELECT id, workspace_id, template, status, error, body, quote_id, recipient_gen FROM email_outbox ORDER BY id').all() as Mail[];
type Plan = { plan: string; plan_status: string; plan_expires_at: number | null; billing_subscription_id: string | null };
const plans = (db: Db) =>
  Object.fromEntries((db.prepare('SELECT id, plan, plan_status, plan_expires_at, billing_subscription_id FROM workspaces').all() as ({ id: string } & Plan)[]).map((w) => [w.id, w])) as Record<string, Plan>;
const state = (db: Db) => JSON.stringify([plans(db), outbox(db), db.prepare('SELECT * FROM billing_subscriptions ORDER BY id').all(), db.prepare('SELECT * FROM quote_revisions ORDER BY id').all()]);
const RESEND = { EMAIL_DRIVER: 'resend', RESEND_API_KEY: 're_test', EMAIL_FROM: 'QuoteSign <no-reply@example.com>' };

/** Upgrades without the operator warnings about duplicate subscriptions cluttering the test output. */
function upgraded(db: Db): Db {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  migrate(db);
  warn.mockRestore();
  return db;
}

/** Runs the retry job and returns the text of every email that went out. */
async function retried(db: Db): Promise<string[]> {
  vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
  const sent: string[] = [];
  const resend = vi.fn(async (_url: string, init: RequestInit) => {
    sent.push((JSON.parse(init.body as string) as { text: string }).text);
    return Response.json({ id: 'email_1' });
  });
  await retryPendingEmails(db, { ...process.env, ...RESEND }, resend as unknown as typeof fetch, NOW);
  return sent;
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('upgrading a database created by the first release', () => {
  it('keeps the first migration byte for byte as released', () => {
    // SHA-256 of the schema in the first release (commit 3c9d4b2). Installations that ran it never
    // run it again, so every change since has to live in a later migration.
    const first = (MIGRATIONS[0] as string).replace(/\r\n/g, '\n');
    expect(createHash('sha256').update(first).digest('hex')).toBe('d0b3e94ea1fe1a5321f58a51373315e8400f5ffe7c1d625183c35fac8001a028');
  });

  it('adds what later versions need and leaves existing rows usable', () => {
    const db = upgraded(releasedV1());
    expect(db.pragma('user_version', { simple: true })).toBe(MIGRATIONS.length);
    expect(columns(db, 'quotes')).toContain('recipient_gen');
    expect(columns(db, 'quote_revisions')).toContain('recipient_gen');
    expect(columns(db, 'email_outbox')).toEqual(expect.arrayContaining(['quote_id', 'recipient_gen']));
    expect(columns(db, 'billing_subscriptions')).toEqual(LEDGER_COLUMNS);
    expect(db.prepare('SELECT recipient_gen, status, title FROM quotes WHERE id = ?').get(QUOTE2)).toEqual({ recipient_gen: 1, status: 'revision_requested', title: 'Website redesign' });
    expect(db.pragma('foreign_key_check')).toEqual([]);
    expect(db.pragma('integrity_check', { simple: true })).toBe('ok');
    // Running it again changes nothing.
    const before = state(db);
    migrate(db);
    expect(state(db)).toBe(before);
  });

  it('gives a subscription claimed twice to the workspace that is paying for it, and says so', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const db = releasedV1();
    migrate(db);
    expect(warn.mock.calls.filter((c) => String(c[0]).includes('was claimed by several workspaces'))).toHaveLength(2);
    const p = plans(db);
    // Not simply the older row: the stale reference loses, the paying customer keeps the plan.
    expect(p.ws_b).toMatchObject({ plan: 'business', plan_status: 'active', billing_subscription_id: 'sub_dup' });
    expect(p.ws_a).toMatchObject({ plan: 'free', plan_status: 'none', billing_subscription_id: null });
    // Two paid claimants: the one billing spoke to last.
    expect(p.ws_g).toMatchObject({ plan: 'pro', billing_subscription_id: 'sub_two' });
    expect(p.ws_f).toMatchObject({ plan: 'free', plan_status: 'none', billing_subscription_id: null, plan_expires_at: null });
    // The workspace that lost its plan can read why.
    expect(listAudit(db, 'ws_f')[0]).toMatchObject({
      action: 'billing.plan_changed',
      actor_type: 'system',
      detail: 'pro → free (upgrade: subscription sub_two was also recorded for workspace ws_g, which keeps it; this workspace had status "active")',
    });
    expect(listAudit(db, 'ws_a').find((e) => e.action === 'billing.plan_changed')!.detail).toContain('subscription sub_dup was also recorded for workspace ws_b');
    expect(listAudit(db, 'ws_b')).toEqual([]);
    expect(() => db.prepare(`UPDATE workspaces SET billing_subscription_id = 'sub_dup' WHERE id = 'ws_d'`).run()).toThrow(/UNIQUE/);

    // Each subscription carries what its workspace had: the plan and until when.
    expect(db.prepare('SELECT id, workspace_id, state, event_at, plan, paid_through FROM billing_subscriptions ORDER BY id').all()).toEqual([
      { id: 'sub_c', workspace_id: 'ws_c', state: 'canceling', event_at: T0 + 2000, plan: 'pro', paid_through: T0 + 20 * DAY },
      { id: 'sub_dup', workspace_id: 'ws_b', state: 'active', event_at: T0 + 1000, plan: 'business', paid_through: T0 + 1000 + 38 * DAY },
      { id: 'sub_e', workspace_id: 'ws_e', state: 'expired', event_at: T0 + 3000, plan: null, paid_through: null },
      { id: 'sub_two', workspace_id: 'ws_g', state: 'active', event_at: T0 + 900, plan: 'pro', paid_through: T0 + 900 + 38 * DAY },
    ]);
    // Working the plans out from those records changes nothing.
    const before = plans(db);
    for (const id of Object.keys(before)) refreshEntitlement(db, id, NOW);
    expect(plans(db)).toEqual(before);

    // Webhooks keep working against the migrated state: a renewal reaches the owner, whatever its metadata says.
    const env = { BILLING_PROVIDER: 'creem', CREEM_API_KEY: 'key', CREEM_WEBHOOK_SECRET: 'secret-secret-secret', CREEM_PRODUCT_PRO: 'prod_pro', CREEM_PRODUCT_BUSINESS: 'prod_biz' };
    const creem = vi.fn(async () =>
      Response.json({ id: 'sub_dup', status: 'active', product: { id: 'prod_biz' }, current_period_end_date: new Date(NOW + 30 * DAY).toISOString(), metadata: { workspace_id: 'ws_a' } }),
    ) as unknown as typeof fetch;
    const event = { id: 'evt_1', eventType: 'subscription.paid', object: { id: 'sub_dup', object: 'subscription', metadata: { workspace_id: 'ws_a' } } };
    // Creem's record names the workspace that lost it: the plan stays where the upgrade put it, without more
    // time, until support has confirmed that (README, "When a payment stays unsettled").
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await handleBillingEvent(db, event, env, creem, NOW)).toBe('plan_granted');
    expect(error.mock.calls.filter((c) => String(c[0]).includes('attributed to more than one workspace'))).toHaveLength(1);
    expect(plans(db).ws_b).toMatchObject({ plan: 'business', plan_status: 'active', plan_expires_at: T0 + 1000 + 38 * DAY, billing_subscription_id: 'sub_dup' });
    expect(plans(db).ws_a).toMatchObject({ plan: 'free', billing_subscription_id: null });
    resolveSubscription(db, 'sub_dup', { kind: 'owner', workspaceId: 'ws_b' }, 'kept by the upgrade', NOW);
    expect(await handleBillingEvent(db, { ...event, id: 'evt_2' }, env, creem, NOW)).toBe('plan_granted');
    expect(plans(db).ws_b).toMatchObject({ plan: 'business', plan_status: 'active', plan_expires_at: NOW + 37 * DAY, billing_subscription_id: 'sub_dup' });
    expect(plans(db).ws_a).toMatchObject({ plan: 'free', billing_subscription_id: null });
  });

  it('gives every plan that billing granted an end date', () => {
    const p = plans(upgraded(releasedV1()));
    expect(p.ws_b).toMatchObject({ plan_expires_at: T0 + 1000 + 38 * DAY });
    expect(p.ws_g).toMatchObject({ plan_expires_at: T0 + 900 + 38 * DAY });
    // Also without a subscription id on record.
    expect(p.ws_h).toMatchObject({ plan: 'business', plan_expires_at: T0 + 100 + 38 * DAY });
    // A date that was already set is kept.
    expect(p.ws_c).toMatchObject({ plan: 'pro', plan_status: 'canceling', plan_expires_at: T0 + 20 * DAY });
    expect(p.ws_d).toMatchObject({ plan: 'free', plan_expires_at: null });
    // The one exception: a plan an operator set by hand, which billing never touched.
    expect(p.ws_i).toMatchObject({ plan: 'pro', plan_expires_at: null });
    expect(Object.entries(p).filter(([, w]) => w.plan !== 'free' && w.plan_expires_at === null).map(([id]) => id)).toEqual(['ws_i']);
  });

  it('never shows a client a revision comment that may have been written by an earlier recipient', () => {
    const db = upgraded(releasedV1());
    // Edited after the comment was made: who it was addressed to then is unknown.
    const bob = getQuoteDetail(db, 'ws_a', QUOTE)!;
    expect(lastRevisionRequest(db, bob.quote)).toBeNull();
    // Nor is Bob told that changes were requested: he can sign the quote as it stands.
    expect(bob.quote).toMatchObject({ client_name: 'Bob', status: 'sent' });
    // The workspace still has it.
    expect(bob.revisions).toHaveLength(1);
    expect(bob.revisions[0]).toMatchObject({ comment: 'Our budget is 1,200 — confidential', recipient_gen: 0 });
    // Untouched since the comment: it is still the same client's, and they still see it.
    const carol = getQuoteDetail(db, 'ws_a', QUOTE2)!;
    expect(carol.quote).toMatchObject({ status: 'revision_requested', recipient_gen: 1 });
    expect(lastRevisionRequest(db, carol.quote)).toMatchObject({ comment: 'Please add hosting', recipient_gen: 1 });
  });

  it('replaces the link of a quote that was edited after it was sent, because the earlier recipient may still hold it', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const db = releasedV1();
    const secret = getSecret(db);
    // Before the upgrade, the link Alice was sent opens the quote that is now addressed to Bob.
    migrate(db);
    expect(warn.mock.calls.some((c) => String(c[0]).includes('1 quote(s) edited after sending got a new link'))).toBe(true);
    warn.mockRestore();
    expect(resolveQuote(db, signQuoteToken(secret, QUOTE, 1))).toBeNull();
    const bob = getQuoteDetail(db, 'ws_a', QUOTE)!.quote;
    expect(bob).toMatchObject({ token_version: 2, recipient_gen: 2, status: 'sent', view_count: 0 });
    expect(resolveQuote(db, quoteLink(db, bob).split('/q/')[1]!)!.quote.id).toBe(QUOTE);
    expect(listAudit(db, 'ws_a').find((a) => a.entity_id === QUOTE && a.action === 'quote.link_regenerated')).toMatchObject({
      actor_type: 'system',
      detail: 'Q-0001 · upgrade: edited after it was sent by a version that kept the old link; a new link was issued, send the quote again',
    });
    // Edited only before it was sent: its link is as good as ever.
    expect(resolveQuote(db, signQuoteToken(secret, QUOTE2, 1))!.quote).toMatchObject({ id: QUOTE2, token_version: 1, recipient_gen: 1 });
    // Edited after sending, but already given a new link since: left alone.
    expect(resolveQuote(db, signQuoteToken(secret, QUOTE3, 2))!.quote).toMatchObject({ id: QUOTE3, token_version: 2, recipient_gen: 1, status: 'viewed', view_count: 3 });
    expect(resolveQuote(db, signQuoteToken(secret, QUOTE3, 1))).toBeNull();
  });

  it('replaces the link to a signed quote that was edited after it was sent, and leaves the signed document alone', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const db = releasedV1();
    const secret = getSecret(db);
    const quote = db.prepare(
      `INSERT INTO quotes (id, workspace_id, number, title, client_name, client_company, client_email, currency, valid_until, status, sent_at, accepted_at, created_at, updated_at)
       VALUES (?, 'ws_a', ?, 'Signed work', ?, 'Acme Inc.', ?, 'USD', '2027-04-09', 'accepted', ?, ?, ?, ?)`,
    );
    const audit = db.prepare(`INSERT INTO audit_logs (workspace_id, actor_type, actor_label, action, entity_type, entity_id, detail, created_at) VALUES ('ws_a', 'user', 'owner@alpha.example', ?, 'quote', ?, '', ?)`);
    // Sent to Erin, re-addressed to Frank (the first release kept the link), signed by Frank.
    const SIGNED = 'u'.repeat(22);
    quote.run(SIGNED, 'Q-0004', 'Frank', 'frank@acme.example', T0, T0 + 9000, T0, T0 + 9000);
    audit.run('quote.sent', SIGNED, T0);
    audit.run('quote.updated', SIGNED, T0 + 5000);
    audit.run('quote.accepted', SIGNED, T0 + 9000);
    // Sent to Gina and signed by her, never edited in between.
    const UNTOUCHED = 'v'.repeat(22);
    quote.run(UNTOUCHED, 'Q-0005', 'Gina', 'gina@acme.example', T0, T0 + 9000, T0, T0 + 9000);
    audit.run('quote.sent', UNTOUCHED, T0);
    audit.run('quote.accepted', UNTOUCHED, T0 + 9000);
    const before = db.prepare('SELECT status, accepted_at, revision, client_name, updated_at FROM quotes WHERE id = ?').get(SIGNED);

    migrate(db);
    expect(warn.mock.calls.some((c) => String(c[0]).includes('1 signed quote(s) edited after sending got a new link'))).toBe(true);
    warn.mockRestore();
    // Erin's link no longer opens what Frank signed; the current link does.
    expect(resolveQuote(db, signQuoteToken(secret, SIGNED, 1))).toBeNull();
    expect(resolveQuote(db, signQuoteToken(secret, SIGNED, 2))!.quote).toMatchObject({ id: SIGNED, status: 'accepted', recipient_gen: 1 });
    expect(db.prepare('SELECT status, accepted_at, revision, client_name, updated_at FROM quotes WHERE id = ?').get(SIGNED)).toEqual(before);
    expect(listAudit(db, 'ws_a').find((a) => a.entity_id === SIGNED && a.action === 'quote.link_regenerated')).toMatchObject({
      actor_type: 'system',
      detail: "Q-0004 · upgrade: edited after it was sent by a version that kept the old link; the link to the signed copy was replaced, share the certificate from the quote's page",
    });
    expect(resolveQuote(db, signQuoteToken(secret, UNTOUCHED, 1))!.quote).toMatchObject({ id: UNTOUCHED, token_version: 1 });
  });

  it('keeps what is needed to retry a billing event apart from its stored copy', () => {
    const db = releasedV1();
    const add = db.prepare(`INSERT INTO billing_events (id, event_type, workspace_id, outcome, payload, created_at) VALUES (?, ?, ?, ?, ?, ?)`);
    const subscription = { id: 'sub_c', object: 'subscription', metadata: { workspace_id: 'ws_c' } };
    add.run('evt_a', 'subscription.paid', 'ws_c', 'plan_granted', JSON.stringify({ id: 'evt_a', eventType: 'subscription.paid', object: subscription }), T0);
    add.run('evt_b', 'checkout.completed', null, 'ignored_unknown_subscription', JSON.stringify({ id: 'evt_b', eventType: 'checkout.completed', object: { id: 'ch_1', object: 'checkout', subscription: { id: 'sub_new' }, metadata: { workspace_id: 'ws_d' } } }), T0);
    add.run('evt_c', 'refund.created', null, 'recorded', JSON.stringify({ id: 'evt_c', eventType: 'refund.created', object: { id: 'ref_1', object: 'refund' } }), T0);
    add.run('evt_d', 'subscription.paid', null, 'pending', JSON.stringify({ id: 'evt_d', eventType: 'subscription.paid', object: subscription }).slice(0, 60), T0);
    upgraded(db);
    expect(db.prepare('SELECT id, outcome, subscription_id, workspace_hint, attempted_at FROM billing_events ORDER BY id').all()).toEqual([
      { id: 'evt_a', outcome: 'plan_granted', subscription_id: 'sub_c', workspace_hint: 'ws_c', attempted_at: null },
      // "Creem does not know it" is no longer the last word: it is asked about again.
      { id: 'evt_b', outcome: 'pending', subscription_id: 'sub_new', workspace_hint: 'ws_d', attempted_at: null },
      { id: 'evt_c', outcome: 'recorded', subscription_id: null, workspace_hint: null, attempted_at: null },
      // Stored cut off by the earlier version: nothing can be recovered from it.
      { id: 'evt_d', outcome: 'pending', subscription_id: null, workspace_hint: null, attempted_at: null },
    ]);
    expect(db.prepare('SELECT lookup_seq, checked_at, unresolved, pending_plan FROM billing_subscriptions WHERE id = ?').get('sub_c')).toEqual({ lookup_seq: 0, checked_at: null, unresolved: null, pending_plan: null });
  });

  it('takes client links out of the outbox and sends nothing that was written for another time', async () => {
    const db = upgraded(releasedV1());
    const rows = outbox(db);
    for (const r of rows) expect(r.body).not.toMatch(LINK);
    // No email is tied to a quote on the strength of a link found in its text.
    expect(rows.map((r) => r.quote_id)).toEqual([null, null, null, null, null, null, null, null]);
    // Already out (or only logged): the link is simply removed.
    expect(rows[0]).toMatchObject({ status: 'sent' });
    expect(rows[0]!.body).toContain('https://quotesign.test/q/[link removed]');
    expect(rows[1]).toMatchObject({ status: 'logged' });
    // Still waiting, for a recipient and an offer that may both have changed since: not sent.
    expect(rows[2]).toMatchObject({ status: 'canceled', error: 'upgrade' });
    expect(rows[3]).toMatchObject({ status: 'canceled', error: 'upgrade' });
    expect(rows[4]).toMatchObject({ status: 'canceled', error: 'upgrade' });
    // Emails without a client link are untouched and still go out.
    expect(rows[5]).toMatchObject({ status: 'failed', body: 'Opened: https://quotesign.test/dashboard/quotes/abc' });
    // The other workspace's notification that merely quoted Alpha's link: scrubbed, cancelled, tied to nothing.
    expect(rows[6]).toMatchObject({ workspace_id: 'ws_b', status: 'canceled', error: 'upgrade', body: 'Client wrote: see https://quotesign.test/q/[link removed] for what we want' });

    // A reason written as English text by an older version is the code the interface translates.
    expect(rows[7]).toMatchObject({ status: 'canceled', error: 'quote_archived', body: 'An older invitation' });

    const sent = await retried(db);
    expect(sent).toEqual(['Opened: https://quotesign.test/dashboard/quotes/abc']);
    expect(await retried(db)).toEqual([]);
    for (const r of outbox(db)) expect(r.body).not.toContain(CLIENT_LINK);
    // Nothing is on record as emailed to the quote's current client: the sender sends it again.
    expect(clientEmailState(db, { id: QUOTE, recipient_gen: 1 }, NOW)).toBeNull();
  });

  it('runs the application on the upgraded database', async () => {
    const db = upgraded(releasedV1());
    // A quote that existed before the upgrade opens with its current link and can be re-addressed.
    const token = quoteLink(db, getQuoteDetail(db, 'ws_a', QUOTE)!.quote).split('/q/')[1]!;
    const opened = resolveQuote(db, token)!;
    expect(opened.quote).toMatchObject({ number: 'Q-0001', recipient_gen: 2 });
    const alpha = getWorkspace(db, 'ws_a')!;
    const actor = { type: 'user' as const, label: 'owner@alpha.example', userId: 'u_a', ip: '203.0.113.7' };
    expect(updateQuote(db, alpha, actor, QUOTE, quoteInput({ clientName: 'Blake Roe', clientEmail: 'blake@other.example' }), { now: NOW })).toEqual({ linkReplaced: true });
    expect(resolveQuote(db, token)).toBeNull();
    expect(getQuoteDetail(db, 'ws_a', QUOTE)!.quote).toMatchObject({ recipient_gen: 3, token_version: 3, status: 'sent' });

    // New accounts and quotes work as on a fresh install.
    const { workspaceId, userId } = await signup(db, { email: 'new@example.com', password: 'correct horse battery', name: 'New Owner', workspaceName: 'New Co', locale: 'en' });
    const quoteId = createQuote(db, getWorkspace(db, workspaceId)!, { type: 'user', label: 'new@example.com', userId, ip: '203.0.113.8' }, quoteInput(), { send: true, now: NOW });
    const detail = getQuoteDetail(db, workspaceId, quoteId)!;
    const fresh = quoteLink(db, detail.quote).split('/q/')[1]!;
    expect(recordView(db, resolveQuote(db, fresh)!, '198.51.100.24', NOW + 60_000)).toBe(true);
    requestRevision(db, { token: fresh, comment: 'Can we start in May?', ip: '198.51.100.24', now: NOW + 120_000 });
    expect(getQuoteDetail(db, workspaceId, quoteId)!.revisions[0]).toMatchObject({ recipient_gen: 1, comment: 'Can we start in May?' });
    expect(db.prepare(`SELECT quote_id, recipient_gen FROM email_outbox WHERE template = 'quote_sent' AND quote_id = ?`).get(quoteId)).toEqual({ quote_id: quoteId, recipient_gen: 1 });
  });

  it('also upgrades a database created by the pre-release build that had already added some of it', () => {
    // That build created these as part of the first migration and never bumped the schema version.
    const db = releasedV1(
      `
      CREATE UNIQUE INDEX idx_workspaces_subscription ON workspaces(billing_subscription_id) WHERE billing_subscription_id IS NOT NULL;
      ALTER TABLE email_outbox ADD COLUMN quote_id TEXT;
      ALTER TABLE email_outbox ADD COLUMN token_version INTEGER;
      ALTER TABLE email_outbox ADD COLUMN quote_revision INTEGER;
    `,
      false,
    );
    // It tied waiting emails to their quote itself.
    db.prepare(`UPDATE email_outbox SET quote_id = ?, token_version = 1, quote_revision = 1 WHERE template = 'quote_sent' AND status = 'failed' AND to_email = 'alice@acme.example'`).run(QUOTE);
    expect(() => migrate(db)).not.toThrow();
    expect(db.pragma('user_version', { simple: true })).toBe(MIGRATIONS.length);
    expect(columns(db, 'email_outbox').filter((c) => c === 'quote_id')).toHaveLength(1);
    expect(columns(db, 'email_outbox')).toContain('recipient_gen');
    // Alice's waiting invitation is not sent to anyone, with any link.
    expect(outbox(db)[2]).toMatchObject({ status: 'canceled', error: 'upgrade' });
    expect(outbox(db)[2]!.body).not.toMatch(LINK);
    expect(plans(db).ws_b).toMatchObject({ plan: 'business', billing_subscription_id: 'sub_b' });
    expect(db.prepare('SELECT COUNT(*) AS n FROM billing_subscriptions').get()).toEqual({ n: 6 });
    // Alice's comment is not shown to Bob here either.
    expect(lastRevisionRequest(db, getQuoteDetail(db, 'ws_a', QUOTE)!.quote)).toBeNull();
  });

  it('repairs a database that an earlier form of the later migrations had already upgraded', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const db = releasedV1();
    // Bring it to schema version 3 and put back what the earlier forms of migrations 2 and 3 left behind:
    for (const step of MIGRATIONS.slice(1, 3)) (step as (db: Db) => void)(db);
    db.pragma('user_version = 3');
    warn.mockRestore();
    // … every old comment attributed to the current recipient,
    db.prepare('UPDATE quote_revisions SET recipient_gen = 1').run();
    // … a paid plan without a subscription id left open-ended,
    db.prepare(`UPDATE workspaces SET plan_expires_at = NULL WHERE id = 'ws_h'`).run();
    // … and waiting emails tied to a quote because its link appeared in their text — one of them
    // another workspace's notification.
    const relink = db.prepare(`UPDATE email_outbox SET status = 'failed', error = 'Resend responded 503', quote_id = ?, recipient_gen = 1, body = ? WHERE id = ?`);
    relink.run(QUOTE, `Offer A, total $1,000.00. Sign here:\n\n${CLIENT_LINK}\n\nThanks`, 3);
    relink.run(QUOTE, `Client wrote: see ${CLIENT_LINK} for what we want`, 7);

    migrate(db);
    expect(db.pragma('user_version', { simple: true })).toBe(MIGRATIONS.length);
    expect(columns(db, 'billing_subscriptions')).toEqual(expect.arrayContaining(['plan', 'paid_through']));
    expect(columns(db, 'billing_subscriptions').filter((c) => c.startsWith('cancel_'))).toEqual([]);
    expect(outbox(db).filter((r) => r.quote_id !== null).map((r) => [r.id, r.status, r.error])).toEqual([
      [3, 'canceled', 'upgrade'],
      [7, 'canceled', 'upgrade'],
    ]);
    // Nothing goes out with a link to Alpha's quote, to anybody.
    expect(await retried(db)).toEqual(['Opened: https://quotesign.test/dashboard/quotes/abc']);
    expect(lastRevisionRequest(db, getQuoteDetail(db, 'ws_a', QUOTE)!.quote)).toBeNull();
    expect(lastRevisionRequest(db, getQuoteDetail(db, 'ws_a', QUOTE2)!.quote)).toMatchObject({ comment: 'Please add hosting' });
    expect(plans(db).ws_h).toMatchObject({ plan_expires_at: T0 + 100 + 38 * DAY });
  });

  it('does not hand a twice-claimed subscription to a workspace whose paid time has run out', () => {
    const db = releasedV1();
    const ws = db.prepare(
      `INSERT INTO workspaces (id, name, plan, plan_status, plan_expires_at, billing_customer_id, billing_subscription_id, billing_event_at, created_at) VALUES (?, ?, 'pro', ?, ?, ?, 'sub_three', ?, ?)`,
    );
    // Billing spoke to this one last, but what it paid for ended long ago …
    ws.run('ws_j', 'Lapsed', 'active', T0 - 400 * DAY, 'cust_j', T0 + 5000, T0);
    // … while this one is still inside the period it paid for.
    ws.run('ws_k', 'Paying', 'canceling', Date.UTC(2099, 0, 1), 'cust_k', T0 + 4000, T0);
    const p = plans(upgraded(db));
    expect(p.ws_k).toMatchObject({ plan: 'pro', plan_status: 'canceling', plan_expires_at: Date.UTC(2099, 0, 1), billing_subscription_id: 'sub_three' });
    expect(p.ws_j).toMatchObject({ plan: 'free', billing_subscription_id: null });
    expect(db.prepare(`SELECT workspace_id, state, plan, paid_through FROM billing_subscriptions WHERE id = 'sub_three'`).get()).toEqual({
      workspace_id: 'ws_k',
      state: 'canceling',
      plan: 'pro',
      paid_through: Date.UTC(2099, 0, 1),
    });
  });

  it('upgrades a database of the previous version: nothing stays queued for cancellation, no email goes to an earlier recipient', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const db = releasedV1();
    for (const step of MIGRATIONS.slice(1, 4)) {
      if (typeof step === 'string') db.exec(step);
      else step(db);
    }
    db.pragma('user_version = 4');
    // That version could mark a subscription as replaced and queue it for cancellation at Creem.
    db.prepare(`INSERT INTO billing_subscriptions (id, workspace_id, state, event_at, period_end, cancel_requested_at, cancel_attempts, cancel_next_at, created_at) VALUES ('sub_old', 'ws_c', 'superseded', ?, NULL, ?, 2, ?, ?)`).run(
      T0,
      T0,
      NOW + DAY,
      T0,
    );
    // Invitations that were still waiting: one for the quote that is about to get a new link, one for a quote that keeps its link.
    const mail = db.prepare(
      `INSERT INTO email_outbox (workspace_id, to_email, template, locale, subject, body, status, attempts, quote_id, recipient_gen, created_at) VALUES ('ws_a', ?, 'quote_sent', 'en', 'Quote', ?, 'failed', 1, ?, 1, ?)`,
    );
    mail.run('bob@acme.example', `Sign here:\n\n${CLIENT_LINK}\n`, QUOTE, NOW - 1000);
    mail.run('carol@acme.example', `Sign here:\n\n${CLIENT_LINK}\n`, QUOTE2, NOW - 1000);
    // (Carol's quote is simply waiting for her signature here.)
    db.prepare(`UPDATE quotes SET status = 'sent' WHERE id = ?`).run(QUOTE2);
    const before = plans(db).ws_c;

    migrate(db);
    warn.mockRestore();
    expect(db.pragma('user_version', { simple: true })).toBe(MIGRATIONS.length);
    expect(columns(db, 'billing_subscriptions')).toEqual(LEDGER_COLUMNS);
    // An ordinary record again, worth nothing until Creem is asked about it; the workspace's plan is untouched by it.
    expect(db.prepare(`SELECT state, plan, paid_through FROM billing_subscriptions WHERE id = 'sub_old'`).get()).toEqual({ state: 'active', plan: null, paid_through: null });
    refreshEntitlement(db, 'ws_c', NOW);
    expect(plans(db).ws_c).toEqual(before);
    expect(db.prepare(`SELECT COUNT(*) AS n FROM billing_subscriptions WHERE state = 'superseded'`).get()).toEqual({ n: 0 });

    const waiting = outbox(db).filter((r) => r.quote_id !== null && r.template === 'quote_sent' && r.recipient_gen === 1);
    expect(waiting.map((r) => [r.quote_id, r.status, r.error])).toEqual([
      [QUOTE, 'canceled', 'recipient_changed'],
      [QUOTE2, 'failed', null],
    ]);
    // Only Carol's goes out, with the link her quote still has.
    const sent = await retried(db);
    expect(sent.filter((text) => text.startsWith('Sign here'))).toEqual([`Sign here:\n\n${quoteLink(db, getQuoteDetail(db, 'ws_a', QUOTE2)!.quote)}\n`]);
  });

  it('matches a fresh install table for table', () => {
    const old = releasedV1();
    old.exec('DELETE FROM email_outbox; DELETE FROM audit_logs; DELETE FROM quote_revisions; DELETE FROM quote_items; DELETE FROM quotes; DELETE FROM users; DELETE FROM workspaces;');
    migrate(old);
    const fresh = new Database(':memory:');
    migrate(fresh);
    const shape = (db: Db) =>
      Object.fromEntries(
        (db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`).all() as { name: string }[]).map((t) => [
          t.name,
          (db.pragma(`table_info(${t.name})`) as { name: string; type: string; notnull: number; dflt_value: string | null }[]).map((c) => `${c.name} ${c.type} ${c.notnull} ${c.dflt_value}`),
        ]),
      );
    const indexes = (db: Db) => (db.prepare(`SELECT name FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_%' ORDER BY name`).all() as { name: string }[]).map((i) => i.name);
    expect(shape(old)).toEqual(shape(fresh));
    expect(indexes(old)).toEqual(indexes(fresh));
  });
});
