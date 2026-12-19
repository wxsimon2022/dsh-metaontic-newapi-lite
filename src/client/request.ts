import type { DashboardData, ReactLike } from './runtime.js';

export async function request<T>(path: string, options: RequestInit, data: DashboardData | null, t: DshTranslate) {
  const headers = { ...options.headers, ...(data?.sessionId ? { 'x-dsh-session': data.sessionId } : {}) };
  const response = await fetch(path, {
    cache: 'no-store', ...options, headers,
    signal: typeof AbortSignal !== 'undefined' ? AbortSignal.timeout?.(35000) : undefined,
  }).catch(error => {
    throw new Error(t(error?.name === 'TimeoutError' ? 'timedOut' : 'offlineError'));
  });
  let payload: T;
  try {
    payload = await response.json() as T;
  } catch {
    throw new Error(t('invalidResponse'));
  }
  if (response.status === 401 && data && !(payload as { data?: { savedLoginInvalid?: boolean } })?.data?.savedLoginInvalid) {
    throw new Error(t('savedLoginExpired'));
  }
  if (response.status === 409 && (payload as { error?: { code?: string } })?.error?.code === 'SESSION_CHANGED') throw new Error(t('changed'));
  return { response, payload };
}

// Only recheck account state. Never resubmit an order.
export function usePaymentCheck(React: ReactLike, url: string | undefined, check: (isCurrent: () => boolean) => Promise<boolean>) {
  const [manual, setManual] = React.useState(0);
  const [ended, setEnded] = React.useState(false);
  const [checking, setChecking] = React.useState(false);
  React.useEffect(() => {
    setEnded(false);
    setChecking(false);
    if (!url) return;
    let cancelled = false;
    let remaining = 12;
    async function tick() {
      setChecking(true);
      try {
        if (await check(() => !cancelled)) return;
      } catch { /* Retry transient failures within the same polling window. */ }
      finally { if (!cancelled) setChecking(false); }
      if (cancelled) return;
      if (--remaining > 0) timer = setTimeout(tick, 10000);
      else setEnded(true);
    }
    let timer = setTimeout(tick, manual ? 0 : 10000);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [url, manual]);
  return { ended, checking, retry: () => setManual(n => n + 1) };
}
