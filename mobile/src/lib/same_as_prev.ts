// 「同上一张」与快捷复制/粘贴的纯判定与摘要辅助（不碰 DOM、WASM 或 model.ts，Node 测试直接跑）。
// 资格条件：
// 1. 当前照片位于同一时间分组内且存在紧邻的上一张（index > 0）；
// 2. 当前照片尚未被编辑（rev === 0）；
// 3. 上一张存在非裁剪/非几何的已编辑组（recipe / adjust / frame / stamp）；
// 4. 经 paste.ts planOne 预检后，至少有一组能真正套用到当前照片（如 JPG-only 或镜头不匹配时跳过配方，仍保留调整/边框/时间戳）。

import type { TimeGroup } from './group';
import { copyFrom, groupsPresent, planOne, type Clip, type Editable, type Env, type Target } from './paste';
import type { GroupId } from './paste_text';

/** 「同上一张」与 ⌘C 默认带上的非裁剪组顺序（永远不包含 geometry 与 crop）。 */
export const NON_CROP_GROUPS: readonly GroupId[] = ['recipe', 'adjust', 'frame', 'stamp', 'creative'];

const NON_CROP_SET: ReadonlySet<GroupId> = new Set(NON_CROP_GROUPS);

/** 这张照片上已设置的非裁剪/非几何编辑组（按固定顺序，不含 crop / geometry）。 */
export function nonCropGroupsPresent(photo: Editable): GroupId[] {
  return groupsPresent(photo).filter((group) => NON_CROP_SET.has(group));
}

/** 在当前可见的时间分组里找同一组紧邻的上一张 id；组内第一张或找不到时返回 null。 */
export function prevIdInSameGroup(groups: readonly Pick<TimeGroup, 'ids'>[], photoId: string): string | null {
  for (const group of groups) {
    const idx = group.ids.indexOf(photoId);
    if (idx < 0) continue;
    return idx > 0 ? group.ids[idx - 1] : null;
  }
  return null;
}

export interface SameAsPrevPlan {
  prevId: string;
  prevStem: string;
  /** 只包含当前照片真正能套用上的非裁剪组。 */
  clip: Clip;
  applicableGroups: GroupId[];
  skippedGroups: GroupId[];
}

export interface SameAsPrevInput {
  groups: readonly Pick<TimeGroup, 'ids'>[];
  current: Target;
  prevById: (id: string) => { photo: Editable; stem: string } | null | undefined;
  env: Env;
}

/** 判定当前照片是否可显示「同上一张」，并给出已过滤跳过项的可套用计划。 */
export function evaluateSameAsPrev(input: SameAsPrevInput): SameAsPrevPlan | null {
  if (input.current.photo.rev !== 0) return null;
  const prevId = prevIdInSameGroup(input.groups, input.current.photo.id);
  if (!prevId) return null;
  const prev = input.prevById(prevId);
  if (!prev) return null;
  const candidate = nonCropGroupsPresent(prev.photo);
  if (!candidate.length) return null;
  const full = copyFrom(prev.photo, prev.stem, candidate);
  if (!full.clip) return null;
  const { outcome } = planOne(input.current, full.clip, full.clip.groups, input.env);
  if (!outcome.applied.length) return null;
  const finalCopy =
    outcome.applied.length === full.clip.groups.length
      ? full
      : copyFrom(prev.photo, prev.stem, outcome.applied);
  if (!finalCopy.clip) return null;
  const appliedSet = new Set(outcome.applied);
  const skippedGroups = full.clip.groups.filter((group) => !appliedSet.has(group));
  return {
    prevId,
    prevStem: prev.stem,
    clip: finalCopy.clip,
    applicableGroups: outcome.applied,
    skippedGroups,
  };
}

function groupLabels(clip: Pick<Clip, 'recipe' | 'lut'>, group: GroupId): string[] {
  if (group === 'recipe') {
    if (clip.recipe && clip.lut) return ['配方', 'LUT'];
    if (clip.lut) return ['LUT'];
    return ['配方'];
  }
  if (group === 'adjust') return ['调整'];
  if (group === 'geometry') return ['几何'];
  if (group === 'crop') return ['裁剪'];
  if (group === 'frame') return ['边框'];
  if (group === 'creative') return ['创意效果'];
  return ['时间戳'];
}

/** 浮动撤销条里的简明项目串，例如「配方和调整」「配方、LUT 和调整」「配方、调整和边框」。 */
export function appliedItemsText(clip: Pick<Clip, 'recipe' | 'lut'>, groups: readonly GroupId[]): string {
  const names = groups.flatMap((group) => groupLabels(clip, group));
  if (names.length <= 1) return names.join('');
  const head = names.slice(0, -1).join('、');
  const tail = names[names.length - 1];
  const joiner = /[A-Za-z0-9]$/.test(head) ? ' 和' : /^[A-Za-z0-9]/.test(tail) ? '和 ' : '和';
  return `${head}${joiner}${tail}`;
}

/** 电脑舞台右键菜单的视口夹紧坐标：右/下放不下时优先翻向另一侧，最终严格留在安全边距内。 */
export function clampMenuPosition(
  x: number,
  y: number,
  menuWidth: number,
  menuHeight: number,
  viewportWidth: number,
  viewportHeight: number,
  margin = 8,
): { left: number; top: number } {
  const maxLeft = Math.max(margin, viewportWidth - menuWidth - margin);
  const maxTop = Math.max(margin, viewportHeight - menuHeight - margin);
  let left = x;
  if (left + menuWidth > viewportWidth - margin && x - menuWidth >= margin) {
    left = x - menuWidth;
  }
  let top = y;
  if (top + menuHeight > viewportHeight - margin && y - menuHeight >= margin) {
    top = y - menuHeight;
  }
  return {
    left: Math.round(Math.max(margin, Math.min(maxLeft, left))),
    top: Math.round(Math.max(margin, Math.min(maxTop, top))),
  };
}
