import { describe, expect, it } from 'vitest';
import { helpTopic } from '@/lib/help';
import { getDict, LOCALES } from '@/lib/i18n';
import { PLAN_LIMITS } from '@/lib/plans';

describe('help and guide', () => {
  it.each([
    ['/dashboard', 'overview'],
    ['/dashboard/quotes', 'quotes'],
    ['/dashboard/quotes/new', 'quoteNew'],
    ['/dashboard/quotes/Wf92-WS5-juj5UFF_9jKWg', 'quoteDetail'],
    ['/dashboard/quotes/Wf92-WS5-juj5UFF_9jKWg/certificate', 'quoteDetail'],
    ['/dashboard/quotes/Wf92-WS5-juj5UFF_9jKWg/edit', 'quoteEdit'],
    ['/dashboard/audit', 'audit'],
    ['/dashboard/billing', 'billing'],
    ['/dashboard/settings', 'settings'],
    ['/dashboard/guide', 'guide'],
    ['/dashboard/unknown', 'overview'],
  ])('%s shows the tips for %s', (path, topic) => expect(helpTopic(path)).toBe(topic));

  it.each(LOCALES)('%s: has three tips per page, 3 terms, 4 steps and 5 questions', (l) => {
    const { help, guide } = getDict(l);
    for (const tips of Object.values(help.tips)) expect(tips).toHaveLength(3);
    expect([guide.glossary.length, guide.checklist.length, guide.faq.length]).toEqual([3, 4, 5]);
  });

  it.each(LOCALES)('%s: names buttons and menus the way the screens do', (l) => {
    const d = getDict(l);
    const text = JSON.stringify([d.help, d.guide]);
    for (const label of [d.quotes.new, d.dash.awaiting, d.dash.pipeline, d.quotes.views, d.builder.saveDraft, d.builder.saveAndSend, d.quotes.detail.preview, d.quotes.detail.certificate, d.nav.audit, d.nav.contact, d.cert.print]) expect(text).toContain(label);
  });

  it.each(LOCALES)('%s: states the plan limits that the code enforces', (l) => {
    const plans = getDict(l).guide.faq[4]!.a;
    expect(plans.match(/\d+/g)).toEqual([PLAN_LIMITS.free.activeQuotes, PLAN_LIMITS.pro.activeQuotes].map(String));
  });
});
