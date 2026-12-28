import { expect, test, type Page } from '@playwright/test';

const LANGS = ['en', 'ko', 'ja', 'es'] as const;
type Lang = (typeof LANGS)[number];
const ORDER = { default: ['google', 'microsoft', 'github', 'kakao'], ko: ['kakao', 'google', 'microsoft', 'github'] };
const LABELS: Record<Lang, Record<string, string>> = {
  en: { google: 'Continue with Google', microsoft: 'Continue with Microsoft', github: 'Continue with GitHub', kakao: 'Login with Kakao' },
  ko: { google: 'Google로 계속하기', microsoft: 'Microsoft로 계속하기', github: 'GitHub로 계속하기', kakao: '카카오 로그인' },
  ja: { google: 'Googleで続ける', microsoft: 'Microsoftで続ける', github: 'GitHubで続ける', kakao: 'カカオでログイン' },
  es: { google: 'Continuar con Google', microsoft: 'Continuar con Microsoft', github: 'Continuar con GitHub', kakao: 'Iniciar sesión con Kakao' },
};
/** [name, workspace, email, new password, password] */
const PLACEHOLDERS: Record<Lang, [string, string, string, string, string]> = {
  en: ['Jane Smith', 'Acme Studio', 'name@company.com', 'At least 8 characters', 'Enter your password'],
  ko: ['홍길동', '(주)오토덱', 'name@company.com', '8자 이상 입력', '비밀번호 입력'],
  ja: ['山田 太郎', '株式会社サンプル', 'name@company.com', '8文字以上で入力', 'パスワードを入力'],
  es: ['María García', 'Estudio Ejemplo, S. L.', 'name@company.com', 'Mínimo 8 caracteres', 'Introduce tu contraseña'],
};

const use = (page: Page, lang: Lang) => page.context().addCookies([{ name: 'lang', value: lang, url: 'http://localhost:3912/' }]);
const overflow = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
const unique = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;

/** Follows the button to the provider and comes back as `person`, the way the provider would send the browser. */
async function socialLogin(page: Page, provider: string, person: { id: string; email: string; name: string }): Promise<void> {
  const href = (await page.locator(`[data-provider="${provider}"]`).getAttribute('href'))!;
  const res = await page.context().request.get(href, { maxRedirects: 0 });
  expect(res.status()).toBe(303);
  const to = new URL(res.headers()['location']!);
  const back = new URL(to.searchParams.get('redirect_uri')!);
  back.searchParams.set('code', Buffer.from(JSON.stringify(person)).toString('base64url'));
  back.searchParams.set('state', to.searchParams.get('state')!);
  await page.goto(back.href);
}

test.describe('social login', () => {
  test('buttons above the form and placeholders in every language, desktop and 375px', async ({ page }) => {
    for (const width of [1280, 375]) {
      await page.setViewportSize({ width, height: 800 });
      for (const lang of LANGS) {
        await use(page, lang);
        for (const path of ['/login', '/signup']) {
          await page.goto(path);
          const buttons = page.getByTestId('social-login').locator('[data-provider]');
          const order = lang === 'ko' ? ORDER.ko : ORDER.default;
          await expect(buttons).toHaveText(order.map((p) => LABELS[lang][p]!));
          expect((await buttons.last().boundingBox())!.y).toBeLessThan((await page.locator('#email').boundingBox())!.y);
          expect(await overflow(page), `${lang} ${path} ${width}`).toBe(0);

          const [name, workspace, email, fresh, password] = PLACEHOLDERS[lang];
          await expect(page.locator('#email')).toHaveAttribute('placeholder', email);
          await expect(page.locator('#password')).toHaveAttribute('placeholder', path === '/signup' ? fresh : password);
          if (path === '/signup') {
            await expect(page.locator('#name')).toHaveAttribute('placeholder', name);
            await expect(page.locator('#workspaceName')).toHaveAttribute('placeholder', workspace);
          }
        }
      }
    }
    await expect(page.locator('[data-provider="kakao"]')).toHaveCSS('background-color', 'rgb(254, 229, 0)');
  });

  test('first login creates the account; a chosen plan leads to the billing page', async ({ page }) => {
    await page.goto('/');
    await page.locator('[data-plan="pro"] a').click();
    await expect(page).toHaveURL(/\/signup\?plan=pro$/);
    const person = { id: unique(), email: `social-${unique()}@example.com`, name: 'Dana Kim' };
    await socialLogin(page, 'google', person);
    await expect(page).toHaveURL(/\/dashboard\/billing\?plan=pro$/);
    await expect(page.getByTestId('workspace-name')).toHaveText('Dana Kim');
    await expect(page.locator('[data-plan="pro"]')).toHaveClass(/plan-chosen/);
    expect((await page.context().cookies()).find((c) => c.name === 'qs_session')).toMatchObject({ httpOnly: true, sameSite: 'Lax' });

    await page.locator('.side .bottom button').click();
    await expect(page).toHaveURL(/\/login$/);
    await socialLogin(page, 'google', person);
    await expect(page).toHaveURL(/\/dashboard$/);
  });

  test('an existing email account is connected after one password login', async ({ page }) => {
    const email = `linked-${unique()}@example.com`;
    await page.goto('/signup');
    await page.locator('#name').fill('Dana Kim');
    await page.locator('#workspaceName').fill('Haein Studio');
    await page.locator('#email').fill(email);
    await page.locator('#password').fill('correct horse battery');
    await page.locator('form button.btn').click();
    await expect(page).toHaveURL(/\/dashboard$/);
    await page.locator('.side .bottom button').click();
    await expect(page).toHaveURL(/\/login$/);

    const person = { id: unique(), email, name: 'Dana' };
    await socialLogin(page, 'microsoft', person);
    await expect(page).toHaveURL(/\/login$/);
    await expect(page.getByTestId('link-notice')).toContainText(`An account for ${email} already exists`);
    await expect(page.locator('#email')).toHaveValue(email);
    await page.locator('#password').fill('correct horse battery');
    await page.locator('form button.btn').click();
    await expect(page).toHaveURL(/\/dashboard$/);

    await page.locator('.side .bottom button').click();
    await expect(page.getByTestId('social-login')).toBeVisible();
    await expect(page.getByTestId('link-notice')).toHaveCount(0);
    await socialLogin(page, 'microsoft', person);
    await expect(page.getByTestId('workspace-name')).toHaveText('Haein Studio');
  });

  test('a callback without the matching state is refused with a message', async ({ page }) => {
    await page.goto('/api/auth/oauth/github/callback?code=abc&state=forged');
    await expect(page).toHaveURL(/\/login\?error=oauth_failed$/);
    await expect(page.getByTestId('flash-error')).toHaveText('We could not complete the login. Please try again.');
  });
});

test('the sample quote on the landing page is level', async ({ page }) => {
  for (const width of [1280, 375]) {
    await page.setViewportSize({ width, height: 800 });
    await page.goto('/');
    await expect(page.locator('.sheet')).toHaveCSS('transform', 'none');
    expect(await overflow(page)).toBe(0);
  }
});
