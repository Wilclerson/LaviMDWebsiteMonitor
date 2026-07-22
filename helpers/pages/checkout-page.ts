import { expect, type Locator, type Page } from '@playwright/test';
import { config, type TestCustomer } from '../env';
import { dismissOverlays } from '../overlays';
import { navigateAndMeasure, type PerformanceMetrics } from '../performance';
import { containsProduct, normalize, parseMoney } from '../text';

export interface OrderSummary {
  raw: string;
  productLine: string;
  quantity: number | null;
  subtotal: number | null;
  shipping: string;
  total: number | null;
}

export interface ShippingMethod {
  label: string;
  price: string;
  selected: boolean;
}

/**
 * A checkout field, addressed by its accessible label with the WooCommerce
 * field id as a fallback.
 *
 * Labels are what a shopper sees and are the preferred locator, but they are
 * theme- and locale-dependent ("ZIP Code" here, "Postcode" on a stock install).
 * The `id` is WooCommerce core contract and survives theme changes. Trying the
 * label first and the id second means either one can change without breaking
 * the monitor.
 */
interface FieldSpec {
  name: string;
  label: RegExp;
  id: string;
  required: boolean;
}

const SHIPPING_FIELDS: FieldSpec[] = [
  { name: 'address', label: /street address/i, id: '#shipping_address_1', required: true },
  { name: 'city', label: /town\s*\/?\s*city/i, id: '#shipping_city', required: true },
  { name: 'zip', label: /(zip|postal|postcode)/i, id: '#shipping_postcode', required: true },
  { name: 'country', label: /country\s*\/?\s*region/i, id: '#shipping_country', required: true },
  { name: 'state', label: /^state|county|province/i, id: '#shipping_state', required: true },
];

const BILLING_FIELDS: FieldSpec[] = [
  { name: 'email', label: /^email/i, id: '#billing_email', required: true },
  { name: 'firstName', label: /first name/i, id: '#billing_first_name', required: true },
  { name: 'lastName', label: /last name/i, id: '#billing_last_name', required: true },
  { name: 'phone', label: /phone/i, id: '#billing_phone', required: true },
];

/**
 * The FunnelKit (`#wfacp_checkout_form`) checkout.
 *
 * FunnelKit collapses billing into shipping by default — only the contact and
 * shipping blocks are visible, with billing revealed by the "Use a different
 * billing address" toggle. Both sets are asserted: the visible ones directly,
 * the billing block by expanding it.
 */
export class CheckoutPage {
  readonly form: Locator;
  readonly placeOrderButton: Locator;
  readonly orderSummary: Locator;
  readonly paymentSection: Locator;
  readonly paymentMethods: Locator;
  readonly shippingMethodBlock: Locator;
  readonly differentBillingToggle: Locator;

  constructor(private readonly page: Page) {
    this.form = page.locator('form.checkout, #wfacp_checkout_form').first();
    this.placeOrderButton = page.locator('#place_order').first();
    this.orderSummary = page
      .locator('.wfacp-order-summary, .woocommerce-checkout-review-order-table, #order_review')
      .first();
    this.paymentSection = page
      .locator('.wfacp-payment, #payment, .woocommerce-checkout-payment')
      .first();
    this.paymentMethods = page.locator('.wc_payment_method, li[class*="payment_method_"]');
    this.shippingMethodBlock = page
      .locator('.wfacp-shipping-method-wrap, #shipping_method, .woocommerce-shipping-methods')
      .first();
    this.differentBillingToggle = page.locator('#billing_same_as_shipping');
  }

  async goto(): Promise<{ metrics: PerformanceMetrics; status: number | null }> {
    const { response, metrics } = await navigateAndMeasure(this.page, config.urls.checkout);
    await dismissOverlays(this.page);
    await this.waitUntilReady();
    return { metrics, status: response?.status() ?? null };
  }

  /** Waits for the checkout form and its AJAX-rendered review block to appear. */
  async waitUntilReady(): Promise<void> {
    await this.form.waitFor({ state: 'visible', timeout: 60_000 });
    await this.placeOrderButton.waitFor({ state: 'visible', timeout: 60_000 });
    await this.waitForOrderReviewToSettle();
  }

  /**
   * WooCommerce recalculates shipping and totals over AJAX after every address
   * change, blocking the review panel while it does. Waiting for the blocked
   * overlay to clear is far more reliable than a fixed sleep.
   */
  async waitForOrderReviewToSettle(timeoutMs = 45_000): Promise<void> {
    await this.page
      .waitForFunction(
        () => {
          const blocked = document.querySelectorAll('.blockUI, .processing, .wfacp-loader-wrap');
          for (const el of blocked) {
            const rect = el.getBoundingClientRect();
            if (rect.width > 0 && rect.height > 0) return false;
          }
          return true;
        },
        undefined,
        { timeout: timeoutMs },
      )
      .catch(() => undefined);
  }

  /**
   * Resolves a field by label, falling back to its WooCommerce id.
   *
   * Returns `null` when neither is present so callers can distinguish "hidden
   * behind a toggle" from "gone".
   */
  private async resolveField(spec: FieldSpec): Promise<Locator | null> {
    const byLabel = this.page.getByLabel(spec.label).first();
    if (await byLabel.isVisible().catch(() => false)) return byLabel;

    const byId = this.page.locator(spec.id).first();
    if ((await byId.count()) > 0) return byId;

    return null;
  }

  private async requireField(spec: FieldSpec): Promise<Locator> {
    const field = await this.resolveField(spec);
    expect(
      field,
      `Checkout field "${spec.name}" not found (tried label ${spec.label} and ${spec.id}).`,
    ).not.toBeNull();
    return field as Locator;
  }

  /** Asserts every contact/billing field a shopper must fill is rendered. */
  async assertBillingFieldsPresent(): Promise<void> {
    for (const spec of BILLING_FIELDS) {
      const field = await this.requireField(spec);
      await expect(field, `Billing field "${spec.name}" should be visible`).toBeVisible();
    }
  }

  /** Asserts the shipping address block is rendered. */
  async assertShippingFieldsPresent(): Promise<void> {
    for (const spec of SHIPPING_FIELDS) {
      const field = await this.requireField(spec);
      await expect(field, `Shipping field "${spec.name}" should be visible`).toBeVisible();
    }
  }

  /**
   * Fills the synthetic customer into the checkout.
   *
   * Country and state are set before the free-text fields so WooCommerce's
   * locale rules (which relabel and reorder fields per country) have already
   * settled by the time the rest is typed.
   */
  async fillCustomer(customer: TestCustomer = config.customer): Promise<void> {
    await this.selectDropdown(SHIPPING_FIELDS[3] as FieldSpec, customer.country);
    await this.waitForOrderReviewToSettle();
    await this.selectDropdown(SHIPPING_FIELDS[4] as FieldSpec, customer.state);

    await this.fillText(BILLING_FIELDS[0] as FieldSpec, customer.email);
    await this.fillText(BILLING_FIELDS[1] as FieldSpec, customer.firstName);
    await this.fillText(BILLING_FIELDS[2] as FieldSpec, customer.lastName);
    await this.fillText(BILLING_FIELDS[3] as FieldSpec, customer.phone);

    await this.fillText(SHIPPING_FIELDS[0] as FieldSpec, customer.address);
    await this.fillText(SHIPPING_FIELDS[1] as FieldSpec, customer.city);
    await this.fillText(SHIPPING_FIELDS[2] as FieldSpec, customer.zip);

    /* Postcode changes shipping rates — let the review panel catch up. */
    await this.page
      .locator('body')
      .click({ position: { x: 5, y: 5 } })
      .catch(() => undefined);
    await this.waitForOrderReviewToSettle();
  }

  private async fillText(spec: FieldSpec, value: string): Promise<void> {
    const field = await this.requireField(spec);
    await field.scrollIntoViewIfNeeded().catch(() => undefined);
    await field.fill(value);
    /* Woo listens for `change`, which `fill` only emits on blur. */
    await field.dispatchEvent('change').catch(() => undefined);
  }

  /**
   * Sets a `<select>` that Select2 may have replaced with a custom widget.
   *
   * Select2 leaves the original element in the DOM (1×1, screen-reader only),
   * so `selectOption` still works and fires the events WooCommerce listens for.
   * The JS fallback covers themes that fully detach the original element.
   */
  private async selectDropdown(spec: FieldSpec, value: string): Promise<void> {
    const select = this.page.locator(spec.id).first();
    expect(await select.count(), `Dropdown ${spec.id} not found`).toBeGreaterThan(0);

    const selected = await select
      .selectOption(value, { timeout: 10_000 })
      .then(() => true)
      .catch(() => false);

    if (!selected) {
      await select.evaluate((el: HTMLSelectElement, v: string) => {
        el.value = v;
        el.dispatchEvent(new Event('change', { bubbles: true }));
      }, value);
    }

    await expect(select, `${spec.name} should be set to ${value}`).toHaveValue(value);
  }

  /** Reveals and asserts the separate billing address block. */
  async assertSeparateBillingAddressWorks(): Promise<void> {
    if ((await this.differentBillingToggle.count()) === 0) return;
    await this.differentBillingToggle.check({ force: true }).catch(() => undefined);
    await this.waitForOrderReviewToSettle();

    for (const id of ['#billing_address_1', '#billing_city', '#billing_postcode']) {
      await expect(
        this.page.locator(id).first(),
        `Billing field ${id} should appear when a different billing address is requested`,
      ).toBeVisible();
    }

    await this.differentBillingToggle.uncheck({ force: true }).catch(() => undefined);
    await this.waitForOrderReviewToSettle();
  }

  /**
   * Reads the offered shipping methods and their prices.
   *
   * The price is read from the whole method **row**, not from the label. For a
   * free rate this checkout puts "Free" inside the label; for a paid rate the
   * label holds only the method name and the amount lives in a sibling
   * `.wfacp_shipping_price`. Parsing the label alone therefore reports "no
   * price" for every paid rate — which is what happens on any cart under the
   * free-shipping threshold.
   */
  async shippingMethods(): Promise<ShippingMethod[]> {
    const radios = this.page.locator('input[name^="shipping_method"]');
    const count = await radios.count();
    const methods: ShippingMethod[] = [];

    if (count > 0) {
      for (let i = 0; i < count; i += 1) {
        const radio = radios.nth(i);
        const id = await radio.getAttribute('id');

        const labelText = id
          ? normalize(
              await this.page
                .locator(`label[for="${id}"]`)
                .first()
                .innerText()
                .catch(() => ''),
            )
          : '';

        /* The row carries name and price together, whichever layout is used. */
        const row = radio.locator(
          'xpath=ancestor::*[self::li or contains(@class,"wfacp_single_shipping_method")][1]',
        );
        const rowText =
          normalize(
            await row
              .first()
              .innerText()
              .catch(() => ''),
          ) || labelText;

        const price =
          normalize(
            await row
              .locator('.wfacp_shipping_price, .woocommerce-Price-amount')
              .first()
              .innerText()
              .catch(() => ''),
          ) ||
          rowText.match(/free!?|\$\s?[\d,]+(?:\.\d{2})?/i)?.[0] ||
          '';

        const name = (labelText || rowText).replace(/\s*(free!?|\$\s?[\d,.]+)\s*$/i, '').trim();

        methods.push({
          label: name || rowText,
          price,
          selected: await radio.isChecked(),
        });
      }
      return methods;
    }

    /* Single-rate carts render the method as static text instead of a radio. */
    const text = normalize(await this.shippingMethodBlock.innerText().catch(() => ''));
    if (text) {
      methods.push({
        label: text.replace(/(free|\$\s?[\d,]+(?:\.\d{2})?)\s*$/i, '').trim(),
        price: text.match(/free|\$\s?[\d,]+(?:\.\d{2})?/i)?.[0] ?? '',
        selected: true,
      });
    }
    return methods;
  }

  /**
   * Asserts at least one shipping method is offered, with a stated price.
   *
   * Polls rather than reading once. WooCommerce recalculates rates over AJAX
   * after the address is entered, and the review panel is briefly empty (or
   * priced-but-stale) while it does. A single read races that recalculation and
   * fails intermittently — which on a monitor means a false alert about
   * shipping being unavailable when it is merely a second late.
   */
  async assertShippingMethodsAvailable(): Promise<ShippingMethod[]> {
    await this.waitForOrderReviewToSettle();

    await expect
      .poll(
        async () => {
          const current = await this.shippingMethods();
          return current.filter((m) => m.price !== '').length;
        },
        {
          timeout: 45_000,
          message:
            'WooCommerce never offered a priced shipping method for the synthetic address. ' +
            'A shopper at this address could not complete an order.',
        },
      )
      .toBeGreaterThan(0);

    const methods = await this.shippingMethods();
    expect(
      methods.length,
      'No shipping methods offered — a shopper could not complete this order.',
    ).toBeGreaterThan(0);

    const priced = methods.filter((m) => m.price !== '');
    expect(
      priced.length,
      `Shipping methods have no price: ${JSON.stringify(methods)}`,
    ).toBeGreaterThan(0);

    return methods;
  }

  /** Asserts the payment step is rendered and offers at least one method. */
  async assertPaymentSectionReady(): Promise<string[]> {
    await expect(this.paymentSection, 'Payment section should be visible').toBeVisible();

    const count = await this.paymentMethods.count();
    expect(count, 'No payment methods available at checkout').toBeGreaterThan(0);

    const labels: string[] = [];
    for (let i = 0; i < count; i += 1) {
      const method = this.paymentMethods.nth(i);
      if (!(await method.isVisible().catch(() => false))) continue;
      labels.push(normalize(await method.innerText()).slice(0, 120));
    }
    expect(labels.length, 'Payment methods exist but none are visible').toBeGreaterThan(0);
    return labels;
  }

  /** Asserts Place Order is present, visible and clickable. */
  async assertPlaceOrderEnabled(): Promise<void> {
    await expect(this.placeOrderButton, 'Place Order button should be visible').toBeVisible();
    await expect(this.placeOrderButton, 'Place Order button should be enabled').toBeEnabled();
    await expect(
      this.placeOrderButton,
      'Place Order button should not be aria-disabled',
    ).not.toHaveAttribute('aria-disabled', 'true');
  }

  /**
   * Parses the order summary panel.
   *
   * Row by row, not over a flattened blob. On a flattened string an unanchored
   * `/total/` matches inside "Sub**total**" and silently reports the subtotal
   * as the order total - invisible on a free-shipping cart where the two are
   * equal, and wrong on every cart that pays for shipping.
   */
  async readOrderSummary(): Promise<OrderSummary> {
    const text = await this.orderSummary.innerText();
    const raw = normalize(text);
    const lines = text
      .split(/\r?\n/)
      .map((line) => normalize(line))
      .filter(Boolean);

    /* Last matching row wins: WooCommerce prints the authoritative total last. */
    const rowAmount = (label: RegExp): number | null => {
      const row = [...lines].reverse().find((line) => label.test(line) && /\$\s?\d/.test(line));
      return row ? parseMoney(row) : null;
    };

    const productLine =
      lines.find(
        (line) => /[a-z]{4,}/i.test(line) && !/^(subtotal|shipping|total|qty|\d+)\b/i.test(line),
      ) ?? '';

    const shippingRow = lines.find((line) => /^shipping\b/i.test(line));
    const quantityMatch = raw.match(/(?:^|\s)(\d+)\s+\S/);

    return {
      raw,
      productLine,
      quantity: quantityMatch?.[1] ? Number(quantityMatch[1]) : null,
      subtotal: rowAmount(/\bsubtotal\b/i),
      shipping: shippingRow?.match(/free!?|\$\s?[\d,]+(?:\.\d{2})?/i)?.[0] ?? '',
      /* `\btotal\b` cannot match inside "Subtotal" - the preceding `b` blocks it. */
      total: rowAmount(/(?:^|\s)(?:order\s+)?total\b/i),
    };
  }

  /** Asserts the summary shows the product that was added, and a real total. */
  async assertOrderSummary(productName: string): Promise<OrderSummary> {
    await expect(this.orderSummary, 'Order summary should be visible').toBeVisible();
    const summary = await this.readOrderSummary();

    expect(
      containsProduct(summary.raw, productName),
      `Order summary does not mention "${productName}". Summary: ${summary.raw.slice(0, 300)}`,
    ).toBe(true);

    expect(
      summary.total,
      `Order summary has no total. Summary: ${summary.raw.slice(0, 300)}`,
    ).not.toBeNull();
    expect(summary.total ?? 0, 'Order total should be greater than zero').toBeGreaterThan(0);
    expect(summary.shipping, 'Order summary should state a shipping cost').not.toBe('');

    /*
     * The total must at least cover the subtotal. This monitor applies no
     * coupons, so a total below the subtotal means either the totals are being
     * miscalculated or we are reading the wrong row — the exact failure that
     * a paid-shipping cart exposed when `/total/` was matching "Subtotal".
     */
    if (summary.subtotal !== null && summary.total !== null) {
      expect(
        summary.total,
        `Order total $${summary.total} is less than the subtotal $${summary.subtotal}. ` +
          `Summary: ${summary.raw.slice(0, 300)}`,
      ).toBeGreaterThanOrEqual(summary.subtotal - 0.01);

      const shippingCost = parseMoney(summary.shipping);
      if (shippingCost !== null && shippingCost > 0) {
        expect(
          summary.total,
          `Order total $${summary.total} does not include the $${shippingCost} shipping charge ` +
            `on top of the $${summary.subtotal} subtotal. Summary: ${summary.raw.slice(0, 300)}`,
        ).toBeGreaterThanOrEqual(summary.subtotal + shippingCost - 0.01);
      }
    }

    return summary;
  }

  /**
   * Stamps the monitoring marker onto the order before submission.
   *
   * WooCommerce copies the posted `order_comments` field into the order's
   * customer note, which gives the cleanup routine a positive, human-visible
   * marker to match on. The field is not rendered by this checkout template, so
   * it is injected as a hidden input on the real form.
   *
   * Returns whether the marker was successfully attached — the caller uses this
   * to decide how strictly it can identify its own order later.
   */
  async stampMonitoringMarker(marker = config.monitoringMarker): Promise<boolean> {
    return this.form
      .evaluate((form: HTMLFormElement, value: string) => {
        const existing = form.querySelector<HTMLTextAreaElement | HTMLInputElement>(
          '[name="order_comments"]',
        );
        if (existing) {
          existing.value = value;
          return true;
        }
        const input = document.createElement('input');
        input.type = 'hidden';
        input.name = 'order_comments';
        input.value = value;
        form.appendChild(input);
        return true;
      }, marker)
      .catch(() => false);
  }

  /**
   * Submits the order and waits for the browser to leave the checkout.
   *
   * WooCommerce validates over AJAX first and only then hands the browser to
   * the payment processor, so this waits on a URL change rather than a single
   * navigation event.
   */
  async placeOrder(timeoutMs = 90_000): Promise<void> {
    await this.placeOrderButton.scrollIntoViewIfNeeded();
    await this.placeOrderButton.click();
    await this.page
      .waitForURL((url) => !/\/checkout\/?$/.test(url.pathname), { timeout: timeoutMs })
      .catch(() => undefined);
  }
}
