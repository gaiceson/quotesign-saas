import { expect, test, type Page } from '@playwright/test';

// Its own address, so that these sign-ups do not use up the per-IP allowance of the other specs.
test.use({ extraHTTPHeaders: { 'CF-Connecting-IP': '198.51.100.90' } });

const LANGS = ['en', 'ko', 'ja', 'es'] as const;
const INTRO = {
  en: 'Create a quote, send it to your client as a magic link, and see at a glance whether they have opened it and signed it.',
  ko: '견적서를 만들어 고객에게 매직 링크로 보내면, 고객 열람 여부와 전자서명을 한눈에 추적할 수 있습니다.',
  ja: '見積書を作成してお客様にマジックリンクで送ると、閲覧状況と電子署名をひと目で確認できます。',
  es: 'Crea un presupuesto, envíalo a tu cliente con un enlace mágico y comprueba de un vistazo si lo ha abierto y firmado.',
};
const CREATE = { en: '+ Create your first quote', ko: '+ 첫 견적서 만들기', ja: '+ 最初の見積書を作成', es: '+ Crear el primer presupuesto' };
const SAMPLE = { en: 'Try a sample quote', ko: '샘플 견적서로 체험해 보기', ja: 'サンプル見積書で試す', es: 'Probar con un ejemplo' };
const ACTIVITY = { en: 'Activity', ko: '활동 기록', ja: 'アクティビティ', es: 'Actividad' };

async function signup(page: Page): Promise<void> {
  await page.goto('/signup');
  await page.locator('#name').fill('Dana Kim');
  await page.locator('#workspaceName').fill('Haein Studio');
  await page.locator('#email').fill(`start-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}@example.com`);
  await page.locator('#password').fill('correct horse battery');
  await page.locator('form button.btn').click();
  await expect(page).toHaveURL(/\/dashboard$/);
}

test('an empty dashboard explains the service first, in every language and at every width', async ({ page }) => {
  await signup(page);
  const top = async (id: string) => (await page.getByTestId(id).boundingBox())!.y;
  for (const lang of LANGS) {
    await page.getByTestId('lang-select').selectOption(lang);
    await expect(page.locator('html')).toHaveAttribute('lang', lang);
    const card = page.getByTestId('onboarding');
    await expect(card).toContainText(INTRO[lang]);
    await expect(page.getByTestId('onboarding-create')).toHaveText(CREATE[lang]);
    await expect(page.getByTestId('onboarding-sample')).toHaveText(SAMPLE[lang]);
    await expect(page.locator('.side nav a[href="/dashboard/audit"]')).toHaveText(ACTIVITY[lang]);
    for (const width of [1280, 768, 375]) {
      await page.setViewportSize({ width, height: 800 });
      expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), `${lang} ${width}`).toBe(0);
    }
  }

  // The empty numbers are folded away below the card.
  await expect(page.getByTestId('stat-active')).toBeHidden();
  expect(await top('empty-summary')).toBeGreaterThan(await top('onboarding'));
  await page.getByTestId('empty-summary').locator('> summary').click();
  await expect(page.getByTestId('stat-active')).toHaveText('0');
  await expect(page.getByTestId('count-draft')).toBeVisible();

  for (const [step, path] of [[1, '/dashboard/quotes/new'], [2, '/dashboard/quotes'], [3, '/dashboard/audit']] as const) {
    await page.goto('/dashboard');
    await page.getByTestId(`onboarding-step-${step}`).click();
    await expect(page).toHaveURL(new RegExp(`${path}$`));
  }
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(ACTIVITY.es);
});

test('the sample quote opens in one click and can be viewed and signed as the client', async ({ page, browser }) => {
  await signup(page);
  await page.getByTestId('onboarding-sample').click();
  await expect(page).toHaveURL(/\/dashboard\/quotes\/[\w-]{22}\?ok=sample$/);
  await expect(page.getByTestId('flash-ok')).toContainText('This is your sample quote.');
  await expect(page.locator('h1')).toContainText('[Sample] Website redesign');
  await expect(page.getByTestId('quote-total')).toHaveText('$15,400.00');
  const detail = page.url().split('?')[0]!;
  const link = await page.getByTestId('magic-link').inputValue();

  await page.getByTestId('preview-link').click();
  await expect(page.getByTestId('preview-notice')).toBeVisible();

  const client = await (await browser.newContext({ extraHTTPHeaders: { 'CF-Connecting-IP': '198.51.100.91' } })).newPage();
  await client.goto(link);
  await client.locator('input[name="signatureKind"][value="typed"]').check();
  await client.locator('#typedSignature').fill('Jordan Lee');
  await client.locator('input[name="consent"]').check();
  await client.getByTestId('accept-button').click();
  await expect(client).toHaveURL(/\/certificate\?ok=signed$/);

  await page.goto(detail);
  await expect(page.getByTestId('view-count')).toHaveText('1');
  await expect(page.getByTestId('signed-by')).toContainText('Jordan Lee');

  // With a quote in the list, the usual overview is back.
  await page.goto('/dashboard');
  await expect(page.getByTestId('onboarding')).toHaveCount(0);
  await expect(page.getByTestId('stat-accepted')).toHaveText('1');
  await expect(page.getByTestId('recent-row')).toHaveCount(1);
});
