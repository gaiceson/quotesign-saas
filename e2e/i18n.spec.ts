import { expect, test, type Browser, type Page } from '@playwright/test';

const LANGS = ['en', 'ko', 'ja', 'es'] as const;
type Lang = (typeof LANGS)[number];
type Texts = Record<Lang, string>;

const HERO: Texts = { en: 'Send the quote. Get the signature.', ko: '견적은 보내고, 서명은 바로 받으세요.', ja: '見積を送る。署名を受け取る。', es: 'Envía el presupuesto. Consigue la firma.' };
const LOGIN: Texts = { en: 'Log in to QuoteSign', ko: 'QuoteSign 로그인', ja: 'QuoteSignにログイン', es: 'Inicia sesión en QuoteSign' };
const SIGNUP: Texts = { en: 'Create your workspace', ko: '워크스페이스 만들기', ja: 'ワークスペースを作成', es: 'Crea tu espacio de trabajo' };
const OVERVIEW: Texts = { en: 'Overview', ko: '개요', ja: '概要', es: 'Resumen' };
const NEW_QUOTE: Texts = { en: 'New quote', ko: '새 견적서', ja: '新しい見積書', es: 'Nuevo presupuesto' };
const ACCEPT: Texts = { en: 'Accept & Sign', ko: '승인 및 서명', ja: '承認して署名', es: 'Aceptar y firmar' };
const CERTIFICATE: Texts = { en: 'Certificate of Acceptance', ko: '서명 완료 확인서', ja: '承認証明書', es: 'Certificado de aceptación' };
const LEGAL: Record<string, Texts> = {
  '/terms': { en: 'Terms of Service', ko: '이용약관', ja: '利用規約', es: 'Términos del servicio' },
  '/privacy': { en: 'Privacy Policy', ko: '개인정보처리방침', ja: 'プライバシーポリシー', es: 'Política de privacidad' },
  '/refund': { en: 'Refund Policy', ko: '환불정책', ja: '返金ポリシー', es: 'Política de reembolso' },
};
const COOKIE_LANGUAGES: Texts = { en: 'English, Korean, Japanese or Spanish', ko: '영어/한국어/일본어/스페인어', ja: '英語、韓国語、日本語、スペイン語', es: 'inglés, coreano, japonés o español' };

const h1 = (page: Page) => page.getByRole('heading', { level: 1 });
const choose = (page: Page, lang: Lang) => page.getByTestId('lang-select').selectOption(lang);

/** EN → KO → JA → ES with the header dropdown: the heading follows at once and the URL never changes. */
async function cycle(page: Page, heading: Texts): Promise<void> {
  const url = page.url();
  await expect(page.getByTestId('lang-select')).toHaveCount(1);
  for (const lang of LANGS) {
    await choose(page, lang);
    await expect(h1(page)).toHaveText(heading[lang]);
    await expect(page.locator('html')).toHaveAttribute('lang', lang);
    await expect(page.getByTestId('lang-select')).toHaveValue(lang);
    expect(page.url()).toBe(url);
  }
}

async function signup(page: Page): Promise<void> {
  await page.goto('/signup');
  await page.locator('#name').fill('Dana Kim');
  await page.locator('#workspaceName').fill('Haein Studio');
  await page.locator('#email').fill(`i18n-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}@example.com`);
  await page.locator('#password').fill('correct horse battery');
  await page.locator('form button.btn').click();
  await expect(page).toHaveURL(/\/dashboard$/);
}

async function sendQuote(page: Page): Promise<string> {
  await page.goto('/dashboard/quotes/new');
  await page.locator('#title').fill('Website redesign');
  await page.locator('#clientName').fill('Jordan Lee');
  const row = page.getByTestId('row-line').locator('input[type="text"]');
  await row.nth(0).fill('Design');
  await row.nth(3).fill('1234567.89');
  await page.locator('button[value="send"]').click();
  await expect(page).toHaveURL(/\?ok=sent$/);
  return page.getByTestId('magic-link').inputValue();
}

async function asClient(browser: Browser, link: string, options: Parameters<Browser['newContext']>[0] = {}): Promise<Page> {
  const page = await (await browser.newContext({ extraHTTPHeaders: { 'CF-Connecting-IP': '198.51.100.77' }, ...options })).newPage();
  await page.goto(link);
  return page;
}

test.describe('languages', () => {
  test('landing page: English by default, EN→KO→JA→ES, kept after a reload and on other pages', async ({ page }) => {
    await page.goto('/');
    await expect(page.locator('html')).toHaveAttribute('lang', 'en');
    await expect(h1(page)).toHaveText(HERO.en);

    for (const lang of LANGS) {
      await choose(page, lang);
      await expect(h1(page)).toHaveText(HERO[lang]);
      await expect(page).toHaveURL(/:\d+\/$/);
      await page.reload();
      await expect(h1(page)).toHaveText(HERO[lang]);
      await expect(page.locator('html')).toHaveAttribute('lang', lang);
      await expect(page.getByTestId('lang-select')).toHaveValue(lang);
      expect((await page.context().cookies()).find((c) => c.name === 'lang')?.value).toBe(lang);
      expect(await page.evaluate(() => localStorage.getItem('lang'))).toBe(lang);
      // Prices stay in dollars in every language.
      for (const [plan, price] of [['free', '$0'], ['pro', '$49'], ['business', '$99']] as const) await expect(page.locator(`[data-plan="${plan}"] .price`)).toContainText(price);
    }

    // Client-side navigation, and back again.
    await page.locator('header a[href="/login"]').click();
    await expect(h1(page)).toHaveText(LOGIN.es);
    await choose(page, 'ja');
    await expect(h1(page)).toHaveText(LOGIN.ja);
    await page.goBack();
    await expect(h1(page)).toHaveText(HERO.ja);
  });

  test('restores the choice from localStorage when the cookie is gone, and honours the former cookie', async ({ page, context }) => {
    await page.goto('/');
    await choose(page, 'ja');
    await expect(h1(page)).toHaveText(HERO.ja);
    await context.clearCookies();
    await page.goto('/login');
    await expect(h1(page)).toHaveText(LOGIN.ja);
    expect((await context.cookies()).find((c) => c.name === 'lang')?.value).toBe('ja');

    await page.evaluate(() => localStorage.clear());
    await context.clearCookies();
    await context.addCookies([{ name: 'qs_lang', value: 'ko', url: page.url() }]);
    await page.goto('/login');
    await expect(h1(page)).toHaveText(LOGIN.ko);
    await choose(page, 'es');
    await expect(h1(page)).toHaveText(LOGIN.es);
  });

  test('login, sign-up and dashboard switch in place without losing what was typed', async ({ page }) => {
    await page.goto('/login');
    await cycle(page, LOGIN);
    await page.goto('/signup');
    await page.locator('#name').fill('Dana Kim');
    await cycle(page, SIGNUP);
    await expect(page.locator('#name')).toHaveValue('Dana Kim');

    // Signed up in Spanish: emails exist only in English and Korean, so English is stored.
    await signup(page);
    await expect(h1(page)).toHaveText(OVERVIEW.es);
    await cycle(page, OVERVIEW);
    await page.goto('/dashboard/settings');
    await expect(page.getByTestId('language-form').locator('select')).toHaveValue('en');

    await page.goto('/dashboard/quotes/new');
    await expect(page.locator('#locale')).toHaveValue('en');
    await page.locator('#title').fill('Half-finished quote');
    await page.getByTestId('row-line').locator('input[type="text"]').nth(3).fill('250');
    await cycle(page, NEW_QUOTE);
    await expect(page.locator('#title')).toHaveValue('Half-finished quote');
    await expect(page.getByTestId('builder-total')).toHaveText('$250.00');
  });

  test('client quote and signature: switching keeps the drawn signature, which can then be submitted', async ({ page, browser }) => {
    await signup(page);
    const link = await sendQuote(page);
    const portal = await asClient(browser, link);
    const canvas = portal.getByTestId('signature-canvas');
    await expect(portal.getByTestId('lang-select')).toBeEnabled();
    await canvas.scrollIntoViewIfNeeded();
    const box = (await canvas.boundingBox())!;
    await portal.mouse.move(box.x + 30, box.y + 60);
    await portal.mouse.down();
    await portal.mouse.move(box.x + 200, box.y + 100, { steps: 5 });
    await portal.mouse.up();
    const drawing = await portal.getByTestId('signature-data').inputValue();
    expect(drawing).toContain('data:image/png');

    for (const lang of LANGS) {
      await choose(portal, lang);
      await expect(portal.getByTestId('accept-button')).toContainText(ACCEPT[lang]);
      await expect(portal.getByTestId('accept-button')).toContainText('$1,234,567.89');
      await expect(portal.locator('.portal')).toHaveAttribute('lang', lang);
    }
    await expect(portal.getByTestId('signature-data')).toHaveValue(drawing);
    expect(portal.url()).toBe(link);

    await portal.locator('input[name="consent"]').check();
    await portal.getByTestId('accept-button').click();
    await expect(portal).toHaveURL(/\/certificate\?ok=signed$/);
    await expect(h1(portal)).toHaveText(CERTIFICATE.es);
    await expect(portal.getByTestId('cert-signature')).toHaveAttribute('data-kind', 'drawn');
    await cycle(portal, CERTIFICATE);
  });

  test('legal pages follow the language, including the title and the cookie notice', async ({ page }) => {
    await page.goto('/');
    for (const [path, titles] of Object.entries(LEGAL)) {
      await page.goto(path);
      await cycle(page, titles);
      await expect(page).toHaveTitle(`${titles.es} · QuoteSign`);
      await page.reload();
      await expect(h1(page)).toHaveText(titles.es);
      await choose(page, 'en');
      await expect(h1(page)).toHaveText(titles.en);
    }
    await page.goto('/privacy');
    for (const lang of LANGS) {
      await choose(page, lang);
      await expect(page.locator('article')).toContainText(COOKIE_LANGUAGES[lang]);
    }
  });
});

test.describe('mobile (375px)', () => {
  test.use({ viewport: { width: 375, height: 740 } });

  test('no horizontal overflow and a reachable dropdown on every screen in every language', async ({ page, browser }) => {
    test.setTimeout(120_000);
    /** Opens each path in each language and checks the page width and the position of the dropdown. */
    const check = async (p: Page, paths: string[]) => {
      for (const lang of LANGS) {
        await p.context().addCookies([{ name: 'lang', value: lang, url: new URL('/', page.url()).href }]);
        for (const path of paths) {
          await p.goto(path);
          await expect(p.locator('html')).toHaveAttribute('lang', lang);
          const m = await p.evaluate(() => {
            const r = document.querySelector('[data-testid="lang-select"]')!.getBoundingClientRect();
            return { overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth, top: r.top, right: innerWidth - r.right, left: r.left };
          });
          const where = `${lang} ${path}`;
          expect.soft(m.overflow, `overflow: ${where}`).toBe(0);
          expect.soft(m.top, `top: ${where}`).toBeLessThan(80);
          expect.soft(m.left, `left: ${where}`).toBeGreaterThan(187);
          expect.soft(m.right, `right: ${where}`).toBeGreaterThanOrEqual(0);
        }
      }
    };

    await page.goto('/');
    await check(page, ['/', '/login', '/signup', '/terms', '/privacy', '/refund']);
    await signup(page);
    const link = await sendQuote(page);
    const detail = page.url().split('?')[0]!;
    await check(page, ['/dashboard', '/dashboard/quotes', '/dashboard/quotes/new', detail, `${detail}/edit`, '/dashboard/audit', '/dashboard/billing', '/dashboard/settings', '/dashboard/guide']);

    const portal = await asClient(browser, link, { viewport: { width: 375, height: 740 } });
    await check(portal, [link]);
    await portal.locator('input[name="signatureKind"][value="typed"]').check();
    await portal.locator('#typedSignature').fill('Jordan Lee');
    await portal.locator('input[name="consent"]').check();
    await portal.getByTestId('accept-button').click();
    await expect(portal).toHaveURL(/\/certificate\?ok=signed$/);
    await check(portal, [`${link}/certificate`]);
  });
});
