import { expect, it, vi } from 'vitest';
import { request, wsUrl } from '../../src/api';

it('sends the current session token and encodes queries, JSON and local socket paths', async () => {
  document.head.innerHTML = '<meta name="csrf-token" content="seed">';
  const fetcher = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ csrf_token: 'next' }))
    .mockResolvedValueOnce(Response.json({ ok: true }));
  vi.stubGlobal('fetch', fetcher);
  await request('/api/me');
  await request('/api/account/password', {
    method: 'PUT',
    query: { a: '+/&', b: null },
    body: { current: 'example' },
  });
  const [input, options] = fetcher.mock.calls[1];
  expect(new URL(input, location.href).search).toBe('?a=%2B%2F%26');
  expect(new Headers(options.headers).get('X-CSRF-Token')).toBe('next');
  expect(new Headers(options.headers).get('X-Device-Id')).toMatch(/^b-[0-9a-z]{8,32}$/);
  expect(options.body).toBe('{"current":"example"}');
  expect(wsUrl('/ws/events')).toBe('ws://' + location.host + '/ws/events');
});

it('never exports credentials to a third party, even with protocol-relative URLs', async () => {
  const f = vi.fn();
  vi.stubGlobal('fetch', f);
  await expect(request('//elsewhere.invalid/path')).rejects.toThrow();
  expect(f).not.toHaveBeenCalled();
});

it('keeps actionable server errors and rejects an HTML proxy response', async () => {
  vi.stubGlobal(
    'fetch',
    vi
      .fn()
      .mockResolvedValueOnce(Response.json({ detail: 'busy', code: 'DEVICE_BUSY' }, { status: 409 }))
      .mockResolvedValueOnce(new Response('<html>Sign in</html>', { status: 200 })),
  );
  await expect(request('/api/test')).rejects.toMatchObject({
    status: 409,
    code: 'DEVICE_BUSY',
    payload: { detail: 'busy' },
  });
  await expect(request('/api/me')).rejects.toMatchObject({ code: 'NON_JSON_RESPONSE' });
});
