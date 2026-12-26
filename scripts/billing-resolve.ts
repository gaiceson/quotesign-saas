/**
 * Operator tool for payments QuoteSign could not settle by itself (see README, "When a payment stays unsettled").
 *   npm run billing:resolve                                         list what is open
 *   npm run billing:resolve -- <subscription> over "<reason>"       it is over / not QuoteSign's (checked in Creem)
 *   npm run billing:resolve -- <subscription> owner <workspace> "<reason>"
 * Changes QuoteSign's records only, never anything at Creem.
 */
import { getDb } from '../src/lib/db';
import { openBillingItems, resolveSubscription, type Resolution } from '../src/lib/billing/operator';

// Next.js loads .env for the server; plain Node scripts have to do it themselves.
try {
  process.loadEnvFile('.env');
} catch {
  /* no .env file: rely on the real environment */
}

const [subscriptionId, kind, ...rest] = process.argv.slice(2);
const db = getDb();

if (!subscriptionId) {
  const open = openBillingItems(db);
  if (open.length === 0) console.log('Nothing is open.');
  for (const item of open) {
    console.log(
      [
        item.subscriptionId,
        `owner=${item.workspaceId ?? '-'}`,
        `state=${item.state ?? 'not on record'}`,
        `plan=${item.plan ?? '-'}`,
        `unresolved=${item.unresolved ?? '-'}`,
        `also-attributed-to=${item.disputedWorkspaceId ?? '-'}`,
        `named-by-notices=${item.namedWorkspaces.join(',') || '-'}`,
        `waiting-notices=${item.pendingEvents}`,
      ].join('  '),
    );
  }
  process.exit(0);
}

const resolution: Resolution | null = kind === 'over' ? { kind: 'over' } : kind === 'owner' && rest.length > 0 ? { kind: 'owner', workspaceId: rest.shift()! } : null;
if (!resolution) {
  console.error('Usage: npm run billing:resolve -- <subscription> over "<reason>" | <subscription> owner <workspace> "<reason>"');
  process.exit(1);
}
try {
  const done = resolveSubscription(db, subscriptionId, resolution, rest.join(' '));
  console.log(`Recorded. Workspaces noted: ${done.workspaces.join(', ') || 'none'}; notices closed: ${done.closedEvents}.`);
} catch (e) {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
}
