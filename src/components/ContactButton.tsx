'use client';

import { useId, useRef, useState } from 'react';
import { SUPPORT_EMAIL } from '@/lib/help';
import { useI18n } from './I18nProvider';

/** Opens a dialog with the support address. */
export function ContactButton({ className }: { className?: string }) {
  const { d } = useI18n();
  const t = d.contact;
  const dialog = useRef<HTMLDialogElement>(null);
  const address = useRef<HTMLAnchorElement>(null);
  const [copied, setCopied] = useState(false);
  const title = useId();

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(SUPPORT_EMAIL);
      setCopied(true);
    } catch {
      // No clipboard access: select the address, ready to be copied by hand.
      if (address.current) getSelection()?.selectAllChildren(address.current);
    }
  };

  return (
    <>
      <button
        type="button"
        className={className}
        data-testid="contact-button"
        onClick={() => {
          setCopied(false);
          dialog.current?.showModal();
        }}
      >
        {d.nav.contact}
      </button>
      <dialog ref={dialog} className="modal" aria-labelledby={title} data-testid="contact-dialog" onClick={(e) => e.target === e.currentTarget && e.currentTarget.close()}>
        <div className="modal-body">
          <h2 id={title}>{t.title}</h2>
          <p>{t.body}</p>
          <p className="contact-address">
            <a ref={address} href={`mailto:${SUPPORT_EMAIL}`}>
              {SUPPORT_EMAIL}
            </a>
          </p>
          <p className="hint">{t.hint}</p>
          <div className="row" style={{ marginTop: 16 }}>
            <button type="button" className="btn btn-sm" onClick={copy}>
              <span aria-live="polite">{copied ? t.copied : t.copy}</span>
            </button>
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => dialog.current?.close()}>
              {t.close}
            </button>
          </div>
        </div>
      </dialog>
    </>
  );
}
