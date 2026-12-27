import type { DualSpec, DualMode } from '../../../frontend/src/index';
import { normalizeCreative, type CreativeSpec } from '../lib/creative_spec';
import type { FrameStyle } from '../lib/frame_spec';
import { button } from './dom';
import { openable, type AppApi, type Photo } from './model';

export type Pair = [Photo, Photo];
export type Slot = { exposure_ev: number; contrast: number; warm: number; rotate90: number; flip: boolean };
export interface Draft {
  dual: DualSpec;
  slots: [Slot, Slot];
  creative: CreativeSpec | null;
  border: FrameStyle;
  stamp: boolean;
}
export const modes: Record<DualMode, string> = {
  dblx_avg: '双曝平均', dblx_bright: '双曝变亮', dblx_dark: '双曝变暗',
  dblx_screen: '双曝滤色', wide_diptych: '宽联画', clone_shot: '羽化分身',
};
export const borders: FrameStyle[] = ['none', 'camera_white', 'camera_film', 'blur_fill', 'instant'];
const KEY = 'gxr.mobile.dual_drafts_v1';

export function dualSelection(api: AppApi, ids: Set<string>): HTMLButtonElement[] {
  if (ids.size !== 2) return [];
  const list = [...ids].map(id => api.photo(id)).filter((p): p is Photo => !!p && openable(p));
  if (list.length !== 2) return [];
  const entry = button('fbtn ctl grow', '双张创作');
  entry.dataset.act = 'grid-dual';
  entry.onclick = () => api.openDual(list);
  return [entry];
}

function identity(pair: Pair): string {
  return JSON.stringify(pair.map(p => [p.folder, p.stem, p.copy, p.lastModified, p.jpg?.size, p.dng?.size]));
}

function read(): Record<string, Draft> {
  try {
    const records = JSON.parse(localStorage.getItem(KEY) || '{}');
    if (records && typeof records === 'object' && !Array.isArray(records)) return records;
  } catch { /* 隐私模式 */ }
  return {};
}

export function restore(pair: Pair): Draft {
  const saved = read()[identity(pair)];
  const d = saved?.dual;
  const number = (n: unknown, low: number, high: number, fallback = 0) =>
    typeof n === 'number' && Number.isFinite(n) && n >= low && n <= high ? n : fallback;
  const slot = (i: number): Slot => {
    const s = saved?.slots?.[i];
    const k = pair[i].knobs;
    return {
      exposure_ev: number(s?.exposure_ev, -2, 2, k.exposure_ev),
      contrast: Math.round(number(s?.contrast, -100, 100, k.contrast)),
      warm: Math.round(number(s?.warm, -100, 100, k.warm)),
      rotate90: Math.round(number(s?.rotate90, 0, 3)), flip: s?.flip === true,
    };
  };
  return {
    dual: {
      mode: Object.hasOwn(modes, d?.mode) ? d.mode : 'dblx_avg', swap: d?.swap === true,
      offset_a: number(d?.offset_a, -1, 1), offset_b: number(d?.offset_b, -1, 1),
      split: number(d?.split, 0.1, 0.9, 0.5), feather: number(d?.feather, 0, 0.25, 64 / 4288),
    },
    slots: [slot(0), slot(1)], creative: normalizeCreative(saved?.creative),
    border: borders.includes(saved?.border) ? saved.border : 'none', stamp: saved?.stamp === true,
  };
}

export function persist(pair: Pair, draft: Draft): boolean {
  try {
    const records = read();
    const id = identity(pair);
    delete records[id];
    localStorage.setItem(KEY, JSON.stringify({ ...Object.fromEntries(Object.entries(records).slice(-39)), [id]: draft }));
    return true;
  } catch { return false; }
}
