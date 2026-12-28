import { defineConfig, devices } from '@playwright/test';

const PORT = Number(process.env.E2E_PORT ?? 3912);
const baseURL = `http://localhost:${PORT}`;

export default defineConfig({
  testDir: './e2e',
  timeout: 60_000,
  fullyParallel: false,
  workers: 1,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [['list'], ['html', { open: 'never' }]] : 'list',
  use: { baseURL, trace: 'retain-on-failure' },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  webServer: {
    // Requires `npm run build` first. The script resets an isolated E2E database, then runs `next start`.
    command: 'node scripts/e2e-server.mjs',
    url: `${baseURL}/api/health`,
    reuseExistingServer: false,
    timeout: 120_000,
    env: {
      PORT: String(PORT),
      APP_URL: baseURL,
      APP_SECRET: 'e2e-secret-e2e-secret-e2e-secret-e2e!',
      DATABASE_URL: 'file:./.data/e2e/quotesign.db',
      STORAGE_DRIVER: 'local',
      UPLOAD_DIR: './.data/e2e/uploads',
      ALLOW_SIGNUP: 'true',
      BILLING_PROVIDER: 'creem',
      // A local stand-in (scripts/e2e-server.mjs) that knows subscriptions but cannot create checkouts:
      // E2E verifies both a plan granted by webhook and a checkout failure handled gracefully.
      CREEM_API_KEY: 'e2e-placeholder-api-key',
      CREEM_API_BASE: `http://127.0.0.1:${PORT + 1}`,
      CREEM_WEBHOOK_SECRET: 'e2e-placeholder-webhook-secret',
      CREEM_PRODUCT_PRO: 'prod_e2e_pro',
      CREEM_PRODUCT_BUSINESS: 'prod_e2e_business',
      BILLING_PORTAL_URL: 'https://www.creem.io/my-orders/login',
      EMAIL_DRIVER: 'log',
      // Social login against the stand-in of scripts/e2e-oauth.mjs.
      ...Object.fromEntries(['GOOGLE', 'MICROSOFT', 'GITHUB', 'KAKAO'].flatMap((p) => [[`${p}_CLIENT_ID`, 'e2e-placeholder-id'], [`${p}_CLIENT_SECRET`, 'e2e-placeholder-secret']])),
    },
  },
});
