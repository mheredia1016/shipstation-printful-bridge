import { draftImageUrl } from './draft-image.js';
import {
  getArtworkFileId,
  loadArtworkMap,
  saveArtworkMap,
  setArtworkFileId
} from './artwork-map.js';

const BASE_URL = 'https://api.printful.com';

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

// Printful's allowances are per store, over a rolling 60-second window.
// This queue is shared by all requests in this Node process, including webhook traffic.
const printfulBuckets = new Map();
let printfulQueue = Promise.resolve();
let printfulCooldownUntil = 0;
let lastRateLogAt = 0;

function printfulCategory(path, method) {
  const clean = String(path).split('?')[0];
  if (/mockup-generator/i.test(clean)) return 'mockup';
  if (/^(POST|PUT|PATCH|DELETE)$/i.test(method) &&
      (/^\/store\/products(?:\/|$)/i.test(clean) || /^\/products(?:\/|$)/i.test(clean))) {
    return 'product-write';
  }
  return 'general';
}

function printfulWaitMs(response, attempt) {
  const after = response.headers.get('retry-after');
  if (after) {
    const seconds = Number(after);
    if (Number.isFinite(seconds)) return Math.max(1000, Math.ceil(seconds * 1000));
    const date = Date.parse(after);
    if (Number.isFinite(date)) return Math.max(1000, date - Date.now());
  }
  const reset = Number(response.headers.get('x-ratelimit-reset'));
  // Printful documents Reset as seconds remaining, NOT an epoch timestamp.
  if (Number.isFinite(reset) && reset >= 0) return Math.max(1000, Math.ceil(reset * 1000));
  return Math.min(60000, 2000 * (2 ** attempt));
}

function pacePrintful(config, category) {
  // Serialize only reservations, not the HTTP calls themselves.
  const prior = printfulQueue;
  let release;
  printfulQueue = new Promise(resolve => { release = resolve; });
  return prior.then(() => {
    const store = String(config.printfulStoreId || 'default');
    const now = Date.now();
    const configuredGeneral = Number(config.printfulGeneralRpm || 480);
    const configuredHeavy = Number(config.printfulHeavyRpm || 160);
    const generalLimit = Math.max(1, Math.min(600, configuredGeneral));
    const heavyLimit = Math.max(1, Math.min(200, configuredHeavy));
    const limits = [['general', generalLimit]];
    if (category !== 'general') limits.push([category, heavyLimit]);
    let scheduled = Math.max(now, printfulCooldownUntil);
    for (const [bucketName, limit] of limits) {
      const key = `${store}:${bucketName}`;
      const timestamps = printfulBuckets.get(key) || [];
      while (timestamps.length && timestamps[0] <= scheduled - 60000) timestamps.shift();
      if (timestamps.length >= limit) {
        scheduled = Math.max(scheduled, timestamps[timestamps.length - limit] + 60001);
      }
    }
    // Recheck at the final scheduled instant after all buckets have been considered.
    for (const [bucketName, limit] of limits) {
      const key = `${store}:${bucketName}`;
      const timestamps = printfulBuckets.get(key) || [];
      while (timestamps.length && timestamps[0] <= scheduled - 60000) timestamps.shift();
      if (timestamps.length >= limit) scheduled = Math.max(scheduled, timestamps[timestamps.length - limit] + 60001);
    }
    for (const [bucketName] of limits) {
      const key = `${store}:${bucketName}`;
      const timestamps = printfulBuckets.get(key) || [];
      timestamps.push(scheduled);
      printfulBuckets.set(key, timestamps);
    }
    release();
    return Math.max(0, scheduled - now);
  }, error => { release(); throw error; });
}

async function request(path, config, options = {}) {
  const maxRetries = Math.max(1, Number(config.apiMaxRetries || 6));
  const method = String(options.method || 'GET').toUpperCase();
  const category = printfulCategory(path, method);
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    const wait = await pacePrintful(config, category);
    if (wait > 0) await sleep(wait);
    // A concurrent 429 may have imposed a cooldown after this call reserved its slot.
    if (Date.now() < printfulCooldownUntil) await sleep(printfulCooldownUntil - Date.now());
    const response = await fetch(`${BASE_URL}${path}`, {
      ...options,
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        Authorization: `Bearer ${config.printfulToken}`,
        ...(config.printfulStoreId ? { 'X-PF-Store-ID': String(config.printfulStoreId) } : {}),
        ...(options.headers || {})
      }
    });
    const remaining = response.headers.get('x-ratelimit-remaining');
    const limit = response.headers.get('x-ratelimit-limit');
    const reset = response.headers.get('x-ratelimit-reset');
    const now = Date.now();
    if (remaining !== null && (now - lastRateLogAt >= 60000 || Number(remaining) <= 30)) {
      console.log(`[PRINTFUL RATE] ${category} ${method} ${path.split('?')[0]} | limit=${limit ?? '?'} remaining=${remaining} reset=${reset ?? '?'}s`);
      lastRateLogAt = now;
    }
    const raw = await response.text();
    let body;
    try { body = raw ? JSON.parse(raw) : {}; }
    catch { body = { raw }; }
    if (response.status === 429 && attempt < maxRetries) {
      const delay = printfulWaitMs(response, attempt) + Math.floor(Math.random() * 1000);
      printfulCooldownUntil = Math.max(printfulCooldownUntil, Date.now() + delay);
      console.warn(`[PRINTFUL 429] ${method} ${path} | retry in ${Math.ceil(delay / 1000)}s (attempt ${attempt + 1}/${maxRetries}); remaining=${remaining ?? '?'} reset=${reset ?? '?'}s`);
      await sleep(delay);
      continue;
    }
    if (!response.ok || (body.code && Number(body.code) >= 400)) {
      // Do not expose a Mexico recipient's RFC/CURP if Printful echoes it
      // in a validation error. Keep the HTTP status and a sanitized message.
      let detail = JSON.stringify(body).slice(0, 1600);
      try {
        const sentTaxNumber = JSON.parse(options.body || '{}')?.recipient?.tax_number;
        if (sentTaxNumber) detail = detail.split(String(sentTaxNumber)).join('[REDACTED]');
      } catch {}
      throw new Error(`Printful ${response.status}: ${detail}`);
    }
    return body;
  }
  throw new Error(`Printful request failed after ${maxRetries} retries: ${path}`);
}


const catalogVariantCache = new Map();

export function catalogProductIdForItem(item, config) {
  return /\byouth\b/i.test(String(item.name || "")) ? "732" : String(config.printfulCustomProductId);
}

export function normalizeSize(value) {
  const raw = String(value || '')
    .trim()
    .toLowerCase()
    .replace(/[\s_-]+/g, '');

  const aliases = {
    xsmall: 'XS', xs: 'XS', extrasmall: 'XS',
    xxsmall: 'XXS', xxs: 'XXS',
    small: 'S',
    s: 'S',
    medium: 'M',
    m: 'M',
    large: 'L',
    l: 'L',
    'x-large': 'XL',
    xlarge: 'XL',
    xl: 'XL',
    'xx-large': '2XL',
    xxlarge: '2XL',
    '2xl': '2XL',
    'xxx-large': '3XL',
    xxxlarge: '3XL',
    '3xl': '3XL',
    'xxxx-large': '4XL',
    xxxxlarge: '4XL',
    '4xl': '4XL',
    'xxxxx-large': '5XL',
    xxxxxlarge: '5XL',
    '5xl': '5XL', xxl: '2XL', xxxl: '3XL', xxxxl: '4XL', xxxxxl: '5XL', xxxxxxl: '6XL', xxxxxxlarge: '6XL', '6xl': '6XL'
  };

  return aliases[raw] || String(value || '').trim().toUpperCase();
}

async function getCatalogVariants(config, productId = config.printfulCustomProductId) {
  const key = String(productId);
  if (catalogVariantCache.has(key)) return catalogVariantCache.get(key);

  const body = await request(
    `/products/${encodeURIComponent(productId)}`,
    config
  );

  const result = body.result || body;
  const variants = Array.isArray(result.variants) ? result.variants : [];

  if (!variants.length) {
    throw new Error(
      `No catalog variants returned for Printful product ${productId}.`
    );
  }

  catalogVariantCache.set(key, variants);
  return variants;
}

export async function resolveCatalogVariantId(item, config) {
  const productId = catalogProductIdForItem(item, config);
  const orderedSize = normalizeSize(
    getOption(item, ['size', 'size property'])
  );

  const orderedColor = String(
    getOption(item, ['color', 'colour']) ||
    config.printfulFallbackColor ||
    'Black'
  ).trim();

  if (!orderedSize) {
    if (productId !== "732" && config.printfulCustomCatalogVariantId) {
      return Number(config.printfulCustomCatalogVariantId);
    }

    throw new Error(
      `No size found for SKU ${item.sku || '(no SKU)'}.`
    );
  }

  const variants = await getCatalogVariants(config, productId);
  const wantedColor = orderedColor.toLowerCase();

  let match = variants.find(variant => {
    const size = normalizeSize(variant.size);
    const color = String(variant.color || '').trim().toLowerCase();

    return size === orderedSize && color === wantedColor;
  });

  if (!match && config.printfulFallbackColor) {
    const fallbackColor = String(config.printfulFallbackColor)
      .trim()
      .toLowerCase();

    match = variants.find(variant => {
      const size = normalizeSize(variant.size);
      const color = String(variant.color || '').trim().toLowerCase();

      return size === orderedSize && color === fallbackColor;
    });
  }

  if (!match) {
    throw new Error(
      `No catalog variant found for ${orderedColor} / ${orderedSize} ` +
      `on Printful product ${productId} ` +
      `(SKU ${item.sku || '(no SKU)'}).`
    );
  }

  return Number(match.id);
}


let syncedStoreProductCache = {
  products: null,
  details: new Map()
};

let importRunCatalogRefreshUsed = false;
let importRunNegativeSkuCache = new Set();

export function beginPrintfulImportRun() {
  importRunCatalogRefreshUsed = false;
  importRunNegativeSkuCache = new Set();
}


function normalizedText(value) {
  return String(value || '').trim().toLowerCase();
}

function itemMatchesSyncedProductPilot(item, config) {
  const wantedSku = normalizedText(config.printfulSyncedProductTestSku);
  if (!wantedSku) return false;

  const oldSku = normalizedText(getOldSku(item));
  const currentSku = normalizedText(item.sku);
  return oldSku === wantedSku || currentSku === wantedSku;
}

let storeProductsCache = {
  expiresAt: 0,
  products: []
};

async function listAllStoreProducts(config, { force = false } = {}) {
  const now = Date.now();
  const ttlMs = Math.max(
    1,
    Number(config.printfulProductCacheMinutes || 10)
  ) * 60 * 1000;

  if (
    !force &&
    storeProductsCache.products.length &&
    storeProductsCache.expiresAt > now
  ) {
    return storeProductsCache.products;
  }

  const products = [];
  let offset = 0;
  const requestedLimit = 100;
  const seenOffsets = new Set();

  while (true) {
    if (seenOffsets.has(offset)) throw new Error(`Printful catalog pagination repeated offset ${offset}.`);
    seenOffsets.add(offset);
    const body = await request(
      `/store/products?limit=${requestedLimit}&offset=${offset}`,
      config
    );
    const page = Array.isArray(body?.result) ? body.result : [];
    products.push(...page);
    const total = Number(body?.paging?.total);
    const reportedOffset = Number(body?.paging?.offset);
    // Printful may cap the requested 100 at 20. Never assume requestedLimit
    // is the actual page size, or products after the first page disappear.
    const currentOffset = Number.isFinite(reportedOffset) && reportedOffset >= 0
      ? reportedOffset : offset;
    const nextOffset = currentOffset + page.length;
    if (!page.length || (Number.isFinite(total) && total >= 0 && nextOffset >= total)) break;
    if (nextOffset <= offset) throw new Error('Printful catalog pagination did not advance.');
    offset = nextOffset;
  }
  console.log(`[SYNCED PRODUCT CATALOG] Loaded ${products.length} Printful products across ${seenOffsets.size} pages.`);

  storeProductsCache = {
    products,
    expiresAt: now + ttlMs
  };

  return products;
}

async function getCachedStoreProduct(productId, config) {
  const key = String(productId);
  if (syncedStoreProductCache.details.has(key)) {
    return syncedStoreProductCache.details.get(key);
  }

  const details = await getStoreProduct(productId, config);
  syncedStoreProductCache.details.set(key, details);
  return details;
}

function storeProductName(product) {
  return String(
    product?.sync_product?.name ||
    product?.name ||
    product?.title ||
    ''
  ).trim();
}


function productSkuPrefix(product) {
  const name = storeProductName(product);
  const separator = name.indexOf('|');
  if (separator < 1) return '';
  return normalizedText(name.slice(0, separator));
}

async function findStoreProductBySkuPrefix(item, config) {
  // Old SKU is authoritative. Current ShipStation SKU is fallback only.
  const oldSku = normalizedText(getOldSku(item));
  const currentSku = normalizedText(item.sku);
  const wantedSkus = [...new Set([oldSku, currentSku].filter(Boolean))];

  if (!wantedSkus.length) return null;
  if (wantedSkus.every(sku => importRunNegativeSkuCache.has(sku))) return null;

  async function searchProducts(force) {
    // Search the Printful sync catalog by old SKU first. This endpoint was
    // verified against aew6154 and avoids dependence on product ordering.
    for (const wantedSku of wantedSkus) {
      const direct = await request(
        `/sync/products?search=${encodeURIComponent(wantedSku)}`,
        config
      );
      const directProducts = Array.isArray(direct?.result) ? direct.result : [];
      const exact = directProducts.filter(product => productSkuPrefix(product) === wantedSku);
      if (exact.length > 1) throw new Error(`Multiple Printful synced products use SKU prefix ${wantedSku}.`);
      if (exact.length === 1) {
        console.log(`[SYNCED PRODUCT DIRECT SEARCH] ${wantedSku} -> product_id=${exact[0].id}`);
        return {
          product: await getCachedStoreProduct(exact[0].id, config),
          matchedSku: wantedSku,
          matchedBy: wantedSku === oldSku ? 'old_sku' : 'current_sku'
        };
      }
    }
    const products = await listAllStoreProducts(config, { force });

    for (const wantedSku of wantedSkus) {
      const matches = products.filter(
        product => productSkuPrefix(product) === wantedSku
      );

      if (matches.length > 1) {
        throw new Error(
          `Multiple Printful products use SKU prefix ${wantedSku}: ` +
          matches.map(storeProductName).join(', ')
        );
      }

      if (matches.length === 1) {
        return {
          product: await getCachedStoreProduct(matches[0].id, config),
          matchedSku: wantedSku,
          matchedBy: wantedSku === oldSku ? 'old_sku' : 'current_sku'
        };
      }
    }

    return null;
  }

  // Fast path: use the cache.
  let found = await searchProducts(false);
  if (found) return found;

  // Critical behavior for newly-created Printful products:
  // if a SKU prefix wasn't found, refresh the Printful catalog immediately
  // and retry once instead of waiting for a Railway restart/redeploy.
  if (!importRunCatalogRefreshUsed) {
    importRunCatalogRefreshUsed = true;
    console.log(
      `[SYNCED PRODUCT CATALOG REFRESH] No cached Printful product for ` +
      `${oldSku || currentSku}; performing one catalog refresh for this run.`
    );
    found = await searchProducts(true);
    if (found) {
      console.log(`[SYNCED PRODUCT CATALOG REFRESH] Found ${found.matchedSku} after refresh.`);
      return found;
    }
  }

  wantedSkus.forEach(sku => importRunNegativeSkuCache.add(sku));
  console.log(
    `[SYNCED PRODUCT CATALOG MISS] ${oldSku || currentSku} not found; ` +
    `not refreshing the catalog again this run.`
  );
  return null;
}

function descriptorHasSize(descriptor, orderedSize) {
  const d = String(descriptor || '').toUpperCase();
  const size = String(orderedSize || '').toUpperCase();
  const tokens = d.split(/[^A-Z0-9]+/).filter(Boolean);
  return tokens.includes(size);
}

export async function resolveSyncedVariantFromProduct(item, product, config) {
  const productName = String(product?.sync_product?.name || product?.name || '(unnamed product)');
  const syncVariants = Array.isArray(product.sync_variants) ? product.sync_variants : [];

  if (!syncVariants.length) {
    throw new Error(`Printful product ${productName} has no sync variants.`);
  }

  const orderedSize = normalizeSize(getOption(item, ['size', 'size property']));
  const orderedColor = normalizedText(
    getOption(item, ['color', 'colour']) ||
    config.printfulFallbackColor ||
    'Black'
  );

  if (!orderedSize) {
    throw new Error(
      `No size found for ${getOldSku(item) || item.sku || '(no SKU)'} on ${productName}.`
    );
  }

  // Most Printful sync variants expose a readable variant name. Use it first,
  // which lets this work even when different synced products use different
  // garment catalog IDs.
  let match = syncVariants.find(syncVariant => {
    const descriptor = String(
      syncVariant?.name ||
      syncVariant?.variant_name ||
      ''
    );
    if (!descriptor) return false;
    const hasSize = descriptorHasSize(descriptor, orderedSize);
    const hasColor = !orderedColor || normalizedText(descriptor).includes(orderedColor);
    return hasSize && hasColor;
  });

  let catalog = null;

  // Safe size-only fallback:
  // Some synced Printful products expose variant names as only XS/S/M/L/XL
  // even though ShipStation still supplies a color (for example Black).
  // Only ignore color when the synced product itself does NOT expose any
  // meaningful color differentiation in its variant descriptors.
  if (!match) {
    const descriptorRows = syncVariants.map(syncVariant => ({
      syncVariant,
      descriptor: String(
        syncVariant?.name ||
        syncVariant?.variant_name ||
        ''
      ).trim()
    }));

    const descriptorsWithRequestedSize = descriptorRows.filter(row =>
      row.descriptor &&
      descriptorHasSize(row.descriptor, orderedSize)
    );

    const knownSizeTokens = new Set([
      'XXS', 'XS', 'S', 'M', 'L', 'XL',
      '2XL', '3XL', '4XL', '5XL', '6XL',
      'XXL', 'XXXL', 'XXXXL', 'XXXXXL',
      'YXS', 'YS', 'YM', 'YL', 'YXL'
    ]);

    // Printful often returns the full product name in each variant descriptor:
    // "aew6180 | Product Name / M"
    // For safety decisions, inspect only the variant portion after the final
    // slash. If there is no slash, fall back to the whole descriptor.
    const variantSuffix = descriptor => {
      const raw = String(descriptor || '').trim();
      const slash = raw.lastIndexOf('/');
      return (slash >= 0 ? raw.slice(slash + 1) : raw).trim();
    };

    const suffixIsSizeOnly = descriptor => {
      const suffix = variantSuffix(descriptor);
      const tokens = suffix
        .toUpperCase()
        .split(/[^A-Z0-9]+/)
        .filter(Boolean);

      return (
        tokens.length === 1 &&
        knownSizeTokens.has(tokens[0])
      );
    };

    const productExposesVariantAttributesBeyondSize =
      descriptorRows.some(row =>
        row.descriptor && !suffixIsSizeOnly(row.descriptor)
      );

    const sizeOnlyCandidates = descriptorsWithRequestedSize.filter(row =>
      suffixIsSizeOnly(row.descriptor) &&
      normalizeSize(variantSuffix(row.descriptor)) === orderedSize
    );

    if (
      !productExposesVariantAttributesBeyondSize &&
      sizeOnlyCandidates.length === 1
    ) {
      match = sizeOnlyCandidates[0].syncVariant;

      console.log(
        `[SYNCED PRODUCT SIZE-ONLY MATCH] ` +
        `${getOldSku(item) || item.sku || '(no SKU)'} | ` +
        `${orderedColor || 'unknown color'} / ${orderedSize} -> ` +
        `${variantSuffix(sizeOnlyCandidates[0].descriptor)} | ` +
        `Printful variant suffix is size-only; color safely ignored.`
      );
    }
  }

  // Compatibility fallback for the existing Gildan blank configuration.
  if (!match) {
    const catalogVariants = await getCatalogVariants(config, catalogProductIdForItem(item, config));
    const catalogById = new Map(
      catalogVariants.map(variant => [Number(variant.id), variant])
    );

    const candidates = syncVariants.map(syncVariant => ({
      syncVariant,
      catalog: catalogById.get(Number(syncVariant.variant_id))
    }));

    let resolved = candidates.find(row => {
      if (!row.catalog) return false;
      return normalizeSize(row.catalog.size) === orderedSize &&
        normalizedText(row.catalog.color) === orderedColor;
    });

    if (!resolved && config.printfulFallbackColor) {
      const fallbackColor = normalizedText(config.printfulFallbackColor);
      resolved = candidates.find(row => {
        if (!row.catalog) return false;
        return normalizeSize(row.catalog.size) === orderedSize &&
          normalizedText(row.catalog.color) === fallbackColor;
      });
    }

    if (resolved) {
      match = resolved.syncVariant;
      catalog = resolved.catalog;
    }
  }

  if (!match) {
    const available = syncVariants
      .map(v => v.name || v.variant_name || `variant_id=${v.variant_id}`)
      .join(', ');
    throw new Error(
      `No synced Printful variant found for ${orderedColor || 'unknown color'} / ` +
      `${orderedSize} on ${productName}. Available: ${available || 'none'}.`
    );
  }

  return {
    syncVariantId: Number(match.id),
    catalogVariantId: Number(match.variant_id),
    productId: Number(product?.sync_product?.id || product?.id || 0) || null,
    productName,
    color: catalog?.color || getOption(item, ['color', 'colour']) || config.printfulFallbackColor || '',
    size: catalog?.size ? normalizeSize(catalog.size) : orderedSize
  };
}

async function resolveAutomaticSyncedStoreVariant(item, config) {
  const found = await findStoreProductBySkuPrefix(item, config);
  if (!found) return null;

  const resolved = await resolveSyncedVariantFromProduct(item, found.product, config);
  return {
    ...resolved,
    matchedSku: found.matchedSku,
    matchedBy: found.matchedBy
  };
}

async function findStoreProductByName(productName, config) {
  const wanted = normalizedText(productName);
  if (!wanted) {
    throw new Error('PRINTFUL_SYNCED_PRODUCT_TEST_NAME is not configured.');
  }

  const products = await listAllStoreProducts(config);

  let match = products.find(product =>
    normalizedText(storeProductName(product)) === wanted
  );

  // Defensive fallback in case Printful returns only a shortened/altered
  // title in the list response. We still require one unambiguous match.
  if (!match) {
    const partials = products.filter(product => {
      const name = normalizedText(storeProductName(product));
      return name && (name.includes(wanted) || wanted.includes(name));
    });
    if (partials.length === 1) match = partials[0];
  }

  if (!match) {
    throw new Error(
      `Printful store product not found: ${productName}. ` +
      `Check that it exists in Printful store ${config.printfulStoreId || '(token default)'}.`
    );
  }

  return getCachedStoreProduct(match.id, config);
}

async function resolveSyncedStoreVariant(item, config) {
  const product = await findStoreProductByName(
    config.printfulSyncedProductTestName,
    config
  );

  const syncVariants = Array.isArray(product.sync_variants)
    ? product.sync_variants
    : [];

  if (!syncVariants.length) {
    throw new Error(
      `Printful product ${config.printfulSyncedProductTestName} has no sync variants.`
    );
  }

  const orderedSize = normalizeSize(getOption(item, ['size', 'size property']));
  const orderedColor = normalizedText(
    getOption(item, ['color', 'colour']) ||
    config.printfulFallbackColor ||
    'Black'
  );

  if (!orderedSize) {
    throw new Error(
      `No size found for synced-product pilot SKU ${getOldSku(item) || item.sku || '(no SKU)'}.`
    );
  }

  // The sync variant points to a Printful catalog variant_id. Reuse the
  // existing catalog data to identify the exact Black/size variant.
  const catalogVariants = await getCatalogVariants(config, catalogProductIdForItem(item, config));
  const catalogById = new Map(
    catalogVariants.map(variant => [Number(variant.id), variant])
  );

  const candidates = syncVariants.map(syncVariant => {
    const catalog = catalogById.get(Number(syncVariant.variant_id));
    return { syncVariant, catalog };
  });

  let match = candidates.find(({ catalog }) => {
    if (!catalog) return false;
    return normalizeSize(catalog.size) === orderedSize &&
      normalizedText(catalog.color) === orderedColor;
  });

  if (!match && config.printfulFallbackColor) {
    const fallbackColor = normalizedText(config.printfulFallbackColor);
    match = candidates.find(({ catalog }) => {
      if (!catalog) return false;
      return normalizeSize(catalog.size) === orderedSize &&
        normalizedText(catalog.color) === fallbackColor;
    });
  }

  if (!match) {
    const available = candidates
      .filter(({ catalog }) => catalog)
      .map(({ catalog }) => `${catalog.color} / ${normalizeSize(catalog.size)}`)
      .join(', ');

    throw new Error(
      `No synced Printful variant found for ${orderedColor || 'unknown color'} / ` +
      `${orderedSize} on ${config.printfulSyncedProductTestName}. ` +
      `Available: ${available || 'none could be resolved'}.`
    );
  }

  return {
    syncVariantId: Number(match.syncVariant.id),
    catalogVariantId: Number(match.syncVariant.variant_id),
    productId: Number(product?.sync_product?.id || product?.id || 0) || null,
    productName: String(product?.sync_product?.name || config.printfulSyncedProductTestName),
    color: match.catalog?.color || '',
    size: normalizeSize(match.catalog?.size)
  };
}



let storeArtworkScanCache = {
  completedAt: 0,
  scanned: false
};

function normalizeArtworkSku(value) {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/\.png$/i, '');
}

async function listStoreProductsPage(config, offset) {
  return request(
    `/store/products?limit=100&offset=${offset}`,
    config
  );
}

async function getStoreProduct(productId, config) {
  const body = await request(
    `/store/products/${encodeURIComponent(productId)}`,
    config
  );
  return body.result || body;
}

async function scanAttachedStoreArtwork(config, neededSkus = []) {
  const needed = new Set(
    neededSkus.map(normalizeArtworkSku).filter(Boolean)
  );

  const map = await loadArtworkMap(config.artworkMapFile);
  for (const sku of [...needed]) {
    if (getArtworkFileId(map, sku)) needed.delete(sku);
  }

  if (!needed.size) return map;

  const oneHour = 60 * 60 * 1000;
  if (
    storeArtworkScanCache.scanned &&
    Date.now() - storeArtworkScanCache.completedAt < oneHour
  ) {
    return map;
  }

  let offset = 0;
  for (let page = 0; page < config.printfulProductScanMaxPages && needed.size; page += 1) {
    const body = await listStoreProductsPage(config, offset);
    const products = Array.isArray(body.result) ? body.result : [];
    if (!products.length) break;
    const pageOffset = Number.isFinite(Number(body?.paging?.offset))
      ? Number(body.paging.offset) : offset;
    const nextOffset = pageOffset + products.length;

    for (const product of products) {
      if (!needed.size) break;

      const details = await getStoreProduct(product.id, config);
      const variants = Array.isArray(details.sync_variants)
        ? details.sync_variants
        : [];

      for (const variant of variants) {
        for (const file of variant.files || []) {
          const filenameSku = normalizeArtworkSku(file.filename);
          if (!filenameSku || !needed.has(filenameSku)) continue;
          if (!file.id || (file.status && file.status !== 'ok')) continue;

          setArtworkFileId(map, filenameSku, file.id, 'printful-store-product');
          needed.delete(filenameSku);
        }
      }

      if (config.printfulRequestDelayMs > 0) {
        await sleep(config.printfulRequestDelayMs);
      }
    }

    const total = Number(body?.paging?.total || 0);
    if (nextOffset <= offset || (total && nextOffset >= total)) break;
    offset = nextOffset;
  }

  await saveArtworkMap(config.artworkMapFile, map);
  storeArtworkScanCache = {
    scanned: true,
    completedAt: Date.now()
  };

  return map;
}



// Verify the complete saved production configuration on the exact synced variant.
// A valid Printful design can contain a `default` front file plus additional
// placements (back_large, sleeves, etc). `default` is not a preview and must
// not be discarded. Returning sync_variant_id alone makes Printful use the
// complete saved configuration, rather than rebuilding files individually.
export async function verifyMatchedSyncVariantArtwork(automatic, wantedSkus, config) {
  const wanted = [...new Set(wantedSkus.map(normalizeArtworkSku).filter(Boolean))];
  if (!wanted.length || !automatic?.productId || !automatic?.syncVariantId) return null;

  const details = await getCachedStoreProduct(automatic.productId, config);
  const variants = Array.isArray(details?.sync_variants) ? details.sync_variants : [];
  const matchedVariant = variants.find(variant => Number(variant.id) === Number(automatic.syncVariantId));
  if (!matchedVariant || matchedVariant.synced !== true || matchedVariant.is_ignored === true ||
      (matchedVariant.availability_status && matchedVariant.availability_status !== 'active')) return null;

  const productionFiles = (matchedVariant.files || []).filter(file =>
    String(file.type || '').toLowerCase() !== 'preview'
  );
  // All saved production placements must have a usable Printful file ID.
  // Never silently drop the back print or other placements.
  if (!productionFiles.length || productionFiles.some(file =>
    !Number(file.id) || file.is_temporary === true || file.temporary === true || file.status !== 'ok' || file.visible === false ||
    !(/^(default|front|back|sleeve|label|inside|outside|embroidery)/i.test(String(file.type || '')))
  )) {
    console.warn(`[SYNCED PRODUCTION CONFIG INCOMPLETE] ${automatic.matchedSku || wanted[0]} | sync_variant_id=${automatic.syncVariantId} | production_files=${productionFiles.length}`);
    return null;
  }

  // Verify that at least one saved production file belongs to the requested
  // SKU. Secondary files may use suffixes such as -BACK, -FRONT, __1_, etc.
  const matching = productionFiles.find(file => {
    const filename = String(file.filename || '').toLowerCase();
    return wanted.some(sku => {
      const escaped = sku.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      return new RegExp(`^${escaped}(?:\\.png|__|[-_][0-9]+(?:[-_.]|$)|[-_](?:front|back|sleeve)(?:[-_.]|$))`, 'i').test(filename);
    });
  });
  // Shared artwork is accepted only from the selected variant's own SKU,
  // with a matching SKU prefix and explicit color/garment filename tokens.
  const variantSku = String(matchedVariant.sku || '').toLowerCase();
  const alias = variantSku.match(/^(aew\d+)[-_]([a-z0-9]+)[-_](tee)[-_](?:xs|s|m|l|xl|2xl|3xl|4xl|5xl|6xl)$/i);
  const shared = alias && automatic.matchedBy && productionFiles.find(file =>
    String(file.filename || '').toLowerCase() === `${alias[1]}_${alias[2]}_${alias[3]}.png` &&
    normalizedText(automatic.color) === normalizedText(alias[2])
  );
  const verified = matching || shared;
  if (!verified) {
    console.warn(`[SYNCED PRODUCTION FILE NOT VERIFIED] ${automatic.matchedSku || wanted[0]} | sync_variant_id=${automatic.syncVariantId}`);
    return null;
  }

  console.log(`[SYNCED PRODUCTION CONFIG VERIFIED] ${automatic.matchedSku || wanted[0]} | sync_variant_id=${automatic.syncVariantId} | placements=${productionFiles.map(f => `${f.type}:${f.id}`).join(',')}`);
  return { sku: automatic.matchedSku || wanted[0], fileId: Number(verified.id), placements: productionFiles.map(f => f.type) };
}

async function discoverArtworkFromMatchedProduct(automatic, wantedSkus, config) {
  const wanted = new Set(wantedSkus.map(normalizeArtworkSku).filter(Boolean));
  if (!wanted.size || !automatic?.productId) return null;

  const map = await loadArtworkMap(config.artworkMapFile);
  for (const sku of wanted) {
    const existing = getArtworkFileId(map, sku);
    if (existing) return { sku, fileId: existing, source: 'artwork-map' };
  }

  const details = await getCachedStoreProduct(automatic.productId, config);
  const variants = Array.isArray(details?.sync_variants) ? details.sync_variants : [];

  for (const variant of variants) {
    for (const file of variant.files || []) {
      const filenameSku = normalizeArtworkSku(file.filename);
      if (!wanted.has(filenameSku)) continue;
      if (!file.id || (file.status && file.status !== 'ok')) continue;

      setArtworkFileId(map, filenameSku, file.id, 'matched-printful-store-product');
      await saveArtworkMap(config.artworkMapFile, map);

      console.log(
        `[ARTWORK AUTO-MAP] ${filenameSku}.png -> Printful file ${file.id} ` +
        `from matched synced product ${automatic.productName || automatic.productId}.`
      );
      return { sku: filenameSku, fileId: Number(file.id), source: 'matched-printful-store-product' };
    }
  }
  return null;
}

async function resolveArtworkFile(item, config) {
  const oldSku = getOldSku(item);
  const currentSku = String(item.sku || '').trim();
  const lookupSku = oldSku || currentSku;

  if (!lookupSku) {
    throw new Error(
      `No old SKU or current SKU found for ${item.name || 'item'}.`
    );
  }

  let map = await loadArtworkMap(config.artworkMapFile);
  let fileId = getArtworkFileId(map, lookupSku);

  if (!fileId) {
    map = await scanAttachedStoreArtwork(config, [lookupSku]);
    fileId = getArtworkFileId(map, lookupSku);
  }

  if (fileId) {
    return { type: 'id', id: fileId };
  }

  if (
    config.printfulMissingArtworkBehavior === 'placeholder' &&
    config.printfulCustomFileId
  ) {
    return { type: 'id', id: Number(config.printfulCustomFileId) };
  }

  if (
    config.printfulMissingArtworkBehavior === 'mockup' &&
    item.imageUrl
  ) {
    return {
      type: 'url',
      url: String(item.imageUrl).trim()
    };
  }

  throw new Error(
    `Artwork mapping missing for ${lookupSku}. ` +
    `The removed Printful /files endpoint cannot search unattached library files. ` +
    `Add the file ID through /api/artwork-map or attach ${lookupSku}.png ` +
    `to a Printful store product once so the bridge can discover it.`
  );
}

export async function discoverArtworkMappings(skus, config) {
  return scanAttachedStoreArtwork(config, skus);
}

export async function verifyPrintful(config) {
  const body = await request('/stores', config);
  return {
    connected: true,
    store: body.result || body
  };
}

export async function inspectSyncedProductTest(config) {
  if (!config.printfulSyncedProductTestSku || !config.printfulSyncedProductTestName) {
    return {
      configured: false,
      testSku: config.printfulSyncedProductTestSku || '',
      productName: config.printfulSyncedProductTestName || '',
      message: 'Set PRINTFUL_SYNCED_PRODUCT_TEST_SKU and PRINTFUL_SYNCED_PRODUCT_TEST_NAME.'
    };
  }

  const product = await findStoreProductByName(
    config.printfulSyncedProductTestName,
    config
  );
  const catalogVariants = await getCatalogVariants(config);
  const catalogById = new Map(
    catalogVariants.map(variant => [Number(variant.id), variant])
  );

  return {
    configured: true,
    testSku: config.printfulSyncedProductTestSku,
    productName: product?.sync_product?.name || config.printfulSyncedProductTestName,
    syncProductId: product?.sync_product?.id || product?.id || null,
    variants: (product.sync_variants || []).map(variant => {
      const catalog = catalogById.get(Number(variant.variant_id));
      return {
        syncVariantId: Number(variant.id),
        catalogVariantId: Number(variant.variant_id),
        color: catalog?.color || null,
        size: catalog ? normalizeSize(catalog.size) : null,
        synced: variant.synced ?? null
      };
    })
  };
}

function compact(object) {
  return Object.fromEntries(
    Object.entries(object).filter(([, value]) => value !== undefined && value !== null && value !== '')
  );
}

function getOption(item, wantedNames) {
  const wanted = wantedNames.map(name => name.toLowerCase());

  for (const option of item.options || []) {
    const name = String(option.name || option.Name || '').trim().toLowerCase();
    if (wanted.includes(name)) {
      return String(option.value || option.Value || '').trim();
    }
  }

  return '';
}


function getOldSku(item) {
  return getOption(item, ['old sku', 'old_sku', 'oldsku']);
}

function chooseVisibleSku(item, config) {
  const shopifySku = String(item.sku || '').trim();
  const oldSku = getOldSku(item);

  switch (config.printfulSkuSource) {
    case 'shopify':
      return shopifySku;
    case 'both':
      if (oldSku && shopifySku) return `${oldSku} (${shopifySku})`;
      return oldSku || shopifySku;
    case 'old_sku':
    default:
      return oldSku || shopifySku;
  }
}

function isRealProductItem(item) {
  const sku = String(item.sku || '').trim();
  const name = String(item.name || '').trim();

  if (!sku) return false;
  if (/^shop\d+$/i.test(name)) return false;
  if (/^aew[_-]?\d+$/i.test(name)) return false;
  if (/^\d+$/.test(name)) return false;

  return true;
}

function itemReference(item, index) {
  const title = String(item.name || `Item ${index + 1}`).trim();
  const sku = String(item.sku || `ITEM-${index + 1}`).trim();
  const size = getOption(item, ['size', 'size property']);
  const color = getOption(item, ['color', 'colour']);

  return [title, `SKU ${sku}`, size, color]
    .filter(Boolean)
    .join(' | ')
    .slice(0, 180);
}

function buildShipStationNotes(order) {
  const lines = [
    `ShipStation Order Number: ${order.orderNumber || order.orderId}`,
    `ShipStation Order ID: ${order.orderId}`,
    '',
    'ORIGINAL ITEMS — replace each placeholder before confirming:',
    ''
  ];

  for (const [index, item] of (order.items || []).filter(isRealProductItem).entries()) {
    const size = getOption(item, ['size', 'size property']);
    const color = getOption(item, ['color', 'colour']);

    lines.push(`${index + 1}. ${Number(item.quantity || 0)}x ${item.name || 'Unnamed item'}`);
    if (item.sku) lines.push(`SKU: ${item.sku}`);
    if (size) lines.push(`Size: ${size}`);
    if (color) lines.push(`Color: ${color}`);
    if (item.imageUrl) lines.push(`Image: ${item.imageUrl}`);

    for (const option of item.options || []) {
      const name = String(option.name || option.Name || '').trim();
      const value = String(option.value || option.Value || '').trim();
      if (!name || !value) continue;
      if (['size', 'size property', 'color', 'colour'].includes(name.toLowerCase())) continue;
      lines.push(`${name}: ${value}`);
    }

    lines.push('');
  }

  return lines.join('\n').slice(0, 9500);
}

export async function buildPrintfulOrder(group, config) {
  const primaryOrder = group.orders[0];
  const address = primaryOrder.shipTo || {};
  const originalOrderNumber = String(group.orderNumber);
  const safeSuffix = String(config.printfulOrderSuffix || '')
    .replace(/[^A-Za-z0-9_-]/g, '')
    .slice(0, 16);

  // Final production behavior: visible Printful order number matches ShipStation.
  const externalId = `${originalOrderNumber}${safeSuffix}`;

  const realItems = group.orders
    .flatMap(order => order.items || [])
    .filter(isRealProductItem);

  if (realItems.length === 0) {
    throw new Error(`ShipStation order ${originalOrderNumber} has no usable product items.`);
  }

  const notesOrder = {
    ...primaryOrder,
    orderNumber: originalOrderNumber,
    orderId: group.shipstationOrderIds.join(', '),
    items: realItems
  };

  return {
    external_id: externalId,
    shipping: 'STANDARD',
    recipient: compact({
      name: address.name,
      company: address.company,
      address1: address.street1,
      address2: address.street2,
      city: address.city,
      state_code: address.state,
      country_code: address.country,
      zip: address.postalCode,
      phone: address.phone,
      email: primaryOrder.customerEmail
    }),
    items: await Promise.all(realItems.map(async (item, index) => {
      const originalTitle = String(item.name || `Item ${index + 1}`).trim();

      // Automatic synced-product matching.
      // Printful naming convention: OLD-SKU | PRODUCT NAME
      // Old SKU is checked first; current ShipStation SKU is fallback.
      try {
        const automatic = await resolveAutomaticSyncedStoreVariant(item, config);
        if (automatic) {
          const oldSku = getOldSku(item);
          const currentSku = String(item.sku || '').trim();

          // v3.28: Prefer the exact existing synced variant when that SAME
          // variant contains the expected old/current SKU artwork. This keeps
          // Printful's saved placement, scale and print-area configuration.
          const verifiedSyncArtwork = await verifyMatchedSyncVariantArtwork(
            automatic,
            [oldSku, currentSku],
            config
          );

          if (verifiedSyncArtwork) {
            console.log(
              `[SYNCED VARIANT + VERIFIED ARTWORK + SAVED PLACEMENT] ${originalOrderNumber} | ` +
              `${automatic.matchedSku} (${automatic.matchedBy}) -> ${automatic.productName} | ` +
              `${automatic.color} / ${automatic.size} | sync_variant_id=${automatic.syncVariantId} | ` +
              `artwork_file_id=${verifiedSyncArtwork.fileId} | placements=${verifiedSyncArtwork.placements.join(',')}`
            );

            return {
              external_id: itemReference(item, index),
              sync_variant_id: automatic.syncVariantId,
              quantity: Math.max(1, Number(item.quantity || 1))
            };
          }

          // Keep the exact synced variant, but block confirmation of the whole order.
          console.warn(`[ARTWORK REVIEW REQUIRED] ${originalOrderNumber} | ${oldSku || currentSku} | sync_variant_id=${automatic.syncVariantId}`);
          return {
            external_id: itemReference(item, index),
            sync_variant_id: automatic.syncVariantId,
            quantity: Math.max(1, Number(item.quantity || 1)),
            [artworkReviewRequired]: true
          };
        }
      } catch (error) {
        if (!config.printfulSyncedProductFallback) throw error;
        console.warn(
          `[SYNCED PRODUCT AUTO FALLBACK] ${originalOrderNumber} | ` +
          `${getOldSku(item) || item.sku || '(no SKU)'} | ${error.message}`
        );
      }

      // Backward-compatible pilot for the existing aew6099 test product.
      // This can be removed later after that Printful product is renamed to
      // "aew6099 | ...".
      if (itemMatchesSyncedProductPilot(item, config)) {
        try {
          const synced = await resolveSyncedStoreVariant(item, config);
          console.log(
            `[SYNCED PRODUCT] ${originalOrderNumber} | ` +
            `${getOldSku(item) || item.sku} -> ${synced.productName} | ` +
            `${synced.color} / ${synced.size} | sync_variant_id=${synced.syncVariantId}`
          );

          return {
            external_id: itemReference(item, index),
            sync_variant_id: synced.syncVariantId,
            quantity: Math.max(1, Number(item.quantity || 1))
          };
        } catch (error) {
          if (!config.printfulSyncedProductFallback) throw error;
          console.warn(
            `[SYNCED PRODUCT FALLBACK] ${originalOrderNumber} | ` +
            `${getOldSku(item) || item.sku || '(no SKU)'} | ${error.message}`
          );
        }
      }

      const originalTitleForCustomItem = originalTitle;
      const sku = chooseVisibleSku(item, config);
      const baseTitle =
        config.printfulPrefixTitleWithSku && sku
          ? `${sku} • ${originalTitleForCustomItem}`
          : originalTitleForCustomItem;
      const title = `${config.printfulReviewPrefix || ''}${baseTitle}`.slice(0, 180);
      const quantity = Math.max(1, Number(item.quantity || 1));
      const reference = itemReference(item, index);
      const variantId = await resolveCatalogVariantId(item, config);

      const files = [];
      let mappedArtworkFileId = null;

      if (config.printfulUseArtworkMap) {
        const artworkMap = await loadArtworkMap(config.artworkMapFile);
        const oldSku = getOldSku(item);
        const currentSku = String(item.sku || '').trim();
        mappedArtworkFileId =
          getArtworkFileId(artworkMap, oldSku) ||
          getArtworkFileId(artworkMap, currentSku);
      }

      if (mappedArtworkFileId) {
        files.push({
          id: Number(mappedArtworkFileId),
          type: 'default'
        });
      } else if (config.printfulUseLibraryArtwork) {
        const artwork = await resolveArtworkFile(item, config);
        if (artwork.type === 'id') {
          files.push({ id: artwork.id, type: 'default' });
        } else {
          files.push({ url: await draftImageUrl(artwork.url, config), type: 'default' });
        }
      } else if (config.printfulUseProductImageAsPrintFile) {
        if (!item.imageUrl) {
          throw new Error(`No ShipStation imageUrl found for SKU ${item.sku || '(no SKU)'}.`);
        }
        files.push({ type: 'default', url: await draftImageUrl(item.imageUrl, config) });
      } else if (config.printfulCustomFileId) {
        files.push({ id: Number(config.printfulCustomFileId), type: 'default' });
      } else {
        throw new Error('A default Printful file is required.');
      }

      return {
        external_id: reference,
        variant_id: variantId,
        quantity,
        name: title,
        sku,
        files
      };
    })),
    gift: {
      subject: `ShipStation Order ${originalOrderNumber}`,
      message: buildShipStationNotes(notesOrder)
    }
  };
}


export async function getPrintfulShipments(orderId, config) {
  const body = await request(
    `/v2/orders/${encodeURIComponent(orderId)}/shipments`,
    config
  );

  // Printful v2 returns shipment rows in `data`.
  if (Array.isArray(body?.data)) return body.data;

  // Defensive fallbacks in case the response shape changes.
  if (Array.isArray(body?.result)) return body.result;
  if (Array.isArray(body?.shipments)) return body.shipments;

  return [];
}

export async function getPrintfulOrder(orderId, config) {
  const body = await request(`/orders/${encodeURIComponent(orderId)}`, config);
  return body.result || body;
}

export async function findByExternalId(externalId, config) {
  try {
    const body = await request(`/orders/@${encodeURIComponent(externalId)}`, config);
    return body.result || null;
  } catch (error) {
    if (String(error.message).includes('404')) return null;
    throw error;
  }
}

// Symbol metadata stays local: JSON.stringify never sends it to Printful.
const artworkReviewRequired = Symbol('artworkReviewRequired');
export function requiresArtworkReview(payload) {
  return Boolean(payload.items?.some(item => item[artworkReviewRequired] === true));
}
export function canAutoConfirm(payload) {
  return !requiresArtworkReview(payload) && payload.items?.length > 0 && payload.items.every(item => Number(item.sync_variant_id) > 0);
}
const addressReviewRequired = Symbol('addressReviewRequired');
export function requiresAddressReview(order) {
  return order?.[addressReviewRequired] === true;
}
export function isAddressValidationError(error) {
  const message = String(error?.message || error);
  return /^Printful (400|422):/.test(message) &&
    /(?:recipient|shipping address|address line|postal code|zip code)/i.test(message) &&
    /(?:invalid|blank|required|missing|not valid|cannot|too long|must|incorrect)/i.test(message);
}
export async function createOrder(payload, config) {
  const confirm = config.printfulMode === 'live' && canAutoConfirm(payload) ? 'true' : 'false';
  const submit = async flag => {
    const body = await request(`/orders?confirm=${flag}`, config, {
      method: 'POST', body: JSON.stringify(payload)
    });
    return body.result || body;
  };
  try {
    return await submit(confirm);
  } catch (error) {
    if (confirm !== 'true' || !isAddressValidationError(error)) throw error;
    // A validation failure may have left an order behind. Reuse it, never duplicate it.
    const existing = await findByExternalId(payload.external_id, config);
    const order = existing || await submit('false');
    if (!order?.id) throw new Error('Address review fallback returned no Printful order ID');
    order[addressReviewRequired] = true;
    return order;
  }
}

export async function confirmOrder(orderIdOrExternalId, config) {
  const raw = String(orderIdOrExternalId || '').trim();
  if (!raw) throw new Error('Printful order ID or external ID is required.');

  const id = raw.startsWith('@') || /^\d+$/.test(raw) ? raw : `@${raw}`;
  const body = await request(`/orders/${encodeURIComponent(id)}/confirm`, config, {
    method: 'POST'
  });
  return body.result || body;
}

export async function updateDraftOrder(orderIdOrExternalId, payload, config) {
  const raw = String(orderIdOrExternalId || '').trim();
  if (!raw) throw new Error('Printful order ID or external ID is required.');

  const id = raw.startsWith('@') || /^\d+$/.test(raw) ? raw : `@${raw}`;
  const body = await request(`/orders/${encodeURIComponent(id)}?confirm=false`, config, {
    method: 'PUT',
    body: JSON.stringify(payload)
  });
  return body.result || body;
}


export async function getPrintfulWebhookConfig(config) {
  return request('/v2/webhooks', config);
}

export async function setupPrintfulShipmentWebhook(webhookUrl, config) {
  const body = await request('/v2/webhooks', config, {
    method: 'POST',
    body: JSON.stringify({
      default_url: webhookUrl,
      events: [
        {
          type: 'shipment_sent'
        }
      ]
    })
  });

  return body;
}
