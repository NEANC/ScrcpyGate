import { mount } from '@vue/test-utils';
import { nextTick } from 'vue';
import { expect, it, vi } from 'vitest';
import type { ViewerOptions } from '../../src/media';
import ViewerTile from '../../src/mirror/ViewerTile.vue';

const media = vi.hoisted(() => ({ key: vi.fn(), options: {} as ViewerOptions }));
vi.mock('../../src/media', () => ({
  createViewer: (_video: HTMLVideoElement, options: ViewerOptions) => {
    media.options = options;
    return { key: media.key, release: vi.fn(), destroy: vi.fn(), setRotation: vi.fn() };
  },
}));

function mountTile() {
  return mount(ViewerTile, { props: {
    device: { id: 'a', name: 'A', online: true, state: 'device', permission: true, canControl: true, viewers: 0, controller: '' },
    grid: false, fps: 1, portrait: false, controlMode: false, watchAuto: false, fullscreenAuto: false,
    actions: ['watch', 'acquire', 'nav', 'rotate'], moreActions: [], features: {},
  } });
}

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
