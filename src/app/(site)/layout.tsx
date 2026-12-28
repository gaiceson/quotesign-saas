import type { ReactNode } from 'react';
import { I18nProvider } from '@/components/I18nProvider';
import { SiteFooter, SiteHeader } from '@/components/SiteChrome';
import { getAuth } from '@/lib/auth/current';
import { getI18n } from '@/lib/i18n/server';

export default async function SiteLayout({ children }: { children: ReactNode }) {
  const { d, locale } = await getI18n();
  const auth = await getAuth();
  return (
    <I18nProvider locale={locale} d={d}>
      <SiteHeader d={d} loggedIn={Boolean(auth)} />
      <main id="main">{children}</main>
      <SiteFooter d={d} locale={locale} />
    </I18nProvider>
  );
}
