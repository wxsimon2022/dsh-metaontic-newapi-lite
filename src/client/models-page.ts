import { request } from './request.js';
import { MODELS_PATH } from './constants.js';
import { currency, formatNumber } from './runtime.js';
import type {
  CardProps,
  ChangeEventLike,
  ClientRuntime,
  ModelInfo,
  ModelsPayload,
} from './runtime.js';

function category(model: ModelInfo) {
  const tags = [...model.tags, ...model.endpoints, model.name].join(' ').toLowerCase();
  if (/embedding|向量/.test(tags)) return 'embedding';
  if (/video|视频|sora/.test(tags)) return 'video';
  if (/image-gen|dall-e|gpt-image|绘图|文生图|\bimages?\b/.test(tags)) return 'image';
  if (/audio|speech|tts|whisper|音频/.test(tags)) return 'audio';
  if (/chat|openai|anthropic|gemini|claude|文本/.test(tags)) return 'text';
  return 'otherModel';
}

function sample(model: ModelInfo, url: string) {
  const type = category(model);
  const name = JSON.stringify(model.name);
  const endpoints = model.endpoints.map(value => value.toLowerCase());
  const messages = 'messages=[{"role":"user","content":"Hello"}]';
  if (type === 'text' && !endpoints.includes('openai') && endpoints.includes('anthropic')) {
    return ['from anthropic import Anthropic', 'client = Anthropic(base_url=' + JSON.stringify(url.slice(0, -3)) + ')',
      'print(client.messages.create(model=' + name + ', max_tokens=256, ' + messages + '))'].join('\n');
  }
  let call = '';
  if (type === 'embedding' && endpoints.some(e => /^(openai|embeddings?)$/.test(e))) {
    call = 'embeddings.create(model=' + name + ', input="Hello")';
  } else if (type === 'image' && endpoints.some(e => /^(openai-image|images?)$/.test(e))) {
    call = 'images.generate(model=' + name + ', prompt="A mountain lake")';
  } else if (type === 'text' && endpoints.includes('openai')) {
    call = 'chat.completions.create(model=' + name + ', ' + messages + ')';
  } else if (type === 'text' && endpoints.includes('openai-response')) {
    call = 'responses.create(model=' + name + ', input="Hello")';
  }
  return call ? ['from openai import OpenAI', 'client = OpenAI(base_url=' + JSON.stringify(url) + ')',
    'print(client.' + call + ')'].join('\n') : '';
}

export function createModelsPage({ React, h, t }: ClientRuntime) {
  return function ModelsPage({ data, state }: CardProps) {
    const [rates, setRates] = React.useState<Record<string, number>>({});
    const [vendor, setVendor] = React.useState(state?.vendor ?? '');
    const [kind, setKind] = React.useState(state?.kind ?? '');
    const [order, setOrder] = React.useState(state?.order ?? '');
    const [limit, setLimit] = React.useState(state?.limit ?? 24);
    const [models, setModels] = React.useState<ModelInfo[]>([]);
    const [groups, setGroups] = React.useState<string[]>([]);
    const [query, setQuery] = React.useState<string>(state?.query ?? '');
    const [group, setGroup] = React.useState<string>(state?.group ?? '');
    const [loading, setLoading] = React.useState<boolean>(true);
    const [error, setError] = React.useState<string>('');

    const storageKey = 'metaontic:favorites:' + data.baseUrl + ':' + data.account.id;
    const [favorites, setFavorites] = React.useState<string[]>([]);
    const [selected, setSelected] = React.useState<string[]>([]);
    const [onlyFavorites, setOnlyFavorites] = React.useState(false);
    const [feedback, setFeedback] = React.useState('');
    const url = data.baseUrl.replace(/\/+$/, '') + '/v1';

    React.useEffect(() => {
      if (state) Object.assign(state, { query, group, kind, order, vendor, limit });
    }, [query, group, kind, order, vendor, limit]);
    React.useEffect(() => {
      try {
        const list = JSON.parse(localStorage.getItem(storageKey) || '[]');
        if (Array.isArray(list)) setFavorites(list.filter(item => typeof item === 'string'));
      } catch { /* Storage is optional. */ }
    }, [storageKey]);

    function toggle(list: string[], name: string) {
      return list.includes(name) ? list.filter(item => item !== name) : [...list, name];
    }

    async function copy(value: string) {
      try {
        await navigator.clipboard.writeText(value);
        setFeedback(t('copiedText'));
      } catch { setFeedback(t('copyFailed')); }
    }

    function button(label: string, onClick: () => void, active = false) {
      return h('button', { key: label, type: 'button', className: 'mat-btn mat-btn-sm', onClick,
        style: active ? { color: 'var(--mat-accent)' } : undefined }, label);
    }

    async function loadModels(): Promise<void> {
      setLoading(true);
      setError('');
      try {
        const { response, payload } = await request<ModelsPayload>(MODELS_PATH, { method: 'GET', cache: 'no-store' }, data, t);
        if (!response.ok || !payload?.ok || !payload.data) {
          throw new Error(payload?.error?.message || t('modelsLoadFailed'));
        }
        const nextModels = Array.isArray(payload.data.models) ? payload.data.models : [];
        const nextGroups = Array.isArray(payload.data.groups) ? payload.data.groups : [];
        setRates(payload.data.rates || {});
        setModels(nextModels);
        setGroups(nextGroups);
        setGroup(previous => previous && nextGroups.includes(previous) ? previous : '');
      } catch (failure) {
        setError(failure instanceof Error && failure.message ? failure.message : t('modelsLoadFailed'));
      } finally {
        setLoading(false);
      }
    }

    React.useEffect(() => {
      void loadModels();
    }, [data.baseUrl]);

    React.useEffect(() => {
      if (!feedback) return;
      const timer = setTimeout(() => setFeedback(''), 2200);
      return () => clearTimeout(timer);
    }, [feedback]);
    const [initialFilter] = React.useState({ first: true });
    React.useEffect(() => {
      if (!initialFilter.first) setLimit(24);
      initialFilter.first = false;
    }, [group, query, kind, vendor, order, onlyFavorites]);

    const unit = currency(data.platform);
    function estimate(model: ModelInfo, key = group || data.account.group || '') {
      const rate = rates[key];
      const call = model.billing === 'call' || (!model.billing && Number(model.price) > 0);
      const perUnit = Number(data.platform.quota_per_unit);
      if (!model.groups.includes(key) || typeof rate !== 'number' || model.billing === 'other') return null;
      const base = call ? model.price : model.ratio !== null && perUnit > 0 ? model.ratio * 1000000 / perUnit : null;
      if (base === null) return null;
      const input = base * rate * unit.rate;
      const money = (n: number) => unit.symbol + Number(n.toPrecision(6));
      const output = model.completionRatio === null ? '—' : money(input * model.completionRatio);
      return { input, call, label: key + ' · ' + (call ? money(input) + t('perCall')
        : t('perMillion', { input: money(input), output })) };
    }
    function select(label: string, list: string[], value: string, set: (value: string) => void, translate = true) {
      return h('select', { key: label, className: 'mat-input', value, 'aria-label': t(label),
        onChange: (e: ChangeEventLike) => set(e.target.value) }, [
        h('option', { key: 'all', value: '' }, t(label)),
        ...list.map(item => h('option', { key: item, value: item }, translate ? t(item) : item)),
      ]);
    }
    const maker = (model: ModelInfo) => model.vendor || model.icon.split('.')[0];
    const keyword = query.trim().toLowerCase();
    const filtered = models.filter(model => {
      if (vendor && maker(model) !== vendor) return false;
      if (kind && category(model) !== kind) return false;
      if (onlyFavorites && !favorites.includes(model.name)) return false;
      if (group && !model.groups.includes(group)) return false;
      if (!keyword) return true;
      const haystack = [model.name, model.description, ...model.tags, ...model.groups, ...model.endpoints]
        .join(' ')
        .toLowerCase();
      return haystack.includes(keyword);
    });

    if (order) filtered.sort((a, b) => {
      const left = estimate(a);
      const right = estimate(b);
      if (!left || !right) return Number(!!right) - Number(!!left);
      return Number(left.call) - Number(right.call) || (left.input - right.input) * (order === 'ascending' ? 1 : -1);
    });

    const toolbar = h('div', { key: 'toolbar', className: 'mat-model-toolbar' }, [
      h('label', { key: 'search', className: 'mat-field' }, [
        h('span', { key: 'label', className: 'mat-label' }, t('modelsSearch')),
        h('input', {
          key: 'input',
          className: 'mat-input',
          type: 'search',
          value: query,
          onChange: (event: ChangeEventLike) => setQuery(event.target.value),
          placeholder: t('modelsSearchPlaceholder'),
          disabled: loading,
        }),
      ]),
      h('label', { key: 'group', className: 'mat-field' }, [
        h('span', { key: 'label', className: 'mat-label' }, t('modelsGroupFilter')),
        h('select', {
          key: 'select',
          className: 'mat-input',
          value: group,
          onChange: (event: ChangeEventLike) => setGroup(event.target.value),
          disabled: loading || groups.length === 0,
        }, [
          h('option', { key: 'all', value: '' }, t('modelsAllGroups')),
          ...groups.map(item => h('option', { key: item, value: item }, item)),
        ]),
      ]),
    ]);

    const list = loading && models.length === 0
      ? h('p', { key: 'loading', className: 'mat-hint mat-skeleton' }, t('modelsLoading'))
      : filtered.length === 0
      ? h('p', { key: 'empty', className: 'mat-hint' }, t('modelsEmpty'))
      : h('div', { key: 'list', className: 'mat-model-list' }, filtered.slice(0, limit).map(model => {
        const snippet = sample(model, url);
        const price = model.billing !== 'tokens' && model.price !== null && model.price > 0
          ? t('modelsPrice', { price: `$${formatNumber(model.price)}` })
          : '';
        return h('article', { key: model.name, className: 'mat-model-item' }, [
          h('div', { key: 'head', className: 'mat-model-head' }, [
            h('div', { key: 'name', className: 'mat-model-name' }, model.name),
            price ? h('span', { key: 'price', className: 'mat-badge mat-model-price' }, price) : null,
          ]),
          h('div', { key: 'estimate', className: 'mat-hint' }, estimate(model)?.label || t('unknownPrice')),
          h('div', { key: 'tools', className: 'mat-tools' }, [
            button(favorites.includes(model.name) ? '★ ' + t('favorite') : '☆ ' + t('favorite'), () => {
              const next = toggle(favorites, model.name);
              setFavorites(next);
              try { localStorage.setItem(storageKey, JSON.stringify(next)); } catch { setFeedback(t('temporary')); }
            }, favorites.includes(model.name)),
            button(selected.includes(model.name) ? t('removeCompare') : t('compare'),
              () => setSelected(toggle(selected, model.name)), selected.includes(model.name)),
            button(t('copyModel'), () => void copy(model.name)),
            snippet ? button(t('sdk'), () => void copy(snippet)) : null,
          ]),
          model.description ? h('p', { key: 'desc', className: 'mat-model-desc' }, model.description) : null,
          model.tags.length > 0 ? h('div', { key: 'tags', className: 'mat-model-tags' }, model.tags.slice(0, 6).map(tag =>
            h('span', { key: tag, className: 'mat-model-tag' }, tag))) : null,
          h('div', { key: 'meta', className: 'mat-model-meta' }, [
            model.groups.length > 0 ? h('div', { key: 'groups', className: 'mat-model-meta-row' }, [
              h('span', { key: 'label', className: 'mat-model-meta-label' }, t('modelsGroups')),
              ...model.groups.slice(0, 8).map(item => h('span', { key: item, className: 'mat-badge' }, item)),
            ]) : null,
            model.endpoints.length > 0 ? h('div', { key: 'endpoints', className: 'mat-model-meta-row' }, [
              h('span', { key: 'label', className: 'mat-model-meta-label' }, t('modelsEndpoints')),
              ...model.endpoints.map(item => h('span', { key: item, className: 'mat-badge' }, item)),
            ]) : null,
          ]),
        ]);
      }));

    return h('section', { className: 'mat-card mat-models' }, [
      h('div', { key: 'head', className: 'mat-card-head' }, [
        h('div', { key: 'copy', className: 'mat-card-head-copy' }, [
          h('div', { key: 'title', className: 'mat-card-title' }, t('modelsPage')),
          h('div', { key: 'hint', className: 'mat-hint' }, t('modelsHint')),
        ]),
        h('button', {
          key: 'refresh',
          type: 'button',
          className: 'mat-btn mat-btn-sm',
          onClick: () => void loadModels(),
          disabled: loading,
        }, loading ? t('apiKeyRefreshing') : t('modelsRefresh')),
      ]),
      error ? h('div', { key: 'error', className: 'mat-error', role: 'alert', style: { marginBottom: 10 } }, error) : null,
      toolbar,
      h('div', { key: 'sort', className: 'mat-selects' }, [
        select('vendor', [...new Set(models.map(maker).filter(Boolean))].sort(), vendor, setVendor, false),
        select('kind', [...new Set(models.map(category))], kind, setKind),
        select('priceSort', ['ascending', 'descending'], order, setOrder),
      ]),
      h('div', { key: 'filters', className: 'mat-tools' }, [
        button(onlyFavorites ? t('allModels') : t('onlyFavorites'), () => setOnlyFavorites(!onlyFavorites), onlyFavorites),
        button(t('copyBase'), () => void copy(url)),
        feedback ? h('span', { key: 'feedback', role: 'status', className: 'mat-toast' }, feedback) : null,
      ]),
      selected.length ? h('div', { key: 'compare', className: 'mat-history' }, [
        h('strong', { key: 'title' }, t('priceCompare')),
        ...models.filter(item => selected.includes(item.name)).map(item =>
          h('div', { key: item.name }, [item.name, item.price && item.price > 0 ? '$' + item.price : '—',
            item.ratio ?? '—', item.completionRatio ?? '—'].join(' · '))),
        ...models.filter(item => selected.includes(item.name)).map(item => {
          const labels = item.groups.map(key => estimate(item, key)?.label).filter(Boolean);
          return labels.length ? h('div', { key: 'rates-' + item.name }, [item.name, ...labels].join(' · ')) : null;
        }),
        button(t('clearCompare'), () => setSelected([])),
      ]) : null,
      h('div', { key: 'count', className: 'mat-model-count' }, t('modelsCount', { count: filtered.length })),
      list,
      filtered.length > limit ? button(t('more'), () => setLimit(limit + 24)) : null,
    ]);
  };
}
