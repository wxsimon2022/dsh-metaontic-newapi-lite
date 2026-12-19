import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createLoginStore, createQueryHandler, createSessionHandler, createApiKeysHandler, QueryError } from '../dist/index.js';
import { activity } from '../dist/host/activity.js';
import { checkTopup } from '../dist/host/topup.js';

const baseUrl = 'https://example.org';
const makeRequest = (method, session, body) => new Request(baseUrl, {
  method, headers: session ? { 'x-dsh-session': session } : {}, body: JSON.stringify(body),
});

test('switching accounts rotates session, rejects old actions and exposes only public labels', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'accounts-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const store = createLoginStore({ directory });
  const first = randomUUID();
  const second = randomUUID();
  const login = createQueryHandler({ store, query: async ({ accessToken }) => ({
    baseUrl, account: { username: accessToken === first ? 'a' : 'b' }, platform: {},
  }) });
  const a = await (await login(makeRequest('POST', null, { accessToken: first }))).json();
  const b = await (await login(makeRequest('POST', a.data.sessionId, { accessToken: second }))).json();
  assert.deepEqual(b.data.accounts, [{ label: 'a', baseUrl }]);
  assert.equal(JSON.stringify(b).includes(first), false);
  assert.equal(JSON.stringify(b).includes(second), false);
  const keys = createApiKeysHandler({ store, service: { list: async () => assert.fail() } });
  assert.equal((await keys(makeRequest('GET', a.data.sessionId))).status, 409);
  assert.equal((await keys(makeRequest('GET'))).status, 409);
  const restored = await (await login(makeRequest('POST', b.data.sessionId, { switchIndex: 0 }))).json();
  assert.equal(restored.data.account.username, 'a');
  assert.notEqual(restored.data.sessionId, a.data.sessionId);
  const session = createSessionHandler({ store });
  assert.equal((await session(makeRequest('DELETE', b.data.sessionId))).status, 409);
  assert.equal((await session(makeRequest('DELETE', restored.data.sessionId))).status, 200);
  assert.equal(await store.load(), null);
});

test('a late authentication error cannot clear a newer login', async () => {
  let current = { baseUrl, accessToken: randomUUID(), sessionId: randomUUID() };
  const handler = createSessionHandler({
    store: { load: async () => current, clear: async () => { current = null; } },
    query: async () => {
      current = { ...current, sessionId: randomUUID() };
      throw new QueryError('AUTH_FAILED', 'expired', 401);
    },
  });
  assert.equal((await handler(makeRequest('GET'))).status, 401);
  assert.ok(current);
});

test('usage buckets include local midnight and logs omit unrelated fields', async () => {
  const now = new Date(2026, 11, 19, 12);
  const midnight = new Date(2026, 11, 19).getTime() / 1000;
  const options = { baseUrl, accessToken: randomUUID(), fetchImpl: async (url, init) => {
    assert.equal(init.redirect, 'error');
    const data = url.includes('/data/') ? [
      { created_at: midnight - 1, quota: 3 }, { created_at: midnight, quota: 4 },
      { created_at: midnight + 1, quota: 8 },
    ] : { items: [{ model_name: 'm', prompt_tokens: 2, completion_tokens: 4, content: 'private' }] };
    return Response.json({ success: true, data });
  } };
  const result = await activity(options, now);
  assert.deepEqual(result.days.map(d => d.quota), [0, 0, 0, 0, 0, 3, 12]);
  assert.deepEqual(result.logs, [{ model: 'm', tokens: 6, at: 0, quota: 0, seconds: 0 }]);
  const partial = await activity({ ...options, fetchImpl: async url => {
    if (url.includes('/log/')) throw new Error();
    return Response.json({ data: [] });
  } });
  assert.equal(partial.logs, null);
});

test('only the matching paid order confirms payment', async () => {
  const options = { baseUrl, accessToken: randomUUID(), fetchImpl: async () => Response.json({
    data: { items: [{ trade_no: 'one', status: 'success' }, { trade_no: 'two', status: 'pending' }] },
  }) };
  assert.deepEqual(await checkTopup(options, 'one'), { paid: true });
  assert.deepEqual(await checkTopup(options, 'two'), { paid: false });
  assert.deepEqual(await checkTopup(options, 'absent'), { paid: null });
});

test('session responses omit statistics and reject legacy preference writes', async () => {
  const reporter = { configure: async () => assert.fail(), report: async () => {} };
  const handler = createSessionHandler({ reporter });
  assert.equal((await handler(makeRequest('POST', null, { enabled: true }))).status, 400);
  assert.equal('statistics' in (await (await handler(makeRequest('GET'))).json()).data, false);
});

test('merging by account ID preserves aliases, rejects racing writes and supports individual logout', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'switch-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const store = createLoginStore({ directory });
  let id = 1;
  const login = createQueryHandler({ store, query: async () => ({ baseUrl, account: { id }, platform: {} }) });
  const add = async () => (await login(makeRequest('POST', null, { accessToken: randomUUID() }))).json();
  await add();
  id = 2;
  const second = await add();
  assert.equal(second.data.accounts.length, 1);
  const session = createSessionHandler({ store });
  const rename = alias => session(makeRequest('POST', second.data.sessionId, { action: 'rename', alias }));
  const results = await Promise.all([rename('A'), rename('B')]);
  assert.deepEqual(results.map(r => r.status).sort(), [200, 409]);
  const merged = await add();
  assert.equal(merged.data.accounts.length, 1);
  assert.ok(['A', 'B'].includes(merged.data.alias));
  const leave = await session(makeRequest('POST', merged.data.sessionId, { action: 'leave' }));
  assert.equal(leave.status, 200);
  assert.equal((await store.load()).accountId, '1');
  id = 3;
  const third = await add();
  const removed = await session(makeRequest('POST', third.data.sessionId, { action: 'remove', index: 0 }));
  assert.deepEqual((await removed.json()).data.accounts, []);
});

test('key mutations preserve IP and group restrictions, never forward secrets and stop on incomplete data', async () => {
  const { editApiKey } = await import('../dist/host/api-keys.js');
  const current = {
    id: 3, name: 'test', remain_quota: 42, expired_time: -1, unlimited_quota: false, group: 'auto',
    model_limits_enabled: true, model_limits: 'a', allow_ips: '127.0.0.1', cross_group_retry: true,
  };
  let body;
  const options = { baseUrl, accessToken: randomUUID(), id: 3, changes: { models: 'b,c', name: 'edited' },
    fetchImpl: async (_, init) => {
      if (init.method === 'PUT') body = JSON.parse(init.body);
      return Response.json({ success: true, data: { ...current, key: randomUUID() } });
    } };
  await editApiKey(options);
  assert.deepEqual(body, { ...current, name: 'edited', model_limits: 'b,c' });
  delete current.allow_ips;
  await assert.rejects(editApiKey(options), { code: 'INVALID_RESPONSE' });
});

test('keys fetch later pages once, skipping duplicate ids', async () => {
  const { listApiKeys } = await import('../dist/host/api-keys.js');
  const result = await listApiKeys({ baseUrl, accessToken: randomUUID(), fetchImpl: async url => {
    const page = new URL(url).searchParams.get('p');
    return Response.json({ data: page ? { total: 2, items: page === '1' ? [{ id: 1 }] : [{ id: 1 }, { id: 2 }] } : {} });
  } });
  assert.deepEqual(result.keys.map(key => key.id), [1, 2]);
});

test('pricing supports vendors, valid group rates and more than 100 models', async () => {
  const { listModels } = await import('../dist/host/models.js');
  const result = await listModels({ baseUrl, accessToken: randomUUID(), fetchImpl: async () => Response.json({
    vendors: [{ id: 2, name: 'Example' }], group_ratio: { a: 0.75, b: -1, unused: 8 },
    data: Array.from({ length: 120 }, (_, i) => ({ model_name: String(i), vendor_id: 2, quota_type: 1, enable_groups: ['a', 'b'] })),
  }) });
  assert.equal(result.models.length, 120);
  assert.equal(result.models[0].vendor, 'Example');
  assert.equal(result.models[0].billing, 'call');
  assert.deepEqual({ ...result.rates }, { a: 0.75 });
});

test('30 day totals and key-name log filters restrict returned data', async () => {
  const now = new Date();
  const options = { baseUrl, accessToken: randomUUID(), fetchImpl: async url => Response.json({
    data: url.includes('log/self') ? { items: [{ token_name: 'test', model_name: 'a' }, { token_name: 'other' }] }
      : [{ created_at: Math.floor(+now / 1000), token_used: 8, quota: 12, model_name: 'm' }],
  }) };
  const result = await activity(options, now, 30);
  assert.equal(result.days.length, 30);
  assert.deepEqual(result.models, [['m', 12]]);
  assert.equal(result.tokens, 8);
  const usage = await activity(options, now, 7, 'test');
  assert.equal(usage.days, null);
  assert.deepEqual(usage.logs.map(row => row.model), ['a']);
});
