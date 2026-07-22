import { expect, type Locator, type Page, type Response } from '@playwright/test';
import { dismissOverlaysPersistently, hasBlockingOverlay } from '../overlays';
import { navigateAndMeasure, type PerformanceMetrics } from '../performance';
import { normalize, parseMoney } from '../text';

export interface SelectedVariation {
  /** How the variation was chosen — useful when triaging a layout change. */
  strategy: 'tier-card' | 'swatch' | 'native-select';
  /** The full label of whatever control was clicked. */
  label: string;
  /**
   * A short, distinctive token from the selection (`60 mg`, `2 Vials`) used to
   * confirm the cart received the same variation.
   *
   * The tier buy box and the hidden WooCommerce form describe the same variation
   * with different wording — "Pen with 1 Vial & 1 Pack of Needles / 60 mg" versus
   * "60 mg. (Pen with 1 Vial)" — so matching a dose/size token is far more
   * reliable than comparing the labels verbatim.
   */
  variationToken: string;
  /**
   * The variation id in the hidden WooCommerce form.
   *
   * Informational only: the tier buy box posts its own id, which is why the
   * price, not this value, is what the cart is checked against.
   */
  formVariationId: string;
  /** Price text shown for the selection, e.g. `Add to Cart — $249.99`. */
  priceText: string;
  /** The numeric price the shopper was quoted. */
  price: number | null;
}

/** Pulls a dose/size token ("60 mg", "2 Vials", "10 ml") out of a label. */
function extractVariationToken(label: string): string {
  const dose = label.match(/\b\d+(?:\.\d+)?\s*(?:mg|ml|mcg|g|iu)\b/i);
  if (dose?.[0]) return dose[0].replace(/\s+/g, ' ').trim();

  const count = label.match(/\b\d+\s*(?:vials?|packs?|capsules?|sprays?|pens?)\b/i);
  if (count?.[0]) return count[0].replace(/\s+/g, ' ').trim();

  return '';
}

const OUT_OF_STOCK_PATTERNS = [
  /out of stock/i,
  /sold out/i,
  /currently unavailable/i,
  /back\s?order/i,
];

/**
 * The Lavi MD product page.
 *
 * The store renders a bespoke "tier card" buy box (`.lmd-tier` / `#lmdCta`)
 * layered on top of the stock WooCommerce variation form. The stock form is
 * still present but visually hidden, and the custom UI keeps it in sync — so
 * the hidden `<select>` and `input[name=variation_id]` remain the source of
 * truth for *what* was selected, while the visible tier cards are what a
 * shopper actually clicks.
 *
 * Selection therefore tries three strategies in order of how a real customer
 * would interact: tier cards, then variation swatches, then the plain select.
 * A store-wide theme change breaks at most one of them.
 */
export class ProductPage {
  readonly title: Locator;
  readonly tierCards: Locator;
  readonly customAddToCart: Locator;
  readonly swatches: Locator;
  readonly nativeSelects: Locator;
  readonly standardAddToCart: Locator;
  readonly variationIdInput: Locator;
  readonly variationForm: Locator;
  readonly galleryImages: Locator;

  constructor(private readonly page: Page) {
    this.title = page.locator('h1.product_title, .product_title').first();
    this.tierCards = page.locator('button.lmd-tier');
    this.customAddToCart = page.locator('#lmdCta, button.lmd-cta').first();
    this.swatches = page.locator('ul.variable-items-wrapper li.variable-item');
    this.nativeSelects = page.locator('form.variations_form select[name^="attribute_"]');
    this.standardAddToCart = page.locator('button.single_add_to_cart_button').first();
    this.variationIdInput = page.locator('input[name="variation_id"]').first();
    this.variationForm = page.locator('form.variations_form').first();
    this.galleryImages = page.locator(
      '.woo-variation-gallery-wrapper img, .woocommerce-product-gallery img',
    );
  }

  async goto(url: string): Promise<{ metrics: PerformanceMetrics; status: number | null }> {
    const { response, metrics } = await navigateAndMeasure(this.page, url);
    await dismissOverlaysPersistently(this.page);
    return { metrics, status: response?.status() ?? null };
  }

  async productName(): Promise<string> {
    return (await this.title.innerText()).trim();
  }

  /**
   * Re-dismisses marketing overlays immediately before an interaction.
   *
   * The Klaviyo modal reappears on a timer, so clearing it once on arrival is
   * not enough — every click on the buy box clears it again first.
   */
  private async clearBlockingOverlays(): Promise<void> {
    if (await hasBlockingOverlay(this.page)) {
      await dismissOverlaysPersistently(this.page);
    }
  }

  /** Asserts the product identity block rendered: title, price and imagery. */
  async assertCoreContent(): Promise<void> {
    await expect(this.title, 'Product title should be visible').toBeVisible();
    const name = await this.productName();
    expect(name.length, `Product title looked empty on ${this.page.url()}`).toBeGreaterThan(2);

    const price = await this.priceText();
    expect(price, `No price found on ${this.page.url()}`).toMatch(/\$\s?\d/);

    await this.assertMainImageLoaded();
  }

  /**
   * Reads whichever price element the current layout uses.
   *
   * The tier layout puts the live price in the CTA ("Add to Cart — $249.99");
   * the stock layout uses `.woocommerce-variation-price` / `p.price`.
   */
  async priceText(): Promise<string> {
    const candidates = [
      this.page.locator('#lmdCta, button.lmd-cta').first(),
      this.page.locator('.lmd-tier.is-selected .lmd-total').first(),
      this.page.locator('.woocommerce-variation-price .price').first(),
      this.page.locator('.summary p.price, div.product > .price').first(),
    ];

    for (const candidate of candidates) {
      if (!(await candidate.isVisible().catch(() => false))) continue;
      const text = (await candidate.innerText()).replace(/\s+/g, ' ').trim();
      if (/\$\s?\d/.test(text)) return text;
    }
    return '';
  }

  /**
   * Asserts the main product image decoded successfully.
   *
   * `naturalWidth > 0` is the only reliable signal: a broken image still has a
   * bounding box and still passes a visibility check.
   */
  async assertMainImageLoaded(): Promise<void> {
    const count = await this.galleryImages.count();
    expect(count, `No product gallery images found on ${this.page.url()}`).toBeGreaterThan(0);

    const loaded = await this.galleryImages.first().evaluate((img: HTMLImageElement) => ({
      complete: img.complete,
      naturalWidth: img.naturalWidth,
      src: img.currentSrc || img.src,
    }));

    expect(
      loaded.naturalWidth,
      `Main product image failed to load (src: ${loaded.src})`,
    ).toBeGreaterThan(0);
  }

  /** Asserts a variation control exists in one of the supported layouts. */
  async assertVariationSelectorPresent(): Promise<void> {
    const tiers = await this.tierCards.count();
    const swatches = await this.swatches.count();
    const selects = await this.nativeSelects.count();

    expect(
      tiers + swatches + selects,
      `No variation selector found on ${this.page.url()} — expected tier cards, swatches or an attribute <select>.`,
    ).toBeGreaterThan(0);
  }

  /**
   * Asserts the product is purchasable.
   *
   * WooCommerce only renders availability text when there is something to say,
   * so "no text" means in stock. The check is therefore the absence of an
   * out-of-stock signal plus the presence of an enabled buy button.
   */
  async assertInStock(): Promise<void> {
    const availability = this.page.locator('.woocommerce-variation-availability, p.stock, .stock');
    const count = await availability.count();
    for (let i = 0; i < count; i += 1) {
      const el = availability.nth(i);
      if (!(await el.isVisible().catch(() => false))) continue;
      const text = (await el.innerText()).trim();
      const outOfStock = OUT_OF_STOCK_PATTERNS.find((p) => p.test(text));
      expect(outOfStock, `Product reports "${text}" on ${this.page.url()}`).toBeUndefined();
    }

    const buyButton = await this.resolveAddToCartButton();
    await expect(buyButton, 'Add to Cart button should be enabled').toBeEnabled();
  }

  /**
   * Selects the first available variation using whichever UI the page renders.
   *
   * Returns what was actually selected so the caller can assert the cart
   * received the same variation.
   */
  async selectFirstAvailableVariation(): Promise<SelectedVariation> {
    await this.clearBlockingOverlays();
    const tierCount = await this.tierCards.count();
    if (tierCount > 0) {
      return this.selectFirstTierCard();
    }

    const swatchCount = await this.swatches.count();
    if (swatchCount > 0) {
      return this.selectFirstSwatch();
    }

    return this.selectFirstNativeOption();
  }

  private async selectFirstTierCard(): Promise<SelectedVariation> {
    const card = this.tierCards.first();
    await card.scrollIntoViewIfNeeded();
    await expect(card, 'First tier card should be visible').toBeVisible();

    const label = normalize(await card.innerText());
    await card.click();

    /*
     * Wait for the card to report itself selected, then for the CTA to quote a
     * price. Polling on the real state beats a fixed sleep: it is faster when
     * the page is quick and still correct when it is slow.
     */
    await expect(card, 'Tier card should be marked selected after clicking').toHaveClass(
      /is-selected/,
      { timeout: 15_000 },
    );

    await expect
      .poll(async () => this.priceText(), {
        timeout: 15_000,
        message: 'Buy box never showed a price for the selected tier',
      })
      .toMatch(/\$\s?\d/);

    const priceText = await this.priceText();
    return {
      strategy: 'tier-card',
      label,
      variationToken: extractVariationToken(label),
      formVariationId: await this.variationId(),
      priceText,
      price: parseMoney(priceText),
    };
  }

  private async selectFirstSwatch(): Promise<SelectedVariation> {
    const swatch = this.swatches.filter({ hasNot: this.page.locator('.disabled') }).first();
    await swatch.scrollIntoViewIfNeeded();
    await swatch.click();
    await this.waitForVariationToResolve();

    const label = (await swatch.getAttribute('title')) ?? (await this.selectedVariationLabel());
    const priceText = await this.priceText();
    return {
      strategy: 'swatch',
      label,
      variationToken: extractVariationToken(label),
      formVariationId: await this.variationId(),
      priceText,
      price: parseMoney(priceText),
    };
  }

  private async selectFirstNativeOption(): Promise<SelectedVariation> {
    const select = this.nativeSelects.first();
    await expect(select, 'Variation <select> should exist').toHaveCount(1);

    const firstValue = await select
      .locator('option')
      .filter({ hasNotText: /^choose an option$/i })
      .first()
      .getAttribute('value');

    expect(firstValue, 'Variation select had no selectable option').toBeTruthy();
    await select.selectOption(firstValue as string);
    await this.waitForVariationToResolve();

    const label = await this.selectedVariationLabel();
    const priceText = await this.priceText();
    return {
      strategy: 'native-select',
      label,
      variationToken: extractVariationToken(label),
      formVariationId: await this.variationId(),
      priceText,
      price: parseMoney(priceText),
    };
  }

  /**
   * Waits for WooCommerce to resolve the chosen attributes into a concrete
   * variation. Until `variation_id` is populated, adding to cart is a no-op.
   */
  private async waitForVariationToResolve(timeoutMs = 20_000): Promise<void> {
    await expect
      .poll(async () => this.variationId(), {
        timeout: timeoutMs,
        message: 'WooCommerce never resolved the selected attributes into a variation id',
      })
      .not.toBe('');
  }

  async variationId(): Promise<string> {
    if ((await this.variationIdInput.count()) === 0) return '';
    const value = await this.variationIdInput.inputValue().catch(() => '');
    return value === '0' ? '' : value;
  }

  /**
   * The human-readable variation label, read from the hidden attribute select
   * so it matches what WooCommerce will print in the cart.
   */
  async selectedVariationLabel(): Promise<string> {
    if ((await this.nativeSelects.count()) === 0) return '';
    const select = this.nativeSelects.first();
    const label = await select
      .evaluate((el: HTMLSelectElement) => el.selectedOptions[0]?.textContent ?? '')
      .catch(() => '');
    return label.trim();
  }

  /** Returns whichever Add to Cart control this layout actually exposes. */
  async resolveAddToCartButton(): Promise<Locator> {
    if (await this.customAddToCart.isVisible().catch(() => false)) {
      return this.customAddToCart;
    }
    return this.standardAddToCart;
  }

  async assertAddToCartVisible(): Promise<void> {
    const button = await this.resolveAddToCartButton();
    await expect(button, 'Add to Cart button should be visible').toBeVisible();
  }

  /**
   * Adds the selected variation to the cart.
   *
   * The click is paired with a wait on the `wc-ajax=add_to_cart` response, and
   * the posted payload is returned. Asserting on the request rather than on a
   * timeout is what makes this step deterministic: a silently-failed add used
   * to look identical to a successful one until the cart page loaded empty.
   */
  async addToCart(): Promise<{ payload: string; status: number }> {
    await this.clearBlockingOverlays();
    const button = await this.resolveAddToCartButton();
    await button.scrollIntoViewIfNeeded();
    await expect(button, 'Add to Cart should be enabled before clicking').toBeEnabled();

    const addRequest = this.page
      .waitForResponse((r) => /wc-ajax=add_to_cart|[?&]add-to-cart=/.test(r.url()), {
        timeout: 45_000,
      })
      .catch(() => null);

    await button.click();
    const response = await addRequest;

    expect(
      response,
      'Add to Cart produced no add_to_cart request — the buy button is wired to nothing.',
    ).not.toBeNull();

    const addResponse = response as Response;
    const status = addResponse.status();
    expect(status, 'Add to Cart request failed').toBeLessThan(400);

    const payload = addResponse.request().postData() ?? '';

    /* The drawer animates in; wait for its content rather than a fixed delay. */
    await this.page
      .locator('#moderncart-slide-out-modal, .moderncart-slide-out-cart, .woocommerce-message')
      .first()
      .waitFor({ state: 'visible', timeout: 20_000 })
      .catch(() => undefined);

    return { payload, status };
  }
}
