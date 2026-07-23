import {
  config,
  hasWooCommerceCredentials,
  isAllowedPaymentHost,
  requirePaymentDomains,
} from '../helpers/env';
import { captureScreenshot, expect, test } from '../helpers/fixtures';
import { walkToReadyCheckout } from '../helpers/journeys/checkout-journey';
import { monitorStep } from '../helpers/monitor-context';
import { HostedPaymentPage } from '../helpers/pages/hosted-payment-page';
import { defaultIdentity, WooCommerceClient, type WooOrder } from '../helpers/woocommerce';

/**
 * PAYMENT HANDOFF — every 6 hours in Checkly
 *
 * The only monitor that clicks Place Order, and therefore the only one that
 * creates a real WooCommerce order.
 *
 * Safety model, in order:
 *
 *  1. The run refuses to start unless EXPECTED_PAYMENT_DOMAINS, TEST_EMAIL and
 *     MONITORING_MARKER are all explicitly set, and unless it can clean up
 *     afterwards (WooCommerce credentials present, or `SKIP_ORDER_CLEANUP=true`
 *     set deliberately).
 *  2. Before submitting, the monitoring marker is stamped into the order so the
 *     resulting order is self-identifying in the WooCommerce admin.
 *  3. Cleanup runs in `afterEach` so it happens even when an assertion fails
 *     part-way through the payment page.
 *  4. Cancellation re-verifies identity per order and refuses anything that is
 *     not unambiguously ours — both the email AND the marker must match. See
 *     `helpers/woocommerce.ts`.
 *
 * Payment is never completed: no button on the hosted page is ever clicked and
 * no card details are ever entered.
 */
test.describe('Payment Handoff', () => {
  /* One order per run, and never in parallel with itself. */
  test.describe.configure({ mode: 'serial' });

  let allowedDomains: string[];

  /**
   * Preflight. This monitor creates a real order, so it refuses to start unless
   * every value needed to place it *and* to identify it again for cleanup is
   * explicitly configured.
   *
   * `TEST_EMAIL` and `MONITORING_MARKER` are demanded here even though they
   * have defaults elsewhere: they are the two credentials that cleanup matches
   * on, and running with a defaulted value would create an order this code
   * could not confidently prove was its own.
   */
  test.beforeAll(() => {
    const hasPaymentDomains = Boolean(
      process.env.EXPECTED_PAYMENT_DOMAINS?.trim() || process.env.EXPECTED_PAYMENT_DOMAIN?.trim(),
    );

    const missing: string[] = [];
    if (!hasPaymentDomains) missing.push('EXPECTED_PAYMENT_DOMAINS');
    for (const key of ['TEST_EMAIL', 'MONITORING_MARKER'] as const) {
      if (!process.env[key]?.trim()) missing.push(key);
    }

    if (missing.length > 0) {
      throw new Error(
        `Payment Handoff refuses to run: ${missing.join(', ')} ${missing.length === 1 ? 'is' : 'are'} not set. ` +
          'EXPECTED_PAYMENT_DOMAINS is what proves the checkout handed off to a host you approved; ' +
          'TEST_EMAIL and MONITORING_MARKER are the two credentials cleanup uses to prove an ' +
          'order is ours before cancelling it. None may be left to a default.',
      );
    }

    if (!hasWooCommerceCredentials() && !config.woocommerce.skipCleanup) {
      throw new Error(
        'Payment Handoff places a real order and refuses to run without a way to cancel it. ' +
          'Set WC_CONSUMER_KEY and WC_CONSUMER_SECRET, or set SKIP_ORDER_CLEANUP=true to ' +
          'explicitly accept that orders will be left in the store for manual cleanup.',
      );
    }

    allowedDomains = requirePaymentDomains();
  });

  /**
   * Whether this run actually submitted an order.
   *
   * Without it, a run that failed *before* Place Order would find nothing to
   * cancel and then fail a second time claiming cleanup did not work — burying
   * the real failure under a misleading one. Cleanup still *sweeps*
   * unconditionally (an earlier crashed run may have stranded something); this
   * flag only governs whether finding nothing is an error.
   */
  let orderWasPlaced = false;

  test.beforeEach(() => {
    orderWasPlaced = false;
  });

  /*
   * Cleanup lives in afterEach, not at the end of the test body, so an order is
   * still cancelled when the hosted payment page fails its assertions.
   */
  test.afterEach(async () => {
    if (config.woocommerce.skipCleanup) {
      // eslint-disable-next-line no-console -- surfaces in Checkly run logs
      console.warn(
        '[monitor] SKIP_ORDER_CLEANUP=true — a monitoring order was left in the store and ' +
          'needs cancelling by hand.',
      );
      return;
    }
    if (!hasWooCommerceCredentials()) return;

    const client = await WooCommerceClient.create();
    try {
      const { cancelled, skipped } = await client.cleanUpMonitoringOrders(defaultIdentity());

      for (const order of cancelled) {
        // eslint-disable-next-line no-console -- surfaces in Checkly run logs
        console.log(`[monitor] cancelled monitoring order #${order.number} (id ${order.id}).`);
      }
      for (const { order, reason } of skipped) {
        // eslint-disable-next-line no-console -- surfaces in Checkly run logs
        console.log(`[monitor] left order #${order.number} untouched: ${reason}`);
      }

      /*
       * A monitoring order that could not be cancelled is an operational
       * problem — it must be loud, not swallowed by a passing test. But only
       * when an order was actually placed: otherwise a failure earlier in the
       * journey would be reported as a cleanup failure.
       */
      if (orderWasPlaced) {
        expect(
          cancelled.length,
          `Payment Handoff submitted an order but cleanup cancelled nothing. Look for a recent ` +
            `pending order billed to ${config.customer.email} whose customer note contains ` +
            `"${config.monitoringMarker}", and cancel it by hand. ` +
            `Skipped candidates this run: ${skipped.length}.`,
        ).toBeGreaterThan(0);
      }
    } finally {
      await client.dispose();
    }
  });

  test('Place Order hands off to the hosted payment page with an intact order', async ({
    page,
    diagnostics,
    monitor,
  }, testInfo) => {
    /* ---------------------------------------------------------------- *
     * 1. Same shopper journey as Monitor #1
     * ---------------------------------------------------------------- */
    const journey = await walkToReadyCheckout(page, diagnostics, testInfo, monitor);

    /* ---------------------------------------------------------------- *
     * 2. Mark the order, then submit it
     * ---------------------------------------------------------------- */
    await monitorStep(monitor, 'Stamp the monitoring marker and place the order', async () => {
      const stamped = await journey.checkoutPage.stampMonitoringMarker();
      expect(
        stamped,
        'Could not attach the monitoring marker to the checkout form — refusing to place an ' +
          'order that would not be identifiable for cleanup.',
      ).toBe(true);

      // eslint-disable-next-line no-console -- surfaces in Checkly run logs
      console.log(
        `[monitor] placing a REAL order marked "${config.monitoringMarker}" for ` +
          `${config.customer.email}; it will be cancelled automatically.`,
      );

      /* Set before the click: if submission half-succeeds, cleanup must still run. */
      orderWasPlaced = true;
      await journey.checkoutPage.placeOrder();
    });

    /* ---------------------------------------------------------------- *
     * 3. Follow the redirect to the hosted payment page
     * ---------------------------------------------------------------- */
    const handoff = await monitorStep(
      monitor,
      'Redirect reaches the hosted payment page',
      async () => {
        const result = await HostedPaymentPage.waitForHandoff(page);

        // eslint-disable-next-line no-console -- surfaces in Checkly run logs
        console.log(
          `[monitor] handoff completed in ${result.elapsedMs}ms via ` +
            `${result.redirectChain.join(' → ')}`,
        );

        HostedPaymentPage.assertHandoffIsSound(result, allowedDomains);
        await testInfo.attach('handoff.json', {
          body: JSON.stringify(result, null, 2),
          contentType: 'application/json',
        });
        return result;
      },
    );
    expect(
      isAllowedPaymentHost(handoff.hostname, allowedDomains),
      `Payment page host "${handoff.hostname}" is not in the approved list`,
    ).toBe(true);

    const hostedPage = new HostedPaymentPage(page);

    /* ---------------------------------------------------------------- *
     * 4. The hosted page is a working payment page
     * ---------------------------------------------------------------- */
    await monitorStep(monitor, 'Hosted payment page rendered a real payment page', async () => {
      await hostedPage.assertNotStuckLoading();
      await hostedPage.assertRenderedCleanly();
      await captureScreenshot(page, testInfo, 'hosted-payment-page');
    });

    await monitorStep(
      monitor,
      'Hosted payment page identifies the order and the merchant',
      async () => {
        await hostedPage.assertHeading();
        await hostedPage.assertMerchant('Lavi MD');
        await hostedPage.assertOrderSummary({
          productName: journey.productName,
          quantity: 1,
          total: journey.summary.total,
        });
      },
    );

    /* ---------------------------------------------------------------- *
     * 5. Both payment options are offered — and neither is clicked
     * ---------------------------------------------------------------- */
    await monitorStep(monitor, 'PayPal and card payment options are offered', async () => {
      const options = await hostedPage.assertPaymentOptionsPresent();

      // eslint-disable-next-line no-console -- surfaces in Checkly run logs
      console.log(
        `[monitor] payment options present — PayPal: ${options.paypal}, card: ${options.card}. ` +
          'Neither was clicked; no payment details were entered.',
      );
    });
  });
});

/**
 * A standalone safety net.
 *
 * Runs the same cleanup sweep without placing an order, so a monitoring order
 * stranded by an earlier crashed run gets cancelled on the next cycle rather
 * than sitting in the store indefinitely.
 */
test.describe('Monitor #2 — stranded order sweep', () => {
  test('cancels monitoring orders left behind by earlier runs', async () => {
    test.skip(
      !hasWooCommerceCredentials(),
      'WooCommerce API credentials are not configured; nothing to sweep.',
    );

    const client = await WooCommerceClient.create();
    try {
      await client.assertReachable();
      const { cancelled, skipped } = await client.cleanUpMonitoringOrders(defaultIdentity(24 * 60));

      const describe = (orders: WooOrder[]): string =>
        orders.map((o) => `#${o.number}`).join(', ') || 'none';

      // eslint-disable-next-line no-console -- surfaces in Checkly run logs
      console.log(
        `[monitor] stranded-order sweep cancelled: ${describe(cancelled)}; ` +
          `left alone: ${skipped.length}`,
      );
    } finally {
      await client.dispose();
    }
  });
});
