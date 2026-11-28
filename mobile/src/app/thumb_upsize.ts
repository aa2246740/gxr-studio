// 窗口往大拉、跨过大屏线（layout.ts 的 BIG_SCREEN_QUERY）以后，网格上看得见、还是按小格子解的缩略图按大屏格子重解一次。
// 只解看得见的那几张（之后滚到的再解），走 ThumbQueue 的网格缩略图通道，宽高到真发给 Worker 时才定，受 BIG_THUMB_BYTES 管着。
// 往小拉不用管：大位图缩着画照样清楚。只在网格上换位图；编辑器开着时 photo.bitmap 还在显卡和裁剪里用，晚到的结果丢掉。

import type { ThumbFail, ThumbOk } from '../workers/thumb';
import { BIG_SCREEN_QUERY, currentGridThumbBox, isBigScreen } from './layout';
import type { Photo } from './model';
import { dropReply, type ThumbQueue } from './queue';

export interface UpsizeHost {
  photo(id: string): Photo | undefined;
  /** 读照片的那一轮（清空、重新选照片时加一）。 */
  session(): number;
  onGrid(): boolean;
  /** 还是同一个照片对象、同一个版本、同一个文件。 */
  current(photo: Photo, version: number, file: File): boolean;
  /** 网格上就地重画这一格。 */
  repaint(id: string): void;
}

const SETTLE_MS = 120;

/** 这张照片下一次重解该读哪个文件：先相机 JPG，再 DNG；解不出图的文件（`empty`）跳过。 */
export function upsizeSource(photo: Pick<Photo, 'jpg' | 'dng'>, empty: WeakSet<File>): File | null {
  for (const file of [photo.jpg, photo.dng]) if (file && !empty.has(file)) return file;
  return null;
}

/**
 * 按网格缩略图通道重解一张。相机 JPG 解不出图时（当初网格上画的就是 DNG 那张，见 boot.ts readPhoto）记下这份 JPG，改解 DNG。
 * 返回用到的文件和结果；两份都解不出图时返回 null。
 */
export async function decodeGrid(
  queue: Pick<ThumbQueue, 'run'>,
  photo: Pick<Photo, 'jpg' | 'dng'>,
  empty: WeakSet<File>,
): Promise<{ file: File; reply: ThumbOk | ThumbFail } | null> {
  for (let file = upsizeSource(photo, empty); file; file = upsizeSource(photo, empty)) {
    const reply = await queue.run(file, file === photo.jpg ? 'jpg' : 'dng');
    if (!(reply.ok && !reply.bitmap)) return { file, reply };
    empty.add(file);
  }
  return null;
}

export function watchThumbUpsize(queue: ThumbQueue, host: UpsizeHost): void {
  if (typeof matchMedia !== 'function' || typeof document === 'undefined') return;
  const pending = new Set<Photo>();
  /** 解出来没有图的文件（相机 JPG 坏了之类），不再试它。 */
  const empty = new WeakSet<File>();
  let timer = 0;

  const upsize = async (photo: Photo): Promise<void> => {
    const version = photo.version;
    const session = host.session();
    pending.add(photo);
    const got = await decodeGrid(queue, photo, empty).finally(() => pending.delete(photo));
    if (!got) return;
    const { file, reply } = got;
    const old = photo.bitmap;
    const fresh = reply.ok ? reply.bitmap : null;
    const bigger = Boolean(fresh && old && fresh.width > old.width && fresh.height >= old.height);
    if (!bigger || !old || session !== host.session() || !host.current(photo, version, file) || !host.onGrid()) {
      dropReply(reply);
      return;
    }
    photo.bitmap = fresh;
    old.close();
    host.repaint(photo.id);
  };

  const scan = (): void => {
    timer = 0;
    if (!isBigScreen() || !host.onGrid()) return;
    const scroller = document.querySelector<HTMLElement>('.gscroll');
    if (!scroller) return;
    const view = scroller.getBoundingClientRect();
    const box = currentGridThumbBox();
    for (const cell of scroller.querySelectorAll<HTMLElement>('.cell[data-id]')) {
      const r = cell.getBoundingClientRect();
      if (r.bottom <= view.top || r.top >= view.bottom || r.width <= 0) continue;
      const photo = host.photo(cell.dataset.id ?? '');
      const bmp = photo?.bitmap;
      if (!photo || !bmp || photo.status !== 'ready' || pending.has(photo) || !upsizeSource(photo, empty)) continue;
      if (bmp.width >= box.width && bmp.height >= box.height) continue;
      // 字节账满了就不排：照样只能按 360 解，白读一遍。
      if (!queue.budget.room(box.width)) return;
      upsize(photo).catch(() => undefined);
    }
  };

  const later = (): void => {
    if (timer) window.clearTimeout(timer);
    timer = window.setTimeout(scan, SETTLE_MS);
  };

  matchMedia(BIG_SCREEN_QUERY).addEventListener('change', (event) => {
    if (event.matches) later();
  });
  // 编辑器开着时跨过大屏线，扫描什么也不做；回到网格（.app 的 data-screen 换成 grid）时补扫一次，一屏放得下、不用滚的图库也能变清楚。
  if (typeof MutationObserver === 'function') {
    new MutationObserver((records) => {
      const back = records.some(
        (r) => r.target instanceof HTMLElement && r.target.classList.contains('app') && r.oldValue !== 'grid' && r.target.dataset.screen === 'grid',
      );
      if (back && isBigScreen()) later();
    }).observe(document.documentElement, { subtree: true, attributes: true, attributeFilter: ['data-screen'], attributeOldValue: true });
  }
  // 滚动事件不冒泡，在 document 上用捕获接网格滚动区的。
  document.addEventListener(
    'scroll',
    (event) => {
      if (event.target instanceof HTMLElement && event.target.classList.contains('gscroll') && isBigScreen()) later();
    },
    { capture: true, passive: true },
  );
}
