/** Collapses runs of whitespace so text assertions survive template reflows. */
export function normalize(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/**
 * Extracts every currency amount from a blob of text.
 *
 * WooCommerce renders sale prices as "was $289.99 now $249.99", so callers
 * usually want the *last* amount in an element rather than the first.
 */
export function parseMoneyAll(text: string): number[] {
  const matches = text.matchAll(/\$\s?([\d,]+(?:\.\d{2})?)/g);
  return [...matches]
    .map((m) => Number((m[1] ?? '').replace(/,/g, '')))
    .filter((n) => Number.isFinite(n));
}

/** The final currency amount in a string, or `null` when there is none. */
export function parseMoney(text: string): number | null {
  const all = parseMoneyAll(text);
  return all.length > 0 ? (all[all.length - 1] as number) : null;
}

/**
 * Reduces a product title to a comparable core.
 *
 * Cart and checkout render the same product with different decoration —
 * "GLOW Injection Pen (GHK-Cu + BPC-157 + TB-500) - 60 mg. (Pen with 1 Vial)"
 * versus the bare title — so comparisons use a stripped, lowercased form.
 */
export function productKey(title: string): string {
  return normalize(title)
    .toLowerCase()
    .replace(/[–—]/g, '-')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

/**
 * True when `haystack` contains the first few significant words of `needle`.
 *
 * Used to match a product title across pages without demanding byte equality,
 * which breaks the moment somebody edits a suffix in the product name.
 */
export function containsProduct(haystack: string, needle: string, words = 4): boolean {
  const needleKey = productKey(needle);
  const haystackKey = productKey(haystack);
  if (!needleKey) return false;
  if (haystackKey.includes(needleKey)) return true;

  const significant = needleKey
    .split(' ')
    .filter((w) => w.length > 2)
    .slice(0, words);
  return significant.length > 0 && significant.every((w) => haystackKey.includes(w));
}
