'use client';

/** Opens the browser print dialog, where the certificate can also be saved as a PDF. */
export function PrintButton({ label }: { label: string }) {
  return (
    <button type="button" className="btn" onClick={() => window.print()} data-testid="print-button">
      {label}
    </button>
  );
}
