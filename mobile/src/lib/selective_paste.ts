// 网格选择性粘贴与快捷粘贴的纯逻辑辅助（不碰 DOM/WASM，Node 单元测试可直接导入）。

import { GROUPS_KEY, PASTE_GROUPS, type GroupId } from './paste_text';

/** 直接跳过二次确认框的目标张数上限（且不能包含 geometry 或 crop）。 */
export const DIRECT_PASTE_MAX = 20;

const NON_CROP_SET: ReadonlySet<GroupId> = new Set(['recipe', 'adjust', 'frame', 'stamp', 'creative']);
const CANONICAL_ORDER: readonly GroupId[] = PASTE_GROUPS.map((g) => g[0]);

interface StoreLike {
  getItem(key: string): string | null;
}

function defaultStore(): StoreLike | null {
  try {
    return (globalThis as { localStorage?: StoreLike }).localStorage ?? null;
  } catch {
    return null;
  }
}

/** 按六组标准顺序去重排列。 */
export function orderGroups(groups: Iterable<GroupId>): GroupId[] {
  const set = new Set(groups);
  return CANONICAL_ORDER.filter((id) => set.has(id));
}

/** 用户是否在本机显式保存过粘贴勾选偏好（区分从未设置时的桌面默认 ['recipe', 'adjust']）。 */
export function hasSavedGroupChoice(from: StoreLike | null = defaultStore()): boolean {
  try {
    const raw = from?.getItem(GROUPS_KEY);
    if (!raw) return false;
    return Array.isArray(JSON.parse(raw));
  } catch {
    return false;
  }
}

function fallbackClipGroups(clipGroups: readonly GroupId[]): GroupId[] {
  const ordered = orderGroups(clipGroups);
  const nonCrop = ordered.filter((g) => NON_CROP_SET.has(g));
  return nonCrop.length ? nonCrop : ordered;
}

/**
 * 解析「粘贴调整」或「选择性粘贴」初始应勾选的组：
 * - 用户显式保存过偏好：取 saved ∩ clipGroups；若交集为空则回退到 clipGroups 中的非裁剪组（全为裁剪/几何时全选），
 *   避免只加了边框或只裁了图的照片直接粘贴时静默失效。
 * - 从未保存过偏好：默认勾选 clipGroups 中全部非裁剪组（含边框与时间戳），与所见即所得直觉一致。
 */
export function resolveQuickPasteGroups(
  clipGroups: readonly GroupId[],
  remembered: readonly GroupId[],
  hasSaved: boolean,
): GroupId[] {
  const orderedClip = orderGroups(clipGroups);
  if (!orderedClip.length) return [];
  if (hasSaved) {
    const savedSet = new Set(remembered);
    const inter = orderedClip.filter((g) => savedSet.has(g));
    if (inter.length) return inter;
  }
  return fallbackClipGroups(orderedClip);
}

/**
 * 合并记住的勾选偏好：仅更新本次剪贴板实际包含的组，保留未出现在剪贴板中的历史勾选
 * （例如在纯 JPG 上取消勾选边框，不会抹掉下次给 DNG 用的配方勾选）。
 */
export function mergeRememberedGroups(
  previous: readonly GroupId[],
  clipGroups: readonly GroupId[],
  checkedInClip: readonly GroupId[],
): GroupId[] {
  const clipSet = new Set(clipGroups);
  const checkedSet = new Set(checkedInClip);
  const next = new Set<GroupId>();
  for (const id of CANONICAL_ORDER) {
    if (clipSet.has(id)) {
      if (checkedSet.has(id)) next.add(id);
    } else if (previous.includes(id)) {
      next.add(id);
    }
  }
  return orderGroups(next);
}

/** 小批量（<= 20 张）且不含几何/裁剪时直接套用并靠底栏「撤销」与 Cmd/Ctrl+Z 兜底。 */
export function shouldSkipConfirm(targetCount: number, groups: readonly GroupId[]): boolean {
  return (
    targetCount > 0 &&
    targetCount <= DIRECT_PASTE_MAX &&
    !groups.includes('crop') &&
    !groups.includes('geometry')
  );
}

/**
 * 右键或长按某张格子时的目标范围：
 * - 若当前处于多选且该格子已在选区内，作用于整个选区（按可见网格顺序）；
 * - 否则仅作用于被点击的这一张。
 */
export function resolveGridActionTargets(
  clickedId: string,
  selecting: boolean,
  selected: ReadonlySet<string>,
  visibleOrder: readonly string[],
): string[] {
  if (selecting && selected.size > 0 && selected.has(clickedId)) {
    const picked = visibleOrder.filter((id) => selected.has(id));
    if (picked.length) return picked;
  }
  return [clickedId];
}
