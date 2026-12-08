// 编辑草稿防抖保存控制器与网格非阻塞「发现上次未清空的调整」一键恢复底栏。

import { normalizePick } from '../lib/cull';
import {
  draftKeyOf,
  findRestorablePhotos,
  removePhotoDrafts,
  restorePhotoDrafts,
  syncPhotoDrafts,
} from '../lib/edit_drafts';
import { button, el } from './dom';
import { forgetEditedThumb } from './edited_thumbs';
import type { Photo } from './model';
import { pasteState } from './paste_state';
import { showToast } from './toast';

const SAVE_DEBOUNCE_MS = 400;

let provider: (() => Iterable<Photo>) | null = null;
let saveTimer = 0;
let pasteSubscribed = false;
const touchedKeys = new Set<string>();

/** 由 boot.ts 注册一次，提供当前会话的照片集合并挂上批量粘贴/撤销监听。 */
export function registerDraftProvider(getPhotos: () => Iterable<Photo>): void {
  provider = getPhotos;
  if (!pasteSubscribed) {
    pasteSubscribed = true;
    pasteState.onEdit(() => scheduleDraftSave());
  }
}

export function markDraftTouched(photo: Photo): void {
  const key = draftKeyOf(photo);
  if (key) touchedKeys.add(key);
}

export function scheduleDraftSave(): void {
  if (!provider) return;
  if (saveTimer) window.clearTimeout(saveTimer);
  saveTimer = window.setTimeout(() => {
    saveTimer = 0;
    flushDraftSave();
  }, SAVE_DEBOUNCE_MS);
}

export function flushDraftSave(): void {
  if (saveTimer) {
    window.clearTimeout(saveTimer);
    saveTimer = 0;
  }
  if (!provider) return;
  syncPhotoDrafts(provider(), touchedKeys);
}

/** 显式「清空照片，重新选」时调用：取消挂起保存、删掉当前这批照片的草稿并重置会话 touched 集合。 */
export function clearSessionDrafts(photos: Iterable<Photo>): void {
  if (saveTimer) {
    window.clearTimeout(saveTimer);
    saveTimer = 0;
  }
  removePhotoDrafts(photos);
  touchedKeys.clear();
}

export function restorableDraftCount(photos: readonly Photo[]): number {
  return findRestorablePhotos(photos, touchedKeys).length;
}

/** 网格底部非阻塞草稿恢复条（无匹配未编辑照片时返回 null；选择模式或剪贴板底栏显示时由 grid.ts 让位）。 */
export function draftRestoreBar(
  shell: HTMLElement,
  getPhotos: () => readonly Photo[],
  onChange: () => void,
): HTMLElement | null {
  const restorable = findRestorablePhotos(getPhotos(), touchedKeys);
  if (!restorable.length) return null;
  const dock = el('div', 'dock pastebar draftbar');
  dock.dataset.state = 'draft-restore';
  dock.dataset.count = String(restorable.length);
  const text = el('div', 'tx');
  text.append(
    el('b', '', `发现 ${restorable.length} 张照片上次的调整`),
    el('small', '', '页面重载或关闭前未清空，可一键恢复'),
  );
  const dismiss = button('nb', '忽略');
  dismiss.dataset.act = 'dismiss-drafts';
  dismiss.addEventListener('click', () => {
    const live = findRestorablePhotos(getPhotos(), touchedKeys);
    removePhotoDrafts(live);
    const keepPicks = live.filter((p) => normalizePick(p.pick) !== null);
    if (keepPicks.length) syncPhotoDrafts(keepPicks, touchedKeys);
    onChange();
  });
  const restore = button('fbtn fill', '恢复');
  restore.dataset.act = 'restore-drafts';
  restore.addEventListener('click', () => {
    const live = findRestorablePhotos(getPhotos(), touchedKeys);
    const restored = restorePhotoDrafts(live, touchedKeys);
    for (const p of live) {
      if (p.rev > 0) {
        p.neutral?.bitmap.close();
        p.neutral = null;
        for (const entry of p.looks.values()) entry.bitmap.close();
        p.looks.clear();
        forgetEditedThumb(p.id);
      }
    }
    if (restored > 0) {
      if (live.some((p) => p.rev > 0)) flushDraftSave();
      showToast(shell, `已恢复 ${restored} 张照片的调整`);
    }
    onChange();
  });
  dock.append(text, dismiss, restore);
  return dock;
}
