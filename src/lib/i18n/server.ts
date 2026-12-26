import 'server-only';
import { cookies } from 'next/headers';
import type { Locale } from '../types';
import { DEFAULT_LOCALE, getDict, isLocale, LOCALE_COOKIE, type Dict } from './index';

/** English unless the visitor picked Korean with the EN/KO toggle. */
export async function getLocale(): Promise<Locale> {
  const v = (await cookies()).get(LOCALE_COOKIE)?.value;
  return isLocale(v) ? v : DEFAULT_LOCALE;
}

export async function getI18n(): Promise<{ locale: Locale; d: Dict }> {
  const locale = await getLocale();
  return { locale, d: getDict(locale) };
}

/**
 * Client portal language: the visitor's own EN/KO choice wins; until they make
 * one, the page follows the language the sender picked for this client.
 */
export async function getPortalI18n(fallback: Locale): Promise<{ locale: Locale; d: Dict }> {
  const v = (await cookies()).get(LOCALE_COOKIE)?.value;
  const locale = isLocale(v) ? v : fallback;
  return { locale, d: getDict(locale) };
}
