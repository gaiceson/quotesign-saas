import type { Locale, StoredLocale } from '../types';

// Kept apart from the dictionaries so that client components can import it without bundling every language.
export const LOCALES: readonly Locale[] = ['en', 'ko', 'ja', 'es'];
export const LOCALE_NAMES: Record<Locale, string> = { en: 'English', ko: '한국어', ja: '日本語', es: 'Español' };
export const DEFAULT_LOCALE: Locale = 'en';
/** Name of both the cookie (read by the server) and the localStorage key (its backup in the browser). */
export const LOCALE_COOKIE = 'lang';
/** Cookie of the former EN/KO toggle; still honoured until the visitor chooses again. */
export const LEGACY_LOCALE_COOKIE = 'qs_lang';
export const LOCALE_MAX_AGE = 31_536_000;

export function isLocale(v: unknown): v is Locale {
  return (LOCALES as readonly unknown[]).includes(v);
}

export function isStoredLocale(v: unknown): v is StoredLocale {
  return v === 'en' || v === 'ko';
}
