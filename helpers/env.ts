import * as dotenv from 'dotenv';

/*
 * Local runs read `.env`; CI and Checkly inject the same keys as real
 * environment variables. `dotenv` never overwrites an already-set variable, so
 * the platform always wins over a stale local file.
 */
dotenv.config();

export class MissingConfigError extends Error {
  constructor(key: string, hint: string) {
    super(`Missing required environment variable ${key}. ${hint}`);
    this.name = 'MissingConfigError';
  }
}

function required(key: string, hint: string): string {
  const value = process.env[key]?.trim();
  if (!value) {
    throw new MissingConfigError(key, hint);
  }
  return value;
}

function optional(key: string, fallback: string): string {
  const value = process.env[key]?.trim();
  return value && value.length > 0 ? value : fallback;
}

function optionalNumber(key: string, fallback: number): number {
  const raw = process.env[key]?.trim();
  if (!raw) return fallback;
  const parsed = Number(raw);
  if (Number.isNaN(parsed)) {
    throw new Error(`Environment variable ${key} must be a number, received "${raw}".`);
  }
  return parsed;
}

function optionalBoolean(key: string, fallback: boolean): boolean {
  const raw = process.env[key]?.trim().toLowerCase();
  if (!raw) return fallback;
  return raw === 'true' || raw === '1' || raw === 'yes';
}

function stripTrailingSlash(url: string): string {
  return url.replace(/\/+$/, '');
}

function csv(value: string): string[] {
  return value
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
}

const baseUrl = stripTrailingSlash(optional('BASE_URL', 'https://lavimd.store'));
const productUrl = optional('PRODUCT_URL', `${baseUrl}/product/glow-injection/`);

/**
 * The pool the checkout monitors buy from.
 *
 * Rotating across products is what catches a single broken variation, a
 * product-specific template fault or one item quietly going out of stock —
 * failures that a monitor pinned to one URL will never see. `PRODUCT_URL`
 * remains the fixed product used for visual baselines, which must not rotate.
 */
const productPool = (() => {
  const pool = csv(optional('PRODUCT_URLS', ''));
  return pool.length > 0 ? pool : [productUrl];
})();

export interface TestCustomer {
  firstName: string;
  lastName: string;
  email: string;
  phone: string;
  address: string;
  city: string;
  state: string;
  zip: string;
  country: string;
}

/**
 * Fully resolved, validated monitoring configuration.
 *
 * Only values that are safe to default are defaulted; anything that could point
 * a monitor at the wrong system (payment domain, API credentials) is demanded
 * explicitly at the point of use via the `require*` helpers below.
 */
export const config = {
  baseUrl,
  /** The fixed product used for visual baselines. */
  productUrl,
  /** The rotating pool the checkout monitors buy from. */
  productPool,

  urls: {
    home: `${baseUrl}/`,
    cart: `${baseUrl}/cart/`,
    checkout: optional('CHECKOUT_URL', `${baseUrl}/checkout/`),
  },

  /**
   * The synthetic customer. `Website Monitor` is intentionally recognisable in
   * the WooCommerce order list so a human never mistakes it for a real buyer.
   */
  customer: {
    firstName: 'Website',
    lastName: 'Monitor',
    email: optional('TEST_EMAIL', 'monitor@lavimd.store'),
    phone: optional('TEST_PHONE', '3105550147'),
    address: optional('TEST_ADDRESS', '1 Monitoring Way'),
    city: optional('TEST_CITY', 'Los Angeles'),
    state: optional('TEST_STATE', 'CA'),
    zip: optional('TEST_ZIP', '90210'),
    country: optional('TEST_COUNTRY', 'US'),
  } satisfies TestCustomer,

  /** Written into the order so cleanup can positively identify its own orders. */
  monitoringMarker: optional('MONITORING_MARKER', 'AUTOMATED-MONITORING-DO-NOT-SHIP'),

  woocommerce: {
    apiUrl: stripTrailingSlash(optional('WC_API_URL', `${baseUrl}/wp-json/wc/v3`)),
    consumerKey: process.env.WC_CONSUMER_KEY?.trim() ?? '',
    consumerSecret: process.env.WC_CONSUMER_SECRET?.trim() ?? '',
    skipCleanup: optionalBoolean('SKIP_ORDER_CLEANUP', false),
  },

  merchantCenter: {
    urls: csv(optional('MERCHANT_CENTER_URLS', productUrl)),
    /**
     * Whether a *completely absent* Product schema fails the run.
     *
     * Defaults to `false` because lavimd.store currently publishes none at all
     * (see README §"Structured data"). That is a real, documented gap — but it
     * is a static condition, not a regression, and alerting on it every six
     * hours would train people to ignore this monitor. Schema that is present
     * but broken or inconsistent still fails regardless of this flag, because
     * that *is* a regression. Flip to `true` once markup is in place.
     */
    schemaRequired: optionalBoolean('MC_SCHEMA_REQUIRED', false),
  },

  performance: {
    /** TTFB budget for cacheable pages: homepage, product, category. */
    ttfbBudgetMs: optionalNumber('PERF_BUDGET_TTFB_MS', 1500),
    /**
     * TTFB budget for pages WooCommerce excludes from page caching.
     *
     * Cart, checkout and wp-admin are rendered per-session on every request, so
     * they run an order of magnitude slower than the cached catalogue — around
     * 1.2–1.6s here versus ~70ms. Holding them to the cached budget produces
     * alerts on ordinary variance, which is how a monitor loses its audience.
     */
    ttfbUncachedBudgetMs: optionalNumber('PERF_BUDGET_TTFB_UNCACHED_MS', 4000),
    lcpBudgetMs: optionalNumber('PERF_BUDGET_LCP_MS', 4000),
    loadBudgetMs: optionalNumber('PERF_BUDGET_LOAD_MS', 30000),
    /**
     * Whether a load-time breach fails the run.
     *
     * Off by default. `loadEventEnd` waits for *every* subresource, including
     * the store's analytics, ad and chat beacons — one hung third-party request
     * pushes it past any budget while the store itself is perfectly healthy.
     * The value is always recorded; TTFB and LCP are what actually gate a run.
     */
    enforceLoadBudget: optionalBoolean('PERF_ENFORCE_LOAD_BUDGET', false),
    /**
     * Whether a budget breach fails the run, or only warns.
     *
     * Off by default. A single navigation timing cannot separate a slow store
     * from a busy runner — see the note on `assertWithinBudget`. Metrics are
     * always recorded and reported either way.
     */
    enforceBudgets: optionalBoolean('PERF_ENFORCE_BUDGETS', false),
  },

  visual: {
    maxDiffPixelRatio: optionalNumber('VISUAL_MAX_DIFF_PIXEL_RATIO', 0.02),
  },
} as const;

/**
 * The hostname the checkout is expected to hand off to. Required rather than
 * defaulted: a wrong value here would make Monitor #2 accept a redirect to an
 * attacker-controlled or misconfigured host.
 */
function normaliseHostname(raw: string): string {
  return raw
    .trim()
    .replace(/^https?:\/\//, '')
    .replace(/\/.*$/, '')
    .replace(/:\d+$/, '')
    .toLowerCase();
}

/**
 * The hostnames the checkout is allowed to hand off to.
 *
 * An allowlist rather than a single value because this store's processor
 * rotates its checkout domain. Pinning one hostname would fail every run after
 * a rotation; accepting any hostname would delete the protection entirely,
 * since the point of this check is to notice a redirect to a host that is not
 * the payment provider at all.
 *
 * So: rotations are handled by adding the new hostname here, and a redirect to
 * anywhere unlisted still fails loudly and names the host it landed on.
 *
 * `EXPECTED_PAYMENT_DOMAINS` (plural) is the current variable;
 * `EXPECTED_PAYMENT_DOMAIN` is still read so an existing single-value
 * configuration keeps working.
 */
export function requirePaymentDomains(): string[] {
  const raw = [
    ...csv(process.env.EXPECTED_PAYMENT_DOMAINS ?? ''),
    ...csv(process.env.EXPECTED_PAYMENT_DOMAIN ?? ''),
  ];

  const domains = [...new Set(raw.map(normaliseHostname).filter(Boolean))];

  if (domains.length === 0) {
    throw new MissingConfigError(
      'EXPECTED_PAYMENT_DOMAINS',
      'Set it to a comma-separated list of the hostnames your hosted payment page may use, ' +
        'e.g. `pay.processor.com,checkout.processor.com`. Every host your processor rotates ' +
        'through must be listed.',
    );
  }

  return domains;
}

/** True when `hostname` is one of the allowed payment hosts, or a subdomain of one. */
export function isAllowedPaymentHost(hostname: string, allowed: string[]): boolean {
  const host = normaliseHostname(hostname);
  return allowed.some((domain) => host === domain || host.endsWith(`.${domain}`));
}

export function requireWooCommerceCredentials(): { key: string; secret: string; apiUrl: string } {
  const key = required(
    'WC_CONSUMER_KEY',
    'Create a Read/Write REST API key under WooCommerce → Settings → Advanced → REST API.',
  );
  const secret = required('WC_CONSUMER_SECRET', 'It is shown once, when the API key is created.');
  return { key, secret, apiUrl: config.woocommerce.apiUrl };
}

export function hasWooCommerceCredentials(): boolean {
  return Boolean(config.woocommerce.consumerKey && config.woocommerce.consumerSecret);
}

export type MonitorConfig = typeof config;
