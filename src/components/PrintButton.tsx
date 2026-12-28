'use client';

import { useI18n } from './I18nProvider';

/** Opens the browser print dialog, where the certificate can also be saved as a PDF. */
export function PrintButton() {
  const { d } = useI18n();
  return (
    <button type="button" className="btn" onClick={() => window.print()} data-testid="print-button">
      {d.cert.print}
    </button>
  );
}
