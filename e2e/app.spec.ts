import { createHmac } from 'node:crypto';
import { expect, test, type APIRequestContext, type Browser, type Page } from '@playwright/test';

const PASSWORD = 'correct horse battery';
const CLIENT_IP = '198.51.100.24';
// Must match playwright.config.ts.
const WEBHOOK_SECRET = 'e2e-placeholder-webhook-secret';
const PRODUCTS = { pro: 'prod_e2e_pro', business: 'prod_e2e_business' } as const;

let seq = 0;
const unique = () => `${Date.now().toString(36)}${++seq}`;

async function signup(page: Page, workspaceName = 'Haein Studio'): Promise<string> {
  const email = `owner-${unique()}@example.com`;
  await page.goto('/signup');
  await page.getByLabel('Your name').fill('Dana Kim');
  await page.getByLabel('Company / workspace name').fill(workspaceName);
  await page.getByLabel('Work email').fill(email);
  await page.getByLabel('Password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Create workspace' }).click();
  await expect(page).toHaveURL(/\/dashboard$/);
  return email;
}

interface Row {
  name: string;
  qty?: string;
  price: string;
  preselected?: boolean;
}

interface QuoteSpec {
  title?: string;
  lines?: Row[];
  addons?: Row[];
  tax?: string;
  email?: string;
  send?: boolean;
}

async function fillRows(page: Page, kind: 'line' | 'addon', rows: Row[], addLabel: string): Promise<void> {
  const section = page.getByTestId(`rows-${kind}`);
  for (const [i, row] of rows.entries()) {
    if ((await section.getByTestId(`row-${kind}`).count()) <= i) await page.getByRole('button', { name: addLabel }).click();
    const n = i + 1;
    await section.getByLabel(`Item ${n}`, { exact: true }).fill(row.name);
    await section.getByLabel(`Qty ${n}`, { exact: true }).fill(row.qty ?? '1');
    await section.getByLabel(`Unit price ${n}`, { exact: true }).fill(row.price);
    if (row.preselected) await section.getByTestId(`row-${kind}`).nth(i).getByLabel('Pre-selected').check();
  }
}

async function fillQuote(page: Page, spec: QuoteSpec): Promise<void> {
  await page.goto('/dashboard/quotes/new');
  await page.getByLabel('Quote title').fill(spec.title ?? 'Website redesign');
  await page.getByLabel('Client contact name').fill('Jordan Lee');
  await page.getByLabel('Client company (optional)').fill('Acme Inc.');
  await page.getByLabel('Client email (optional)').fill(spec.email ?? 'jordan@acme.example');
  await fillRows(page, 'line', spec.lines ?? [{ name: 'Design', price: '1000' }, { name: 'Development', qty: '2', price: '250' }], '+ Add line item');
  if (spec.addons) await fillRows(page, 'addon', spec.addons, '+ Add optional add-on');
  await page.getByLabel('Tax rate (%)').fill(spec.tax ?? '10');
  await page.getByLabel('Terms & notes').fill('50% due on signature.');
}

/** Builds a quote in the UI. Returns the client magic link when it was sent. */
async function createQuote(page: Page, spec: QuoteSpec = {}): Promise<string> {
  const send = spec.send ?? true;
  await fillQuote(page, spec);
  await page.getByRole('button', { name: send ? 'Save & send' : 'Save draft' }).click();
  await expect(page).toHaveURL(new RegExp(`/dashboard/quotes/[\\w-]{22}\\?ok=${send ? 'sent' : 'created'}$`));
  return send ? page.getByTestId('magic-link').inputValue() : '';
}

/** A browser context with no session cookie, arriving through Cloudflare: what the client sees. */
async function asClient(browser: Browser, link: string, ip = CLIENT_IP): Promise<Page> {
  const page = await (await browser.newContext({ extraHTTPHeaders: { 'CF-Connecting-IP': ip } })).newPage();
  await page.goto(link);
  return page;
}

async function drawSignature(page: Page): Promise<void> {
  const canvas = page.getByTestId('signature-canvas');
  await canvas.scrollIntoViewIfNeeded();
  const box = (await canvas.boundingBox())!;
  await page.mouse.move(box.x + 30, box.y + box.height / 2);
  await page.mouse.down();
  for (const [dx, dy] of [[70, -30], [110, 25], [160, -20], [220, 30], [280, -10]] as const) await page.mouse.move(box.x + dx, box.y + box.height / 2 + dy, { steps: 4 });
  await page.mouse.up();
}

/** Delivers a signed Creem `checkout.completed` webhook that moves the workspace to a paid plan. */
async function upgrade(page: Page, request: APIRequestContext, plan: keyof typeof PRODUCTS): Promise<void> {
  await page.goto('/dashboard');
  const workspaceId = (await page.getByTestId('workspace-name').getAttribute('data-workspace-id'))!;
  const id = unique();
  const metadata = { workspace_id: workspaceId, plan_tier: plan };
  const body = JSON.stringify({
    id: `evt_e2e_${id}`,
    eventType: 'checkout.completed',
    created_at: Date.now(),
    object: {
      id: `ch_${id}`,
      object: 'checkout',
      status: 'completed',
      product: { id: PRODUCTS[plan], object: 'product' },
      customer: { id: `cust_${id}`, object: 'customer', email: 'owner@example.com' },
      subscription: { id: `sub_${plan}_${id}`, object: 'subscription', product: PRODUCTS[plan], metadata },
      metadata,
    },
  });
  const signature = createHmac('sha256', WEBHOOK_SECRET).update(body).digest('hex');
  const res = await request.post('/api/webhooks/billing', { data: body, headers: { 'content-type': 'application/json', 'creem-signature': signature } });
  expect(res.status()).toBe(200);
  await page.reload();
  await expect(page.getByTestId('plan-badge')).toHaveText(plan === 'pro' ? 'Pro' : 'Business');
}

test.describe('public pages', () => {
  for (const [path, title] of [
    ['/terms', 'Terms of Service'],
    ['/privacy', 'Privacy Policy'],
    ['/refund', 'Refund Policy'],
  ] as const) {
    test(`${path} returns 200 without login and shows the business details`, async ({ page, request }) => {
      const res = await request.get(path, { maxRedirects: 0 });
      expect(res.status()).toBe(200);

      await page.goto(path);
      await expect(page.getByRole('heading', { level: 1, name: title })).toBeVisible();
      const body = page.locator('article');
      await expect(body).toContainText('해인링크 (HAEIN LINK)');
      await expect(body).toContainText('손동현 (Donghyun Son)');
      await expect(body).toContainText('253-46-00451');
      await expect(body).toContainText('서울특별시 구로구 가마산로 280, 14층 1404호 (08302)');
      await expect(body).toContainText('gaiceson@gmail.com');
    });
  }

  test('footer links to all three legal pages', async ({ page }) => {
    await page.goto('/');
    const footer = page.locator('footer.site-footer');
    await expect(footer.getByRole('link', { name: 'Terms of Service' })).toHaveAttribute('href', '/terms');
    await expect(footer.getByRole('link', { name: 'Privacy Policy' })).toHaveAttribute('href', '/privacy');
    await expect(footer.getByRole('link', { name: 'Refund Policy' })).toHaveAttribute('href', '/refund');
    await expect(footer).toContainText('253-46-00451');
  });

  test('landing page is English by default and switches to Korean with the EN/KO toggle', async ({ page }) => {
    await page.goto('/');
    await expect(page.locator('html')).toHaveAttribute('lang', 'en');
    await expect(page.getByRole('heading', { level: 1 })).toContainText('Send the quote. Get the signature.');
    await expect(page.locator('[data-plan="pro"]')).toContainText('$49');
    await expect(page.locator('[data-plan="business"]')).toContainText('$99');

    await page.getByRole('link', { name: 'KO', exact: true }).click();
    await expect(page.locator('html')).toHaveAttribute('lang', 'ko');
    await expect(page.getByRole('heading', { level: 1 })).toContainText('견적은 보내고, 서명은 바로 받으세요.');

    // The choice persists across pages, including legal pages.
    await page.goto('/refund');
    await expect(page.getByRole('heading', { level: 1, name: '환불정책' })).toBeVisible();
    await page.getByRole('link', { name: 'EN', exact: true }).click();
    await expect(page).toHaveURL(/\/refund$/);
    await expect(page.getByRole('heading', { level: 1, name: 'Refund Policy' })).toBeVisible();
  });

  test('header navigation button text stays readable against its background', async ({ page }) => {
    await page.goto('/');
    const cta = page.locator('header .nav a.btn');
    await expect(cta).toHaveText('Start free');
    const css = await cta.evaluate((el) => {
      const s = getComputedStyle(el);
      return { color: s.color, background: s.backgroundColor, plainLink: getComputedStyle(el.parentElement!.querySelector('a:not(.btn)')!).color };
    });
    expect(css.color).toBe('rgb(255, 255, 255)');
    expect(css.color).not.toBe(css.background);
    // `.nav a` must not override the button's own text colour.
    expect(css.color).not.toBe(css.plainLink);
  });

  test('health check and security headers', async ({ request }) => {
    const health = await request.get('/api/health');
    expect(await health.json()).toEqual({ ok: true });
    const home = await request.get('/');
    expect(home.headers()['x-frame-options']).toBe('DENY');
    expect(home.headers()['x-content-type-options']).toBe('nosniff');
  });
});

test.describe('authentication', () => {
  test('dashboard requires login; wrong password is rejected; logout ends the session', async ({ page }) => {
    await page.goto('/dashboard');
    await expect(page).toHaveURL(/\/login$/);

    const email = await signup(page);
    await expect(page.getByTestId('workspace-name')).toHaveText('Haein Studio');
    await expect(page.getByTestId('plan-badge')).toHaveText('Free');
    const cookie = (await page.context().cookies()).find((c) => c.name === 'qs_session');
    expect(cookie?.httpOnly).toBe(true);
    expect(cookie?.sameSite).toBe('Lax');

    await page.getByRole('button', { name: 'Log out' }).click();
    await expect(page).toHaveURL(/\/login$/);
    await page.goto('/dashboard/quotes');
    await expect(page).toHaveURL(/\/login$/);

    await page.getByLabel('Work email').fill(email);
    await page.getByLabel('Password').fill('wrong password');
    await page.getByRole('button', { name: 'Log in' }).click();
    await expect(page.getByTestId('flash-error')).toHaveText('Incorrect email or password.');

    await page.getByLabel('Work email').fill(email);
    await page.getByLabel('Password').fill(PASSWORD);
    await page.getByRole('button', { name: 'Log in' }).click();
    await expect(page).toHaveURL(/\/dashboard$/);

    // Errors follow the selected language.
    await page.getByRole('button', { name: 'Log out' }).click();
    await page.goto('/api/lang?l=ko&next=/signup');
    await page.getByLabel('이름', { exact: true }).fill('김다나');
    await page.getByLabel('회사 / 워크스페이스 이름').fill('해인스튜디오');
    await page.getByLabel('업무용 이메일').fill(email);
    await page.getByLabel('비밀번호').fill(PASSWORD);
    await page.getByRole('button', { name: '워크스페이스 만들기' }).click();
    await expect(page.getByTestId('flash-error')).toHaveText('이미 가입된 이메일입니다.');
  });
});

test.describe('quote flow', () => {
  test('build → send → client views → draws a signature → certificate, with tracking and audit trail', async ({ page, browser }) => {
    await signup(page);

    // The builder recalculates the total while typing; add-ons are a Business feature.
    await fillQuote(page, {});
    await expect(page.getByTestId('builder-total')).toHaveText('$1,650.00');
    await expect(page.getByTestId('addons-locked')).toBeVisible();
    await page.getByRole('button', { name: 'Save & send' }).click();
    await expect(page).toHaveURL(/\/dashboard\/quotes\/[\w-]{22}\?ok=sent$/);
    await expect(page.getByTestId('flash-ok')).toContainText('Quote sent');
    await expect(page.getByTestId('quote-status')).toHaveText('Sent');
    await expect(page.getByTestId('first-viewed')).toHaveText('Not opened yet');
    await expect(page.getByTestId('view-count')).toHaveText('0');
    const detailUrl = page.url().split('?')[0]!;
    const link = await page.getByTestId('magic-link').inputValue();
    expect(link).toMatch(/\/q\/[\w-]{22}\.[\w-]{43}$/);

    // The sender previews without being counted and cannot sign their own quote.
    await page.getByTestId('preview-link').click();
    await expect(page.getByTestId('preview-notice')).toBeVisible();
    await expect(page.getByTestId('total')).toHaveText('$1,650.00');
    await expect(page.getByTestId('accept-button')).toHaveCount(0);
    await page.goto(detailUrl);
    await expect(page.getByTestId('view-count')).toHaveText('0');

    // ── Client: no login ──
    const portal = await asClient(browser, link);
    await expect(portal.getByRole('heading', { level: 1, name: 'Website redesign' })).toBeVisible();
    await expect(portal.getByTestId('portal-org')).toHaveText('Haein Studio');
    await expect(portal.getByTestId('quote-number')).toHaveText('Q-0001');
    await expect(portal.getByTestId('client-name')).toHaveText('Jordan Lee · Acme Inc.');
    await expect(portal.getByTestId('line-item')).toHaveCount(2);
    await expect(portal.getByTestId('subtotal')).toHaveText('$1,500.00');
    await expect(portal.getByTestId('tax')).toHaveText('$150.00');
    await expect(portal.getByTestId('total')).toHaveText('$1,650.00');
    await expect(portal.getByTestId('terms')).toHaveText('50% due on signature.');
    await expect(portal.getByTestId('addons')).toHaveCount(0);
    expect((await portal.request.get(link)).headers()['cache-control']).toContain('no-store');

    // The first view is tracked with its time.
    await page.reload();
    await expect(page.getByTestId('quote-status')).toHaveText('Viewed');
    await expect(page.getByTestId('view-count')).toHaveText('1');
    await expect(page.getByTestId('first-viewed')).toContainText('UTC');

    // Signing needs an actual signature.
    await portal.getByLabel('Job title (optional)').fill('COO');
    await portal.getByRole('checkbox', { name: /I have reviewed this quote/ }).check();
    await portal.getByTestId('accept-button').click();
    await expect(portal.getByTestId('sign-error')).toHaveText('Please draw or type your signature.');
    await expect(portal).toHaveURL(link);

    await drawSignature(portal);
    await expect(portal.getByTestId('sign-error')).toHaveCount(0);
    expect(await portal.getByTestId('signature-data').inputValue()).toMatch(/^data:image\/png;base64,/);
    await expect(portal.getByTestId('accept-button')).toContainText('Accept & Sign · $1,650.00');

    // A form on another website cannot sign on the client's behalf.
    const forged = await portal.request.post(link.replace('/q/', '/api/q/') + '/sign', {
      headers: { 'Sec-Fetch-Site': 'cross-site', Origin: 'https://evil.example' },
      form: { revision: '1', signerName: 'Mallory', signatureKind: 'typed', typedSignature: 'Mallory', consent: 'on' },
      maxRedirects: 0,
    });
    expect(forged.status()).toBe(403);
    // Neither can a script that does not say where it comes from.
    const scripted = await portal.request.post(link.replace('/q/', '/api/q/') + '/sign', {
      form: { revision: '1', signerName: 'Mallory', signatureKind: 'typed', typedSignature: 'Mallory', consent: 'on' },
      maxRedirects: 0,
    });
    expect(scripted.status()).toBe(403);

    await portal.getByTestId('accept-button').click();

    // ── Signed certificate ──
    await expect(portal).toHaveURL(/\/q\/[\w.-]+\/certificate\?ok=signed$/);
    await expect(portal.getByTestId('flash-ok')).toContainText('Signed. Thank you!');
    await expect(portal.getByRole('heading', { level: 1, name: 'Certificate of Acceptance' })).toBeVisible();
    await expect(portal.getByTestId('cert-item')).toHaveCount(2);
    await expect(portal.getByTestId('cert-total')).toHaveText('$1,650.00');
    await expect(portal.getByTestId('cert-signer')).toHaveText('Jordan Lee');
    await expect(portal.getByTestId('cert-ip')).toHaveText(CLIENT_IP);
    await expect(portal.getByTestId('cert-signed-at')).toHaveText(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    await expect(portal.getByTestId('cert-integrity')).toHaveAttribute('data-intact', 'true');
    await expect(portal.getByTestId('cert-signature')).toHaveAttribute('data-kind', 'drawn');
    await expect(portal.getByTestId('cert-signature').locator('img')).toHaveAttribute('src', /^data:image\/png;base64,/);
    // The stored signature is a picture the browser can actually draw.
    expect(await portal.getByTestId('cert-signature').locator('img').evaluate((img: HTMLImageElement) => img.decode().then(() => img.naturalWidth))).toBeGreaterThan(100);
    await expect(portal.getByTestId('print-button')).toBeVisible();
    const hash = (await portal.getByTestId('cert-hash').textContent())!.trim();
    expect(hash).toMatch(/^[0-9a-f]{64}$/);

    // The quote is now read-only and cannot be signed twice.
    await portal.goto(link);
    await expect(portal.getByTestId('accepted-notice')).toBeVisible();
    await expect(portal.getByTestId('accept-button')).toHaveCount(0);
    await expect(portal.getByTestId('revision-box')).toHaveCount(0);
    const again = await portal.request.post(link.replace('/q/', '/api/q/') + '/sign', {
      headers: { 'Sec-Fetch-Site': 'same-origin' },
      form: { revision: '1', signerName: 'Mallory', signatureKind: 'typed', typedSignature: 'Mallory', consent: 'on' },
      maxRedirects: 0,
    });
    expect(again.status()).toBe(303);
    expect(again.headers()['location']).toContain('error=already_accepted');

    // ── Sender: status, signature record and audit trail ──
    await page.reload();
    await expect(page.getByTestId('quote-status')).toHaveText('Accepted');
    await expect(page.getByTestId('signed-by')).toHaveText('Jordan Lee, COO');
    await expect(page.getByTestId('doc-hash')).toHaveText(hash);
    await expect(page.getByTestId('signature-card')).toContainText(CLIENT_IP);
    await expect(page.getByTestId('certificate-link')).toBeVisible();
    await expect(page.locator('[data-testid="activity-row"][data-action="quote.viewed"]')).toContainText(CLIENT_IP);
    await expect(page.locator('[data-testid="activity-row"][data-action="quote.accepted"]')).toContainText('Jordan Lee, COO');
    await expect(page.getByRole('link', { name: 'Edit quote' })).toHaveCount(0);
    const quoteUrl = page.url().split('?')[0]!;

    await page.goto('/dashboard/audit');
    const accepted = page.locator('[data-testid="audit-row"][data-action="quote.accepted"]');
    await expect(accepted).toContainText(`sha256:${hash}`);
    await expect(accepted).toContainText(CLIENT_IP);

    await expect(page.locator('[data-action="quote.viewed"]')).toHaveCount(1);
    await expect(page.locator('[data-action="quote.sent"]')).toHaveCount(1);

    await page.goto('/dashboard/quotes?status=accepted');
    await expect(page.getByTestId('quote-row')).toHaveCount(1);
    await expect(page.getByTestId('quote-row')).toHaveAttribute('data-status', 'accepted');
    await page.goto('/dashboard');
    await expect(page.getByTestId('stat-accepted')).toHaveText('1');
    await expect(page.getByTestId('accepted-value')).toHaveText('$1,650.00');

    // ── The seller keeps the certificate, even after archiving the quote ──
    await page.goto(quoteUrl);
    await page.getByTestId('certificate-link').click();
    await expect(page).toHaveURL(/\/dashboard\/quotes\/[\w-]+\/certificate$/);
    await expect(page.getByTestId('cert-hash')).toHaveText(hash);
    await expect(page.getByTestId('cert-integrity')).toHaveAttribute('data-intact', 'true');
    const sellerCertificate = page.url();
    await page.goBack();
    await page.getByRole('button', { name: 'Archive' }).click();
    await expect(page.getByTestId('flash-ok')).toContainText('Quote archived');
    await expect((await asClient(browser, link)).getByTestId('portal-invalid')).toBeVisible();
    expect((await portal.request.get(`${link}/certificate`)).status()).toBe(404);
    await page.getByTestId('certificate-link').click();
    await expect(page).toHaveURL(sellerCertificate);
    await expect(page.getByTestId('cert-signer')).toHaveText('Jordan Lee');
    // Another workspace cannot open it.
    const stranger = await (await browser.newContext()).newPage();
    await signup(stranger);
    expect((await stranger.request.get(sellerCertificate)).status()).toBe(404);
    await stranger.context().close();
  });

  test('Business: client toggles optional add-ons, the total updates live, and the choice is signed', async ({ page, browser, request }) => {
    await signup(page, 'Upsell Agency');
    await upgrade(page, request, 'business');

    const link = await createQuote(page, {
      title: 'Brand site',
      lines: [{ name: 'Design', price: '1000' }],
      addons: [
        { name: 'Monthly maintenance', price: '300', preselected: true },
        { name: 'Priority delivery', price: '500' },
      ],
    });
    // The quoted total counts only the pre-selected add-on: (1,000 + 300) × 1.10.
    await expect(page.getByTestId('quote-total')).toHaveText('$1,430.00');
    await expect(page.getByTestId('addon-tag')).toHaveCount(2);

    const portal = await asClient(browser, link);
    const addon = (name: string) => portal.getByTestId('addon').filter({ hasText: name });
    await expect(portal.getByTestId('addon')).toHaveCount(2);
    await expect(addon('Monthly maintenance')).toHaveAttribute('data-selected', 'true');
    await expect(addon('Priority delivery')).toHaveAttribute('data-selected', 'false');
    await expect(portal.getByTestId('total')).toHaveText('$1,430.00');

    await addon('Monthly maintenance').getByRole('checkbox').uncheck();
    await expect(portal.getByTestId('subtotal')).toHaveText('$1,000.00');
    await expect(portal.getByTestId('total')).toHaveText('$1,100.00');

    await addon('Priority delivery').getByRole('checkbox').check();
    await expect(portal.getByTestId('subtotal')).toHaveText('$1,500.00');
    await expect(portal.getByTestId('tax')).toHaveText('$150.00');
    await expect(portal.getByTestId('total')).toHaveText('$1,650.00');
    await expect(portal.getByTestId('accept-button')).toContainText('$1,650.00');

    // Typed signature this time.
    await portal.getByLabel('Type', { exact: true }).check();
    await portal.getByLabel('Type your name as your signature').fill('Jordan Lee');
    await portal.getByRole('checkbox', { name: /I have reviewed this quote/ }).check();
    await portal.getByTestId('accept-button').click();

    await expect(portal).toHaveURL(/\/certificate\?ok=signed$/);
    await expect(portal.getByTestId('cert-total')).toHaveText('$1,650.00');
    await expect(portal.getByTestId('cert-item')).toHaveCount(2);
    await expect(portal.locator('[data-testid="cert-item"][data-kind="addon"]')).toContainText('Priority delivery');
    await expect(portal.getByTestId('cert-declined')).toContainText('Monthly maintenance');
    await expect(portal.getByTestId('cert-signature')).toHaveAttribute('data-kind', 'typed');
    await expect(portal.getByTestId('cert-signature')).toContainText('Jordan Lee');
    await expect(portal.getByTestId('cert-integrity')).toHaveAttribute('data-intact', 'true');

    // The certificate is available in Korean too.
    await portal.getByRole('link', { name: 'KO', exact: true }).click();
    await expect(portal.getByRole('heading', { level: 1, name: '서명 완료 확인서' })).toBeVisible();
    await expect(portal.getByTestId('cert-total')).toHaveText('$1,650.00');

    // The sender sees what the client chose.
    await page.reload();
    await expect(page.getByTestId('quote-status')).toHaveText('Accepted');
    await expect(page.getByTestId('quote-total')).toHaveText('$1,650.00');
    const tags = page.getByTestId('item-row');
    await expect(tags.filter({ hasText: 'Monthly maintenance' }).getByTestId('addon-tag')).toHaveAttribute('data-selected', 'false');
    await expect(tags.filter({ hasText: 'Priority delivery' }).getByTestId('addon-tag')).toHaveAttribute('data-selected', 'true');

    // Business exports: quotes CSV and audit log CSV.
    const csv = await page.request.get('/api/export/quotes');
    expect(csv.status()).toBe(200);
    expect(csv.headers()['content-type']).toContain('text/csv');
    const csvText = await csv.text();
    expect(csvText.replace(/^\uFEFF/, '').split(/\r?\n/)[0]).toBe('Number,Title,Status,Client,Company,Email,Currency,Total,Tax %,Valid until,Views,First viewed (UTC),Sent (UTC),Accepted (UTC),Created (UTC),Archived');
    expect(csvText).toContain('Q-0001,Brand site,accepted,Jordan Lee,Acme Inc.,jordan@acme.example,USD,1650.00');
    const audit = await page.request.get('/api/export/audit');
    expect(audit.status()).toBe(200);
    expect(await audit.text()).toContain('quote.accepted');
  });

  test('client requests a revision; the sender edits and re-sends; stale pages cannot sign', async ({ page, browser }) => {
    await signup(page);
    const link = await createQuote(page);
    const detailUrl = page.url().split('?')[0]!;

    const portal = await asClient(browser, link);
    await portal.getByTestId('revision-box').locator('summary').click();
    await portal.getByLabel('Your name (optional)').fill('Jordan');
    await portal.getByLabel('What should be changed?').fill('Can we split the payment in three?');
    await portal.getByRole('button', { name: 'Request Revision' }).click();
    await expect(portal.getByTestId('flash-ok')).toHaveText('Your revision request was sent to the sender.');
    await expect(portal.getByTestId('revision-notice')).toContainText('Can we split the payment in three?');
    await expect(portal.getByTestId('status-badge')).toHaveText('Revision Requested');
    await expect(portal.getByTestId('accept-button')).toHaveCount(0);

    // The portal follows the EN/KO toggle.
    await portal.getByRole('link', { name: 'KO', exact: true }).click();
    await expect(portal.getByTestId('status-badge')).toHaveText('수정 요청');
    await portal.getByRole('link', { name: 'EN', exact: true }).click();

    // Sender sees the request, edits the quote and sends it again.
    await page.goto(detailUrl);
    await expect(page.getByTestId('quote-status')).toHaveText('Revision Requested');
    await expect(page.getByTestId('revision-request')).toContainText('Can we split the payment in three?');
    await expect(page.getByTestId('revision-request')).toContainText(CLIENT_IP);
    await page.getByRole('link', { name: 'Edit quote' }).click();
    await expect(page.getByLabel('Quote title')).toHaveValue('Website redesign');
    await page.getByTestId('rows-line').getByLabel('Unit price 1', { exact: true }).fill('2000');
    await expect(page.getByTestId('builder-total')).toHaveText('$2,750.00');
    await page.getByRole('button', { name: 'Save & send' }).click();
    await expect(page).toHaveURL(/\?ok=sent$/);
    await expect(page.getByTestId('quote-status')).toHaveText('Sent');
    // Editing keeps the same client link.
    await expect(page.getByTestId('magic-link')).toHaveValue(link);

    // A form from the previous revision is refused…
    const stale = await portal.request.post(link.replace('/q/', '/api/q/') + '/sign', {
      headers: { 'Sec-Fetch-Site': 'same-origin' },
      form: { revision: '1', signerName: 'Jordan Lee', signatureKind: 'typed', typedSignature: 'Jordan Lee', consent: 'on' },
      maxRedirects: 0,
    });
    expect(stale.headers()['location']).toContain('error=quote_changed');

    // …while the refreshed page shows the new price and can be signed.
    await portal.goto(link);
    await expect(portal.getByTestId('total')).toHaveText('$2,750.00');
    await portal.getByLabel('Type', { exact: true }).check();
    await portal.getByLabel('Type your name as your signature').fill('Jordan Lee');
    await portal.getByRole('checkbox', { name: /I have reviewed this quote/ }).check();
    await portal.getByTestId('accept-button').click();
    await expect(portal).toHaveURL(/\/certificate\?ok=signed$/);
    await expect(portal.getByTestId('cert-total')).toHaveText('$2,750.00');
  });

  test('forged, draft, regenerated and archived links show the inactive-link page (404)', async ({ page, browser }) => {
    await signup(page);

    // A draft has no working client link, but its owner can preview it.
    await createQuote(page, { send: false });
    await expect(page.getByTestId('quote-status')).toHaveText('Draft');
    await expect(page.getByTestId('magic-link')).toHaveCount(0);
    const previewPath = (await page.getByTestId('preview-link').getAttribute('href'))!;
    await page.goto(previewPath);
    await expect(page.getByTestId('preview-notice')).toContainText('Draft preview');
    const anonymous = await asClient(browser, previewPath);
    await expect(anonymous.getByTestId('portal-invalid')).toContainText('This link is not active');
    expect((await anonymous.request.get(previewPath)).status()).toBe(404);

    const link = await createQuote(page, { title: 'Second quote' });
    const forged = link.slice(0, -4) + (link.endsWith('AAAA') ? 'BBBB' : 'AAAA');
    await expect((await asClient(browser, forged)).getByTestId('portal-invalid')).toBeVisible();
    expect((await anonymous.request.get(forged)).status()).toBe(404);
    expect((await anonymous.request.get(`${link}/certificate`)).status()).toBe(404);

    // Regenerating revokes the old link and issues a working new one.
    await page.getByRole('button', { name: 'Regenerate link' }).click();
    await expect(page.getByTestId('flash-ok')).toContainText('A new link was generated');
    const fresh = await page.getByTestId('magic-link').inputValue();
    expect(fresh).not.toBe(link);
    await expect((await asClient(browser, link)).getByTestId('portal-invalid')).toBeVisible();
    await expect((await asClient(browser, fresh)).getByTestId('accept-button')).toBeVisible();

    // Re-addressing a sent quote to someone else also replaces the link: the first client can no longer open it.
    const detailUrl = page.url().split('?')[0]!;
    await page.getByRole('link', { name: 'Edit quote' }).click();
    await page.getByLabel('Client contact name').fill('Blake Roe');
    await page.getByLabel('Client email (optional)').fill('blake@other.example');
    await page.getByRole('button', { name: 'Save changes' }).click();
    await expect(page.getByTestId('flash-ok')).toContainText('a new link was issued');
    await page.goto(detailUrl);
    const readdressed = await page.getByTestId('magic-link').inputValue();
    expect(readdressed).not.toBe(fresh);
    await expect(page.getByTestId('quote-status')).toHaveText('Sent');
    await expect((await asClient(browser, fresh)).getByTestId('portal-invalid')).toBeVisible();
    await expect((await asClient(browser, readdressed)).getByTestId('accept-button')).toBeVisible();
    await page.goto(detailUrl);

    // Archiving disables it entirely.
    await page.getByRole('button', { name: 'Archive' }).click();
    await expect(page.getByTestId('flash-ok')).toContainText('Quote archived');
    await expect(page.getByTestId('link-disabled')).toBeVisible();
    await expect((await asClient(browser, readdressed)).getByTestId('portal-invalid')).toBeVisible();

    // The language of notification emails is an account setting, changed by a form and not by the EN/KO toggle.
    await page.goto('/dashboard/settings');
    await expect(page.getByLabel('Notification language')).toHaveValue('en');
    await page.getByRole('link', { name: 'KO', exact: true }).click();
    // Checked while the interface is Korean: the toggle has not touched the stored setting.
    await page.goto('/dashboard/settings');
    await expect(page.locator('html')).toHaveAttribute('lang', 'ko');
    await expect(page.getByTestId('language-form').locator('select')).toHaveValue('en');
    await page.getByRole('link', { name: 'EN', exact: true }).click();
    await page.goto('/dashboard/settings');
    await expect(page.getByLabel('Notification language')).toHaveValue('en');
    await page.getByLabel('Notification language').selectOption('ko');
    await page.getByTestId('language-form').getByRole('button').click();
    await expect(page.getByTestId('flash-ok')).toContainText('Notification language saved.');
    await expect(page.getByLabel('Notification language')).toHaveValue('ko');
  });
});

test.describe('multi-tenant isolation', () => {
  test('another workspace cannot open, edit or list a quote', async ({ page, browser }) => {
    await signup(page, 'Tenant A');
    await createQuote(page);
    const quotePath = new URL(page.url()).pathname;

    const intruder = await (await browser.newContext()).newPage();
    await signup(intruder, 'Tenant B');
    expect((await intruder.goto(quotePath))?.status()).toBe(404);
    expect((await intruder.goto(`${quotePath}/edit`))?.status()).toBe(404);
    await intruder.goto('/dashboard/quotes');
    await expect(intruder.getByTestId('quote-row')).toHaveCount(0);
    await expect(intruder.getByTestId('quote-usage')).toContainText('0 / 3');
    await intruder.goto('/dashboard/audit');
    await expect(intruder.locator('[data-action^="quote."]')).toHaveCount(0);

    // Tenant A is unaffected.
    await page.goto('/dashboard/quotes');
    await expect(page.getByTestId('quote-row')).toHaveCount(1);
  });
});

test.describe('plans and billing', () => {
  test('Free plan limits, gated features, the billing page and a Pro upgrade', async ({ page, request }) => {
    await signup(page);

    for (const title of ['One', 'Two', 'Three']) await createQuote(page, { title, send: false });
    await page.goto('/dashboard/quotes');
    await expect(page.getByTestId('quote-usage')).toContainText('3 / 3');
    await expect(page.getByTestId('quote-row')).toHaveCount(3);

    // The fourth is refused, and the builder keeps what was typed.
    await fillQuote(page, { title: 'Four' });
    await page.getByRole('button', { name: 'Save draft' }).click();
    await expect(page.getByTestId('flash-error')).toContainText('active quote limit');
    await expect(page.getByLabel('Quote title')).toHaveValue('Four');
    await expect(page.getByTestId('builder-total')).toHaveText('$1,650.00');
    await page.goto('/dashboard/quotes');
    await expect(page.getByTestId('quote-row')).toHaveCount(3);

    // Pro / Business features are locked on Free, in the UI and on the API.
    await expect(page.getByTestId('quotes-export-locked')).toBeVisible();
    expect((await page.request.get('/api/export/quotes')).status()).toBe(403);
    await page.goto('/dashboard/audit');
    await expect(page.getByTestId('audit-export-locked')).toBeVisible();
    expect((await page.request.get('/api/export/audit')).status()).toBe(403);
    await page.goto('/dashboard/settings');
    await expect(page.getByTestId('branding-locked')).toBeVisible();
    expect((await request.get('/api/export/quotes')).status()).toBe(401);
    expect((await request.get('/api/export/audit')).status()).toBe(401);

    // Billing page: current plan, upgrade buttons, customer portal and legal links.
    await page.goto('/dashboard/billing');
    await expect(page.getByTestId('current-plan')).toHaveText('Free');
    await expect(page.getByTestId('billing-portal')).toHaveAttribute('href', 'https://www.creem.io/my-orders/login');
    const legal = page.getByTestId('billing-legal');
    await expect(legal.getByRole('link', { name: 'Terms of Service' })).toHaveAttribute('href', '/terms');
    await expect(legal.getByRole('link', { name: 'Privacy Policy' })).toHaveAttribute('href', '/privacy');
    await expect(legal.getByRole('link', { name: 'Refund Policy' })).toHaveAttribute('href', '/refund');
    await expect(page.getByRole('button', { name: 'Upgrade to Business' })).toBeEnabled();

    // Creem cannot create a checkout in E2E: that must fail gracefully, not crash.
    await page.getByRole('button', { name: 'Upgrade to Pro' }).click();
    await expect(page.getByTestId('flash-error')).toHaveText('We could not start the checkout. Please try again in a moment.');
    await expect(page.getByTestId('current-plan')).toHaveText('Free');

    // A verified Creem webhook upgrades the workspace: more quotes, CSV export and branding unlock.
    await upgrade(page, request, 'pro');
    await page.goto('/dashboard/billing');
    await expect(page.getByTestId('current-plan')).toHaveText('Pro');
    await createQuote(page, { title: 'Four', send: false });
    await page.goto('/dashboard/quotes');
    await expect(page.getByTestId('quote-usage')).toContainText('4 / 50');
    await expect(page.getByTestId('quotes-export')).toBeVisible();
    expect((await page.request.get('/api/export/quotes')).status()).toBe(200);
    // Audit export and add-ons remain Business-only.
    expect((await page.request.get('/api/export/audit')).status()).toBe(403);
    await page.goto('/dashboard/quotes/new');
    await expect(page.getByTestId('addons-locked')).toBeVisible();
    await page.goto('/dashboard/settings');
    await expect(page.getByTestId('branding-form')).toBeVisible();

    // An upgrade of the running subscription that Creem does not confirm (the stand-in answers 503): the
    // page says it is being confirmed and does not offer to send it again; whom to write to is always there.
    await page.goto('/dashboard/billing');
    await expect(page.getByTestId('pending-upgrade')).toHaveCount(0);
    await expect(page.getByTestId('billing-help').getByRole('link')).toHaveAttribute('href', /^mailto:/);
    await page.getByRole('button', { name: 'Upgrade to Business' }).click();
    await expect(page.getByTestId('flash-error')).toBeVisible();
    await expect(page.getByTestId('current-plan')).toHaveText('Pro');
    await expect(page.getByTestId('pending-upgrade')).toContainText('Your upgrade is being confirmed');
    await expect(page.getByTestId('pending-upgrade')).toContainText('Business');
    await expect(page.getByRole('button', { name: 'Upgrade to Business' })).toBeDisabled();

    // A second subscription is paid for the same workspace: it runs on the higher plan, nothing is
    // cancelled behind the customer's back, and the billing page says that two are being charged.
    await page.goto('/dashboard/billing');
    await expect(page.getByTestId('duplicate-subscriptions')).toHaveCount(0);
    await upgrade(page, request, 'business');
    await page.goto('/dashboard/billing');
    await expect(page.getByTestId('current-plan')).toHaveText('Business');
    const duplicates = page.getByTestId('duplicate-subscriptions');
    await expect(duplicates).toContainText('You are paying for more than one subscription');
    await expect(duplicates.getByRole('listitem')).toHaveCount(1);
    await expect(duplicates.getByRole('listitem')).toContainText('Pro');
    await page.goto('/dashboard/audit');
    await expect(page.getByText(/also paying for sub_pro_\S+ \(pro\) while running on subscription sub_business_/)).toBeVisible();
  });

  test('billing webhook rejects unsigned and wrongly signed requests', async ({ request }) => {
    const body = JSON.stringify({ id: 'evt_e2e', eventType: 'checkout.completed', object: {} });
    expect((await request.post('/api/webhooks/billing', { data: body, headers: { 'content-type': 'application/json' } })).status()).toBe(401);
    expect((await request.post('/api/webhooks/billing', { data: body, headers: { 'content-type': 'application/json', 'creem-signature': 'f'.repeat(64) } })).status()).toBe(401);
  });
});
