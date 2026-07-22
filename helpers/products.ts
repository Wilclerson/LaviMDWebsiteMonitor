import { config } from './env';

/**
 * Picks the product this run will buy.
 *
 * Selection is random across `PRODUCT_URLS` so that, over a day of 30-minute
 * runs, every product in the pool gets exercised — which is how a monitor
 * catches one item going out of stock or one product template breaking, rather
 * than only ever proving that a single hard-coded URL still works.
 *
 * Randomness is seeded from the clock rather than fixed: a deterministic
 * rotation would always test the same product at the same time of day, and a
 * product that breaks only during a nightly sync would be missed every time.
 * The chosen URL is recorded in the run context and printed, so any failure is
 * still exactly reproducible via `PRODUCT_URLS`.
 */
export function pickProductUrl(pool: readonly string[] = config.productPool): string {
  if (pool.length === 0) return config.productUrl;
  const index = Math.floor(Math.random() * pool.length);
  return pool[index] ?? config.productUrl;
}

/** A short, log-friendly label for a product URL. */
export function productLabel(url: string): string {
  try {
    return new URL(url).pathname.replace(/^\/product\//, '').replace(/\/$/, '') || url;
  } catch {
    return url;
  }
}
