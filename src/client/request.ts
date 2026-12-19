import type { DashboardData, ReactLike } from './runtime.js';

export async function request<T>(path: string, options: RequestInit, data: DashboardData | null, t: DshTranslate) {
  const headers = { ...options.headers, ...(data?.sessionId ? { 'x-dsh-session': data.sessionId } : {}) };
  const response = await fetch(path, {
    cache: 'no-store', ...options, headers,
    signal: typeof AbortSignal !== 'undefined' ? AbortSignal.timeout?.(35000) : undefined,
  });
  let payload: T;
  try {
    payload = await response.json() as T;
  } catch {
    throw new Error(t('invalidResponse'));
  }
  if (response.status === 409) throw new Error(t('changed'));
  return { response, payload };
}

// Only recheck account state. Never resubmit an order.
export function usePaymentCheck(React: ReactLike, url: string | undefined, check: (isCurrent: () => boolean) => Promise<boolean>) {
  React.useEffect(() => {
    if (!url) return;
    let cancelled = false;
    let remaining = 12;
    async function tick() {
      try {
        if (await check(() => !cancelled)) return;
      } catch { /* Retry transient failures within the same polling window. */ }
      if (!cancelled && --remaining > 0) timer = setTimeout(tick, 10000);
    }
    let timer = setTimeout(tick, 10000);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [url]);
}
