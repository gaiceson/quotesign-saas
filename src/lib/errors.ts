export const ERROR_CODES = [
  'invalid_input',
  'email_invalid',
  'password_too_short',
  'email_taken',
  'signup_disabled',
  'invalid_credentials',
  'rate_limited',
  'name_required',
  'not_found',
  'limit_quotes',
  'plan_required',
  'items_required',
  'too_many_items',
  'quantity_invalid',
  'amount_invalid',
  'amount_too_large',
  'tax_invalid',
  'discount_invalid',
  'currency_invalid',
  'date_invalid',
  'date_past',
  'email_required',
  'link_invalid',
  'quote_expired',
  'quote_changed',
  'already_accepted',
  'signer_required',
  'signature_required',
  'signature_invalid',
  'consent_required',
  'comment_required',
  'invalid_state',
  'billing_not_configured',
  'billing_failed',
  'billing_recover',
  'billing_unresolved',
  'billing_unconfirmed',
  'oauth_unavailable',
  'oauth_cancelled',
  'oauth_failed',
  'oauth_email_missing',
  'color_invalid',
  'logo_invalid',
  'unknown',
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];

/** A user-facing, translatable failure. `code` is a key of `dict.errors`. */
export class AppError extends Error {
  constructor(public readonly code: ErrorCode) {
    super(code);
    this.name = 'AppError';
  }
}

export function isErrorCode(v: unknown): v is ErrorCode {
  return typeof v === 'string' && (ERROR_CODES as readonly string[]).includes(v);
}

export type Result<T> = { ok: true; value: T } | { ok: false; code: ErrorCode };

/** Runs `fn`, converting AppError into a Result. Anything else is a bug and propagates. */
export async function attempt<T>(fn: () => T | Promise<T>): Promise<Result<T>> {
  try {
    return { ok: true, value: await fn() };
  } catch (e) {
    if (e instanceof AppError) return { ok: false, code: e.code };
    throw e;
  }
}
