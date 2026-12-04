// HDR 预览不可用时的顶栏黄点与一次性非阻塞说明卡片（popover="auto"，结构沿用 recipe_help.ts）。
// 第一次在这台设备上触发 screenNote 时自动在 HDR 键下方弹一次，关闭（知道了、点外面、Esc、换照片或退回网格）即记为已读；
// 以后留在 HDR 键右上角的小黄点上，点 HDR 重新打开或桌面悬停/读屏时可再看。

import { button, el } from './dom';
import { registerSheet } from './sheet_lifecycle';

export const HDR_SDR_SEEN_KEY = 'gxr.mobile.hdr_sdr_note_seen';
const MSG_ID = 'hdr-sdr-note-msg';
const GAP = 8;

interface OpenHdrCard {
  card: HTMLElement;
  msgEl: HTMLElement;
  trigger: HTMLButtonElement;
  close(mark: boolean): void;
}

let openCard: OpenHdrCard | null = null;
/** 仅在隐私模式 localStorage 不可写时兜底，避免同一次打开反复自弹。 */
let memorySeen = false;

function seen(): boolean {
  try {
    const storage = globalThis.localStorage;
    if (storage && storage.getItem(HDR_SDR_SEEN_KEY) === '1') return true;
  } catch {
    return memorySeen;
  }
  return memorySeen;
}

function markSeen(): void {
  try {
    const storage = globalThis.localStorage;
    if (!storage) {
      memorySeen = true;
      return;
    }
    storage.setItem(HDR_SDR_SEEN_KEY, '1');
  } catch {
    memorySeen = true;
  }
}

function isOpen(card: HTMLElement): boolean {
  try {
    return card.matches(':popover-open');
  } catch {
    return card.isConnected && !card.hidden;
  }
}

function formatSentence(message: string): string {
  return /[。！？.]$/.test(message) ? message : `${message}。`;
}

/** 锚在 HDR 胶囊正下方、右对齐并夹在视口内；下方放不下时翻到上方。 */
function place(card: HTMLElement, trigger: HTMLElement): void {
  const t = trigger.getBoundingClientRect();
  const c = card.getBoundingClientRect();
  let left = t.right - c.width;
  let top = t.bottom + GAP;
  if (top + c.height > window.innerHeight - GAP && t.top - GAP - c.height >= GAP) {
    top = t.top - GAP - c.height;
  }
  left = Math.max(GAP, Math.min(window.innerWidth - c.width - GAP, left));
  top = Math.max(GAP, Math.min(window.innerHeight - c.height - GAP, top));
  card.style.left = `${Math.round(left)}px`;
  card.style.top = `${Math.round(top)}px`;
}

function buildCard(sentence: string): { card: HTMLElement; msgEl: HTMLElement; done: HTMLButtonElement } {
  const card = el('div', 'hdr-sdr-card');
  card.dataset.hdrSdrCard = '1';
  card.setAttribute('popover', 'auto');
  card.setAttribute('role', 'dialog');
  card.setAttribute('aria-label', 'HDR 预览说明');
  const msgEl = el('p', '', sentence);
  msgEl.id = MSG_ID;
  const done = button('btn hdr-note-done', '知道了');
  done.dataset.act = 'hdr-note-done';
  card.append(msgEl, done);
  return { card, msgEl, done };
}

/** 关闭当前打开的 HDR 说明卡片；`mark` 为真时记为已读。 */
export function closeHdrNote(mark = false): void {
  openCard?.close(mark);
}

/** 在 HDR 胶囊下方弹出一次性说明卡片；不抢走开关焦点，点外面不吞点击。 */
export function showHdrNote(trigger: HTMLButtonElement, message: string): void {
  const sentence = formatSentence(message);
  if (openCard && openCard.trigger === trigger && isOpen(openCard.card)) {
    openCard.msgEl.textContent = sentence;
    place(openCard.card, trigger);
    return;
  }
  openCard?.close(false);
  const shell = trigger.closest<HTMLElement>('.app');
  if (!shell) return;
  const { card, msgEl, done } = buildCard(sentence);
  let unregister: () => void = () => undefined;
  let closed = false;
  const onResize = () => {
    if (!closed && isOpen(card) && trigger.isConnected) place(card, trigger);
  };
  const entry: OpenHdrCard = {
    card,
    msgEl,
    trigger,
    close: (mark: boolean) => {
      if (closed) return;
      closed = true;
      if (mark) markSeen();
      window.removeEventListener('resize', onResize);
      unregister();
      if (openCard === entry) openCard = null;
      if (trigger.getAttribute('aria-describedby') === MSG_ID) trigger.removeAttribute('aria-describedby');
      if (isOpen(card)) (card as HTMLElement & { hidePopover?: () => void }).hidePopover?.();
      card.remove();
    },
  };
  openCard = entry;
  done.addEventListener('click', () => entry.close(true));
  card.addEventListener('toggle', (ev) => {
    if ((ev as ToggleEvent).newState === 'closed') entry.close(true);
  });
  window.addEventListener('resize', onResize);
  // 切照片、退回网格时一起收起并记为已读；Esc 交由浏览器原生关闭 popover。
  unregister = registerSheet(shell, () => entry.close(true), { escCancels: false });
  shell.append(card);
  const pop = card as HTMLElement & { showPopover?: () => void };
  if (typeof pop.showPopover === 'function') pop.showPopover();
  trigger.setAttribute('aria-describedby', MSG_ID);
  place(card, trigger);
}

function hasBlockingLayer(): boolean {
  if (document.querySelector('.scrim:not([hidden])')) return true;
  try {
    return Boolean(document.querySelector(':popover-open:not([popover="manual"])'));
  } catch {
    return false;
  }
}

/** 同步 HDR 胶囊上的黄点、无障碍描述和说明卡片；`message` 为空时移除黄点并收起卡片。 */
export function syncHdrNoteIndicator(
  hdrBtn: HTMLButtonElement,
  message: string | null,
  opts: { autoShow?: boolean; forceShow?: boolean } = {},
): void {
  if (!message) {
    hdrBtn.querySelector('[data-hdr-sdr-dot]')?.remove();
    delete hdrBtn.dataset.sdrNote;
    hdrBtn.removeAttribute('aria-description');
    if (hdrBtn.getAttribute('aria-describedby') === MSG_ID) hdrBtn.removeAttribute('aria-describedby');
    if (!hdrBtn.disabled) hdrBtn.removeAttribute('title');
    if (openCard && openCard.trigger === hdrBtn) openCard.close(false);
    return;
  }
  const sentence = formatSentence(message);
  hdrBtn.dataset.sdrNote = '1';
  hdrBtn.title = sentence;
  hdrBtn.setAttribute('aria-description', sentence);
  if (!hdrBtn.querySelector('[data-hdr-sdr-dot]')) {
    const dot = el('span', 'hdr-sdr-dot');
    dot.dataset.hdrSdrDot = '1';
    dot.setAttribute('aria-hidden', 'true');
    hdrBtn.append(dot);
  }
  const visible = hdrBtn.isConnected && hdrBtn.getClientRects().length > 0;
  if (!visible) return;
  if (opts.forceShow) {
    showHdrNote(hdrBtn, message);
  } else if (openCard && openCard.trigger === hdrBtn && isOpen(openCard.card)) {
    openCard.msgEl.textContent = sentence;
    place(openCard.card, hdrBtn);
  } else if (opts.autoShow && !seen() && !openCard && !hasBlockingLayer()) {
    showHdrNote(hdrBtn, message);
  }
}
