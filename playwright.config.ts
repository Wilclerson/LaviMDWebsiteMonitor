import { defineConfig, devices } from '@playwright/test';
import { config } from './helpers/env';

/**
 * Playwright configuration for the Lavi MD monitoring platform.
 *
 * The same config is used for local runs, GitHub Actions and Checkly: the
 * Checkly `PlaywrightCheck` constructs in `checkly.config.ts` select individual
 * projects from this file by name, so a monitor behaves identically everywhere.
 */
export default defineConfig({
  testDir: './tests',
  outputDir: './test-results',

  /* Monitors are inherently sequential (they share a synthetic cart/session). */
  fullyParallel: false,
  workers: 1,

  /* Fail the build on a stray `test.only` left in a spec. */
  forbidOnly: !!process.env.CI,

  /* Retry twice — a monitor should only alert on a genuinely repeatable failure. */
  retries: 2,

  /* A full checkout walk-through on a heavy WooCommerce theme needs headroom. */
  timeout: 180_000,
  globalTimeout: 20 * 60_000,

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

  use: {
    baseURL: config.baseUrl,

    /* Evidence capture — see helpers/diagnostics.ts for the structured logs. */
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    video: 'off',

    actionTimeout: 30_000,
    navigationTimeout: 60_000,

    ignoreHTTPSErrors: false,
    locale: 'en-US',
    timezoneId: 'America/Los_Angeles',

    /*
     * Identify ourselves in the User-Agent so store analytics can exclude
     * monitor traffic. Deliberately *not* a custom request header: any
     * non-safelisted header forces a CORS preflight on every cross-origin
     * asset, which breaks the store's Google Fonts requests and produces
     * console errors the monitor would then report as a store fault.
     */
    userAgent: `${devices['Desktop Chrome'].userAgent} LaviMD-Monitor/1.0 (+synthetic-monitoring)`,
  },

  projects: [
    {
      name: 'checkout-health',
      testMatch: /checkout-health\.spec\.ts/,
      use: { ...devices['Desktop Chrome'], viewport: { width: 1440, height: 900 } },
    },
    {
      name: 'payment-handoff',
      testMatch: /payment-handoff\.spec\.ts/,
      use: { ...devices['Desktop Chrome'], viewport: { width: 1440, height: 900 } },
    },
    {
      name: 'visual-health',
      testMatch: /visual-health\.spec\.ts/,
      use: {
        ...devices['Desktop Chrome'],
        /* Pinned rendering surface — snapshots are only comparable at a fixed size. */
        viewport: { width: 1440, height: 900 },
        deviceScaleFactor: 1,
      },
    },
    {
      name: 'merchant-center',
      testMatch: /merchant-center\.spec\.ts/,
      use: { ...devices['Desktop Chrome'], viewport: { width: 1440, height: 900 } },
    },
  ],
});
