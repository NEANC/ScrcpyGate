type Data = Record<string, unknown>;
export interface Options {
  method?: string;
  query?: Record<string, string | number | boolean | null | undefined>;
  body?: unknown;
  headers?: Record<string, string>;
  signal?: AbortSignal;
  timeout?: number;
  keepalive?: boolean;
}

export class ApiError extends Error {
  // Keep server details for validation, retry countdowns and permission state.
  constructor(
    public status: number,
    public code: string,
    public payload: Data = {},
  ) {
    super(String(payload.message || payload.detail || payload.error || code));
  }
}

// Only build same-origin URLs before attaching session data.
function urlFor(path: string, query?: Options['query']) {
  const url = new URL(path, location.origin);
  if (url.origin !== location.origin) throw new ApiError(0, 'API_ORIGIN_NOT_ALLOWED');
  for (const [key, value] of Object.entries(query ?? {})) {
    if (value != null) url.searchParams.set(key, String(value));
  }
  return url;
}

// Mirror and event channels follow the browser's reverse proxy.
export function wsUrl(path: string) {
  const url = urlFor(path);
  url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  return url.href;
}

// Keep the existing per-browser grouping across upgrades.
export function browserDeviceId() {
  try {
    const key = 'scrcpygate-device-id';
    const id = localStorage.getItem(key);
    if (id && /^b-[0-9a-z]{8,32}$/.test(id)) return id;
    const next =
      'b-' + Array.from(crypto.getRandomValues(new Uint8Array(8)), (n) => n.toString(16).padStart(2, '0')).join('');
    localStorage.setItem(key, next);
    return next;
  } catch {
    return '';
  }
}

// Decode structured errors even on export endpoints. A proxy challenge is never a valid result.
async function send(path: string, options: Options, file: boolean) {
  const url = urlFor(path, options.query);
  const headers = new Headers(options.headers);
  const token = document.querySelector<HTMLMetaElement>('meta[name="csrf-token"]');
  if (token?.content) headers.set('X-CSRF-Token', token.content);
  const device = browserDeviceId();
  if (device) headers.set('X-Device-Id', device);
  const body = options.body;
  const raw = body instanceof FormData || body instanceof Blob;
  if (!raw && body !== undefined) headers.set('Content-Type', 'application/json');
  if (!file) headers.set('Accept', 'application/json');
  const timer = AbortSignal.timeout(options.timeout ?? 15000);
  try {
    const res = await fetch(url.href, {
      method: options.method ?? 'GET',
      headers,
      credentials: 'same-origin',
      cache: 'no-store',
      redirect: 'error',
      keepalive: options.keepalive,
      body: raw ? body : JSON.stringify(body),
      signal: options.signal ? AbortSignal.any([timer, options.signal]) : timer,
    });
    const type = res.headers.get('content-type') || '';
    if (res.status === 401 && location.pathname !== '/login')
      document.dispatchEvent(new Event('scrcpygate:auth-invalid'));
    if (res.ok && file && !type.includes('text/html')) return res;
    if (res.ok && res.status === 204) return null;
    const data: Data = type.includes('json') ? await res.json() : {};
    if (!res.ok || !type.includes('json')) {
      const code =
        res.status === 429
          ? 'RATE_LIMITED'
          : res.status === 444
            ? 'WAF_BLOCKED'
            : !type.includes('json')
              ? 'NON_JSON_RESPONSE'
              : 'HTTP_ERROR';
      const retry = Number(res.headers.get('retry-after'));
      if (retry > 0) data.retry_after_ms ??= retry * 1000;
      throw new ApiError(res.status, String(data.code || code), data);
    }
    if (token && typeof data?.csrf_token === 'string' && ['/api/me', '/api/auth/login'].includes(url.pathname)) {
      token.content = data.csrf_token;
    }
    return data;
  } catch (error) {
    if (error instanceof ApiError || options.signal?.aborted) throw error;
    if (error instanceof SyntaxError) throw new ApiError(0, 'INVALID_JSON');
    throw new ApiError(0, timer.aborted ? 'TIMEOUT' : 'NETWORK_ERROR');
  }
}

// Keep response shapes identical to Go, including empty arrays and unsuccessful operation results.
export async function request<T>(path: string, options: Options = {}): Promise<T> {
  return (await send(path, options, false)) as T;
}

// Download only after an authenticated response, then release the object URL.
export async function download(path: string, options: Options = {}) {
  const response = (await send(path, options, true)) as Response;
  const disposition = response.headers.get('content-disposition') ?? '';
  saveFile(await response.blob(), disposition.match(/filename="?([^";]+)"?/i)?.[1] || 'scrcpygate-export');
}

// Revoke both locally generated and downloaded blobs after navigation begins.
export function saveFile(blob: Blob, name: string) {
  const anchor = document.createElement('a');
  anchor.download = name;
  anchor.href = URL.createObjectURL(blob);
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(anchor.href), 1000);
}

// Fetch only images from the authenticated device route, with the same CSRF and expiry checks as other requests.
export async function deviceFrame(deviceId: string, clientId?: string, signal?: AbortSignal) {
  const response = await send('/api/devices/' + encodeURIComponent(deviceId) + '/mirror/frame', {
    method: 'POST', timeout: 4500, signal,
    body: clientId ? { client_id: clientId } : { preview: true },
  }, true) as Response;
  const blob = await response.blob();
  if (!blob.size || blob.type !== (clientId ? 'image/png' : 'image/jpeg')) throw new ApiError(0, 'INVALID_FRAME');
  return blob;
}
