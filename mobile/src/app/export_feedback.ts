// 导出交出后的回执文案与每张照片的「已导出」版本标记。

import { basePhotoId } from './export_queue';
import type { ReadyEntry } from './export_ready';
import type { Photo } from './model';

export type HandoffKind = 'zip' | 'download' | 'share';

export function exportReceiptText(how: HandoffKind, count: number): string {
  const n = Math.max(1, count);
  if (how === 'zip') return `已开始下载 ZIP（${n} 张）`;
  if (how === 'download') return n === 1 ? '已开始下载 1 个文件' : `已开始下载 ${n} 个文件`;
  return n === 1 ? '已交给系统共享' : `已交给系统共享（${n} 张）`;
}

/**
 * 标记已成功交出的照片导出版本（按开始导出时锁定的 rev）。
 * 若照片在导出期间或之后又被修改，photo.rev 会前进，isPhotoExported 自动失效。
 */
export function markExportedEntries(
  find: (id: string) => Photo | undefined,
  entries: readonly ReadyEntry[],
  fallbackRevs?: ReadonlyMap<string, number>,
): string[] {
  const updated: string[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    const id = basePhotoId(entry.id);
    const photo = find(id);
    if (!photo) continue;
    const rev = entry.rev ?? fallbackRevs?.get(id) ?? photo.rev;
    if (photo.exportedRev !== rev) {
      photo.exportedRev = rev;
    }
    if (!seen.has(id)) {
      seen.add(id);
      updated.push(id);
    }
  }
  return updated;
}
