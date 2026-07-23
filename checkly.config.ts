import { defineConfig } from 'checkly';
import {
  AlertEscalationBuilder,
  type AlertChannel,
  EmailAlertChannel,
  Frequency,
  RetryStrategyBuilder,
  SmsAlertChannel,
} from 'checkly/constructs';
import * as dotenv from 'dotenv';

dotenv.config();

/**
 * Where alerts go.
 *
 * `sendRecovery: true` is the important flag: it closes the loop when the store
 * comes back, so whoever was paged is told the incident is over instead of
 * having to go and check.
 *
 * Each channel is only declared when its environment variable is set, so
 * `checkly deploy` never creates a channel pointing at a placeholder.
 */
const alertChannels: AlertChannel[] = [];

if (process.env.ALERT_EMAIL) {
  alertChannels.push(
    new EmailAlertChannel('lavimd-email-alerts', {
      address: process.env.ALERT_EMAIL,
      sendFailure: true,
      sendRecovery: true,
      sendDegraded: false,
      /* Warn about an expiring certificate long before shoppers see an error. */
      sslExpiry: true,
      sslExpiryThreshold: 30,
    }),
  );
}

if (process.env.ALERT_PHONE) {
  alertChannels.push(
    new SmsAlertChannel('lavimd-sms-alerts', {
      phoneNumber: process.env.ALERT_PHONE,
      sendFailure: true,
      sendRecovery: true,
      /* SSL warnings belong in email — an SMS 30 days out is just noise. */
      sendDegraded: false,
      sslExpiry: false,
    }),
  );
}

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
    { key: 'EXPECTED_PAYMENT_DOMAINS' },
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
    { key: 'PERF_BUDGET_TTFB_UNCACHED_MS' },
    { key: 'PERF_BUDGET_LCP_MS' },
    { key: 'PERF_BUDGET_LOAD_MS' },
    { key: 'PERF_ENFORCE_BUDGETS' },
    { key: 'PERF_ENFORCE_LOAD_BUDGET' },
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
        name: 'Checkout Health Desktop',
        pwProjects: 'checkout-health-desktop',
        frequency: Frequency.EVERY_30M,
        tags: ['lavimd', 'checkout', 'critical', 'desktop'],
      },
      {
        logicalId: 'checkout-health-mobile',
        name: 'Checkout Health Mobile',
        pwProjects: 'checkout-health-mobile',
        frequency: Frequency.EVERY_30M,
        tags: ['lavimd', 'checkout', 'critical', 'mobile'],
      },
      {
        logicalId: 'payment-handoff',
        name: 'Payment Handoff',
        pwProjects: 'payment-handoff',
        /*
         * Requested cadence was 4 hours. Checkly does not offer one: its
         * schedule steps are 30m, 1h, 2h, 3h, 6h, 12h, 24h.
         *
         * EVERY_6H chosen deliberately over EVERY_3H: this is the only monitor
         * that creates a real WooCommerce order, and 6h keeps that to 4
         * synthetic orders a day instead of 8. Detection of a broken payment
         * handoff is correspondingly slower — up to 6 hours plus the alert
         * threshold — which is the accepted trade.
         */
        frequency: Frequency.EVERY_6H,
        tags: ['lavimd', 'payment', 'critical', 'creates-order'],
      },
      {
        logicalId: 'visual-health',
        name: 'Visual Health',
        pwProjects: 'visual-health',
        frequency: Frequency.EVERY_6H,
        tags: ['lavimd', 'visual'],
      },
      {
        logicalId: 'merchant-landing-page-health',
        name: 'Merchant Landing Page Health',
        pwProjects: 'merchant-center',
        frequency: Frequency.EVERY_6H,
        tags: ['lavimd', 'merchant-center', 'seo'],
      },
    ],
  },

  cli: {
    runLocation: 'us-west-1',
    reporters: ['list'],
    retries: 0,
  },
});
