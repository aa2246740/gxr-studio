// 相框快捷入口与轻量成品比例选择器（UX #3）：
// 1. 判定相框风格是否支持标志、格式化「比例」按钮文案与无障碍标签；
// 2. 一次性提示「调整外框成品比例，不改变裁剪构图」持久化到 localStorage，隐私模式抛错时安全降级到内存存储；
// 3. 轻量直达成品比例选择表（共用 OUTPUT_CHOICES，经 commitFrame 提交并纳入撤销栈与 registerSheet 生命周期）。

import {
  LOGO_STYLES,
  OUTPUT_CHOICES,
  STYLE_OPTIONS,
  type FrameStyle,
  type OutputRatio,
} from '../lib/frame_spec';
import { button, el, icon } from './dom';
import { commitFrame } from './frame_state';
import type { Photo } from './model';
import { cancelHostSheets, registerSheet } from './sheet_lifecycle';

const CHECK_ICON = 'M5 12.5l4.5 4.5L19 7.5';
const RATIO_HINT_KEY = 'gxr.mobile.frame_ratio_hint_seen';

export const FRAME_RATIO_HINT_TEXT = '调整外框成品比例，不改变裁剪构图';

let memoryFallback = false;
let memoryHintSeen = false;

/** 仅用于单测重置内存降级状态。 */
export function resetFrameRatioHintForTest(): void {
  memoryFallback = false;
  memoryHintSeen = false;
}

/**
 * 首次打开快捷比例选择器时返回 true 并标记已展示；再次打开返回 false。
 * 隐私模式或受限存储下（getter / getItem / setItem 抛错）安全降级到内存标记，不抛异常。
 */
export function consumeFrameRatioHint(): boolean {
  let storage: Storage | null = null;
  try {
    storage = globalThis.localStorage ?? null;
  } catch {
    storage = null;
  }
  if (!storage) {
    memoryFallback = true;
    if (memoryHintSeen) return false;
    memoryHintSeen = true;
    return true;
  }
  let stored: string | null = null;
  let readOk = false;
  try {
    stored = storage.getItem(RATIO_HINT_KEY);
    readOk = true;
  } catch {
    memoryFallback = true;
  }
  if (readOk && stored === '1') {
    memoryHintSeen = true;
    return false;
  }
  if (memoryFallback && memoryHintSeen) {
    return false;
  }
  memoryHintSeen = true;
  try {
    storage.setItem(RATIO_HINT_KEY, '1');
  } catch {
    memoryFallback = true;
  }
  return true;
}

/** 判断该边框风格是否真正支持标志；不支持的风格一律不显示「标志」按钮。 */
export function styleSupportsLogo(style: FrameStyle): boolean {
  return style !== 'none' && STYLE_OPTIONS[style].includes('logo') && LOGO_STYLES.includes(style);
}

/** 快捷「比例」按钮的紧凑文案：非原图比例时带上当前值（如「比例 · 3:4」），原图比例写「比例」。 */
export function ratioButtonLabel(ratio: OutputRatio): string {
  return ratio === 'original' ? '比例' : `比例 · ${ratio}`;
}

/** 快捷「比例」按钮的读屏标签。 */
export function ratioButtonAriaLabel(ratio: OutputRatio): string {
  const match = OUTPUT_CHOICES.find(([value]) => value === ratio);
  return `成品比例：${match ? match[1] : ratio}`;
}

/** 按指定顺序原地同步容器子节点（逆序定位），保留已挂载按钮实例避免触发无谓失焦。 */
export function syncContainerNodes(parent: HTMLElement, desired: readonly HTMLElement[], beforeNode: ChildNode | null = null): void {
  let anchor: ChildNode | null = beforeNode && beforeNode.parentNode === parent ? beforeNode : null;
  for (let i = desired.length - 1; i >= 0; i -= 1) {
    const node = desired[i];
    if (node.parentElement !== parent || node.nextSibling !== anchor) {
      parent.insertBefore(node, anchor);
    }
    anchor = node;
  }
}

/** 打开轻量成品比例选择器工作表（与边框细节共用 OUTPUT_CHOICES，经 commitFrame 提交）。 */
export function openFrameRatioSheet(
  host: HTMLElement,
  photo: Photo,
  onUpdate: () => void,
  isAlive: () => boolean = () => true,
): () => void {
  cancelHostSheets(host);
  host.querySelector('.scrim.frame-ratio-scrim')?.remove();
  host.querySelector('.ms.frame-ratio-sheet')?.remove();

  const version = photo.version;
  const scrim = el('div', 'scrim frame-ratio-scrim');
  const sheet = el('div', 'ms frame-sheet frame-ratio-sheet');
  sheet.dataset.state = 'frame-ratio';
  sheet.setAttribute('role', 'dialog');
  sheet.setAttribute('aria-label', '成品比例');

  let closed = false;
  let unregister: () => void = () => undefined;
  const stillAlive = (): boolean => !closed && sheet.isConnected && photo.version === version && isAlive();
  const close = () => {
    if (closed) return;
    closed = true;
    unregister();
    scrim.remove();
    sheet.remove();
  };
  unregister = registerSheet(host, close);

  const hd = el('div', 'hd');
  hd.append(el('h2', '', '成品比例'));
  const done = button('nb bold', '完成');
  done.dataset.act = 'close';
  done.addEventListener('click', close);
  hd.append(done);

  const body = el('div', 'ms-body');
  if (consumeFrameRatioHint()) {
    const hint = el('p', 'frame-ratio-hint', FRAME_RATIO_HINT_TEXT);
    hint.dataset.role = 'ratio-hint';
    hint.setAttribute('role', 'note');
    body.append(hint);
  }

  const list = el('div', 'frame-ratio-list');
  const current = photo.border.output_ratio;
  for (const [value, text] of OUTPUT_CHOICES) {
    const selected = current === value;
    const item = button(selected ? 'lrow frame-ratio-opt on' : 'lrow frame-ratio-opt', '');
    item.dataset.ratio = value;
    item.setAttribute('aria-pressed', selected ? 'true' : 'false');
    const tx = el('div', 'grow');
    tx.append(el('b', '', text));
    item.append(tx);
    if (selected) {
      const chk = el('span', 'gchk');
      chk.append(icon(CHECK_ICON));
      item.append(chk);
    }
    item.addEventListener('click', () => {
      if (!stillAlive()) return;
      commitFrame(photo, { output_ratio: value }, onUpdate);
      close();
    });
    list.append(item);
  }

  body.append(list);
  sheet.append(el('div', 'grab'), hd, body);
  scrim.addEventListener('click', close);
  host.append(scrim, sheet);
  return close;
}
