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

export interface OrderIdentity {
  email: string;
  firstName: string;
  lastName: string;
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
   * Every condition must hold. The email alone is not enough: a real customer
   * could conceivably use the monitoring address, and a bug in the identity
   * logic would cancel a paying customer's order. The marker in the customer
   * note is the strongest signal, so an order carrying it needs only the email
   * to match; without the marker, the name must match too.
   */
  static isMonitoringOrder(
    order: WooOrder,
    identity: OrderIdentity,
  ): { ok: boolean; reason: string } {
    const email = (order.billing?.email ?? '').trim().toLowerCase();
    if (email !== identity.email.trim().toLowerCase()) {
      return {
        ok: false,
        reason: `billing email "${email}" does not match the monitoring address`,
      };
    }

    if (!CANCELLABLE_STATUSES.has(order.status)) {
      return {
        ok: false,
        reason: `status "${order.status}" is beyond the monitoring lifecycle — refusing to touch it`,
      };
    }

    const ageMinutes = (Date.now() - Date.parse(`${order.date_created_gmt}Z`)) / 60_000;
    if (!Number.isFinite(ageMinutes) || ageMinutes > identity.maxAgeMinutes) {
      return {
        ok: false,
        reason: `order is ${Math.round(ageMinutes)} minutes old, outside the ${identity.maxAgeMinutes}-minute cleanup window`,
      };
    }

    const hasMarker = (order.customer_note ?? '').includes(identity.marker);
    if (hasMarker) return { ok: true, reason: 'matched monitoring marker in customer note' };

    const firstName = (order.billing?.first_name ?? '').trim().toLowerCase();
    const lastName = (order.billing?.last_name ?? '').trim().toLowerCase();
    const nameMatches =
      firstName === identity.firstName.toLowerCase() &&
      lastName === identity.lastName.toLowerCase();

    if (!nameMatches) {
      return {
        ok: false,
        reason:
          `no monitoring marker in the customer note and the billing name ` +
          `"${firstName} ${lastName}" does not match "${identity.firstName} ${identity.lastName}"`,
      };
    }

    return { ok: true, reason: 'matched monitoring email, name and recency window' };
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

    const note = current.customer_note?.includes(identity.marker)
      ? current.customer_note
      : `${current.customer_note ?? ''}\n${identity.marker}`.trim();

    const response = await this.api.put(`/orders/${orderId}`, {
      data: {
        status: 'cancelled',
        customer_note: note,
      },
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
      cancelled.push(await this.cancelMonitoringOrder(candidate.id, identity));
    }

    return { cancelled, skipped };
  }
}

/** The identity a monitoring order must match, built from the environment. */
export function defaultIdentity(maxAgeMinutes = 120): OrderIdentity {
  return {
    email: config.customer.email,
    firstName: config.customer.firstName,
    lastName: config.customer.lastName,
    marker: config.monitoringMarker,
    maxAgeMinutes,
  };
}
