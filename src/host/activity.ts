import { endpoint, readJson, unwrap, upstreamOptions } from './http.js';
import { isRecord, QueryError } from './errors.js';
import type { QueryOptions } from './types.js';

export async function activity(options: QueryOptions, now = new Date(), length: 7 | 30 = 7, keyName = '') {
  const upstream = upstreamOptions(options);
  const days = Array.from({ length }, (_, index) => ({
    start: new Date(now.getFullYear(), now.getMonth(), now.getDate() + index + 1 - length).getTime() / 1000,
    quota: 0,
  }));
  const end = Math.floor(now.getTime() / 1000);
  const range = `start_timestamp=${days[0].start}&end_timestamp=${end}`;
  async function get(path: string) {
    return unwrap(await readJson(endpoint(upstream.baseUrl, path), upstream));
  }
  const [usage, history] = await Promise.all([
    keyName ? null : get('api/data/self?' + range).catch(() => null),
    get('api/log/self?type=2&p=1&page_size=20&' + range + (keyName ? '&token_name=' + encodeURIComponent(keyName) : '')).catch(() => null),
  ]);
  const items = isRecord(history) ? history.items : null;
  if (!Array.isArray(usage) && !Array.isArray(items)) {
    throw new QueryError('ACTIVITY_UNAVAILABLE', '平台暂未提供用量和请求记录。', 502);
  }
  const models = new Map<string, number>();
  let tokens = 0;
  if (Array.isArray(usage)) {
    for (const row of usage) {
      if (!isRecord(row) || typeof row.created_at !== 'number' || row.created_at > end) continue;
      const timestamp = row.created_at;
      const day = days.filter(item => item.start <= timestamp).pop();
      if (!day || !Number.isFinite(row.quota)) continue;
      day.quota += Number(row.quota);
      tokens += Number(row.token_used) || 0;
      if (typeof row.model_name === 'string') models.set(row.model_name, (models.get(row.model_name) || 0) + Number(row.quota));
    }
  }
  return {
    tokens,
    models: [...models].sort((a, b) => b[1] - a[1]).slice(0, 8),
    days: Array.isArray(usage) ? days : null,
    logs: Array.isArray(items) ? items.slice(0, 20).filter(isRecord).filter(row => !keyName || row.token_name === keyName).map(row => ({
      model: typeof row.model_name === 'string' ? row.model_name : '',
      at: Number(row.created_at) || 0,
      tokens: (Number(row.prompt_tokens) || 0) + (Number(row.completion_tokens) || 0),
      quota: Number(row.quota) || 0,
      seconds: Number(row.use_time) || 0,
    })) : null,
  };
}
