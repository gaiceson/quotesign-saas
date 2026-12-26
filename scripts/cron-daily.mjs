// Daily maintenance trigger for the crontab. Run it with the app's own .env so the secret is read
// exactly as the app reads it (quotes, CRLF and all):
//   15 3 * * * cd /srv/quotesign && node --env-file=.env scripts/cron-daily.mjs
const secret = (process.env.CRON_SECRET ?? '').trim();
const port = (process.env.PORT ?? '3902').trim();
if (!secret || secret.startsWith('replace-with-')) {
  console.error('CRON_SECRET is not set; nothing was run.');
  process.exit(1);
}
try {
  const res = await fetch(`http://127.0.0.1:${port}/api/cron/daily`, { method: 'POST', headers: { Authorization: `Bearer ${secret}` }, signal: AbortSignal.timeout(10 * 60 * 1000) });
  const body = await res.text();
  if (!res.ok) {
    console.error(`Daily maintenance failed: HTTP ${res.status} ${body}`);
    process.exit(1);
  }
  console.log(body);
} catch (e) {
  console.error('Daily maintenance could not reach the app:', e);
  process.exit(1);
}
