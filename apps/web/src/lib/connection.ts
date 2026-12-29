import { normalizeServerUrl, type ConnectionConfig } from '@switchboard/client-runtime';

export const DEFAULT_SERVER_URL = 'http://127.0.0.1:4310';
export const CONNECTION_STORAGE_KEY = 'switchboard.connection';

export function saveConnection(connection: ConnectionConfig): void {
  try {
    window.sessionStorage.setItem(
      CONNECTION_STORAGE_KEY,
      JSON.stringify({ serverUrl: connection.serverUrl, token: connection.token }),
    );
  } catch {
    // sessionStorage 不可用时仅本次会话内存生效
  }
}

export function clearConnection(): void {
  try {
    window.sessionStorage.removeItem(CONNECTION_STORAGE_KEY);
  } catch {
    // ignore
  }
}

export function stripAuthParamsFromUrl(): void {
  if (typeof window === 'undefined' || typeof window.history?.replaceState !== 'function') return;
  try {
    const url = new URL(window.location.href);
    if (!url.searchParams.has('token')) return;
    url.searchParams.delete('token');
    window.history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`);
  } catch {
    // history 不可用（如非浏览器测试环境）时静默跳过
  }
}

/**
 * 连接信息来源优先级：URL 参数 ?serverUrl=&token=（写入 sessionStorage） > sessionStorage > 默认本地地址。
 */
export function resolveInitialConnection(
  search: string = typeof window !== 'undefined' ? window.location.search : '',
  sessionStore: Pick<Storage, 'getItem' | 'setItem'> | undefined =
    typeof window !== 'undefined' ? window.sessionStorage : undefined,
): ConnectionConfig {
  const params = new URLSearchParams(search);
  const urlServer = (params.get('serverUrl') ?? params.get('server') ?? '').trim();
  const urlToken = (params.get('token') ?? '').trim();

  let stored: { serverUrl?: unknown; token?: unknown } = {};
  try {
    const raw = sessionStore?.getItem(CONNECTION_STORAGE_KEY);
    if (raw) stored = JSON.parse(raw) as { serverUrl?: unknown; token?: unknown };
  } catch {
    stored = {};
  }

  const serverUrl = normalizeServerUrl(
    urlServer || (typeof stored.serverUrl === 'string' ? stored.serverUrl : '') || DEFAULT_SERVER_URL,
  );
  const token = (
    urlToken || (typeof stored.token === 'string' ? stored.token : '')
  ).trim();

  if ((urlServer || urlToken) && sessionStore) {
    try {
      sessionStore.setItem(CONNECTION_STORAGE_KEY, JSON.stringify({ serverUrl, token }));
    } catch {
      // ignore
    }
  }

  if (typeof window !== 'undefined' && search === window.location.search) {
    stripAuthParamsFromUrl();
  }

  return { serverUrl, token };
}
