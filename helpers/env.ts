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

const baseUrl = stripTrailingSlash(optional('BASE_URL', 'https://lavimd.store'));
const productUrl = optional('PRODUCT_URL', `${baseUrl}/product/glow-injection/`);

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
  productUrl,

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
    urls: optional('MERCHANT_CENTER_URLS', productUrl)
      .split(',')
      .map((u) => u.trim())
      .filter(Boolean),
    schemaRequired: optionalBoolean('MC_SCHEMA_REQUIRED', true),
  },

  performance: {
    ttfbBudgetMs: optionalNumber('PERF_BUDGET_TTFB_MS', 1500),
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
export function requirePaymentDomain(): string {
  const raw = required(
    'EXPECTED_PAYMENT_DOMAIN',
    'Set it to the hostname of your hosted payment page, e.g. `pay.processor.com`.',
  );
  return raw
    .replace(/^https?:\/\//, '')
    .replace(/\/.*$/, '')
    .toLowerCase();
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
