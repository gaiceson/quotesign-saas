import { getAuth } from '@/lib/auth/current';
import { csvResponse, toCsv } from '@/lib/csv';
import { todayIso } from '@/lib/dates';
import { getDb } from '@/lib/db';
import { limitsFor } from '@/lib/plans';
import { listQuotes, quotesCsvRows } from '@/lib/services/quotes';

export const dynamic = 'force-dynamic';

/** CSV export of every quote in the workspace, archived ones included (Pro and Business). */
export async function GET() {
  const auth = await getAuth();
  if (!auth) return new Response('Unauthorized', { status: 401 });
  if (!limitsFor(auth.workspace).csvExport) return new Response('Upgrade required', { status: 403 });
  const db = getDb();
  const { header, rows } = quotesCsvRows([...listQuotes(db, auth.workspace.id, 'all'), ...listQuotes(db, auth.workspace.id, 'archived')]);
  return csvResponse(`quotesign-quotes-${todayIso()}.csv`, toCsv(header, rows));
}
