/** Ordered, append-only migrations. Index + 1 is stored in PRAGMA user_version. */
export const MIGRATIONS: string[] = [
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
  -- One subscription pays for exactly one workspace.
  CREATE UNIQUE INDEX idx_workspaces_subscription ON workspaces(billing_subscription_id) WHERE billing_subscription_id IS NOT NULL;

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
    -- Set for emails about a quote: delivery is cancelled once the link or revision they describe is superseded.
    quote_id TEXT,
    token_version INTEGER,
    quote_revision INTEGER,
    created_at INTEGER NOT NULL
  );
  `,
];
