// 网格的「全部 · DNG · JPG」筛选（grid-format-badge，机主 2026-12-01）：每张照片算 DNG 还是只有 JPG，选进来的照片两种都有才给筛选，
// 选了哪一种只在这次会话里记着。网格、方向键、编辑器的上一张 / 下一张和胶片条、全选和套用都按筛选后的照片走（formatView）。

import { neighborNames } from '../lib/halfframe';
import { button, el } from './dom';
import { FORMAT_FILTER_LABEL, FORMAT_FILTER_TEXT } from './layout';
import type { Photo } from './model';

export type FormatKind = 'dng' | 'jpg';
export type FormatFilter = 'all' | FormatKind;

/** 算筛选用到的照片字段（单测可以只给这些）。 */
export type FilterPhoto = Pick<Photo, 'id' | 'stem' | 'dng' | 'jpg' | 'diptych' | 'folder' | 'captureMs'> & { frame?: { orientation: number } | null };

/** 右上角角标写什么：有 DNG（配了 JPG 也算）是 DNG，否则是 JPG。半格第 2 张自己的 DNG 已经丢掉，写 JPG。 */
export function badgeKind(photo: Pick<Photo, 'dng'>): FormatKind {
  return photo.dng ? 'dng' : 'jpg';
}

/**
 * 半格第 2 张的第 1 张：和 findFirstHalfNeighbor（lib/halfframe.ts）同一条名字规则——编号小 1、不是双联、有 JPG，
 * 同名的不止一张时先挑同一个文件夹的、再挑拍摄时间最近的。两张的方向都已经读到（frame.orientation）又不一样的不算；
 * 还没读到方向、MPF 预览像不像第 1 张要读文件，筛选要同步算，这里不做（导出仍走那边的异步查找）。
 */
export function firstHalfOf<T extends FilterPhoto>(photo: T, byStem: ReadonlyMap<string, readonly T[]>): T | null {
  if (!photo.diptych) return null;
  const near = (p: T) => ((p.folder ?? '') === (photo.folder ?? '') ? 0 : 1);
  const gap = (p: T) => (photo.captureMs != null && p.captureMs != null ? Math.abs(p.captureMs - photo.captureMs) : Number.POSITIVE_INFINITY);
  const found = neighborNames(photo.stem, -1)
    .flatMap((name) => byStem.get(name.toLowerCase()) ?? [])
    .filter((p) => p.id !== photo.id && !p.diptych && p.jpg !== null && !orientationDiffers(photo, p))
    .sort((a, b) => near(a) - near(b) || gap(a) - gap(b));
  return found[0] ?? null;
}

function orientationDiffers(a: FilterPhoto, b: FilterPhoto): boolean {
  const x = a.frame?.orientation;
  const y = b.frame?.orientation;
  return x != null && y != null && x !== y;
}

/**
 * 编辑器的上一张 / 下一张（boot.ts 的 swipe）：在这些照片（已按筛选和能不能打开挑过）里往前或往后一张。
 * 这张不在里面（比如打开以后它掉出了筛选）时不换，返回 null；到头了也是 null。
 */
export function swipeTarget(items: readonly Pick<Photo, 'id'>[], id: string, dir: -1 | 1): string | null {
  const index = items.findIndex((photo) => photo.id === id);
  if (index < 0) return null;
  return items[index + dir]?.id ?? null;
}

/** 每张照片在筛选里算哪一种：自己的格式；半格第 2 张跟着它的第 1 张走（一起显示、一起藏起来），找不到第 1 张就按自己的。 */
export function filterKinds<T extends FilterPhoto>(photos: readonly T[]): Map<string, FormatKind> {
  const byStem = new Map<string, T[]>();
  for (const photo of photos) {
    const key = photo.stem.toLowerCase();
    const list = byStem.get(key);
    if (list) list.push(photo);
    else byStem.set(key, [photo]);
  }
  const kinds = new Map<string, FormatKind>();
  for (const photo of photos) kinds.set(photo.id, badgeKind(firstHalfOf(photo, byStem) ?? photo));
  return kinds;
}

export interface FormatCounts {
  all: number;
  dng: number;
  jpg: number;
}

export function formatCounts(kinds: ReadonlyMap<string, FormatKind>): FormatCounts {
  let dng = 0;
  for (const kind of kinds.values()) if (kind === 'dng') dng += 1;
  return { all: kinds.size, dng, jpg: kinds.size - dng };
}

/** 两种都有（至少一张有 DNG、至少一张只有 JPG）才给筛选；不然就没有筛选，等于「全部」。 */
export function isMixed(counts: FormatCounts): boolean {
  return counts.dng > 0 && counts.jpg > 0;
}

let chosen: FormatFilter = 'all';
let chosenSession = -1;

export interface FormatView<T> {
  /** 现在生效的筛选；不是两种都有时总是 'all'。 */
  filter: FormatFilter;
  counts: FormatCounts;
  mixed: boolean;
  /** 按原来的顺序，筛选留下的照片。 */
  visible: T[];
}

/** 这些照片在这次会话（AppApi.session）的筛选下：换了会话或者不再两种都有，筛选回到「全部」。 */
export function formatView<T extends FilterPhoto>(photos: readonly T[], session: number): FormatView<T> {
  const kinds = filterKinds(photos);
  const counts = formatCounts(kinds);
  const mixed = isMixed(counts);
  if (session !== chosenSession || !mixed) {
    chosen = 'all';
    chosenSession = session;
  }
  const filter = chosen;
  const visible = filter === 'all' ? [...photos] : photos.filter((photo) => kinds.get(photo.id) === filter);
  return { filter, counts, mixed, visible };
}

/** 网格上点了筛选。 */
export function setFormatFilter(filter: FormatFilter, session: number): void {
  chosen = filter;
  chosenSession = session;
}

const FILTERS: readonly FormatFilter[] = ['all', 'dng', 'jpg'];

/** 网格顶上那一排「全部 N · DNG N · JPG N」（沿用 .chips / .chip）。三个按钮只建一次，焦点在上面时换筛选不丢焦点；电脑上 Tab 能到、Enter / 空格能点。 */
export function formatBar(pick: (filter: FormatFilter) => void): HTMLElement {
  const bar = el('div', 'chips fmt-filter');
  bar.setAttribute('role', 'group');
  bar.setAttribute('aria-label', FORMAT_FILTER_LABEL);
  bar.hidden = true;
  for (const filter of FILTERS) {
    const chip = button('chip', '');
    chip.dataset.filter = filter;
    chip.addEventListener('click', () => pick(filter));
    bar.append(chip);
  }
  return bar;
}

/** 两种都有才显示（手机不两种都有时不多占一行）；字里带张数，选中的那个 .on + aria-pressed。 */
export function paintFormatBar(bar: HTMLElement, view: Pick<FormatView<unknown>, 'filter' | 'counts' | 'mixed'>): void {
  bar.hidden = !view.mixed;
  for (const chip of bar.querySelectorAll<HTMLButtonElement>('.chip[data-filter]')) {
    const filter = chip.dataset.filter as FormatFilter;
    chip.textContent = `${FORMAT_FILTER_TEXT[filter]} ${view.counts[filter]}`;
    chip.classList.toggle('on', filter === view.filter);
    chip.setAttribute('aria-pressed', String(filter === view.filter));
  }
}
