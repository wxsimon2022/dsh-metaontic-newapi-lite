import { endpoint, readJson, unwrap, upstreamOptions } from './http.js';
import { isRecord, QueryError } from './errors.js';
import type { QueryOptions } from './types.js';

export async function activity(options: QueryOptions, now = new Date()) {
  const upstream = upstreamOptions(options);
  const days = Array.from({ length: 7 }, (_, index) => ({
    start: new Date(now.getFullYear(), now.getMonth(), now.getDate() + index - 6).getTime() / 1000,
    quota: 0,
  }));
  const end = Math.floor(now.getTime() / 1000);
  const range = `start_timestamp=${days[0].start}&end_timestamp=${end}`;
  async function get(path: string) {
    return unwrap(await readJson(endpoint(upstream.baseUrl, path), upstream));
  }
  const [usage, history] = await Promise.all([
    get('api/data/self?' + range).catch(() => null),
    get('api/log/self?type=2&p=1&page_size=20&' + range).catch(() => null),
  ]);
  const items = isRecord(history) ? history.items : null;
  if (!Array.isArray(usage) && !Array.isArray(items)) {
    throw new QueryError('ACTIVITY_UNAVAILABLE', '平台暂未提供用量和请求记录。', 502);
  }
  if (Array.isArray(usage)) {
    for (const row of usage) {
      if (!isRecord(row) || typeof row.created_at !== 'number' || row.created_at > end) continue;
      const timestamp = row.created_at;
      const day = days.filter(item => item.start <= timestamp).pop();
      if (day && Number.isFinite(row.quota)) day.quota += Number(row.quota);
    }
  }
  return {
    days: Array.isArray(usage) ? days : null,
    logs: Array.isArray(items) ? items.slice(0, 20).filter(isRecord).map(row => ({
      model: typeof row.model_name === 'string' ? row.model_name : '',
      at: Number(row.created_at) || 0,
      tokens: (Number(row.prompt_tokens) || 0) + (Number(row.completion_tokens) || 0),
      quota: Number(row.quota) || 0,
      seconds: Number(row.use_time) || 0,
    })) : null,
  };
}
