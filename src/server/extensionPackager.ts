import JSZip from 'jszip';

export const EXTENSION_BUILD_VERSION = '0.6.0';
export const DEFAULT_API_BASE_URL = 'https://validado.croca.shop';

export interface ChromeExtensionZipParams {
  apiBaseUrl: string;
  tenantId: string;
  shopId: string;
  currency: string;
  timezone: string;
}

const TRANSITION_API_ORIGINS = [
  'https://validado.croca.shop/*',
  'https://ais-dev-csp2ces6gju4fdbhojbhfp-467273287057.us-west1.run.app/*',
];

const DEFAULT_SELLER_ORIGINS = [
  'https://seller-br.tiktok.com/*',
  'https://seller.tiktokglobalshop.com/*',
  'https://seller-us.tiktok.com/*',
];

function sanitizeOriginBase(rawUrl: string): string {
  const trimmed = rawUrl.trim().replace(/\/+$/, '');
  try {
    const parsed = new URL(trimmed);
    if (
      parsed.protocol === 'https:' ||
      (parsed.protocol === 'http:' &&
        (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1'))
    ) {
      return `${parsed.protocol}//${parsed.host}`;
    }
  } catch {
    // Fallback below
  }
  return DEFAULT_API_BASE_URL;
}

function buildExtensionZipObject(params: ChromeExtensionZipParams): JSZip {
  const cleanApiBase = sanitizeOriginBase(params.apiBaseUrl);
  const apiOriginPattern = `${cleanApiBase}/*`;
  const safeTenantId = params.tenantId || '';
  const safeShopId = params.shopId || '';
  const safeCurrency = (params.currency || 'BRL').slice(0, 3).toUpperCase();
  const safeTimezone = params.timezone || 'America/Sao_Paulo';

  const hostPermissions = Array.from(
    new Set([apiOriginPattern, ...TRANSITION_API_ORIGINS, ...DEFAULT_SELLER_ORIGINS]),
  );

  const manifest = {
    manifest_version: 3,
    name: 'Validador de Produtos — AI',
    version: EXTENSION_BUILD_VERSION,
    description:
      'Coleta autenticada em 1 clique da TikTok Shop Seller Center com mapeamento de colunas, assinatura X-Content-SHA256, Idempotency-Key, badge de fila e chrome.alarms.',
    permissions: ['storage', 'alarms', 'activeTab', 'scripting'],
    host_permissions: hostPermissions,
    background: {
      service_worker: 'serviceWorker.js',
      type: 'module',
    },
    action: {
      default_title: 'Validador de Produtos — AI',
      default_popup: 'popup.html',
    },
    content_scripts: [
      {
        matches: DEFAULT_SELLER_ORIGINS,
        js: ['sellerCollector.js'],
        run_at: 'document_idle',
      },
    ],
  };

  const defaultsJson = JSON.stringify({
    apiBaseUrl: cleanApiBase,
    tenantId: safeTenantId,
    shopId: safeShopId,
    currency: safeCurrency,
    timezone: safeTimezone,
  });

  const cryptoAndQueueJs = `export const DEFAULTS = ${defaultsJson};
export const DEFAULT_API_BASE_URL = DEFAULTS.apiBaseUrl;
const MAX_QUEUE_SIZE = 100;

export async function sha256Hex(input) {
  const bytes = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export function normalizeBaseUrl(url) {
  const cleaned = String(url || '').trim().replace(/\\/+$/, '');
  if (!cleaned) return DEFAULT_API_BASE_URL;
  try {
    const parsed = new URL(cleaned);
    const isAllowed =
      parsed.protocol === 'https:' ||
      (parsed.protocol === 'http:' &&
        (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1'));
    if (!isAllowed) {
      throw new Error('Use uma URL HTTPS válida (ou http://localhost para testes locais).');
    }
    return \`\${parsed.protocol}//\${parsed.host}\${parsed.pathname.replace(/\\/+$/, '')}\`;
  } catch (err) {
    throw err instanceof Error ? err : new Error('API Base URL inválida.');
  }
}

export async function getConfig() {
  const data = await chrome.storage.local.get(['ext_config']);
  const saved = data.ext_config || {};
  let apiBaseUrl = DEFAULT_API_BASE_URL;
  try {
    apiBaseUrl = normalizeBaseUrl(saved.apiBaseUrl || DEFAULT_API_BASE_URL);
  } catch {
    apiBaseUrl = DEFAULT_API_BASE_URL;
  }
  return {
    apiBaseUrl,
    bearerToken: String(saved.bearerToken || '').trim(),
    tenantId: String(saved.tenantId || DEFAULTS.tenantId || '').trim(),
    shopId: String(saved.shopId || DEFAULTS.shopId || '').trim(),
    currency: String(saved.currency || DEFAULTS.currency || 'BRL').trim().toUpperCase().slice(0, 3),
    timezone: String(saved.timezone || DEFAULTS.timezone || 'America/Sao_Paulo').trim(),
    authRequired: Boolean(saved.authRequired),
    lastError: saved.lastError || null,
    lastSyncAt: saved.lastSyncAt || null,
  };
}

export async function saveConfig(patch) {
  const current = await getConfig();
  const nextBaseUrl =
    patch.apiBaseUrl !== undefined ? normalizeBaseUrl(patch.apiBaseUrl) : current.apiBaseUrl;
  const nextToken =
    patch.bearerToken !== undefined ? String(patch.bearerToken).trim() : current.bearerToken;
  const tokenChanged = patch.bearerToken !== undefined && nextToken !== current.bearerToken;
  const next = {
    ...current,
    ...patch,
    apiBaseUrl: nextBaseUrl,
    bearerToken: nextToken,
    authRequired:
      tokenChanged && nextToken.length > 0
        ? false
        : patch.authRequired !== undefined
          ? Boolean(patch.authRequired)
          : current.authRequired,
  };
  await chrome.storage.local.set({ ext_config: next });
  return next;
}

export async function getQueue() {
  const data = await chrome.storage.local.get(['ingest_queue']);
  return Array.isArray(data.ingest_queue) ? data.ingest_queue : [];
}

export async function enqueueBatch(batch) {
  const queue = await getQueue();
  if (queue.some((q) => q.idempotencyKey === batch.idempotencyKey)) {
    return queue;
  }
  const next = [...queue, batch].slice(-MAX_QUEUE_SIZE);
  await chrome.storage.local.set({ ingest_queue: next });
  return next;
}

export async function removeFromQueue(idempotencyKey) {
  const queue = await getQueue();
  await chrome.storage.local.set({
    ingest_queue: queue.filter((q) => q.idempotencyKey !== idempotencyKey),
  });
}

export async function clearQueue() {
  await chrome.storage.local.set({ ingest_queue: [] });
}

export function classifyHttpStatus(status) {
  if (status === 202 || status === 200) return 'accepted';
  if (status === 409) return 'conflict_stop';
  if (status === 401 || status === 403) return 'auth_stop';
  if (status === 422 || status === 400 || status === 426) return 'drop_invalid';
  if (status === 429 || status >= 500 || status === 0) return 'retry_queue';
  return 'retry_queue';
}
`;

  const columnMapperJs = `export const DEFAULT_COLUMN_MAPPING = {
  skuCol: 1,
  titleCol: 0,
  priceCol: 2,
  ordersCol: 3,
  unitsCol: 4,
  revenueCol: 5,
  stockCol: 6,
};

export function clampColumnIndex(value, fallback) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(0, Math.min(15, Math.trunc(parsed)));
}

export function normalizeColumnMapping(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  return {
    skuCol: clampColumnIndex(src.skuCol, DEFAULT_COLUMN_MAPPING.skuCol),
    titleCol: clampColumnIndex(src.titleCol, DEFAULT_COLUMN_MAPPING.titleCol),
    priceCol: clampColumnIndex(src.priceCol, DEFAULT_COLUMN_MAPPING.priceCol),
    ordersCol: clampColumnIndex(src.ordersCol, DEFAULT_COLUMN_MAPPING.ordersCol),
    unitsCol: clampColumnIndex(src.unitsCol, DEFAULT_COLUMN_MAPPING.unitsCol),
    revenueCol: clampColumnIndex(src.revenueCol, DEFAULT_COLUMN_MAPPING.revenueCol),
    stockCol: clampColumnIndex(src.stockCol, DEFAULT_COLUMN_MAPPING.stockCol),
  };
}

export async function getColumnMapping() {
  const data = await chrome.storage.local.get(['seller_column_mapping']);
  return normalizeColumnMapping(data.seller_column_mapping);
}

export async function saveColumnMapping(mapping) {
  const normalized = normalizeColumnMapping(mapping);
  await chrome.storage.local.set({ seller_column_mapping: normalized });
  return normalized;
}
`;

  const badgeSyncJs = `import { getConfig, getQueue } from './cryptoAndQueue.js';

export async function syncExtensionBadge() {
  const [cfg, queue] = await Promise.all([getConfig(), getQueue()]);

  if (cfg.authRequired) {
    await chrome.action.setBadgeText({ text: '!' });
    await chrome.action.setBadgeBackgroundColor({ color: '#b91c1c' });
    return;
  }

  if (queue.length === 0) {
    await chrome.action.setBadgeText({ text: '' });
    return;
  }

  const label = queue.length > 99 ? '99+' : String(queue.length);
  await chrome.action.setBadgeText({ text: label });
  await chrome.action.setBadgeBackgroundColor({ color: '#d97706' });
}
`;

  const sellerDomExtractorJs = `export function extractRawSellerGridRows(doc = document) {
  const tableRows = Array.from(doc.querySelectorAll('table tbody tr'));
  if (tableRows.length > 0) {
    return tableRows.slice(0, 500).map((tr) =>
      Array.from(tr.querySelectorAll('td, th')).map((cell) =>
        String(cell.innerText != null ? cell.innerText : (cell.textContent || ''))
          .replace(/\\s+/g, ' ')
          .trim(),
      ),
    );
  }

  const gridRows = Array.from(
    doc.querySelectorAll('[role="grid"] [role="row"], [data-testid*="table"] [role="row"]'),
  );
  if (gridRows.length > 0) {
    return gridRows
      .filter((row) => row.querySelectorAll('[role="gridcell"], [role="cell"]').length > 0)
      .slice(0, 500)
      .map((row) =>
        Array.from(row.querySelectorAll('[role="gridcell"], [role="cell"]')).map((cell) =>
          String(cell.innerText != null ? cell.innerText : (cell.textContent || ''))
            .replace(/\\s+/g, ' ')
            .trim(),
        ),
      );
  }

  return [];
}
`;

  const sellerTableParserJs = `const GROUP_ROW_PATTERN = /(skus?\\s*expandir|\\bexpandir\\b|expandir$|\\d+\\s*skus?(?:expandir|\\b)|\\b(?:ver mais|total|subtotal|média|media)\\b)/i;
const SKU_TOKEN_PATTERN = /\\b[A-Z]{2,6}[-_][A-Z0-9_-]{2,}\\b/;

export function parseBrlNumber(raw) {
  if (raw == null) return null;
  const cleaned = String(raw)
    .replace(/R\\$|US\\$|\\$/gi, '')
    .replace(/\\u00a0/g, ' ')
    .trim();
  if (!cleaned || /[a-z]{3,}/i.test(cleaned)) return null;

  const normalized =
    cleaned.includes(',') && cleaned.includes('.')
      ? cleaned.replace(/\\./g, '').replace(',', '.')
      : cleaned.includes(',')
        ? cleaned.replace(',', '.')
        : cleaned;

  const num = Number(normalized.replace(/[^\\d.-]/g, ''));
  if (!Number.isFinite(num) || num < 0) return null;
  return num;
}

export function extractSellerTableRows(rowsText, mapping, maxPriceBrl = 100000) {
  const list = Array.isArray(rowsText) ? rowsText : [];
  const output = [];

  for (let i = 0; i < list.length; i++) {
    const tds = (Array.isArray(list[i]) ? list[i] : []).map((c) =>
      String(c || '').replace(/\\s+/g, ' ').trim(),
    );
    const joined = tds.join(' ');

    // Ignora linhas de resumo, agrupamento ("24 SKUsExpandir") ou vazias
    if (!joined || (GROUP_ROW_PATTERN.test(joined) && !SKU_TOKEN_PATTERN.test(joined))) {
      continue;
    }

    const mappedSku = tds[mapping.skuCol] || '';
    const skuMatch = mappedSku.match(SKU_TOKEN_PATTERN) || joined.match(SKU_TOKEN_PATTERN);
    const sku = (skuMatch ? skuMatch[0] : mappedSku).trim();

    const rawTitle = (tds[mapping.titleCol] || '').replace(/expandir$/i, '').trim();
    const parsedPrice = parseBrlNumber(tds[mapping.priceCol]);
    const validPrice =
      parsedPrice != null && parsedPrice > 0 && parsedPrice <= maxPriceBrl ? parsedPrice : 0;

    const orders = Math.round(parseBrlNumber(tds[mapping.ordersCol]) ?? 0);
    const units = Math.round(parseBrlNumber(tds[mapping.unitsCol]) ?? 0);
    const rawRev = parseBrlNumber(tds[mapping.revenueCol]);
    const revenue = rawRev != null && rawRev <= maxPriceBrl * 500 ? rawRev : 0;
    const stock = parseBrlNumber(tds[mapping.stockCol]);

    const issues = [];
    if (!sku || /^row-\\d+$/i.test(sku)) issues.push('missing_sku');
    if (!rawTitle || /^produto \\d+$/i.test(rawTitle)) issues.push('missing_title');
    if (validPrice <= 0) issues.push('missing_price');
    if (parsedPrice != null && parsedPrice > maxPriceBrl) issues.push('price_out_of_range');

    // Descarta apenas linhas completamente vazias (preserva price_out_of_range para alerta visual)
    if (
      issues.includes('missing_sku') &&
      issues.includes('missing_title') &&
      validPrice <= 0 &&
      !issues.includes('price_out_of_range')
    ) {
      continue;
    }

    output.push({
      external_sku_id: sku || \`ROW-\${i + 1}\`,
      product_title: rawTitle || \`Produto \${i + 1}\`,
      observed_price: validPrice,
      orders_count: orders,
      units_sold: units,
      gross_revenue: revenue,
      platform_fees_amount: 0,
      affiliate_comm_amount: 0,
      stock_on_hand: stock == null ? null : Math.round(stock),
      issues,
    });
  }

  return output;
}
`;

  const popupPreviewJs = `import { getColumnMapping, normalizeColumnMapping } from './columnMapper.js';
import { extractSellerTableRows } from './sellerTableParser.js';

const SELLER_URL_RE =
  /^https:\\/\\/(seller-br\\.tiktok\\.com|seller\\.tiktokglobalshop\\.com|seller-us\\.tiktok\\.com)\\//;

export function flagPreviewRows(rows) {
  return rows.map((row, idx) => {
    const existingIssues = Array.isArray(row && row.issues) ? row.issues : [];
    const issueSet = new Set(existingIssues);
    const sku = String(row && row.external_sku_id != null ? row.external_sku_id : '').trim();
    const title = String(row && row.product_title != null ? row.product_title : '').trim();
    const priceNum = Number(row && row.observed_price);

    if (!sku || /^ROW-\\d+$/i.test(sku)) issueSet.add('missing_sku');
    if (!title || /^Produto \\d+$/i.test(title)) issueSet.add('missing_title');
    if (!Number.isFinite(priceNum) || priceNum <= 0) {
      issueSet.add('missing_price');
    }

    return {
      external_sku_id: sku || \`ROW-\${idx + 1}\`,
      product_title: title || \`Produto \${idx + 1}\`,
      observed_price: Number.isFinite(priceNum) && priceNum >= 0 ? priceNum : 0,
      issues: Array.from(issueSet),
    };
  });
}

export async function previewActiveSellerTab(rawMapping) {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab || !tab.id || !tab.url) {
    return { ok: false, error: 'no_active_tab', rows: [] };
  }
  if (!SELLER_URL_RE.test(tab.url)) {
    return { ok: false, error: 'not_tiktok_seller_center', url: tab.url, rows: [] };
  }

  const mapping = rawMapping
    ? normalizeColumnMapping(rawMapping)
    : await getColumnMapping();

  let res;
  try {
    res = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: () => {
        const tableRows = Array.from(document.querySelectorAll('table tbody tr'));
        if (tableRows.length > 0) {
          return {
            sourceKind: 'table',
            rowsText: tableRows.slice(0, 25).map((tr) =>
              Array.from(tr.querySelectorAll('td, th')).map((cell) =>
                String(cell.innerText != null ? cell.innerText : (cell.textContent || ''))
                  .replace(/\\s+/g, ' ')
                  .trim(),
              ),
            ),
          };
        }
        const gridRows = Array.from(
          document.querySelectorAll('[role="grid"] [role="row"], [data-testid*="table"] [role="row"]'),
        ).filter((row) => row.querySelectorAll('[role="gridcell"], [role="cell"]').length > 0);
        if (gridRows.length > 0) {
          return {
            sourceKind: 'role_grid',
            rowsText: gridRows.slice(0, 25).map((row) =>
              Array.from(row.querySelectorAll('[role="gridcell"], [role="cell"]')).map((cell) =>
                String(cell.innerText != null ? cell.innerText : (cell.textContent || ''))
                  .replace(/\\s+/g, ' ')
                  .trim(),
              ),
            ),
          };
        }
        return { sourceKind: 'none', rowsText: [] };
      },
    });
  } catch (err) {
    return {
      ok: false,
      error: 'scripting_blocked_use_csv',
      detail: err instanceof Error ? err.message : 'frame_or_permission_blocked',
      hint: 'A página ou iframe bloqueou a leitura direta do DOM. Exporte o CSV no Seller Center e importe pelo painel.',
      rows: [],
    };
  }

  const payload = res && res[0] && res[0].result ? res[0].result : { sourceKind: 'none', rowsText: [] };
  if (!Array.isArray(payload.rowsText) || payload.rowsText.length === 0) {
    return {
      ok: false,
      error: 'no_table_rows_detected',
      hint: 'Se a página usar lista virtualizada sem <table> ou role="grid", utilize o importador CSV no painel.',
      rows: [],
    };
  }

  const parsed = extractSellerTableRows(payload.rowsText, mapping).slice(0, 3);
  if (parsed.length === 0) {
    return {
      ok: false,
      error: 'no_valid_product_rows_detected',
      sourceKind: payload.sourceKind,
      hint: 'Somente linhas de agrupamento/resumo (ex.: Expandir) foram encontradas. Role até a tabela de produtos ou use CSV.',
      rows: [],
    };
  }

  const rows = flagPreviewRows(parsed);
  const allMissingPriceOrTitle = rows.every(
    (row) => row.issues.includes('missing_price') || row.issues.includes('missing_title'),
  );
  const allRowsBroken = rows.every(
    (row) =>
      row.issues.includes('missing_sku') ||
      row.issues.includes('missing_price') ||
      row.issues.includes('price_out_of_range'),
  );
  const hasIssues = rows.some((row) => row.issues.length > 0);
  return {
    ok: true,
    sourceKind: payload.sourceKind,
    column_mapping_used: mapping,
    rows,
    hasIssues,
    allRowsBroken,
    allMissingPriceOrTitle,
  };
}
`;

  const filterAndFlagBatchJs = `export const DEFAULT_MAX_BATCH_ITEMS = 100;

export function sanitizeItemsForIngest(rows, options = {}) {
  const list = Array.isArray(rows) ? rows : [];
  const rawMax = Number(options && options.maxItems);
  const maxItems = Number.isFinite(rawMax)
    ? Math.max(1, Math.trunc(rawMax))
    : DEFAULT_MAX_BATCH_ITEMS;
  const items = [];
  let droppedEmptyRows = 0;
  let truncatedCount = 0;
  let quarantinedCount = 0;

  for (let i = 0; i < list.length; i++) {
    const r = list[i] || {};
    const sku = String(r.external_sku_id != null ? r.external_sku_id : '').trim();
    const title = String(r.product_title != null ? r.product_title : '').trim();
    const price = r.observed_price;

    const isPlaceholderSku = !sku || /^ROW-\\d+$/i.test(sku);
    const isPlaceholderTitle = !title || /^Produto \\d+$/i.test(title);
    const hasInvalidPrice = price == null || !Number.isFinite(Number(price)) || Number(price) <= 0;

    // Descarta linhas totalmente vazias / sem identificação mínima
    if (isPlaceholderSku && isPlaceholderTitle && hasInvalidPrice) {
      droppedEmptyRows += 1;
      continue;
    }

    if (items.length >= maxItems) {
      truncatedCount += 1;
      continue;
    }

    const existingMissing =
      r.field_flags && Array.isArray(r.field_flags.missing_fields)
        ? r.field_flags.missing_fields
        : [];
    const existingEstimated =
      r.field_flags && Array.isArray(r.field_flags.estimated_fields)
        ? r.field_flags.estimated_fields
        : [];

    const missingSet = new Set(existingMissing);
    if (isPlaceholderSku) missingSet.add('external_sku_id');
    if (isPlaceholderTitle) missingSet.add('product_title');
    if (hasInvalidPrice) missingSet.add('observed_price');
    if (r.stock_on_hand == null) missingSet.add('stock_on_hand');

    const missing_fields = Array.from(missingSet);
    if (missing_fields.length > 0) quarantinedCount += 1;

    items.push({
      ...r,
      external_sku_id: isPlaceholderSku ? \`ROW-\${i + 1}\` : sku,
      product_title: isPlaceholderTitle ? \`Produto \${i + 1}\` : title,
      observed_price: hasInvalidPrice ? 0 : Number(price),
      field_flags: {
        missing_fields,
        estimated_fields: existingEstimated,
      },
    });
  }

  return { items, droppedEmptyRows, truncatedCount, quarantinedCount };
}
`;

  const chunkedSubmitJs = `import { sanitizeItemsForIngest } from './filterAndFlagBatch.js';

export const DEFAULT_CHUNK_SIZE = 100;

export async function submitItemsInChunks(params) {
  const rawChunkSize = Number(params.chunkSize);
  const chunkSize = Number.isFinite(rawChunkSize)
    ? Math.max(1, Math.trunc(rawChunkSize))
    : DEFAULT_CHUNK_SIZE;

  // Filtra linhas vazias sem truncar antes de fatiar
  const sanitized = sanitizeItemsForIngest(params.rows, {
    maxItems: Number.MAX_SAFE_INTEGER,
  });

  if (sanitized.items.length === 0) {
    return {
      totalChunks: 0,
      succeeded: 0,
      queued: 0,
      failed: 0,
      droppedEmptyRows: sanitized.droppedEmptyRows,
      results: [],
    };
  }

  const chunks = [];
  for (let i = 0; i < sanitized.items.length; i += chunkSize) {
    chunks.push(sanitized.items.slice(i, i + chunkSize));
  }

  const baseKey = params.baseIdempotencyKey || \`ext-\${params.shopId}-\${params.metricDate}\`;
  const results = [];
  let succeeded = 0;
  let queued = 0;
  let failed = 0;

  for (let idx = 0; idx < chunks.length; idx++) {
    const idempotencyKey = \`\${baseKey}-c\${idx + 1}of\${chunks.length}\`;
    const res = await params.sendSingleChunk({
      metricDate: params.metricDate,
      items: chunks[idx],
      idempotencyKey,
      chunkIndex: idx,
      totalChunks: chunks.length,
    });

    const isQueued = Boolean(res.queued);
    const isOk = Boolean(res.ok) || res.status === 409;
    if (isOk) succeeded += 1;
    else if (isQueued) queued += 1;
    else failed += 1;

    results.push({
      chunkIndex: idx,
      idempotencyKey,
      status: res.status,
      queued: isQueued,
      ok: isOk,
    });

    // Interrompe envio de chunks seguintes em falha de autenticação (401/403)
    if (res.status === 401 || res.status === 403) {
      break;
    }
  }

  return {
    totalChunks: chunks.length,
    succeeded,
    queued,
    failed,
    droppedEmptyRows: sanitized.droppedEmptyRows,
    results,
  };
}
`;

  const serviceWorkerJs = `import { syncExtensionBadge } from './badgeSync.js';
import { submitItemsInChunks } from './chunkedSubmit.js';
import { getColumnMapping, normalizeColumnMapping } from './columnMapper.js';
import { sanitizeItemsForIngest } from './filterAndFlagBatch.js';
import { previewActiveSellerTab } from './popupPreview.js';
import { extractSellerTableRows } from './sellerTableParser.js';
import {
  classifyHttpStatus,
  clearQueue,
  enqueueBatch,
  getConfig,
  getQueue,
  removeFromQueue,
  saveConfig,
  sha256Hex,
} from './cryptoAndQueue.js';

const ALARM_NAME = 'tts_retry_queue_1h';
const EXTENSION_BUILD = '${EXTENSION_BUILD_VERSION}';

chrome.runtime.onInstalled.addListener(() => {
  void chrome.alarms.create(ALARM_NAME, { periodInMinutes: 60 });
  void syncExtensionBadge();
});

chrome.runtime.onStartup.addListener(() => {
  void chrome.alarms.create(ALARM_NAME, { periodInMinutes: 60 });
  void syncExtensionBadge();
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === ALARM_NAME) {
    void flushQueue();
  }
});

async function postSignedBatch(batch) {
  const cfg = await getConfig();
  if (!cfg.bearerToken) {
    await saveConfig({ authRequired: true, lastError: 'missing_bearer_token' });
    await syncExtensionBadge();
    return { ok: false, status: 401, body: { error: 'missing_bearer_token' } };
  }

  const res = await fetch(\`\${cfg.apiBaseUrl}/v1/ingest/tiktok-shop/daily-metrics\`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: \`Bearer \${cfg.bearerToken}\`,
      'Idempotency-Key': batch.idempotencyKey,
      'X-Contract-Version': '1.0.0',
      'X-Extension-Build': EXTENSION_BUILD,
      'X-Content-SHA256': batch.sha256Hex,
    },
    body: batch.rawBody,
  });

  let parsed = {};
  try {
    parsed = await res.json();
  } catch {
    parsed = {};
  }

  if (res.status === 401 || res.status === 403) {
    await saveConfig({
      authRequired: true,
      lastError: \`auth_failed_\${res.status}\`,
    });
    await syncExtensionBadge();
  }

  return { ok: res.ok, status: res.status, body: parsed };
}

export async function submitBatchWithQueue(params) {
  const cfg = await getConfig();
  if (!cfg.tenantId || !cfg.shopId) {
    return {
      queued: false,
      ok: false,
      status: 400,
      body: { error: 'missing_tenant_or_shop_id' },
    };
  }

  const sanitized = sanitizeItemsForIngest(params.items);
  if (sanitized.items.length === 0) {
    return {
      queued: false,
      ok: false,
      status: 422,
      body: {
        error: 'empty_batch_after_filtering',
        dropped_empty_rows: sanitized.droppedEmptyRows,
      },
    };
  }

  const nowIso = new Date().toISOString();
  const payload = {
    contract_version: '1.0.0',
    ingestion_id: crypto.randomUUID(),
    sent_at: nowIso,
    source: {
      source_type: 'extension',
      capture_method: params.captureMethod,
      extension_build: EXTENSION_BUILD,
    },
    shop: {
      tenant_id: cfg.tenantId,
      shop_id: cfg.shopId,
      currency: cfg.currency || 'BRL',
      timezone: cfg.timezone || 'America/Sao_Paulo',
    },
    window: {
      metric_date: params.metricDate,
      collected_at: nowIso,
      is_partial_day: false,
    },
    items: sanitized.items,
  };

  const rawBody = JSON.stringify(payload);
  const digest = await sha256Hex(rawBody);
  const idempotencyKey =
    params.idempotencyKey || \`ext-\${cfg.shopId}-\${params.metricDate}-\${digest.slice(0, 12)}\`;

  const batch = {
    idempotencyKey,
    rawBody,
    sha256Hex: digest,
    metricDate: params.metricDate,
    queuedAt: nowIso,
    attempts: 0,
  };

  const batchStats = {
    dropped_empty_rows: sanitized.droppedEmptyRows,
    truncated_count: sanitized.truncatedCount,
    quarantined_count: sanitized.quarantinedCount,
  };

  try {
    const result = await postSignedBatch(batch);
    const action = classifyHttpStatus(result.status);

    if (action === 'accepted' || action === 'conflict_stop') {
      await removeFromQueue(idempotencyKey);
      await saveConfig({
        lastSyncAt: new Date().toISOString(),
        lastError: action === 'conflict_stop' ? 'conflict_409_stopped' : null,
      });
      await syncExtensionBadge();
      return { queued: false, ...batchStats, ...result };
    }

    if (action === 'auth_stop' || action === 'drop_invalid') {
      await syncExtensionBadge();
      return { queued: false, ...batchStats, ...result };
    }

    await enqueueBatch({ ...batch, attempts: 1 });
    await saveConfig({ lastError: \`queued_http_\${result.status}\` });
    await syncExtensionBadge();
    return { queued: true, ...batchStats, ...result };
  } catch (err) {
    await enqueueBatch({ ...batch, attempts: 1 });
    const msg = err instanceof Error ? err.message : 'network_error';
    await saveConfig({ lastError: msg });
    await syncExtensionBadge();
    return { queued: true, ok: false, status: 0, ...batchStats, body: { error: msg } };
  }
}

export async function flushQueue() {
  const cfg = await getConfig();
  if (cfg.authRequired || !cfg.bearerToken) {
    await syncExtensionBadge();
    return {
      flushed: 0,
      remaining: (await getQueue()).length,
      stopped: 'auth_required',
    };
  }

  const queue = await getQueue();
  let flushed = 0;

  for (const batch of queue) {
    try {
      const res = await postSignedBatch(batch);
      const action = classifyHttpStatus(res.status);
      if (action === 'accepted' || action === 'conflict_stop') {
        await removeFromQueue(batch.idempotencyKey);
        await syncExtensionBadge();
        flushed += 1;
        continue;
      }
      if (action === 'auth_stop') {
        break;
      }
      if (action === 'drop_invalid') {
        await removeFromQueue(batch.idempotencyKey);
        await saveConfig({ lastError: \`dropped_invalid_\${res.status}\` });
        await syncExtensionBadge();
      }
    } catch {
      break;
    }
  }

  const remaining = (await getQueue()).length;
  if (flushed > 0) {
    await saveConfig({ lastSyncAt: new Date().toISOString(), lastError: null });
  }
  await syncExtensionBadge();
  return { flushed, remaining };
}

async function captureActiveSellerTab(rawMapping) {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab || !tab.id || !tab.url) {
    return { ok: false, status: 400, body: { error: 'no_active_tab' } };
  }

  const isSellerUrl =
    /^https:\\/\\/(seller-br\\.tiktok\\.com|seller\\.tiktokglobalshop\\.com|seller-us\\.tiktok\\.com)\\//.test(
      tab.url,
    );
  if (!isSellerUrl) {
    return {
      ok: false,
      status: 400,
      body: { error: 'not_tiktok_seller_center', url: tab.url },
    };
  }

  const mapping = rawMapping
    ? normalizeColumnMapping(rawMapping)
    : await getColumnMapping();

  let extracted;
  try {
    extracted = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: () => {
        const tableRows = Array.from(document.querySelectorAll('table tbody tr'));
        if (tableRows.length > 0) {
          return tableRows.slice(0, 500).map((tr) =>
            Array.from(tr.querySelectorAll('td, th')).map((cell) =>
              String(cell.innerText != null ? cell.innerText : (cell.textContent || ''))
                .replace(/\\s+/g, ' ')
                .trim(),
            ),
          );
        }
        const gridRows = Array.from(
          document.querySelectorAll('[role="grid"] [role="row"], [data-testid*="table"] [role="row"]'),
        ).filter((row) => row.querySelectorAll('[role="gridcell"], [role="cell"]').length > 0);
        return gridRows.slice(0, 500).map((row) =>
          Array.from(row.querySelectorAll('[role="gridcell"], [role="cell"]')).map((cell) =>
            String(cell.innerText != null ? cell.innerText : (cell.textContent || ''))
              .replace(/\\s+/g, ' ')
              .trim(),
          ),
        );
      },
    });
  } catch (err) {
    return {
      ok: false,
      status: 422,
      body: {
        error: 'scripting_blocked_use_csv',
        detail: err instanceof Error ? err.message : 'frame_or_permission_blocked',
        hint: 'A página ou iframe bloqueou a leitura direta do DOM. Exporte o CSV no Seller Center e importe pelo painel.',
      },
    };
  }

  const rowsText = extracted && extracted[0] && Array.isArray(extracted[0].result)
    ? extracted[0].result
    : [];
  if (rowsText.length === 0) {
    return {
      ok: false,
      status: 422,
      body: {
        error: 'no_table_rows_detected',
        hint: 'Use o importador CSV no painel se o Seller Center estiver usando lista virtualizada.',
      },
    };
  }

  const parsedRows = extractSellerTableRows(rowsText, mapping);
  const items = parsedRows
    .filter(
      (row) =>
        !row.issues.includes('price_out_of_range') &&
        !(row.issues.includes('missing_sku') && row.observed_price <= 0),
    )
    .map((row) => {
      const missingFields = ['platform_fees_amount', 'affiliate_comm_amount'];
      if (row.issues.includes('missing_price')) missingFields.push('observed_price');
      if (row.stock_on_hand == null) missingFields.push('stock_on_hand');
      return {
        external_sku_id: row.external_sku_id.slice(0, 128),
        product_title: row.product_title.slice(0, 240),
        observed_price: row.observed_price,
        orders_count: row.orders_count,
        units_sold: row.units_sold,
        gross_revenue: row.gross_revenue,
        platform_fees_amount: 0,
        affiliate_comm_amount: 0,
        stock_on_hand: row.stock_on_hand,
        field_flags: {
          missing_fields: missingFields,
          estimated_fields: [],
        },
      };
    });

  if (items.length === 0) {
    return {
      ok: false,
      status: 422,
      body: {
        error: 'no_valid_rows_after_seller_parser',
        parsed_rows: parsedRows.slice(0, 3),
      },
    };
  }

  const cfg = await getConfig();
  const yesterday = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
  const chunkResp = await submitItemsInChunks({
    shopId: cfg.shopId || 'shop',
    metricDate: yesterday,
    rows: items,
    chunkSize: 100,
    sendSingleChunk: (chunkParams) =>
      submitBatchWithQueue({
        metricDate: chunkParams.metricDate,
        items: chunkParams.items,
        captureMethod: 'popup_one_click_capture',
        idempotencyKey: chunkParams.idempotencyKey,
      }),
  });
  return {
    ok: chunkResp.totalChunks > 0 && chunkResp.failed === 0,
    ...chunkResp,
    column_mapping_used: mapping,
    captured_items_preview: items.slice(0, 3),
  };
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || typeof msg !== 'object') return false;

  if (msg.type === 'TEST_CONNECTION') {
    const today = new Date().toISOString().slice(0, 10);
    void submitBatchWithQueue({
      metricDate: today,
      captureMethod: 'connection_test',
      idempotencyKey: \`test-\${today}-\${crypto.randomUUID().slice(0, 8)}\`,
      items: [
        {
          external_sku_id: 'SKU-SAMPLE-001',
          product_title: 'Produto Amostra (Teste Conexão)',
          observed_price: 79.9,
          orders_count: 3,
          units_sold: 3,
          gross_revenue: 239.7,
          platform_fees_amount: 14.38,
          affiliate_comm_amount: 0,
          stock_on_hand: 40,
        },
      ],
    }).then(sendResponse);
    return true;
  }

  if (msg.type === 'PREVIEW_CURRENT_TAB') {
    void previewActiveSellerTab(msg.columnMapping).then(sendResponse);
    return true;
  }

  if (msg.type === 'CAPTURE_CURRENT_TAB') {
    void captureActiveSellerTab(msg.columnMapping).then(sendResponse);
    return true;
  }

  if (msg.type === 'FLUSH_QUEUE') {
    void flushQueue().then(sendResponse);
    return true;
  }

  if (msg.type === 'CLEAR_QUEUE') {
    void clearQueue()
      .then(() => syncExtensionBadge())
      .then(() => ({ cleared: true, remaining: 0 }))
      .then(sendResponse);
    return true;
  }

  if (msg.type === 'SYNC_BADGE') {
    void syncExtensionBadge().then(() => sendResponse({ ok: true }));
    return true;
  }

  return false;
});
`;

  const sellerCollectorJs = `// Content script passive detector for TikTok Shop Seller Center (MV3 v${EXTENSION_BUILD_VERSION})
(function () {
  if (window.__validadorAiSellerCollectorLoaded) return;
  window.__validadorAiSellerCollectorLoaded = true;

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg && msg.type === 'CHECK_SELLER_PAGE') {
      const tableCount = document.querySelectorAll('table tbody tr').length;
      const gridCount = Array.from(
        document.querySelectorAll('[role="grid"] [role="row"], [data-testid*="table"] [role="row"]'),
      ).filter((row) => row.querySelectorAll('[role="gridcell"], [role="cell"]').length > 0).length;
      sendResponse({
        ok: true,
        host: location.host,
        rowCount: tableCount > 0 ? tableCount : gridCount,
        sourceKind: tableCount > 0 ? 'table' : gridCount > 0 ? 'role_grid' : 'none',
      });
    }
  });
})();
`;

  const popupHtml = `<!doctype html>
<html lang="pt-BR">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>Validador de Produtos — AI</title>
    <style>
      * { box-sizing: border-box; }
      body {
        width: 340px;
        margin: 0;
        padding: 14px;
        font-family: system-ui, -apple-system, sans-serif;
        font-size: 12px;
        background: #f8fafc;
        color: #0f172a;
      }
      .header {
        display: flex;
        align-items: center;
        justify-content: space-between;
        margin-bottom: 10px;
      }
      h3 { margin: 0; font-size: 13px; font-weight: 600; }
      .ver { font-family: ui-monospace, monospace; font-size: 11px; color: #64748b; }
      .alert {
        display: none;
        padding: 8px 10px;
        margin-bottom: 10px;
        border-radius: 6px;
        border: 1px solid #fecaca;
        background: #fef2f2;
        color: #991b1b;
        font-size: 11px;
        line-height: 1.4;
      }
      .meta {
        margin-bottom: 10px;
        font-size: 11px;
        color: #64748b;
      }
      label { display: block; margin-bottom: 8px; font-weight: 500; color: #334155; }
      input {
        width: 100%;
        margin-top: 3px;
        padding: 6px 8px;
        border: 1px solid #cbd5e1;
        border-radius: 5px;
        font-size: 12px;
        background: #ffffff;
        color: #0f172a;
      }
      input:focus { outline: none; border-color: #1d4ed8; }
      .grid2 { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
      details {
        margin-bottom: 10px;
        padding: 8px;
        border: 1px solid #e2e8f0;
        border-radius: 6px;
        background: #ffffff;
      }
      summary {
        cursor: pointer;
        font-size: 11px;
        font-weight: 600;
        color: #334155;
      }
      .colsGrid {
        display: grid;
        grid-template-columns: 1fr 1fr;
        gap: 6px;
        margin-top: 8px;
      }
      .colsGrid label { margin-bottom: 0; font-size: 11px; }
      .colsGrid input { padding: 4px 6px; font-size: 11px; }
      .previewBox {
        display: none;
        margin-bottom: 10px;
        padding: 8px;
        border: 1px solid #bfdbfe;
        border-radius: 6px;
        background: #eff6ff;
        font-size: 11px;
      }
      .previewHeader {
        font-weight: 600;
        color: #1e3a8a;
        margin-bottom: 6px;
      }
      .previewList {
        margin: 0;
        padding: 0;
        list-style: none;
        display: grid;
        gap: 4px;
      }
      .previewItem {
        display: grid;
        grid-template-columns: 1fr auto;
        gap: 4px 8px;
        padding: 4px 6px;
        border-radius: 4px;
        background: #ffffff;
        border: 1px solid #dbeafe;
      }
      .previewItemWarn {
        background: #fffbeb;
        border-color: #f59e0b;
      }
      .previewItemDanger {
        background: #fef2f2;
        border-color: #dc2626;
      }
      .previewWarning {
        display: none;
        margin-bottom: 6px;
        padding: 6px 8px;
        border-radius: 4px;
        background: #fef2f2;
        border: 1px solid #fca5a5;
        color: #991b1b;
        font-size: 10px;
        line-height: 1.35;
        font-weight: 500;
      }
      .csvFallbackBox {
        display: none;
        margin-bottom: 10px;
        padding: 8px;
        border: 1px solid #f59e0b;
        border-radius: 6px;
        background: #fffbeb;
        color: #92400e;
        font-size: 11px;
        line-height: 1.35;
      }
      .csvFallbackBox button {
        margin-top: 6px;
        width: 100%;
        border-color: #d97706;
        color: #92400e;
        font-size: 11px;
        font-weight: 600;
      }
      .previewIssues {
        grid-column: 1 / -1;
        font-family: ui-monospace, monospace;
        font-size: 10px;
        color: #b45309;
      }
      .previewItemDanger .previewIssues {
        color: #b91c1c;
      }
      .previewSku {
        font-family: ui-monospace, monospace;
        font-size: 10px;
        font-weight: 600;
        color: #0f172a;
      }
      .previewPrice {
        font-family: ui-monospace, monospace;
        font-size: 10px;
        color: #047857;
        white-space: nowrap;
      }
      .previewTitle {
        grid-column: 1 / -1;
        font-size: 10px;
        color: #475569;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      .actions { display: grid; gap: 6px; margin-bottom: 10px; }
      button {
        padding: 7px 10px;
        border-radius: 5px;
        border: 1px solid #cbd5e1;
        background: #ffffff;
        color: #0f172a;
        font-size: 12px;
        font-weight: 500;
        cursor: pointer;
      }
      button:hover:not(:disabled) { background: #f1f5f9; }
      button:disabled { opacity: 0.55; cursor: not-allowed; }
      button.primary {
        background: #1d4ed8;
        border-color: #1d4ed8;
        color: #ffffff;
      }
      button.primary:hover:not(:disabled) { background: #1e40af; }
      pre {
        margin: 0;
        padding: 8px;
        border-radius: 6px;
        background: #0f172a;
        color: #e2e8f0;
        font-family: ui-monospace, monospace;
        font-size: 11px;
        max-height: 150px;
        overflow: auto;
        white-space: pre-wrap;
        word-break: break-word;
      }
    </style>
  </head>
  <body>
    <div class="header">
      <h3>Validador de Produtos — AI</h3>
      <span class="ver">v${EXTENSION_BUILD_VERSION}</span>
    </div>

    <div id="authAlert" class="alert">
      Token revogado ou inválido (401/403). A fila offline está pausada até você salvar um novo token.
    </div>

    <label>
      API Base URL
      <input id="apiBaseUrl" type="url" placeholder="https://..." />
    </label>

    <label>
      Bearer Token (revogável)
      <input id="bearerToken" type="password" placeholder="Cole o token gerado no painel" />
    </label>

    <div class="grid2">
      <label>
        Tenant ID
        <input id="tenantId" type="text" />
      </label>
      <label>
        Shop ID
        <input id="shopId" type="text" />
      </label>
    </div>

    <details>
      <summary>Mapeamento de colunas (0..15)</summary>
      <div class="colsGrid">
        <label>SKU (skuCol)<input id="colSku" type="number" min="0" max="15" /></label>
        <label>Título (titleCol)<input id="colTitle" type="number" min="0" max="15" /></label>
        <label>Preço (priceCol)<input id="colPrice" type="number" min="0" max="15" /></label>
        <label>Pedidos (ordersCol)<input id="colOrders" type="number" min="0" max="15" /></label>
        <label>Unidades (unitsCol)<input id="colUnits" type="number" min="0" max="15" /></label>
        <label>Receita (revenueCol)<input id="colRevenue" type="number" min="0" max="15" /></label>
        <label>Estoque (stockCol)<input id="colStock" type="number" min="0" max="15" /></label>
      </div>
    </details>

    <div id="previewBox" class="previewBox">
      <div class="previewHeader">Prévia local (3 primeiros SKUs) — confirme antes de enviar</div>
      <div id="previewWarning" class="previewWarning"></div>
      <ul id="previewList" class="previewList"></ul>
    </div>

    <div id="csvFallbackBox" class="csvFallbackBox">
      <div id="csvFallbackText">Tabela virtualizada ou bloqueada? Exporte o CSV no Seller Center e importe no painel sem enviar linhas ROW-N.</div>
      <button id="openCsvFallbackBtn" type="button">Abrir importador CSV no painel</button>
    </div>

    <div id="syncMeta" class="meta"></div>

    <div class="actions">
      <button id="saveBtn" type="button">Salvar configuração</button>
      <button id="testBtn" type="button">Testar conexão (lote 202)</button>
      <button id="previewBtn" type="button">Pré-visualizar 3 primeiros SKUs</button>
      <button id="captureBtn" type="button" class="primary" disabled>Capturar página atual da TikTok Shop</button>
      <button id="flushBtn" type="button">Forçar reenvio da fila (0)</button>
      <button id="clearQueueBtn" type="button" disabled>Limpar fila pendente (0)</button>
    </div>

    <pre id="statusBox">Pronto.</pre>

    <script type="module" src="popup.js"></script>
  </body>
</html>
`;

  const popupJs = `import { syncExtensionBadge } from './badgeSync.js';
import { getColumnMapping, normalizeColumnMapping, saveColumnMapping } from './columnMapper.js';
import { getConfig, getQueue, saveConfig } from './cryptoAndQueue.js';

const el = (id) => document.getElementById(id);

const apiBaseUrlInput = el('apiBaseUrl');
const bearerTokenInput = el('bearerToken');
const tenantIdInput = el('tenantId');
const shopIdInput = el('shopId');
const colInputs = {
  skuCol: el('colSku'),
  titleCol: el('colTitle'),
  priceCol: el('colPrice'),
  ordersCol: el('colOrders'),
  unitsCol: el('colUnits'),
  revenueCol: el('colRevenue'),
  stockCol: el('colStock'),
};
const authAlert = el('authAlert');
const syncMeta = el('syncMeta');
const previewBox = el('previewBox');
const previewWarning = el('previewWarning');
const previewList = el('previewList');
const csvFallbackBox = el('csvFallbackBox');
const csvFallbackText = el('csvFallbackText');
const openCsvFallbackBtn = el('openCsvFallbackBtn');
const statusBox = el('statusBox');
const saveBtn = el('saveBtn');
const testBtn = el('testBtn');
const previewBtn = el('previewBtn');
const captureBtn = el('captureBtn');
const flushBtn = el('flushBtn');
const clearQueueBtn = el('clearQueueBtn');

const allButtons = [saveBtn, testBtn, previewBtn, captureBtn, flushBtn, clearQueueBtn, openCsvFallbackBtn];
let previewConfirmedKey = null;
let previewAllRowsBroken = false;
let currentQueueCount = 0;

function mappingKey(cols) {
  return JSON.stringify(cols);
}

function syncCaptureGate() {
  const currentKey = mappingKey(readColumnMappingFromForm());
  captureBtn.disabled = previewConfirmedKey !== currentKey || previewAllRowsBroken;
  clearQueueBtn.disabled = currentQueueCount === 0;
}

function setBusy(busy) {
  for (const btn of allButtons) btn.disabled = busy;
  if (!busy) syncCaptureGate();
}

function renderPreviewRows(rows) {
  previewList.textContent = '';
  const allMissingPriceOrTitle =
    rows.length > 0 &&
    rows.every((row) => {
      const issues = Array.isArray(row.issues) ? row.issues : [];
      return issues.includes('missing_price') || issues.includes('missing_title');
    });

  const allBroken =
    rows.length > 0 &&
    rows.every((row) => {
      const issues = Array.isArray(row.issues) ? row.issues : [];
      return (
        issues.includes('missing_sku') ||
        issues.includes('missing_price') ||
        issues.includes('price_out_of_range')
      );
    });
  previewAllRowsBroken = allBroken;

  if (allBroken || allMissingPriceOrTitle) {
    previewWarning.textContent =
      'Envio bloqueado: linhas com SKU/preço inválidos ou fora de faixa. Ajuste o mapeamento (0..15) ou use o importador CSV.';
    previewWarning.style.display = 'block';
    csvFallbackText.textContent =
      'Não enviamos linhas inválidas (ROW-N). Ajuste as colunas (0..15) ou importe o CSV exportado do Seller Center no painel.';
    csvFallbackBox.style.display = 'block';
  } else if (rows.some((row) => Array.isArray(row.issues) && row.issues.length > 0)) {
    previewWarning.textContent =
      'Aviso: algumas linhas têm campos ausentes. Revise as colunas destacadas abaixo.';
    previewWarning.style.display = 'block';
    csvFallbackBox.style.display = 'none';
  } else {
    previewWarning.textContent = '';
    previewWarning.style.display = 'none';
    csvFallbackBox.style.display = 'none';
  }

  for (const row of rows.slice(0, 3)) {
    const issues = Array.isArray(row.issues) ? row.issues : [];
    const li = document.createElement('li');
    li.className = 'previewItem';
    if (
      issues.includes('price_out_of_range') ||
      (issues.includes('missing_price') && issues.includes('missing_title'))
    ) {
      li.className += ' previewItemDanger';
    } else if (issues.length > 0) {
      li.className += ' previewItemWarn';
    }

    const skuEl = document.createElement('span');
    skuEl.className = 'previewSku';
    skuEl.textContent = String(row.external_sku_id || '—');

    const priceEl = document.createElement('span');
    priceEl.className = 'previewPrice';
    const priceNum = Number(row.observed_price);
    priceEl.textContent = Number.isFinite(priceNum)
      ? priceNum.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })
      : 'R$ 0,00';

    const titleEl = document.createElement('span');
    titleEl.className = 'previewTitle';
    titleEl.textContent = String(row.product_title || 'Sem título');

    li.appendChild(skuEl);
    li.appendChild(priceEl);
    li.appendChild(titleEl);

    if (issues.length > 0) {
      const issuesEl = document.createElement('span');
      issuesEl.className = 'previewIssues';
      issuesEl.textContent = 'Issues: ' + issues.join(', ');
      li.appendChild(issuesEl);
    }

    previewList.appendChild(li);
  }
  previewBox.style.display = rows.length > 0 ? 'block' : 'none';
}

function invalidatePreview() {
  previewConfirmedKey = null;
  previewAllRowsBroken = false;
  previewBox.style.display = 'none';
  previewWarning.textContent = '';
  previewWarning.style.display = 'none';
  previewList.textContent = '';
  csvFallbackBox.style.display = 'none';
  syncCaptureGate();
}

function readColumnMappingFromForm() {
  return normalizeColumnMapping({
    skuCol: colInputs.skuCol.value,
    titleCol: colInputs.titleCol.value,
    priceCol: colInputs.priceCol.value,
    ordersCol: colInputs.ordersCol.value,
    unitsCol: colInputs.unitsCol.value,
    revenueCol: colInputs.revenueCol.value,
    stockCol: colInputs.stockCol.value,
  });
}

async function refreshState() {
  const [cfg, queue, cols] = await Promise.all([
    getConfig(),
    getQueue(),
    getColumnMapping(),
  ]);
  apiBaseUrlInput.value = cfg.apiBaseUrl;
  bearerTokenInput.value = cfg.bearerToken;
  tenantIdInput.value = cfg.tenantId;
  shopIdInput.value = cfg.shopId;
  colInputs.skuCol.value = String(cols.skuCol);
  colInputs.titleCol.value = String(cols.titleCol);
  colInputs.priceCol.value = String(cols.priceCol);
  colInputs.ordersCol.value = String(cols.ordersCol);
  colInputs.unitsCol.value = String(cols.unitsCol);
  colInputs.revenueCol.value = String(cols.revenueCol);
  colInputs.stockCol.value = String(cols.stockCol);
  authAlert.style.display = cfg.authRequired ? 'block' : 'none';
  currentQueueCount = queue.length;
  flushBtn.textContent = \`Forçar reenvio da fila (\${queue.length})\`;
  clearQueueBtn.textContent = \`Limpar fila pendente (\${queue.length})\`;
  clearQueueBtn.disabled = queue.length === 0;
  syncMeta.textContent = cfg.lastSyncAt
    ? \`Última sincronização: \${new Date(cfg.lastSyncAt).toLocaleString('pt-BR')}\`
    : 'Nenhuma sincronização registrada ainda.';
  await syncExtensionBadge();
}

async function handleSave() {
  setBusy(true);
  try {
    await saveConfig({
      apiBaseUrl: apiBaseUrlInput.value,
      bearerToken: bearerTokenInput.value,
      tenantId: tenantIdInput.value,
      shopId: shopIdInput.value,
    });
    await saveColumnMapping(readColumnMappingFromForm());
    statusBox.textContent = 'Configuração e mapeamento de colunas salvos em chrome.storage.local.';
    await refreshState();
  } catch (err) {
    statusBox.textContent = err instanceof Error ? err.message : 'Erro ao salvar configuração.';
  } finally {
    setBusy(false);
  }
}

async function sendAction(type, extra = {}) {
  setBusy(true);
  try {
    const resp = await chrome.runtime.sendMessage({ type, ...extra });
    statusBox.textContent = JSON.stringify(resp, null, 2);
    await refreshState();
  } catch (err) {
    statusBox.textContent = err instanceof Error ? err.message : 'Erro ao comunicar com o service worker.';
  } finally {
    setBusy(false);
  }
}

async function handlePreviewCurrentTab() {
  const cols = await saveColumnMapping(readColumnMappingFromForm());
  setBusy(true);
  try {
    const resp = await chrome.runtime.sendMessage({
      type: 'PREVIEW_CURRENT_TAB',
      columnMapping: cols,
    });
    if (resp && resp.ok && Array.isArray(resp.rows) && resp.rows.length > 0) {
      renderPreviewRows(resp.rows);
      previewConfirmedKey = mappingKey(cols);
      statusBox.textContent =
        resp.allRowsBroken || resp.allMissingPriceOrTitle
          ? 'Envio bloqueado: todas as linhas estão incompletas ou com preço fora de faixa. Ajuste colunas (0..15) ou use CSV.'
          : 'Prévia validada com ' + resp.rows.length + ' SKU(s) via ' + (resp.sourceKind || 'table') + '. Confira acima e clique em Capturar.';
    } else {
      invalidatePreview();
      if (
        resp &&
        (resp.error === 'no_table_rows_detected' ||
          resp.error === 'no_valid_product_rows_detected' ||
          resp.error === 'scripting_blocked_use_csv')
      ) {
        csvFallbackText.textContent =
          resp.hint ||
          'Não foi possível ler a tabela desta página. Exporte o CSV no Seller Center e importe pelo painel.';
        csvFallbackBox.style.display = 'block';
      }
      statusBox.textContent = JSON.stringify(resp || { ok: false, error: 'preview_failed' }, null, 2);
    }
    await refreshState();
  } catch (err) {
    invalidatePreview();
    statusBox.textContent = err instanceof Error ? err.message : 'Erro ao gerar prévia da aba atual.';
  } finally {
    setBusy(false);
  }
}

async function handleOpenCsvFallback() {
  const cfg = await getConfig();
  const baseUrl = String(cfg.apiBaseUrl || 'https://validado.croca.shop').replace(/\\/+$/, '');
  if (chrome.tabs && typeof chrome.tabs.create === 'function') {
    await chrome.tabs.create({ url: baseUrl + '/' });
  }
}

async function handleCaptureWithMapping() {
  const cols = await saveColumnMapping(readColumnMappingFromForm());
  if (previewConfirmedKey !== mappingKey(cols) || previewAllRowsBroken) {
    statusBox.textContent = 'Ajuste as colunas e gere uma prévia válida antes de enviar.';
    syncCaptureGate();
    return;
  }
  await sendAction('CAPTURE_CURRENT_TAB', { columnMapping: cols });
}

for (const input of Object.values(colInputs)) {
  input.addEventListener('input', invalidatePreview);
}

saveBtn.addEventListener('click', () => void handleSave());
testBtn.addEventListener('click', () => void sendAction('TEST_CONNECTION'));
previewBtn.addEventListener('click', () => void handlePreviewCurrentTab());
captureBtn.addEventListener('click', () => void handleCaptureWithMapping());
flushBtn.addEventListener('click', () => void sendAction('FLUSH_QUEUE'));
clearQueueBtn.addEventListener('click', () => void sendAction('CLEAR_QUEUE'));
openCsvFallbackBtn.addEventListener('click', () => void handleOpenCsvFallback());

syncCaptureGate();
void refreshState();
`;

  const readmeTxt = `Validador de Produtos — AI | Extensão Chrome Manifest V3 (v${EXTENSION_BUILD_VERSION})
===================================================================

Arquivos incluídos:
- manifest.json        (host_permissions alinhado a ${cleanApiBase} + Seller Center)
- columnMapper.js      (mapeamento configurável de colunas 0..15 em chrome.storage.local)
- sellerDomExtractor.js (extrator híbrido table e role="grid" virtualizado)
- sellerTableParser.js (ignora linhas Expandir/resumo e rejeita preços > R$ 100.000)
- popupPreview.js      (prévia local dry-run dos 3 primeiros SKUs antes do envio)
- filterAndFlagBatch.js (descarta linhas totalmente vazias e preenche field_flags.missing_fields antes do envio)
- chunkedSubmit.js     (fatia lotes grandes em chunks com Idempotency-Key determinística e parada em 401/403)
- badgeSync.js         (badge dinâmico da fila offline: "!" vermelho em 401/403, contagem laranja na fila)
- cryptoAndQueue.js    (SHA-256, config em chrome.storage.local, fila offline até 100 lotes e limpeza)
- serviceWorker.js     (envio assinado v1.0.0, chrome.alarms 1h, parada em 401/403, prévia e captura em chunks)
- sellerCollector.js   (content script passivo nos domínios TikTok Shop Seller Center)
- popup.html / popup.js (configuração local, seletor de colunas, prévia 3 SKUs, teste 202, captura e limpar fila)

Como instalar:
1. Descompacte este arquivo .zip em uma pasta local.
2. Abra chrome://extensions no Google Chrome.
3. Ative o "Modo do desenvolvedor" (canto superior direito).
4. Clique em "Carregar sem compactação" e selecione a pasta descompactada.
5. Abra o ícone da extensão, cole o Bearer Token gerado no painel e clique em "Salvar configuração".
   NOTA DE SEGURANÇA: O token nunca vem gravado neste pacote; ele fica salvo localmente em chrome.storage.local.
6. Ajuste o bloco "Mapeamento de colunas (0..15)" se o layout da sua região do Seller Center mudar a ordem das colunas.
7. Use "Testar conexão (lote 202)" para validar HTTP 202 com X-Content-SHA256 e Idempotency-Key.
8. Na página da TikTok Shop Seller Center, clique em "Pré-visualizar 3 primeiros SKUs", confirme os dados e então clique em "Capturar página atual da TikTok Shop".
`;

  const zip = new JSZip();
  zip.file('manifest.json', JSON.stringify(manifest, null, 2));
  zip.file('cryptoAndQueue.js', cryptoAndQueueJs);
  zip.file('columnMapper.js', columnMapperJs);
  zip.file('sellerDomExtractor.js', sellerDomExtractorJs);
  zip.file('sellerTableParser.js', sellerTableParserJs);
  zip.file('popupPreview.js', popupPreviewJs);
  zip.file('filterAndFlagBatch.js', filterAndFlagBatchJs);
  zip.file('chunkedSubmit.js', chunkedSubmitJs);
  zip.file('badgeSync.js', badgeSyncJs);
  zip.file('serviceWorker.js', serviceWorkerJs);
  zip.file('sellerCollector.js', sellerCollectorJs);
  zip.file('popup.html', popupHtml);
  zip.file('popup.js', popupJs);
  zip.file('README.txt', readmeTxt);

  return zip;
}

export async function buildChromeExtensionZip(
  params: ChromeExtensionZipParams,
): Promise<Buffer> {
  return buildExtensionZipObject(params).generateAsync({ type: 'nodebuffer' });
}

export async function buildChromeExtensionZipBlob(
  params: ChromeExtensionZipParams,
): Promise<Blob> {
  return buildExtensionZipObject(params).generateAsync({ type: 'blob' });
}
