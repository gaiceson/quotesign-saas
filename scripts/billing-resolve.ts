/**
 * Operator tool for payments QuoteSign could not settle by itself (see README, "When a payment stays unsettled").
 *   npm run billing:resolve                                         list what is open
 *   npm run billing:resolve -- <subscription>                       what is on record about it, and earlier decisions
 *   npm run billing:resolve -- <subscription> over "<reason>"       it is over / not QuoteSign's (checked in Creem)
 *   npm run billing:resolve -- <subscription> owner <workspace> "<reason>"
 * Changes QuoteSign's records only, never anything at Creem. The reason is kept for operators and never shown to customers.
 */
import { getDb } from '../src/lib/db';
import { getSubscription } from '../src/lib/billing/entitlement';
import { crowdedWorkspaces, openBillingItems, resolutionsOf, resolveSubscription, type OpenBillingItem, type Resolution } from '../src/lib/billing/operator';

// Next.js loads .env for the server; plain Node scripts have to do it themselves.
try {
  process.loadEnvFile('.env');
} catch {
  /* no .env file: rely on the real environment */
}

const [subscriptionId, kind, ...rest] = process.argv.slice(2);
const db = getDb();

const line = (item: OpenBillingItem) =>
  [
    item.subscriptionId,
    `owner=${item.workspaceId ?? '-'}`,
    `state=${item.state ?? 'not on record'}`,
    `plan=${item.plan ?? '-'}`,
    `unresolved=${item.unresolved ?? '-'}`,
    `also-attributed-to=${item.disputedWorkspaceId ?? '-'}`,
    `named-by-notices=${item.namedWorkspaces.join(',') || '-'}`,
    `waiting-notices=${item.pendingEvents}`,
  ].join('  ');

if (!subscriptionId) {
  const open = openBillingItems(db);
  const crowded = crowdedWorkspaces(db);
  if (open.length === 0 && crowded.length === 0) console.log('Nothing is open.');
  for (const item of open) console.log(line(item));
  for (const workspace of crowded) {
    console.log(`workspace ${workspace.workspaceId} has ${workspace.subscriptions.length} open subscriptions, more than a purchase checks; close the ones that are over in Creem:`);
    for (const sub of workspace.subscriptions) console.log(`  ${sub.id}  state=${sub.state ?? 'not on record'}`);
  }
  process.exit(0);
}

if (!kind) {
  const sub = getSubscription(db, subscriptionId);
  console.log(sub ? JSON.stringify(sub, null, 2) : 'No subscription row on record.');
  for (const item of openBillingItems(db).filter((i) => i.subscriptionId === subscriptionId)) console.log(line(item));
  for (const r of resolutionsOf(db, subscriptionId)) console.log(`${new Date(r.created_at).toISOString()}  ${r.action}${r.workspace_id ? ` ${r.workspace_id}` : ''}  ${r.reason}`);
  process.exit(0);
}

const resolution: Resolution | null = kind === 'over' ? { kind: 'over' } : kind === 'owner' && rest.length > 0 ? { kind: 'owner', workspaceId: rest.shift()! } : null;
if (!resolution) {
  console.error('Usage: npm run billing:resolve -- <subscription> [over "<reason>" | owner <workspace> "<reason>"]');
  process.exit(1);
}
try {
  const done = resolveSubscription(db, subscriptionId, resolution, rest.join(' '));
  console.log(`Recorded. Workspaces noted: ${done.workspaces.join(', ') || 'none'}; notices closed: ${done.closedEvents}.`);
} catch (e) {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
}
