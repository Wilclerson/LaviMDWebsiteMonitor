import { defineConfig, devices } from '@playwright/test';
import { config } from './helpers/env';

/**
 * Playwright configuration for the Lavi MD monitoring platform.
 *
 * The same config drives local runs, GitHub Actions and Checkly: the
 * `playwrightChecks` in `checkly.config.ts` select projects from this file by
 * name, so a monitor behaves identically everywhere.
 */

/** Shared browser context settings for every storefront monitor. */
const storefrontUse = {
  baseURL: config.baseUrl,

  /* Evidence capture — see helpers/alerting.ts for the structured payload. */
  trace: 'retain-on-failure' as const,
  screenshot: 'only-on-failure' as const,
  video: 'off' as const,

  actionTimeout: 30_000,
  navigationTimeout: 60_000,

  ignoreHTTPSErrors: false,
  locale: 'en-US',
  timezoneId: 'America/Los_Angeles',
};

/*
 * Identify ourselves in the User-Agent so store analytics can exclude monitor
 * traffic. Deliberately *not* a custom request header: any non-safelisted
 * header forces a CORS preflight on every cross-origin asset, which breaks the
 * store's Google Fonts requests and produces console errors the monitor would
 * then report as a store fault.
 */
const monitorSuffix = 'LaviMD-Monitor/1.0 (+synthetic-monitoring)';

const desktop = {
  ...devices['Desktop Chrome'],
  viewport: { width: 1440, height: 900 },
  userAgent: `${devices['Desktop Chrome'].userAgent} ${monitorSuffix}`,
};

/*
 * Pixel 7 rather than a hand-rolled viewport: it brings the touch flags and
 * device scale factor with it, which is what makes the store serve its mobile
 * layout and the custom buy box switch to its stacked variant.
 */
const mobile = {
  ...devices['Pixel 7'],
  userAgent: `${devices['Pixel 7'].userAgent} ${monitorSuffix}`,
};

export default defineConfig({
  testDir: './tests',
  outputDir: './test-results',

  /* Monitors are sequential — they share a synthetic cart and session. */
  fullyParallel: false,
  workers: 1,

  forbidOnly: !!process.env.CI,

  /* Retry twice — a monitor should only alert on a repeatable failure. */
  retries: 2,

  timeout: 180_000,
  globalTimeout: 30 * 60_000,

  expect: {
    timeout: 20_000,
    toHaveScreenshot: {
      maxDiffPixelRatio: config.visual.maxDiffPixelRatio,
      animations: 'disabled',
      caret: 'hide',
      scale: 'css',
    },
  },

  reporter: process.env.CI
    ? [['list'], ['html', { open: 'never' }], ['github']]
    : [['list'], ['html', { open: 'never' }]],

  use: storefrontUse,

  projects: [
    {
      /*
       * Pure logic, no browser: the order-identity rules that decide whether a
       * production order may be cancelled. Fast enough to run on every commit.
       */
      name: 'unit',
      testMatch: /tests[\\/]unit[\\/].*\.spec\.ts/,
    },
    {
      name: 'checkout-health-desktop',
      testMatch: /checkout-health\.spec\.ts/,
      use: desktop,
    },
    {
      name: 'checkout-health-mobile',
      testMatch: /checkout-health\.spec\.ts/,
      use: mobile,
    },
    {
      name: 'payment-handoff',
      testMatch: /payment-handoff\.spec\.ts/,
      use: desktop,
    },
    {
      /* Baselines are only comparable at a fixed rendering surface. */
      name: 'visual-health',
      testMatch: /visual-health\.spec\.ts/,
      use: { ...desktop, deviceScaleFactor: 1 },
    },
    {
      name: 'merchant-center',
      testMatch: /merchant-center\.spec\.ts/,
      use: desktop,
    },
    {
      name: 'admin-health',
      testMatch: /admin-health\.spec\.ts/,
      use: desktop,
    },
  ],
});
