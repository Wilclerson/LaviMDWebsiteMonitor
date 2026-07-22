import { config } from '../helpers/env';
import { expect, test } from '../helpers/fixtures';
import { walkToReadyCheckout } from '../helpers/journeys/checkout-journey';
import { monitorStep } from '../helpers/monitor-context';
import { dismissOverlaysPersistently } from '../helpers/overlays';
import { assertPageIsHealthy } from '../helpers/page-health';
import { assertWithinBudget, navigateAndMeasure, recordMetrics } from '../helpers/performance';

/**
 * MONITOR #1 — Checkout Health (every 30 minutes, desktop and mobile)
 *
 * Walks a shopper from the homepage to a fully populated checkout and stops one
 * click short of paying.
 *
 * This monitor MUST NOT create an order. Place Order is asserted to be *ready*
 * — visible, enabled, not aria-disabled — and is never clicked. Order creation
 * lives exclusively in Monitor #2.
 *
 * Each run buys a randomly chosen product from `PRODUCT_URLS`, so over a day
 * every product in the pool gets exercised. Each run also executes on both a
 * desktop and a mobile viewport, because most of this store's traffic is mobile
 * and the buy box is a custom responsive component — a mobile-only breakage is
 * a completely plausible way to lose every sale while a desktop-only monitor
 * stays green.
 */
test.describe('Monitor #1 — Checkout Health', () => {
  test('a shopper can reach a ready-to-submit checkout without creating an order', async ({
    page,
    diagnostics,
    monitor,
  }, testInfo) => {
    await monitorStep(monitor, 'Homepage loads cleanly', async () => {
      const { response, metrics } = await navigateAndMeasure(page, config.urls.home);

      expect(response, 'Homepage returned no response').not.toBeNull();
      expect(response?.status(), `Homepage status for ${config.urls.home}`).toBe(200);

      await dismissOverlaysPersistently(page);
      await assertPageIsHealthy(page, diagnostics);

      monitor.recordMetrics('homepage', metrics);
      await recordMetrics(testInfo, 'homepage', metrics);
      assertWithinBudget('homepage', metrics);
    });

    /* Product → cart → checkout, stopping with Place Order enabled. */
    const journey = await walkToReadyCheckout(page, diagnostics, testInfo, monitor);

    await monitorStep(monitor, 'Report performance metrics', async () => {
      const violations = Object.entries(monitor.metrics).flatMap(([label, metrics]) =>
        assertWithinBudget(label, metrics),
      );

      /*
       * Metrics are reported as one block so the run log ends with something an
       * operator can scan or graph, rather than lines scattered through the
       * journey. Budget breaches warn rather than fail — see
       * `assertWithinBudget` for why a single sample cannot be trusted to
       * distinguish a slow store from a busy runner.
       */
      // eslint-disable-next-line no-console -- this is the monitor's metric output
      console.log(
        `[monitor] PERFORMANCE (${monitor.device})\n  ${monitor.performanceSummary()}` +
          (violations.length > 0 ? `\n  budget warnings: ${violations.length}` : ''),
      );

      if (violations.length > 0) {
        testInfo.annotations.push({
          type: 'performance-budget',
          description: violations
            .map((v) => `${v.label} ${v.metric} ${v.actualMs}ms > ${v.budgetMs}ms`)
            .join('; '),
        });
      }
    });

    await monitorStep(monitor, 'Place Order was never clicked', async () => {
      // eslint-disable-next-line no-console -- surfaces in Checkly run logs
      console.log(
        `[monitor] checkout ready to submit — product "${journey.productName}", ` +
          `total $${journey.summary.total}, shipping "${journey.summary.shipping}". ` +
          'Place Order intentionally NOT clicked; no order was created.',
      );

      /* Proof, not just intent: we are still on the checkout page. */
      expect(page.url(), 'Monitor #1 must still be on the checkout page').toMatch(/checkout/i);
    });
  });
});
