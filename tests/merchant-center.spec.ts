import { config } from '../helpers/env';
import { expect, test } from '../helpers/fixtures';
import { dismissOverlaysPersistently } from '../helpers/overlays';
import {
  assertNoRedirectLoop,
  assertNotBlank,
  assertNotChallengePage,
} from '../helpers/page-health';
import { assertWithinBudget, navigateAndMeasure, recordMetrics } from '../helpers/performance';
import { ProductPage } from '../helpers/pages/product-page';
import {
  extractProductStructuredData,
  isAvailableForPurchase,
  readCanonicalUrl,
  readMainImage,
} from '../helpers/structured-data';

/**
 * MERCHANT CENTER HEALTH
 *
 * Google Merchant Center suspends products whose landing pages misbehave, and
 * it does so quietly. This monitor checks each important product URL the way
 * Google's crawler would: status, canonical, structured data, price,
 * availability, main image, no redirect loop, no bot challenge, purchasable.
 *
 * One test per URL so a single broken product does not mask the others.
 */
test.describe('Merchant Center Health', () => {
  for (const productUrl of config.merchantCenter.urls) {
    const label = new URL(productUrl).pathname;

    test(`landing page is Merchant-Center-ready: ${label}`, async ({
      page,
      diagnostics,
    }, testInfo) => {
      /* ------------------------------------------------------------ *
       * Reachability
       * ------------------------------------------------------------ */
      const redirectChain: string[] = [];
      page.on('response', (response) => {
        if (response.request().isNavigationRequest()) redirectChain.push(response.url());
      });

      const { response, metrics } = await navigateAndMeasure(page, productUrl);

      expect(response, `No response for ${productUrl}`).not.toBeNull();
      expect(response?.status(), `HTTP status for ${productUrl}`).toBe(200);

      assertNoRedirectLoop([productUrl, ...redirectChain]);

      await recordMetrics(testInfo, `merchant-${label.replace(/\W+/g, '-')}`, metrics);
      assertWithinBudget(`merchant ${label}`, metrics);

      /* ------------------------------------------------------------ *
       * Not a challenge, not a blank page
       * ------------------------------------------------------------ */
      await assertNotChallengePage(page);
      await assertNotBlank(page);
      await dismissOverlaysPersistently(page);

      /* ------------------------------------------------------------ *
       * Canonical URL
       * ------------------------------------------------------------ */
      await test.step('Canonical URL points at this page', async () => {
        const canonical = await readCanonicalUrl(page);
        expect(canonical, `${productUrl} declares no canonical URL`).not.toBeNull();

        const canonicalUrl = new URL(canonical as string);
        const landedUrl = new URL(page.url());

        expect(canonicalUrl.hostname, `Canonical points at a different host: ${canonical}`).toBe(
          landedUrl.hostname,
        );

        expect(
          canonicalUrl.pathname.replace(/\/$/, ''),
          `Canonical URL "${canonical}" does not match the page it is on (${page.url()}). ` +
            'Merchant Center follows the canonical, so a mismatch sends it somewhere else.',
        ).toBe(landedUrl.pathname.replace(/\/$/, ''));
      });

      /* ------------------------------------------------------------ *
       * Main image
       * ------------------------------------------------------------ */
      await test.step('Main product image loads', async () => {
        const image = await readMainImage(page);
        expect(image, `${productUrl} has no main product image`).not.toBeNull();
        expect(image?.loaded, `Main product image failed to load: ${image?.src}`).toBe(true);
      });

      /* ------------------------------------------------------------ *
       * Purchasable
       * ------------------------------------------------------------ */
      await test.step('Product is purchasable', async () => {
        const productPage = new ProductPage(page);
        await productPage.assertCoreContent();
        await productPage.assertVariationSelectorPresent();
        await productPage.assertInStock();
        await productPage.assertAddToCartVisible();
      });

      /* ------------------------------------------------------------ *
       * Nothing broken underneath
       * ------------------------------------------------------------ */
      expect(diagnostics.serverErrors(), `5xx responses on ${productUrl}`).toEqual([]);
      expect(diagnostics.fatalJsErrors(), `Uncaught JS errors on ${productUrl}`).toEqual([]);
    });

    /**
     * Structured data is a separate test on purpose.
     *
     * It is the one Merchant Center requirement that depends on the store's SEO
     * configuration rather than on the storefront working, so it fails and
     * recovers independently. Bundling it into the test above would let a known
     * structured-data gap mask a genuine outage of the landing page itself.
     */
    test(`publishes schema.org Product markup: ${label}`, async ({ page }) => {
      test.skip(
        !config.merchantCenter.schemaRequired,
        'MC_SCHEMA_REQUIRED=false — structured-data enforcement is deferred.',
      );

      await page.goto(productUrl, { waitUntil: 'domcontentloaded' });
      await page.waitForLoadState('load').catch(() => undefined);
      await dismissOverlaysPersistently(page);

      const data = await extractProductStructuredData(page);

      expect(
        data,
        `${productUrl} publishes no schema.org Product markup (neither JSON-LD nor microdata). ` +
          'Google Merchant Center reads price and availability from it; without it, items are ' +
          'matched by crawling the page and are far more likely to be disapproved. ' +
          'Set MC_SCHEMA_REQUIRED=false to defer this check while structured data is added.',
      ).not.toBeNull();

      const product = data as NonNullable<typeof data>;

      // eslint-disable-next-line no-console -- surfaces in Checkly run logs
      console.log(`[monitor] structured data (${product.source}): ${JSON.stringify(product)}`);

      expect(product.name, 'schema.org Product has no name').toBeTruthy();
      expect(product.price, 'schema.org Product offer has no price').toBeTruthy();
      expect(
        Number(product.price),
        `schema.org price "${product.price}" is not a positive number`,
      ).toBeGreaterThan(0);

      expect(
        product.availability,
        'schema.org Product offer declares no availability',
      ).toBeTruthy();
      expect(
        isAvailableForPurchase(product.availability),
        `schema.org availability is "${product.availability}" — Merchant Center will treat this ` +
          'product as unavailable.',
      ).toBe(true);

      expect(product.image, 'schema.org Product declares no image').toBeTruthy();

      /*
       * A structured-data price that disagrees with the on-page price is the
       * single most common cause of a Merchant Center disapproval.
       */
      const onPagePrice = await new ProductPage(page).priceText();
      const onPageAmounts = onPagePrice.match(/\$\s?[\d,]+(?:\.\d{2})?/g) ?? [];
      if (onPageAmounts.length > 0 && product.price) {
        const structured = Number(product.price);
        const matches = onPageAmounts.some(
          (amount) => Math.abs(Number(amount.replace(/[$,\s]/g, '')) - structured) < 0.01,
        );
        expect(
          matches,
          `Structured-data price $${structured} does not appear on the page (page shows ` +
            `${onPageAmounts.join(', ')}). Merchant Center flags this as a price mismatch.`,
        ).toBe(true);
      }
    });
  }
});
