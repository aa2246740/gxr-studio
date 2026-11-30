// 配方参数页的「相机配方表」和「还原」（ux-final-editor）。相机配方表：这个配方的每个旋钮，按相机菜单的顺序和相机自己的写法
// （核心 listing 的 `label`，Amt / Cont / …），旁边中文名和大号数字；改过的那行带圆点和相机里现在的档位。
// GXR Studio 只读存储卡，所以只给一张表照着在相机里设，外加一句可以复制的话。
// 「还原」回到打开这张照片时的档位：拍摄配方用拍摄时记下的档位，别的配方用它自己的默认档位。

import { UNIT_LABEL, type Unit } from '../lib/calib';
import { effective, KNOB_NAMES, type AdoptedSelection, type Card, type Control } from '../lib/recipes';
import { button, el } from './dom';
import type { Photo } from './model';
import { APPLYING, RESTORE, SHEET_COPY, SHEET_FOOT, SHEET_NAME, sheetLevel } from './recipe_names';
import { registerSheet } from './sheet_lifecycle';
import { showToast } from './toast';

type Levels = Record<string, number> | undefined;

/** 「还原」要回到的档位：这张照片拍摄配方的那张卡用拍摄时记下的档位，别的卡用默认（effective 处理没记的旋钮）。 */
export function baselineOf(card: Card, unit: Unit, shot: AdoptedSelection | null): Record<string, number> {
  const recorded = shot && shot.choice.id === card.id && shot.choice.unit === unit ? shot.levels : undefined;
  const out: Record<string, number> = {};
  for (const c of card.controls) out[c.name] = effective(c, recorded);
  return out;
}

/**
 * 把照片上这张卡的档位换成 baseline，一次落定（rev 加一）；本来就一样返回 false。拍摄配方那张卡回到「采用拍摄配方」
 * （choice 为空），和刚打开时一样；别的卡写成显式选择加默认档位。
 */
export function restoreLevels(photo: Photo, card: Card, unit: Unit, shot: AdoptedSelection | null, current: Levels): boolean {
  const base = baselineOf(card, unit, shot);
  if (!differs(card, current, base)) return false;
  const own = Boolean(shot && shot.choice.id === card.id && shot.choice.unit === unit);
  photo.choice = own ? null : { id: card.id, unit };
  photo.levels = own ? new Map() : new Map([[card.id, base]]);
  photo.recipeOff = false;
  photo.rev += 1;
  return true;
}

/** 松手才换的旋钮在新表换上之前：这一行变暗、写「套用中…」。`name` 为空就全清掉。 */
export function markApplyingRows(box: ParentNode, name: string | null): void {
  for (const row of box.querySelectorAll<HTMLElement>('.krow')) {
    const on = row.dataset.knob === name;
    row.dataset.applying = on ? '1' : '0';
    const tag = row.querySelector<HTMLElement>('.applying');
    if (tag && on) tag.textContent = APPLYING;
    if (tag && (on || tag.textContent === APPLYING)) tag.hidden = !on;
  }
}

/** 有没有哪个旋钮和 `base` 不一样。 */
export function differs(card: Card, levels: Levels, base: Levels): boolean {
  return card.controls.some((c) => effective(c, levels) !== effective(c, base));
}

/** 相机里这个配方现在的档位（listing 的默认档位就是相机里这个配方自己的）。 */
function changedFromCamera(control: Control, levels: Levels): boolean {
  return effective(control, levels) !== control.default;
}

function tagOf(card: Card, sep: string): string {
  if (card.kind === 'builtin' || card.kind === 'record') return `相机里${sep}${card.number}`;
  return card.kind === 'look' ? 'Looks' : '相机里';
}

/** 表头：「Leica F1 · 相机里 11 · 50mm」。 */
export function sheetHeader(card: Card, unit: Unit): string {
  return `${card.name} · ${tagOf(card, ' ')} · ${UNIT_LABEL[unit]}`;
}

/** 「复制文字」那一行：「Leica F1（相机里 · 11）：对比度 +7 · 褪色 2，其余不变」。 */
export function sheetCopyText(card: Card, levels: Levels): string {
  const changed = card.controls.filter((c) => changedFromCamera(c, levels));
  const head = `${card.name}（${tagOf(card, ' · ')}）：`;
  if (!changed.length) return `${head}和相机里一样`;
  const parts = changed.map((c) => `${KNOB_NAMES[c.name] ?? c.label} ${sheetLevel(c, effective(c, levels))}`).join(' · ');
  return changed.length === card.controls.length ? `${head}${parts}` : `${head}${parts}，其余不变`;
}

export interface KnobTools {
  root: HTMLElement;
  restore: HTMLButtonElement;
  sheet: HTMLButtonElement;
}

/** 配方名那一行右头的「还原」「相机配方表」（手机上「还原」另放在旋钮条末尾，这里只出「相机配方表」）。 */
export function knobTools(onRestore: () => void, onSheet: () => void, canRestore: boolean, withRestore = true): KnobTools {
  const root = el('div', 'knob-tools');
  const restore = button('knob-tool', RESTORE);
  restore.dataset.act = 'recipe-restore';
  restore.disabled = !canRestore;
  restore.addEventListener('click', onRestore);
  const sheet = button('knob-tool', SHEET_NAME);
  sheet.dataset.act = 'recipe-sheet';
  sheet.setAttribute('aria-haspopup', 'dialog');
  sheet.addEventListener('click', onSheet);
  if (withRestore) root.append(restore);
  root.append(sheet);
  return { root, restore, sheet };
}

async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* 没有权限时退回老办法。 */
  }
  const box = document.createElement('textarea');
  box.value = text;
  box.setAttribute('readonly', '');
  box.style.position = 'fixed';
  box.style.opacity = '0';
  document.body.append(box);
  box.select();
  let ok = false;
  try {
    ok = document.execCommand('copy');
  } catch {
    ok = false;
  }
  box.remove();
  return ok;
}

/** 打开相机配方表。电脑和 iPad 居中、最宽 460；手机是底部面板。 */
export function openRecipeSheet(shell: HTMLElement, card: Card, unit: Unit, levels: Levels): () => void {
  const scrim = el('div', 'scrim');
  const sheet = el('div', 'ms recipe-sheet');
  sheet.setAttribute('role', 'dialog');
  sheet.setAttribute('aria-label', SHEET_NAME);
  let unregister: () => void = () => undefined;
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    unregister();
    scrim.remove();
    sheet.remove();
  };
  unregister = registerSheet(shell, close);
  scrim.addEventListener('click', close);

  const hd = el('div', 'sheet-hd');
  const titles = el('div', 'sheet-titles');
  titles.append(el('h2', '', SHEET_NAME), el('p', 'sheet-sub', sheetHeader(card, unit)));
  const done = button('nb', '关闭');
  done.dataset.act = 'close';
  done.addEventListener('click', close);
  hd.append(titles, done);

  const rows = el('div', 'sheet-rows');
  for (const control of card.controls) {
    const changed = changedFromCamera(control, levels);
    const row = el('div', changed ? 'sheet-row changed' : 'sheet-row');
    row.dataset.knob = control.name;
    row.dataset.changed = changed ? '1' : '0';
    const value = el('b', 'lv num', sheetLevel(control, effective(control, levels)));
    row.append(el('span', 'cam', control.label), el('span', 'cn', KNOB_NAMES[control.name] ?? control.label), value);
    const was = el('span', 'was');
    if (changed) {
      was.append(el('i', 'dot'), document.createTextNode(`相机里 ${sheetLevel(control, control.default)}`));
    }
    row.append(was);
    rows.append(row);
  }

  const foot = el('div', 'sheet-foot');
  const copy = button('btn sheet-copy', SHEET_COPY);
  copy.dataset.act = 'recipe-sheet-copy';
  copy.addEventListener('click', () => {
    const text = sheetCopyText(card, levels);
    void copyText(text).then(
      (ok) => showToast(shell, ok ? '已复制' : '复制不了，请照表手动设置'),
      () => showToast(shell, '复制不了，请照表手动设置'),
    );
  });
  foot.append(el('p', 'faint', SHEET_FOOT), copy);
  sheet.append(hd, rows, foot);
  shell.append(scrim, sheet);
  return close;
}
