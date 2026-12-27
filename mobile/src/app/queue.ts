// 同时最多两个 Worker 在读。滚动和点按留在主线程。整份 DNG 也在 Worker 里读（role 'full'）。

import type { FullOk, ThumbFail, ThumbOk, ThumbRequest, WorkerReply } from '../workers/thumb';
import { currentGridThumbBox, GRID_THUMB_WIDTH } from './layout';

/**
 * 大屏网格缩略图比 360 解得大的那部分，位图总字节的上限（机主 2026-11-28：照片多时设内存上限）。
 * 2560×1440、2 倍屏一格约 462×308×4 ≈ 570 KB，128 MiB 约 230 张；超过以后新读的照片照旧按 360 解，
 * 所以 1,000+ 张时总量最多比今天多这 128 MiB。小版式永远是 360，不进这本账。
 */
export const BIG_THUMB_BYTES = 128 << 20;

/** 按请求的宽估一张缩略图最多多大：Worker 为盖住格高最多把宽放到 2 倍（见 thumb.ts 的 coverWidth），竖拍 2:3 时高是宽的 1.5 倍。 */
function thumbBytes(width: number): number {
  return 2 * width * Math.ceil(width * 1.5) * 4;
}

/** 发出去的大缩略图（弱引用，不拦回收）；close() 以后宽高变 0，就不再算。 */
export class BigThumbBudget {
  private readonly live = new Set<WeakRef<ImageBitmap>>();
  private reserved = 0;
  private readonly limit: number;

  constructor(limit = BIG_THUMB_BYTES) {
    this.limit = limit;
  }

  /** 还活着的大缩略图字节数，顺手丢掉已经关掉或回收的。 */
  bytes(): number {
    let total = 0;
    for (const ref of this.live) {
      const bitmap = ref.deref();
      if (!bitmap || bitmap.width <= 0 || bitmap.height <= 0) {
        this.live.delete(ref);
        continue;
      }
      total += bitmap.width * bitmap.height * 4;
    }
    return total;
  }

  /** 按 `want` 解一张现在放不放得下（只看，不占）。 */
  room(want: number): boolean {
    return want > GRID_THUMB_WIDTH && this.bytes() + this.reserved + thumbBytes(want) <= this.limit;
  }

  /** 想按 `want` 解一张：放得下就先占上并返回 `want`，放不下返回 360。 */
  take(want: number): number {
    if (want <= GRID_THUMB_WIDTH) return GRID_THUMB_WIDTH;
    const need = thumbBytes(want);
    if (this.bytes() + this.reserved + need > this.limit) return GRID_THUMB_WIDTH;
    this.reserved += need;
    return want;
  }

  /** 那张读回来了（或没读成）：放掉预占，真拿到大位图就记上。 */
  settle(width: number, bitmap: ImageBitmap | null): void {
    if (width <= GRID_THUMB_WIDTH) return;
    this.reserved = Math.max(0, this.reserved - thumbBytes(width));
    if (bitmap && bitmap.width > GRID_THUMB_WIDTH) this.live.add(new WeakRef(bitmap));
  }

  stats(): { bytes: number; reserved: number; limit: number; count: number } {
    const bytes = this.bytes();
    return { bytes, reserved: this.reserved, limit: this.limit, count: this.live.size };
  }
}

type Reply = WorkerReply;

interface Job {
  file: File;
  role: ThumbRequest['role'];
  width: number;
  /** 要盖住的格高（设备像素）；0 只按宽解。 */
  height: number;
  /** 网格缩略图：宽高到真发给 Worker 时才定（按那时的窗口和字节账），排队时不占账。 */
  grid: boolean;
  resolve: (reply: Reply) => void;
}

export class ThumbQueue {
  private readonly idle: Worker[] = [];
  private readonly alive = new Set<Worker>();
  private readonly everReplied = new WeakSet<Worker>();
  private readonly jobs: Job[] = [];
  private readonly pending = new Map<number, { worker: Worker; job: Job }>();
  private readonly limit: number;
  private respawns = 0;
  private seq = 1;
  private closed = false;
  private broken = false;
  readonly budget = new BigThumbBudget();

  constructor(limit = 2) {
    this.limit = Math.max(1, limit);
    for (let i = 0; i < this.limit; i++) {
      try {
        this.idle.push(this.make());
      } catch {
        /* 构造失败留在下方统一判定 */
      }
    }
    if (this.alive.size === 0) this.broken = true;
  }

  /**
   * `urgent` 插到队首：编辑器要的大图不排在缩略图后面。
   * 不给宽度就是网格缩略图：小版式 360；大屏按格宽 × 设备像素比解，受 `BIG_THUMB_BYTES` 管着。
   */
  run(file: File, role: 'jpg' | 'dng', width?: number, urgent = false): Promise<ThumbOk | ThumbFail> {
    return this.send(file, role, width ?? GRID_THUMB_WIDTH, urgent, width === undefined) as Promise<ThumbOk | ThumbFail>;
  }

  /** 整份文件，Worker 里读完转移过来。 */
  read(file: File): Promise<FullOk | ThumbFail> {
    return this.send(file, 'full', 0, true) as Promise<FullOk | ThumbFail>;
  }

  private send(file: File, role: ThumbRequest['role'], width: number, urgent: boolean, grid = false): Promise<Reply> {
    const kind = role === 'full' ? 'full' : 'thumb';
    return new Promise((resolve) => {
      if (this.closed || this.broken) {
        resolve({ kind, name: file.name, id: 0, ok: false, gone: false });
        return;
      }
      const job: Job = {
        file,
        role,
        width,
        height: 0,
        grid,
        resolve: (reply) => {
          // 发出去时占的账放掉；真拿到大位图就记上。没发出去（取消、关掉）的 job.width 还是 360，不用记。
          if (job.grid) this.budget.settle(job.width, reply.kind === 'thumb' && reply.ok ? reply.bitmap : null);
          resolve(reply);
        },
      };
      if (urgent) this.jobs.unshift(job);
      else this.jobs.push(job);
      this.pump();
    });
  }

  /** 还没开始的丢掉。已经在读的那一两个让它读完。 */
  cancel(): void {
    const queued = this.jobs.splice(0);
    for (const job of queued) job.resolve({ kind: job.role === 'full' ? 'full' : 'thumb', name: job.file.name, id: 0, ok: false, gone: true });
  }

  stop(): void {
    this.closed = true;
    this.cancel();
    for (const worker of this.alive) {
      worker.onmessage = null;
      worker.onerror = null;
      worker.terminate();
    }
    this.alive.clear();
    this.idle.length = 0;
    this.pending.clear();
  }

  private evict(worker: Worker): void {
    this.alive.delete(worker);
    const idx = this.idle.indexOf(worker);
    if (idx >= 0) this.idle.splice(idx, 1);
    worker.onmessage = null;
    worker.onerror = null;
    worker.terminate();
    for (const [id, pending] of [...this.pending]) {
      if (pending.worker !== worker) continue;
      this.pending.delete(id);
      pending.job.resolve({ kind: pending.job.role === 'full' ? 'full' : 'thumb', name: pending.job.file.name, id, ok: false, gone: false });
    }
    // 只有曾经正常回包过的 Worker 才允许有界重建；模块脚本加载失败的实例直接淘汰，避免死循环重启或卡死。
    if (!this.closed && this.everReplied.has(worker) && this.respawns < this.limit * 2) {
      this.respawns += 1;
      try {
        this.idle.push(this.make());
      } catch {
        /* 重建失败不再补入空闲池 */
      }
    }
    if (this.alive.size === 0) {
      this.broken = true;
      const queued = this.jobs.splice(0);
      for (const job of queued) {
        job.resolve({ kind: job.role === 'full' ? 'full' : 'thumb', name: job.file.name, id: 0, ok: false, gone: false });
      }
      return;
    }
    this.pump();
  }

  private make(): Worker {
    const worker = new Worker(new URL('../workers/thumb.ts', import.meta.url), { type: 'module' });
    this.alive.add(worker);
    worker.onmessage = (event: MessageEvent<Reply>) => {
      this.everReplied.add(worker);
      const pending = this.pending.get(event.data.id);
      if (!pending) return;
      this.pending.delete(event.data.id);
      if (!this.closed && this.alive.has(pending.worker)) this.idle.push(pending.worker);
      pending.job.resolve(event.data);
      this.pump();
    };
    worker.onerror = () => {
      this.evict(worker);
    };
    return worker;
  }

  private pump(): void {
    while (!this.closed && !this.broken && this.idle.length && this.jobs.length) {
      const worker = this.idle.pop();
      const job = this.jobs.shift();
      if (!worker || !job) return;
      const id = this.seq++;
      if (job.grid) {
        const box = currentGridThumbBox();
        job.width = this.budget.take(box.width);
        job.height = job.width > GRID_THUMB_WIDTH ? box.height : 0;
      }
      this.pending.set(id, { worker, job });
      const message: ThumbRequest = { id, file: job.file, role: job.role, width: job.width, height: job.height };
      try {
        worker.postMessage(message);
      } catch {
        this.evict(worker);
      }
    }
  }
}

/** 不用这次读的结果了：放掉里面的位图。 */
export function dropReply(reply: ThumbOk | ThumbFail): void {
  if (reply.ok && reply.bitmap) reply.bitmap.close();
}
