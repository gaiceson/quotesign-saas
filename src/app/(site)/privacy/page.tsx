import type { Metadata } from 'next';
import { LegalPage } from '@/components/LegalPage';
import { getLegal } from '@/lib/i18n/legal';

export const metadata: Metadata = { title: getLegal('privacy', 'en').title };

export default function Page() {
  return <LegalPage doc="privacy" />;
}
