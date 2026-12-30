import { expect, test, type Page } from '@playwright/test';
import en from '../locales/en.json' with { type: 'json' };
import es from '../locales/es.json' with { type: 'json' };
import ja from '../locales/ja.json' with { type: 'json' };
import ko from '../locales/ko.json' with { type: 'json' };

// Its own address, so that these sign-ups do not use up the per-IP allowance of the other specs.
test.use({ extraHTTPHeaders: { 'CF-Connecting-IP': '198.51.100.92' } });

const DICTS = { en, ko, ja, es };
const LANGS = ['en', 'ko', 'ja', 'es'] as const;
const overflow = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);

async function signup(page: Page): Promise<void> {
  await page.goto('/signup');
  await page.locator('#name').fill('Dana Kim');
  await page.locator('#workspaceName').fill('Haein Studio');
  await page.locator('#email').fill(`guide-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}@example.com`);
  await page.locator('#password').fill('correct horse battery');
  await page.locator('form button.btn').click();
  await expect(page).toHaveURL(/\/dashboard$/);
}

test('support menu, contact dialog and guide in every language', async ({ page }) => {
  await signup(page);
  const support = page.getByTestId('support-nav');
  await support.locator('a[href="/dashboard/guide"]').click();
  await expect(page).toHaveURL(/\/dashboard\/guide$/);

  for (const lang of LANGS) {
    const d = DICTS[lang];
    await page.getByTestId('lang-select').selectOption(lang);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText(d.guide.title);
    await expect(support.locator('> a, .side-legal a')).toHaveText([d.nav.guide, d.footer.terms, d.footer.privacy, d.footer.refund]);
    await expect(page.getByTestId('guide-glossary').locator('dt')).toHaveText(d.guide.glossary.map((g) => g.term));
    await expect(page.getByTestId('guide-checklist').locator('li strong')).toHaveText(d.guide.checklist.map((s) => s.title));
    await expect(page.getByTestId('guide-preview')).toContainText(d.guide.previewBody);
    await expect(page.locator('.sheet ul')).toHaveCSS('padding-left', '0px');
    await expect(page.getByTestId('guide-faq').locator('summary')).toHaveText(d.guide.faq.map((f) => f.q));

    await support.getByTestId('contact-button').click();
    const dialog = page.locator('dialog[open]');
    await expect(dialog).toContainText(d.contact.title);
    await expect(dialog.getByRole('link')).toHaveAttribute('href', 'mailto:support@aiautodeck.com');
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
  }

  // An answer opens on click, and the second contact button works too.
  const answer = page.getByTestId('guide-faq').locator('details').first();
  await expect(answer.locator('p')).toBeHidden();
  await answer.locator('summary').click();
  await expect(answer.locator('p')).toBeVisible();
  await page.getByTestId('guide-faq').getByTestId('contact-button').click();
  await page.locator('dialog[open]').getByRole('button', { name: es.contact.close }).click();
  await expect(page.locator('dialog[open]')).toHaveCount(0);
});

test('"?" shows three tips for the current page and leads to the guide', async ({ page }) => {
  await signup(page);
  const panel = page.getByTestId('help-panel');
  for (const width of [1280, 375]) {
    await page.setViewportSize({ width, height: 740 });
    for (const [path, topic] of [['/dashboard', 'overview'], ['/dashboard/quotes', 'quotes'], ['/dashboard/quotes/new', 'quoteNew'], ['/dashboard/audit', 'audit'], ['/dashboard/billing', 'billing'], ['/dashboard/settings', 'settings']] as const) {
      await page.goto(path);
      await expect(panel).toBeHidden();
      await page.getByTestId('help-button').click();
      await expect(panel.locator('li')).toHaveText(en.help.tips[topic]);
      const box = (await panel.boundingBox())!;
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(width);
      expect(await overflow(page)).toBe(0);
    }
  }
  await page.keyboard.press('Escape');
  await expect(panel).toBeHidden();
  await page.getByTestId('help-button').click();
  await page.getByTestId('help-guide-link').click();
  await expect(page).toHaveURL(/\/dashboard\/guide$/);
  await expect(panel).toBeHidden();
});

test('the checklist ticks what is done, its buttons lead on, and the client page can be previewed', async ({ page }) => {
  await signup(page);
  const done = () => page.locator('[data-testid^="guide-step-"]').evaluateAll((els) => els.map((el) => (el as HTMLElement).dataset.done));
  await page.goto('/dashboard/guide');
  expect(await done()).toEqual(['true', 'false', 'false', 'false']);
  for (const [i, path] of ['/dashboard/settings', '/dashboard/quotes/new', '/dashboard/quotes', '/dashboard/quotes?status=accepted'].entries()) {
    await page.getByTestId(`guide-step-${i + 1}`).getByRole('link').click();
    await page.waitForURL(`**${path}`);
    await page.goto('/dashboard/guide');
  }

  await page.getByTestId('guide-sample').click();
  await expect(page).toHaveURL(/\?ok=sample$/);
  await page.goto('/dashboard/guide');
  expect(await done()).toEqual(['true', 'true', 'true', 'false']);
  await page.getByTestId('guide-preview-link').click();
  await expect(page.getByTestId('preview-notice')).toBeVisible();
});
