import 'server-only';
import { cookies } from 'next/headers';
import type { Locale } from '../types';
import { DEFAULT_LOCALE, getDict, isLocale, LEGACY_LOCALE_COOKIE, LOCALE_COOKIE, type Dict } from './index';

async function chosenLocale(): Promise<Locale | null> {
  const jar = await cookies();
  return [LOCALE_COOKIE, LEGACY_LOCALE_COOKIE].map((name) => jar.get(name)?.value).find(isLocale) ?? null;
}

/** English unless the visitor picked another language in the header. */
export async function getLocale(): Promise<Locale> {
  return (await chosenLocale()) ?? DEFAULT_LOCALE;
}

export async function getI18n(): Promise<{ locale: Locale; d: Dict }> {
  const locale = await getLocale();
  return { locale, d: getDict(locale) };
}

/**
 * Client portal language: the visitor's own choice wins; until they make
 * one, the page follows the language the sender picked for this client.
 */
export async function getPortalI18n(fallback: Locale): Promise<{ locale: Locale; d: Dict }> {
  const locale = (await chosenLocale()) ?? fallback;
  return { locale, d: getDict(locale) };
}
