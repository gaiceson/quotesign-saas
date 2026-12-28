'use client';

import { useSyncExternalStore } from 'react';
import { LOCALE_NAMES, LOCALES } from '@/lib/i18n/config';
import type { Locale } from '@/lib/types';
import { useI18n } from './I18nProvider';

const never = () => () => {};

/** Language dropdown of every header. Disabled until hydrated, so that a choice is never lost. */
export function LangSelect() {
  const { locale, d, setLocale } = useI18n();
  const ready = useSyncExternalStore(never, () => true, () => false);
  return (
    <select className="lang no-print" aria-label={d.common.language} data-testid="lang-select" autoComplete="off" value={locale} disabled={!ready} onChange={(e) => setLocale(e.target.value as Locale)}>
      {LOCALES.map((l) => (
        <option key={l} value={l} lang={l}>
          {LOCALE_NAMES[l]}
        </option>
      ))}
    </select>
  );
}
