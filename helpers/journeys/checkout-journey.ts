import type { Page, TestInfo } from '@playwright/test';
import { expect } from '@playwright/test';
import type { PageDiagnostics } from '../diagnostics';
import { captureScreenshot } from '../fixtures';
import type { MonitorContext } from '../monitor-context';
import { monitorStep } from '../monitor-context';
import { assertPageIsHealthy } from '../page-health';
import { CartPage } from '../pages/cart-page';
import { CheckoutPage, type OrderSummary } from '../pages/checkout-page';
import { ProductPage, type SelectedVariation } from '../pages/product-page';
import { recordMetrics } from '../performance';
import { pickProductUrl, productLabel } from '../products';

export interface CheckoutJourneyResult {
  productUrl: string;
  productName: string;
  variation: SelectedVariation;
  summary: OrderSummary;
  checkoutPage: CheckoutPage;
}

/**
 * Notices that are a permanent part of this checkout and must not be read as a
 * fault.
 */
export const EXPECTED_CHECKOUT_NOTICES = [/have a coupon/i];

export interface JourneyOptions {
  /** Overrides the rotating pool — used when a caller needs a fixed product. */
  productUrl?: string;
  captureScreenshots?: boolean;
}

/**
 * Walks product → cart → fully populated checkout and stops with Place Order
 * ready but unclicked.
 *
 * Shared by Monitor #1 (which stops here) and Monitor #2 (which continues into
 * the payment handoff), so both exercise byte-for-byte the same shopper
 * journey and a selector fix benefits both.
 *
 * Steps are recorded on the run context, so a failure names the exact stage —
 * "Add the variation to the cart" rather than "assertion failed".
 */
export async function walkToReadyCheckout(
  page: Page,
  diagnostics: PageDiagnostics,
  testInfo: TestInfo,
  monitor: MonitorContext,
  options: JourneyOptions = {},
): Promise<CheckoutJourneyResult> {
  const capture = options.captureScreenshots ?? true;
  const productUrl = options.productUrl ?? pickProductUrl();

  const productPage = new ProductPage(page);
  const cartPage = new CartPage(page);
  const checkoutPage = new CheckoutPage(page);

  monitor.productUnderTest = productUrl;

  const productName = await monitorStep(
    monitor,
    'Product page renders a buyable product',
    async () => {
      const { metrics, status } = await productPage.goto(productUrl);
      expect(status, `Product page status for ${productUrl}`).toBe(200);

      monitor.recordMetrics('product', metrics);
      await recordMetrics(testInfo, 'product', metrics);

      await productPage.assertCoreContent();
      await productPage.assertVariationSelectorPresent();
      await productPage.assertInStock();
      await productPage.assertAddToCartVisible();

      const name = await productPage.productName();
      monitor.productName = name;

      // eslint-disable-next-line no-console -- names the rotating product in every run log
      console.log(`[monitor] testing product "${name}" (${productLabel(productUrl)})`);

      await assertPageIsHealthy(page, diagnostics);
      return name;
    },
  );

  const variation = await monitorStep(
    monitor,
    'Select a variation and add it to the cart',
    async () => {
      const selected = await productPage.selectFirstAvailableVariation();

      expect(selected.priceText, 'Selected variation shows no price').toMatch(/\$\s?\d/);
      expect(selected.price, 'Could not read a numeric price for the selection').not.toBeNull();

      // eslint-disable-next-line no-console -- surfaces in Checkly run logs
      console.log(
        `[monitor] selected via ${selected.strategy}: "${selected.label.slice(0, 70)}" ` +
          `(token "${selected.variationToken}") at ${selected.priceText}`,
      );

      const { payload } = await productPage.addToCart();
      // eslint-disable-next-line no-console -- surfaces in Checkly run logs
      console.log(`[monitor] add_to_cart payload: ${payload}`);

      if (capture) await captureScreenshot(page, testInfo, 'journey-after-add-to-cart');
      await assertPageIsHealthy(page, diagnostics);
      return selected;
    },
  );

  await monitorStep(monitor, 'Cart holds the correct product, variation and price', async () => {
    const { metrics, status } = await cartPage.gotoCart();
    expect(status, 'Cart page status').toBe(200);

    monitor.recordMetrics('cart', metrics);
    await recordMetrics(testInfo, 'cart', metrics);

    await cartPage.assertContains({
      productName,
      variationToken: variation.variationToken,
      expectedQuantity: 1,
      expectedUnitPrice: variation.price,
    });

    if (capture) await captureScreenshot(page, testInfo, 'journey-cart');
    await assertPageIsHealthy(page, diagnostics);
  });

  await monitorStep(monitor, 'Checkout renders every field a shopper needs', async () => {
    await cartPage.proceedToCheckout();
    await checkoutPage.waitUntilReady();

    expect(page.url(), 'Checkout URL').toMatch(/checkout/i);

    await checkoutPage.assertBillingFieldsPresent();
    await checkoutPage.assertShippingFieldsPresent();
    await assertPageIsHealthy(page, diagnostics, {
      allowedNotices: EXPECTED_CHECKOUT_NOTICES,
    });
  });

  await monitorStep(monitor, 'Checkout accepts the synthetic customer', async () => {
    await checkoutPage.fillCustomer();
    await checkoutPage.assertSeparateBillingAddressWorks();
    if (capture) await captureScreenshot(page, testInfo, 'journey-checkout-filled');
  });

  await monitorStep(monitor, 'Shipping and payment options are offered', async () => {
    const shipping = await checkoutPage.assertShippingMethodsAvailable();
    const payment = await checkoutPage.assertPaymentSectionReady();

    // eslint-disable-next-line no-console -- surfaces in Checkly run logs
    console.log(
      `[monitor] shipping: ${JSON.stringify(shipping)} | payment: ${JSON.stringify(payment)}`,
    );
  });

  const summary = await monitorStep(monitor, 'Order summary matches the cart', async () =>
    checkoutPage.assertOrderSummary(productName),
  );

  await monitorStep(monitor, 'Place Order is enabled', async () => {
    await checkoutPage.assertPlaceOrderEnabled();
    if (capture) await captureScreenshot(page, testInfo, 'journey-checkout-ready');
    await assertPageIsHealthy(page, diagnostics, {
      allowedNotices: EXPECTED_CHECKOUT_NOTICES,
    });
  });

  return { productUrl, productName, variation, summary, checkoutPage };
}
