import type { Page } from '@playwright/test';

/**
 * The store shows a Klaviyo email-capture modal and (occasionally) a cookie
 * banner. Both sit above the buy button, so a monitor that does not dismiss
 * them fails for reasons that have nothing to do with store health.
 *
 * Every dismissal is best-effort: a missing overlay is the normal case.
 */
const OVERLAY_DISMISSERS: Array<{ name: string; selector: string }> = [
  { name: 'klaviyo-close', selector: 'button.klaviyo-close-form' },
  { name: 'klaviyo-decline', selector: 'button:has-text("No, thanks")' },
  {
    name: 'klaviyo-dialog-close',
    selector: '[data-kl-scroll-locking-modal] button.klaviyo-close-form',
  },
  { name: 'moderncart-close', selector: 'button.moderncart-slide-out-header-close' },
  {
    name: 'cookie-dismiss',
    selector: '#cookie-notice .cn-set-cookie, .cookie-notice-container a.cn-set-cookie',
  },
  { name: 'generic-dialog-close', selector: '[role="dialog"] [aria-label="Close"]' },
];

/** Overlays that block interaction while they are on screen. */
const BLOCKING_OVERLAYS =
  '[data-kl-scroll-locking-modal], [role="dialog"][aria-label*="POPUP" i], .klaviyo-form';

export interface DismissResult {
  dismissed: string[];
}

/**
 * Closes any marketing overlay currently covering the page.
 *
 * Cookie banners are only ever *dismissed*, never accepted into extra tracking:
 * the selectors above close the notice without opting the synthetic session
 * into anything beyond what a normal visitor gets by default.
 */
export async function dismissOverlays(page: Page, timeoutMs = 1500): Promise<DismissResult> {
  const dismissed: string[] = [];

  for (const { name, selector } of OVERLAY_DISMISSERS) {
    const control = page.locator(selector).first();
    const visible = await control.isVisible({ timeout: timeoutMs }).catch(() => false);
    if (!visible) continue;
    const clicked = await control
      .click({ timeout: timeoutMs, noWaitAfter: true })
      .then(() => true)
      .catch(() => false);

    if (clicked) {
      dismissed.push(name);
      /* Wait for the thing to actually go away rather than guessing at a delay. */
      await control.waitFor({ state: 'hidden', timeout: timeoutMs }).catch(() => undefined);
    }
  }

  return { dismissed };
}

/**
 * Clears overlays and waits until nothing is intercepting clicks.
 *
 * Klaviyo injects its modal a second or two *after* load and animates it in, so
 * a single dismissal on arrival races the popup and loses. This retries until
 * the blocking overlay is actually gone, which is what the buy-box interactions
 * depend on.
 */
export async function dismissOverlaysPersistently(
  page: Page,
  attempts = 4,
): Promise<DismissResult> {
  const dismissed: string[] = [];

  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const result = await dismissOverlays(page);
    dismissed.push(...result.dismissed);

    const blocking = page.locator(BLOCKING_OVERLAYS).first();
    const stillBlocking = await blocking.isVisible().catch(() => false);
    if (!stillBlocking) break;

    /*
     * A backoff between attempts, not a guess at load time: Klaviyo injects its
     * modal on a timer, so the only way to clear it is to keep looking until it
     * has appeared and been closed.
     */
    await page.waitForTimeout(1200);
  }

  return { dismissed };
}

/**
 * True when a blocking overlay is still on screen — callers use this to decide
 * whether to re-run dismissal before an interaction.
 */
export async function hasBlockingOverlay(page: Page): Promise<boolean> {
  return page
    .locator(BLOCKING_OVERLAYS)
    .first()
    .isVisible()
    .catch(() => false);
}
