import type { ConsoleMessage, Page, Request, Response, TestInfo } from '@playwright/test';

export interface ConsoleEntry {
  type: string;
  text: string;
  location: string;
  at: string;
}

export interface RequestFailure {
  url: string;
  method: string;
  errorText: string;
  resourceType: string;
  firstParty: boolean;
  at: string;
}

export interface HttpFailure {
  url: string;
  method: string;
  status: number;
  resourceType: string;
  firstParty: boolean;
  at: string;
}

export interface DiagnosticsSummary {
  consoleErrors: ConsoleEntry[];
  pageErrors: ConsoleEntry[];
  requestFailures: RequestFailure[];
  httpFailures: HttpFailure[];
  finalUrl: string;
}

/**
 * Third-party hosts whose failures say nothing about store health.
 *
 * Analytics, ad and chat beacons are routinely aborted by the browser when a
 * page navigates away, and several are blocked outright in Checkly's runners.
 * Alerting on them would make every monitor permanently red, so they are
 * recorded (they still show up in the attached JSON) but never fail a run.
 */
const IGNORED_HOST_PATTERNS: RegExp[] = [
  /(^|\.)google-analytics\.com$/,
  /(^|\.)googletagmanager\.com$/,
  /(^|\.)google\.com$/,
  /(^|\.)google\.[a-z.]+$/,
  /(^|\.)googleadservices\.com$/,
  /(^|\.)googlesyndication\.com$/,
  /(^|\.)doubleclick\.net$/,
  /(^|\.)facebook\.(com|net)$/,
  /(^|\.)klaviyo\.com$/,
  /(^|\.)tiktok\.com$/,
  /(^|\.)bing\.com$/,
  /(^|\.)clarity\.ms$/,
  /(^|\.)hotjar\.com$/,
  /(^|\.)openai\.com$/,
  /(^|\.)pinterest\.com$/,
  /(^|\.)snapchat\.com$/,
  /(^|\.)cdn\.jsdelivr\.net$/,
  /(^|\.)unpkg\.com$/,
  /(^|\.)stats\.wp\.com$/,
  /(^|\.)s\.w\.org$/,
  /(^|\.)gstatic\.com$/,
  /(^|\.)googleapis\.com$/,
  /(^|\.)cloudflare\.com$/,
  /(^|\.)jsdelivr\.net$/,
];

/**
 * Console noise emitted by third-party tags rather than by the store itself.
 */
const IGNORED_CONSOLE_PATTERNS: RegExp[] = [
  /ERR_BLOCKED_BY_CLIENT/i,
  /net::ERR_ABORTED/i,
  /third-party cookie/i,
  /Tracking Prevention blocked/i,
  /preloaded using link preload but not used/i,
  /was preloaded using link preload/i,
];

/** Every absolute URL mentioned anywhere in a console message. */
const URL_IN_TEXT = /https?:\/\/[^\s'"()<>]+/g;

/**
 * `ERR_ABORTED` almost always means "the browser cancelled a beacon because we
 * navigated away". It is not evidence of a broken store, so it is collected but
 * not treated as a failure.
 */
const BENIGN_NETWORK_ERRORS =
  /ERR_ABORTED|ERR_BLOCKED_BY_CLIENT|ERR_BLOCKED_BY_RESPONSE|ERR_NETWORK_IO_SUSPENDED|ERR_INTERNET_DISCONNECTED|ERR_NETWORK_CHANGED/i;

/**
 * Errors that mean the machine running the monitor lost connectivity, not that
 * the store broke.
 *
 * These fire when the runner's network adapter suspends or the connection
 * changes underneath the browser. Every request in flight fails at once, which
 * looks exactly like a total outage — so they are identified explicitly rather
 * than reported as a store fault.
 */
const RUNNER_NETWORK_LOSS =
  /ERR_NETWORK_IO_SUSPENDED|ERR_INTERNET_DISCONNECTED|ERR_NETWORK_CHANGED/i;

/** JS exceptions that are downstream symptoms of the runner losing the network. */
const NETWORK_SYMPTOM_ERRORS = /Failed to fetch|NetworkError|Load failed|ERR_NETWORK/i;

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return '';
  }
}

function isIgnoredHostname(host: string): boolean {
  return IGNORED_HOST_PATTERNS.some((p) => p.test(host));
}

function isIgnoredHost(url: string): boolean {
  return isIgnoredHostname(hostOf(url));
}

/**
 * Collects every signal a human would look at when triaging a failed monitor:
 * console errors, uncaught page errors, failed requests and 4xx/5xx responses.
 *
 * Instances are attached to the Playwright report by the `monitoredPage`
 * fixture, so a failing run always ships its own evidence.
 */
export class PageDiagnostics {
  private readonly consoleEntries: ConsoleEntry[] = [];
  private readonly pageErrorEntries: ConsoleEntry[] = [];
  private readonly failures: RequestFailure[] = [];
  private readonly httpErrors: HttpFailure[] = [];
  private readonly firstPartyHost: string;

  constructor(
    private readonly page: Page,
    baseUrl: string,
  ) {
    this.firstPartyHost = hostOf(baseUrl);
    page.on('console', this.onConsole);
    page.on('pageerror', this.onPageError);
    page.on('requestfailed', this.onRequestFailed);
    page.on('response', this.onResponse);
  }

  /**
   * A host counts as first-party when it is the store itself or one of its
   * subdomains — those are the only failures worth waking somebody up for.
   */
  private isFirstParty(url: string): boolean {
    return this.isFirstPartyHost(hostOf(url));
  }

  private onConsole = (message: ConsoleMessage): void => {
    if (message.type() !== 'error') return;
    const text = message.text();
    if (IGNORED_CONSOLE_PATTERNS.some((p) => p.test(text))) return;
    const loc = message.location();
    this.consoleEntries.push({
      type: message.type(),
      text: text.slice(0, 500),
      location: `${loc.url}:${loc.lineNumber}:${loc.columnNumber}`,
      at: new Date().toISOString(),
    });
  };

  private onPageError = (error: Error): void => {
    this.pageErrorEntries.push({
      type: 'pageerror',
      text: `${error.name}: ${error.message}`.slice(0, 500),
      location: (error.stack ?? '').split('\n')[1]?.trim() ?? '',
      at: new Date().toISOString(),
    });
  };

  private onRequestFailed = (request: Request): void => {
    const url = request.url();
    const errorText = request.failure()?.errorText ?? 'unknown';
    this.failures.push({
      url: url.slice(0, 300),
      method: request.method(),
      errorText,
      resourceType: request.resourceType(),
      firstParty: this.isFirstParty(url),
      at: new Date().toISOString(),
    });
  };

  private onResponse = (response: Response): void => {
    const status = response.status();
    if (status < 400) return;
    const url = response.url();
    this.httpErrors.push({
      url: url.slice(0, 300),
      method: response.request().method(),
      status,
      resourceType: response.request().resourceType(),
      firstParty: this.isFirstParty(url),
      at: new Date().toISOString(),
    });
  };

  dispose(): void {
    this.page.off('console', this.onConsole);
    this.page.off('pageerror', this.onPageError);
    this.page.off('requestfailed', this.onRequestFailed);
    this.page.off('response', this.onResponse);
  }

  /** Everything collected so far, including the noise, for the report artifact. */
  summary(): DiagnosticsSummary {
    return {
      consoleErrors: this.consoleEntries,
      pageErrors: this.pageErrorEntries,
      requestFailures: this.failures,
      httpFailures: this.httpErrors,
      finalUrl: this.page.url(),
    };
  }

  /**
   * True when this run lost its own network connectivity mid-flight.
   *
   * Used to avoid reporting the runner's problem as the store's.
   */
  runnerLostNetwork(): boolean {
    return this.failures.some((f) => RUNNER_NETWORK_LOSS.test(f.errorText));
  }

  /**
   * Uncaught JS exceptions — the store's own fault, with one exception.
   *
   * When the runner's network drops, every in-flight `fetch` rejects and the
   * store's scripts throw `TypeError: Failed to fetch` in bulk. Those are
   * symptoms of the runner, not defects in the store, so they are suppressed
   * *only* when a runner-side network loss was actually observed in the same
   * run. Any other uncaught error is still reported.
   */
  fatalJsErrors(): ConsoleEntry[] {
    if (!this.runnerLostNetwork()) return this.pageErrorEntries;
    return this.pageErrorEntries.filter((e) => !NETWORK_SYMPTOM_ERRORS.test(e.text));
  }

  /**
   * Console errors that are plausibly the store's own fault.
   *
   * A console error is attributed to whichever hosts it *mentions*, not just
   * where it was logged: a CORS or font-loading failure is reported against the
   * page URL but names the third-party resource in its text. If every host the
   * message references is somebody else's, the store is not at fault.
   */
  significantConsoleErrors(): ConsoleEntry[] {
    const lostNetwork = this.runnerLostNetwork();

    return this.consoleEntries.filter((entry) => {
      /* See `fatalJsErrors` — the runner's own network loss is not a store fault. */
      if (lostNetwork && NETWORK_SYMPTOM_ERRORS.test(entry.text)) return false;

      const referenced = [
        ...(entry.location.match(URL_IN_TEXT) ?? [entry.location]),
        ...(entry.text.match(URL_IN_TEXT) ?? []),
      ]
        .map(hostOf)
        .filter(Boolean);

      if (referenced.length === 0) return true; /* No URL at all — a real JS error. */
      if (referenced.some(isIgnoredHostname)) return false;
      return referenced.some((host) => this.isFirstPartyHost(host));
    });
  }

  private isFirstPartyHost(host: string): boolean {
    return host === this.firstPartyHost || host.endsWith(`.${this.firstPartyHost}`);
  }

  /** Hard network failures against the store's own domain. */
  significantRequestFailures(): RequestFailure[] {
    return this.failures.filter(
      (f) => f.firstParty && !isIgnoredHost(f.url) && !BENIGN_NETWORK_ERRORS.test(f.errorText),
    );
  }

  /** First-party 4xx responses (a missing asset, a broken AJAX endpoint). */
  clientErrors(): HttpFailure[] {
    return this.httpErrors.filter(
      (h) => h.firstParty && !isIgnoredHost(h.url) && h.status >= 400 && h.status < 500,
    );
  }

  /** First-party 5xx responses — PHP fatals, gateway timeouts, DB errors. */
  serverErrors(): HttpFailure[] {
    return this.httpErrors.filter((h) => h.firstParty && h.status >= 500);
  }

  /** Failed AJAX/fetch/XHR calls against the store — a broken checkout in disguise. */
  failedAjax(): Array<HttpFailure | RequestFailure> {
    const ajaxTypes = new Set(['xhr', 'fetch']);
    return [
      ...this.clientErrors().filter((h) => ajaxTypes.has(h.resourceType)),
      ...this.serverErrors().filter((h) => ajaxTypes.has(h.resourceType)),
      ...this.significantRequestFailures().filter((f) => ajaxTypes.has(f.resourceType)),
    ];
  }

  /** Attaches the raw diagnostics JSON to the Playwright/Checkly report. */
  async attachTo(testInfo: TestInfo, name = 'diagnostics'): Promise<void> {
    await testInfo.attach(`${name}.json`, {
      body: JSON.stringify(this.summary(), null, 2),
      contentType: 'application/json',
    });
  }
}

/** Renders a compact, greppable failure message for assertion output. */
export function formatEntries(
  entries: Array<{ url?: string; text?: string; status?: number }>,
): string {
  return entries
    .map((e) => (e.text ? e.text : `${e.status ?? ''} ${e.url ?? ''}`.trim()))
    .slice(0, 10)
    .map((line, i) => `  ${i + 1}. ${line}`)
    .join('\n');
}
