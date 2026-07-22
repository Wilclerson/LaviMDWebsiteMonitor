import { defineConfig } from 'checkly';
import {
  AlertEscalationBuilder,
  EmailAlertChannel,
  Frequency,
  RetryStrategyBuilder,
} from 'checkly/constructs';
import * as dotenv from 'dotenv';

dotenv.config();

/**
 * Where alerts go.
 *
 * `sendRecovery: true` is the important flag: it closes the loop when the store
 * comes back, so whoever was paged is told the incident is over instead of
 * having to go and check. Add Slack/PagerDuty by declaring more channels here
 * and listing them in `alertChannels` below.
 *
 * The channel is only declared when `ALERT_EMAIL` is set, so `checkly deploy`
 * never creates a channel pointing at a placeholder address.
 */
const alertChannels = process.env.ALERT_EMAIL
  ? [
      new EmailAlertChannel('lavimd-email-alerts', {
        address: process.env.ALERT_EMAIL,
        sendFailure: true,
        sendRecovery: true,
        sendDegraded: false,
        /* Warn about an expiring certificate long before shoppers see an error. */
        sslExpiry: true,
        sslExpiryThreshold: 30,
      }),
    ]
  : [];

/**
 * Checkly project definition — Infrastructure as Code for the Lavi MD monitors.
 *
 * Each monitor is a `playwrightCheck` that runs a *project* from
 * `playwright.config.ts`, so what Checkly executes in production is exactly
 * what runs locally and in CI.
 *
 * Deploy with `npm run checkly:deploy`. Nothing here contains a secret: every
 * sensitive value is read from the environment at deploy time and stored as a
 * locked Checkly environment variable.
 */

/**
 * Values the checks need at runtime.
 *
 * `locked: true` means Checkly stores the value write-only — it can be used by
 * a check but never read back out of the UI or the API.
 */
function checkEnvironment(): Array<{ key: string; value: string; locked?: boolean }> {
  const passthrough: Array<{ key: string; locked?: boolean }> = [
    { key: 'BASE_URL' },
    { key: 'PRODUCT_URL' },
    { key: 'PRODUCT_URLS' },
    { key: 'EXPECTED_PAYMENT_DOMAIN' },
    { key: 'WP_ADMIN_USER', locked: true },
    { key: 'WP_ADMIN_PASSWORD', locked: true },
    { key: 'TEST_EMAIL' },
    { key: 'TEST_PHONE' },
    { key: 'TEST_ADDRESS' },
    { key: 'TEST_CITY' },
    { key: 'TEST_STATE' },
    { key: 'TEST_ZIP' },
    { key: 'TEST_COUNTRY' },
    { key: 'WC_API_URL' },
    { key: 'WC_CONSUMER_KEY', locked: true },
    { key: 'WC_CONSUMER_SECRET', locked: true },
    { key: 'MONITORING_MARKER' },
    { key: 'MERCHANT_CENTER_URLS' },
    { key: 'MC_SCHEMA_REQUIRED' },
    { key: 'PERF_BUDGET_TTFB_MS' },
    { key: 'PERF_BUDGET_LCP_MS' },
    { key: 'PERF_BUDGET_LOAD_MS' },
    { key: 'VISUAL_MAX_DIFF_PIXEL_RATIO' },
  ];

  return passthrough
    .map(({ key, locked }) => ({ key, value: process.env[key] ?? '', locked }))
    .filter((entry) => entry.value !== '');
}

/**
 * Alert policy, applied to every check.
 *
 * `runBasedEscalation(3)` alerts only after three consecutive failed runs.
 * Combined with the two retries each run performs, a page must fail nine
 * consecutive attempts before anybody is woken up — which is what turns a
 * monitor into something people trust rather than mute.
 *
 * Recovery notifications are enabled on the alert channel (`sendRecovery`), so
 * an incident closes itself the moment the store comes back.
 */
const alertEscalationPolicy = AlertEscalationBuilder.runBasedEscalation(3, {
  amount: 2,
  interval: 15,
});

/**
 * Retry twice before reporting a run as failed.
 *
 * `sameRegion: false` re-runs from a different region, which distinguishes a
 * genuine outage from a bad path between one Checkly region and the store.
 */
const retryStrategy = RetryStrategyBuilder.linearStrategy({
  baseBackoffSeconds: 30,
  maxRetries: 2,
  maxDurationSeconds: 600,
  sameRegion: false,
});

export default defineConfig({
  projectName: 'Lavi MD Website Monitor',
  logicalId: 'lavimd-website-monitor',
  repoUrl: 'https://github.com/Wilclerson/LaviMDWebsiteMonitor',

  checks: {
    locations: ['us-west-1', 'us-east-1'],
    tags: ['lavimd', 'woocommerce', 'production'],
    environmentVariables: checkEnvironment(),
    retryStrategy,
    alertEscalationPolicy,
    alertChannels,

    playwrightConfigPath: './playwright.config.ts',
    /* Ship the helper library and snapshot baselines alongside the specs. */
    include: ['./helpers/**', './tests/**'],

    playwrightChecks: [
      /*
       * Desktop and mobile run as separate checks rather than one check with
       * two projects, so an alert names the device that broke and a
       * mobile-only regression cannot be hidden by a passing desktop run.
       */
      {
        logicalId: 'checkout-health-desktop',
        name: 'Monitor #1 — Checkout Health (desktop)',
        pwProjects: 'checkout-health-desktop',
        frequency: Frequency.EVERY_30M,
        tags: ['lavimd', 'checkout', 'critical', 'desktop'],
      },
      {
        logicalId: 'checkout-health-mobile',
        name: 'Monitor #1 — Checkout Health (mobile)',
        pwProjects: 'checkout-health-mobile',
        frequency: Frequency.EVERY_30M,
        tags: ['lavimd', 'checkout', 'critical', 'mobile'],
      },
      {
        logicalId: 'payment-handoff',
        name: 'Monitor #2 — Hosted Payment Handoff',
        pwProjects: 'payment-handoff',
        /*
         * Checkly has no 4-hour cadence — the supported steps are 3h, 6h, 12h.
         * 3h is the nearest option that does not *reduce* the requested
         * coverage; switch to `EVERY_6H` if eight synthetic orders a day is
         * more churn than the store wants.
         */
        frequency: Frequency.EVERY_3H,
        tags: ['lavimd', 'payment', 'critical', 'creates-order'],
      },
      {
        logicalId: 'visual-health',
        name: 'Monitor #3 — Visual Health',
        pwProjects: 'visual-health',
        frequency: Frequency.EVERY_6H,
        tags: ['lavimd', 'visual'],
      },
      {
        logicalId: 'merchant-center-health',
        name: 'Merchant Center Health',
        pwProjects: 'merchant-center',
        frequency: Frequency.EVERY_6H,
        tags: ['lavimd', 'merchant-center', 'seo'],
      },
      {
        logicalId: 'admin-health',
        name: 'Admin Health',
        pwProjects: 'admin-health',
        /*
         * Once a day. The back office only needs to work during working hours,
         * and a 24-hour cadence means the check lands each morning — before
         * anyone tries to ship the day's orders and discovers the hard way
         * that a plugin update broke the Orders screen overnight.
         */
        frequency: Frequency.EVERY_24H,
        tags: ['lavimd', 'admin', 'back-office'],
      },
    ],
  },

  cli: {
    runLocation: 'us-west-1',
    reporters: ['list'],
    retries: 0,
  },
});
