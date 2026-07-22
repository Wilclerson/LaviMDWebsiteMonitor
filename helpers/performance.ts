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
/**
 * Pages WooCommerce excludes from page caching, and which therefore get the
 * looser TTFB budget.
 *
 * Matched on the metric label rather than the URL so the caller stays in
 * control of the classification — a monitor measuring a bespoke uncached page
 * just labels it accordingly.
 */
const UNCACHED_LABELS = /cart|checkout|admin|account|order/i;

/** A single budget breach, in a form that can be reported or asserted on. */
export interface BudgetViolation {
  label: string;
  metric: 'ttfb' | 'lcp' | 'load';
  actualMs: number;
  budgetMs: number;
}

/** Returns every budget this measurement breached, without asserting. */
export function checkBudget(label: string, metrics: PerformanceMetrics): BudgetViolation[] {
  const { ttfbBudgetMs, ttfbUncachedBudgetMs, lcpBudgetMs, loadBudgetMs, enforceLoadBudget } =
    config.performance;

  const violations: BudgetViolation[] = [];
  const ttfbBudget = UNCACHED_LABELS.test(label) ? ttfbUncachedBudgetMs : ttfbBudgetMs;

  if (metrics.ttfbMs !== null && metrics.ttfbMs > ttfbBudget) {
    violations.push({ label, metric: 'ttfb', actualMs: metrics.ttfbMs, budgetMs: ttfbBudget });
  }
  if (metrics.lcpMs !== null && metrics.lcpMs > lcpBudgetMs) {
    violations.push({ label, metric: 'lcp', actualMs: metrics.lcpMs, budgetMs: lcpBudgetMs });
  }

  /*
   * Load time is recorded but excluded from the breach list unless explicitly
   * enabled: `loadEventEnd` waits on every subresource, including the store's
   * analytics and ad beacons, so one hung third-party request breaches any
   * budget while the store itself is perfectly healthy.
   */
  if (enforceLoadBudget && metrics.loadTimeMs !== null && metrics.loadTimeMs > loadBudgetMs) {
    violations.push({
      label,
      metric: 'load',
      actualMs: metrics.loadTimeMs,
      budgetMs: loadBudgetMs,
    });
  }

  return violations;
}

/**
 * Reports budget breaches — as a warning by default, as a failure on request.
 *
 * **Performance does not fail a functional monitor unless you ask it to.**
 * A single navigation timing cannot distinguish a slow store from a busy test
 * runner: measured TTFB on this project swung from 70ms to 1500ms purely from
 * CPU contention between back-to-back browser sessions, while the origin
 * measured a steady ~220ms throughout. Failing the checkout monitor on that
 * noise would page somebody about a broken checkout that is not broken, and
 * would bury a genuine cart outage in perf alerts.
 *
 * So the metrics are always collected, always printed and always attached —
 * and `PERF_ENFORCE_BUDGETS=true` turns them into alerts for anyone who wants
 * that trade-off.
 */
export function assertWithinBudget(label: string, metrics: PerformanceMetrics): BudgetViolation[] {
  const violations = checkBudget(label, metrics);
  if (violations.length === 0) return violations;

  const summary = violations
    .map((v) => `${v.metric.toUpperCase()} ${v.actualMs}ms > ${v.budgetMs}ms budget`)
    .join('; ');

  if (config.performance.enforceBudgets) {
    expect(violations, `${label}: performance budget exceeded — ${summary}`).toEqual([]);
  } else {
    // eslint-disable-next-line no-console -- surfaces in Checkly run logs
    console.warn(
      `[perf] WARN ${label}: ${summary}. Not failing the run — ` +
        'set PERF_ENFORCE_BUDGETS=true to alert on performance.',
    );
  }

  return violations;
}
