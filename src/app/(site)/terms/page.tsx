import type { Metadata } from 'next';
import { LegalPage } from '@/components/LegalPage';
import { getLegal } from '@/lib/i18n/legal';
import { getLocale } from '@/lib/i18n/server';

export async function generateMetadata(): Promise<Metadata> {
  return { title: getLegal('terms', await getLocale()).title };
}

export default async function Page() {
  return <LegalPage doc="terms" locale={await getLocale()} />;
}
