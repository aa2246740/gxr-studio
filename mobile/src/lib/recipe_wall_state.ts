// 配方墙纯状态辅助：可用门禁、非空分类胶囊顺序、基色提示判定、卡片画幅比例。不碰 DOM 与 WASM，供界面与单测共用。

import type { Shelf, Shelves } from './recipes.ts';

export interface WallShelfOption {
  id: Shelf;
  label: string;
  count: number;
}

export interface RecipeWallAvailability {
  raw: boolean;
  diptych?: boolean;
  dat: boolean;
  gpu: boolean;
  calibrated: boolean;
  list: Shelves | null;
  recipeSub: 'recipe' | 'lut';
}

export interface WallVisualEditCheck {
  lut: string | null;
  hasCurve: boolean;
  knobs: Record<string, number>;
  hasCreative?: boolean;
}

const MIN_CARD_ASPECT = 2 / 3;
const MAX_CARD_ASPECT = 3 / 2;
const DEFAULT_CARD_ASPECT = 3 / 2;

/**
 * 诚实预览门禁：仅 RAW 照片、非半格双联、已加载可用 DAT、GPU 可用、当前单元已校准且处于「配方」子模式时才允许打开配方墙。
 */
export function canOpenRecipeWall(input: RecipeWallAvailability): boolean {
  if (input.recipeSub !== 'recipe') return false;
  if (!input.raw || input.diptych || !input.dat || !input.gpu || !input.calibrated || !input.list) return false;
  return (
    input.list.builtin.some((card) => card.controls.length > 0) ||
    input.list.looks.some((card) => card.controls.length > 0) ||
    input.list.users.some((card) => card.controls.length > 0)
  );
}

/**
 * 复用 recipes.ts 的四组分类（全部 / 内置 / Looks / 自定义），自动省略数量为 0 的子分类。
 */
export function wallShelves(list: Shelves): WallShelfOption[] {
  const builtinCount = list.builtin.length;
  const looksCount = list.looks.length;
  const mineCount = list.users.length;
  const total = builtinCount + looksCount + mineCount;
  if (total === 0) return [];
  const out: WallShelfOption[] = [{ id: 'all', label: '全部', count: total }];
  if (builtinCount > 0) out.push({ id: 'builtin', label: '内置', count: builtinCount });
  if (looksCount > 0) out.push({ id: 'looks', label: 'Looks', count: looksCount });
  if (mineCount > 0) out.push({ id: 'mine', label: '自定义', count: mineCount });
  return out;
}

/** 优先沿用外部筛选分类；若该分类为空则回退至「全部」。 */
export function initialWallShelf(list: Shelves, preferred: Shelf): Shelf {
  const options = wallShelves(list);
  return options.some((item) => item.id === preferred) ? preferred : 'all';
}

/** `renderCardThumb` 仅展示配方基色（含裁剪几何）而不叠加 LUT / 创意 / 曲线 / 调整；存在这些编辑时诚实显示柔和提示。 */
export function hasNonRecipeVisualEdits(input: WallVisualEditCheck): boolean {
  if (input.lut !== null || input.hasCurve || input.hasCreative) return true;
  return Object.values(input.knobs).some((value) => value !== 0);
}

/** 按照片转正尺寸或缩略图比例给出卡片画幅，夹在 [2/3, 3/2] 内避免极端纵横比破坏网格。 */
export function wallCardAspect(
  frame: { width: number; height: number } | null | undefined,
  bitmap: { width: number; height: number } | null | undefined,
): number {
  const src = frame && frame.width > 0 && frame.height > 0 ? frame : bitmap && bitmap.width > 0 && bitmap.height > 0 ? bitmap : null;
  if (!src) return DEFAULT_CARD_ASPECT;
  const ratio = src.width / src.height;
  if (!Number.isFinite(ratio) || ratio <= 0) return DEFAULT_CARD_ASPECT;
  return Math.max(MIN_CARD_ASPECT, Math.min(MAX_CARD_ASPECT, ratio));
}

/** 判断点击的墙内卡片是否即为当前已激活配方（点击已激活卡仅关墙，不递增 photo.rev、不压撤销栈）。 */
export function isWallCardActive(activeCardId: string | null, cardId: string): boolean {
  return activeCardId !== null && activeCardId === cardId;
}
