import { test as base } from '@playwright/test';
import type { PerformanceMetrics } from './performance';

export interface StepRecord {
  name: string;
  startedAt: string;
  durationMs: number;
  status: 'passed' | 'failed';
  error?: string;
}

/**
 * Everything an on-call engineer needs to triage a failure, accumulated as the
 * run progresses.
 *
 * A monitor that only says "assertion failed" costs a human ten minutes of
 * digging. This carries the failed step, the product under test, the final URL
 * and the performance metrics so the alert itself answers the first questions.
 */
export class MonitorContext {
  readonly startedAt = new Date().toISOString();
  readonly steps: StepRecord[] = [];
  readonly metrics: Record<string, PerformanceMetrics> = {};

  /** Which of several rotating products this run happened to pick. */
  productUnderTest = '';
  productName = '';
  /** Desktop or mobile, so a device-specific failure is obvious from the alert. */
  device = '';
  /** The step currently executing — becomes `failedStep` if it throws. */
  currentStep = '';
  failedStep = '';

  constructor(readonly monitorName: string) {}

  recordMetrics(label: string, metrics: PerformanceMetrics): void {
    this.metrics[label] = metrics;
  }

  /** Records a step's outcome, and remembers the first one that failed. */
  recordStep(record: StepRecord): void {
    this.steps.push(record);
    if (record.status === 'failed' && !this.failedStep) {
      this.failedStep = record.name;
    }
  }

  /**
   * A one-line performance digest for the alert body.
   *
   * Compact on purpose: this lands in an email subject-adjacent position, and a
   * wall of JSON there is worse than nothing.
   */
  performanceSummary(): string {
    const entries = Object.entries(this.metrics);
    if (entries.length === 0) return 'none recorded';
    return entries
      .map(
        ([label, m]) =>
          `${label}: ttfb=${m.ttfbMs ?? 'n/a'}ms lcp=${m.lcpMs ?? 'n/a'}ms ` +
          `load=${m.loadTimeMs ?? 'n/a'}ms response=${m.responseTimeMs}ms`,
      )
      .join('\n  ');
  }
}

/**
 * Runs a named step, recording its outcome on the context.
 *
 * Wraps `test.step` rather than replacing it, so the Playwright report and
 * trace still show the step tree — this only adds the bookkeeping the alert
 * payload needs.
 */
export async function monitorStep<T>(
  context: MonitorContext,
  name: string,
  body: () => Promise<T>,
): Promise<T> {
  const startedAt = new Date().toISOString();
  const startedMs = Date.now();
  context.currentStep = name;

  try {
    const result = await base.step(name, body);
    context.recordStep({
      name,
      startedAt,
      durationMs: Date.now() - startedMs,
      status: 'passed',
    });
    return result;
  } catch (error) {
    context.recordStep({
      name,
      startedAt,
      durationMs: Date.now() - startedMs,
      status: 'failed',
      error: error instanceof Error ? error.message.split('\n')[0] : String(error),
    });
    throw error;
  }
}
