// 排序方向和分组间隔记在这台手机上。没有 localStorage 时用默认值。

import { isGap, type GapMinutes, type Order } from './group';

const ORDER_KEY = 'gxr.mobile.order';
const GAP_KEY = 'gxr.mobile.gap';

/** 隐私模式或 localStorage 写入失败时的会话内存回退（绑定当前存储引用，换了 mock 存储不串状态）。 */
let memoryRef: unknown = null;
const memoryValues = new Map<string, string>();
const memoryFallbackKeys = new Set<string>();

function syncMemoryScope(storage: Storage | null): void {
  const ref = storage ?? null;
  if (ref !== memoryRef) {
    memoryRef = ref;
    memoryValues.clear();
    memoryFallbackKeys.clear();
  }
}

function store(): Storage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

function readPref(key: string): string | null {
  const s = store();
  syncMemoryScope(s);
  if (!s || memoryFallbackKeys.has(key)) return memoryValues.get(key) ?? null;
  try {
    return s.getItem(key);
  } catch {
    return memoryValues.get(key) ?? null;
  }
}

function writePref(key: string, value: string): void {
  const s = store();
  syncMemoryScope(s);
  if (!s) {
    memoryValues.set(key, value);
    memoryFallbackKeys.add(key);
    return;
  }
  try {
    s.setItem(key, value);
    memoryFallbackKeys.delete(key);
    memoryValues.delete(key);
  } catch {
    /* 存不下（隐私模式、满了）就记在本次会话内存里。 */
    memoryValues.set(key, value);
    memoryFallbackKeys.add(key);
  }
}

export function loadOrder(): Order {
  return readPref(ORDER_KEY) === 'newest' ? 'newest' : 'oldest';
}

export function saveOrder(order: Order): void {
  writePref(ORDER_KEY, order);
}

export function loadGap(): GapMinutes {
  const value = Number(readPref(GAP_KEY));
  return isGap(value) ? value : 3;
}

export function saveGap(gap: GapMinutes): void {
  writePref(GAP_KEY, String(gap));
}

// 导出的 HDR 开关：记住上次的选择，第一次默认开（有 RAW 时生效）；已保存的关继续保留。
const HDR_KEY = 'gxr.mobile.export_hdr';
const SIZE_KEY = 'gxr.mobile.export_size';
const QUALITY_KEY = 'gxr.mobile.export_quality';
const HALFFRAME_KEY = 'gxr.mobile.export_halfframe';

export type ExportSizePref = 'original' | 'large' | 'medium' | 'small';
export type ExportQualityPref = 'high' | 'medium' | 'low';
export type ExportHalfframePref = 'diptych' | 'singles' | 'both';

export function loadExportHdr(): boolean {
  return readPref(HDR_KEY) !== '0';
}

const hdrWatchers = new Set<() => void>();

export function watchExportHdr(fn: () => void): () => void {
  hdrWatchers.add(fn);
  return () => hdrWatchers.delete(fn);
}

export function saveExportHdr(on: boolean): void {
  writePref(HDR_KEY, on ? '1' : '0');
  for (const fn of hdrWatchers) fn();
}

export function loadExportSize(): ExportSizePref {
  const value = readPref(SIZE_KEY);
  return value === 'original' || value === 'large' || value === 'medium' || value === 'small' ? value : 'original';
}

export function saveExportSize(size: ExportSizePref): void {
  writePref(SIZE_KEY, size);
}

export function loadExportQuality(): ExportQualityPref {
  const value = readPref(QUALITY_KEY);
  return value === 'high' || value === 'medium' || value === 'low' ? value : 'high';
}

export function saveExportQuality(quality: ExportQualityPref): void {
  writePref(QUALITY_KEY, quality);
}

export function loadExportHalfframe(): ExportHalfframePref {
  const value = readPref(HALFFRAME_KEY);
  return value === 'singles' || value === 'both' ? value : 'diptych';
}

export function saveExportHalfframe(mode: ExportHalfframePref): void {
  writePref(HALFFRAME_KEY, mode === 'singles' || mode === 'both' ? mode : 'diptych');
}
