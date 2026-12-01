// 「?」卡片「两种调法」（ux-final-editor）：电脑和 iPad 在右边面板顶上那一行（直方图键左边），手机在配方参数页标题的右边。
// 这台设备第一次打开配方参数页时自己弹一次（记在本机），以后只在点「?」时出来。Esc、点外面或「知道了」关掉。
// 卡片是原生 popover（auto）：点外面关掉时那一下照样落到下面的控件上，不吞点击。电脑和 iPad 摆在面板左边的照片上，
// 手机摆在带子上面，都不挡住它要讲的那一页。

import { button, el } from './dom';
import { HELP_DONE, HELP_LINES, HELP_TITLE } from './recipe_names';
import { registerSheet } from './sheet_lifecycle';

const SEEN_KEY = 'gxr.mobile.recipe_help_seen';
const ACT = 'recipe-help';
const GAP = 8;

interface OpenCard {
  card: HTMLElement;
  trigger: HTMLElement;
  close(): void;
}

let openCard: OpenCard | null = null;

function seen(): boolean {
  try {
    return globalThis.localStorage?.getItem(SEEN_KEY) === '1';
  } catch {
    return false;
  }
}

function markSeen(): void {
  try {
    globalThis.localStorage?.setItem(SEEN_KEY, '1');
  } catch {
    /* 隐私模式：这次打开页面里不再自己弹（openCard 记着），下次照旧。 */
  }
}

function isOpen(card: HTMLElement): boolean {
  try {
    return card.matches(':popover-open');
  } catch {
    return card.isConnected && !card.hidden;
  }
}

/** 电脑、iPad 和手机横屏：卡片右边贴着面板左边、上沿和「?」对齐；手机竖屏：在带子上面、靠右。都夹在窗口里。 */
function place(card: HTMLElement, trigger: HTMLElement): void {
  const t = trigger.getBoundingClientRect();
  const c = card.getBoundingClientRect();
  const band = trigger.closest('.band')?.getBoundingClientRect() ?? null;
  const wide = Boolean(trigger.closest('.app[data-layout^="ipad"], .app[data-layout="phone-landscape"]'));
  let left: number;
  let top: number;
  if (wide && band) {
    left = band.left - GAP - c.width;
    top = t.top;
  } else {
    left = t.right - c.width;
    top = (band?.top ?? t.top) - GAP - c.height;
    if (top < GAP) top = t.bottom + GAP;
  }
  left = Math.max(GAP, Math.min(window.innerWidth - c.width - GAP, left));
  top = Math.max(GAP, Math.min(window.innerHeight - c.height - GAP, top));
  card.style.left = `${Math.round(left)}px`;
  card.style.top = `${Math.round(top)}px`;
}

function buildCard(): { card: HTMLElement; done: HTMLButtonElement } {
  const card = el('div', 'help-card');
  card.dataset.helpCard = '1';
  card.setAttribute('popover', 'auto');
  card.setAttribute('role', 'dialog');
  card.setAttribute('aria-label', HELP_TITLE);
  const [adjust, knobs, readOnly] = HELP_LINES;
  const para = (text: string): HTMLElement => {
    const cut = text.indexOf('：');
    const p = el('p');
    if (cut > 0) p.append(el('b', '', text.slice(0, cut + 1)), document.createTextNode(text.slice(cut + 1)));
    else p.textContent = text;
    return p;
  };
  const done = button('btn help-done', HELP_DONE);
  done.dataset.act = 'help-done';
  card.append(el('h3', '', HELP_TITLE), para(adjust), para(knobs), el('p', 'faint', readOnly), done);
  return { card, done };
}

/** 打开挂在 `trigger` 上的卡片（已经开着就不动）。 */
export function showHelp(trigger: HTMLElement, focus = true): void {
  if (openCard && openCard.trigger === trigger && isOpen(openCard.card)) return;
  openCard?.close();
  const shell = trigger.closest<HTMLElement>('.app');
  if (!shell) return;
  const { card, done } = buildCard();
  let unregister: () => void = () => undefined;
  let closed = false;
  const entry: OpenCard = {
    card,
    trigger,
    close: () => {
      if (closed) return;
      closed = true;
      unregister();
      if (openCard === entry) openCard = null;
      trigger.setAttribute('aria-expanded', 'false');
      if (isOpen(card)) (card as HTMLElement & { hidePopover?: () => void }).hidePopover?.();
      card.remove();
    },
  };
  openCard = entry;
  markSeen();
  done.addEventListener('click', () => entry.close());
  card.addEventListener('toggle', (ev) => {
    if ((ev as ToggleEvent).newState === 'closed') entry.close();
  });
  // 切照片、退出编辑器时一起收起。Esc 由浏览器关 popover（keys.ts 见到开着的 popover 不处理 Esc）。
  unregister = registerSheet(shell, () => entry.close(), { escCancels: false });
  shell.append(card);
  const pop = card as HTMLElement & { showPopover?: () => void };
  if (typeof pop.showPopover === 'function') pop.showPopover();
  trigger.setAttribute('aria-expanded', 'true');
  place(card, trigger);
  if (focus) done.focus({ preventScroll: true });
}

/** 「?」键。按下时卡片开着（点外面会先把它关掉），这一下就只是关。 */
export function helpButton(): HTMLButtonElement {
  const btn = button('help-q', '?');
  btn.dataset.act = ACT;
  btn.setAttribute('aria-label', HELP_TITLE);
  btn.setAttribute('aria-haspopup', 'dialog');
  btn.setAttribute('aria-expanded', 'false');
  let wasOpen = false;
  btn.addEventListener('pointerdown', () => {
    wasOpen = Boolean(openCard && openCard.trigger === btn && isOpen(openCard.card));
  });
  btn.addEventListener('click', (ev) => {
    const open = Boolean(openCard && openCard.trigger === btn && isOpen(openCard.card));
    const closeIt = ev.detail !== 0 ? wasOpen || open : open;
    wasOpen = false;
    if (closeIt) openCard?.close();
    else showHelp(btn);
  });
  return btn;
}

/** 电脑和 iPad：「?」放进右边面板顶上那一行（直方图键左边）。那一行一直在，挂一次就行。 */
export function mountPanelHelp(panel: HTMLElement): void {
  const head = panel.closest('.band')?.querySelector<HTMLElement>(':scope > .ipad-hist-area > .phead');
  if (!head || head.querySelector(`[data-act="${ACT}"]`)) return;
  head.prepend(helpButton());
}

/**
 * 电脑和 iPad：配方状态（「校准范围外（推算）」「配方文件不匹配」「未校准」「选配方文件」…）也放在面板顶上那一行最左边，
 * 「调整」「裁剪」「更多」里一样看得见（ux-final-editor 复审 P2）。按钮只有这一个：配方参数页不再另放。`btn` 为空就清掉。
 */
export function mountPanelStatus(panel: HTMLElement, btn: HTMLElement | null): void {
  const head = panel.closest('.band')?.querySelector<HTMLElement>(':scope > .ipad-hist-area > .phead');
  if (!head) return;
  let slot = head.querySelector<HTMLElement>(':scope > .phead-status');
  if (!slot) {
    slot = document.createElement('div');
    slot.className = 'phead-status';
    head.prepend(slot);
  }
  if (btn) {
    const text = btn.textContent ?? '';
    btn.title = text;
    btn.setAttribute('aria-label', `配方状态：${text}`);
    // 窄面板里长的说法用省略号收尾，整句在悬停提示和读屏里。
    const lab = document.createElement('span');
    lab.className = 'status-text';
    for (const node of [...btn.childNodes]) if (node.nodeType === Node.TEXT_NODE) lab.append(node);
    btn.append(lab);
    slot.replaceChildren(btn);
  } else slot.replaceChildren();
  slot.hidden = !btn;
}

/** 这一页的旋钮刚露出来：这台设备还没见过卡片，就自己弹一次（挂在现在看得见的那个「?」上）。 */
export function autoShowHelpOnce(shell: HTMLElement | null): void {
  if (!shell || seen() || openCard) return;
  const trigger = [...shell.querySelectorAll<HTMLElement>(`[data-act="${ACT}"]`)].find((n) => n.getClientRects().length > 0);
  if (trigger) showHelp(trigger, false);
}
