import type { Locator, Page } from '@playwright/test';

/**
 * Regions whose contents legitimately change between runs and must be masked
 * out of every screenshot comparison.
 *
 * Masking is preferred over a loose pixel threshold: a threshold big enough to
 * absorb a changing order number is also big enough to hide a missing button,
 * which is exactly what this monitor exists to catch.
 */
const DYNAMIC_REGION_SELECTORS = [
  /* Order numbers, dates and totals */
  '.order-number',
  '[class*="order-number"]',
  '.wc-block-components-totals-item__value',
  '.wc-block-components-totals-footer-item',
  '.woocommerce-Price-amount',
  '.lmd-total',
  '.lmd-perunit',
  '.lmd-save',
  '.moderncart-price',
  '.wc-block-components-product-price',
  'time',
  '[datetime]',

  /* Stock and inventory messaging */
  '.stock',
  '.woocommerce-variation-availability',
  '[class*="inventory"]',
  '[class*="stock-status"]',

  /* Rotating promo banners and announcement bars */
  '.lmd-announce',
  '[class*="announcement"]',
  '[class*="promo-bar"]',
  '.elementor-widget-lottie',

  /* Marketing overlays and cookie/consent widgets */
  '.klaviyo-form',
  '[data-kl-scroll-locking-modal]',
  '#cookie-notice',
  '[class*="cookie"]',

  /* Review counts and social proof, which drift constantly */
  '.woocommerce-review-link',
  '[class*="rating"]',
  '[class*="review-count"]',

  /* Third-party chat/session widgets */
  'iframe',
];

/** Every dynamic region present on the page, as mask locators. */
export function dynamicRegions(page: Page): Locator[] {
  return DYNAMIC_REGION_SELECTORS.map((selector) => page.locator(selector));
}

/**
 * Freezes everything that would make two screenshots of a healthy page differ.
 *
 * Animations are disabled by the Playwright `toHaveScreenshot` options; this
 * additionally stops carousels/marquees that animate via JS timers, hides
 * scrollbars, and forces lazy images to load so a slow network cannot make a
 * blank image look like a layout regression.
 */
export async function stabiliseForScreenshot(page: Page): Promise<void> {
  await page.addStyleTag({
    content: `
      *, *::before, *::after {
        animation-play-state: paused !important;
        animation-delay: 0s !important;
        transition: none !important;
        scroll-behavior: auto !important;
      }
      html { scrollbar-width: none !important; }
      ::-webkit-scrollbar { display: none !important; }
      /* Session-specific widgets never render identically twice. */
      .klaviyo-form, [data-kl-scroll-locking-modal] { visibility: hidden !important; }
    `,
  });

  /* Force lazy images to decode before the shot is taken. */
  await page.evaluate(async () => {
    const images = [...document.querySelectorAll('img')];
    for (const img of images) {
      img.loading = 'eager';
      if (img.dataset.src && !img.src) img.src = img.dataset.src;
    }
    await Promise.all(
      images
        .filter((img) => !img.complete)
        .map(
          (img) =>
            new Promise<void>((resolve) => {
              img.addEventListener('load', () => resolve(), { once: true });
              img.addEventListener('error', () => resolve(), { once: true });
              setTimeout(resolve, 3000);
            }),
        ),
    );
  });

  await page.waitForLoadState('networkidle', { timeout: 20_000 }).catch(() => undefined);
  /* Let the final reflow settle after fonts swap in. */
  await page.evaluate(() => document.fonts?.ready).catch(() => undefined);
  await page.waitForTimeout(500);
}

/**
 * Structural elements that must survive any redesign.
 *
 * Pixel comparison catches "the page looks different"; these assertions catch
 * the specific failure the store cares about — a control disappearing — and
 * they keep working when a legitimate redesign resets the baselines.
 */
export interface StructuralExpectation {
  name: string;
  locator: Locator;
}

export function checkoutStructure(page: Page): StructuralExpectation[] {
  return [
    { name: 'Place Order button', locator: page.locator('#place_order') },
    { name: 'Email field', locator: page.locator('#billing_email') },
    { name: 'Street address field', locator: page.locator('#shipping_address_1') },
    { name: 'Payment section', locator: page.locator('.wfacp-payment, #payment').first() },
    {
      name: 'Order summary',
      locator: page
        .locator('.wfacp-order-summary, .woocommerce-checkout-review-order-table')
        .first(),
    },
  ];
}

export function productStructure(page: Page): StructuralExpectation[] {
  return [
    { name: 'Product title', locator: page.locator('.product_title').first() },
    {
      name: 'Add to Cart button',
      locator: page.locator('#lmdCta, button.lmd-cta, button.single_add_to_cart_button').first(),
    },
    {
      name: 'Product gallery',
      locator: page.locator('.woo-variation-gallery-wrapper, .woocommerce-product-gallery').first(),
    },
  ];
}

export function cartStructure(page: Page): StructuralExpectation[] {
  return [
    { name: 'Cart line item', locator: page.locator('.wc-block-cart-items__row').first() },
    {
      name: 'Proceed to Checkout button',
      locator: page.locator('.wc-block-cart__submit-button, a.checkout-button').first(),
    },
  ];
}

export function homeStructure(page: Page): StructuralExpectation[] {
  return [
    { name: 'Site header navigation', locator: page.getByRole('navigation').first() },
    { name: 'Shop link', locator: page.getByRole('link', { name: /all products/i }).first() },
  ];
}
