// 配方视图（recipe_view.ts）的两块独立代码，原样从 recipe_view.ts、recipe_band.ts 挪过来，免得两个文件超过 800 行。

import type { Geometry } from '../../../frontend/src/index';
import type { Unit } from '../lib/calib';
import type { AdoptedSelection, CameraRecipeError, Shelves } from '../lib/recipes';
import type { UnitState } from './book';

export interface StageHooks {
  /** 照片现在是显卡上的 RAW、显卡上的相机 JPG，还是静态图。 */
  mode(): 'raw' | 'jpg' | 'still';
  /** 换成这张烘焙表，并写舞台上的标签。 */
  look(key: string, label: string): void;
  dragging(): boolean;
  /** 「配方」页现在开着没有。 */
  recipeTab(): boolean;
  /** 几何与裁切框（给配方卡小图裁剪预览）。 */
  geometry(): Promise<{ geometry: Geometry; cropped: boolean }>;
  /** 点带首「LUT」切到 LUT 子视图。 */
  openLut?(): void;
  /** 当前照片是否选中了 LUT（控制「LUT」键蓝点）。 */
  lutActive?(): boolean;
  /** 配方微调拖动时的数值胶囊。 */
  onScrub?(text: string | null): void;
  /** 配方改动后刷新底栏圆点。 */
  onEditedChanged?(): void;
}

export interface Scene {
  raw: boolean;
  gpu: boolean;
  dat: boolean;
  photoUnit: Unit | null;
  unit: Unit;
  iso: number | null;
  state: UnitState;
  list: Shelves | null;
  generation: number | null;
  adopted: AdoptedSelection | null;
  camError: CameraRecipeError | null;
}

export function centerStripCard(strip: HTMLElement, cardId: string): boolean {
  if (!strip.isConnected || strip.clientWidth <= 0) return false;
  const active = strip.querySelector<HTMLElement>('.rc.on');
  if (!active || active.dataset.card !== cardId) return false;
  const sr = strip.getBoundingClientRect();
  const cr = active.getBoundingClientRect();
  let targetLeft = strip.scrollLeft + (cr.left - sr.left) + cr.width / 2 - sr.width / 2;
  const usable = (el: Element | null): HTMLElement | null =>
    el instanceof HTMLElement && el.classList.contains('rc') && !el.classList.contains('lockd') ? el : null;
  const neighbor = usable(active.nextElementSibling) ?? usable(active.previousElementSibling);
  if (neighbor) {
    const nr = neighbor.getBoundingClientRect();
    const pairLeft = Math.min(cr.left, nr.left);
    const pairWidth = Math.max(cr.right, nr.right) - pairLeft;
    const gap = Math.max(0, pairWidth - cr.width - nr.width);
    // 390pt 竖屏下横条可视宽约 231pt，只把选中卡放正中会把左右邻卡各裁切一截；
    // 让「选中卡 + 一张邻卡」靠边缘完整落入视口，另一侧邻卡中心也保留在视口内，兼顾完整邻卡点击与三卡中心可达。
    if (pairWidth <= sr.width && (sr.width - cr.width) / 2 < nr.width + gap) {
      const edgeInset = Math.max(2, Math.min(6, Math.floor(sr.width - pairWidth - gap - cr.width / 2 - 2)));
      targetLeft =
        nr.left >= cr.left
          ? strip.scrollLeft + (nr.right - sr.right) + edgeInset
          : strip.scrollLeft + (nr.left - sr.left) - edgeInset;
    }
  }
  const maxScroll = Math.max(0, strip.scrollWidth - strip.clientWidth);
  strip.scrollLeft = Math.max(0, Math.min(maxScroll, targetLeft));
  return true;
}
