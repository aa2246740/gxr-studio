// 导出选项面板（05a）：尺寸、品质、HDR 说明与警告，以及单张成品像素估算。
// 编辑器「⋯ → 导出选项」（以及 U2「更多」）标题为「导出选项」，图库多选「导出 N 张」标题为「导出 N 张」。

import type { ExportCore } from '../core/export_api';
import {
  cloneExportPreset,
  getActiveExportPreset,
  presetFingerprint,
  resolvePresetForPhoto,
  type ExportPreset,
} from '../lib/export_presets';
import {
  SIZE_TIERS,
  buildRequest,
  resolveLongEdge,
  resolveQuality,
  type ExportSize,
  type QualityTier,
  type RequestPhoto,
  type SizeTier,
} from '../lib/export_request';
import { fontsNeeded } from '../lib/fonts';
import { formatClock, formatDay } from '../lib/group';
import { HALFFRAME_MODES, PAIR_EXPORT_NOTE, pairExportSizeText } from '../lib/halfframe';
import { HDR_NO_RAW, hdrAvailable, hdrFrameLine, hdrLine, hdrMixLine } from '../lib/hdr_text';
import { isDisplaySpace } from '../lib/lut';
import {
  loadExportHalfframe,
  loadExportHdr,
  loadExportQuality,
  loadExportSize,
  saveExportHalfframe,
  saveExportHdr,
  saveExportQuality,
  saveExportSize,
  watchExportHdr,
  type ExportHalfframePref,
} from '../lib/prefs';
import type { Card } from '../lib/recipes';
import { isComputer, saveWord } from '../lib/save_mode';
import { MANY_SIZES, SIZE_FAILED, SIZE_PENDING, sizeText } from '../lib/share_plan';
import type { Book } from './book';
import { button, el } from './dom';
import { mountPresetSheetSection } from './export_preset_ui';
import type { ExportOptions } from './export_queue';
import { EXPORT_ICON, exportIco } from './export_ready';
import { ensureFontPack } from './font_loader';
import { logoStore } from './logo_store';
import type { LutBook } from './lut_book';
import { ensureCameraRecipe, ensureCameraRecipes, photoMs, type Photo } from './model';
import { registerSheet } from './sheet_lifecycle';

declare const __GXR_BUILD__: string;

const SIZES: Array<[SizeTier, string]> = [
  ['original', '原始尺寸'],
  ['large', '大'],
  ['medium', '中'],
  ['small', '小'],
];
const QUALITIES: Array<[QualityTier, string]> = [
  ['high', '高'],
  ['medium', '中'],
  ['low', '低'],
];
/** 电脑浏览器上做好的文件直接下载（2026-11-26）。 */
const FOOT_COMPUTER = '「导出」每次都按这里的设置做。做好后点「下载 JPG」，文件存到浏览器的下载文件夹。';
const NO_DAT_GUIDE = '未导入相机配方文件时，导出不会带上相机配方效果：有相机 JPG 的照片导出相机 JPG；只有 RAW、又套用了配方的照片可能导不出。';

function timeRange(photos: Photo[]): string {
  if (!photos.length) return 'JPG';
  const times = photos.map((p) => photoMs(p));
  const lo = Math.min(...times);
  const hi = Math.max(...times);
  const a = formatClock(lo);
  const b = formatClock(hi);
  if (formatDay(lo) !== formatDay(hi)) return `${formatDay(lo)} ${a} – ${formatDay(hi)} ${b} · JPG`;
  return `${a === b ? a : `${a}–${b}`} · JPG`;
}

function seg<T extends string>(items: Array<[T, string]>, value: T, pick: (v: T) => void): HTMLElement {
  const box = el('div', 'seg');
  box.setAttribute('role', 'group');
  for (const [v, label] of items) {
    const item = button(v === value ? 'on' : '', label);
    item.dataset.value = v;
    item.addEventListener('click', () => {
      for (const node of box.children) node.classList.toggle('on', node === item);
      pick(v);
    });
    box.append(item);
  }
  return box;
}

export interface ExportOptionsHost {
  shell: HTMLElement;
  core: ExportCore;
  book(): Book;
  lutBook?(): LutBook | undefined;
  cardsFor(book: Book, photo: Photo): Card[];
  requestPhoto(photo: Photo, lutBook?: LutBook, book?: Book): RequestPhoto;
  isBatchClosed(): boolean;
  onStart(photos: Photo[], options: ExportOptions): void;
  onClose(): void;
}

function dimsForExportSize(
  sizes: Record<string, [number, number]>,
  size: ExportSize,
): [number, number] | undefined {
  if (typeof size === 'string') return sizes[size] ?? sizes.original;
  const edge = resolveLongEdge(size);
  if (edge === undefined) return sizes.original;
  for (const tier of ['large', 'medium', 'small'] as const) {
    if (SIZE_TIERS[tier] === edge && sizes[tier]) return sizes[tier];
  }
  const orig = sizes.original;
  if (!orig) return undefined;
  const longSide = Math.max(orig[0], orig[1]);
  if (longSide <= edge || longSide <= 0) return orig;
  const scale = edge / longSide;
  return [Math.max(1, Math.round(orig[0] * scale)), Math.max(1, Math.round(orig[1] * scale))];
}

function tierForPairText(size: ExportSize): SizeTier {
  if (typeof size === 'string') return size;
  if (size === SIZE_TIERS.large) return 'large';
  if (size === SIZE_TIERS.medium) return 'medium';
  if (size === SIZE_TIERS.small) return 'small';
  return 'original';
}

export interface OpenedExportSheet {
  nodes: HTMLElement[];
  cleanup: () => void;
}

/** 打开「导出选项」或「导出 N 张」底部面板；更改尺寸 / 品质 / 半格 / HDR 即刻记住，供单点「存到相册」复用。 */
export function mountExportSheet(
  host: ExportOptionsHost,
  photos: Photo[],
  opts: { title?: string; onStart?: () => void },
): OpenedExportSheet {
  let size: SizeTier = loadExportSize();
  let quality: QualityTier = loadExportQuality();
  const hasDiptych = photos.some((p) => Boolean(p.diptych));
  let halfframe: ExportHalfframePref = loadExportHalfframe();
  const n = photos.length;
  let active = true;

  const isIpadPopover = Boolean(host.shell.dataset.layout?.startsWith('ipad') && opts.title === '导出选项');
  const scrim = el('div', 'scrim');
  scrim.addEventListener('click', () => host.onClose());
  const sheet = el('div', isIpadPopover ? 'ms export popover' : 'ms export');
  sheet.dataset.state = 'export-sheet';
  if (isIpadPopover) sheet.dataset.popover = '1';

  const head = el('div', 'row');
  const cancel = button('nb', isIpadPopover ? '好' : '取消');
  if (isIpadPopover) cancel.dataset.act = 'close';
  cancel.addEventListener('click', () => host.onClose());
  head.append(el('h2', '', opts.title ?? `导出 ${n} 张`), cancel);

  const sizeLine = el('span', 'num size', n === 1 ? SIZE_PENDING : MANY_SIZES);
  const sizeRow = el('div', 'frow');
  const sizeLab = el('div', 'lab');
  sizeLab.append(el('b', '', '尺寸'), sizeLine);
  let sized: { sizes: Record<string, [number, number]>; ratio: [number, number] | null } | null = null;
  let activePreset: ExportPreset | null = getActiveExportPreset();
  const paintSize = () => {
    if (n !== 1) return;
    const effSize: ExportSize = activePreset ? activePreset.size : size;
    if (photos[0].diptych) {
      const dip = sized ? dimsForExportSize(sized.sizes, effSize) ?? null : null;
      if (dip || photos[0].frame) sizeLine.textContent = pairExportSizeText(photos[0].frame, dip, tierForPairText(effSize), halfframe);
      return;
    }
    const dims = sized ? dimsForExportSize(sized.sizes, effSize) : undefined;
    if (dims && sized) sizeLine.textContent = sizeText(dims, sized.ratio);
  };
  paintSize();
  const sizeSeg = seg(SIZES, size, (v) => {
    size = v;
    saveExportSize(v);
    paintSize();
  });
  sizeRow.append(sizeLab, sizeSeg);

  const qualityRow = el('div', 'frow');
  const qualityLab = el('div', 'lab');
  const qualityOverride = el('span', 'ep-override-tag', '');
  qualityOverride.hidden = true;
  qualityLab.append(el('b', '', '品质'), qualityOverride);
  const qualitySeg = seg(QUALITIES, quality, (v) => {
    quality = v;
    saveExportQuality(v);
  });
  qualityRow.append(qualityLab, qualitySeg);

  let hfRow: HTMLElement | null = null;
  if (hasDiptych) {
    hfRow = el('div', 'frow');
    hfRow.dataset.role = 'halfframe-row';
    const hfLab = el('div', 'lab');
    hfLab.append(el('b', '', '半格'));
    hfRow.append(
      hfLab,
      seg(HALFFRAME_MODES, halfframe, (v) => {
        halfframe = v;
        saveExportHalfframe(v);
        paintSize();
      }),
      el('p', 'hf-note', PAIR_EXPORT_NOTE),
    );
  }

  const canHdr = hdrAvailable(photos);
  let hdrOn = canHdr && loadExportHdr();
  const hdrRow = el('div', 'frow');
  const hdr = el('div', 'hdrrow');
  const hdrText = el('div', 'tx');
  hdrText.append(el('b', '', 'HDR'), el('small', '', canHdr ? hdrLine() : HDR_NO_RAW));
  const sw = document.createElement('input');
  sw.type = 'checkbox';
  sw.className = 'switch';
  sw.disabled = !canHdr;
  sw.checked = hdrOn;
  sw.setAttribute('role', 'switch');
  sw.setAttribute('aria-label', 'HDR');
  hdr.append(hdrText, sw);
  hdrRow.append(hdr);

  const mix = hdrMixLine(photos);
  const mixBox = mix ? el('div', 'bn grey hdrmix') : null;
  if (mixBox && mix) {
    mixBox.dataset.state = 'hdr-mix';
    const ic = el('span', 'dim');
    ic.append(exportIco(EXPORT_ICON.info, 'md'));
    mixBox.append(ic, el('div', 'tx dim', mix));
    mixBox.hidden = !hdrOn;
    hdrRow.append(mixBox);
  }
  const frameBox = el('div', 'bn grey hdrmix');
  frameBox.dataset.state = 'hdr-frame';
  const frameIc = el('span', 'dim');
  frameIc.append(exportIco(EXPORT_ICON.alert, 'md'));
  const frameTx = el('div', 'tx dim', '');
  frameBox.append(frameIc, frameTx);
  hdrRow.append(frameBox);

  const syncHdrWarnings = () => {
    if (mixBox) mixBox.hidden = !hdrOn;
    const effPhotos = activePreset ? photos.map((p) => ({ dng: p.dng, border: activePreset?.border ?? null })) : photos;
    const warn = hdrFrameLine(effPhotos);
    frameTx.textContent = warn ?? '';
    frameBox.hidden = !hdrOn || !warn;
  };
  syncHdrWarnings();
  sw.addEventListener('change', () => {
    if (!canHdr) return;
    hdrOn = sw.checked;
    saveExportHdr(hdrOn);
    syncHdrWarnings();
  });
  const offHdr = watchExportHdr(() => {
    if (!active || !canHdr) return;
    hdrOn = loadExportHdr();
    sw.checked = hdrOn;
    syncHdrWarnings();
  });

  const form = el('div');
  form.style.marginTop = '10px';
  form.append(sizeRow, qualityRow);
  if (hfRow) form.append(hfRow);
  form.append(hdrRow);
  if (!host.book().dat) {
    const guide = el('p', 'guide', NO_DAT_GUIDE);
    guide.dataset.state = 'no-dat-guide';
    form.append(guide);
  }

  let sizeReqGen = 0;
  const refreshSizes = () => {
    if (n !== 1) return;
    const gen = ++sizeReqGen;
    const photo = photos[0];
    const snapPreset = cloneExportPreset(activePreset);
    sized = null;
    sizeLine.textContent = SIZE_PENDING;
    void (async () => {
      const lutBook = host.lutBook?.();
      const book = host.book();
      await logoStore.ensureLoaded();
      if (!active || !sheet.isConnected || gen !== sizeReqGen) return;
      const baseReq = host.requestPhoto(photo, lutBook, book);
      const resolved = resolvePresetForPhoto(baseReq, snapPreset, { size: 'original', quality: 'high' }, logoStore);
      const fontKeys = fontsNeeded(resolved.photo.border, resolved.photo.stamp);
      const [fonts] = await Promise.all([
        fontKeys.length ? ensureFontPack(fontKeys) : Promise.resolve({ fontIndex: '', fontPack: null }),
        ensureCameraRecipe(photo, book, { checkMissingDat: true }),
      ]);
      if (!active || !sheet.isConnected || gen !== sizeReqGen) return;
      const freshBase = host.requestPhoto(photo, lutBook, book);
      const fresh = resolvePresetForPhoto(freshBase, snapPreset, { size: 'original', quality: 'high' }, logoStore);
      const req = buildRequest(fresh.photo, host.cardsFor(book, photo), { size: 'original', quality: 'high' }, __GXR_BUILD__);
      const isLogLut = Boolean(fresh.photo.lutInputSpace && !isDisplaySpace(fresh.photo.lutInputSpace));
      const isLocalRecipe = (req.side.recipe as { kind?: unknown } | undefined)?.kind === 'local';
      const useJpg = photo.jpg !== null && !isLogLut && (!req.side.recipe || photo.dng === null || (!isLocalRecipe && !book.pack));
      const reply = await host.core.sizes({
        dng: photo.dng,
        jpg: photo.jpg,
        side: req.side,
        layout: req.layout,
        useJpg,
        stem: photo.stem,
        mtimeMs: req.mtimeMs,
        tzOffsetMin: req.tzOffsetMin,
        fontIndex: fonts.fontIndex,
        fontPack: fonts.fontPack,
      });
      if (host.isBatchClosed()) host.core.release();
      if (!active || !sheet.isConnected || gen !== sizeReqGen) return;
      if (!reply.ok || !reply.json) {
        sizeLine.textContent = SIZE_FAILED;
        return;
      }
      sized = JSON.parse(reply.json) as typeof sized;
      paintSize();
    })().catch(() => {
      if (active && sheet.isConnected && gen === sizeReqGen) sizeLine.textContent = SIZE_FAILED;
    });
  };

  const matchSizeTier = (s: ExportSize): SizeTier | null => {
    if (s === 'original') return 'original';
    const edge = resolveLongEdge(s);
    if (edge === SIZE_TIERS.large) return 'large';
    if (edge === SIZE_TIERS.medium) return 'medium';
    if (edge === SIZE_TIERS.small) return 'small';
    return null;
  };
  const matchQualityTier = (q: ExportPreset['quality']): QualityTier | null => {
    if (q === 'high' || q === 'medium' || q === 'low') return q;
    const n = resolveQuality(q);
    if (n === 92) return 'high';
    if (n === 85) return 'medium';
    if (n === 75) return 'low';
    return null;
  };

  const syncPresetControls = () => {
    const locked = activePreset !== null;
    const shownSize = activePreset ? matchSizeTier(activePreset.size) : size;
    const shownQuality = activePreset ? matchQualityTier(activePreset.quality) : quality;
    sizeRow.dataset.presetLocked = locked ? '1' : '0';
    qualityRow.dataset.presetLocked = locked ? '1' : '0';
    for (const btn of sizeSeg.querySelectorAll<HTMLButtonElement>('button')) {
      btn.disabled = locked;
      btn.classList.toggle('on', shownSize !== null && btn.dataset.value === shownSize);
    }
    for (const btn of qualitySeg.querySelectorAll<HTMLButtonElement>('button')) {
      btn.disabled = locked;
      btn.classList.toggle('on', shownQuality !== null && btn.dataset.value === shownQuality);
    }
    if (activePreset) {
      qualityOverride.textContent = `样式定：品质 ${resolveQuality(activePreset.quality)}`;
      qualityOverride.hidden = false;
    } else {
      qualityOverride.textContent = '';
      qualityOverride.hidden = true;
    }
    syncHdrWarnings();
  };

  const presetSec = mountPresetSheetSection({
    shell: host.shell,
    photos,
    currentSize: () => size,
    currentQuality: () => quality,
    onChange: (next) => {
      activePreset = next;
      syncPresetControls();
      refreshSizes();
    },
  });
  syncPresetControls();

  const go = button('btn primary lg block go', '');
  go.append(exportIco(isComputer() ? EXPORT_ICON.download : EXPORT_ICON.export, 'md'), document.createTextNode(saveWord()));
  go.addEventListener('click', () => {
    const snapPreset = cloneExportPreset(getActiveExportPreset());
    const presetFp = presetFingerprint(snapPreset);
    host.onClose();
    opts.onStart?.();
    host.onStart(photos, {
      size: snapPreset ? snapPreset.size : size,
      quality: snapPreset ? snapPreset.quality : quality,
      hdr: hdrOn,
      halfframe: hasDiptych ? halfframe : 'diptych',
      preset: snapPreset,
      presetFp,
    });
  });
  const foot = el('p', 'foot', isComputer() ? FOOT_COMPUTER : '「存到相册」每次都按这里的设置做。做好后点「存进相册」，在系统面板里点「存储图像」。');
  if (isIpadPopover) {
    sheet.append(el('i', 'arrow up'), head, el('p', 'lead', isComputer() ? FOOT_COMPUTER : `「${saveWord()}」每次都按这里的设置做。`), presetSec.el, form, go);
  } else {
    sheet.append(el('div', 'grab'), head, el('p', 'lead', timeRange(photos)), presetSec.el, form, go, foot);
  }
  host.shell.append(scrim, sheet);
  // 换照片、退出编辑器或清空时（cancelHostSheets）一并关掉：选项面板永远只对着当前这张。
  const unregister = registerSheet(host.shell, () => host.onClose());

  if (n === 1) {
    refreshSizes();
  } else {
    const warmFonts = [
      ...new Set(
        photos.flatMap((p) => {
          const b = activePreset ? activePreset.border : p.border;
          const s = activePreset ? { ...p.stamp, enabled: activePreset.stamp.enabled, font: activePreset.stamp.font } : p.stamp;
          return fontsNeeded(b, s);
        }),
      ),
    ];
    void logoStore.ensureLoaded();
    void ensureCameraRecipes(photos, host.book(), { checkMissingDat: true });
    if (warmFonts.length) void ensureFontPack(warmFonts).catch(() => undefined);
  }

  return {
    nodes: [scrim, sheet],
    cleanup: () => {
      active = false;
      unregister();
      offHdr();
      presetSec.destroy();
    },
  };
}
