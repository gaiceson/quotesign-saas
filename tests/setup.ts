import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Every test file gets its own throwaway upload directory and a deterministic environment.
process.env.UPLOAD_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'quotesign-test-'));
process.env.APP_URL = 'https://quotesign.test';
process.env.APP_SECRET = 'test-secret-test-secret-test-secret-0123456789';
process.env.EMAIL_DRIVER = 'log';
process.env.ALLOW_SIGNUP = 'true';
for (const k of ['BILLING_PROVIDER', 'CREEM_API_KEY', 'CREEM_WEBHOOK_SECRET', 'CREEM_PRODUCT_PRO', 'CREEM_PRODUCT_BUSINESS', 'CREEM_API_BASE', 'BILLING_PORTAL_URL', 'CRON_SECRET', ...['GOOGLE', 'MICROSOFT', 'GITHUB', 'KAKAO'].flatMap((p) => [`${p}_CLIENT_ID`, `${p}_CLIENT_SECRET`]), 'MICROSOFT_TENANT_ID']) {
  delete process.env[k];
}
