import { ApiError, request, wsUrl } from './api';
import { toast, t } from './app';

// Keep a single authorized socket per open tab. Recheck HTTP access before retrying the socket.
export function startPresence() {
  const controller = new AbortController();
  let socket: WebSocket | undefined, ping: ReturnType<typeof setInterval>, retry: ReturnType<typeof setTimeout>;
  let failures = 0;
  const waits = [1000, 2000, 4000, 8000, 15000];
  // Back off when the proxy or gateway is unavailable. Permission loss ends retries.
  async function reconnect(code: number) {
    if (controller.signal.aborted) return;
    if (code === 4401 || code === 4403) {
      document.dispatchEvent(new Event('scrcpygate:auth-invalid'));
      return;
    }
    try {
      await request('/api/access-status', { signal: controller.signal, timeout: 5000 });
    } catch (e) {
      if (e instanceof ApiError && e.status === 403) {
        document.dispatchEvent(new Event('scrcpygate:auth-invalid'));
        return;
      }
    }
    if (controller.signal.aborted) return;
    if (failures >= waits.length) {
      toast(t('实时连接中断，请刷新页面', 'Live connection lost. Reload to reconnect.'), 'error');
      return;
    }
    retry = setTimeout(connect, waits[failures++]);
  }
  // Route the original server message to subscribers without per-component sockets.
  function connect() {
    if (socket || controller.signal.aborted) return;
    let next: WebSocket;
    try {
      next = new WebSocket(wsUrl('/ws/events'));
    } catch {
      void reconnect(0);
      return;
    }
    socket = next;
    next.onopen = () => {
      if (socket !== next) return;
      failures = 0;
      ping = setInterval(() => {
        if (next.readyState === 1) next.send('ping');
      }, 45000);
    };
    next.onmessage = ({ data }) => {
      if (socket !== next || data === 'pong') return;
      try {
        document.dispatchEvent(new CustomEvent('scrcpygate:event', { detail: JSON.parse(data) }));
      } catch {
        /* Ignore non-JSON keepalives. */
      }
    };
    next.onclose = ({ code }) => {
      if (socket !== next) return;
      clearInterval(ping);
      socket = undefined;
      void reconnect(code);
    };
  }
  connect();
  return () => {
    controller.abort();
    clearInterval(ping);
    clearTimeout(retry);
    const previous = socket;
    socket = undefined;
    previous?.close();
  };
}
