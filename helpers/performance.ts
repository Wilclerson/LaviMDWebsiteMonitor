import { expect, type Page, type Response, type TestInfo } from '@playwright/test';
import { config } from './env';

export interface PerformanceMetrics {
  url: string;
  /** Wall-clock time for the navigation call itself. */
  responseTimeMs: number;
  /** Time to first byte, from the Navigation Timing API. */
  ttfbMs: number | null;
  /** Largest Contentful Paint, when the browser reported one. */
  lcpMs: number | null;
  /** `loadEventEnd` relative to navigation start. */
  loadTimeMs: number | null;
  domContentLoadedMs: number | null;
  /** HTTP status of the main document. */
  status: number | null;
  transferredBytes: number | null;
}

/**
 * Reads Navigation Timing and the Largest Contentful Paint buffer.
 *
 * LCP is read from the buffered `largest-contentful-paint` entries rather than
 * a live observer so the value is available immediately after load without
 * padding every monitor with an artificial wait.
 */
async function readBrowserTimings(
  page: Page,
): Promise<
  Pick<
    PerformanceMetrics,
    'ttfbMs' | 'lcpMs' | 'loadTimeMs' | 'domContentLoadedMs' | 'transferredBytes'
  >
> {
  return page.evaluate(() => {
    const nav = performance.getEntriesByType('navigation')[0] as
      PerformanceNavigationTiming | undefined;

    /* Populated by the observer the `page` fixture installs; see helpers/fixtures.ts. */
    const observed = (window as Window & { __monitorLcp?: number }).__monitorLcp ?? 0;

    const round = (n: number | undefined | null): number | null =>
      typeof n === 'number' && Number.isFinite(n) && n >= 0 ? Math.round(n) : null;

    return {
      ttfbMs: round(nav ? nav.responseStart - nav.requestStart : null),
      lcpMs: observed > 0 ? round(observed) : null,
      loadTimeMs: round(nav?.loadEventEnd && nav.loadEventEnd > 0 ? nav.loadEventEnd : null),
      domContentLoadedMs: round(nav?.domContentLoadedEventEnd ?? null),
      transferredBytes: round(nav?.transferSize ?? null),
    };
  });
}

/**
 * Navigates to `url` and returns both the response and a full metrics record.
 *
 * Navigation waits for `domcontentloaded` rather than `load`: the store carries
 * a long tail of analytics beacons that never settle, and waiting for them adds
 * minutes of noise to every run.
 */
export async function navigateAndMeasure(
  page: Page,
  url: string,
): Promise<{ response: Response | null; metrics: PerformanceMetrics }> {
  const startedAt = Date.now();
  const response = await page.goto(url, { waitUntil: 'domcontentloaded' });
  const responseTimeMs = Date.now() - startedAt;

  /* Give the browser a moment to flush the load event and settle LCP. */
  await page.waitForLoadState('load', { timeout: 30_000 }).catch(() => undefined);

  const timings = await readBrowserTimings(page);

  return {
    response,
    metrics: {
      url: page.url(),
      responseTimeMs,
      status: response?.status() ?? null,
      ...timings,
    },
  };
}

/** Collects timings for a page that has already been navigated to. */
export async function measureCurrentPage(
  page: Page,
  responseTimeMs = 0,
): Promise<PerformanceMetrics> {
  const timings = await readBrowserTimings(page);
  return { url: page.url(), responseTimeMs, status: null, ...timings };
}

/** Attaches metrics to the report and prints them so Checkly logs carry them. */
export async function recordMetrics(
  testInfo: TestInfo,
  label: string,
  metrics: PerformanceMetrics,
): Promise<void> {
  await testInfo.attach(`performance-${label}.json`, {
    body: JSON.stringify(metrics, null, 2),
    contentType: 'application/json',
  });
  // eslint-disable-next-line no-console -- Checkly surfaces stdout in run logs.
  console.log(
    `[perf] ${label} status=${metrics.status ?? 'n/a'} ttfb=${metrics.ttfbMs ?? 'n/a'}ms ` +
      `lcp=${metrics.lcpMs ?? 'n/a'}ms load=${metrics.loadTimeMs ?? 'n/a'}ms ` +
      `response=${metrics.responseTimeMs}ms url=${metrics.url}`,
  );
}

/**
 * Enforces the configured performance budgets.
 *
 * `null` metrics are skipped rather than failed: a browser that did not report
 * LCP (for example on a page with no contentful paint candidate) is not a
 * performance regression.
 */
export function assertWithinBudget(label: string, metrics: PerformanceMetrics): void {
  const { ttfbBudgetMs, lcpBudgetMs, loadBudgetMs, enforceLoadBudget } = config.performance;

  if (metrics.ttfbMs !== null) {
    expect(metrics.ttfbMs, `${label}: TTFB budget ${ttfbBudgetMs}ms`).toBeLessThanOrEqual(
      ttfbBudgetMs,
    );
  }
  if (metrics.lcpMs !== null) {
    expect(metrics.lcpMs, `${label}: LCP budget ${lcpBudgetMs}ms`).toBeLessThanOrEqual(lcpBudgetMs);
  }

  /*
   * Load time is always recorded but only gates the run when explicitly
   * enabled. `loadEventEnd` waits on every subresource, including the store's
   * analytics, ad and chat beacons — one hung third-party request pushes it
   * past any budget while the store itself is perfectly healthy. Budgeting it
   * by default means paging somebody for another company's outage.
   */
  if (metrics.loadTimeMs !== null && metrics.loadTimeMs > loadBudgetMs) {
    if (enforceLoadBudget) {
      expect(metrics.loadTimeMs, `${label}: load budget ${loadBudgetMs}ms`).toBeLessThanOrEqual(
        loadBudgetMs,
      );
    } else {
      // eslint-disable-next-line no-console -- surfaces in Checkly run logs
      console.warn(
        `[perf] ${label}: load time ${metrics.loadTimeMs}ms exceeded the ${loadBudgetMs}ms budget. ` +
          'Not failing the run — set PERF_ENFORCE_LOAD_BUDGET=true to make this an alert.',
      );
    }
  }
}
