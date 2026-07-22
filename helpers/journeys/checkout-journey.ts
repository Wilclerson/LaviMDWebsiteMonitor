import type { Page, TestInfo } from '@playwright/test';
import { config } from '../env';
import type { PageDiagnostics } from '../diagnostics';
import { captureScreenshot } from '../fixtures';
import { assertPageIsHealthy } from '../page-health';
import { CartPage } from '../pages/cart-page';
import { CheckoutPage } from '../pages/checkout-page';
import { ProductPage, type SelectedVariation } from '../pages/product-page';
import type { OrderSummary } from '../pages/checkout-page';
import { recordMetrics } from '../performance';

export interface CheckoutJourneyResult {
  productName: string;
  variation: SelectedVariation;
  summary: OrderSummary;
  checkoutPage: CheckoutPage;
}

/**
 * Notices that are a permanent part of this checkout and must not be read as
 * a fault.
 */
export const EXPECTED_CHECKOUT_NOTICES = [/have a coupon/i];

/**
 * Walks product → cart → fully populated checkout and stops with Place Order
 * ready but unclicked.
 *
 * Shared by Monitor #1 (which stops here) and Monitor #2 (which continues into
 * the payment handoff), so both monitors exercise byte-for-byte the same
 * shopper journey. A selector fix benefits both.
 */
export async function walkToReadyCheckout(
  page: Page,
  diagnostics: PageDiagnostics,
  testInfo: TestInfo,
  options: { captureScreenshots?: boolean } = {},
): Promise<CheckoutJourneyResult> {
  const capture = options.captureScreenshots ?? true;
  const productPage = new ProductPage(page);
  const cartPage = new CartPage(page);
  const checkoutPage = new CheckoutPage(page);

  const { metrics: productMetrics } = await productPage.goto(config.productUrl);
  await recordMetrics(testInfo, 'product', productMetrics);
  await productPage.assertCoreContent();
  await productPage.assertInStock();

  const productName = await productPage.productName();
  const variation = await productPage.selectFirstAvailableVariation();
  await productPage.addToCart();

  if (capture) await captureScreenshot(page, testInfo, 'journey-after-add-to-cart');

  await cartPage.gotoCart();
  await cartPage.assertContains({
    productName,
    variationToken: variation.variationToken,
    expectedQuantity: 1,
    expectedUnitPrice: variation.price,
  });

  await cartPage.proceedToCheckout();
  await checkoutPage.waitUntilReady();
  await checkoutPage.fillCustomer();

  await checkoutPage.assertBillingFieldsPresent();
  await checkoutPage.assertShippingFieldsPresent();
  await checkoutPage.assertShippingMethodsAvailable();
  await checkoutPage.assertPaymentSectionReady();

  const summary = await checkoutPage.assertOrderSummary(productName);
  await checkoutPage.assertPlaceOrderEnabled();

  if (capture) await captureScreenshot(page, testInfo, 'journey-checkout-ready');

  await assertPageIsHealthy(page, diagnostics, {
    allowedNotices: EXPECTED_CHECKOUT_NOTICES,
  });

  return { productName, variation, summary, checkoutPage };
}
