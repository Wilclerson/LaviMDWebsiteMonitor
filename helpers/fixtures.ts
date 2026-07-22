import { test as base, expect, type Page, type TestInfo } from '@playwright/test';
import { reportRunOutcome } from './alerting';
import { PageDiagnostics } from './diagnostics';
import { config } from './env';
import { MonitorContext } from './monitor-context';
import { CartPage } from './pages/cart-page';
import { CheckoutPage } from './pages/checkout-page';
import { ProductPage } from './pages/product-page';

export interface MonitorFixtures {
  /** Diagnostics wired to the page for the whole test. */
  diagnostics: PageDiagnostics;
  /** Run metadata that ends up in the alert payload. */
  monitor: MonitorContext;
  productPage: ProductPage;
  cartPage: CartPage;
  checkoutPage: CheckoutPage;
}

/**
 * The monitoring test harness.
 *
 * Every test gets a page with diagnostics attached and a run context that
 * accumulates the failed step, the product under test and the performance
 * metrics. On completion the two are combined into the alert payload, so a
 * failing monitor always ships its own evidence without the spec having to
 * remember to do anything.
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

  monitor: async ({ page: _page }, use, testInfo) => {
    /* `titlePath[1]` is the describe block — i.e. the monitor's name. */
    const context = new MonitorContext(testInfo.titlePath[1] ?? testInfo.title);
    context.device = testInfo.project.name;
    await use(context);
  },

  /*
   * Ordered after `monitor` so this fixture tears down *first*, which is what
   * lets the alert payload see the final test status.
   */
  diagnostics: async ({ page, monitor }, use, testInfo) => {
    const diagnostics = new PageDiagnostics(page, config.baseUrl);
    await use(diagnostics);
    await reportRunOutcome(page, testInfo, monitor, diagnostics);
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
 * Playwright screenshots on failure; this is for the intermediate states (cart,
 * filled checkout) that make a failure diagnosable after the fact.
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
