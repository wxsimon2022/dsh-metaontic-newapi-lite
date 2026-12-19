import { SESSION_PATH } from './constants.js';
import { request } from './request.js';
import { formatQuota, type CardProps, type ClientRuntime } from './runtime.js';

interface Activity {
  models: [string, number][];
  tokens: number;
  days: { start: number; quota: number }[] | null;
  logs: { model: string; at: number; tokens: number; quota: number; seconds: number }[] | null;
}

export function createActivity({ React, h, t }: ClientRuntime) {
  return function ActivityPanel({ data, keyName }: CardProps & { keyName?: string }) {
    const [value, setValue] = React.useState<Activity | null>(null);
    const [busy, setBusy] = React.useState(false);
    const [error, setError] = React.useState('');
    async function load(period: 7 | 30) {
      setBusy(true);
      setError('');
      try {
        const { response, payload } = await request<{ ok: boolean; data: Activity }>(
          SESSION_PATH + '?activity=1&days=' + period + (keyName ? '&name=' + encodeURIComponent(keyName) : ''), { method: 'GET' }, data, t);
        if (!response.ok || !payload.ok) throw new Error(t('usageUnavailable'));
        setValue(payload.data);
      } catch (failure) {
        setError(failure instanceof Error ? failure.message : t('usageUnavailable'));
      } finally { setBusy(false); }
    }
    const days = value?.days || [];
    const total = days.reduce((sum, day) => sum + day.quota, 0);
    const today = days[days.length - 1]?.quota || 0;
    const yesterday = days[days.length - 2]?.quota || 0;
    const average = (total - today) / Math.max(1, days.length - 1);
    const max = Math.max(1, ...(value?.days || []).map(day => day.quota));
    return h('section', { className: 'mat-card' }, [
      h('button', { key: 'load', className: 'mat-btn', onClick: () => load(7), disabled: busy },
        busy ? t('refreshing') : t(keyName ? 'dailyLogs' : 'activity')),
      h('button', { key: 'month', className: 'mat-btn', onClick: () => load(30), disabled: busy }, t('month')),
      busy && h('div', { key: 'pending', className: 'mat-skeleton' }),
      days.length > 0 ? h('div', { key: 'summary', className: 'mat-history' }, [
        h('div', { key: 'change' }, [t('today') + ' ' + formatQuota(today, data.platform),
          t('yesterday') + ' ' + formatQuota(yesterday, data.platform),
          yesterday ? ((today - yesterday) * 100 / yesterday).toFixed(1) + '%' : '—'].join(' · ')),
        h('div', { key: 'tokens' }, String(value?.tokens || 0) + ' tokens'),
        average > 0 && data.account.quota != null ? h('div', { key: 'estimate' },
          t('estimateDays', { count: Math.max(0, Math.floor(Number(data.account.quota) / average)) })) : null,
        ...(value?.models || []).map(([name, quota]) => h('div', { key: 'model-' + name },
          name + ' · ' + formatQuota(quota, data.platform) + ' · ' + (total ? (quota * 100 / total).toFixed(1) : 0) + '%')),
      ]) : null,
      error && h('p', { key: 'error', role: 'alert' }, error),
      value && !keyName && (value.days ? h('div', { key: 'chart' }, value.days.map(({ start, quota }, i) =>
        h('div', { key: start, className: 'mat-day' }, [
          i === days.length - 1 ? t('today') : new Date(start * 1000).toLocaleDateString(),
          h('meter', { key: 'meter', min: 0, max, value: quota }),
          formatQuota(quota, data.platform),
        ]))) : t('usageUnavailable')),
      value && (value.logs ? h('div', { key: 'logs', className: 'mat-history' }, [
        h('strong', { key: 'title' }, t('history')),
        value.logs.length === 0 && t('empty'),
        ...value.logs.map((row, index) => h('div', { key: index }, [
          new Date(row.at * 1000).toLocaleString(), row.model, row.tokens + ' tokens',
          formatQuota(row.quota, data.platform), row.seconds + ' s',
        ].join(' · '))),
      ]) : t('logsUnavailable')),
    ]);
  };
}
