import { expect, type Locator, type Page } from '@playwright/test';
import { config } from '../env';
import { dismissOverlays } from '../overlays';
import { navigateAndMeasure, type PerformanceMetrics } from '../performance';
import { containsProduct, normalize, parseMoney } from '../text';

export interface CartLine {
  name: string;
  /** The attribute summary WooCommerce renders, e.g. `Pack Size: 60 mg. (Pen with 1 Vial)`. */
  details: string;
  quantity: number;
  linePrice: number | null;
  raw: string;
}

export interface CartContents {
  lines: CartLine[];
  subtotal: number | null;
  total: number | null;
  shippingText: string;
  rawTotals: string;
}

/**
 * The cart, in both forms this store renders it.
 *
 * `/cart/` is a WooCommerce **Blocks** cart (`.wc-block-cart-*`), hydrated
 * client-side, and is the source of truth. The ModernCart slide-out drawer that
 * opens on Add to Cart is server-rendered by its plugin and is checked as a
 * separate UI smoke test — a broken drawer and a broken cart are different
 * incidents.
 */
export class CartPage {
  readonly drawer: Locator;
  readonly rows: Locator;
  readonly productNames: Locator;
  readonly productDetails: Locator;
  readonly quantityInputs: Locator;
  readonly totalsItems: Locator;
  readonly checkoutButton: Locator;
  readonly emptyCartBlock: Locator;

  constructor(private readonly page: Page) {
    this.drawer = page.locator('#moderncart-slide-out-modal').first();
    this.rows = page.locator('.wc-block-cart-items__row, tr.woocommerce-cart-form__cart-item');
    this.productNames = page.locator('.wc-block-components-product-name, .product-name a');
    this.productDetails = page.locator('.wc-block-components-product-details, dl.variation');
    this.quantityInputs = page.locator('.wc-block-components-quantity-selector__input, input.qty');
    this.totalsItems = page.locator('.wc-block-components-totals-item, .cart_totals tr');
    this.checkoutButton = page
      .getByRole('link', { name: /proceed to checkout/i })
      .or(page.locator('.wc-block-cart__submit-button, a.checkout-button'))
      .first();
    this.emptyCartBlock = page.locator('.wp-block-woocommerce-empty-cart-block');
  }

  /**
   * Verifies the slide-out drawer opened and shows the product just added.
   *
   * Best-effort by design: the caller decides whether a missing drawer is
   * worth an alert, since the cart itself may be perfectly healthy.
   */
  async drawerShows(productName: string): Promise<boolean> {
    if (!(await this.drawer.isVisible().catch(() => false))) return false;
    return containsProduct(normalize(await this.drawer.innerText()), productName);
  }

  /**
   * Loads `/cart/` and waits for the block cart to hydrate.
   *
   * The server ships an "empty cart" placeholder that React replaces once the
   * Store API responds, so waiting for a line item (and failing loudly if the
   * empty-cart block wins) is the only correct way to read this page.
   */
  async gotoCart(): Promise<{ metrics: PerformanceMetrics; status: number | null }> {
    const { response, metrics } = await navigateAndMeasure(this.page, config.urls.cart);
    await dismissOverlays(this.page);
    await this.waitForCartToSettle();
    return { metrics, status: response?.status() ?? null };
  }

  /**
   * Waits for the block cart to finish rendering real line items.
   *
   * React mounts the cart in stages — the row elements appear before their
   * contents, and the whole list is replaced once the Store API responds. So
   * the wait is for a row that carries a *price*, which only a fully rendered
   * line item does. Waiting merely for a row to exist reads a skeleton and
   * comes back empty.
   */
  async waitForCartToSettle(timeoutMs = 45_000): Promise<void> {
    await expect
      .poll(
        async () => {
          if (await this.emptyCartBlock.isVisible().catch(() => false)) return 'empty';
          const texts = await this.rows.allInnerTexts().catch(() => [] as string[]);
          return texts.some((t) => /\$\s?\d/.test(t)) ? 'ready' : 'hydrating';
        },
        { timeout: timeoutMs, message: 'Cart page never finished rendering its line items' },
      )
      .not.toBe('hydrating');

    expect(
      await this.emptyCartBlock.isVisible().catch(() => false),
      'Cart page reports an empty cart after Add to Cart — the item never reached the WooCommerce session.',
    ).toBe(false);
  }

  /** Reads every cart line and the totals block. */
  async read(): Promise<CartContents> {
    const rowCount = await this.rows.count();
    const lines: CartLine[] = [];

    for (let i = 0; i < rowCount; i += 1) {
      const row = this.rows.nth(i);
      const raw = normalize(await row.innerText());
      if (!raw) continue;

      lines.push({
        name: normalize(
          await row
            .locator('.wc-block-components-product-name, .product-name')
            .first()
            .innerText()
            .catch(() => ''),
        ),
        details: normalize(
          await row
            .locator('.wc-block-components-product-details, dl.variation')
            .first()
            .innerText()
            .catch(() => ''),
        ),
        quantity: await this.readRowQuantity(row),
        linePrice: await this.readRowPrice(row, raw),
        raw,
      });
    }

    const totalsTexts: string[] = [];
    const totalsCount = await this.totalsItems.count();
    for (let i = 0; i < totalsCount; i += 1) {
      totalsTexts.push(normalize(await this.totalsItems.nth(i).innerText()));
    }
    const rawTotals = totalsTexts.join(' | ');

    return {
      lines,
      subtotal: findAmount(totalsTexts, /subtotal/i),
      total: findAmount(totalsTexts, /(estimated total|order total|^total\b)/i),
      shippingText: totalsTexts.find((t) => /shipping|delivery/i.test(t)) ?? '',
      rawTotals,
    };
  }

  /**
   * Reads what the shopper is actually charged for a cart line.
   *
   * Two things make the raw row text unusable on its own: a sale line renders
   * as "Previous price: $289.99 Discounted price: $249.99" (so the *first*
   * amount is the crossed-out one), and a "Save $40.00" badge trails the row
   * (so the *last* amount is the discount, not the price). The dedicated total
   * element is read first, with the badge stripped; the raw text is only a
   * fallback for layouts that lack it.
   */
  private async readRowPrice(row: Locator, raw: string): Promise<number | null> {
    const totalCell = row.locator('.wc-block-cart-item__total, td.product-total').first();

    if ((await totalCell.count()) > 0) {
      const text = await totalCell
        .evaluate((el: HTMLElement) => {
          const clone = el.cloneNode(true) as HTMLElement;
          clone
            .querySelectorAll('.wc-block-components-sale-badge, .wc-block-components-product-badge')
            .forEach((badge) => badge.remove());
          return clone.innerText;
        })
        .catch(() => '');
      const price = parseMoney(normalize(text));
      if (price !== null) return price;
    }

    return parseMoney(raw.replace(/\bsave\s*\$\s?[\d,]+(?:\.\d{2})?/gi, ''));
  }

  private async readRowQuantity(row: Locator): Promise<number> {
    const input = row.locator('.wc-block-components-quantity-selector__input, input.qty').first();
    if ((await input.count()) > 0) {
      const value = Number(await input.inputValue().catch(() => ''));
      if (Number.isFinite(value) && value > 0) return value;
    }
    const match = normalize(await row.innerText()).match(/(?:qty|quantity)\D{0,4}(\d+)/i);
    return match?.[1] ? Number(match[1]) : 1;
  }

  /**
   * Asserts the cart holds exactly what was selected on the product page.
   *
   * The price is the strongest signal that the *right* variation was added:
   * the store's buy-box posts its own variation id, so matching the price the
   * shopper was quoted against the price in the cart is what actually proves
   * the two agree.
   */
  async assertContains(options: {
    productName: string;
    variationToken: string;
    expectedQuantity: number;
    expectedUnitPrice: number | null;
  }): Promise<CartContents> {
    await this.waitForCartToSettle();
    const contents = await this.read();

    expect(contents.lines.length, 'Cart has no line items').toBeGreaterThan(0);

    const line = contents.lines.find((l) =>
      containsProduct(`${l.name} ${l.raw}`, options.productName),
    );
    expect(
      line,
      `Cart does not contain "${options.productName}". Cart lines: ` +
        contents.lines
          .map((l) => l.raw)
          .join(' // ')
          .slice(0, 400),
    ).toBeDefined();

    const found = line as CartLine;

    expect(
      found.details,
      `Cart line for "${options.productName}" shows no variation details. Line: ${found.raw.slice(0, 200)}`,
    ).not.toBe('');

    if (options.variationToken) {
      expect(
        new RegExp(escapeRegExp(options.variationToken).replace(/\s+/g, '\\s*'), 'i').test(
          `${found.details} ${found.raw}`,
        ),
        `Cart shows a different variation than the one selected. Expected it to mention ` +
          `"${options.variationToken}", got "${found.details}".`,
      ).toBe(true);
    }

    expect(found.quantity, 'Cart quantity').toBe(options.expectedQuantity);

    const subtotal = contents.subtotal ?? contents.total;
    expect(
      subtotal,
      `Cart subtotal is missing. Totals block: ${contents.rawTotals.slice(0, 300)}`,
    ).not.toBeNull();
    expect(subtotal ?? 0, 'Cart subtotal should be greater than zero').toBeGreaterThan(0);

    if (options.expectedUnitPrice !== null) {
      expect(
        found.linePrice,
        `Cart line has no price. Line: ${found.raw.slice(0, 200)}`,
      ).not.toBeNull();
      expect(
        found.linePrice as number,
        `Cart charges $${found.linePrice} but the product page quoted $${options.expectedUnitPrice} — ` +
          `the buy box and the cart disagree about which variation was added.`,
      ).toBeCloseTo(options.expectedUnitPrice, 2);
    }

    return contents;
  }

  /** Follows the Proceed to Checkout control. */
  async proceedToCheckout(): Promise<void> {
    await expect(this.checkoutButton, 'Proceed to Checkout button').toBeVisible();
    await Promise.all([
      this.page.waitForURL(/checkout/i, { timeout: 60_000 }),
      this.checkoutButton.click(),
    ]);
  }
}

/** Finds the amount in whichever totals row matches `label`. */
function findAmount(rows: string[], label: RegExp): number | null {
  const row = rows.find((r) => label.test(r));
  return row ? parseMoney(row) : null;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
