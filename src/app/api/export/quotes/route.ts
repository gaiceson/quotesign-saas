import { getAuth } from '@/lib/auth/current';
import { csvResponse, toCsv } from '@/lib/csv';
import { todayIso } from '@/lib/dates';
import { getDb } from '@/lib/db';
import { getI18n } from '@/lib/i18n/server';
import { limitsFor } from '@/lib/plans';
import { listQuotes, quotesCsvRows } from '@/lib/services/quotes';

export const dynamic = 'force-dynamic';

const text = (body: string, status: number) => new Response(body, { status, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' } });

/** CSV export of every quote in the workspace, archived ones included (Pro and Business). */
export async function GET() {
  const { d } = await getI18n();
  const auth = await getAuth();
  if (!auth) return text(d.csv.unauthorized, 401);
  if (!limitsFor(auth.workspace).csvExport) return text(d.csv.upgradeRequired, 403);
  const db = getDb();
  const { header, rows } = quotesCsvRows([...listQuotes(db, auth.workspace.id, 'all'), ...listQuotes(db, auth.workspace.id, 'archived')], d.csv.quotes);
  return csvResponse(`quotesign-quotes-${todayIso()}.csv`, toCsv(header, rows));
}
