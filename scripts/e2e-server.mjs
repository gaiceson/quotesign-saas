// Starts `next start` against a clean, isolated E2E data directory, next to a stand-in for Creem's API.
import { createServer } from 'node:http';
import { rmSync, mkdirSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';

rmSync('.data/e2e', { recursive: true, force: true });
mkdirSync('.data/e2e', { recursive: true });

// The stand-in knows every subscription named `sub_<plan>_<anything>` as an active one for that plan's
// product, paid for a month. Everything else Creem could be asked (creating a checkout, …) fails, so the
// suite also sees how the app behaves when Creem is of no help.
const creem = createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://creem.invalid');
  const match = /^sub_(pro|business)_/.exec(url.searchParams.get('subscription_id') ?? '');
  if (req.method === 'GET' && url.pathname === '/v1/subscriptions' && match) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        id: url.searchParams.get('subscription_id'),
        object: 'subscription',
        status: 'active',
        product: { id: `prod_e2e_${match[1]}`, object: 'product' },
        current_period_end_date: new Date(Date.now() + 30 * 86_400_000).toISOString(),
      }),
    );
    return;
  }
  res.writeHead(req.method === 'GET' ? 404 : 503, { 'content-type': 'application/json' });
  res.end('{}');
});
creem.listen(Number(new URL(process.env.CREEM_API_BASE ?? 'http://127.0.0.1:3913').port), '127.0.0.1');

const nextBin = createRequire(import.meta.url).resolve('next/dist/bin/next');
const child = spawn(process.execPath, [nextBin, 'start', '-p', process.env.PORT ?? '3100'], {
  stdio: 'inherit',
  env: { ...process.env, NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --import=${new URL('./e2e-oauth.mjs', import.meta.url).href}` },
});
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => child.kill(sig));
child.on('exit', (code) => {
  creem.close();
  process.exit(code ?? 0);
});
