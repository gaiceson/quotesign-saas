import type Database from 'better-sqlite3';

/** A migration is SQL, or a function for steps SQL cannot express. Each runs once, inside a transaction. */
export type Migration = string | ((db: Database.Database) => void);

/** Stands in for the client link in a stored email body; replaced when the email is delivered. */
export const CLIENT_LINK_PLACEHOLDER = '{{client_link}}';
/** Client magic links (`/q/<id>.<signature>`) as they appear in text. */
export const CLIENT_LINK_RE = /\/q\/[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}/g;

function hasColumn(db: Database.Database, table: string, column: string): boolean {
  return (db.pragma(`table_info(${table})`) as { name: string }[]).some((c) => c.name === column);
}

function addColumn(db: Database.Database, table: string, column: string, definition: string): void {
  if (!hasColumn(db, table, column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
}

function dropColumn(db: Database.Database, table: string, column: string): void {
  if (hasColumn(db, table, column)) db.exec(`ALTER TABLE ${table} DROP COLUMN ${column}`);
}

/**
 * A revision request recorded before recipients were tracked belongs to whoever the quote was
 * addressed to at the time. If the quote was edited or its link replaced afterwards, that may no
 * longer be the current client: such a request gets generation 0, which the workspace still sees
 * and no client is ever shown.
 */
function hideUnattributedRevisions(db: Database.Database): void {
  db.exec(`
    UPDATE quote_revisions SET recipient_gen = 0
     WHERE recipient_gen = 1
       AND (SELECT q.recipient_gen FROM quotes q WHERE q.id = quote_revisions.quote_id) = 1
       AND EXISTS (SELECT 1 FROM audit_logs a
                    WHERE a.entity_type = 'quote' AND a.entity_id = quote_revisions.quote_id
                      AND a.action IN ('quote.updated','quote.link_regenerated') AND a.created_at >= quote_revisions.created_at)
  `);
}

/**
 * Paid plans used to have no end date unless they were cancelled. Every plan that billing granted
 * gets one: a month plus a week from its last billing event; the next renewal moves it forward.
 * (A plan an operator set by hand, with no billing event at all, is left alone.)
 */
function endOpenEndedPlans(db: Database.Database): void {
  db.exec(`UPDATE workspaces SET plan_expires_at = billing_event_at + 38 * 86400000 WHERE plan <> 'free' AND plan_expires_at IS NULL AND billing_event_at > 0`);
}

/**
 * Ordered, append-only migrations. Index + 1 is stored in PRAGMA user_version.
 * Never edit a released entry: installations that already ran it will not run it again.
 */
export const MIGRATIONS: Migration[] = [
  `
  CREATE TABLE app_meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  CREATE TABLE workspaces (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    plan TEXT NOT NULL DEFAULT 'free' CHECK (plan IN ('free','pro','business')),
    plan_status TEXT NOT NULL DEFAULT 'none',
    plan_expires_at INTEGER,
    billing_customer_id TEXT,
    billing_subscription_id TEXT,
    billing_event_at INTEGER NOT NULL DEFAULT 0,
    brand_color TEXT,
    brand_logo_key TEXT,
    brand_logo_mime TEXT,
    quote_seq INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE users (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    email TEXT NOT NULL UNIQUE COLLATE NOCASE,
    name TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'owner',
    locale TEXT NOT NULL DEFAULT 'en',
    created_at INTEGER NOT NULL
  );
  CREATE INDEX idx_users_workspace ON users(workspace_id);

  CREATE TABLE sessions (
    id TEXT PRIMARY KEY,
    token_hash TEXT NOT NULL UNIQUE,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX idx_sessions_user ON sessions(user_id);

  CREATE TABLE quotes (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    number TEXT NOT NULL,
    title TEXT NOT NULL,
    client_name TEXT NOT NULL,
    client_company TEXT NOT NULL DEFAULT '',
    client_email TEXT NOT NULL DEFAULT '',
    locale TEXT NOT NULL DEFAULT 'en' CHECK (locale IN ('en','ko')),
    currency TEXT NOT NULL CHECK (currency IN ('USD','KRW','EUR')),
    tax_rate_bp INTEGER NOT NULL DEFAULT 0 CHECK (tax_rate_bp BETWEEN 0 AND 10000),
    discount_type TEXT NOT NULL DEFAULT 'none' CHECK (discount_type IN ('none','percent','fixed')),
    discount_value INTEGER NOT NULL DEFAULT 0 CHECK (discount_value >= 0),
    valid_until TEXT,
    terms TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','sent','viewed','accepted','revision_requested')),
    revision INTEGER NOT NULL DEFAULT 1,
    token_version INTEGER NOT NULL DEFAULT 1,
    view_count INTEGER NOT NULL DEFAULT 0,
    first_viewed_at INTEGER,
    last_viewed_at INTEGER,
    sent_at INTEGER,
    accepted_at INTEGER,
    archived_at INTEGER,
    created_by TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE (workspace_id, number)
  );
  CREATE INDEX idx_quotes_workspace ON quotes(workspace_id, status, created_at DESC);

  CREATE TABLE quote_items (
    id TEXT PRIMARY KEY,
    quote_id TEXT NOT NULL REFERENCES quotes(id) ON DELETE CASCADE,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('line','addon')),
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    quantity_milli INTEGER NOT NULL CHECK (quantity_milli > 0),
    unit_price INTEGER NOT NULL CHECK (unit_price >= 0),
    -- Add-ons only: pre-selected by the seller; after acceptance, what the client chose.
    selected INTEGER NOT NULL DEFAULT 0,
    sort INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX idx_quote_items_quote ON quote_items(quote_id, sort);

  CREATE TABLE quote_revisions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    quote_id TEXT NOT NULL REFERENCES quotes(id) ON DELETE CASCADE,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    author TEXT NOT NULL DEFAULT '',
    comment TEXT NOT NULL,
    quote_revision INTEGER NOT NULL,
    ip TEXT,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX idx_quote_revisions_quote ON quote_revisions(quote_id, id DESC);

  -- One immutable acceptance record per quote: who signed what, when and from where.
  CREATE TABLE signatures (
    id TEXT PRIMARY KEY,
    quote_id TEXT NOT NULL UNIQUE REFERENCES quotes(id) ON DELETE CASCADE,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    signer_name TEXT NOT NULL,
    signer_title TEXT NOT NULL DEFAULT '',
    kind TEXT NOT NULL CHECK (kind IN ('drawn','typed')),
    image BLOB,
    typed_text TEXT,
    doc_hash TEXT NOT NULL,
    snapshot TEXT NOT NULL,
    total INTEGER NOT NULL,
    ip TEXT,
    user_agent TEXT NOT NULL DEFAULT '',
    signed_at INTEGER NOT NULL
  );

  CREATE TABLE audit_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    actor_type TEXT NOT NULL CHECK (actor_type IN ('user','client','system')),
    actor_label TEXT NOT NULL,
    action TEXT NOT NULL,
    entity_type TEXT NOT NULL,
    entity_id TEXT NOT NULL,
    detail TEXT NOT NULL DEFAULT '',
    ip TEXT,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX idx_audit_workspace ON audit_logs(workspace_id, id DESC);
  CREATE INDEX idx_audit_entity ON audit_logs(workspace_id, entity_id, id DESC);

  CREATE TABLE rate_limits (
    key TEXT PRIMARY KEY,
    count INTEGER NOT NULL,
    window_start INTEGER NOT NULL
  );

  CREATE TABLE billing_events (
    id TEXT PRIMARY KEY,
    event_type TEXT NOT NULL,
    workspace_id TEXT,
    outcome TEXT NOT NULL,
    payload TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE email_outbox (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    workspace_id TEXT REFERENCES workspaces(id) ON DELETE CASCADE,
    to_email TEXT NOT NULL,
    template TEXT NOT NULL,
    locale TEXT NOT NULL,
    subject TEXT NOT NULL,
    body TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'logged',
    error TEXT,
    attempts INTEGER NOT NULL DEFAULT 0,
    attempted_at INTEGER,
    created_at INTEGER NOT NULL
  );
  `,

  // 2 ── recipient generations, link-free outbox, subscription ledger
  (db) => {
    const now = Date.now();
    const note = db.prepare(
      `INSERT INTO audit_logs (workspace_id, actor_type, actor_label, action, entity_type, entity_id, detail, created_at)
       VALUES (?, 'system', 'QuoteSign', 'billing.plan_changed', 'workspace', ?, ?, ?)`,
    );

    // Who a quote is addressed to. Bumped when the client changes, so the previous
    // recipient's comments, views and pending emails never reach the new one.
    addColumn(db, 'quotes', 'recipient_gen', 'INTEGER NOT NULL DEFAULT 1');
    addColumn(db, 'quote_revisions', 'recipient_gen', 'INTEGER NOT NULL DEFAULT 1');
    hideUnattributedRevisions(db);
    // Emails about a quote are tied to it and to the recipient they were written for.
    // Their stored body holds a placeholder instead of the client link.
    // (addColumn tolerates the pre-release build that created quote_id together with the table.)
    addColumn(db, 'email_outbox', 'quote_id', 'TEXT');
    addColumn(db, 'email_outbox', 'recipient_gen', 'INTEGER');
    db.exec('CREATE INDEX IF NOT EXISTS idx_outbox_quote ON email_outbox(quote_id, template, id)');

    // A subscription pays for one workspace. Where several claim the same one, it stays with the
    // workspace that is actually running on it (a paid, running plan that has not run out first, then
    // the most recent billing event); the others fall back to Free, and their audit log says why.
    const claims = db
      .prepare(
        `SELECT id, plan, plan_status, billing_subscription_id AS sub FROM workspaces
         WHERE billing_subscription_id IN (SELECT billing_subscription_id FROM workspaces WHERE billing_subscription_id IS NOT NULL GROUP BY 1 HAVING COUNT(*) > 1)
         ORDER BY billing_subscription_id,
                  (plan <> 'free' AND plan_status IN ('active','canceling') AND (plan_expires_at IS NULL OR plan_expires_at > ?)) DESC,
                  (plan <> 'free' AND plan_status IN ('active','canceling')) DESC, billing_event_at DESC, rowid`,
      )
      .all(now) as { id: string; plan: string; plan_status: string; sub: string }[];
    const release = db.prepare(`UPDATE workspaces SET billing_subscription_id = NULL, plan = 'free', plan_status = 'none', plan_expires_at = NULL WHERE id = ?`);
    let owner = '';
    let owned = '';
    for (const claim of claims) {
      if (claim.sub !== owned) {
        owned = claim.sub;
        owner = claim.id;
        continue;
      }
      release.run(claim.id);
      note.run(claim.id, claim.id, `${claim.plan} → free (upgrade: subscription ${claim.sub} was also recorded for workspace ${owner}, which keeps it; this workspace had status "${claim.plan_status}")`, now);
      console.warn(`[quotesign:migrate] subscription ${claim.sub} was claimed by several workspaces; ${owner} keeps it, ${claim.id} (${claim.plan}) was reset to Free`);
    }

    db.exec(`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_workspaces_subscription ON workspaces(billing_subscription_id) WHERE billing_subscription_id IS NOT NULL;

      -- Every subscription ever seen: its owner (fixed once known) and its latest lifecycle state,
      -- kept even while no workspace is bound to it so events are ordered per subscription.
      CREATE TABLE billing_subscriptions (
        id TEXT PRIMARY KEY,
        workspace_id TEXT REFERENCES workspaces(id) ON DELETE CASCADE,
        state TEXT NOT NULL CHECK (state IN ('active','canceling','canceled','paused','expired','superseded')),
        event_at INTEGER NOT NULL,
        period_end INTEGER,
        cancel_requested_at INTEGER,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX idx_billing_subscriptions_workspace ON billing_subscriptions(workspace_id);
      INSERT INTO billing_subscriptions (id, workspace_id, state, event_at, period_end, created_at)
        SELECT billing_subscription_id, id,
               CASE WHEN plan_status IN ('active','canceling','canceled','paused','expired') THEN plan_status ELSE 'active' END,
               billing_event_at, NULL, billing_event_at
          FROM workspaces WHERE billing_subscription_id IS NOT NULL;
    `);
    endOpenEndedPlans(db);
  },

  // 3 ── remove client links that earlier versions stored in the outbox
  (db) => {
    const rows = db.prepare(`SELECT id, body, status FROM email_outbox WHERE body LIKE '%/q/%'`).all() as { id: number; body: string; status: string }[];
    const finish = db.prepare('UPDATE email_outbox SET body = ? WHERE id = ?');
    // An email still waiting to go out was written for the quote, link and recipient of its time, and
    // nothing in it says reliably which those were. It is never sent late: the sender sends the quote again.
    const cancel = db.prepare(`UPDATE email_outbox SET body = ?, status = 'canceled', error = 'upgrade' WHERE id = ?`);
    for (const row of rows) {
      const scrubbed = row.body.replace(CLIENT_LINK_RE, '/q/[link removed]');
      if (scrubbed === row.body) continue;
      if (row.status === 'queued' || row.status === 'failed') cancel.run(scrubbed, row.id);
      else finish.run(scrubbed, row.id);
    }
  },

  // 4 ── retry schedule for cancelling replaced subscriptions; repairs for databases upgraded by the pre-release build
  (db) => {
    addColumn(db, 'billing_subscriptions', 'cancel_attempts', 'INTEGER NOT NULL DEFAULT 0');
    addColumn(db, 'billing_subscriptions', 'cancel_next_at', 'INTEGER NOT NULL DEFAULT 0');
    // The pre-release form of migration 3 tied waiting emails to a quote by the first link found in
    // their text. That is not trustworthy, so whatever it left waiting is not sent.
    db.exec(`UPDATE email_outbox SET status = 'canceled', error = 'upgrade' WHERE status IN ('queued','failed') AND quote_id IS NOT NULL`);
    hideUnattributedRevisions(db);
    endOpenEndedPlans(db);
  },

  // 5 ── plans are worked out from the subscription ledger; first-release links and states that cannot be trusted
  (db) => {
    const now = Date.now();
    // Each subscription records the plan it gives and until when. Until Creem is asked about it again,
    // that is what its workspace has today.
    addColumn(db, 'billing_subscriptions', 'plan', 'TEXT');
    addColumn(db, 'billing_subscriptions', 'paid_through', 'INTEGER');
    db.exec(`
      UPDATE billing_subscriptions SET
        plan = (SELECT w.plan FROM workspaces w WHERE w.billing_subscription_id = billing_subscriptions.id AND w.plan IN ('pro','business')),
        paid_through = (SELECT w.plan_expires_at FROM workspaces w WHERE w.billing_subscription_id = billing_subscriptions.id AND w.plan IN ('pro','business'))
       WHERE plan IS NULL;
      -- QuoteSign no longer cancels subscriptions at Creem. One that was queued for it is an ordinary
      -- subscription again; what it really is gets looked up before the next purchase and by the daily job.
      UPDATE billing_subscriptions SET state = 'active' WHERE state = 'superseded';
    `);
    for (const column of ['cancel_requested_at', 'cancel_attempts', 'cancel_next_at']) dropColumn(db, 'billing_subscriptions', column);

    // Why an email was cancelled used to be stored as English text; it is a code now, shown in the reader's language.
    const reasons: Record<string, string> = {
      'quote deleted': 'quote_deleted',
      'quote archived': 'quote_archived',
      'quote no longer awaits a signature': 'not_awaiting_signature',
      'quote expired': 'quote_expired',
      'quote is not signed': 'not_signed',
      superseded: 'replaced',
    };
    const recode = db.prepare(`UPDATE email_outbox SET error = ? WHERE status = 'canceled' AND error = ?`);
    for (const [text, code] of Object.entries(reasons)) recode.run(code, text);

    // The first release kept a quote's link when its client was changed, so whoever had the link before
    // could open what was now addressed to someone else. Which edits changed the client was not recorded.
    // Every open quote that was edited after it was sent, with no new link issued since, gets one now;
    // the earlier recipient's views and comments no longer count for the current client.
    const exposed = db
      .prepare(
        `SELECT q.id, q.workspace_id, q.number FROM quotes q
          WHERE q.status IN ('sent','viewed','revision_requested') AND q.archived_at IS NULL
            AND (SELECT a.action FROM audit_logs a
                  WHERE a.entity_type = 'quote' AND a.entity_id = q.id AND a.action IN ('quote.updated','quote.link_regenerated','quote.recipient_changed')
                    AND a.id > (SELECT MIN(s.id) FROM audit_logs s WHERE s.entity_type = 'quote' AND s.entity_id = q.id AND s.action = 'quote.sent')
                  ORDER BY a.id DESC LIMIT 1) = 'quote.updated'`,
      )
      .all() as { id: string; workspace_id: string; number: string }[];
    const rotate = db.prepare(
      `UPDATE quotes SET token_version = token_version + 1, recipient_gen = recipient_gen + 1, view_count = 0, first_viewed_at = NULL, last_viewed_at = NULL,
              status = CASE WHEN status IN ('viewed','revision_requested') THEN 'sent' ELSE status END
        WHERE id = ?`,
    );
    const note = db.prepare(
      `INSERT INTO audit_logs (workspace_id, actor_type, actor_label, action, entity_type, entity_id, detail, created_at)
       VALUES (?, 'system', 'QuoteSign', 'quote.link_regenerated', 'quote', ?, ?, ?)`,
    );
    for (const quote of exposed) {
      rotate.run(quote.id);
      note.run(quote.workspace_id, quote.id, `${quote.number} · upgrade: edited after it was sent by a version that kept the old link; a new link was issued, send the quote again`, now);
    }
    if (exposed.length > 0) console.warn(`[quotesign:migrate] ${exposed.length} quote(s) edited after sending got a new link; their senders have to send them again (see each quote's activity)`);
    db.exec(`UPDATE email_outbox SET status = 'canceled', error = 'recipient_changed'
              WHERE status IN ('queued','failed') AND quote_id IS NOT NULL
                AND recipient_gen IS NOT (SELECT q.recipient_gen FROM quotes q WHERE q.id = email_outbox.quote_id)
                AND EXISTS (SELECT 1 FROM quotes q WHERE q.id = email_outbox.quote_id)`);
    // A request for changes that no client can be shown any more (see hideUnattributedRevisions) must not
    // keep the quote waiting for the seller in the client's eyes: the current client can sign it as it stands.
    db.exec(`
      UPDATE quotes SET status = 'sent'
       WHERE status = 'revision_requested' AND archived_at IS NULL
         AND COALESCE((SELECT r.recipient_gen FROM quote_revisions r WHERE r.quote_id = quotes.id ORDER BY r.id DESC LIMIT 1), -1) <> quotes.recipient_gen
    `);
  },

  // 6 ── billing: order of Creem's answers, retry bookkeeping, upgrades awaiting confirmation; first-release links of signed quotes
  (db) => {
    const now = Date.now();
    addColumn(db, 'billing_subscriptions', 'lookup_seq', 'INTEGER NOT NULL DEFAULT 0');
    addColumn(db, 'billing_subscriptions', 'checked_at', 'INTEGER');
    addColumn(db, 'billing_subscriptions', 'unresolved', 'TEXT');
    addColumn(db, 'billing_subscriptions', 'pending_plan', 'TEXT');
    addColumn(db, 'billing_subscriptions', 'pending_since', 'INTEGER');
    // What an event needs to be retried is kept apart from its payload, which is stored cut off at 100 kB.
    addColumn(db, 'billing_events', 'subscription_id', 'TEXT');
    addColumn(db, 'billing_events', 'workspace_hint', 'TEXT');
    addColumn(db, 'billing_events', 'attempted_at', 'INTEGER');
    db.exec(`CREATE INDEX IF NOT EXISTS idx_billing_events_subscription ON billing_events(subscription_id, outcome)`);
    const record = (v: unknown): Record<string, unknown> | null => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
    const idOf = (v: unknown): string | null => (typeof v === 'string' && v ? v : typeof record(v)?.id === 'string' && record(v)!.id ? (record(v)!.id as string) : null);
    const fill = db.prepare('UPDATE billing_events SET subscription_id = ?, workspace_hint = ?, outcome = ? WHERE id = ?');
    const events = db.prepare('SELECT id, outcome, payload FROM billing_events WHERE subscription_id IS NULL').all() as { id: string; outcome: string; payload: string }[];
    for (const row of events) {
      let object: Record<string, unknown> | null = null;
      try {
        object = record(record(JSON.parse(row.payload))?.object);
      } catch {
        // Stored cut off: nothing can be read from it.
      }
      if (!object) continue;
      const subscriptionId = object.object === 'subscription' ? idOf(object.id) : idOf(object.subscription);
      if (!subscriptionId) continue;
      let hint: string | null = null;
      for (const holder of [object, record(object.subscription), record(object.order)]) {
        const v = record(holder?.metadata)?.workspace_id;
        if (!hint && typeof v === 'string' && v) hint = v;
      }
      // "Creem does not know this subscription" used to be final; it is asked about again now.
      fill.run(subscriptionId, hint, row.outcome === 'ignored_unknown_subscription' ? 'pending' : row.outcome, row.id);
    }

    // Migration 5 gave open quotes that were edited after sending a new link. A quote that was signed
    // after such an edit has the same history: whoever held the link before the client was changed can
    // still open the signed copy. It gets a new link too; the signature and the signed document are untouched.
    const exposed = db
      .prepare(
        `SELECT q.id, q.workspace_id, q.number FROM quotes q
          WHERE q.status = 'accepted'
            AND (SELECT a.action FROM audit_logs a
                  WHERE a.entity_type = 'quote' AND a.entity_id = q.id AND a.action IN ('quote.updated','quote.link_regenerated','quote.recipient_changed')
                    AND a.id > (SELECT MIN(s.id) FROM audit_logs s WHERE s.entity_type = 'quote' AND s.entity_id = q.id AND s.action = 'quote.sent')
                  ORDER BY a.id DESC LIMIT 1) = 'quote.updated'`,
      )
      .all() as { id: string; workspace_id: string; number: string }[];
    const rotate = db.prepare('UPDATE quotes SET token_version = token_version + 1 WHERE id = ?');
    const note = db.prepare(
      `INSERT INTO audit_logs (workspace_id, actor_type, actor_label, action, entity_type, entity_id, detail, created_at)
       VALUES (?, 'system', 'QuoteSign', 'quote.link_regenerated', 'quote', ?, ?, ?)`,
    );
    for (const quote of exposed) {
      rotate.run(quote.id);
      note.run(quote.workspace_id, quote.id, `${quote.number} · upgrade: edited after it was sent by a version that kept the old link; the link to the signed copy was replaced, share the certificate from the quote's page`, now);
    }
    if (exposed.length > 0) console.warn(`[quotesign:migrate] ${exposed.length} signed quote(s) edited after sending got a new link; share their certificates again (see each quote's activity)`);
  },

  // 7 ── billing: a subscription the records attribute to two workspaces, and an operator's decision about it
  (db) => {
    addColumn(db, 'billing_subscriptions', 'disputed_workspace_id', 'TEXT');
    addColumn(db, 'billing_subscriptions', 'owner_confirmed_at', 'INTEGER');
  },

  // 8 ── billing: operator decisions kept apart from what tenants see, one open checkout per workspace and plan
  (db) => {
    addColumn(db, 'billing_subscriptions', 'closed_at', 'INTEGER');
    db.exec(`
      CREATE TABLE IF NOT EXISTS billing_resolutions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        subscription_id TEXT NOT NULL,
        action TEXT NOT NULL,
        workspace_id TEXT,
        reason TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS billing_checkouts (
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        plan TEXT NOT NULL,
        url TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (workspace_id, plan)
      );
    `);
  },

  // 9 ── billing: a subscription to ask Creem about again after an operator's decision; what an open checkout was opened for
  (db) => {
    addColumn(db, 'billing_subscriptions', 'needs_recheck', 'INTEGER NOT NULL DEFAULT 0');
    addColumn(db, 'billing_checkouts', 'product', 'TEXT');
  },

  // 10 ── social login: provider accounts connected to a user
  `
  CREATE TABLE oauth_accounts (
    provider TEXT NOT NULL,
    subject TEXT NOT NULL,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    email TEXT NOT NULL,
    email_verified INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (provider, subject)
  );
  CREATE INDEX idx_oauth_accounts_user ON oauth_accounts(user_id);
  `,
];
