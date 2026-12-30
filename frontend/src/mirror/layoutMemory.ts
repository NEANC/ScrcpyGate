import { reactive, watch } from 'vue';
import { preference } from '../app';
import { arrangement, type Arrangement } from './arrange';
import type { Layout, Orientation } from './model';

export const previewZoom = { min: 20, max: 150, step: 5 };

interface WorkspaceLayout {
  mode: Layout;
  selected: string;
  linked: string[];
  config: string;
  automatic: boolean;
  gridOrder: string[];
  gridLayout: Arrangement;
  splitLayout: Arrangement;
  collapsed: boolean;
  hideHeaders: boolean;
  alasRotated: boolean;
  alasCollapsed: boolean;
  zoom: number;
  columnWidth?: number;
  width?: number;
  height?: number;
  gridDirection: Orientation;
  singleDirection?: Orientation;
}

// Only layout preferences are stored. Device and instance permissions are checked on restore.
export function layoutMemory(username: string, screen: 'phone' | 'desktop') {
  const key = 'scrcpygate-workspace:' + screen + ':' + username;
  let data: Partial<WorkspaceLayout> = {};
  try {
    data = JSON.parse(preference(key) || '{}') ?? {};
  } catch {
    // Ignore broken browser storage.
  }
  const ratio = (n?: number) => n && n > 0 && n < 1 && Number.isFinite(n) ? n : undefined;
  const zoom = data.zoom ?? Number(preference('scrcpygate-grid-scale'));
  const grid = data.gridDirection ?? preference('scrcpygate-grid-orientation');
  const single = data.singleDirection ?? preference('scrcpygate-view-orientation');
  const mode = data.mode ?? preference('scrcpygate-view-mode');
  const prefs = reactive<WorkspaceLayout>({
    mode: mode === 'grid' || mode === 'split' || mode === 'alas' ? mode : 'single',
    selected: typeof data.selected === 'string' ? data.selected : '',
    config: typeof data.config === 'string' ? data.config : '',
    linked: Array.isArray(data.linked) ? data.linked.filter(id => typeof id === 'string').slice(0, 16) : [],
    automatic: data.automatic === true,
    gridOrder: Array.isArray(data.gridOrder) ? data.gridOrder.filter(id => typeof id === 'string') : [],
    gridLayout: arrangement(data.gridLayout),
    splitLayout: arrangement(data.splitLayout),
    collapsed: data.collapsed === true,
    hideHeaders: data.hideHeaders === true,
    alasRotated: data.alasRotated === true,
    alasCollapsed: data.alasCollapsed === true,
    zoom: Number.isFinite(zoom) && zoom >= previewZoom.min && zoom <= previewZoom.max && zoom % previewZoom.step === 0 ? zoom : 40,
    columnWidth: data.columnWidth && data.columnWidth > 0 && Number.isFinite(data.columnWidth) ? data.columnWidth : undefined,
    width: ratio(data.width),
    height: ratio(data.height),
    gridDirection: grid === 'portrait' || grid === 'landscape' ? grid : 'device',
    singleDirection: single === 'portrait' || single === 'landscape' || single === 'device' || single === 'auto'
      ? single : undefined,
  });
  watch(prefs, value => preference(key, JSON.stringify(value)));
  return prefs;
}
