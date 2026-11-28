// 轻提示条：用于丢失标志回退、自动反色、删除确认和 CJK 之外的瞬时提示。

import { el } from './dom';

let timer = 0;

/** `extra`：再加一个类名，给个别提示条单独摆位置（比如手机横屏的无显卡说明）。 */
export function showToast(shell: HTMLElement, message: string, ms = 3200, extra = ''): void {
  shell.querySelectorAll('.ftoast').forEach((node) => node.remove());
  window.clearTimeout(timer);
  const node = el('div', extra ? `ftoast ${extra}` : 'ftoast', message);
  node.setAttribute('role', 'status');
  shell.append(node);
  timer = window.setTimeout(() => {
    node.remove();
  }, ms);
}
