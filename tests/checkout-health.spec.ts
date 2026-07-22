import { config } from '../helpers/env';
import { captureScreenshot, expect, test } from '../helpers/fixtures';
import { assertPageIsHealthy } from '../helpers/page-health';
import { assertWithinBudget, navigateAndMeasure, recordMetrics } from '../helpers/performance';
import { dismissOverlaysPersistently } from '../helpers/overlays';
import type { SelectedVariation } from '../helpers/pages/product-page';

/**
 * MONITOR #1 — Checkout Health (every 30 minutes)
 *
 * Walks a shopper all the way from the homepage to a fully populated checkout
 * and stops one click short of paying.
 *
 * This monitor MUST NOT create an order. Place Order is asserted to be *ready*
 * — visible, enabled, not aria-disabled — and is never clicked. Order creation
 * lives exclusively in Monitor #2.
 */
test.describe('Monitor #1 — Checkout Health', () => {
  test('a shopper can reach a ready-to-submit checkout without creating an order', async ({
    page,
    diagnostics,
    productPage,
    cartPage,
    checkoutPage,
  }, testInfo) => {
    /* ---------------------------------------------------------------- *
     * 1. Homepage
     * ---------------------------------------------------------------- */
    const home = await test.step('Homepage loads cleanly', async () => {
      const { response, metrics } = await navigateAndMeasure(page, config.urls.home);

      expect(response, 'Homepage returned no response').not.toBeNull();
      expect(response?.status(), `Homepage status for ${config.urls.home}`).toBe(200);

      await dismissOverlaysPersistently(page);
      await assertPageIsHealthy(page, diagnostics);

      await recordMetrics(testInfo, 'homepage', metrics);
      assertWithinBudget('homepage', metrics);
      return metrics;
    });
    expect(home.status).toBe(200);

    /* ---------------------------------------------------------------- *
     * 2. Product page
     * ---------------------------------------------------------------- */
    const productName = await test.step('Product page renders a buyable product', async () => {
      const { metrics, status } = await productPage.goto(config.productUrl);
      expect(status, `Product page status for ${config.productUrl}`).toBe(200);

      await productPage.assertCoreContent();
      await productPage.assertVariationSelectorPresent();
      await productPage.assertInStock();
      await productPage.assertAddToCartVisible();

      await recordMetrics(testInfo, 'product', metrics);
      assertWithinBudget('product', metrics);

      await assertPageIsHealthy(page, diagnostics);
      return productPage.productName();
    });

    /* ---------------------------------------------------------------- *
     * 3. Variation + Add to Cart
     * ---------------------------------------------------------------- */
    const variation: SelectedVariation =
      await test.step('First available variation can be selected and added to cart', async () => {
        const selected = await productPage.selectFirstAvailableVariation();

        expect(selected.priceText, 'Selected variation shows no price').toMatch(/\$\s?\d/);
        expect(selected.price, 'Could not read a numeric price for the selection').not.toBeNull();

        // eslint-disable-next-line no-console -- surfaces in Checkly run logs
        console.log(
          `[monitor] selected variation via ${selected.strategy}: "${selected.label.slice(0, 80)}" ` +
            `(token "${selected.variationToken}") at ${selected.priceText}`,
        );

        const { payload } = await productPage.addToCart();
        // eslint-disable-next-line no-console -- surfaces in Checkly run logs
        console.log(`[monitor] add_to_cart payload: ${payload}`);

        await captureScreenshot(page, testInfo, 'after-add-to-cart');
        await assertPageIsHealthy(page, diagnostics);
        return selected;
      });

    /* ---------------------------------------------------------------- *
     * 4. Cart
     * ---------------------------------------------------------------- */
    const cart =
      await test.step('Cart holds the correct product, variation and quantity', async () => {
        /* The slide-out drawer is a UI nicety; the cart page is the source of truth. */
        const drawerShowedProduct = await cartPage.drawerShows(productName);
        // eslint-disable-next-line no-console -- surfaces in Checkly run logs
        console.log(`[monitor] slide-out cart drawer showed the product: ${drawerShowedProduct}`);

        const { metrics, status } = await cartPage.gotoCart();
        expect(status, 'Cart page status').toBe(200);

        const contents = await cartPage.assertContains({
          productName,
          variationToken: variation.variationToken,
          expectedQuantity: 1,
          expectedUnitPrice: variation.price,
        });

        await recordMetrics(testInfo, 'cart', metrics);
        await captureScreenshot(page, testInfo, 'cart');
        await assertPageIsHealthy(page, diagnostics);
        return contents;
      });

    /* ---------------------------------------------------------------- *
     * 5. Checkout — fields, shipping, payment
     * ---------------------------------------------------------------- */
    await test.step('Checkout renders every field a shopper needs', async () => {
      await cartPage.proceedToCheckout();
      await checkoutPage.waitUntilReady();

      expect(page.url(), 'Checkout URL').toMatch(/checkout/i);

      await checkoutPage.assertBillingFieldsPresent();
      await checkoutPage.assertShippingFieldsPresent();
      await assertPageIsHealthy(page, diagnostics, {
        /* The coupon prompt is a permanent, expected part of this checkout. */
        allowedNotices: [/have a coupon/i],
      });
    });

    await test.step('Checkout accepts the synthetic customer', async () => {
      await checkoutPage.fillCustomer();
      await checkoutPage.assertSeparateBillingAddressWorks();
      await captureScreenshot(page, testInfo, 'checkout-filled');
    });

    await test.step('Shipping methods and prices are offered', async () => {
      const methods = await checkoutPage.assertShippingMethodsAvailable();
      // eslint-disable-next-line no-console -- surfaces in Checkly run logs
      console.log(`[monitor] shipping methods: ${JSON.stringify(methods)}`);
    });

    await test.step('Payment section is ready', async () => {
      const methods = await checkoutPage.assertPaymentSectionReady();
      // eslint-disable-next-line no-console -- surfaces in Checkly run logs
      console.log(`[monitor] payment methods: ${JSON.stringify(methods)}`);
    });

    const summary = await test.step('Order summary matches the cart', async () => {
      const orderSummary = await checkoutPage.assertOrderSummary(productName);

      if (cart.subtotal !== null && orderSummary.subtotal !== null) {
        expect(
          orderSummary.subtotal,
          `Checkout subtotal ($${orderSummary.subtotal}) does not match the cart ($${cart.subtotal})`,
        ).toBeCloseTo(cart.subtotal, 2);
      }
      return orderSummary;
    });

    /* ---------------------------------------------------------------- *
     * 6. Place Order is ready — and deliberately NOT clicked
     * ---------------------------------------------------------------- */
    await test.step('Place Order is enabled but is never clicked', async () => {
      await checkoutPage.assertPlaceOrderEnabled();

      // eslint-disable-next-line no-console -- surfaces in Checkly run logs
      console.log(
        `[monitor] checkout is ready to submit — total $${summary.total}, ` +
          `shipping "${summary.shipping}". Place Order intentionally NOT clicked.`,
      );
    });

    /* ---------------------------------------------------------------- *
     * 7. Final clean bill of health across the whole journey
     * ---------------------------------------------------------------- */
    await test.step('No errors accumulated across the journey', async () => {
      await assertPageIsHealthy(page, diagnostics, {
        allowedNotices: [/have a coupon/i],
      });
      await captureScreenshot(page, testInfo, 'checkout-ready');
    });
  });
});
