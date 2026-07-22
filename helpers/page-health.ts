import { expect, type Page } from '@playwright/test';
import { formatEntries, type PageDiagnostics } from './diagnostics';

/**
 * Text that only ever appears when WordPress or PHP has blown up. Matching on
 * body text rather than a status code matters because WordPress happily serves
 * a fatal error with HTTP 200.
 */
const WORDPRESS_FATAL_PATTERNS: RegExp[] = [
  /There has been a critical error on this website/i,
  /Fatal error\s*:/i,
  /Parse error\s*:/i,
  /Warning\s*:\s*[a-z_]+\(\).*on line \d+/i,
  /Notice\s*:\s*Undefined (variable|index|property)/i,
  /Deprecated\s*:\s*.*on line \d+/i,
  /Error establishing a database connection/i,
  /Briefly unavailable for scheduled maintenance/i,
  /call to a member function .* on null/i,
  /Allowed memory size of \d+ bytes exhausted/i,
  /Maximum execution time of \d+ seconds exceeded/i,
];

/**
 * Interstitials that mean we never reached the real page: WAF challenges, bot
 * checks and the hosting provider's own error screens.
 */
const CHALLENGE_PATTERNS: RegExp[] = [
  /Checking your browser before accessing/i,
  /Verifying you are human/i,
  /Enable JavaScript and cookies to continue/i,
  /Please complete the security check/i,
  /Access denied.*Hostinger/i,
  /Attention Required!\s*\|\s*Cloudflare/i,
  /Just a moment\.\.\./i,
  /captcha/i,
  /DDoS protection by/i,
];

/** WooCommerce error notices that indicate a broken storefront, not user error. */
const WOOCOMMERCE_ERROR_SELECTORS = [
  '.woocommerce-error',
  '.woocommerce-NoticeGroup-checkout .woocommerce-error',
  '.wc-block-components-notice-banner.is-error',
  'ul.woocommerce-error',
].join(', ');

export interface PageHealthOptions {
  /** Notice text that is expected on this page and must not fail the check. */
  allowedNotices?: RegExp[];
}

export class PageHealthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PageHealthError';
  }
}

/**
 * Asserts that the rendered page is not a WordPress fatal, a PHP warning dump
 * or a bot-challenge interstitial.
 */
export async function assertNoWordPressErrors(page: Page): Promise<void> {
  const bodyText = await page.locator('body').innerText();

  const fatals = WORDPRESS_FATAL_PATTERNS.filter((p) => p.test(bodyText));
  if (fatals.length > 0) {
    const excerpts = fatals
      .map((p) => bodyText.match(p)?.[0] ?? p.source)
      .map((m, i) => `  ${i + 1}. ${m.slice(0, 200)}`)
      .join('\n');
    throw new PageHealthError(`WordPress/PHP error rendered on ${page.url()}:\n${excerpts}`);
  }
}

/** Asserts the page is not a WAF/CAPTCHA/hosting challenge screen. */
export async function assertNotChallengePage(page: Page): Promise<void> {
  const title = await page.title();
  const bodyText = (await page.locator('body').innerText()).slice(0, 4000);
  const haystack = `${title}\n${bodyText}`;

  const hit = CHALLENGE_PATTERNS.find((p) => p.test(haystack));
  if (hit) {
    throw new PageHealthError(
      `Bot/WAF challenge page served at ${page.url()} (matched ${hit.source}). ` +
        `Title: "${title}".`,
    );
  }
}

/** Asserts the page actually rendered something rather than a blank shell. */
export async function assertNotBlank(page: Page, minChars = 200): Promise<void> {
  const bodyText = (await page.locator('body').innerText()).trim();
  if (bodyText.length < minChars) {
    throw new PageHealthError(
      `Blank or near-empty page at ${page.url()} — only ${bodyText.length} characters of visible text ` +
        `(expected at least ${minChars}).`,
    );
  }
}

/** Asserts WooCommerce is not showing an error notice to the shopper. */
export async function assertNoWooCommerceErrorNotices(
  page: Page,
  options: PageHealthOptions = {},
): Promise<void> {
  const notices = page.locator(WOOCOMMERCE_ERROR_SELECTORS);
  const count = await notices.count();
  if (count === 0) return;

  const texts: string[] = [];
  for (let i = 0; i < count; i += 1) {
    const notice = notices.nth(i);
    if (!(await notice.isVisible().catch(() => false))) continue;
    const text = (await notice.innerText()).trim().replace(/\s+/g, ' ');
    if (!text) continue;
    if (options.allowedNotices?.some((p) => p.test(text))) continue;
    texts.push(text.slice(0, 300));
  }

  if (texts.length > 0) {
    throw new PageHealthError(
      `WooCommerce error notice(s) on ${page.url()}:\n${texts.map((t, i) => `  ${i + 1}. ${t}`).join('\n')}`,
    );
  }
}

/**
 * The full clean-bill-of-health assertion used at every step of the checkout
 * walk-through: no JS exceptions, no failed store AJAX, no 4xx/5xx from the
 * store, no PHP errors, no Woo error notices, not a challenge page.
 */
export async function assertPageIsHealthy(
  page: Page,
  diagnostics: PageDiagnostics,
  options: PageHealthOptions = {},
): Promise<void> {
  await assertNotChallengePage(page);
  await assertNotBlank(page);
  await assertNoWordPressErrors(page);
  await assertNoWooCommerceErrorNotices(page, options);

  const jsErrors = diagnostics.fatalJsErrors();
  expect(jsErrors, `Uncaught JavaScript errors:\n${formatEntries(jsErrors)}`).toEqual([]);

  const consoleErrors = diagnostics.significantConsoleErrors();
  expect(consoleErrors, `First-party console errors:\n${formatEntries(consoleErrors)}`).toEqual([]);

  const serverErrors = diagnostics.serverErrors();
  expect(serverErrors, `5xx responses from the store:\n${formatEntries(serverErrors)}`).toEqual([]);

  const clientErrors = diagnostics.clientErrors();
  expect(clientErrors, `4xx responses from the store:\n${formatEntries(clientErrors)}`).toEqual([]);

  const ajaxFailures = diagnostics.failedAjax();
  expect(ajaxFailures, `Failed AJAX/fetch calls:\n${formatEntries(ajaxFailures)}`).toEqual([]);

  const networkFailures = diagnostics.significantRequestFailures();
  expect(
    networkFailures,
    `Failed first-party requests:\n${formatEntries(networkFailures.map((f) => ({ url: f.url, text: `${f.errorText} ${f.url}` })))}`,
  ).toEqual([]);
}

/**
 * Detects a redirect loop by comparing where we asked to go with where we
 * landed, and by counting how many times the same URL appears in the chain.
 */
export function assertNoRedirectLoop(chain: string[]): void {
  const counts = new Map<string, number>();
  for (const url of chain) {
    const normalised = url.split('#')[0] ?? url;
    counts.set(normalised, (counts.get(normalised) ?? 0) + 1);
  }
  const looping = [...counts.entries()].filter(([, n]) => n > 2);
  if (looping.length > 0) {
    throw new PageHealthError(
      `Redirect loop detected — ${looping
        .map(([url, n]) => `${url} seen ${n}×`)
        .join(', ')}. Full chain: ${chain.join(' → ')}`,
    );
  }
}
