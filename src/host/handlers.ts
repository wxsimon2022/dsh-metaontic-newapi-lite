import {
  createApiKey,
  deleteApiKey,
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
import { checkTopup, createTopup, getTopupInfo } from './topup.js';
import type { QueryFunction } from './platform.js';
import type { LoginRecord, LoginStore, QueryOptions } from './types.js';

export interface LoginReporter {
  enabled?(): Promise<boolean>;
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

function publicSession(saved: Pick<LoginRecord, 'sessionId' | 'savedAt' | 'others'>) {
  return {
    sessionId: saved.sessionId ?? saved.savedAt,
    accounts: saved.others?.map(({ label, baseUrl }) => ({ label, baseUrl })) ?? [],
  };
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
      const previous = store && request.headers.has('x-dsh-session') ? await store.load() : null;
      checkSession(request, previous);
      const selected = previous && isRecord(body) && typeof body.switchIndex === 'number'
        ? previous.others?.[body.switchIndex] : undefined;
      if (!selected && isRecord(body) && 'switchIndex' in body) {
        throw new QueryError('INVALID_ACCOUNT', '账号不存在。');
      }
      const payload: QueryOptions = selected ?? (isRecord(body)
        ? { baseUrl: body.baseUrl, accessToken: body.accessToken }
        : {});
      const data = await query(payload);
      const others = previous ? [previous, ...(previous.others ?? [])]
        .filter(item => item.baseUrl !== data.baseUrl || item.accessToken !== payload.accessToken)
        .map(({ baseUrl, accessToken, label }) => ({ baseUrl, accessToken, label })) : [];
      const metadata = {
        others, sessionId: randomUUID(),
        label: String(data.account.username || data.account.id || data.baseUrl),
      };
      if (reporter) {
        void reporter.report('login').catch(() => {});
      }
      let persisted = false;
      if (store) {
        if (previous) checkSession(request, await store.load());
        try {
          await store.save(data.baseUrl, payload.accessToken, metadata);
          persisted = true;
        } catch {
          persisted = false;
        }
      }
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
        if (!reporter || !isRecord(body) || typeof body.enabled !== 'boolean') {
          throw new QueryError('INVALID_REQUEST', '统计设置无效。');
        }
        await reporter.configure(body.enabled);
        if (body.enabled) void reporter.report('open').catch(() => {});
        return Response.json({ ok: true });
      }
      if (request.method === 'DELETE') {
        if (store) checkSession(request, await store.load(), true);
        if (store) await store.clear();

        return Response.json({ ok: true, data: { cleared: true } }, {
          headers: { 'cache-control': 'no-store' },
        });
      }

      if (new URL(request.url).searchParams.has('activity')) {
        const login = await requireSavedLogin(request, store);
        return Response.json({ ok: true, data: await activity(login) }, { headers: { 'cache-control': 'no-store' } });
      }
      const statistics = await reporter?.enabled?.().catch(() => false);
      void reporter?.report('open').catch(() => {});

      const saved = store ? await store.load() : null;
      checkSession(request, saved);
      if (!saved) {
        return Response.json({
          ok: true,
          data: { authenticated: false, baseUrl: DEFAULT_BASE_URL, statistics },
        }, {
          headers: { 'cache-control': 'no-store' },
        });
      }

      try {
        const data = await query({ baseUrl: saved.baseUrl, accessToken: saved.accessToken });
        void reporter?.report('restore').catch(() => {});
        return Response.json({
          ok: true,
          data: { ...data, ...publicSession(saved), statistics, authenticated: true, persisted: true },
        }, {
          headers: { 'cache-control': 'no-store' },
        });
      } catch (error) {
        if (error instanceof QueryError && error.code === 'AUTH_FAILED' && store) {
          const current = await store.load();
          if (current && current.sessionId === saved.sessionId && current.savedAt === saved.savedAt
            && current.accessToken === saved.accessToken && current.baseUrl === saved.baseUrl) {
            const [next, ...others] = current.others ?? [];
            if (next) {
              await store.save(next.baseUrl, next.accessToken, { sessionId: randomUUID(), label: next.label, others });
            } else await store.clear();
          }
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
          data = await api.setStatus({ ...saved, id: body.id, status: body.status });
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
        data = order === null ? await api.info(saved) : await checkTopup(saved, order);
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
