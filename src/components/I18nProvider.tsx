'use client';

import { useRouter } from 'next/navigation';
import { createContext, useCallback, useContext, useEffect, useMemo, useOptimistic, useTransition, type ReactNode } from 'react';
import type { Dict } from '@/lib/i18n';
import { isLocale, LOCALE_COOKIE, LOCALE_MAX_AGE } from '@/lib/i18n/config';
import type { Locale } from '@/lib/types';

interface I18n {
  /** The language in use; already the new one while a switch is loading. */
  locale: Locale;
  d: Dict;
  setLocale: (next: Locale) => void;
}

const Context = createContext<I18n | null>(null);

export function useI18n(): I18n {
  const value = useContext(Context);
  if (!value) throw new Error('useI18n needs an <I18nProvider>');
  return value;
}

function readCookie(): string | undefined {
  return document.cookie
    .split('; ')
    .find((c) => c.startsWith(`${LOCALE_COOKIE}=`))
    ?.slice(LOCALE_COOKIE.length + 1);
}

// Storage can be blocked by the browser; the cookie alone is then enough.
function readStorage(): string | null {
  try {
    return localStorage.getItem(LOCALE_COOKIE);
  } catch {
    return null;
  }
}

function writeStorage(locale: Locale): void {
  try {
    localStorage.setItem(LOCALE_COOKIE, locale);
  } catch {}
}

function save(locale: Locale): void {
  document.cookie = `${LOCALE_COOKIE}=${locale}; Path=/; Max-Age=${LOCALE_MAX_AGE}; SameSite=Lax${location.protocol === 'https:' ? '; Secure' : ''}`;
  writeStorage(locale);
}

/**
 * Hands the dictionary the server rendered with to client components. Switching
 * stores the choice and re-renders the server components in place, so half-filled
 * forms, ticked add-ons and a drawn signature survive.
 */
export function I18nProvider({ locale, d, children }: { locale: Locale; d: Dict; children: ReactNode }) {
  const router = useRouter();
  const [, startTransition] = useTransition();
  const [shown, setShown] = useOptimistic(locale);

  const setLocale = useCallback(
    (next: Locale) => {
      save(next);
      startTransition(() => {
        setShown(next);
        router.refresh();
      });
    },
    [router, setShown],
  );

  useEffect(() => {
    const cookie = readCookie();
    const stored = readStorage();
    if (isLocale(cookie)) writeStorage(cookie);
    else if (isLocale(stored)) setLocale(stored); // The cookie was cleared or expired: restore the choice.

    // Another tab switched the language: follow it instead of mixing two languages on the next navigation.
    const onStorage = (e: StorageEvent) => {
      if (e.key === LOCALE_COOKIE && isLocale(e.newValue)) router.refresh();
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [router, setLocale]);

  const value = useMemo(() => ({ locale: shown, d, setLocale }), [shown, d, setLocale]);
  return <Context value={value}>{children}</Context>;
}
