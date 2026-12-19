import { createActivity } from './activity.js';
import { request } from './request.js';
import { API_KEYS_PATH } from './constants.js';
import {
  apiKeyExpiryLabel,
  apiKeyStatusLabel,
  apiKeyStatusTone,
  currency,
  displayQuotaToUnits,
  expiryTimeFromDays,
  formatQuota,
  formatNumber,
} from './runtime.js';
import type {
  ApiKeyActionPayload,
  ApiKeyGroup,
  ApiKeyInfo,
  ApiKeySecretPayload,
  ApiKeysPayload,
  CardProps,
  ChangeEventLike,
  ClickEventLike,
  ClientRuntime,
  FormEventLike,
} from './runtime.js';

export function createApiKeysPage({ React, h, t }: ClientRuntime) {
  const History = createActivity({ React, h, t });
  return function ApiKeysPage({ data, state }: CardProps) {
    const [historyId, setHistoryId] = React.useState<number | null>(null);
    const [editing, setEditing] = React.useState<ApiKeyInfo | null>(null);
    const [limits, setLimits] = React.useState('');
    const [search, setSearch] = React.useState(state?.query ?? '');
    const [filter, setFilter] = React.useState(state?.filter ?? '');
    const [page, setPage] = React.useState(state?.page ?? 0);
    const [total, setTotal] = React.useState(0);
    const [keys, setKeys] = React.useState<ApiKeyInfo[]>([]);
    const [loading, setLoading] = React.useState<boolean>(true);
    const [error, setError] = React.useState<string>('');
    const [notice, setNotice] = React.useState<string>('');
    React.useEffect(() => {
      if (state) Object.assign(state, { query: search, filter, page });
    }, [search, filter, page]);
    React.useEffect(() => {
      if (!notice) return;
      const timer = setTimeout(() => setNotice(''), 2500);
      return () => clearTimeout(timer);
    }, [notice]);
    const [copyToast, setCopyToast] = React.useState<number>(0);
    React.useEffect(() => {
      if (!copyToast) return;
      const timer = setTimeout(() => setCopyToast(0), 2000);
      return () => clearTimeout(timer);
    }, [copyToast]);
    const [busyId, setBusyId] = React.useState<number | null>(null);
    const [createOpen, setCreateOpen] = React.useState<boolean>(false);
    const [creating, setCreating] = React.useState<boolean>(false);
    const [name, setName] = React.useState<string>('');
    const [unlimited, setUnlimited] = React.useState<boolean>(true);
    const [quota, setQuota] = React.useState<string>('');
    const [expiryDays, setExpiryDays] = React.useState<string>('0');
    const [groups, setGroups] = React.useState<ApiKeyGroup[]>([]);
    const [group, setGroup] = React.useState<string>('');
    const [revealed, setRevealed] = React.useState<Record<string, string>>({});

    React.useEffect(() => {
      if (!Object.keys(revealed).length) return;
      const hide = () => setRevealed({});
      const timer = setTimeout(hide, 30000);
      if (typeof document !== 'undefined') document.addEventListener('visibilitychange', hide);
      return () => {
        clearTimeout(timer);
        if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', hide);
      };
    }, [revealed]);

    function preferredGroup(list: ApiKeyGroup[]): string {
      const accountGroup = String(data.account.group || '');
      if (accountGroup && list.some(item => item.name === accountGroup)) return accountGroup;
      const fallback = list.find(item => item.name === 'default') || list[0];
      return fallback?.name || accountGroup;
    }

    function groupLabel(item: ApiKeyGroup): string {
      const details = [item.desc, item.ratio !== null ? `${formatNumber(item.ratio)}x` : ''].filter(Boolean);
      return details.length > 0 ? `${item.name} · ${details.join(' · ')}` : item.name;
    }

    async function loadKeys(showLoading = true): Promise<void> {
      if (showLoading) setLoading(true);
      setError('');
      try {
        const { response, payload } = await request<ApiKeysPayload>(API_KEYS_PATH, { method: 'GET', cache: 'no-store' }, data, t);
        if (!response.ok || !payload?.ok) {
          throw new Error(payload?.error?.message || t('apiKeyLoadFailed'));
        }
        const nextGroups = Array.isArray(payload.data?.groups) ? payload.data.groups : [];
        setTotal(payload.data?.total || 0);
        setKeys(Array.isArray(payload.data?.keys) ? payload.data.keys : []);
        setGroups(nextGroups);
        setGroup(previous => previous && nextGroups.some(item => item.name === previous) ? previous : preferredGroup(nextGroups));
        setRevealed({});
      } catch (failure) {
        setError(failure instanceof Error && failure.message ? failure.message : t('apiKeyLoadFailed'));
      } finally {
        if (showLoading) setLoading(false);
      }
    }

    React.useEffect(() => {
      void loadKeys();
    }, [data.baseUrl]);

    React.useEffect(() => {
      if (!createOpen || typeof document === 'undefined') return;
      const previous = document.body.style.overflow;
      document.body.style.overflow = 'hidden';
      return () => { document.body.style.overflow = previous; };
    }, [createOpen]);

    function edit(key: ApiKeyInfo) {
      setEditing(key);
      setName(key.name || '');
      setGroup(key.group || '');
      setUnlimited(!!key.unlimited_quota);
      setQuota(String(Number(key.remain_quota || 0) * currency(data.platform).rate / (Number(data.platform.quota_per_unit) || 500000)));
      setExpiryDays('');
      setLimits(key.model_limits_enabled ? key.model_limits || '' : '');
      setError('');
      setCreateOpen(true);
      setRevealed({});
    }

    function resetCreateForm(): void {
      setEditing(null);
      setLimits('');
      setName('');
      setUnlimited(true);
      setQuota('');
      setExpiryDays('0');
      setGroup(preferredGroup(groups));
    }

    function closeCreate(): void {
      if (creating) return;
      setCreateOpen(false);
      resetCreateForm();
      setError('');
    }

    function handleBackdrop(event: ClickEventLike): void {
      if (event.target === event.currentTarget) closeCreate();
    }

    function handleDialogKeyDown(event: ClickEventLike): void {
      if (event.key === 'Escape') closeCreate();
    }

    async function createKey(event?: FormEventLike): Promise<void> {
      event?.preventDefault?.();
      if (creating) return;
      const keyName = name.trim();
      if (!keyName) {
        setError(t('apiKeyNameRequired'));
        return;
      }
      let remainQuota = 0;
      if (!unlimited) {
        const units = displayQuotaToUnits(quota, data.platform);
        if (!quota.trim() || units === null) {
          setError(t('apiKeyQuotaInvalid'));
          return;
        }
        remainQuota = units;
      }
      const expiredTime = expiryTimeFromDays(expiryDays);
      if (expiredTime === null) {
        setError(t('apiKeyExpiryInvalid'));
        return;
      }
      const changeLimits = editing && limits !== (editing.model_limits_enabled ? editing.model_limits || '' : '');
      if (changeLimits && !limits.trim() && !window.confirm(t('clearLimits'))) return;
      setCreating(true);
      setError('');
      setNotice('');
      try {
        const { response, payload } = await request<ApiKeyActionPayload>(API_KEYS_PATH, {
          method: editing ? 'PATCH' : 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(editing ? {
            id: editing.id,
            changes: {
              ...(keyName !== editing.name ? { name: keyName } : {}),
              ...(expiryDays ? { expiredTime } : {}),
              ...(changeLimits ? { models: limits, clearLimits: !limits.trim() } : {}),
              ...(unlimited !== !!editing.unlimited_quota || (!unlimited && remainQuota !== Number(editing.remain_quota))
                ? { unlimitedQuota: unlimited, remainQuota } : {}),
            },
          } : {
            name: keyName,
            unlimitedQuota: unlimited,
            remainQuota,
            expiredTime,
            group: group || preferredGroup(groups),
          }),
        }, data, t);
        if (!response.ok || !payload?.ok) {
          throw new Error(payload?.error?.message || t('apiKeyActionFailed'));
        }
        setCreateOpen(false);
        resetCreateForm();
        setNotice(t(editing ? 'savedEdit' : 'apiKeyCreated'));
        await loadKeys(false);
      } catch (failure) {
        setError(failure instanceof Error && failure.message ? failure.message : t('apiKeyActionFailed'));
      } finally {
        setCreating(false);
      }
    }

    async function toggleStatus(apiKey: ApiKeyInfo): Promise<void> {
      const id = Number(apiKey.id);
      if (!Number.isSafeInteger(id) || id <= 0) return;
      const nextStatus = Number(apiKey.status) === 1 ? 2 : 1;
      setBusyId(id);
      setError('');
      setNotice('');
      try {
        const { response, payload } = await request<ApiKeyActionPayload>(API_KEYS_PATH, {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ id, status: nextStatus }),
        }, data, t);
        if (!response.ok || !payload?.ok) {
          throw new Error(payload?.error?.message || t('apiKeyActionFailed'));
        }
        setNotice(nextStatus === 1 ? t('apiKeyEnabledNotice') : t('apiKeyDisabledNotice'));
        await loadKeys(false);
      } catch (failure) {
        setError(failure instanceof Error && failure.message ? failure.message : t('apiKeyActionFailed'));
      } finally {
        setBusyId(null);
      }
    }

    async function deleteKey(apiKey: ApiKeyInfo): Promise<void> {
      const id = Number(apiKey.id);
      if (!Number.isSafeInteger(id) || id <= 0) return;
      const keyName = String(apiKey.name || id);
      if (typeof confirm === 'function' && !confirm(t('apiKeyDeleteConfirm', { name: keyName }))) return;
      setBusyId(id);
      setError('');
      setNotice('');
      try {
        const { response, payload } = await request<ApiKeyActionPayload>(API_KEYS_PATH, {
          method: 'DELETE',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ id }),
        }, data, t);
        if (!response.ok || !payload?.ok) {
          throw new Error(payload?.error?.message || t('apiKeyActionFailed'));
        }
        setNotice(t('apiKeyDeleted'));
        await loadKeys(false);
      } catch (failure) {
        setError(failure instanceof Error && failure.message ? failure.message : t('apiKeyActionFailed'));
      } finally {
        setBusyId(null);
      }
    }

    async function toggleReveal(apiKey: ApiKeyInfo, copyOnly = false): Promise<void> {
      const id = Number(apiKey.id);
      if (!Number.isSafeInteger(id) || id <= 0) return;
      if (!copyOnly && revealed[String(id)]) {
        setRevealed(previous => {
          const next = { ...previous };
          delete next[String(id)];
          return next;
        });
        return;
      }
      setBusyId(id);
      setError('');
      setNotice('');
      try {
        const { response, payload } = await request<ApiKeySecretPayload>(API_KEYS_PATH, {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ id }),
        }, data, t);
        const key = payload?.data?.key;
        if (!response.ok || !payload?.ok || typeof key !== 'string' || !key) {
          throw new Error(payload?.error?.message || t('apiKeyRevealFailed'));
        }
        if (copyOnly) {
          await writeKey(key);
        } else {
          if (typeof document === 'undefined' || !document.hidden) setRevealed({ [String(id)]: key });
        }
      } catch (failure) {
        setError(failure instanceof Error && failure.message ? failure.message : t('apiKeyRevealFailed'));
      } finally {
        setBusyId(null);
      }
    }

    async function copyKey(apiKey: ApiKeyInfo): Promise<void> {
      const key = revealed[String(apiKey.id)];
      setError('');
      setNotice('');
      if (!key) {
        await toggleReveal(apiKey, true);
        return;
      }
      setRevealed({});
      await writeKey(key);
    }

    async function writeKey(key: string): Promise<void> {
      try {
        if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
          await navigator.clipboard.writeText(key);
          setCopyToast(previous => previous + 1);
        } else {
          setNotice(t('apiKeyCopyUnavailable'));
        }
      } catch {
        setNotice(t('apiKeyCopyUnavailable'));
      }
    }

    const createForm = createOpen
      ? h('div', { key: 'create-modal', className: 'mat-modal-backdrop', onClick: handleBackdrop }, [
        h('form', {
          key: 'create',
          className: 'mat-key-create mat-modal',
          role: 'dialog',
          'aria-modal': 'true',
          'aria-labelledby': 'mat-key-dialog-title',
          onSubmit: createKey,
          onKeyDown: handleDialogKeyDown,
        }, [
          h('div', { key: 'head', className: 'mat-modal-head' }, [
            h('div', { key: 'copy', className: 'mat-modal-copy' }, [
              h('div', { key: 'title', id: 'mat-key-dialog-title', className: 'mat-modal-title' }, t(editing ? 'editKey' : 'apiKeyNew')),
              h('div', { key: 'hint', className: 'mat-hint' }, t(editing ? 'editHint' : 'apiKeyCreateHint')),
            ]),
            h('button', {
              key: 'close',
              type: 'button',
              className: 'mat-modal-close',
              'aria-label': t('apiKeyCancel'),
              onClick: closeCreate,
              disabled: creating,
            }, '×'),
          ]),
          h('label', { key: 'name', className: 'mat-field mat-modal-wide' }, [
            h('span', { key: 'label', className: 'mat-label' }, t('apiKeyName')),
            h('input', {
              key: 'input',
              className: 'mat-input',
              value: name,
              onChange: (event: ChangeEventLike) => setName(event.target.value),
              placeholder: t('apiKeyNamePlaceholder'),
              maxLength: 50,
              autoComplete: 'off',
              autoFocus: true,
              disabled: creating,
              required: true,
            }),
          ]),
          h('label', { key: 'quota', className: 'mat-field' }, [
            h('span', { key: 'label', className: 'mat-label' }, t('apiKeyQuota')),
            h('input', {
              key: 'input',
              className: 'mat-input',
              type: 'number',
              min: 0,
              step: 'any',
              value: quota,
              onChange: (event: ChangeEventLike) => setQuota(event.target.value),
              placeholder: t('apiKeyQuotaPlaceholder'),
              disabled: creating || unlimited,
            }),
            h('span', { key: 'hint', className: 'mat-hint' }, t('apiKeyQuotaHint')),
          ]),
          h('label', { key: 'expiry', className: 'mat-field' }, [
            h('span', { key: 'label', className: 'mat-label' }, t('apiKeyExpiryDays')),
            h('input', {
              key: 'input',
              className: 'mat-input',
              type: 'number',
              min: 0,
              step: 1,
              value: expiryDays,
              onChange: (event: ChangeEventLike) => setExpiryDays(event.target.value),
              disabled: creating,
            }),
            h('span', { key: 'hint', className: 'mat-hint' }, t('apiKeyNeverExpiresHint')),
          ]),
          editing ? h('label', { key: 'limits', className: 'mat-field mat-modal-wide' }, [
            t('modelsAllowed'),
            h('input', { key: 'list', className: 'mat-input', value: limits, disabled: creating,
              onChange: (event: ChangeEventLike) => setLimits(event.target.value) }),
          ]) : h('label', { key: 'group', className: 'mat-field mat-modal-wide' }, [
            h('span', { key: 'label', className: 'mat-label' }, t('apiKeyGroup')),
            h('select', {
              key: 'select',
              className: 'mat-input',
              value: group,
              onChange: (event: ChangeEventLike) => setGroup(event.target.value),
              disabled: creating || groups.length === 0,
            }, groups.length > 0
              ? groups.map(item => h('option', { key: item.name, value: item.name }, groupLabel(item)))
              : [h('option', { key: 'account', value: String(data.account.group || '') }, String(data.account.group || t('apiKeyGroup')) )]),
            h('span', { key: 'hint', className: 'mat-hint' }, t('apiKeyGroupHint')),
          ]),
          h('label', { key: 'unlimited', className: 'mat-key-check mat-modal-wide' }, [
            h('input', {
              key: 'input',
              type: 'checkbox',
              checked: unlimited,
              onChange: (event: ChangeEventLike) => setUnlimited(Boolean(event.target.checked)),
              disabled: creating,
            }),
            h('span', { key: 'label' }, t('apiKeyUnlimited')),
          ]),
          error ? h('div', { key: 'edit-error', className: 'mat-error mat-modal-wide', role: 'alert' }, error) : null,
          h('div', { key: 'actions', className: 'mat-key-create-actions' }, [
            h('button', { key: 'cancel', type: 'button', className: 'mat-btn mat-btn-sm', onClick: closeCreate, disabled: creating }, t('apiKeyCancel')),
            h('button', { key: 'submit', type: 'submit', className: 'mat-btn mat-btn-primary mat-btn-sm', disabled: creating },
              creating ? t('refreshing') : t(editing ? 'saveEdit' : 'apiKeyCreate')),
          ]),
        ]),
      ])
      : null;

    const filtered = keys.filter(item => {
      const expiry = Number(item.expired_time);
      const status = expiry > 0 && expiry <= Date.now() / 1000 ? 3 : Number(item.status);
      return (!filter || status === Number(filter)) && (item.name || '').toLowerCase().includes(search.toLowerCase().trim());
    });
    const last = Math.max(0, Math.ceil(filtered.length / 10) - 1);
    const current = Math.min(page, last);
    const keyList = loading && keys.length === 0
      ? h('p', { key: 'loading', className: 'mat-hint mat-skeleton' }, t('apiKeyRefreshing'))
      : filtered.length === 0
      ? h('p', { key: 'empty', className: 'mat-hint' }, t('apiKeyNone'))
      : h('div', { key: 'list', className: 'mat-key-list' }, filtered.slice(current * 10, current * 10 + 10).map(apiKey => {
        const id = Number(apiKey.id);
        const keyText = revealed[String(id)];
        const expiry = Number(apiKey.expired_time);
        const remaining = Number(apiKey.remain_quota);
        const low = !apiKey.unlimited_quota && remaining <= (remaining + Number(apiKey.used_quota || 0)) * 0.1;
        const enabled = Number(apiKey.status) === 1;
        return h('div', { key: String(apiKey.id), className: 'mat-key-item' }, [
          h('div', { key: 'head', className: 'mat-key-head' }, [
            h('div', { key: 'name', className: 'mat-key-name' }, apiKey.name || t('empty')),
            h('span', { key: 'status', className: `mat-badge ${apiKeyStatusTone(apiKey.status)}` },
              apiKeyStatusLabel(t, apiKey.status)),
            enabled && low ? h('span', { key: 'low', className: 'mat-badge' }, t('lowQuota')) : null,
            expiry > 0 && expiry <= Date.now() / 1000 + 604800
              ? h('span', { key: 'expiry', className: 'mat-badge' }, t(expiry <= Date.now() / 1000 ? 'expiredKey' : 'soon')) : null,
            apiKey.group ? h('span', { key: 'group', className: 'mat-badge' }, apiKey.group) : null,
          ]),
          keyText ? h('code', {
            key: 'secret',
            className: 'mat-key-secret',
          }, keyText) : null,
          h('div', { key: 'meta', className: 'mat-key-meta' }, [
            h('div', { key: 'quota' }, [
              h('div', { key: 'label', className: 'mat-key-meta-label' }, t('apiKeyQuotaLabel')),
              h('div', { key: 'value', className: 'mat-key-meta-value' },
                apiKey.unlimited_quota ? t('unlimited') : formatQuota(apiKey.remain_quota, data.platform)),
            ]),
            h('div', { key: 'used' }, [
              h('div', { key: 'label', className: 'mat-key-meta-label' }, t('apiKeyUsedLabel')),
              h('div', { key: 'value', className: 'mat-key-meta-value' }, formatQuota(apiKey.used_quota, data.platform)),
            ]),
            h('div', { key: 'expires' }, [
              h('div', { key: 'label', className: 'mat-key-meta-label' }, t('apiKeyExpires')),
              h('div', { key: 'value', className: 'mat-key-meta-value' }, apiKeyExpiryLabel(t, apiKey.expired_time)),
            ]),
          ]),
          h('div', { key: 'actions', className: 'mat-key-actions' }, [
            h('button', {
              key: 'logs', type: 'button', className: 'mat-btn mat-btn-sm', disabled: !apiKey.name,
              onClick: () => setHistoryId(historyId === id ? null : id),
            }, t('keyHistory')),
            h('button', {
              key: 'edit', type: 'button', className: 'mat-btn mat-btn-sm', disabled: busyId !== null,
              onClick: () => edit(apiKey),
            }, t('editKey')),
            h('button', {
              key: 'reveal',
              type: 'button',
              className: 'mat-btn mat-btn-sm',
              onClick: () => void toggleReveal(apiKey),
              disabled: busyId === id,
            }, keyText ? t('apiKeyHide') : t('apiKeyShow')),
            h('button', {
              key: 'copy',
              type: 'button',
              className: 'mat-btn mat-btn-sm',
              onClick: () => void copyKey(apiKey),
              disabled: busyId === id,
            }, t('apiKeyCopy')),
            h('button', {
              key: 'toggle',
              type: 'button',
              className: 'mat-btn mat-btn-sm',
              onClick: () => void toggleStatus(apiKey),
              disabled: busyId === id,
            }, enabled ? t('apiKeyDisable') : t('apiKeyEnable')),
            h('button', {
              key: 'delete',
              type: 'button',
              className: 'mat-btn mat-btn-sm mat-btn-danger',
              onClick: () => void deleteKey(apiKey),
              disabled: busyId === id,
            }, t('apiKeyDelete')),
          ]),
          historyId === id ? h(History, { key: 'history', data, keyName: apiKey.name }) : null,
        ]);
      }));

    return h('section', { className: 'mat-card mat-api-keys' }, [
      h('div', { key: 'head', className: 'mat-card-head' }, [
        h('div', { key: 'copy', className: 'mat-card-head-copy' }, [
          h('div', { key: 'title', className: 'mat-card-title' }, t('apiKeys')),
          h('div', { key: 'hint', className: 'mat-hint' }, t('apiKeysHint')),
        ]),
        h('div', { key: 'head-actions', className: 'mat-actions' }, [
          h('button', {
            key: 'refresh',
            type: 'button',
            className: 'mat-btn mat-btn-sm',
            onClick: () => void loadKeys(),
            disabled: loading,
          }, loading ? t('apiKeyRefreshing') : t('apiKeyRefresh')),
          h('button', {
            key: 'new',
            type: 'button',
            className: 'mat-btn mat-btn-primary mat-btn-sm',
            onClick: () => {
              if (createOpen) {
                closeCreate();
              } else {
                setCreateOpen(true);
              }
              setError('');
              setNotice('');
            },
          }, createOpen ? t('apiKeyCancel') : t('apiKeyNew')),
        ]),
      ]),
      error && !createOpen ? h('div', { key: 'error', className: 'mat-error', role: 'alert', style: { marginBottom: 10 } }, error) : null,
      notice ? h('div', { key: 'notice', className: 'mat-toast', role: 'status', style: { marginBottom: 10 } }, notice) : null,
      h('div', { key: 'list-head', className: 'mat-key-list-head' }, [
        h('div', { key: 'title', className: 'mat-card-title' }, t('apiKeyListTitle', { count: keys.length })),
        h('span', { key: 'count', className: 'mat-badge' }, String(keys.length)),
      ]),
      h('div', { key: 'filters', className: 'mat-tools' }, [
        h('input', { key: 'search', className: 'mat-input', type: 'search', value: search, placeholder: t('searchKeys'),
          onChange: (e: ChangeEventLike) => { setSearch(e.target.value); setPage(0); setRevealed({}); } }),
        ...['', '1', '2', '3', '4'].map(value => h('button', { key: 'status' + value, className: 'mat-btn mat-btn-sm',
          'aria-pressed': filter === value, onClick: () => { setFilter(value); setPage(0); setRevealed({}); },
        }, value ? apiKeyStatusLabel(t, Number(value)) : t('allKeys'))),
      ]),
      total > keys.length ? h('p', { key: 'partial', className: 'mat-hint' }, t('partialKeys', { count: total })) : null,
      keyList,
      last > 0 ? h('div', { key: 'pages', className: 'mat-tools' }, [
        h('button', { key: 'prev', className: 'mat-btn', disabled: !current, onClick: () => { setPage(current - 1); setRevealed({}); } }, '‹'),
        (current + 1) + ' / ' + (last + 1),
        h('button', { key: 'next', className: 'mat-btn', disabled: current >= last, onClick: () => { setPage(current + 1); setRevealed({}); } }, '›'),
      ]) : null,
      copyToast ? h('div', { key: 'copy-toast', className: 'mat-toast', role: 'status', 'aria-live': 'polite' }, t('apiKeyCopied')) : null,
      createForm,
    ]);
  };
}
