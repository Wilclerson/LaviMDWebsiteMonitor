import type { Page } from '@playwright/test';

export interface ProductStructuredData {
  source: 'json-ld' | 'microdata' | 'opengraph';
  name: string | null;
  price: string | null;
  priceCurrency: string | null;
  availability: string | null;
  image: string | null;
  sku: string | null;
}

/**
 * What a page publishes, and what it is missing.
 *
 * A bare `null` from extraction cannot distinguish "no markup at all" from
 * "markup present but malformed", and those need completely different
 * responses: the first is a static configuration gap, the second is a
 * regression worth alerting on.
 */
export interface StructuredDataAudit {
  /** Parsed Product data, from whichever encoding was found first. */
  product: ProductStructuredData | null;
  /** Encodings actually present on the page. */
  encodingsFound: string[];
  /** How many `application/ld+json` blocks exist, parseable or not. */
  jsonLdBlocks: number;
  /** Blocks that exist but failed to parse — always a real defect. */
  malformedJsonLdBlocks: string[];
  /** `@type` values seen in JSON-LD, so a page with Organization-but-no-Product is diagnosable. */
  jsonLdTypes: string[];
  /** Required Product fields that are absent. */
  missingFields: string[];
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
  return (await auditStructuredData(page)).product;
}

/**
 * Full structured-data audit: what is published, in what encoding, and what is
 * missing.
 *
 * Checks every encoding Google will accept, in the order of how much it trusts
 * them — JSON-LD, then microdata, then Open Graph `product:` meta tags. Being
 * exhaustive matters here: reporting "no Product schema" when the page in fact
 * publishes microdata would be a false failure, which is exactly what this
 * monitor must not produce.
 */
export async function auditStructuredData(page: Page): Promise<StructuredDataAudit> {
  const blocks = await page
    .locator('script[type="application/ld+json"]')
    .allTextContents()
    .catch(() => [] as string[]);

  const malformed: string[] = [];
  const types: string[] = [];
  let product: ProductStructuredData | null = null;

  for (const block of blocks) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(block);
    } catch (error) {
      /* A block that exists but will not parse is always a real defect. */
      malformed.push(
        `${error instanceof Error ? error.message : String(error)} :: ${block.slice(0, 120)}`,
      );
      continue;
    }

    const nodes = collectNodes(parsed);
    for (const node of nodes) types.push(...typesOf(node));

    if (product) continue;
    const match = nodes.find((n) => typesOf(n).includes('product'));
    if (match) product = jsonLdToProduct(match);
  }

  if (!product) product = await extractMicrodata(page);
  if (!product) product = await extractOpenGraphProduct(page);

  const encodings: string[] = [];
  if (blocks.length > 0) encodings.push('json-ld');
  if (product?.source === 'microdata') encodings.push('microdata');
  if (product?.source === 'opengraph') encodings.push('opengraph');

  return {
    product,
    encodingsFound: encodings,
    jsonLdBlocks: blocks.length,
    malformedJsonLdBlocks: malformed,
    jsonLdTypes: [...new Set(types)],
    missingFields: missingProductFields(product),
  };
}

/** The Product fields Merchant Center needs, and which of them are absent. */
export function missingProductFields(product: ProductStructuredData | null): string[] {
  if (!product) return ['name', 'offers.price', 'offers.availability', 'image'];
  const missing: string[] = [];
  if (!product.name) missing.push('name');
  if (!product.price) missing.push('offers.price');
  if (!product.availability) missing.push('offers.availability');
  if (!product.image) missing.push('image');
  return missing;
}

/** Flattens a JSON-LD Product node (and its first offer) into a flat record. */
function jsonLdToProduct(product: JsonLdNode): ProductStructuredData {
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

/**
 * Open Graph `product:` meta tags.
 *
 * Not schema.org and not a substitute for it, but Merchant Center's crawler
 * does read them when nothing better exists — so a page that has these is in a
 * meaningfully better position than one with nothing, and the audit should say
 * so rather than reporting a flat absence.
 */
async function extractOpenGraphProduct(page: Page): Promise<ProductStructuredData | null> {
  return page.evaluate(() => {
    const meta = (property: string): string | null =>
      document.querySelector<HTMLMetaElement>(
        `meta[property="${property}"], meta[name="${property}"]`,
      )?.content ?? null;

    const price = meta('product:price:amount');
    const availability = meta('product:availability');
    if (!price && !availability) return null;

    return {
      source: 'opengraph' as const,
      name: meta('og:title'),
      price,
      priceCurrency: meta('product:price:currency'),
      availability,
      image: meta('og:image'),
      sku: meta('product:retailer_item_id'),
    };
  });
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
