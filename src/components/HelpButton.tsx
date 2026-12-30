'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useRef } from 'react';
import { helpTopic } from '@/lib/help';
import { useI18n } from './I18nProvider';

/** The "?" of the dashboard header: three tips about the current page. The browser closes the popover on Escape or an outside click. */
export function HelpButton() {
  const { d } = useI18n();
  const t = d.help;
  const topic = helpTopic(usePathname());
  const panel = useRef<HTMLDivElement>(null);
  return (
    <>
      <button type="button" className="btn btn-ghost btn-sm help-button" popoverTarget="help-panel" aria-label={t.button} data-testid="help-button">
        <span aria-hidden="true">?</span> <span className="help-label">{t.button}</span>
      </button>
      <div ref={panel} id="help-panel" popover="auto" role="dialog" aria-labelledby="help-title" className="card help-panel" data-testid="help-panel" data-topic={topic}>
        <h2 id="help-title">{t.title}</h2>
        <ul className="tip-list">
          {t.tips[topic].map((tip) => (
            <li key={tip}>{tip}</li>
          ))}
        </ul>
        <Link href="/dashboard/guide" onClick={() => panel.current?.hidePopover()} data-testid="help-guide-link">
          {t.fullGuide} →
        </Link>
      </div>
    </>
  );
}
