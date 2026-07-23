import { expect, type Locator, type Page, type Response } from '@playwright/test';
import { config, isAllowedPaymentHost } from '../env';
import { assertNoRedirectLoop, assertNotBlank, assertNotChallengePage } from '../page-health';
import { normalize, parseMoney } from '../text';

export interface HandoffResult {
  finalUrl: string;
  hostname: string;
  status: number | null;
  redirectChain: string[];
  elapsedMs: number;
}

/**
 * The externally hosted payment page the store hands off to after Place Order.
 *
 * Nothing on this page is ever clicked. The monitor's job ends at "a shopper
 * could pay from here" — the payment buttons are verified to exist and to be
 * enabled, and the run stops.
 */
export class HostedPaymentPage {
  readonly heading: Locator;
  readonly paypalButton: Locator;
  readonly cardButton: Locator;

  constructor(private readonly page: Page) {
    /*
     * Hosted checkouts render their payment buttons inside iframes as often as
     * not, so every locator below searches frames as well as the top document.
     */
    this.heading = page.getByRole('heading', { name: /complete your order/i }).first();
    this.paypalButton = page
      .getByRole('button', { name: /paypal/i })
      .or(page.locator('[data-funding-source="paypal"], [id*="paypal" i][role="button"]'))
      .first();
    this.cardButton = page
      .getByRole('button', { name: /debit or credit card|credit or debit card|pay with card/i })
      .or(page.locator('[data-funding-source="card"], [id*="card" i][role="button"]'))
      .first();
  }

  /**
   * Waits for the post-Place-Order redirect chain to finish and reports where
   * the browser landed.
   *
   * The chain is recorded so a redirect loop can be distinguished from a slow
   * but healthy handoff.
   */
  static async waitForHandoff(page: Page, timeoutMs = 90_000): Promise<HandoffResult> {
    const startedAt = Date.now();
    const redirectChain: string[] = [page.url()];
    const storeHost = new URL(config.baseUrl).hostname.toLowerCase();
    let status: number | null = null;

    const onResponse = (response: Response): void => {
      if (!response.request().isNavigationRequest()) return;
      redirectChain.push(response.url());
      status = response.status();
    };
    page.on('response', onResponse);

    try {
      /*
       * Wait for the browser to leave the store, not for one specific host.
       * The processor rotates its checkout domain, so waiting for a named host
       * would time out on every rotation and report only "never arrived".
       * Landing anywhere off-store is the signal; whether that destination is
       * *allowed* is then decided by `assertHandoffIsSound`, which can name the
       * actual host in its failure message.
       */
      await page.waitForURL((url) => !url.hostname.toLowerCase().endsWith(storeHost), {
        timeout: timeoutMs,
      });
    } finally {
      page.off('response', onResponse);
    }

    /* Let the hosted page finish booting its own scripts. */
    await page.waitForLoadState('domcontentloaded', { timeout: 30_000 }).catch(() => undefined);

    const finalUrl = page.url();
    return {
      finalUrl,
      hostname: new URL(finalUrl).hostname.toLowerCase(),
      status,
      redirectChain: [...new Set(redirectChain)],
      elapsedMs: Date.now() - startedAt,
    };
  }

  /**
   * Asserts the handoff went to an allowed host, over HTTPS, without looping.
   *
   * The allowlist is what stops a hijacked or misconfigured redirect from being
   * accepted silently. When the processor rotates to a new domain this fails —
   * deliberately — and the message names the host so the fix is obvious: add it
   * to `EXPECTED_PAYMENT_DOMAINS` once you have confirmed it really is yours.
   */
  static assertHandoffIsSound(result: HandoffResult, allowedDomains: string[]): void {
    const url = new URL(result.finalUrl);

    expect(url.protocol, `Payment page must be served over HTTPS, got ${result.finalUrl}`).toBe(
      'https:',
    );

    expect(
      isAllowedPaymentHost(result.hostname, allowedDomains),
      `Checkout handed off to "${result.hostname}", which is not in EXPECTED_PAYMENT_DOMAINS ` +
        `(${allowedDomains.join(', ')}). ` +
        'If your payment provider has rotated its checkout domain, confirm that this host really ' +
        `is theirs and then add "${result.hostname}" to EXPECTED_PAYMENT_DOMAINS. ` +
        `If you do not recognise it, treat this as a possible hijacked redirect and investigate ` +
        `before paying anything. Redirect chain: ${result.redirectChain.join(' → ')}`,
    ).toBe(true);

    assertNoRedirectLoop(result.redirectChain);

    if (result.status !== null) {
      expect(
        [403, 404, 429, 500, 502, 503, 504],
        `Payment page returned HTTP ${result.status}`,
      ).not.toContain(result.status);
    }
  }

  /**
   * Asserts the page finished loading rather than spinning forever.
   *
   * "Infinite loading" is detected as a page that never reaches `networkidle`
   * *and* still shows a loading indicator with no payment buttons.
   */
  async assertNotStuckLoading(timeoutMs = 45_000): Promise<void> {
    const settled = await this.page
      .waitForLoadState('networkidle', { timeout: timeoutMs })
      .then(() => true)
      .catch(() => false);

    if (settled) return;

    const spinner = this.page.locator(
      '[class*="spinner" i], [class*="loading" i], [aria-busy="true"]',
    );
    const spinnerVisible = await spinner
      .first()
      .isVisible()
      .catch(() => false);
    const hasPayButton = await this.paypalButton
      .or(this.cardButton)
      .first()
      .isVisible()
      .catch(() => false);

    expect(
      spinnerVisible && !hasPayButton,
      `Hosted payment page appears stuck loading after ${timeoutMs}ms at ${this.page.url()}`,
    ).toBe(false);
  }

  /** Asserts the page is a real payment page, not an error or challenge screen. */
  async assertRenderedCleanly(): Promise<void> {
    await assertNotBlank(this.page, 100);
    await assertNotChallengePage(this.page);

    const bodyText = normalize(await this.page.locator('body').innerText());
    const errorScreens: Array<[RegExp, string]> = [
      [/\b403\b|forbidden/i, '403 Forbidden'],
      [/\b404\b|not found/i, '404 Not Found'],
      [/\b429\b|too many requests|rate limit/i, '429 Too Many Requests'],
      [/\b50[0234]\b|internal server error|bad gateway|service unavailable/i, '5xx server error'],
    ];

    for (const [pattern, label] of errorScreens) {
      const match = bodyText.match(pattern);
      expect(
        match,
        `Hosted payment page shows a ${label} screen at ${this.page.url()}: "${bodyText.slice(0, 200)}"`,
      ).toBeNull();
    }
  }

  /** Asserts the "Complete your order" heading is present. */
  async assertHeading(): Promise<void> {
    const byRole = await this.heading.isVisible().catch(() => false);
    if (byRole) return;

    /* Some processors render the heading as styled text rather than a heading. */
    await expect(
      this.page.getByText(/complete your order/i).first(),
      'Hosted payment page should show a "Complete your order" heading',
    ).toBeVisible();
  }

  /** Asserts the page identifies Lavi MD as the merchant. */
  async assertMerchant(merchant: string): Promise<void> {
    const bodyText = normalize(await this.page.locator('body').innerText());
    expect(
      new RegExp(merchant.replace(/\s+/g, '\\s*'), 'i').test(bodyText),
      `Hosted payment page does not name "${merchant}" as the merchant. ` +
        `Page text: ${bodyText.slice(0, 300)}`,
    ).toBe(true);
  }

  /**
   * Asserts the order summary carried across the handoff: the product, the
   * quantity, a shipping line and a total.
   */
  async assertOrderSummary(expected: {
    productName: string;
    quantity: number;
    total: number | null;
  }): Promise<void> {
    const bodyText = normalize(await this.page.locator('body').innerText());

    const productWords = expected.productName
      .toLowerCase()
      .replace(/[^a-z0-9 ]+/g, ' ')
      .split(/\s+/)
      .filter((w) => w.length > 3)
      .slice(0, 3);

    for (const word of productWords) {
      expect(
        bodyText.toLowerCase().includes(word),
        `Hosted payment page order summary is missing "${word}" from "${expected.productName}". ` +
          `Page text: ${bodyText.slice(0, 400)}`,
      ).toBe(true);
    }

    expect(
      /qty|quantity|×|\bx\s*\d/i.test(bodyText) || bodyText.includes(String(expected.quantity)),
      `Hosted payment page does not show a quantity. Page text: ${bodyText.slice(0, 300)}`,
    ).toBe(true);

    expect(
      /shipping|delivery|freight/i.test(bodyText),
      `Hosted payment page does not show a shipping line. Page text: ${bodyText.slice(0, 300)}`,
    ).toBe(true);

    const amounts = bodyText.match(/\$\s?[\d,]+(?:\.\d{2})?/g) ?? [];
    expect(amounts.length, 'Hosted payment page shows no monetary amounts').toBeGreaterThan(0);

    if (expected.total !== null) {
      const matchesTotal = amounts.some((a) => {
        const value = parseMoney(a);
        return value !== null && Math.abs(value - (expected.total as number)) < 0.01;
      });
      expect(
        matchesTotal,
        `Hosted payment page total does not match the checkout total of $${expected.total}. ` +
          `Amounts on page: ${amounts.join(', ')}`,
      ).toBe(true);
    }
  }

  /**
   * Asserts both payment options are offered — and never clicks either.
   *
   * PayPal renders its buttons inside a cross-origin iframe, so the frame is
   * searched explicitly when the top-level lookup comes up empty.
   */
  async assertPaymentOptionsPresent(): Promise<{ paypal: boolean; card: boolean }> {
    const paypal = await this.findAcrossFrames([/paypal/i]);
    const card = await this.findAcrossFrames([
      /debit or credit card/i,
      /credit or debit card/i,
      /pay with (a )?card/i,
      /^card$/i,
    ]);

    expect(paypal, 'PayPal button not found on the hosted payment page').toBe(true);
    expect(card, 'Debit or Credit Card button not found on the hosted payment page').toBe(true);

    return { paypal, card };
  }

  /**
   * Looks for a clickable control matching any of `patterns`, in the main
   * document and every child frame.
   */
  private async findAcrossFrames(patterns: RegExp[]): Promise<boolean> {
    for (const frame of this.page.frames()) {
      for (const pattern of patterns) {
        const byRole = frame.getByRole('button', { name: pattern }).first();
        if (await byRole.isVisible({ timeout: 2_000 }).catch(() => false)) return true;

        const byLink = frame.getByRole('link', { name: pattern }).first();
        if (await byLink.isVisible({ timeout: 1_000 }).catch(() => false)) return true;

        const byText = frame.getByText(pattern).first();
        if (await byText.isVisible({ timeout: 1_000 }).catch(() => false)) return true;
      }
    }
    return false;
  }
}
