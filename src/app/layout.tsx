import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import { getLocale } from '@/lib/i18n/server';
import './globals.css';

export const metadata: Metadata = {
  title: { default: 'QuoteSign — Interactive quotes & one-click e-signature', template: '%s · QuoteSign' },
  description: 'Send interactive quotes with optional add-ons and get them accepted with a traceable e-signature. Built for agencies, dev shops, consultancies and B2B sales teams.',
};

export default async function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang={await getLocale()}>
      <body>{children}</body>
    </html>
  );
}
