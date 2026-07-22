import { config } from '../helpers/env';
import { expect, test } from '../helpers/fixtures';
import { monitorStep } from '../helpers/monitor-context';
import { dismissOverlaysPersistently } from '../helpers/overlays';
import {
  assertNoRedirectLoop,
  assertNotBlank,
  assertNotChallengePage,
} from '../helpers/page-health';
import { assertWithinBudget, navigateAndMeasure, recordMetrics } from '../helpers/performance';
import { ProductPage } from '../helpers/pages/product-page';
import {
  auditStructuredData,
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
      monitor,
    }, testInfo) => {
      monitor.productUnderTest = productUrl;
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
      await monitorStep(monitor, 'Canonical URL points at this page', async () => {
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
      await monitorStep(monitor, 'Main product image loads', async () => {
        const image = await readMainImage(page);
        expect(image, `${productUrl} has no main product image`).not.toBeNull();
        expect(image?.loaded, `Main product image failed to load: ${image?.src}`).toBe(true);
      });

      /* ------------------------------------------------------------ *
       * Purchasable
       * ------------------------------------------------------------ */
      await monitorStep(monitor, 'Product is purchasable', async () => {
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
     * It depends on the store's SEO configuration rather than on the storefront
     * working, so it must fail and recover independently. Bundling it into the
     * test above would let a known structured-data gap mask a genuine outage of
     * the landing page itself.
     *
     * The check distinguishes three states, because they need different
     * responses and collapsing them produces false failures:
     *
     *  1. **Markup present and valid** - pass.
     *  2. **Markup present but broken** (unparseable JSON-LD, missing required
     *     fields, or a price that disagrees with the page) - *always* fails,
     *     regardless of `MC_SCHEMA_REQUIRED`. This is a regression.
     *  3. **No markup at all** - fails only when `MC_SCHEMA_REQUIRED=true`.
     *     On this store that is currently the steady state, not a regression,
     *     so it is annotated and skipped by default rather than paging somebody
     *     every six hours about a condition that has not changed.
     */
    test(`publishes schema.org Product markup: ${label}`, async ({ page }, testInfo) => {
      await page.goto(productUrl, { waitUntil: 'domcontentloaded' });
      await page.waitForLoadState('load').catch(() => undefined);
      await dismissOverlaysPersistently(page);

      const audit = await auditStructuredData(page);

      await testInfo.attach('structured-data-audit.json', {
        body: JSON.stringify(audit, null, 2),
        contentType: 'application/json',
      });

      // eslint-disable-next-line no-console -- surfaces in Checkly run logs
      console.log(`[monitor] structured data audit for ${label}: ${JSON.stringify(audit)}`);

      /*
       * A JSON-LD block that exists but will not parse is unambiguously broken,
       * and Google discards the whole block. Always a failure.
       */
      expect(
        audit.malformedJsonLdBlocks,
        `${productUrl} has unparseable JSON-LD. Google discards a block it cannot parse, so any ` +
          'structured data in it is lost.',
      ).toEqual([]);

      if (!audit.product) {
        const detail =
          `${productUrl} publishes no Product structured data in any form: ` +
          `${audit.jsonLdBlocks} JSON-LD block(s) ` +
          `(types: ${audit.jsonLdTypes.join(', ') || 'none'}), no schema.org microdata, ` +
          'and no Open Graph `product:` meta tags. ' +
          'Merchant Center cannot verify price or availability by crawling this page.';

        testInfo.annotations.push({ type: 'known-issue', description: detail });
        // eslint-disable-next-line no-console -- keeps the gap visible in every run log
        console.warn(`[monitor] KNOWN ISSUE: ${detail}`);

        /*
         * `MC_SCHEMA_REQUIRED` decides whether a total absence is an alert.
         * Defaults to off: on this store the absence is the documented steady
         * state, and a monitor that is red every six hours for an unchanged
         * condition is a monitor people learn to ignore.
         */
        test.skip(
          !config.merchantCenter.schemaRequired,
          `${detail} Set MC_SCHEMA_REQUIRED=true to make this an alert once markup is added.`,
        );

        expect(audit.product, detail).not.toBeNull();
        return;
      }

      const product = audit.product;

      /* Present-but-incomplete is a regression and always fails. */
      expect(
        audit.missingFields,
        `${productUrl} publishes ${product.source} Product data but is missing required ` +
          `field(s): ${audit.missingFields.join(', ')}. Merchant Center requires all of them.`,
      ).toEqual([]);

      expect(
        Number(product.price),
        `Structured-data price "${product.price}" is not a positive number`,
      ).toBeGreaterThan(0);

      expect(
        isAvailableForPurchase(product.availability),
        `Structured-data availability is "${product.availability}" - Merchant Center will treat ` +
          'this product as unavailable.',
      ).toBe(true);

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
