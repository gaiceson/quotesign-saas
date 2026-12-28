import type { Metadata } from 'next';
import { LegalPage } from '@/components/LegalPage';
import { getLegal } from '@/lib/i18n/legal';
import { getLocale } from '@/lib/i18n/server';

export async function generateMetadata(): Promise<Metadata> {
  return { title: getLegal('refund', await getLocale()).title };
}

export default async function Page() {
  return <LegalPage doc="refund" locale={await getLocale()} />;
}
