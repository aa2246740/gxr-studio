// 轻提示条：用于丢失标志回退、自动反色、选片收窄与瞬时操作提示（支持可选单个内联动作钮）。

import { button, el } from './dom';

export interface ToastAction {
  label: string;
  act?: string;
  onClick(): void;
}

let timer = 0;

/** `extra`：再加一个类名，给个别提示条单独摆位置（比如手机横屏的无显卡说明、选片顶栏下轻提示）。 */
export function showToast(
  shell: HTMLElement,
  message: string,
  ms = 3200,
  extra = '',
  action?: ToastAction,
): void {
  shell.querySelectorAll('.ftoast').forEach((node) => node.remove());
  window.clearTimeout(timer);
  const cls = ['ftoast', extra, action ? 'has-action' : ''].filter(Boolean).join(' ');
  const node = el('div', cls);
  node.setAttribute('role', 'status');
  if (action) {
    node.append(el('span', 'ftoast-msg', message));
    const btn = button('ftoast-act', action.label);
    if (action.act) btn.dataset.act = action.act;
    btn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      window.clearTimeout(timer);
      node.remove();
      action.onClick();
    });
    node.append(btn);
  } else {
    node.textContent = message;
  }
  shell.append(node);
  timer = window.setTimeout(() => {
    node.remove();
  }, ms);
}

/** 主动关闭指定类（或任意）正在显示的轻提示，避免撤销状态变化后残留过期动作条。 */
export function dismissToast(shell: HTMLElement, extraClass?: string): void {
  const sel = extraClass ? `.ftoast.${extraClass}` : '.ftoast';
  const nodes = shell.querySelectorAll(sel);
  if (!nodes.length) return;
  nodes.forEach((node) => node.remove());
  if (!shell.querySelector('.ftoast')) window.clearTimeout(timer);
}
