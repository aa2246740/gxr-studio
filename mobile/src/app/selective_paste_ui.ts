// 网格快速复制、直接粘贴（<= 20 张非裁剪跳过确认）、单张选择性粘贴勾选表、触屏动作表与 600ms 格子高亮反馈。

import { groupsPresent } from '../lib/paste';
import { PASTE_GROUPS, chosenGroups, rememberGroups, type GroupId, type Outcome } from '../lib/paste_text';
import { photoWithAdopted } from '../lib/recipes';
import {
  hasSavedGroupChoice,
  mergeRememberedGroups,
  orderGroups,
  resolveQuickPasteGroups,
  shouldSkipConfirm,
} from '../lib/selective_paste';
import type { ContextMenuRow } from './context_menu';
import { button, el, icon } from './dom';
import { ensureCameraRecipe, nameOf, needsCameraRecipe, unread, type AppApi, type Photo } from './model';
import { groupsAnd, pasteState } from './paste_state';
import { closePasteSheets, openConfirm, overlay, PASTE_ICON, pickBody } from './paste_ui';
import { showToast } from './toast';

const FLASH_MS = 650;
const flashUntil = new Map<string, number>();
let flashTimer = 0;

/** 标记刚成功粘贴过的照片格子，持续 ~650ms 边框高亮，重排复用节点时仍能保持。 */
export function markPastedFlash(ids: Iterable<string>, onExpire: () => void): void {
  const expireAt = Date.now() + FLASH_MS;
  let added = false;
  for (const id of ids) {
    flashUntil.set(id, expireAt);
    added = true;
  }
  if (!added) return;
  if (flashTimer) window.clearTimeout(flashTimer);
  flashTimer = window.setTimeout(() => {
    flashTimer = 0;
    const now = Date.now();
    for (const [id, until] of [...flashUntil]) {
      if (until <= now) flashUntil.delete(id);
    }
    onExpire();
  }, FLASH_MS + 30);
}

export function isPastedFlashed(id: string): boolean {
  const until = flashUntil.get(id);
  if (until === undefined) return false;
  if (until <= Date.now()) {
    flashUntil.delete(id);
    return false;
  }
  return true;
}

export function clearPastedFlash(): void {
  flashUntil.clear();
  if (flashTimer) {
    window.clearTimeout(flashTimer);
    flashTimer = 0;
  }
}

/** 照片是否具备可复制的调整（RAW 尚未读出相机配方时先放行，点击时异步补读）。 */
export function canCopyGridPhoto(api: AppApi, photo: Photo): boolean {
  if (photo.status !== 'ready' || unread(photo)) return false;
  if (groupsPresent(photoWithAdopted(photo, api.book().dat)).length > 0) return true;
  return needsCameraRecipe(photo, api.book().dat);
}

/** 在网格直接复制该照片的全部已编辑组（含裁剪与几何，供后续选择性粘贴任选），零弹窗。 */
export async function copyAllFromGrid(shell: HTMLElement, api: AppApi, photo: Photo): Promise<boolean> {
  if (photo.status !== 'ready' || unread(photo)) return false;
  api.dropPending();
  const session = api.session();
  if (needsCameraRecipe(photo, api.book().dat)) {
    await ensureCameraRecipe(photo, api.book());
    if (api.session() !== session || api.photo(photo.id) !== photo) return false;
  }
  const present = groupsPresent(photoWithAdopted(photo, api.book().dat));
  if (!present.length) {
    showToast(shell, '这张照片还没有调整');
    return false;
  }
  const result = pasteState.copy(api, photo, present);
  showToast(shell, result.line);
  return result.ok;
}

export interface GridPasteRunOptions {
  targets: Photo[];
  range: string;
  onGo?: () => void;
  afterApply: () => void;
  onFlashExpire: () => void;
}

function flashAppliedOutcomes(outcomes: readonly Outcome[], onExpire: () => void): void {
  const ids = outcomes.filter((r) => r.applied.length > 0).map((r) => r.id);
  if (ids.length) markPastedFlash(ids, onExpire);
}

export function applyGridPaste(
  host: HTMLElement,
  api: AppApi,
  groups: readonly GroupId[],
  opts: GridPasteRunOptions,
): void {
  const clip = pasteState.clip;
  if (!clip || pasteState.busy || !opts.targets.length) return;
  const want = orderGroups(groups.filter((g) => clip.groups.includes(g)));
  if (!want.length) return;
  api.dropPending();
  const session = api.session();
  if (shouldSkipConfirm(opts.targets.length, want)) {
    opts.onGo?.();
    void pasteState.apply(api, opts.targets, opts.range, want).then((outcomes) => {
      if (api.session() !== session) return;
      flashAppliedOutcomes(outcomes, opts.onFlashExpire);
      opts.afterApply();
    });
    return;
  }
  const n = opts.targets.length;
  const fromName = nameOf(api, clip.from);
  openConfirm(host, api, {
    title: n === 1 ? '粘贴到这张照片？' : `套用到 ${n} 张？`,
    body: n === 1 ? `这张照片会换成 ${fromName} 的${groupsAnd(want)}。别的设置不变。` : pickBody(n, fromName, want),
    targets: opts.targets,
    range: opts.range,
    groups: want,
    onGo: opts.onGo,
    afterApply: () => {
      if (api.session() !== session) return;
      flashAppliedOutcomes(pasteState.lastOutcomes, opts.onFlashExpire);
      opts.afterApply();
    },
  });
}

/** 快速粘贴：沿用本机记住的选择性勾选（无保存时默认全部非裁剪组），小批量非裁剪跳过确认框。 */
export function runQuickPaste(host: HTMLElement, api: AppApi, opts: GridPasteRunOptions): void {
  const clip = pasteState.clip;
  if (!clip) return;
  const want = resolveQuickPasteGroups(clip.groups, chosenGroups(), hasSavedGroupChoice());
  applyGridPaste(host, api, want, opts);
}

/** 单张选择性粘贴勾选面板：列出全部 6 组，剪贴板未包含的置灰禁用，勾选状态合并记住在本机。 */
export function openSelectivePasteSheet(host: HTMLElement, api: AppApi, opts: GridPasteRunOptions): void {
  const clip = pasteState.clip;
  if (!clip || !opts.targets.length) return;
  closePasteSheets(host);
  const avail = new Set<GroupId>(clip.groups);
  const hasSaved = hasSavedGroupChoice();
  const prevSaved = chosenGroups();
  const chosen = new Set<GroupId>(resolveQuickPasteGroups(clip.groups, prevSaved, hasSaved));

  const sheet = el('div', 'ms paste-sheet');
  sheet.dataset.state = 'selective-paste';
  const head = el('div', 'hd');
  head.append(el('h2', '', '选择性粘贴'));
  const cancel = button('nb', '取消');
  head.append(cancel);

  const count = opts.targets.length;
  const lead = el(
    'p',
    'lead',
    `来自 ${nameOf(api, clip.from)} · 只替换勾选的项目，其余保持不变。勾选会记住。`,
  );
  const rows = el('div', 'popts');
  const go = button('btn primary lg block', '');
  go.dataset.act = 'selective-paste-go';

  const paint = (): void => {
    for (const row of rows.querySelectorAll<HTMLButtonElement>('.optrow')) {
      const id = row.dataset.group as GroupId;
      const inClip = avail.has(id);
      const on = inClip && chosen.has(id);
      row.classList.toggle('on', on);
      row.classList.toggle('unavail', !inClip);
      row.disabled = !inClip;
      row.setAttribute('aria-pressed', on ? 'true' : 'false');
      const cc = row.querySelector('.cc');
      cc?.classList.toggle('on', on);
      cc?.replaceChildren(...(on ? [icon(PASTE_ICON.check)] : []));
    }
    go.textContent = count === 1 ? `粘贴 ${chosen.size} 项到这张` : `粘贴到 ${count} 张`;
    go.disabled = chosen.size === 0;
  };

  for (const [id, name, hint] of PASTE_GROUPS) {
    const inClip = avail.has(id);
    const row = button('optrow', '');
    row.dataset.group = id;
    const text = el('div', 'tx');
    const small = el('small', '', hint);
    if (!inClip) small.append(el('i', '', '（剪贴板未包含）'));
    text.append(el('b', '', name), small);
    row.append(el('span', 'cc'), text);
    row.addEventListener('click', () => {
      if (!inClip) return;
      if (chosen.has(id)) chosen.delete(id);
      else chosen.add(id);
      paint();
    });
    rows.append(row);
  }

  sheet.append(el('div', 'grab'), head, lead, rows, go);
  const view = overlay(host, sheet, () => view.close());
  cancel.addEventListener('click', () => view.close());
  go.addEventListener('click', () => {
    const picked = orderGroups(chosen);
    if (!picked.length) return;
    // 首次保存时以「全部非裁剪组」为基线再合并本次勾选，避免未出现在剪贴板中的组被误取消。
    const base = hasSaved ? prevSaved : (['recipe', 'adjust', 'frame', 'stamp', 'creative'] as GroupId[]);
    rememberGroups(mergeRememberedGroups(base, clip.groups, picked));
    view.close();
    applyGridPaste(host, api, picked, opts);
  });
  paint();
}

/** 手机端长按格子弹出的底部动作表（复用既有 .ms / .lrow 样式）。 */
export function openGridActionSheet(host: HTMLElement, title: string, rows: readonly ContextMenuRow[]): void {
  closePasteSheets(host);
  const sheet = el('div', 'ms paste-sheet grid-action-sheet');
  sheet.dataset.state = 'grid-actions';
  const head = el('div', 'hd');
  head.append(el('h2', '', title));
  const cancel = button('nb', '取消');
  head.append(cancel);
  sheet.append(el('div', 'grab'), head);
  const view = overlay(host, sheet, () => view.close());
  cancel.addEventListener('click', () => view.close());
  for (const row of rows) {
    if (row.kind === 'sep') continue;
    const line = button('lrow', '');
    line.dataset.act = row.act;
    line.disabled = row.disabled;
    const text = el('div');
    text.append(el('b', '', row.label));
    line.append(text);
    line.addEventListener('click', () => {
      if (line.disabled) return;
      view.close();
      row.run();
    });
    sheet.append(line);
  }
}
