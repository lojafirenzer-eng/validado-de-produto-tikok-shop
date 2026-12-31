export const EXTENSION_ID_REGEX = /^[a-p]{32}$/;

export interface ExtensionEnvConfig {
  allowExtensionOrigin: boolean;
  chromeExtensionIds: string[];
}

export function validateExtensionEnv(env: NodeJS.ProcessEnv = process.env): ExtensionEnvConfig {
  const allowExtensionOrigin = env.ALLOW_EXTENSION_ORIGIN === 'true';
  const raw = (env.CHROME_EXTENSION_ID ?? '').trim();

  if (!raw) {
    if (allowExtensionOrigin && env.NODE_ENV === 'production') {
      throw new Error('missing_chrome_extension_id_in_production');
    }
    return { allowExtensionOrigin, chromeExtensionIds: [] };
  }

  const ids = raw
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);

  for (const id of ids) {
    if (!EXTENSION_ID_REGEX.test(id)) {
      throw new Error(`invalid_chrome_extension_id_format:${id}`);
    }
  }

  return { allowExtensionOrigin, chromeExtensionIds: ids };
}
