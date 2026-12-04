// iPad / 电脑底部双条在裁剪、边框、时间戳下的收起状态、细栏文案、张数步进与顶栏全屏按钮的纯状态判定（不碰 DOM，便于单测）。

import type { BandTool } from './editor_bar';
import { isIpadLayout, type LayoutMode } from './layout';

/** 进入这些工具时，电脑与 iPad 底部双条自动收成 36px 细栏，让照片和裁剪框拿到更多高度。 */
export const COMPACT_DOCK_TOOLS: ReadonlySet<BandTool> = new Set(['crop', 'frame', 'stamp']);

/** 当前版式、工具与全屏状态下，底部双条是否应处于 36px 紧凑细栏态。 */
export function shouldCompactDock(mode: LayoutMode, tool: BandTool, collapsed: boolean): boolean {
  return isIpadLayout(mode) && !collapsed && COMPACT_DOCK_TOOLS.has(tool);
}

/** 紧凑细栏左侧展开键的文案：配方条写「配方 · <配方名>」，LUT 条写「LUT · <LUT 名>」。 */
export function dockRailLabel(sub: 'recipe' | 'lut', recipeLabel: string, lutName: string | null): string {
  if (sub === 'lut') {
    const clean = lutName?.trim();
    return `LUT · ${clean || '不用 LUT'}`;
  }
  const clean = recipeLabel.trim();
  return `配方 · ${clean || '中性转换'}`;
}

export interface DockPhotoStep {
  pos: number;
  count: number;
  hasPrev: boolean;
  hasNext: boolean;
}

/** 与 editor_nav.ts 和 boot.ts swipe 保持一致的筛选后位置与上一张/下一张可用性。 */
export function dockPhotoPosition(
  visibleIds: readonly string[],
  photoId: string,
  fallbackIndex: number,
  fallbackTotal: number,
): DockPhotoStep {
  const at = visibleIds.indexOf(photoId);
  if (at >= 0) {
    const count = visibleIds.length;
    return {
      pos: at + 1,
      count,
      hasPrev: at > 0 && count > 1,
      hasNext: at < count - 1 && count > 1,
    };
  }
  const count = Math.max(0, fallbackTotal);
  const pos = count > 0 ? Math.max(1, Math.min(count, fallbackIndex + 1)) : 0;
  return { pos, count, hasPrev: false, hasNext: false };
}

export interface FullViewButtonState {
  label: '全屏' | '退出全屏';
  pressed: 'true' | 'false';
  title: string;
}

/** 顶栏全屏按钮的文案、aria-pressed 与电脑端快捷键提示。 */
export function fullViewButtonState(collapsed: boolean, computer: boolean): FullViewButtonState {
  if (collapsed) {
    return {
      label: '退出全屏',
      pressed: 'true',
      title: computer ? '退出全屏（F / Esc）' : '',
    };
  }
  return {
    label: '全屏',
    pressed: 'false',
    title: computer ? '全屏看图（F）' : '',
  };
}
