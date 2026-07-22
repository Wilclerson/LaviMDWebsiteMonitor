import type { Page } from '@playwright/test';

export interface ProductStructuredData {
  source: 'json-ld' | 'microdata';
  name: string | null;
  price: string | null;
  priceCurrency: string | null;
  availability: string | null;
  image: string | null;
  sku: string | null;
}

interface JsonLdNode {
  '@type'?: string | string[];
  '@graph'?: JsonLdNode[];
  name?: string;
  sku?: string;
  image?: unknown;
  offers?: JsonLdNode | JsonLdNode[];
  price?: string | number;
  priceCurrency?: string;
  availability?: string;
  [key: string]: unknown;
}

function typesOf(node: JsonLdNode): string[] {
  const raw = node['@type'];
  if (!raw) return [];
  return (Array.isArray(raw) ? raw : [raw]).map((t) => String(t).toLowerCase());
}

/** Walks `@graph` and nested arrays to find every node of a given type. */
function collectNodes(input: unknown, acc: JsonLdNode[] = []): JsonLdNode[] {
  if (Array.isArray(input)) {
    for (const item of input) collectNodes(item, acc);
    return acc;
  }
  if (input && typeof input === 'object') {
    const node = input as JsonLdNode;
    acc.push(node);
    if (Array.isArray(node['@graph'])) collectNodes(node['@graph'], acc);
  }
  return acc;
}

function firstImage(image: unknown): string | null {
  if (typeof image === 'string') return image;
  if (Array.isArray(image)) return firstImage(image[0]);
  if (image && typeof image === 'object') {
    const url = (image as { url?: unknown }).url;
    return typeof url === 'string' ? url : null;
  }
  return null;
}

/**
 * Extracts Product structured data from a page.
 *
 * Both encodings Google accepts are supported: JSON-LD (what WooCommerce and
 * every major SEO plugin emit) and inline microdata (`itemtype=".../Product"`,
 * still used by older WooCommerce templates).
 */
export async function extractProductStructuredData(
  page: Page,
): Promise<ProductStructuredData | null> {
  const blocks = await page
    .locator('script[type="application/ld+json"]')
    .allTextContents()
    .catch(() => [] as string[]);

  for (const block of blocks) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(block);
    } catch {
      continue; /* A malformed block is reported by the caller's own assertion. */
    }

    const product = collectNodes(parsed).find((n) => typesOf(n).includes('product'));
    if (!product) continue;

    const offers = Array.isArray(product.offers) ? product.offers[0] : product.offers;

    return {
      source: 'json-ld',
      name: typeof product.name === 'string' ? product.name : null,
      price: offers?.price !== undefined ? String(offers.price) : null,
      priceCurrency: typeof offers?.priceCurrency === 'string' ? offers.priceCurrency : null,
      availability: typeof offers?.availability === 'string' ? offers.availability : null,
      image: firstImage(product.image),
      sku: typeof product.sku === 'string' ? product.sku : null,
    };
  }

  return extractMicrodata(page);
}

async function extractMicrodata(page: Page): Promise<ProductStructuredData | null> {
  return page.evaluate(() => {
    const scope = document.querySelector('[itemtype$="schema.org/Product"]');
    if (!scope) return null;

    const prop = (name: string): string | null => {
      const el = scope.querySelector(`[itemprop="${name}"]`);
      if (!el) return null;
      return (
        el.getAttribute('content') ??
        el.getAttribute('href') ??
        el.getAttribute('src') ??
        el.textContent?.trim() ??
        null
      );
    };

    return {
      source: 'microdata' as const,
      name: prop('name'),
      price: prop('price'),
      priceCurrency: prop('priceCurrency'),
      availability: prop('availability'),
      image: prop('image'),
      sku: prop('sku'),
    };
  });
}

/** True when the availability value means the product can be bought today. */
export function isAvailableForPurchase(availability: string | null): boolean {
  if (!availability) return false;
  return /instock|in_stock|limitedavailability|onlineonly|preorder|backorder/i.test(availability);
}

/** Reads the canonical URL declared by the page. */
export async function readCanonicalUrl(page: Page): Promise<string | null> {
  return page
    .locator('link[rel="canonical"]')
    .first()
    .getAttribute('href')
    .catch(() => null);
}

/** Reads the main product image and whether the browser decoded it. */
export async function readMainImage(page: Page): Promise<{ src: string; loaded: boolean } | null> {
  const image = page
    .locator('.woo-variation-gallery-wrapper img, .woocommerce-product-gallery img, .images img')
    .first();

  if ((await image.count()) === 0) return null;

  return image.evaluate((img: HTMLImageElement) => ({
    src: img.currentSrc || img.src,
    loaded: img.complete && img.naturalWidth > 0,
  }));
}
