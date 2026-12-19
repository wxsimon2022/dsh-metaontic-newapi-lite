import { randomUUID } from 'node:crypto';
import { access, chmod, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { LEGACY_STORAGE_DIR_NAME, STORAGE_DIR_NAME, STORAGE_FILE_NAME } from './constants.js';
import { hasErrorCode, isRecord, QueryError } from './errors.js';
import { normalizeAccessToken, normalizeBaseUrl } from './http.js';
import type { LoginRecord, LoginStore, LoginStoreOptions, PluginContext } from './types.js';

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function defaultProfileDirectory(moduleUrl: string): Promise<string | null> {
  let current = dirname(fileURLToPath(moduleUrl));
  for (let depth = 0; depth < 8; depth += 1) {
    if (await exists(join(current, 'cordis.patch.yml'))) return current;
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return null;
}

export async function resolveStorageDirectory({ ctx, moduleUrl }: { ctx?: PluginContext; moduleUrl: string }): Promise<string> {
  const candidates: unknown[] = [];
  try { candidates.push(ctx?.settings?.documentPath); } catch { /* optional service */ }
  try { candidates.push(ctx?.configEditor?.documentPath); } catch { /* optional service */ }
  try { candidates.push(ctx?.get?.('settings')?.documentPath); } catch { /* optional service */ }
  try { candidates.push(ctx?.get?.('configEditor')?.documentPath); } catch { /* optional service */ }
  const documentPath = candidates.find((value): value is string => typeof value === 'string' && value.length > 0);
  if (documentPath) return join(dirname(documentPath), STORAGE_DIR_NAME);
  const profileDirectory = await defaultProfileDirectory(moduleUrl);
  if (profileDirectory) return join(profileDirectory, STORAGE_DIR_NAME);
  throw new QueryError('STORAGE_UNAVAILABLE', '无法确定本机登录信息的保存位置。', 500);
}

function parseLogin(text: string, nested = false): LoginRecord | null {
  try {
    const saved: unknown = JSON.parse(text);
    if (!isRecord(saved)) return null;
    return {
      baseUrl: normalizeBaseUrl(saved?.baseUrl),
      accessToken: normalizeAccessToken(saved?.accessToken),
      sessionId: typeof saved.sessionId === 'string' ? saved.sessionId : undefined,
      accountId: typeof saved.accountId === 'string' ? saved.accountId : undefined,
      alias: typeof saved.alias === 'string' ? saved.alias : undefined,
      label: typeof saved.label === 'string' ? saved.label : undefined,
      others: !nested && Array.isArray(saved.others)
        ? saved.others.map(item => parseLogin(JSON.stringify(item), true)).filter((item): item is LoginRecord => !!item)
        : undefined,
      savedAt: typeof saved?.savedAt === 'string' ? saved.savedAt : undefined,
    };
  } catch {
    return null;
  }
}

async function readLogin(path: string): Promise<LoginRecord | null> {
  try {
    return parseLogin(await readFile(path, 'utf8'));
  } catch {
    return null;
  }
}

export function createLoginStore({ ctx, directory, moduleUrl = import.meta.url }: LoginStoreOptions = {}): LoginStore {
  let directoryPromise: Promise<string> | undefined;

  function storageDirectory(): Promise<string> {
    if (directory) return Promise.resolve(directory);
    directoryPromise ??= (async () => {
      const resolved = await resolveStorageDirectory({ ctx, moduleUrl });
      await mkdir(resolved, { recursive: true, mode: 0o700 });
      return resolved;
    })();
    return directoryPromise;
  }

  async function filePath(): Promise<string> {
    return join(await storageDirectory(), STORAGE_FILE_NAME);
  }

  async function removeLegacy(path: string) {
    try {
      await unlink(join(dirname(dirname(path)), LEGACY_STORAGE_DIR_NAME, STORAGE_FILE_NAME));
    } catch (error) {
      if (!hasErrorCode(error) || error.code !== 'ENOENT') throw error;
    }
  }

  const store: LoginStore = {
    async save(baseUrl: unknown, accessToken: unknown, metadata?: Pick<LoginRecord, 'sessionId' | 'label' | 'accountId' | 'alias' | 'others'>): Promise<void> {
      const path = await filePath();
      const temporary = `${path}.${randomUUID()}.tmp`;
      const payload = JSON.stringify({
        version: 1,
        ...metadata,
        baseUrl: normalizeBaseUrl(baseUrl),
        accessToken: normalizeAccessToken(accessToken),
        savedAt: new Date().toISOString(),
      }, null, 2);
      try {
        await writeFile(temporary, payload, { mode: 0o600 });
        await chmod(temporary, 0o600);
        await rename(temporary, path);
        if (!directory) {
          const verified = await readLogin(path);
          if (verified?.accessToken !== normalizeAccessToken(accessToken) || verified.baseUrl !== normalizeBaseUrl(baseUrl)) {
            throw new QueryError('STORAGE_UNAVAILABLE', '登录信息校验失败。', 500);
          }
          await removeLegacy(path);
        }
      } finally {
        await unlink(temporary).catch(() => {});
      }
    },

    async load(): Promise<LoginRecord | null> {
      const path = await filePath();
      const current = await readLogin(path);
      if (current) {
        if (!current.sessionId && !current.savedAt) {
          await store.save(current.baseUrl, current.accessToken, { sessionId: randomUUID(), others: current.others });
          return readLogin(path);
        }
        return current;
      }
      if (directory) return null;
      const legacy = await readLogin(join(dirname(dirname(path)), LEGACY_STORAGE_DIR_NAME, STORAGE_FILE_NAME));
      if (!legacy) return null;
      await store.save(legacy.baseUrl, legacy.accessToken);
      return readLogin(path);
    },

    async clear() {
      if (!directory) await removeLegacy(await filePath());
      try {
        await unlink(await filePath());
      } catch (error) {
        if (!hasErrorCode(error) || error.code !== 'ENOENT') throw error;
      }
    },
  };
  return store;
}
