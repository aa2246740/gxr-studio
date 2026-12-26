import type { Photo } from './model';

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
