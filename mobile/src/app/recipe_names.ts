// 配方参数页的名字和相机配方表的数字格式（ux-final-editor，2026-11-30）。名字机主 2026-11-30 定了；界面上的叫法都从这里拿，改名只改这一个文件。数字格式还等机主看相机屏幕。

import { levelText, type Control } from '../lib/recipes';

/** 电脑和 iPad 工具栏上旋钮那一页（`data-tool="recipe"`）。 */
export const KNOB_TAB = '配方参数';
/** 下面那条切到 LUT 时同一个键的名字，里面是 LUT 面板。 */
export const LUT_TAB = 'LUT 设置';
/** 手机配方名旁边进旋钮页的小胶囊。 */
export const KNOB_PILL = '参数';
/** 照着在相机里设的那张表。 */
export const SHEET_NAME = '相机配方表';
/** 「?」卡片的标题。 */
export const HELP_TITLE = '两种调法';
/** 回到打开这张照片时的档位。 */
export const RESTORE = '还原';

export const HELP_LINES: readonly string[] = [
  '调整：修这张照片。曝光、对比度、颜色都在这里，只算进导出的照片。',
  `${KNOB_TAB}：改配方本身。数字和相机菜单一样，点「${SHEET_NAME}」可以在相机里照着设。`,
  'GXR Studio 只读存储卡，不会改相机里的配方。',
];
export const HELP_DONE = '知道了';
export const SHEET_FOOT = 'GXR Studio 只读存储卡，请照表在相机里设置。';
export const SHEET_COPY = '复制文字';
/** 松手才换的旋钮：拖动时数值胶囊后面跟这句。 */
export const RELEASE_CUE = '松手生效';
/** 松手以后、新的表做好之前，数值旁边的字。 */
export const APPLYING = '套用中…';

/**
 * 相机配方表上的数字。相机屏幕上怎么写（`+7` 还是 `7`、`100` 还是 `100%`）还要机主看一眼；在那之前和旋钮一样（`+7`、`0`、`-2`、强度 `100`）。
 */
export function sheetLevel(control: Control, level: number): string {
  return levelText(control, level);
}
