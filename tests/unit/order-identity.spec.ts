import { expect, test } from '@playwright/test';
import { WooCommerceClient, type OrderIdentity, type WooOrder } from '../../helpers/woocommerce';

/**
 * Unit tests for the only code in this project that can modify production data.
 *
 * `isMonitoringOrder` decides whether a real customer's order gets cancelled.
 * It is pure, so it can be exercised exhaustively without credentials — and
 * given the blast radius of a mistake, it should be.
 *
 * These run in the `unit` Playwright project and need no browser or network.
 */

const MARKER = 'AUTOMATED-MONITORING-DO-NOT-SHIP';

const identity: OrderIdentity = {
  email: 'monitor@lavimd.store',
  marker: MARKER,
  maxAgeMinutes: 120,
};

/** A minimal order that satisfies every condition, for tests to break one at a time. */
function order(overrides: Partial<WooOrder> = {}): WooOrder {
  const nowGmt = new Date().toISOString().replace(/\.\d{3}Z$/, '');
  return {
    id: 1001,
    number: '1001',
    status: 'pending',
    date_created_gmt: nowGmt,
    total: '249.99',
    customer_note: `Placed by monitoring. ${MARKER}`,
    billing: {
      first_name: 'Website',
      last_name: 'Monitor',
      email: 'monitor@lavimd.store',
      phone: '3105550147',
    },
    line_items: [{ name: 'GLOW Injection Pen', quantity: 1, total: '249.99' }],
    ...overrides,
  };
}

test.describe('WooCommerceClient.isMonitoringOrder', () => {
  test('accepts an order that matches the email AND the marker', () => {
    const verdict = WooCommerceClient.isMonitoringOrder(order(), identity);
    expect(verdict.ok, verdict.reason).toBe(true);
  });

  test('refuses a matching marker when the email is a real customer', () => {
    const verdict = WooCommerceClient.isMonitoringOrder(
      order({
        billing: {
          first_name: 'Real',
          last_name: 'Customer',
          email: 'someone@example.com',
          phone: '5550000000',
        },
      }),
      identity,
    );
    expect(verdict.ok).toBe(false);
    expect(verdict.reason).toContain('not the monitoring address');
  });

  test('refuses a matching email when the marker is absent', () => {
    const verdict = WooCommerceClient.isMonitoringOrder(
      order({ customer_note: 'Please deliver to the back door' }),
      identity,
    );
    expect(verdict.ok).toBe(false);
    expect(verdict.reason).toContain('monitoring marker');
  });

  /*
   * The billing name used to be an accepted substitute for the marker. It is
   * not any more, and this test exists to keep it that way: "Website Monitor"
   * is trivially typed by hand.
   */
  test('refuses a matching email and name when the marker is absent', () => {
    const verdict = WooCommerceClient.isMonitoringOrder(order({ customer_note: '' }), identity);
    expect(verdict.ok).toBe(false);
    expect(verdict.reason).toContain('monitoring marker');
  });

  test('email comparison ignores case and surrounding whitespace', () => {
    const verdict = WooCommerceClient.isMonitoringOrder(
      order({
        billing: {
          first_name: 'Website',
          last_name: 'Monitor',
          email: '  MONITOR@LaviMD.store ',
          phone: '3105550147',
        },
      }),
      identity,
    );
    expect(verdict.ok, verdict.reason).toBe(true);
  });

  for (const status of ['processing', 'completed', 'refunded', 'cancelled']) {
    test(`refuses an order in "${status}" — beyond the monitoring lifecycle`, () => {
      const verdict = WooCommerceClient.isMonitoringOrder(order({ status }), identity);
      expect(verdict.ok).toBe(false);
      expect(verdict.reason).toContain(status);
    });
  }

  for (const status of ['pending', 'failed', 'on-hold']) {
    test(`accepts an order in "${status}"`, () => {
      const verdict = WooCommerceClient.isMonitoringOrder(order({ status }), identity);
      expect(verdict.ok, verdict.reason).toBe(true);
    });
  }

  test('refuses an order older than the cleanup window', () => {
    const threeHoursAgo = new Date(Date.now() - 180 * 60_000)
      .toISOString()
      .replace(/\.\d{3}Z$/, '');
    const verdict = WooCommerceClient.isMonitoringOrder(
      order({ date_created_gmt: threeHoursAgo }),
      identity,
    );
    expect(verdict.ok).toBe(false);
    expect(verdict.reason).toContain('cleanup window');
  });

  test('refuses an order with an unparseable creation date', () => {
    const verdict = WooCommerceClient.isMonitoringOrder(
      order({ date_created_gmt: 'not-a-date' }),
      identity,
    );
    expect(verdict.ok).toBe(false);
    expect(verdict.reason).toContain('unparseable');
  });

  test('refuses everything when TEST_EMAIL is unconfigured', () => {
    const verdict = WooCommerceClient.isMonitoringOrder(order(), { ...identity, email: '' });
    expect(verdict.ok).toBe(false);
    expect(verdict.reason).toContain('TEST_EMAIL is not configured');
  });

  test('refuses everything when MONITORING_MARKER is unconfigured', () => {
    const verdict = WooCommerceClient.isMonitoringOrder(order(), { ...identity, marker: '' });
    expect(verdict.ok).toBe(false);
    expect(verdict.reason).toContain('MONITORING_MARKER is not configured');
  });

  test('an empty marker cannot be satisfied by an empty customer note', () => {
    const verdict = WooCommerceClient.isMonitoringOrder(order({ customer_note: '' }), {
      ...identity,
      marker: '   ',
    });
    expect(verdict.ok).toBe(false);
  });

  test('tolerates an order with no billing block at all', () => {
    const verdict = WooCommerceClient.isMonitoringOrder(
      order({ billing: undefined as unknown as WooOrder['billing'] }),
      identity,
    );
    expect(verdict.ok).toBe(false);
  });
});
