// 会话级挑片筛选、挑片模式、联合视图（格式 × 挑片）与单张导入直进大图状态机。
// 网格、编辑器胶片条、顶栏「第几张 / 共几张」与左右切换共用同一份筛选状态。

import {
  filterByPick,
  hasAnyPick,
  normalizePick,
  pickCounts,
  shouldAutoOpenSingle,
  type PickCounts,
  type PickFilter,
  type PickStatus,
} from '../lib/cull';
import { markDraftTouched, restorableDraftCount, scheduleDraftSave } from './draft_bar';
import { formatView, setFormatFilter, type FilterPhoto, type FormatFilter, type FormatView } from './grid_filter';
import { sheetOpen } from './keys';
import { openable, type Photo } from './model';

let chosenPick: PickFilter = 'all';
let chosenPickSession = -1;
let cullActive = false;
let cullSession = -1;
let rejectHintSession = -1;

let armedSingle: { session: number; id: string } | null = null;

const listeners = new Set<() => void>();

export function onCullChange(fn: () => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

function emit(): void {
  for (const fn of [...listeners]) {
    try {
      fn();
    } catch {
      /* 单个订阅方异常不阻断其余视图同步。 */
    }
  }
}

function syncSession(session: number): void {
  if (chosenPickSession !== session) {
    chosenPick = 'all';
    chosenPickSession = session;
  }
  if (cullSession !== session) {
    cullActive = false;
    cullSession = session;
  }
}

export function getPickFilter(session: number): PickFilter {
  syncSession(session);
  return chosenPick;
}

export function setPickFilter(filter: PickFilter, session: number): void {
  syncSession(session);
  if (chosenPick === filter) return;
  chosenPick = filter;
  emit();
}

export function setFormatFilterAndNotify(filter: FormatFilter, session: number): void {
  setFormatFilter(filter, session);
  emit();
}

export function isCullMode(session: number): boolean {
  syncSession(session);
  return cullActive;
}

export function setCullMode(on: boolean, session: number): void {
  syncSession(session);
  if (cullActive === on) return;
  cullActive = on;
  emit();
}

/** 仅用于本次会话首次标淘汰时给出不删卡提示。 */
export function consumeRejectHint(session: number): boolean {
  if (rejectHintSession === session) return false;
  rejectHintSession = session;
  return true;
}

/** 更新单张照片的挑片标记（不改 photo.rev，不触发像素重烘、不清「已导出」角标）。 */
export function setPhotoPick(photo: Photo, status: PickStatus): boolean {
  const next = normalizePick(status);
  const prev = normalizePick(photo.pick);
  if (prev === next) return false;
  photo.pick = next;
  markDraftTouched(photo);
  scheduleDraftSave();
  emit();
  return true;
}

/** 批量更新多张照片的挑片标记。 */
export function setPhotosPick(photos: readonly Photo[], status: PickStatus): number {
  const next = normalizePick(status);
  let changed = 0;
  for (const photo of photos) {
    if (normalizePick(photo.pick) === next) continue;
    photo.pick = next;
    markDraftTouched(photo);
    changed += 1;
  }
  if (changed > 0) {
    scheduleDraftSave();
    emit();
  }
  return changed;
}

export interface CombinedView<T> {
  fmt: FormatView<T>;
  pickFilter: PickFilter;
  picks: PickCounts;
  totalPicks: PickCounts;
  cullMode: boolean;
  showPickBar: boolean;
  visible: T[];
  sig: string;
}

/** 先按格式筛选（全部/DNG/JPG），再按挑片状态筛选（全部/保留/未标/淘汰）。 */
export function combinedView<T extends FilterPhoto & { pick?: PickStatus }>(
  photos: readonly T[],
  session: number,
): CombinedView<T> {
  syncSession(session);
  const fmt = formatView(photos, session);
  const totalPicks = pickCounts(photos);
  const picks = pickCounts(fmt.visible);
  const showPickBar = hasAnyPick(totalPicks) || cullActive;
  if (!showPickBar && chosenPick !== 'all') {
    chosenPick = 'all';
  }
  const pickFilter = chosenPick;
  const visible = filterByPick(fmt.visible, pickFilter);
  const sig = `${fmt.filter}:${fmt.counts.dng}:${fmt.counts.jpg}|${pickFilter}:${totalPicks.keep}:${totalPicks.reject}:${cullActive ? 1 : 0}`;
  return { fmt, pickFilter, picks, totalPicks, cullMode: cullActive, showPickBar, visible, sig };
}

/** 空开始页单次选入 1 张照片时挂起一次性自动进大图。 */
export function armSingleAutoOpen(session: number, id: string): void {
  armedSingle = { session, id };
}

/** 用户手动切屏、点选、加选第二张、清空或配方文件报错时立即取消自动进大图。 */
export function cancelSingleAutoOpen(): void {
  armedSingle = null;
}

export function tryAutoOpenSingle(ctx: {
  session: number;
  screen: string;
  photos: readonly Photo[];
  waiting: number;
  datBusy: boolean;
  datError: boolean;
  open: (id: string) => void;
}): void {
  if (!armedSingle) return;
  const target = ctx.photos.find((p) => p.id === armedSingle?.id);
  const readyAndOpenable = Boolean(target && target.status === 'ready' && openable(target));
  const decision = shouldAutoOpenSingle({
    armed: true,
    sameSession: armedSingle.session === ctx.session,
    onGrid: ctx.screen === 'grid',
    totalPhotos: ctx.photos.length,
    waiting: ctx.waiting,
    readyAndOpenable,
    datBusy: ctx.datBusy,
    datError: ctx.datError,
    restorableDrafts: readyAndOpenable && target ? restorableDraftCount([target]) : 0,
    sheetOpen: sheetOpen(),
  });
  if (decision === 'wait') return;
  const id = armedSingle.id;
  armedSingle = null;
  if (decision === 'open' && target) {
    ctx.open(id);
  }
}

export function resetCullSession(session: number): void {
  chosenPick = 'all';
  chosenPickSession = session;
  cullActive = false;
  cullSession = session;
  armedSingle = null;
}
