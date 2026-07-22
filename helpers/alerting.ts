import type { Page, TestInfo } from '@playwright/test';
import type { PageDiagnostics } from './diagnostics';
import type { MonitorContext } from './monitor-context';

export interface AlertPayload {
  monitor: string;
  failedStep: string;
  productTested: string;
  productUrl: string;
  device: string;
  finalUrl: string;
  timestamp: string;
  durationMs: number;
  error: string;
  consoleErrors: string[];
  failedRequests: string[];
  httpErrors: string[];
  performance: Record<string, unknown>;
  artifacts: string[];
}

/**
 * Builds and attaches the alert payload for a failed run.
 *
 * Checkly surfaces two things when a check fails: the run's stdout and its
 * attachments. So the payload is emitted both ways — a human-readable block to
 * stdout (which lands in the alert email and the Checkly UI) and the same data
 * as JSON for anything programmatic downstream.
 *
 * Called unconditionally at the end of every test; it no-ops on success beyond
 * attaching the routine diagnostics.
 */
export async function reportRunOutcome(
  page: Page,
  testInfo: TestInfo,
  context: MonitorContext,
  diagnostics: PageDiagnostics,
): Promise<void> {
  const failed = testInfo.status !== testInfo.expectedStatus;

  /* The final URL is where the browser actually ended up, not where we aimed. */
  const finalUrl = safeUrl(page);

  await testInfo.attach('diagnostics.json', {
    body: JSON.stringify(diagnostics.summary(), null, 2),
    contentType: 'application/json',
  });
  await testInfo.attach('performance.json', {
    body: JSON.stringify(context.metrics, null, 2),
    contentType: 'application/json',
  });
  await testInfo.attach('final-url.txt', { body: finalUrl, contentType: 'text/plain' });

  if (!failed) return;

  /*
   * Playwright captures a failure screenshot itself, but only of the page as it
   * was when the test aborted. Capturing here as well guarantees one exists
   * even when the failure happened outside a page action (a timeout in a
   * fixture, an API assertion).
   */
  const screenshot = await page.screenshot({ fullPage: false }).catch(() => null);
  if (screenshot) {
    await testInfo.attach('failure-screenshot.png', {
      body: screenshot,
      contentType: 'image/png',
    });
  }

  const payload: AlertPayload = {
    monitor: context.monitorName,
    failedStep: context.failedStep || context.currentStep || 'unknown',
    productTested: context.productName || 'n/a',
    productUrl: context.productUnderTest || 'n/a',
    device: context.device || 'n/a',
    finalUrl,
    timestamp: new Date().toISOString(),
    durationMs: testInfo.duration,
    error: (testInfo.error?.message ?? 'unknown error').split('\n').slice(0, 4).join(' | '),
    consoleErrors: diagnostics
      .significantConsoleErrors()
      .map((e) => e.text)
      .slice(0, 10),
    failedRequests: diagnostics
      .significantRequestFailures()
      .map((f) => `${f.errorText} ${f.url}`)
      .slice(0, 10),
    httpErrors: [...diagnostics.serverErrors(), ...diagnostics.clientErrors()]
      .map((h) => `HTTP ${h.status} ${h.url}`)
      .slice(0, 10),
    performance: context.metrics,
    artifacts: testInfo.attachments.map((a) => a.name),
  };

  await testInfo.attach('alert.json', {
    body: JSON.stringify(payload, null, 2),
    contentType: 'application/json',
  });

  // eslint-disable-next-line no-console -- this block IS the alert body in Checkly.
  console.error(formatAlert(payload, context));
}

/** Renders the payload as the block that appears in the alert. */
function formatAlert(payload: AlertPayload, context: MonitorContext): string {
  const list = (label: string, items: string[]): string =>
    items.length === 0
      ? `  ${label}: none`
      : `  ${label}:\n${items.map((i) => `    - ${i}`).join('\n')}`;

  return [
    '',
    '================ MONITOR FAILURE ================',
    `  Monitor:      ${payload.monitor}`,
    `  Failed step:  ${payload.failedStep}`,
    `  Product:      ${payload.productTested}`,
    `  Product URL:  ${payload.productUrl}`,
    `  Device:       ${payload.device}`,
    `  Final URL:    ${payload.finalUrl}`,
    `  Timestamp:    ${payload.timestamp}`,
    `  Duration:     ${payload.durationMs}ms`,
    '',
    `  Error: ${payload.error}`,
    '',
    list('Console errors', payload.consoleErrors),
    list('Failed requests', payload.failedRequests),
    list('HTTP errors', payload.httpErrors),
    '',
    `  Performance:\n  ${context.performanceSummary()}`,
    '',
    `  Steps: ${context.steps
      .map((s) => `${s.status === 'passed' ? 'ok' : 'FAIL'} ${s.name} (${s.durationMs}ms)`)
      .join(' -> ')}`,
    '',
    `  Artifacts (screenshot, trace, diagnostics): ${payload.artifacts.join(', ')}`,
    '================================================',
    '',
  ].join('\n');
}

function safeUrl(page: Page): string {
  try {
    return page.url();
  } catch {
    return 'unavailable (page closed)';
  }
}
