import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import { getI18n, getLocale } from '@/lib/i18n/server';
import './globals.css';

export async function generateMetadata(): Promise<Metadata> {
  const { d } = await getI18n();
  return { title: { default: d.meta.siteTitle, template: '%s · QuoteSign' }, description: d.meta.siteDescription };
}

export default async function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang={await getLocale()}>
      <body>{children}</body>
    </html>
  );
}
