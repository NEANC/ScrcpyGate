import { it, vi, expect } from 'vitest';
import { startPresence } from '../../src/presence';

it.each([4401, 4403])('drops the operational view immediately on a revoked event socket (%i)', async (code) => {
  const closed = vi.fn();
  document.addEventListener('scrcpygate:auth-invalid', closed, { once: true });
  let socket!: WebSocket;
  vi.stubGlobal(
    'WebSocket',
    class {
      constructor() {
        socket = this as unknown as WebSocket;
      }
      close() {}
    },
  );
  const release = startPresence();
  socket.onclose?.call(socket, new CloseEvent('close', { code }));
  expect(closed).toHaveBeenCalledOnce();
  release();
});

it('keeps a single event stream and shuts it down without starting a new retry', async () => {
  const sockets: Socket[] = [];
  class Socket {
    onmessage?: (event: MessageEvent) => void;
    onopen?: () => void;
    onclose?: (event: CloseEvent) => void;
    send = vi.fn();
    close = vi.fn(() => this.onclose?.(new CloseEvent('close')));
    readyState = 1;
    constructor() {
      sockets.push(this);
    }
  }
  vi.useFakeTimers();
  vi.stubGlobal('WebSocket', Socket);
  const release = startPresence();
  const events: unknown[] = [];
  document.addEventListener('scrcpygate:event', (e) => events.push((e as CustomEvent).detail), { once: true });
  sockets[0].onopen?.();
  sockets[0].onmessage?.(new MessageEvent('message', { data: '{"type":"hello"}' }));
  await vi.advanceTimersByTimeAsync(45000);
  expect(events).toEqual([{ type: 'hello' }]);
  expect(sockets).toHaveLength(1);
  expect(sockets[0].send).toHaveBeenCalledWith('ping');
  release();
  await vi.advanceTimersByTimeAsync(90000);
  expect(sockets).toHaveLength(1);
  expect(sockets[0].close).toHaveBeenCalledTimes(1);
  expect(vi.getTimerCount()).toBe(0);
  vi.useRealTimers();
});
