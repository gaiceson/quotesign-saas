import { beforeEach, describe, expect, it } from 'vitest';
import { listEntityAudit } from '@/lib/audit';
import type { Db } from '@/lib/db';
import { getDict, LOCALES } from '@/lib/i18n';
import { archiveQuote, countActiveQuotes, createQuote, createSampleQuote, getQuoteDetail, quotePath, quoteProgress, resolveQuote } from '@/lib/services/quotes';
import { accept, count, makeTenant, NOW, outbox, quoteInput, testDb } from '../helpers';

let db: Db;
beforeEach(() => {
  db = testDb();
});

describe('sample quote', () => {
  it.each(LOCALES)('%s: is sent, has a working client link and emails nobody', async (locale) => {
    const t = await makeTenant(db);
    const { id, created } = createSampleQuote(db, t.workspace, t.actor, locale, NOW);
    const { quote, items, totals } = getQuoteDetail(db, t.workspace.id, id)!;
    const text = getDict(locale).landing.sample;
    expect(created).toBe(true);
    expect(quote).toMatchObject({ title: `[${getDict(locale).dash.sample.tag}] ${text.title}`, status: 'sent', client_email: '', locale: locale === 'ko' ? 'ko' : 'en', currency: locale === 'ko' ? 'KRW' : 'USD', valid_until: '2027-04-09' });
    // Add-ons are a Business feature.
    expect(items.map((i) => [i.kind, i.name])).toEqual(text.lines.map((name) => ['line', name]));
    expect(totals.total).toBe(locale === 'ko' ? 18_500_000 : 1_540_000);
    expect(resolveQuote(db, quotePath(db, quote).slice('/q/'.length))?.quote.id).toBe(id);
    expect(outbox(db)).toEqual([]);
    expect(listEntityAudit(db, t.workspace.id, id).map((a) => a.action).sort()).toEqual(['quote.created', 'quote.sent']);
  });

  it('shows the optional add-ons on Business', async () => {
    const t = await makeTenant(db, { plan: 'business' });
    const { items, totals } = getQuoteDetail(db, t.workspace.id, createSampleQuote(db, t.workspace, t.actor, 'en', NOW).id)!;
    expect(items.filter((i) => i.kind === 'addon').map((i) => i.selected)).toEqual([1, 0]);
    expect(totals.total).toBe(1_585_000);
  });

  it('is created once: a second click or an outdated page opens the latest quote', async () => {
    const t = await makeTenant(db);
    const first = createSampleQuote(db, t.workspace, t.actor, 'en', NOW);
    expect(createSampleQuote(db, t.workspace, t.actor, 'en', NOW + 1)).toEqual({ id: first.id, created: false });
    const own = createQuote(db, t.workspace, t.actor, quoteInput(), { now: NOW + 2 });
    expect(createSampleQuote(db, t.workspace, t.actor, 'en', NOW + 3)).toEqual({ id: own, created: false });
    expect(count(db, 'quotes')).toBe(2);

    // Another workspace is not affected.
    const other = await makeTenant(db);
    const theirs = createSampleQuote(db, other.workspace, other.actor, 'en', NOW);
    expect(theirs.created).toBe(true);
    expect(getQuoteDetail(db, t.workspace.id, theirs.id)).toBeNull();
  });

  it('can be signed like any quote, and archiving it brings the start screen back', async () => {
    const t = await makeTenant(db);
    const { id } = createSampleQuote(db, t.workspace, t.actor, 'en', NOW);
    const detail = getQuoteDetail(db, t.workspace.id, id)!;
    accept(db, { ...t, quoteId: id, detail, token: quotePath(db, detail.quote).slice('/q/'.length) });
    expect(getQuoteDetail(db, t.workspace.id, id)!.quote.status).toBe('accepted');
    archiveQuote(db, t.workspace.id, t.actor, id, NOW);
    expect(countActiveQuotes(db, t.workspace.id)).toBe(0);
    expect(createSampleQuote(db, t.workspace, t.actor, 'en', NOW).created).toBe(true);
  });
});

describe('progress of the guide', () => {
  it('follows the first quote until it is signed, per workspace, and survives archiving', async () => {
    const [t, other] = [await makeTenant(db), await makeTenant(db)];
    const progress = () => quoteProgress(db, t.workspace.id);
    expect(progress()).toEqual({ created: false, sent: false, signed: false });
    createQuote(db, t.workspace, t.actor, quoteInput(), { now: NOW });
    expect(progress()).toEqual({ created: true, sent: false, signed: false });
    const quoteId = createQuote(db, t.workspace, t.actor, quoteInput(), { send: true, now: NOW });
    expect(progress()).toEqual({ created: true, sent: true, signed: false });
    const detail = getQuoteDetail(db, t.workspace.id, quoteId)!;
    accept(db, { ...t, quoteId, detail, token: quotePath(db, detail.quote).slice('/q/'.length) });
    archiveQuote(db, t.workspace.id, t.actor, quoteId, NOW);
    expect(progress()).toEqual({ created: true, sent: true, signed: true });
    expect(quoteProgress(db, other.workspace.id)).toEqual({ created: false, sent: false, signed: false });
  });
});
