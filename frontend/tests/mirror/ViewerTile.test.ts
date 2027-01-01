import { mount } from '@vue/test-utils';
import { nextTick } from 'vue';
import { expect, it, vi } from 'vitest';
import type { ViewerOptions } from '../../src/media';
import { session } from '../../src/app';
import ViewerTile from '../../src/mirror/ViewerTile.vue';

const media = vi.hoisted(() => ({ text: vi.fn(), key: vi.fn(), acquire: vi.fn(), setRotation: vi.fn(), options: {} as ViewerOptions }));
vi.mock('../../src/media', () => ({
  createViewer: (_video: HTMLVideoElement, options: ViewerOptions) => {
    media.options = options;
    return { clientId: 'viewer-a', text: media.text, key: media.key, acquire: media.acquire, release: vi.fn(), destroy: vi.fn(), setRotation: media.setRotation };
  },
}));

function mountTile() {
  return mount(ViewerTile, { props: {
    device: { id: 'a', name: 'A', online: true, state: 'device', permission: true, canControl: true, viewers: 0, controller: '' },
    grid: false, fps: 1, orientation: 'device', controlMode: false, watchAuto: false, fullscreenAuto: false,
    actions: ['watch', 'acquire', 'nav', 'rotate'], moreActions: [], features: {},
  } });
}

it('separates transport and decoder failures and resets them on a fresh handshake', async () => {
  const tile = mountTile();
  const update = media.options.onStats!;
  update({ protocol: 'raw-v2', rtcFallback: 'upstream_ice_timeout' });
  update({ player: 'jmuxer', fallback: 'decoder' });
  const summary = () => String(tile.emitted('stats')?.at(-1)?.[0]);
  expect(summary()).toContain('上行 ICE 超时');
  expect(summary()).toContain('WebCodecs');
  update({ protocol: 'raw-v2', session: {} });
  expect(summary()).not.toMatch(/ICE|WebCodecs/);
  update({ rtcFallback: 'unknown private details' });
  expect(summary()).not.toContain('private');
  tile.unmount();
});

it('saves only explicit snippets per account, confirms group recipients and clears drafts on lease loss', async () => {
  localStorage.clear();
  session.username = 'first';
  session.created_at = '2026-05-04 12:34:56.123';
  const tile = mountTile();
  await tile.setProps({ actions: ['text_input'], syncNames: ['Android A', 'Android C'] });
  media.options.onState('playing');
  media.options.onControl(true);
  await nextTick();
  const open = () => tile.get('[data-action="text_input"]').trigger('click');
  await open();
  expect(tile.get('dialog').text()).toContain('Android C');
  await tile.get('textarea').setValue('你好\nworld');
  await tile.get('[data-text="save"]').trigger('click');
  expect(tile.get('[data-text="save"]').attributes('disabled')).toBeDefined();
  await tile.get('textarea').setValue('unsaved');
  media.options.onControl(false);
  await nextTick();
  expect(tile.find('dialog').exists()).toBe(false);
  expect(JSON.stringify(localStorage)).not.toContain('unsaved');
  media.options.onControl(true);
  await nextTick();
  await open();
  expect(tile.get<HTMLTextAreaElement>('textarea').element.value).toBe('');
  await tile.get('[data-text="reuse"]').trigger('click');
  expect(media.text).not.toHaveBeenCalled();
  expect(tile.get('button[type="submit"]').text()).toContain('2 台');
  await tile.get('form').trigger('submit');
  expect(media.text.mock.calls).toEqual([['你好\nworld']]);
  session.username = 'second';
  await nextTick();
  await open();
  expect(tile.find('[data-text="reuse"]').exists()).toBe(false);
  session.username = 'first';
  session.created_at = '2026-05-04 12:34:56.789';
  await nextTick();
  await open();
  expect(tile.find('[data-text="reuse"]').exists()).toBe(false);
  session.created_at = '2026-05-04 12:34:56.123';
  await nextTick();
  await open();
  await tile.get('[data-text="remove"]').trigger('click');
  expect(tile.find('[data-text="reuse"]').exists()).toBe(false);
  expect(JSON.stringify(localStorage)).not.toContain('你好');
  delete session.created_at;
  tile.unmount();
});

it('does not reacquire a lease when only the player recovers', async () => {
  const tile = mountTile();
  await tile.setProps({ watchAuto: true });
  for (const state of ['starting', 'playing', 'starting', 'playing'] as const) media.options.onState(state);
  expect(media.acquire).toHaveBeenCalledOnce();
  tile.unmount();
});

it('keeps preview and open in the card header and moves control into the menu on narrow tiles', async () => {
  const tile = mountTile();
  expect(tile.find('header').exists()).toBe(false);
  expect(tile.find('.dock [data-action="watch"]').exists()).toBe(true);
  await tile.setProps({ grid: true, controlMode: true });
  expect(tile.find('header [data-action="watch"]').exists()).toBe(true);
  expect(tile.find('footer [data-action="watch"]').exists()).toBe(false);
  expect(tile.find('header [data-action="acquire"]').exists()).toBe(true);
  await tile.setProps({ narrow: true });
  expect(tile.find('header [data-action="acquire"]').exists()).toBe(false);
  await tile.get('header [data-action="grid-tools"]').trigger('click');
  expect(tile.find('.popup [data-action="acquire"]').exists()).toBe(true);
  expect(tile.find('.popup [data-action="rotate"]').exists()).toBe(true);
  await tile.get('header [data-action="open"]').trigger('click');
  expect(tile.emitted('open')).toHaveLength(1);
  tile.unmount();
});

async function resizeVideo(video: HTMLVideoElement, width: number, height: number) {
  Object.defineProperties(video, {
    videoWidth: { configurable: true, value: width },
    videoHeight: { configurable: true, value: height },
  });
  video.dispatchEvent(new Event('resize'));
  await nextTick();
}

it('fits the idle screen and keeps manual rotation until reset or a new orientation', async () => {
  let resize!: (width: number, height: number) => void;
  const disconnect = vi.fn();
  vi.stubGlobal('ResizeObserver', class {
    constructor(callback: ResizeObserverCallback) {
      resize = (width, height) => callback([{ contentRect: { width, height } } as ResizeObserverEntry], this);
    }
    observe = vi.fn();
    unobserve = vi.fn();
    disconnect = disconnect;
  });
  const tile = mountTile();
  try {
    await tile.setProps({ orientation: 'auto', actions: ['rotate', 'reset_view'] });
    const video = tile.get('video').element;
    resize(400, 900);
    await nextTick();
    expect(tile.emitted('ratio')?.at(-1)).toEqual([9 / 16]);
    expect(video.style.transform).toBe('rotate(90deg)');
    await tile.get('[data-action="rotate"]').trigger('click');
    resize(900, 400);
    await resizeVideo(video, 1200, 800);
    expect(video.style.transform).toBe('rotate(180deg)');
    expect(media.setRotation).toHaveBeenLastCalledWith(180);
    expect(tile.emitted('ratio')?.at(-1)).toEqual([1.5]);
    await tile.get('[data-action="reset_view"]').trigger('click');
    expect(video.style.transform).toBe('rotate(0deg)');
    await tile.get('[data-action="rotate"]').trigger('click');
    await tile.setProps({ orientation: 'landscape' });
    expect(disconnect).toHaveBeenCalledOnce();
    expect(video.style.transform).toBe('rotate(0deg)');
    await resizeVideo(video, 800, 1200);
    expect(media.setRotation).toHaveBeenLastCalledWith(90);
    expect(tile.emitted('ratio')?.at(-1)).toEqual([1.5]);
  } finally {
    tile.unmount();
    vi.unstubAllGlobals();
  }
});

it('uses only the active decoder dimensions and preserves manual input rotation across transports', async () => {
  const tile = mountTile();
  await tile.setProps({ orientation: 'portrait' });
  const ws = tile.get('video').element;
  await resizeVideo(ws, 1600, 800);
  const rtc = (await media.options.mountRtc!(true))!;
  await resizeVideo(rtc, 600, 800);
  expect(tile.emitted('ratio')?.at(-1)).toEqual([0.5]);
  media.options.onStats?.({ protocol: 'webrtc' });
  await nextTick();
  expect(rtc.style.transform).toBe('rotate(0deg)');
  expect(media.setRotation).toHaveBeenLastCalledWith(0);
  expect(tile.emitted('ratio')?.at(-1)).toEqual([0.75]);
  await tile.get('[data-action="rotate"]').trigger('click');
  await tile.get('[data-action="rotate"]').trigger('click');
  media.options.onStats?.({ protocol: 'ws' });
  await nextTick();
  expect(ws.style.transform).toBe('rotate(180deg)');
  expect(media.setRotation).toHaveBeenLastCalledWith(180);
  expect(tile.emitted('ratio')?.at(-1)).toEqual([2]);
  tile.unmount();
});

it('keeps WS visible until the separate RTC canvas draws and can return to native video', async () => {
  const tile = mountTile();
  await tile.setProps({ rtcWebCodecs: true });
  const ws = await media.options.mountCanvas!(true);
  media.options.onStats!({ protocol: 'raw-v2', player: 'webcodecs' });
  const video = await media.options.mountRtc!(true);
  const direct = media.options.rtcCanvas!();
  expect(direct).toBeInstanceOf(HTMLCanvasElement);
  expect(direct).not.toBe(ws);
  const active = () => tile.get('[aria-label^="设备画面"]').element;
  expect(active()).toBe(ws);
  media.options.onStats!({ protocol: 'webrtc', player: 'webcodecs' });
  await media.options.mountCanvas!(false);
  expect(active()).toBe(direct);
  await tile.setProps({ rtcWebCodecs: false });
  expect(active()).toBe(direct);
  media.options.onStats!({ protocol: 'webrtc', player: 'video', rtcDecoderFallback: 'transform' });
  await nextTick();
  expect(active()).toBe(video);
  expect(String(tile.emitted('stats')?.at(-1))).toContain('WebCodecs → video');
  tile.unmount();
});

it('exposes only the drawn canvas for input until RTC takes over', async () => {
  const tile = mountTile();
  const canvas = (await media.options.mountCanvas!(true))!;
  canvas.width = 720;
  canvas.height = 1280;
  media.options.onStats?.({ protocol: 'raw-v2', player: 'webcodecs' });
  media.options.onState('playing');
  await nextTick();
  expect(tile.get('[aria-label^="设备画面"]').element).toBe(canvas);
  expect(tile.get('video').attributes('tabindex')).toBe('-1');
  const rtc = await media.options.mountRtc!(true);
  media.options.onStats?.({ protocol: 'webrtc' });
  await nextTick();
  expect(tile.get('[aria-label^="设备画面"]').element).toBe(rtc);
  await media.options.mountCanvas!(false);
  expect(tile.find('canvas').exists()).toBe(false);
  tile.unmount();
});

it('gates direct navigation on this lease and keeps the same video when hiding the dock', async () => {
  const tile = mountTile();
  const video = tile.get('video').element;
  media.options.onState('playing');
  await nextTick();
  await tile.get('[data-action="back"]').trigger('click');
  expect(media.key).not.toHaveBeenCalled();
  media.options.onControl(true);
  await nextTick();
  for (const action of ['back', 'home', 'recent']) await tile.get(`[data-action="${action}"]`).trigger('click');
  expect(media.key.mock.calls).toEqual([[4], [3], [187]]);
  await tile.get('.toggle').trigger('click');
  expect(tile.find('.dock').exists()).toBe(false);
  await tile.get('.toggle').trigger('click');
  expect(tile.get('video').element).toBe(video);
  await tile.setProps({ actions: ['watch'] });
  expect(tile.find('[data-action="nav"]').exists()).toBe(false);
  tile.unmount();
});

it('publishes merged measurements without leaking the previous transport or stopped session', () => {
  const tile = mountTile();
  media.options.onStats?.({ protocol: 'webrtc', rttMs: 12 });
  media.options.onStats?.({ fps: 24 });
  media.options.onStats?.({ protocol: 'ws' });
  media.options.onState('idle');
  expect(tile.emitted('stats')).toEqual([
    ['webrtc · RTT 12 ms'], ['webrtc · 24 fps · RTT 12 ms'], ['ws'], [''],
  ]);
  tile.unmount();
});

it('requests a native frame only on a mapped tile and keeps the clipboard workflow', async () => {
  const tile = mountTile();
  const write = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal('ClipboardItem', class { constructor(public data: unknown) {} });
  vi.stubGlobal('navigator', { clipboard: { write } });
  const fetchFrame = vi.fn().mockResolvedValue(new Response(new Blob(['png'], {type:'image/png'}), { headers: {'Content-Type':'image/png'} }));
  vi.stubGlobal('fetch', fetchFrame);
  await tile.setProps({ actions: ['shot'], device: { ...tile.props('device'), framebus: true } });
  media.options.onState('playing');
  await nextTick();
  await tile.get('[data-action="shot"]').trigger('click');
  await vi.waitFor(() => expect(write).toHaveBeenCalledOnce());
  expect(fetchFrame).toHaveBeenCalledWith(expect.stringContaining('/api/devices/a/mirror/frame'),expect.objectContaining({method:'POST',body:JSON.stringify({client_id:'viewer-a'})}));
  tile.unmount();
});

it('offers an on-demand frame only to administrators on an idle mapped grid tile', async () => {
  const tile = mountTile();
  const old = session.is_admin;
  session.is_admin = false;
  await tile.setProps({grid:true,device:{...tile.props('device'),framebus:true}});
  expect(tile.find('[data-action="frame"]').exists()).toBe(false);
  session.is_admin = true;
  await nextTick();
  const jpeg = new Blob(['jpeg'], { type: 'image/jpeg' });
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(jpeg, { headers: { 'Content-Type': 'image/jpeg' } })));
  await tile.get('[data-action="frame"]').trigger('click');
  await vi.waitFor(() => expect(tile.get('img.still').attributes('src')).toMatch(/^data:image\/jpeg;base64,/));
  media.options.onState('playing');
  await nextTick();
  expect(tile.find('[data-action="frame"]').exists()).toBe(false);
  tile.unmount();
  session.is_admin = old;
});
