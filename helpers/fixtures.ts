import { test as base, expect, type Page, type TestInfo } from '@playwright/test';
import { config } from './env';
import { PageDiagnostics } from './diagnostics';
import { CartPage } from './pages/cart-page';
import { CheckoutPage } from './pages/checkout-page';
import { ProductPage } from './pages/product-page';

export interface MonitorFixtures {
  /** Diagnostics wired to the page for the whole test, auto-attached on finish. */
  diagnostics: PageDiagnostics;
  productPage: ProductPage;
  cartPage: CartPage;
  checkoutPage: CheckoutPage;
}

/**
 * The monitoring test harness.
 *
 * Every test gets a page with diagnostics already attached, so a failure always
 * ships the console log, the failed requests and the final URL alongside the
 * trace and screenshot Playwright captures.
 */
export const test = base.extend<MonitorFixtures>({
  /**
   * Installs a Largest Contentful Paint observer before any navigation.
   *
   * LCP entries are not returned by `performance.getEntriesByType` — they are
   * only delivered to a `PerformanceObserver`, and only if one is registered
   * with `buffered: true` before the paint happens. Registering it as an init
   * script is the only way to capture LCP for the *first* navigation, which is
   * the one that matters.
   */
  page: async ({ page }, use) => {
    await page.addInitScript(() => {
      const store = window as Window & { __monitorLcp?: number };
      store.__monitorLcp = 0;
      try {
        new PerformanceObserver((list) => {
          for (const entry of list.getEntries()) {
            store.__monitorLcp = Math.max(store.__monitorLcp ?? 0, entry.startTime);
          }
        }).observe({ type: 'largest-contentful-paint', buffered: true });
      } catch {
        /* Browsers without LCP support simply report no value. */
      }
    });
    await use(page);
  },

  diagnostics: async ({ page }, use, testInfo) => {
    const diagnostics = new PageDiagnostics(page, config.baseUrl);
    await use(diagnostics);

    /* Evidence is attached unconditionally — a passing run's log is useful too. */
    await diagnostics.attachTo(testInfo);
    await testInfo.attach('final-url.txt', {
      body: page.url(),
      contentType: 'text/plain',
    });
    diagnostics.dispose();
  },

  productPage: async ({ page }, use) => {
    await use(new ProductPage(page));
  },

  cartPage: async ({ page }, use) => {
    await use(new CartPage(page));
  },

  checkoutPage: async ({ page }, use) => {
    await use(new CheckoutPage(page));
  },
});

export { expect };

/**
 * Captures a labelled screenshot into the report.
 *
 * Playwright already screenshots on failure; this is for the intermediate
 * states (cart, filled checkout) that make a failure diagnosable after the fact.
 */
export async function captureScreenshot(
  page: Page,
  testInfo: TestInfo,
  label: string,
): Promise<void> {
  const body = await page.screenshot({ fullPage: false }).catch(() => null);
  if (!body) return;
  await testInfo.attach(`${label}.png`, { body, contentType: 'image/png' });
}
