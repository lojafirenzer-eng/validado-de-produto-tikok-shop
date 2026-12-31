import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import JSZip from 'jszip';
import {
  buildChromeExtensionZip,
  EXTENSION_BUILD_VERSION,
} from '../src/server/extensionPackager.ts';

const DEFAULT_API_BASE_URL =
  'https://ais-dev-csp2ces6gju4fdbhojbhfp-467273287057.us-west1.run.app';

function validateAndNormalizeApiBaseUrl(rawUrl) {
  const trimmed = String(rawUrl || '').trim().replace(/\/+$/, '');
  const parsed = new URL(trimmed);
  const isHttps = parsed.protocol === 'https:';
  const isLocalHttp =
    parsed.protocol === 'http:' &&
    (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1');
  if (!isHttps && !isLocalHttp) {
    throw new Error(
      `API_BASE_URL inválida (${trimmed}). Use HTTPS ou http://localhost.`,
    );
  }
  return `${parsed.protocol}//${parsed.host}`;
}

function validateManifest(manifest) {
  if (!manifest || manifest.manifest_version !== 3) {
    throw new Error('manifest.template.json deve ter manifest_version: 3.');
  }
  if (!Array.isArray(manifest.permissions) || !manifest.permissions.includes('storage')) {
    throw new Error('manifest.template.json deve incluir permissions válidas.');
  }
  if (!Array.isArray(manifest.host_permissions) || manifest.host_permissions.length === 0) {
    throw new Error('manifest.template.json deve incluir host_permissions válidas.');
  }
}

async function main() {
  const rawApiBaseUrl =
    process.env.API_BASE_URL || process.env.APP_URL || DEFAULT_API_BASE_URL;
  const apiBaseUrl = validateAndNormalizeApiBaseUrl(rawApiBaseUrl);
  const originPattern = `${apiBaseUrl}/*`;

  const rootDir = process.cwd();
  const templatePath = path.join(rootDir, 'manifest.template.json');
  const outDir = path.join(rootDir, 'artifacts');
  const outZip = path.join(outDir, 'validador-produtos-ai.zip');

  const manifest = JSON.parse(fs.readFileSync(templatePath, 'utf8'));
  manifest.version = EXTENSION_BUILD_VERSION;
  manifest.host_permissions = Array.from(
    new Set([originPattern, ...(manifest.host_permissions ?? [])]),
  );
  validateManifest(manifest);

  const baseBuffer = await buildChromeExtensionZip({
    apiBaseUrl,
    tenantId: process.env.TENANT_ID || '',
    shopId: process.env.SHOP_ID || '',
    currency: process.env.SHOP_CURRENCY || 'BRL',
    timezone: process.env.SHOP_TIMEZONE || 'America/Sao_Paulo',
  });

  const zip = await JSZip.loadAsync(baseBuffer);
  zip.file('manifest.json', JSON.stringify(manifest, null, 2));

  const finalBuffer = await zip.generateAsync({
    type: 'nodebuffer',
    compression: 'DEFLATE',
    compressionOptions: { level: 9 },
  });

  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(outZip, finalBuffer);

  const zipBytes = fs.readFileSync(outZip);
  const zipSha256 = crypto.createHash('sha256').update(zipBytes).digest('hex');
  const shaFile = `${outZip}.sha256`;
  fs.writeFileSync(shaFile, `${zipSha256}  ${path.basename(outZip)}\n`, 'utf8');

  console.log(
    JSON.stringify({
      outZip: path.relative(rootDir, outZip),
      shaFile: path.relative(rootDir, shaFile),
      zipSha256,
      injectedHostPermission: originPattern,
      version: manifest.version,
      files: Object.keys(zip.files).sort(),
      bytes: finalBuffer.length,
    }),
  );
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
