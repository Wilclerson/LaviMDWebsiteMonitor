import type { Locator, Page } from '@playwright/test';

/**
 * Regions whose contents legitimately change between runs, masked out of every
 * screenshot comparison.
 *
 * Masking beats a loose pixel threshold: a threshold big enough to absorb a
 * changing order total is also big enough to hide a missing button.
 *
 * Note that the buy and Place Order buttons are masked too, because their
 * labels embed a live price ("Add to Cart — $249.99", "PLACE ORDER $249.99").
 * Their *pixels* are therefore not compared — but their existence is asserted
 * explicitly by {@link productStructure} and {@link checkoutStructure}. That
 * split is deliberate: structure catches "the button vanished", pixels catch
 * "the layout broke", and neither check has to tolerate a changing price to do
 * its job.
 */
const DYNAMIC_REGION_SELECTORS = [
  /* --- Order numbers and identifiers ------------------------------------- */
  '.order-number',
  '[class*="order-number"]',
  '[class*="order_number"]',
  '.woocommerce-order-overview__order',
  '.woocommerce-order-overview__date',
  '[class*="transaction-id"]',
  '[class*="session-id"]',
  /* Cart/line keys change on every add-to-cart. */
  '[class*="moderncart-cart-item-"]',

  /* --- Timestamps and dates ---------------------------------------------- */
  'time',
  '[datetime]',
  '[class*="timestamp"]',
  '[class*="countdown"]',
  '[class*="timer"]',
  '[id*="countdown"]',
  '.wc-block-components-order-summary__button-text',

  /* --- Totals, prices and money ------------------------------------------ */
  '.wc-block-components-totals-item__value',
  '.wc-block-components-totals-footer-item',
  '.wc-block-components-totals-item',
  '.wc-block-components-product-price',
  '.wc-block-cart-item__total',
  '.woocommerce-Price-amount',
  '.order-total',
  '.cart-subtotal',
  '.wfacp-order-summary',
  '.moderncart-price',
  '.moderncart-slide-out-footer',
  '.lmd-total',
  '.lmd-perunit',
  '.lmd-save',
  '.lmd-priceblock',
  '#lmdCta',
  '#place_order',

  /* --- Stock and inventory messaging -------------------------------------- */
  '.stock',
  '.woocommerce-variation-availability',
  '[class*="inventory"]',
  '[class*="stock-status"]',
  '[class*="low-stock"]',

  /* --- Rotating banners and announcements --------------------------------- */
  '.lmd-announce',
  '.lmd-upsell',
  '[class*="announcement"]',
  '[class*="promo-bar"]',
  '[class*="marquee"]',
  '[class*="ticker"]',
  '[class*="carousel"]',
  '[class*="slick-"]',
  '[class*="swiper"]',
  '.elementor-widget-lottie',

  /* --- Dynamic notices ---------------------------------------------------- */
  '.woocommerce-message',
  '.woocommerce-info',
  '.woocommerce-error',
  '.wc-block-components-notice-banner',
  '.wfacp_inline_error',
  '[role="alert"]',
  '[role="status"]',
  '[aria-live]',

  /* --- Marketing overlays and consent widgets ----------------------------- */
  '.klaviyo-form',
  '[data-kl-scroll-locking-modal]',
  '#cookie-notice',
  '[class*="cookie"]',

  /* --- Social proof, which drifts constantly ------------------------------ */
  '.woocommerce-review-link',
  '[class*="rating"]',
  '[class*="review-count"]',
  '[class*="star-rating"]',

  /* --- Third-party embeds we do not control -------------------------------- */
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
