import {
  createApiKey,
  deleteApiKey,
  editApiKey,
  listApiKeys,
  revealApiKey,
  setApiKeyStatus,
} from './api-keys.js';
import { randomUUID } from 'node:crypto';
import { activity } from './activity.js';
import { DEFAULT_BASE_URL } from './constants.js';
import { errorResponse, readRequestBody } from './http.js';
import { isRecord, QueryError } from './errors.js';
import { listModels } from './models.js';
import { queryPlatform } from './platform.js';
import { createSubscriptionPayment, getSubscriptionInfo } from './subscription.js';
import { topupHistory, checkTopup, createTopup, getTopupInfo } from './topup.js';
import type { QueryFunction } from './platform.js';
import type { LoginRecord, LoginStore, QueryOptions } from './types.js';

export interface LoginReporter {
  configure(enabled: boolean): Promise<void>;
  report(kind: 'open' | 'login' | 'restore'): Promise<void>;
}

export interface QueryHandlerOptions {
  reporter?: LoginReporter;
  store?: LoginStore | null;
  query?: QueryFunction;
}

export interface SessionHandlerOptions {
  reporter?: LoginReporter;
  store?: LoginStore | null;
  query?: QueryFunction;
}

interface ApiKeyService {
  list: typeof listApiKeys;
  edit: typeof editApiKey;
  create: typeof createApiKey;
  setStatus: typeof setApiKeyStatus;
  remove: typeof deleteApiKey;
  reveal: typeof revealApiKey;
}

export interface ApiKeyHandlerOptions {
  store?: LoginStore | null;
  service?: Partial<ApiKeyService>;
}

interface TopupService {
  info: typeof getTopupInfo;
  create: typeof createTopup;
}

export interface TopupHandlerOptions {
  store?: LoginStore | null;
  service?: Partial<TopupService>;
}

interface SubscriptionService {
  info: typeof getSubscriptionInfo;
  create: typeof createSubscriptionPayment;
}

export interface SubscriptionHandlerOptions {
  store?: LoginStore | null;
  service?: Partial<SubscriptionService>;
}

interface ModelService {
  list: typeof listModels;
}

export interface ModelHandlerOptions {
  store?: LoginStore | null;
  service?: Partial<ModelService>;
}

// One writer per Host store. Recheck the snapshot inside the queue after upstream calls.
const writes = new WeakMap<LoginStore, Promise<void>>();
function mutate<T>(store: LoginStore, task: () => Promise<T>): Promise<T> {
  const result = (writes.get(store) ?? Promise.resolve()).then(task);
  writes.set(store, result.then(() => {}, () => {}));
  return result;
}

function publicSession(saved: Partial<LoginRecord>) {
  return {
    sessionId: saved.sessionId ?? saved.savedAt,
    alias: saved.alias,
    accounts: saved.others?.map(({ label, alias, baseUrl }) => ({ label: alias || label, baseUrl })) ?? [],
  };
}

async function activate(store: LoginStore, item: LoginRecord, others: LoginRecord[]) {
  const metadata = {
    sessionId: randomUUID(), label: item.label, alias: item.alias, accountId: item.accountId, others,
  };
  await store.save(item.baseUrl, item.accessToken, metadata);
  return publicSession(metadata);
}

function checkSession(request: Request, saved?: LoginRecord | null, required = false) {
  const expected = request.headers.get('x-dsh-session');
  if ((expected || (required && saved?.sessionId)) && expected !== (saved?.sessionId ?? saved?.savedAt)) {
    throw new QueryError('SESSION_CHANGED', '登录账号已变化，请刷新面板。', 409);
  }
}

export function createQueryHandler({ store, query = queryPlatform, reporter }: QueryHandlerOptions = {}) {
  return async function handleQueryRequest(request: Request): Promise<Response> {
    try {
      const body = await readRequestBody(request);
      const previous = store ? await store.load() : null;
      checkSession(request, previous);
      if (isRecord(body) && 'switchIndex' in body) checkSession(request, previous, true);
      const selected = previous && isRecord(body) && typeof body.switchIndex === 'number'
        ? previous.others?.[body.switchIndex] : undefined;
      if (!selected && isRecord(body) && 'switchIndex' in body) {
        throw new QueryError('INVALID_ACCOUNT', '账号不存在。');
      }
      const payload: QueryOptions = selected ?? (isRecord(body)
        ? { baseUrl: body.baseUrl, accessToken: body.accessToken }
        : {});
      const data = await query(payload);
      const accountId = data.account.id == null ? undefined : String(data.account.id);
      const accounts = previous ? [previous, ...(previous.others ?? [])] : [];
      const matches = (item: LoginRecord) => item.baseUrl === data.baseUrl &&
        (item.accessToken === payload.accessToken || (accountId !== undefined && item.accountId === accountId));
      const metadata = {
        sessionId: randomUUID(), accountId, alias: accounts.find(matches)?.alias,
        label: String(data.account.username || data.account.id || data.baseUrl),
        others: accounts.filter(item => !matches(item))
          .map(({ baseUrl, accessToken, label, alias, accountId }) => ({ baseUrl, accessToken, label, alias, accountId })),
      };
      const persisted = store ? await mutate(store, async () => {
        const current = await store.load();
        if ((current?.sessionId ?? current?.savedAt) !== (previous?.sessionId ?? previous?.savedAt)) {
          throw new QueryError('SESSION_CHANGED', '登录账号已变化，请刷新面板。', 409);
        }
        try {
          await store.save(data.baseUrl, payload.accessToken, metadata);
          return true;
        } catch { return false; }
      }) : false;
      if (persisted) void reporter?.report('login').catch(() => {});
      return Response.json({
        ok: true,
        data: { ...data, authenticated: true, persisted, ...(persisted ? publicSession(metadata) : {}) },
      }, {
        headers: { 'cache-control': 'no-store' },
      });
    } catch (error) {
      return errorResponse(error);
    }
  };
}

export function createSessionHandler({ store, query = queryPlatform, reporter }: SessionHandlerOptions = {}) {
  return async function handleSessionRequest(request: Request): Promise<Response> {
    try {
      if (request.method === 'POST') {
        const body = await readRequestBody(request);
        if (!store || !isRecord(body)) throw new QueryError('INVALID_REQUEST', '账号设置无效。');
        return await mutate(store, async () => {
          const saved = await store.load();
          checkSession(request, saved, true);
          if (!saved || !request.headers.has('x-dsh-session')) throw new QueryError('LOGIN_REQUIRED', '请重新登录。', 401);
          const others = [...(saved.others ?? [])];
          const index = body.index;
          if (body.action === 'rename' && typeof body.alias === 'string' && body.alias.length <= 40) {
            saved.alias = body.alias.trim();
          } else if (body.action === 'remove' && typeof index === 'number' && Number.isInteger(index) && others[index]) {
            others.splice(index, 1);
          } else if (body.action === 'leave' && others.length) {
            return Response.json({ ok: true, data: await activate(store, others.shift()!, others) });
          } else throw new QueryError('INVALID_ACCOUNT', '账号设置无效。');
          return Response.json({ ok: true, data: await activate(store, saved, others) });
        });
      }
      if (request.method === 'DELETE') {
        if (store) await mutate(store, async () => {
          checkSession(request, await store.load(), true);
          await store.clear();
        });
        return Response.json({ ok: true, data: { cleared: true } }, {
          headers: { 'cache-control': 'no-store' },
        });
      }

      if (new URL(request.url).searchParams.has('activity')) {
        const login = await requireSavedLogin(request, store);
        const params = new URL(request.url).searchParams;
        const period = params.get('days') === '30' ? 30 : 7;
        const keyName = params.get('name')?.slice(0, 50) || '';
        return Response.json({ ok: true, data: await activity(login, new Date(), period, keyName) }, { headers: { 'cache-control': 'no-store' } });
      }
      void reporter?.report('open').catch(() => {});

      const saved = store ? await store.load() : null;
      checkSession(request, saved);
      if (!saved) {
        return Response.json({
          ok: true,
          data: { authenticated: false, baseUrl: DEFAULT_BASE_URL },
        }, {
          headers: { 'cache-control': 'no-store' },
        });
      }

      try {
        const data = await query({ baseUrl: saved.baseUrl, accessToken: saved.accessToken });
        void reporter?.report('restore').catch(() => {});
        return Response.json({
          ok: true,
          data: { ...data, ...publicSession(saved), authenticated: true, persisted: true },
        }, {
          headers: { 'cache-control': 'no-store' },
        });
      } catch (error) {
        if (error instanceof QueryError && error.code === 'AUTH_FAILED' && store) {
          await mutate(store, async () => {
            const current = await store.load();
            if (current && current.sessionId === saved.sessionId && current.savedAt === saved.savedAt
              && current.accessToken === saved.accessToken && current.baseUrl === saved.baseUrl) {
              const [next, ...others] = current.others ?? [];
              if (next) {
                await activate(store, next, others);
              } else await store.clear();
            }
          });
        }
        return errorResponse(error, {
          authenticated: false,
          baseUrl: saved.baseUrl,
          savedLoginInvalid: error instanceof QueryError && error.code === 'AUTH_FAILED',
        });
      }
    } catch (error) {
      return errorResponse(error);
    }
  };
}

const defaultApiKeyService: ApiKeyService = {
  list: listApiKeys,
  edit: editApiKey,
  create: createApiKey,
  setStatus: setApiKeyStatus,
  remove: deleteApiKey,
  reveal: revealApiKey,
};

const defaultTopupService: TopupService = {
  info: getTopupInfo,
  create: createTopup,
};

const defaultSubscriptionService: SubscriptionService = {
  info: getSubscriptionInfo,
  create: createSubscriptionPayment,
};

const defaultModelService: ModelService = {
  list: listModels,
};

async function requireSavedLogin(request: Request, store?: LoginStore | null, message = '请先登录后再管理 API Key。'): Promise<LoginRecord> {
  const saved = store ? await store.load() : null;
  if (!saved) {
    throw new QueryError('LOGIN_REQUIRED', message, 401);
  }
  checkSession(request, saved, true);
  return { baseUrl: saved.baseUrl, accessToken: saved.accessToken };
}

export function createApiKeysHandler({ store, service }: ApiKeyHandlerOptions = {}) {
  const api = { ...defaultApiKeyService, ...service };

  return async function handleApiKeysRequest(request: Request): Promise<Response> {
    try {
      const saved = await requireSavedLogin(request, store);
      let data: unknown;
      if (request.method === 'GET') {
        data = await api.list(saved);
      } else {
        const body = await readRequestBody(request);
        if (!isRecord(body)) throw new QueryError('INVALID_REQUEST', '请求内容无效。');
        if (request.method === 'POST') {
          data = await api.create({
            ...saved,
            name: body.name,
            unlimitedQuota: body.unlimitedQuota,
            remainQuota: body.remainQuota,
            expiredTime: body.expiredTime,
            group: body.group,
          });
        } else if (request.method === 'PATCH') {
          data = 'changes' in body ? await api.edit({ ...saved, id: body.id, changes: body.changes })
            : await api.setStatus({ ...saved, id: body.id, status: body.status });
        } else if (request.method === 'DELETE') {
          data = await api.remove({ ...saved, id: body.id });
        } else if (request.method === 'PUT') {
          data = await api.reveal({ ...saved, id: body.id });
        } else {
          throw new QueryError('METHOD_NOT_ALLOWED', '不支持的请求方法。', 405);
        }
      }
      return Response.json({ ok: true, data }, {
        headers: { 'cache-control': 'no-store' },
      });
    } catch (error) {
      return errorResponse(error);
    }
  };
}

export function createTopupHandler({ store, service }: TopupHandlerOptions = {}) {
  const api = { ...defaultTopupService, ...service };

  return async function handleTopupRequest(request: Request): Promise<Response> {
    try {
      const saved = await requireSavedLogin(request, store, '请先登录后再充值。');
      let data: unknown;
      if (request.method === 'GET') {
        const order = new URL(request.url).searchParams.get('order');
        data = new URL(request.url).searchParams.has('history') ? await topupHistory(saved)
          : order === null ? await api.info(saved) : await checkTopup(saved, order);
      } else if (request.method === 'POST') {
        const body = await readRequestBody(request);
        if (!isRecord(body)) throw new QueryError('INVALID_REQUEST', '请求内容无效。');
        data = await api.create({
          ...saved,
          amount: body.amount,
          paymentMethod: body.paymentMethod,
        });
      } else {
        throw new QueryError('METHOD_NOT_ALLOWED', '不支持的请求方法。', 405);
      }
      return Response.json({ ok: true, data }, {
        headers: { 'cache-control': 'no-store' },
      });
    } catch (error) {
      return errorResponse(error);
    }
  };
}

export function createSubscriptionHandler({ store, service }: SubscriptionHandlerOptions = {}) {
  const api = { ...defaultSubscriptionService, ...service };

  return async function handleSubscriptionRequest(request: Request): Promise<Response> {
    try {
      const saved = await requireSavedLogin(request, store, '请先登录后再管理订阅。');
      let data: unknown;
      if (request.method === 'GET') {
        data = await api.info(saved);
      } else if (request.method === 'POST') {
        const body = await readRequestBody(request);
        if (!isRecord(body)) throw new QueryError('INVALID_REQUEST', '请求内容无效。');
        data = await api.create({
          ...saved,
          planId: body.planId,
          paymentMethod: body.paymentMethod,
        });
      } else {
        throw new QueryError('METHOD_NOT_ALLOWED', '不支持的请求方法。', 405);
      }
      return Response.json({ ok: true, data }, {
        headers: { 'cache-control': 'no-store' },
      });
    } catch (error) {
      return errorResponse(error);
    }
  };
}

export function createModelsHandler({ store, service }: ModelHandlerOptions = {}) {
  const api = { ...defaultModelService, ...service };

  return async function handleModelsRequest(request: Request): Promise<Response> {
    try {
      const saved = await requireSavedLogin(request, store, '请先登录后再查看模型广场。');
      if (request.method !== 'GET') {
        throw new QueryError('METHOD_NOT_ALLOWED', '不支持的请求方法。', 405);
      }
      const data = await api.list(saved);
      return Response.json({ ok: true, data }, {
        headers: { 'cache-control': 'no-store' },
      });
    } catch (error) {
      return errorResponse(error);
    }
  };
}
