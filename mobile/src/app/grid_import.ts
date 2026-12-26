import type { TimeGroup } from '../lib/group';
import type { Photo } from './model';

/**
 * 点击分组按钮时先记住标题当前展示的成员再刷待合并进度，避免首图因 EXIF 移入别组后按旧 row key 错点到另一组。
 * 返回刷新后至少保留 2 名原成员且重叠最多的组；唯一最高重叠平手时，仅保留原成员占多数的一组，否则不操作。
 */
export function resolveClickedGroup(
  rowKey: string,
  getGroups: () => ReadonlyMap<string, TimeGroup>,
  flush: () => void,
): TimeGroup | undefined {
  const shownIds = getGroups().get(rowKey)?.ids;
  flush();
  if (!shownIds?.length) return undefined;
  const shown = new Set(shownIds);
  let best: TimeGroup | undefined;
  let bestOverlap = 0;
  let bestMajority = false;
  let tied = false;
  for (const group of getGroups().values()) {
    if (group.ids.length < 2) continue;
    let overlap = 0;
    for (const id of group.ids) if (shown.has(id)) overlap += 1;
    if (overlap < 2) continue;
    const majority = overlap > group.ids.length - overlap;
    if (overlap > bestOverlap) {
      best = group;
      bestOverlap = overlap;
      bestMajority = majority;
      tied = false;
    } else if (overlap === bestOverlap) {
      if (majority !== bestMajority) {
        if (majority) {
          best = group;
          bestMajority = true;
          tied = false;
        }
      } else {
        tied = true;
      }
    }
  }
  return tied ? undefined : best;
}

/** 每个网格一份。只合并导入中的成功通知；存 id，刷新时再查当前照片，不持有文件或位图。 */
export class GridImportProgress {
  private readonly pending = new Set<string>();
  private frame: number | null = null;
  private readingTotal = 0;
  private readonly paint: (ids: readonly string[]) => void;

  constructor(paint: (ids: readonly string[]) => void) {
    this.paint = paint;
  }

  read(photo: Photo, { done, total }: { done: number; total: number }): void {
    // 加选一批时 done 已包含旧照片。第一张、坏片提示和最终计数都不能等下一帧。
    const first = this.readingTotal !== total || done <= 1;
    this.readingTotal = done < total ? total : 0;
    if (first || done >= total || photo.status !== 'ready' || document.hidden) return this.flush(photo.id);
    this.pending.add(photo.id);
    this.frame ??= requestAnimationFrame(() => this.flush());
  }

  /** 同步更新也带上这一帧已读好的照片，避免先显示完成、后重排。 */
  flush(id?: string): void {
    if (id !== undefined) this.pending.add(id);
    if (!this.pending.size) return;
    const ids = [...this.pending];
    this.cancel();
    this.paint(ids);
  }

  /** 全量重排已包含所有变化。离开网格时也在这里取消。 */
  cancel(): void {
    if (this.frame !== null) cancelAnimationFrame(this.frame);
    this.frame = null;
    this.pending.clear();
  }
}
