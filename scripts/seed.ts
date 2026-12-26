/**
 * Creates the first owner account + workspace (works even when ALLOW_SIGNUP=false).
 *   SEED_EMAIL=owner@example.com SEED_PASSWORD='a-strong-password' npm run db:seed
 * Add SEED_DEMO=1 to also create and send a sample quote.
 */
import { getDb } from '../src/lib/db';
import { isPlaceholder } from '../src/lib/env';
import { AppError } from '../src/lib/errors';
import { getWorkspace, signup } from '../src/lib/services/auth';
import { createQuote, getQuote, quoteLink } from '../src/lib/services/quotes';

// Next.js loads .env for the server; plain Node scripts have to do it themselves.
try {
  process.loadEnvFile('.env');
} catch {
  /* no .env file: rely on the real environment */
}

async function main() {
  const email = process.env.SEED_EMAIL ?? 'owner@example.com';
  const password = process.env.SEED_PASSWORD ?? '';
  if (password.length < 8 || isPlaceholder(password)) {
    console.error('Set SEED_PASSWORD to your own password (8+ characters, not the .env.example placeholder) before running db:seed.');
    process.exit(1);
  }
  const db = getDb();
  try {
    const { workspaceId } = await signup(
      db,
      {
        email,
        password,
        name: process.env.SEED_NAME ?? 'Workspace Owner',
        workspaceName: process.env.SEED_WORKSPACE ?? 'My Company',
        locale: process.env.SEED_LOCALE === 'ko' ? 'ko' : 'en',
      },
      { force: true },
    );
    console.log(`Created owner ${email}.`);

    if (process.env.SEED_DEMO === '1') {
      const workspace = getWorkspace(db, workspaceId)!;
      const quoteId = createQuote(
        db,
        workspace,
        { type: 'system', label: 'seed' },
        {
          title: 'Website redesign',
          clientName: 'Jordan Lee',
          clientCompany: 'Acme Inc.',
          currency: 'USD',
          taxRate: '10',
          terms: '50% due on signature, 50% on delivery.',
          items: [
            { kind: 'line', name: 'Discovery & UX', quantity: '1', unitPrice: '2400' },
            { kind: 'line', name: 'Design & development', quantity: '1', unitPrice: '9200' },
          ],
        },
        { send: true },
      );
      console.log(`Demo quote link: ${quoteLink(db, getQuote(db, workspaceId, quoteId)!)}`);
    }
  } catch (e) {
    if (e instanceof AppError && e.code === 'email_taken') {
      console.log(`Owner ${email} already exists; nothing to do.`);
      return;
    }
    throw e;
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
