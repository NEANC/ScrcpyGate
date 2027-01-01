import { beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { session } from '../../src/app';
import type { Viewer, ViewerOptions } from '../../src/media';

const state = vi.hoisted(() => ({
  rows: [] as Record<string, unknown>[],
  enabled: true,
  toggles: {} as Record<string, boolean>,
  controls: () => [] as Viewer[],
  viewers: new Map<string, Viewer>(),
  opts: new Map<string, ViewerOptions>(),
  bindings: [{ config_name: 'Demo', device_id: 'a', can_run: true, can_edit: true, is_default: true }],
}));
vi.mock('../../src/api', () => ({
  ApiError: class extends Error {},
  request: vi.fn(async (path: string) =>
    path === '/api/workbench/snapshot'
      ? {
          devices: state.rows,
          workbench_alas_visible: state.enabled,
          alas_enabled: state.enabled,
          workbench_features: state.toggles,
        }
      : path === '/api/admin/overview/alas'
        ? {
            enabled: true,
            config_statuses: [
              {
                config: 'Demo',
                device_id: 'a',
                status: 'running',
                checked_at: Date.now() / 1000,
                task: 'Daily',
              },
              { config: 'Unbound', device_id: '', status: 'stopped', checked_at: Date.now() / 1000 },
            ],
          }
        : { configs: state.bindings },
  ),
}));
vi.mock('../../src/media', () => ({
  setTargets: vi.fn((targets: () => Viewer[]) => {
    state.controls = targets;
  }),
  createViewer: vi.fn((_video: HTMLVideoElement, o: ViewerOptions) => {
    state.opts.set(o.deviceId, o);
    const viewer = {
      owned: false,
      destroy: vi.fn(),
      release: vi.fn(() => {
        viewer.owned = false;
        o.onControl(false);
      }),
      start: vi.fn(async () => o.onState('playing')),
      stop: vi.fn(async () => o.onState('idle')),
      acquire: vi.fn(async () => {
        viewer.owned = true;
        o.onControl(true);
        return true;
      }),
      setRotation: vi.fn(),
      cancelInput: vi.fn(),
      key: vi.fn(),
      text: vi.fn(),
      send: vi.fn(() => true),
      protocol: 'ws',
    };
    state.viewers.set(o.deviceId, viewer);
    return viewer;
  }),
}));
import Mirror from '../../src/mirror/Mirror.vue';

// Use real Go fields. A denied device is present in a stale browser snapshot in some tests.
function mountWorkbench() {
  return mount(Mirror, {
    global: {
      stubs: {
        AlasPanel: { props: ['config'], template: '<div class="editor">{{config}}</div>' },
        Notifications: true,
      },
    },
  });
}

describe('mirror workbench', () => {
  beforeEach(() => {
    session.username = 'operator';
    session.alas_visible = session.is_admin = true;
    state.enabled = true;
    state.toggles = {};
    state.rows = ['a', 'b', 'c'].map((id) => ({
      id,
      name: 'Android ' + id,
      adb_ok: true,
      state: 'device',
      can_view: true,
      can_control: id !== 'c',
    }));
    state.opts.clear();
    state.viewers.clear();
    localStorage.clear();
    history.replaceState(null, '', '/mirror');
  });

  it.each([true, false])('stops only native workbench streams on hide (native ALAS = %s)', async (alasNative) => {
    vi.stubGlobal('RedawnClient', { api: 1, alasNative, landscape: true });
    const page = mountWorkbench();
    await flushPromises();
    const viewer = state.viewers.get('a')!;
    await viewer.start();
    await flushPromises();
    document.dispatchEvent(new Event('redawn:hide'));
    await flushPromises();
    expect(viewer.stop).toHaveBeenCalledTimes(alasNative ? 1 : 0);
    expect(page.get<HTMLSelectElement>('select.direction').element.value).toBe(alasNative ? 'landscape' : 'auto');
    page.unmount();
    document.dispatchEvent(new Event('redawn:hide'));
    expect(viewer.stop).toHaveBeenCalledTimes(alasNative ? 1 : 0);
  });

  it('opens only authorized ALAS links and consumes the initial selection once', async () => {
    history.replaceState(null, '', '/mirror?alas=Unbound');
    const page = mountWorkbench();
    await flushPromises();
    expect(page.get('.editor').text()).toBe('Unbound');
    expect(location.search).toBe('');
    page.unmount();
    session.is_admin = false;
    history.replaceState(null, '', '/mirror?device=a&alas=Unbound');
    const user = mountWorkbench();
    await flushPromises();
    expect(user.find('.editor').exists()).toBe(false);
    user.unmount();
    history.replaceState(null, '', '/mirror?device=a&alas=Demo');
    const allowed = mountWorkbench();
    await flushPromises();
    expect(allowed.get('.editor').text()).toBe('Demo');
    allowed.unmount();
  });

  it('updates counts during a snapshot request and resyncs on presence reconnect', async () => {
    const page = mountWorkbench();
    const send = (detail: object) => document.dispatchEvent(new CustomEvent('scrcpygate:event', { detail }));
    // Read the selected device's count separately from other numeric status fields.
    const count = () => page.get('.bar .status').text().match(/(?:观看端|Viewers)\s*(\d+)/)?.[1];
    send({ type: 'viewer_count', device_id: 'a', viewer_count: 1 });
    await flushPromises();
    expect(count()).toBe('1');
    send({ type: 'viewer_count', device_id: 'b', viewer_count: 8 });
    await flushPromises();
    expect(count()).toBe('1');
    send({ type: 'viewer_count', device_id: 'a', viewer_count: 2 });
    await flushPromises();
    expect(count()).toBe('2');
    send({ type: 'hello', sessions: { a: { viewer_count: 1 } } });
    await flushPromises();
    expect(count()).toBe('1');
    send({ type: 'viewer_count', device_id: 'a', viewer_count: 0 });
    await flushPromises();
    expect(count()).toBe('0');
    page.unmount();
  });

  it('exposes only the decoded player to keyboard and pointer input across RTC and WS switches', async () => {
    const page = mountWorkbench();
    await flushPromises();
    const options = state.opts.get('a')!;
    const ws = page.get('video[aria-label]').element;
    const rtc = await options.mountRtc!(true);
    expect(rtc).toBeInstanceOf(HTMLVideoElement);
    expect(page.get('video[aria-label]').element).toBe(ws);
    expect(rtc?.tabIndex).toBe(-1);
    Object.defineProperties(rtc!, { videoWidth: { value: 640 }, videoHeight: { value: 480 } });
    Object.defineProperties(ws, { videoWidth: { value: 800 }, videoHeight: { value: 400 } });
    const tile = page.get<HTMLElement>('.tile').element;
    options.onStats?.({ protocol: 'webrtc' });
    await flushPromises();
    expect(tile.style.getPropertyValue('--ratio')).toBe(String(4 / 3));
    expect(page.findAll('video[aria-label]')).toHaveLength(1);
    expect(page.get('video[aria-label]').element).toBe(rtc);
    expect(rtc?.tabIndex).toBe(0);
    expect(ws.classList.contains('pointer-events-none')).toBe(true);
    await options.mountRtc!(false);
    await flushPromises();
    expect(tile.style.getPropertyValue('--ratio')).toBe('2');
    expect(page.findAll('video')).toHaveLength(1);
    expect(page.get('video[aria-label]').element).toBe(ws);
    page.unmount();
  });

  it('shows active transport measurements, deep links and visibility choices', async () => {
    state.toggles = { keyboard: false };
    history.replaceState(null, '', '/mirror?device=b');
    const page = mountWorkbench();
    await flushPromises();
    expect(state.viewers.has('b')).toBe(true);
    expect(page.find('[data-action="keyboard"]').exists()).toBe(false);
    state.opts.get('b')!.onStats?.({ protocol: 'webrtc', width: 800, height: 600, kbps: 1200, fps: 18, rttMs: 24 });
    await flushPromises();
    expect(page.text()).toContain('webrtc');
    expect(page.text()).toContain('1200 kbps');
    expect(page.text()).toContain('RTT 24 ms');
    const options = state.opts.get('b')!;
    await page.get('[data-action="diagnostics"]').trigger('click');
    expect(options.inspecting?.()).toBe(true);
    options.onStats?.({ cadence: { gatewayFrames: 42, targetKbps: 1500, encodedKbps: 1540, egressKbps: 3290 }, rxFps: 39, decodeFps: 30, presentFps: 21, decodeMs: 2.5 });
    await flushPromises();
    const panel = page.get('dialog');
    options.onStats?.({ controlMs: 43, nextFrameMs: 618, behind: true, backlogMs: 528 });
    await flushPromises();
    for (const label of ['43 ms', '618 ms', '528 ms', '画面积压']) expect(panel.text()).toContain(label);
    for (const label of ['42 fps', '39 fps', '30 fps', '21 fps', '2.5 ms', '1500 kbps', '1540 kbps', '3290 kbps']) expect(panel.text()).toContain(label);
    await panel.get('header button').trigger('click');
    expect(options.inspecting?.()).toBe(false);
    await page.get('[data-action="diagnostics"]').trigger('click');
    expect(page.get('dialog').text()).not.toContain('42 fps');
    options.onState('retrying');
    await flushPromises();
    expect(page.find('dialog').exists()).toBe(false);
    expect(page.text()).not.toContain('1200 kbps');
    page.unmount();
  });

  it('keeps single and console directions separate and never links implicitly', async () => {
    const page = mountWorkbench();
    await flushPromises();
    await page.get('.direction').setValue('portrait');
    await page.get('[data-layout="grid"]').trigger('click');
    expect(page.get<HTMLSelectElement>('.direction').element.value).toBe('device');
    await page.get('.direction').setValue('landscape');
    const fit = page.get('[data-grid="fit"]');
    const slider = page.get<HTMLInputElement>('.zoom');
    expect(fit.attributes('aria-pressed')).toBe('false');
    expect(slider.element.value).toBe('40');
    expect(page.get<HTMLElement>('.tiles.flow .tile').element.style.width).toBe('522px');
    await slider.setValue('30');
    await fit.trigger('click');
    expect(fit.attributes('aria-pressed')).toBe('true');
    await fit.trigger('click');
    expect(slider.element.value).toBe('30');
    expect(page.get<HTMLElement>('.tiles.flow .tile').element.style.width).toBe('394px');
    await fit.trigger('click');
    await slider.setValue('50');
    expect(fit.attributes('aria-pressed')).toBe('false');
    expect(JSON.parse(localStorage.getItem('scrcpygate-workspace:desktop:operator')!).zoom).toBe(50);
    await page.get('[data-device="b"]').trigger('click');
    await flushPromises();
    expect(page.findAll('video')).toHaveLength(1);
    expect(page.get<HTMLSelectElement>('.direction').element.value).toBe('portrait');
    await page.get('[data-config="Demo"]').trigger('click');
    expect(page.get('[data-layout="split"]').attributes('aria-pressed')).toBe('false');
    expect(page.find('[data-layout="single"]').exists()).toBe(false);
    expect(page.get<HTMLElement>('.workspace').element.style.display).toBe('none');
    page.unmount();
  });

  it.each(['grid', 'split'])('fits, reorders and restores %s tiles without restarting the viewer', async mode => {
    vi.stubGlobal('innerWidth', 1600);
    const key = 'scrcpygate-workspace:desktop:operator';
    localStorage.setItem(key, JSON.stringify({ mode, linked: ['a', 'b', 'c'] }));
    const page = mountWorkbench();
    await flushPromises();
    const before = state.viewers.get('b')!;
    expect(page.find('[data-grid="arrangement"]').exists()).toBe(false);
    await page.get('[data-grid="fit"]').trigger('click');
    await page.get('[data-grid="arrangement"]').setValue('focus');
    const names = () => page.findAll('.tile header strong').map(el => el.text());
    expect(page.get<HTMLElement>('.tile').element.style.gridColumn).toBe('1 / -1');
    await page.get('[data-grid="featured"]').setValue('c');
    expect(names()).toEqual(['Android c', 'Android b', 'Android a']);
    await page.get('[data-grid="move"]').trigger('click');
    await page.get('[data-place="a"]').trigger('click');
    await page.get('[data-place="b"]').trigger('click');
    expect(names()).toEqual(['Android c', 'Android a', 'Android b']);
    const handle = page.get<HTMLButtonElement>('[data-place="b"]');
    handle.element.hasPointerCapture = () => true;
    const hit = document.elementFromPoint;
    document.elementFromPoint = () => page.get('[data-place="c"]').element;
    await handle.trigger('pointerup', { pointerId: 1 });
    document.elementFromPoint = hit;
    expect(names()).toEqual(['Android b', 'Android a', 'Android c']);
    expect(state.viewers.get('b')).toBe(before);
    expect(before.destroy).not.toHaveBeenCalled();
    await page.get('[data-grid="move"]').trigger('click');
    expect(page.find('[data-place]').exists()).toBe(false);
    await page.get('[data-grid="arrangement"]').setValue('2');
    expect(page.get<HTMLElement>('.tiles').element.style.gridTemplateColumns).toContain('repeat(2,');
    expect(page.get<HTMLElement>('.tile').element.style.gridColumn).toBe('');
    page.unmount();
    const restored = mountWorkbench();
    await flushPromises();
    expect(restored.get<HTMLSelectElement>('[data-grid="arrangement"]').element.value).toBe('2');
    expect(restored.get('.tile header strong').text()).toBe('Android b');
    restored.unmount();
  });

  it('hides all preview headers without remounting viewers or removing the restore button', async () => {
    const page = mountWorkbench();
    await flushPromises();
    await page.get('[data-layout="grid"]').trigger('click');
    const viewer = state.viewers.get('a')!;
    const button = page.get('[data-grid="headers"]');
    await button.trigger('click');
    expect(page.find('.tile header').exists()).toBe(false);
    expect(page.findAll('.tile.bare')).toHaveLength(3);
    expect(button.attributes('aria-label')).toBe('显示设备栏');
    await button.trigger('click');
    expect(page.findAll('.tile header')).toHaveLength(3);
    expect(viewer.destroy).not.toHaveBeenCalled();
    page.unmount();
  });

  it('retains preview zoom at both endpoints independently of ALAS', async () => {
    for (const value of ['20', '150']) {
      const page = mountWorkbench();
      await flushPromises();
      await page.get('[data-layout="grid"]').trigger('click');
      const slider = page.get<HTMLInputElement>('.zoom');
      expect([slider.element.min, slider.element.max, slider.element.step]).toEqual(['20', '150', '5']);
      await slider.setValue(value);
      page.unmount();
      const again = mountWorkbench();
      await flushPromises();
      expect(again.get<HTMLInputElement>('.zoom').element.value).toBe(value);
      expect(localStorage.getItem('scrcpygate-alas-scale:operator')).toBeNull();
      again.unmount();
    }
  });

  it('remembers ALAS zoom separately and removes the toolbar outside the editor', async () => {
    localStorage.setItem('scrcpygate-alas-scale:operator', 'bad');
    const page = mountWorkbench();
    await flushPromises();
    expect(page.find('.alas-tools').exists()).toBe(false);
    await page.get('[data-config="Demo"]').trigger('click');
    const slider = page.get<HTMLInputElement>('.bar .alas-tools input');
    expect(slider.element.value).toBe('100');
    await slider.setValue('80');
    expect(page.get<HTMLElement>('.edit-area').element.style.getPropertyValue('--alas-scale')).toBe('0.8');
    expect(localStorage.getItem('scrcpygate-alas-scale:operator')).toBe('80');
    expect(localStorage.getItem('scrcpygate-grid-scale')).toBeNull();
    await page.get('[data-layout="grid"]').trigger('click');
    expect(page.find('.alas-tools').exists()).toBe(false);
    page.unmount();
    const again = mountWorkbench();
    await flushPromises();
    await again.get('[data-config="Demo"]').trigger('click');
    expect(again.get<HTMLInputElement>('.alas-tools input').element.value).toBe('80');
    await again.get('#alas-controls > button').trigger('click');
    expect(again.get('.alas-tools output').text()).toBe('100%');
    again.unmount();
  });

  it('shows ALAS only on the bound card and honors status visibility', async () => {
    const page = mountWorkbench();
    await flushPromises();
    await page.get('[data-layout="grid"]').trigger('click');
    expect(page.findAll('.alas-state')).toHaveLength(1);
    expect(page.get('.tile header .alas-state').attributes('data-state')).toBe('running');
    expect(page.get('.alas-state').attributes('title')).toBe('Demo · 运行中');
    await page.get('.tile header [aria-expanded]').trigger('click');
    expect(page.get('.alas-details').text()).toContain('Demo · 运行中');
    state.toggles = { status_alas: false };
    await page.get('button[aria-label="刷新设备"]').trigger('click');
    await flushPromises();
    expect(page.find('.alas-state').exists()).toBe(false);
    expect(page.find('.alas-details').exists()).toBe(false);
    page.unmount();
  });

  it('keeps account expiry beside preferences and shows remaining days only near expiry', async () => {
    const page = mountWorkbench();
    try {
      await flushPromises();
      const button = page.get('.side-options .expiry');
      expect(button.attributes('title')).toContain('长期有效');
      expect(button.text()).toBe('');
      session.expires_at = Math.floor(Date.now() / 1000) + 2 * 86400;
      await flushPromises();
      expect(button.attributes('data-state')).toBe('urgent');
      expect(button.text()).toBe('2天');
      await button.trigger('click');
      expect(page.findComponent({ name: 'Account' }).exists()).toBe(true);
    } finally {
      session.expires_at = null;
      page.unmount();
    }
  });

  it('stops at four full desktop rows, refits the headers and allows five only when zoomed out', async () => {
    vi.stubGlobal('innerWidth', 1920);
    vi.stubGlobal('innerHeight', 868); // Before the first resize, paneSize uses the window dimensions.
    const linked = ['a', 'b', 'c', 'd', 'e', 'f'];
    state.rows.push(...linked.slice(3).map(id => ({ ...state.rows[0], id })));
    localStorage.setItem('scrcpygate-workspace:desktop:operator', JSON.stringify({
      mode: 'split', linked, width: 0.6, gridDirection: 'landscape',
    }));
    const page = mountWorkbench();
    try {
      await flushPromises();
      const bar = page.get('.divider.pane');
      const width = () => Number(bar.attributes('aria-valuenow'));
      const card = () => page.get<HTMLElement>('.tiles.column .tile').element.style;
      expect(page.findAll('.tiles.column .tile')).toHaveLength(6);
      expect(width()).toBe(317);
      await bar.trigger('keydown', { key: 'Home' });
      expect(width()).toBe(317);
      expect(card().height).toBe('202px');
      await bar.trigger('keydown', { key: 'ArrowRight' });
      expect(width()).toBe(333);
      expect(card().width).toBe('309px');
      expect(parseFloat(card().height)).toBeGreaterThan(202);
      const headers = page.get('[data-grid="headers"]');
      await headers.trigger('click');
      expect(width()).toBe(382);
      expect(card().height).toBe('202px');
      await headers.trigger('click');
      expect(width()).toBe(317);
      await page.get('.zoom').setValue('20');
      expect(width()).toBe(241);
      expect(parseFloat(card().height)).toBeCloseTo(159.2);
      await bar.trigger('keydown', { key: 'ArrowLeft' });
      expect(width()).toBe(241);
      await page.get('[data-grid="fit"]').trigger('click');
      expect(page.find('.tiles.column').exists()).toBe(false);
      expect(page.get<HTMLElement>('.tiles').element.style.gridTemplateColumns).toMatch(/^repeat\([23],/);
      expect(page.findAll('.tiles .tile')).toHaveLength(6);
      await page.get('[data-device="f"]').trigger('click');
      await page.get('[data-device="e"]').trigger('click');
      await page.get('.zoom').setValue('20');
      expect(page.findAll('.tiles.column .tile')).toHaveLength(4);
      expect(width()).toBe(317);
      expect(card().height).toBe('202px');
    } finally {
      page.unmount();
      vi.unstubAllGlobals();
    }
  });

  it('uses the four-row stop for automatic split with or without headers and refits when widened', async () => {
    vi.stubGlobal('innerWidth', 1920);
    vi.stubGlobal('innerHeight', 868);
    const sizes = new Map<Element, (width: number, height: number) => void>();
    vi.stubGlobal('ResizeObserver', class {
      constructor(private callback: ResizeObserverCallback) {}
      observe(target: Element) {
        sizes.set(target, (width, height) => this.callback([
          { target, contentRect: { width, height } } as ResizeObserverEntry,
        ], this as unknown as ResizeObserver));
      }
      unobserve(target: Element) { sizes.delete(target); }
      disconnect() {}
    });
    state.rows.push({ ...state.rows[0], id: 'd', name: 'Android d' });
    localStorage.setItem('scrcpygate-workspace:desktop:operator', JSON.stringify({
      mode: 'split', linked: ['a', 'b', 'c', 'd'], automatic: true, zoom: 20, gridDirection: 'landscape',
    }));
    const page = mountWorkbench();
    try {
      await flushPromises();
      const resize = sizes.get(page.get('.workspace').element)!;
      const divider = page.get('.divider.pane');
      const tiles = page.get<HTMLElement>('.tiles').element.style;
      const headers = page.get('[data-grid="headers"]');
      await divider.trigger('keydown', { key: 'Home' });
      for (const [min, chrome, inset] of [[317, 43, 10], [382, 2, 2], [317, 43, 10]]) {
        expect(divider.attributes('aria-valuemin')).toBe(String(min));
        expect(divider.attributes('aria-valuenow')).toBe(String(min));
        resize(min - 24, 844);
        await flushPromises();
        expect(tiles.gridTemplateColumns).toContain('repeat(1,');
        expect(page.findAll('.tile header')).toHaveLength(inset === 2 ? 0 : 4);
        const cards = page.findAll<HTMLElement>('.tile');
        expect(cards).toHaveLength(4);
        for (const { element } of cards) {
          expect(parseFloat(element.style.height)).toBeCloseTo(202);
          expect(parseFloat(element.style.width) - inset).toBeCloseTo((202 - chrome) * 16 / 9, 2);
        }
        await headers.trigger('click');
      }
      await page.get('[data-grid="arrangement"]').setValue('2');
      expect(tiles.gridTemplateColumns).toContain('repeat(1,');
      await divider.trigger('dblclick');
      resize(778, 844);
      await flushPromises();
      expect(tiles.gridTemplateColumns).toContain('repeat(2,');
      expect(page.get<HTMLInputElement>('.zoom').element.value).toBe('20');
    } finally {
      page.unmount();
      vi.unstubAllGlobals();
    }
  });

  it('keeps the four-row stop with fewer devices and folds only the editor at the far edge', async () => {
    vi.stubGlobal('innerWidth', 1920);
    vi.stubGlobal('innerHeight', 868);
    localStorage.setItem('scrcpygate-workspace:desktop:operator', JSON.stringify({
      mode: 'split', linked: ['a', 'b'], gridDirection: 'landscape',
    }));
    const page = mountWorkbench();
    try {
      await flushPromises();
      const bar = page.get('.divider.pane');
      const area = page.get<HTMLElement>('.edit-area').element;
      await bar.trigger('keydown', { key: 'Home' });
      expect(bar.attributes('aria-valuenow')).toBe('317');
      await page.get('[data-grid="headers"]').trigger('click');
      await bar.trigger('keydown', { key: 'ArrowLeft' });
      expect(bar.attributes('aria-valuenow')).toBe('382');
      await bar.trigger('keydown', { key: 'End' });
      expect(area.style.display).toBe('none');
      expect(bar.attributes('aria-valuenow')).toBe(bar.attributes('aria-valuemax'));
      await bar.trigger('keydown', { key: 'ArrowLeft' });
      expect(page.get('.edit-area').element).toBe(area);
      expect(area.style.display).not.toBe('none');
      await bar.trigger('keydown', { key: 'ArrowRight' });
      expect(area.style.display).toBe('none');
      await bar.trigger('dblclick');
      expect(area.style.display).not.toBe('none');
    } finally {
      page.unmount();
      vi.unstubAllGlobals();
    }
  });

  it('restores split proportions and permitted cards without starting streams or control', async () => {
    const page = mountWorkbench();
    await flushPromises();
    await page.get('[data-layout="split"]').trigger('click');
    await page.get('[data-device="b"]').trigger('click');
    await page.get('[data-device="a"]').trigger('click');
    await page.get('[data-grid="fit"]').trigger('click');
    const divider = page.get('.divider.pane');
    await divider.trigger('keydown', { key: 'ArrowLeft' });
    const width = divider.attributes('aria-valuenow');
    await page.get('.close-side').trigger('click');
    await page.get('[data-grid="control"]').trigger('click');
    page.unmount();
    state.viewers.clear();
    state.rows = state.rows.filter(d => d.id !== 'a');

    const restored = mountWorkbench();
    await flushPromises();
    expect(restored.get('.divider.pane').attributes('aria-valuenow')).toBe(width);
    expect(restored.find('.sidebar.collapsed').exists()).toBe(true);
    expect(restored.get('[data-grid="fit"]').attributes('aria-pressed')).toBe('true');
    expect(restored.get('[data-grid="control"]').attributes('aria-pressed')).toBe('false');
    expect(restored.findAll('.tile header strong').map(el => el.text())).toEqual(['Android b']);
    expect(state.viewers.get('b')!.start).not.toHaveBeenCalled();
    expect(state.controls()).toEqual([]);
    restored.unmount();

    history.replaceState(null, '', '/mirror?device=c');
    const direct = mountWorkbench();
    await flushPromises();
    expect(direct.find('.divider.pane').exists()).toBe(false);
    expect(direct.get('[data-device="c"]').attributes('aria-pressed')).toBe('true');
    direct.unmount();
  });

  it('keeps mobile layout options in one popover without remounting previews', async () => {
    vi.stubGlobal('innerWidth', 375);
    const page = mountWorkbench();
    try {
      await flushPromises();
      await page.get('[data-layout="grid"]').trigger('click');
      const menu = page.get('#preview-layout');
      expect(page.get('[data-grid="layout"]').attributes('popovertarget')).toBe('preview-layout');
      expect(menu.attributes('popover')).toBe('auto');
      expect(page.get('[data-grid="start"]').element.closest('[popover]')).toBeNull();
      const viewer = state.viewers.get('a');
      await menu.get('[data-grid="fit"]').trigger('click');
      await menu.get('[data-grid="arrangement"]').setValue('focus');
      await menu.get('[data-grid="featured"]').setValue('b');
      expect(menu.get<HTMLSelectElement>('[data-grid="featured"]').element.value).toBe('b');
      await menu.get('[data-grid="move"]').trigger('click');
      expect(page.find('[data-grid="done"]').exists()).toBe(true);
      await page.get('[data-grid="done"]').trigger('click');
      expect(page.find('[data-place]').exists()).toBe(false);
      expect(state.viewers.get('a')).toBe(viewer);
    } finally {
      page.unmount();
    }
  });

  it('isolates layouts by account and screen and ignores invalid preferences', async () => {
    const key = 'scrcpygate-workspace:phone:operator';
    localStorage.setItem(key, JSON.stringify({ mode: 'grid', zoom: 5000, automatic: true, width: -1 }));
    localStorage.setItem('scrcpygate-workspace:desktop:operator', '{broken');
    const desktop = mountWorkbench();
    await flushPromises();
    expect(desktop.find('.grid-tools').exists()).toBe(false);
    desktop.unmount();
    vi.stubGlobal('innerWidth', 390);
    try {
      const phone = mountWorkbench();
      await flushPromises();
      expect(phone.get<HTMLInputElement>('.zoom').element.value).toBe('40');
      expect(phone.get('[data-grid="fit"]').attributes('aria-pressed')).toBe('true');
      phone.unmount();
      session.username = 'another';
      const other = mountWorkbench();
      await flushPromises();
      expect(other.find('.grid-tools').exists()).toBe(false);
      other.unmount();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('keeps the mobile split drawer open across selections until done or opening one device', async () => {
    vi.stubGlobal('innerWidth', 390);
    const page = mountWorkbench();
    try {
      await flushPromises();
      await page.get('.open-side').trigger('click');
      await page.get('[data-layout="split"]').trigger('click');
      for (const [id, count] of [['a', 1], ['b', 2], ['a', 1]] as const) {
        await page.get(`[data-device="${id}"]`).trigger('click');
        await flushPromises();
        expect(page.get('.sidebar.opened [aria-live="polite"]').text()).toContain(String(count));
      }
      expect(page.get('[data-device="a"]').attributes('aria-pressed')).toBe('false');
      await page.get('.close-side.done').trigger('click');
      expect(page.find('.sidebar.opened').exists()).toBe(false);
      expect(page.get('[data-device="b"]').attributes('aria-pressed')).toBe('true');
      await page.get('.tile [data-action="open"]').trigger('click');
      expect(page.get('[data-layout="split"]').attributes('aria-pressed')).toBe('false');
    } finally {
      page.unmount();
      vi.unstubAllGlobals();
    }
  });

  it('keeps the active video in the split view, and appends a second device as previews', async () => {
    const page = mountWorkbench();
    await flushPromises();
    const a = state.viewers.get('a')!;
    await a.start();
    await page.get('[data-layout="split"]').trigger('click');
    await flushPromises();
    expect(page.findAll('video')).toHaveLength(1);
    expect(a.destroy).not.toHaveBeenCalled();
    await page.get('[data-config="Demo"]').trigger('click');
    await flushPromises();
    expect(page.get('.editor').text()).toBe('Demo');
    expect(a.destroy).not.toHaveBeenCalled();
    await page.get('[data-device="b"]').trigger('click');
    await flushPromises();
    expect(page.findAll('video')).toHaveLength(2);
    expect(a.destroy).toHaveBeenCalledOnce();
    expect(state.opts.get('b')!.grid).toBe(true);
    expect(state.viewers.get('b')!.start).toHaveBeenCalledOnce();
    page.unmount();
  });

  it('lists unbound instances from one admin overview and limits ordinary users to their assignments', async () => {
    const admin = mountWorkbench();
    await flushPromises();
    expect(admin.get('[data-config="Demo"]').text()).toContain('Daily');
    expect(admin.find('[data-config="Unbound"]').exists()).toBe(true);
    admin.unmount();
    session.is_admin = false;
    const user = mountWorkbench();
    await flushPromises();
    expect(user.find('[data-config="Unbound"]').exists()).toBe(false);
    expect(user.find('[data-config="Demo"]').exists()).toBe(true);
    user.unmount();
  });

  it('opens an instance directly and keeps its editor mounted when switching to split', async () => {
    const page = mountWorkbench();
    await flushPromises();
    await page.get('[data-config="Demo"]').trigger('click');
    const editor = page.get('.edit-area .editor').element;
    expect(page.get<HTMLElement>('.workspace').element.style.display).toBe('none');
    await page.get('[data-layout="split"]').trigger('click');
    expect(page.get('.edit-area .editor').element).toBe(editor);
    expect(page.get<HTMLElement>('.workspace').element.style.display).not.toBe('none');
    page.unmount();
  });

  it('limits sync to the chosen grants, cancels old gestures and never adds reacquired devices', async () => {
    state.rows[2].can_control = true;
    const page = mountWorkbench();
    await flushPromises();
    await page.get('[data-layout="grid"]').trigger('click');
    await page.get('[data-grid="start"]').trigger('click');
    await page.get('[data-grid="control"]').trigger('click');
    for (const button of page.findAll('[data-action="acquire"]')) await button.trigger('click');
    const [a, b, c] = ['a', 'b', 'c'].map(id => state.viewers.get(id)!);
    await page.get('[data-grid="sync"]').trigger('click');
    expect(state.controls()).toEqual([]);
    await page.get('dialog input[value="b"]').setValue(false);
    await page.get('dialog form').trigger('submit');
    expect(state.controls()).toEqual([a, c]);
    expect(b.cancelInput).not.toHaveBeenCalled();
    expect(page.get('[data-grid="sync"]').text()).toContain('同步 2 台');
    await page.get('[data-grid="targets"]').trigger('click');
    await page.get('dialog input[value="c"]').setValue(false);
    expect(page.get('dialog button[type="submit"]').attributes('disabled')).toBeDefined();
    await page.get('dialog input[value="b"]').setValue(true);
    await page.get('dialog form').trigger('submit');
    expect(c.cancelInput).toHaveBeenCalledTimes(2);
    expect(state.controls()).toEqual([a, b]);
    c.release();
    await c.acquire();
    expect(state.controls()).toEqual([a, b]);
    b.release();
    expect(state.controls()).toEqual([]);
    page.unmount();
  });

  it('uses per-tile grants, turns off sync after losing a grant and removes revoked streams', async () => {
    const page = mountWorkbench();
    await flushPromises();
    await page.get('[data-layout="grid"]').trigger('click');
    await page.get('[data-grid="start"]').trigger('click');
    await flushPromises();
    expect(page.findAll('video')).toHaveLength(3);
    await page.get('[data-grid="control"]').trigger('click');
    for (const button of page.findAll('[data-action="acquire"]')) await button.trigger('click');
    await flushPromises();
    const a = state.viewers.get('a')!,
      b = state.viewers.get('b')!;
    expect(state.viewers.get('c')!.acquire).not.toHaveBeenCalled();
    await page.get('[data-grid="sync"]').trigger('click');
    expect(page.get('[data-grid="sync"]').text()).toContain('同步 2 台');
    expect(page.findAll('.tile.synced .control-dot').map(dot => dot.text())).toEqual(['同步中', '同步中']);
    expect(state.controls()).toHaveLength(2);
    expect(state.controls()).toContain(a);
    expect(state.controls()).toContain(b);
    document.dispatchEvent(new CustomEvent('scrcpygate:event', {
      detail: { type: 'device_status', device_id: 'b', adb_state: 'network_unreachable', adb_ok: false },
    }));
    // Ignore the stale grant immediately, even before the tile releases it.
    expect(state.controls()).not.toContain(b);
    expect(state.controls()).toContain(a);
    await flushPromises();
    expect(b.release).toHaveBeenCalled();
    expect(state.controls()).toEqual([]);
    state.rows = state.rows.slice(1);
    await page.get('button[aria-label="刷新设备"]').trigger('click');
    await flushPromises();
    expect(a.destroy).toHaveBeenCalledOnce();
    expect(b.destroy).not.toHaveBeenCalled();
    expect(page.find('.tile.synced').exists()).toBe(false);
    expect(page.get('[data-grid="sync"]').attributes('aria-pressed')).toBe('false');
    expect(state.controls()).toEqual([]);
    page.unmount();
  });

  it('cancels a pending offline preview on stop all without removing its slot', async () => {
    localStorage.setItem('scrcpygate-workspace:desktop:operator', JSON.stringify({ mode: 'split', linked: [] }));
    Object.assign(state.rows[1], { adb_ok: false, adb_state: 'network_unreachable', state: 'network_unreachable' });
    const page = mountWorkbench();
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
    try {
      await flushPromises();
      await page.get('[data-device="b"]').trigger('click');
      await flushPromises();
      const stop = page.get('button[aria-label="全部停止"]');
      expect(stop.attributes('disabled')).toBeUndefined();
      await stop.trigger('click');
      await flushPromises();
      document.dispatchEvent(new CustomEvent('scrcpygate:event', {
        detail: { type: 'device_status', device_id: 'b', adb_state: 'device', adb_ok: true },
      }));
      await flushPromises();
      expect(state.viewers.get('b')!.start).not.toHaveBeenCalled();
      expect(page.findAll('.tile')).toHaveLength(1);
    } finally {
      confirm.mockRestore();
      page.unmount();
    }
  });

  it.each(['event', 'refresh', 'cancel'])('reserves an unreachable preview until it comes online (%s)', async change => {
    const key = 'scrcpygate-workspace:desktop:operator';
    localStorage.setItem(key, JSON.stringify({ mode: 'split', linked: ['a'], automatic: true }));
    Object.assign(state.rows[1], { adb_ok: false, adb_state: 'network_unreachable', state: 'network_unreachable' });
    const page = mountWorkbench();
    try {
      await flushPromises();
      await page.get('[data-device="b"]').trigger('click');
      await flushPromises();
      expect(page.get('[data-device="b"]').attributes('aria-pressed')).toBe('true');
      expect(JSON.parse(localStorage.getItem(key)!).linked).toEqual(['a', 'b']);
      const offline = state.viewers.get('b')!;
      expect(page.findAll('.tile')).toHaveLength(2);
      expect(page.findAll('.tile')[1].text()).toContain('网络不可达');
      expect(offline.start).not.toHaveBeenCalled();
      expect(offline.acquire).not.toHaveBeenCalled();
      if (change === 'cancel') await page.get('[data-device="b"]').trigger('click');
      Object.assign(state.rows[1], { adb_ok: true, adb_state: 'device', state: 'device' });
      if (change !== 'refresh') {
        document.dispatchEvent(new CustomEvent('scrcpygate:event', {
          detail: { type: 'device_status', device_id: 'b', adb_state: 'device', adb_ok: true },
        }));
        await flushPromises();
      }
      await page.get('button[aria-label="刷新设备"]').trigger('click');
      await flushPromises();
      expect(offline.start).toHaveBeenCalledTimes(change === 'cancel' ? 0 : 1);
      expect(page.findAll('.tile')).toHaveLength(change === 'cancel' ? 1 : 2);
    } finally {
      page.unmount();
    }
  });

  it.each(['grid', 'split'])('omits disabled devices in %s but keeps offline ones available', async mode => {
    state.rows[1].enabled = false;
    Object.assign(state.rows[2], { adb_ok: false, adb_state: 'offline' });
    localStorage.setItem('scrcpygate-workspace:desktop:operator', JSON.stringify({
      mode, linked: ['a', 'b', 'c'], selected: 'b', automatic: true, gridLayout: 'focus', splitLayout: 'focus',
    }));
    const page = mountWorkbench();
    try {
      await flushPromises();
      expect(page.find('[data-device="b"]').exists()).toBe(false);
      expect(page.find('[data-device="c"]').exists()).toBe(true);
      expect(page.findAll('.tile header strong').map(el => el.text())).toEqual(['Android a', 'Android c']);
      expect(page.findAll('[data-grid="featured"] option').map(el => el.text())).toEqual(['Android a', 'Android c']);
      document.dispatchEvent(new CustomEvent('scrcpygate:event', {
        detail: { type: 'device_status', device_id: 'a', adb_state: 'disabled', adb_ok: false },
      }));
      await flushPromises();
      expect(page.find('[data-device="a"]').exists()).toBe(false);
      expect(page.findAll('.tile')).toHaveLength(1);
      state.rows[1].enabled = true;
      await page.get('button[aria-label="刷新设备"]').trigger('click');
      await flushPromises();
      expect(page.find('[data-device="b"]').exists()).toBe(true);
    } finally {
      page.unmount();
    }
  });

  it('restricts ordinary accounts to one device and respects disabled ALAS', async () => {
    session.is_admin = false;
    state.enabled = false;
    const page = mountWorkbench();
    await flushPromises();
    expect(page.find('[data-layout="grid"]').exists()).toBe(false);
    expect(page.find('[data-layout="split"]').exists()).toBe(false);
    expect(page.find('[data-config]').exists()).toBe(false);
    await page.get('[data-device="b"]').trigger('click');
    await flushPromises();
    expect(page.findAll('video')).toHaveLength(1);
    page.unmount();
  });
});
