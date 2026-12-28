import type { Plan } from './plans';
import type { Currency } from './money';
import type { DiscountType, ItemKind } from './quote-math';

/** Interface languages. */
export type Locale = 'en' | 'ko' | 'ja' | 'es';
/** Languages of stored records and emails: a quote's client language and a user's notification language. */
export type StoredLocale = 'en' | 'ko';
export type QuoteStatus = 'draft' | 'sent' | 'viewed' | 'accepted' | 'revision_requested';
/** What humans see: a sent/viewed quote past its valid-until date reads as expired. */
export type DisplayStatus = QuoteStatus | 'expired';

export interface WorkspaceRow {
  id: string;
  name: string;
  plan: Plan;
  plan_status: string;
  plan_expires_at: number | null;
  billing_customer_id: string | null;
  billing_subscription_id: string | null;
  billing_event_at: number;
  brand_color: string | null;
  brand_logo_key: string | null;
  brand_logo_mime: string | null;
  quote_seq: number;
  created_at: number;
}

export interface UserRow {
  id: string;
  workspace_id: string;
  email: string;
  name: string;
  password_hash: string;
  role: string;
  locale: StoredLocale;
  created_at: number;
}

export interface QuoteRow {
  id: string;
  workspace_id: string;
  number: string;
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
  status: QuoteStatus;
  revision: number;
  token_version: number;
  /** Bumped whenever the quote is re-addressed to another client. */
  recipient_gen: number;
  view_count: number;
  first_viewed_at: number | null;
  last_viewed_at: number | null;
  sent_at: number | null;
  accepted_at: number | null;
  archived_at: number | null;
  created_by: string | null;
  created_at: number;
  updated_at: number;
}

export interface QuoteItemRow {
  id: string;
  quote_id: string;
  workspace_id: string;
  kind: ItemKind;
  name: string;
  description: string;
  quantity_milli: number;
  unit_price: number;
  selected: number;
  sort: number;
}

export interface RevisionRow {
  id: number;
  quote_id: string;
  workspace_id: string;
  author: string;
  comment: string;
  quote_revision: number;
  /** The recipient generation of the quote when the request was made. */
  recipient_gen: number;
  ip: string | null;
  created_at: number;
}

export interface SignatureRow {
  id: string;
  quote_id: string;
  workspace_id: string;
  signer_name: string;
  signer_title: string;
  kind: 'drawn' | 'typed';
  image: Buffer | null;
  typed_text: string | null;
  doc_hash: string;
  snapshot: string;
  total: number;
  ip: string | null;
  user_agent: string;
  signed_at: number;
}

export interface AuditRow {
  id: number;
  workspace_id: string;
  actor_type: 'user' | 'client' | 'system';
  actor_label: string;
  action: string;
  entity_type: string;
  entity_id: string;
  detail: string;
  ip: string | null;
  created_at: number;
}

export interface AuthContext {
  user: UserRow;
  workspace: WorkspaceRow;
}

/** Who performed an action, for the audit trail. */
export interface Actor {
  type: 'user' | 'client' | 'system';
  label: string;
  userId?: string;
  ip?: string | null;
}
