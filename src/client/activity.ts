import { SESSION_PATH } from './constants.js';
import { request } from './request.js';
import { formatQuota, type CardProps, type ClientRuntime } from './runtime.js';

interface Activity {
  days: { start: number; quota: number }[] | null;
  logs: { model: string; at: number; tokens: number; quota: number; seconds: number }[] | null;
}

export function createActivity({ React, h, t }: ClientRuntime) {
  return function ActivityPanel({ data }: CardProps) {
    const [value, setValue] = React.useState<Activity | null>(null);
    const [busy, setBusy] = React.useState(false);
    const [error, setError] = React.useState('');
    async function load() {
      setBusy(true);
      setError('');
      try {
        const { response, payload } = await request<{ ok: boolean; data: Activity }>(
          SESSION_PATH + '?activity=1', { method: 'GET' }, data, t);
        if (!response.ok || !payload.ok) throw new Error(t('usageUnavailable'));
        setValue(payload.data);
      } catch (failure) {
        setError(failure instanceof Error ? failure.message : t('usageUnavailable'));
      } finally { setBusy(false); }
    }
    const max = Math.max(1, ...(value?.days || []).map(day => day.quota));
    return h('section', { className: 'mat-card' }, [
      h('button', { key: 'load', className: 'mat-btn', onClick: load, disabled: busy },
        busy ? t('refreshing') : t('activity')),
      error && h('p', { key: 'error', role: 'alert' }, error),
      value && (value.days ? h('div', { key: 'chart' }, value.days.map(({ start, quota }, i) =>
        h('div', { key: start, className: 'mat-day' }, [
          i === 6 ? t('today') : new Date(start * 1000).toLocaleDateString(),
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
