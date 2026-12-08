// 挑片标记与筛选纯逻辑（不碰 DOM / WASM，Node 单元测试可直接导入）。
// 二态主动操作（保留 keep / 淘汰 reject）加默认待定（null）；仅用于本次 Studio 筛选与导出，绝不修改存储卡文件。

export type PickStatus = 'keep' | 'reject' | null;
export type PickFilter = 'all' | 'keep' | 'unpicked' | 'reject';

export interface PickCounts {
  all: number;
  keep: number;
  unpicked: number;
  reject: number;
}

export const PICK_FILTERS: readonly PickFilter[] = ['all', 'unpicked', 'keep', 'reject'];

export const PICK_FILTER_TEXT: Readonly<Record<PickFilter, string>> = {
  all: '全部',
  unpicked: '未选',
  keep: '保留',
  reject: '排除',
};

export const PICK_FILTER_SHORT: Readonly<Record<PickFilter, string>> = {
  all: '全部',
  unpicked: '未',
  keep: '留',
  reject: '排',
};

export const CULL_LOCAL_NOTE = '仅用于本次 Studio 筛选与导出，不会修改或删除存储卡文件。';
export const REJECT_HINT_TOAST = '已标为排除，仅用于本次筛选，不会删除存储卡文件';

/** 归一化外部或草稿里的挑片状态，非法值一律归为待定 null。 */
export function normalizePick(raw: unknown): PickStatus {
  return raw === 'keep' || raw === 'reject' ? raw : null;
}

/** 再次点击同一状态取消回到待定（null），点击另一状态直接切换。 */
export function togglePick(current: PickStatus | undefined, want: 'keep' | 'reject'): PickStatus {
  const cur = normalizePick(current);
  return cur === want ? null : want;
}

export function pickCounts(photos: readonly { pick?: PickStatus }[]): PickCounts {
  let keep = 0;
  let reject = 0;
  for (const photo of photos) {
    if (photo.pick === 'keep') keep += 1;
    else if (photo.pick === 'reject') reject += 1;
  }
  const all = photos.length;
  return { all, keep, unpicked: all - keep - reject, reject };
}

export function hasAnyPick(counts: PickCounts): boolean {
  return counts.keep > 0 || counts.reject > 0;
}

export function filterByPick<T extends { pick?: PickStatus }>(photos: readonly T[], filter: PickFilter): T[] {
  if (filter === 'all') return [...photos];
  if (filter === 'keep') return photos.filter((photo) => photo.pick === 'keep');
  if (filter === 'reject') return photos.filter((photo) => photo.pick === 'reject');
  return photos.filter((photo) => !photo.pick);
}

/** 点「开始挑片」时的落点：优先第一张未标照片，全部标过则从第一张开始。 */
export function firstCullPhotoId<T extends { id: string; pick?: PickStatus }>(openablePhotos: readonly T[]): string | null {
  if (!openablePhotos.length) return null;
  const unpicked = openablePhotos.find((photo) => !photo.pick);
  return (unpicked ?? openablePhotos[0]).id;
}

/**
 * 标记当前照片后的下一张目标：
 * - 若当前照片掉出筛选（如在「未标」筛选下刚标完保留/淘汰）：跳到原列表中紧跟其后且仍在筛选里的第一张，没有则往前找最近一张；
 * - 若仍在筛选里且 autoAdvance（挑片模式）：跳到下一张，已在末尾时回绕找第一张未标（不含自己），都没有则返回 null；
 * - 其余情况留在当前张（返回 null）。
 */
export function nextAfterPick<T extends { id: string; pick?: PickStatus }>(
  beforeVisible: readonly T[],
  afterVisible: readonly T[],
  currentId: string,
  autoAdvance: boolean,
): string | null {
  if (!afterVisible.length) return null;
  const afterIdx = afterVisible.findIndex((photo) => photo.id === currentId);
  if (afterIdx < 0) {
    const afterSet = new Set(afterVisible.map((photo) => photo.id));
    const prevIdx = beforeVisible.findIndex((photo) => photo.id === currentId);
    if (prevIdx >= 0) {
      for (let i = prevIdx + 1; i < beforeVisible.length; i += 1) {
        if (afterSet.has(beforeVisible[i].id)) return beforeVisible[i].id;
      }
      for (let i = prevIdx - 1; i >= 0; i -= 1) {
        if (afterSet.has(beforeVisible[i].id)) return beforeVisible[i].id;
      }
    }
    return afterVisible[0].id;
  }
  if (!autoAdvance) return null;
  if (afterIdx + 1 < afterVisible.length) return afterVisible[afterIdx + 1].id;
  const remainingUnpicked = afterVisible.find((photo) => photo.id !== currentId && !photo.pick);
  return remainingUnpicked ? remainingUnpicked.id : null;
}

/** 提取标记为「保留」的照片 ID 列表（保持输入顺序）。 */
export function keepPhotoIds<T extends { id: string; pick?: PickStatus }>(photos: readonly T[]): string[] {
  return photos.filter((photo) => photo.pick === 'keep').map((photo) => photo.id);
}

/** 网格挑片栏汇总：严格以当前格式筛选（fmtVisible）与联合视图（combinedVisible）为准，避免跨格式导出或文案错位。 */
export function cullBarSummary<T extends { id: string; pick?: PickStatus }>(
  fmtVisible: readonly T[],
  combinedVisible: readonly T[],
  isOpenable: (photo: T) => boolean,
): { keepIds: string[]; canCull: boolean; resume: boolean; pool: T[]; usedFallback: boolean } {
  const openFmt = fmtVisible.filter(isOpenable);
  const openVis = combinedVisible.filter(isOpenable);
  const usedFallback = openVis.length === 0;
  const pool = usedFallback ? openFmt : openVis;
  const fmtCounts = pickCounts(openFmt);
  const poolCounts = pickCounts(pool);
  return {
    keepIds: keepPhotoIds(openFmt),
    canCull: openFmt.length >= 2,
    resume: fmtCounts.keep + fmtCounts.reject > 0 && poolCounts.unpicked > 0,
    pool,
    usedFallback,
  };
}

export interface SingleOpenInput {
  armed: boolean;
  sameSession: boolean;
  onGrid: boolean;
  totalPhotos: number;
  waiting: number;
  readyAndOpenable: boolean;
  datBusy: boolean;
  datError: boolean;
  restorableDrafts: number;
  sheetOpen: boolean;
}

/** 仅当从空开始页单次导入 1 张就绪照片、无配方文件报错/读取中、无待恢复草稿且无弹窗时直进大图。 */
export function shouldAutoOpenSingle(input: SingleOpenInput): 'open' | 'wait' | 'cancel' {
  if (!input.armed || !input.sameSession) return 'cancel';
  if (input.totalPhotos !== 1 || input.datError || input.sheetOpen) return 'cancel';
  if (!input.onGrid) return 'cancel';
  if (input.waiting > 0 || input.datBusy || !input.readyAndOpenable) return 'wait';
  if (input.restorableDrafts > 0) return 'cancel';
  return 'open';
}
