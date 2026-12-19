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

test('statistics preference survives session refresh and sign-out', async () => {
  let enabled = false;
  const reporter = { enabled: async () => enabled, configure: async value => { enabled = value; }, report: async () => {} };
  const handler = createSessionHandler({ reporter });
  for (const value of [true, false]) {
    await handler(makeRequest('POST', null, { enabled: value }));
    await handler(makeRequest('DELETE'));
    assert.equal((await (await handler(makeRequest('GET'))).json()).data.statistics, value);
  }
});
