import { request as playwrightRequest, type APIRequestContext } from '@playwright/test';
import { config, requireWooCommerceCredentials } from './env';

export interface WooOrder {
  id: number;
  number: string;
  status: string;
  date_created_gmt: string;
  total: string;
  customer_note: string;
  billing: {
    first_name: string;
    last_name: string;
    email: string;
    phone: string;
  };
  line_items: Array<{ name: string; quantity: number; total: string }>;
}

/**
 * The identity an order must prove before this code will modify it.
 *
 * Deliberately just the two credentials plus a time bound — the billing name
 * used to be part of this and was removed, because a value anyone could type
 * does not make the check safer.
 */
export interface OrderIdentity {
  /** Must equal the order's billing email exactly (case-insensitive). */
  email: string;
  /** Must appear in the order's customer note. */
  marker: string;
  /** Only orders created within this window are eligible for cleanup. */
  maxAgeMinutes: number;
}

export class OrderCleanupError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OrderCleanupError';
  }
}

/**
 * Order statuses a monitoring order can legitimately be in when we find it.
 *
 * A monitoring run never completes payment, so its order should be sitting in
 * `pending`/`failed`/`on-hold`. Anything that has progressed beyond that is not
 * ours to touch — refusing to cancel a `processing` or `completed` order is the
 * single most important guard in this file.
 */
const CANCELLABLE_STATUSES = new Set(['pending', 'failed', 'on-hold', 'checkout-draft']);

/**
 * Hard ceiling on how many orders one cleanup sweep may cancel.
 *
 * Each run creates at most one order, and the stranded-order sweep should find
 * at most a few. Anything beyond this means the identity check is matching too
 * broadly, and the safe response is to stop rather than continue.
 */
const MAX_CANCELLATIONS_PER_SWEEP = 5;

/**
 * Thin, safety-first WooCommerce REST client.
 *
 * Everything here is scoped to a single job: find the order this monitor just
 * created and cancel it. There is deliberately no generic "update order" or
 * "delete" surface, and every mutation runs through {@link cancelMonitoringOrder}
 * which refuses to act unless the order passes every identity check.
 */
export class WooCommerceClient {
  private constructor(
    private readonly api: APIRequestContext,
    private readonly baseUrl: string,
  ) {}

  /**
   * Credentials travel as HTTP Basic auth, which WooCommerce accepts over
   * HTTPS. They are never placed in the query string, where they would end up
   * in server access logs.
   */
  static async create(): Promise<WooCommerceClient> {
    const { key, secret, apiUrl } = requireWooCommerceCredentials();

    if (!apiUrl.startsWith('https://')) {
      throw new OrderCleanupError(
        `WC_API_URL must use HTTPS (got "${apiUrl}") — API keys must never travel in the clear.`,
      );
    }

    const api = await playwrightRequest.newContext({
      baseURL: apiUrl,
      extraHTTPHeaders: {
        Authorization: `Basic ${Buffer.from(`${key}:${secret}`).toString('base64')}`,
        Accept: 'application/json',
      },
      timeout: 30_000,
    });

    return new WooCommerceClient(api, apiUrl);
  }

  async dispose(): Promise<void> {
    await this.api.dispose();
  }

  /** Verifies the credentials work before a monitor depends on them. */
  async assertReachable(): Promise<void> {
    const response = await this.api.get('/orders', { params: { per_page: '1' } });
    if (!response.ok()) {
      throw new OrderCleanupError(
        `WooCommerce REST API returned HTTP ${response.status()} for GET ${this.baseUrl}/orders. ` +
          `Check WC_CONSUMER_KEY/WC_CONSUMER_SECRET and that the key has Read/Write access. ` +
          `Body: ${(await response.text()).slice(0, 300)}`,
      );
    }
  }

  /**
   * Fetches recent orders for the synthetic customer's email address.
   *
   * `search` is scoped by `after` so a long-lived monitoring inbox does not
   * drag the entire order history back on every run.
   */
  async findRecentOrdersForEmail(email: string, maxAgeMinutes: number): Promise<WooOrder[]> {
    const after = new Date(Date.now() - maxAgeMinutes * 60_000)
      .toISOString()
      .replace(/\.\d{3}Z$/, '');

    const response = await this.api.get('/orders', {
      params: {
        search: email,
        after,
        per_page: '20',
        orderby: 'date',
        order: 'desc',
        status: 'any',
      },
    });

    if (!response.ok()) {
      throw new OrderCleanupError(
        `Failed to list orders: HTTP ${response.status()} — ${(await response.text()).slice(0, 300)}`,
      );
    }

    return (await response.json()) as WooOrder[];
  }

  /**
   * Decides whether an order is unambiguously one of ours.
   *
   * **Both `TEST_EMAIL` and `MONITORING_MARKER` must match.** Neither alone is
   * sufficient, and there is no fallback path:
   *
   * - Email alone is not enough. A human could type the monitoring address into
   *   a real order, and the address is guessable by anyone reading this repo.
   * - Marker alone is not enough. It lives in a free-text customer note.
   *
   * An earlier revision accepted "email + matching billing name" when the
   * marker was absent. That was removed: the name is `Website Monitor`, which
   * anyone could type, so it widened the set of orders this code was willing to
   * cancel for no real safety gain. If the marker fails to attach, the run now
   * reports a stranded order and asks a human to look, rather than guessing.
   *
   * Status and recency are additional guards, not alternatives. All four
   * conditions must hold.
   */
  static isMonitoringOrder(
    order: WooOrder,
    identity: OrderIdentity,
  ): { ok: boolean; reason: string } {
    const expectedEmail = identity.email.trim().toLowerCase();
    if (!expectedEmail) {
      return { ok: false, reason: 'TEST_EMAIL is not configured - refusing to match any order' };
    }

    const marker = identity.marker.trim();
    if (!marker) {
      return {
        ok: false,
        reason: 'MONITORING_MARKER is not configured - refusing to match any order',
      };
    }

    const email = (order.billing?.email ?? '').trim().toLowerCase();
    if (email !== expectedEmail) {
      return { ok: false, reason: `billing email "${email}" is not the monitoring address` };
    }

    if (!(order.customer_note ?? '').includes(marker)) {
      return {
        ok: false,
        reason:
          `customer note does not contain the monitoring marker "${marker}" - ` +
          'both the email AND the marker must match before an order can be cancelled',
      };
    }

    if (!CANCELLABLE_STATUSES.has(order.status)) {
      return {
        ok: false,
        reason: `status "${order.status}" is beyond the monitoring lifecycle - refusing to touch it`,
      };
    }

    const createdMs = Date.parse(`${order.date_created_gmt}Z`);
    if (!Number.isFinite(createdMs)) {
      return { ok: false, reason: `unparseable creation date "${order.date_created_gmt}"` };
    }
    const ageMinutes = (Date.now() - createdMs) / 60_000;
    if (ageMinutes > identity.maxAgeMinutes) {
      return {
        ok: false,
        reason: `order is ${Math.round(ageMinutes)} minutes old, outside the ${identity.maxAgeMinutes}-minute cleanup window`,
      };
    }

    return {
      ok: true,
      reason: 'matched monitoring email AND marker, within the cleanup window, still cancellable',
    };
  }

  /**
   * Cancels a single order, re-verifying identity immediately before writing.
   *
   * The order is re-fetched rather than trusting the copy from the list call:
   * between listing and cancelling, a customer's order could in principle have
   * moved into the window, and this is the last point at which that can be
   * caught.
   */
  async cancelMonitoringOrder(orderId: number, identity: OrderIdentity): Promise<WooOrder> {
    const current = await this.getOrder(orderId);
    const verdict = WooCommerceClient.isMonitoringOrder(current, identity);

    if (!verdict.ok) {
      throw new OrderCleanupError(
        `Refusing to cancel order #${current.number} (id ${orderId}): ${verdict.reason}. ` +
          `No order was modified.`,
      );
    }

    /*
     * Status is the only field written. An earlier revision also appended the
     * marker to the customer note, but the marker is now a precondition for
     * getting here at all — so that write was both redundant and an extra way
     * to mutate an order. The smallest possible change is the safest one.
     */
    const response = await this.api.put(`/orders/${orderId}`, {
      data: { status: 'cancelled' },
    });

    if (!response.ok()) {
      throw new OrderCleanupError(
        `Failed to cancel order ${orderId}: HTTP ${response.status()} — ` +
          `${(await response.text()).slice(0, 300)}`,
      );
    }

    const updated = (await response.json()) as WooOrder;
    if (updated.status !== 'cancelled') {
      throw new OrderCleanupError(
        `Order ${orderId} was not cancelled — status is "${updated.status}" after the update.`,
      );
    }

    // eslint-disable-next-line no-console -- the cancelled order id is the audit trail.
    console.log(
      `[cleanup] CANCELLED monitoring order id=${updated.id} number=#${updated.number} ` +
        `total=${updated.total} email=${updated.billing?.email} (${verdict.reason})`,
    );

    return updated;
  }

  async getOrder(orderId: number): Promise<WooOrder> {
    const response = await this.api.get(`/orders/${orderId}`);
    if (!response.ok()) {
      throw new OrderCleanupError(
        `Failed to fetch order ${orderId}: HTTP ${response.status()} — ` +
          `${(await response.text()).slice(0, 300)}`,
      );
    }
    return (await response.json()) as WooOrder;
  }

  /**
   * Finds and cancels every monitoring order for this run.
   *
   * Sweeping rather than cancelling a single known id matters because a
   * previous run may have died between placing an order and cleaning it up.
   * Orders that fail identity checks are reported, never touched.
   */
  async cleanUpMonitoringOrders(
    identity: OrderIdentity = defaultIdentity(),
  ): Promise<{ cancelled: WooOrder[]; skipped: Array<{ order: WooOrder; reason: string }> }> {
    const candidates = await this.findRecentOrdersForEmail(identity.email, identity.maxAgeMinutes);

    const cancelled: WooOrder[] = [];
    const skipped: Array<{ order: WooOrder; reason: string }> = [];

    for (const candidate of candidates) {
      const verdict = WooCommerceClient.isMonitoringOrder(candidate, identity);
      if (!verdict.ok) {
        skipped.push({ order: candidate, reason: verdict.reason });
        continue;
      }

      /*
       * A circuit breaker, not a business rule. Each run creates exactly one
       * order, so more than a handful of matches in a single sweep means the
       * identity logic is wrong — and the right response to "I do not
       * understand what I am looking at" is to stop touching production.
       */
      if (cancelled.length >= MAX_CANCELLATIONS_PER_SWEEP) {
        throw new OrderCleanupError(
          `Refusing to continue: already cancelled ${cancelled.length} orders in one sweep ` +
            `(limit ${MAX_CANCELLATIONS_PER_SWEEP}). This suggests the identity check is matching ` +
            'more than it should. Cancelled ids so far: ' +
            `${cancelled.map((o) => o.id).join(', ')}. Investigate before re-running.`,
        );
      }

      cancelled.push(await this.cancelMonitoringOrder(candidate.id, identity));
    }

    return { cancelled, skipped };
  }
}

/** The identity a monitoring order must match, built from the environment. */
export function defaultIdentity(maxAgeMinutes = 120): OrderIdentity {
  return {
    email: config.customer.email,
    marker: config.monitoringMarker,
    maxAgeMinutes,
  };
}
