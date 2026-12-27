// 导出队列、暂存成片与失败保留状态机（不碰 DOM，供 ExportFlow 与单元测试共用）。
// 覆盖：双击去重、批次结束后自动推进排队、失败保留与重试、已共享分批不重复提供、运行中保存已做好成片。

import { cloneExportPreset, presetFingerprint, type ExportPreset } from '../lib/export_presets';
import type { ExportQuality, ExportSize } from '../lib/export_request';
import { halfframeFileCount, normalizedHalfframeMode, type HalfframeMode } from '../lib/halfframe';
import type { Failure, ItemState, Phase } from './export_batch';
import type { PhotoExportState, ReadyEntry } from './export_ready';

export interface ExportOptions {
  size: ExportSize;
  quality: ExportQuality;
  hdr: boolean;
  halfframe?: HalfframeMode;
  /** 发起导出那一刻冻结的出片样式快照（null / undefined = 按照片当前设置）。排队与重试始终沿用该快照。 */
  preset?: ExportPreset | null;
  /** 预设确定性指纹，供就绪态复用校验与失败分组使用。 */
  presetFp?: string;
}

/** 照片在队列里要用到的几样：`rev` 是编辑版本，做好以后又改过就算过期（2026-11-30）。 */
export interface QueuePhoto {
  id: string;
  diptych?: boolean;
  rev?: number;
}

export interface QueuedJob<TPhoto extends QueuePhoto> {
  photos: TPhoto[];
  options: ExportOptions;
  /** 保留失败重试时精确限定要重做的条目 id（如 `<photoId>#half:2`），绝不重做同双联里已成功的文件。 */
  onlyIds?: string[];
}

export interface CarriedFailure<TPhoto extends QueuePhoto> {
  failure: Failure;
  photo: TPhoto;
  options: ExportOptions;
}

export interface ActiveBatchView {
  phase: Phase;
  states: ReadonlyMap<string, ItemState>;
  failures: ReadonlyMap<string, Failure>;
  staged: ReadonlyArray<{ id: string; file: File }>;
  /** 开始这一批时每张照片的编辑版本（照片 id → rev）；没有就不比。 */
  revs?: ReadonlyMap<string, number>;
  /** 开始这一批时锁定的出片样式指纹；没有就不比。 */
  presetFp?: string;
  savedCount(): number;
}

/** 做好的版本不比现在旧（不知道版本的当作没过期）。 */
function revFresh(made: number | undefined, now: number | undefined): boolean {
  return made === undefined || now === undefined || made >= now;
}

/** 做好的样式指纹和当前激活样式一致（任意一边未提供时按兼容放行）。 */
function presetFresh(made: string | undefined, now: string | undefined): boolean {
  return made === undefined || now === undefined || made === now;
}

function optionPresetFp(o: ExportOptions): string {
  return o.presetFp ?? presetFingerprint(o.preset ?? null);
}

function cloneOptions(o: ExportOptions): ExportOptions {
  const preset = cloneExportPreset(o.preset ?? null);
  return {
    ...o,
    preset,
    presetFp: o.presetFp ?? presetFingerprint(preset),
  };
}

const HALFFRAME_ENTRY_SUFFIX = /#half:[12]$/;

/** 拆出单格后的批次条目 id（`<photoId>#half:1` / `#half:2`）还原为原照片 id；普通照片（即使含 `#`）原样返回。 */
export function basePhotoId(entryId: string): string {
  return entryId.replace(HALFFRAME_ENTRY_SUFFIX, '');
}

function optionsKey(o: ExportOptions): string {
  return `${o.size}|${o.quality}|${o.hdr ? '1' : '0'}|${normalizedHalfframeMode(o.halfframe)}|${optionPresetFp(o)}`;
}

export class ExportQueueState<TPhoto extends QueuePhoto> {
  /** 前一批已完成、还没存进相册的成片（绝不含已经共享过的分批）。 */
  carryover: ReadyEntry[] = [];
  /** 当前批次在跑（或停在待存上限）时排队的导出任务。 */
  pendingQueue: QueuedJob<TPhoto>[] = [];
  /** 前一批保留下来的失败项及当时的照片/选项，用于展示失败原因与再次重试。 */
  readonly carriedFailures = new Map<string, CarriedFailure<TPhoto>>();
  /** 当前就绪条多批共享里已经成功交出的条目 id，切到新导出时绝不再拷进 carryover。 */
  readonly sharedIds = new Set<string>();
  /** 尚未共享的当前分批计划：记录规划时已排除的 sharedIds 快照，正常翻批序号稳定，条目变更时按未交出重排。 */
  chunks: number[][] = [];
  chunk = 0;
  private chunkSig = '';
  private chunkExcluded = new Set<string>();

  /**
   * 改过以后从主按钮重新导出的照片（照片 id → 那时的 rev）：比它旧的成片作废，不再交出，也不再拷进 carryover，
   * 免得就绪条同时（或先）给出改之前的那份。
   */
  private readonly superseded = new Map<string, number>();
  /** 因切换/修改/删除出片样式而作废的批次条目（按批次实例隔离，不误伤之后重新用同样式导出的新批次）。 */
  private droppedBatchPhotos = new WeakMap<ActiveBatchView, Set<string>>();
  /** 因切换/修改/删除出片样式而整体作废的批次（含切换时仍在 running、之后才陆续 ok 的条目）。 */
  private droppedPresetBatches = new WeakSet<ActiveBatchView>();
  /** 切换样式后用户显式点「重试」的整批新任务：在再次切换样式前不被 dropStale 误删。 */
  private retryExemptBatches = new WeakSet<ActiveBatchView>();
  /** 切换样式后在原批次上显式点「重试」的精确条目 id（如 `p1#half:2`）：不放行同照片其他已作废子条目。 */
  private retryExemptEntries = new WeakMap<ActiveBatchView, Set<string>>();
  /** 已通过 preserveBatch 移入 carryover 的显式重试成片：在再次切换样式前不被 dropStale 误删。 */
  private retryExemptFiles = new WeakSet<File>();
  /** 因预设作废而不再提供的 File 对象引用（按 File 身份跟踪，浅拷贝 ReadyEntry 同样能拦住）。 */
  private droppedFiles = new WeakSet<File>();
  /** 做好以后又改过、成片作废了、还没重做的照片 id：下一次从就绪条交出以后一起重做（就绪条收起就忘掉）。 */
  private readonly owed = new Set<string>();
  private currentOptions: ExportOptions | null = null;
  private currentPhotos = new Map<string, TPhoto>();
  private carriedSaved = 0;

  queuedCount(): number {
    return this.pendingQueue.reduce(
      (sum, job) => sum + (job.onlyIds ? job.onlyIds.length : halfframeFileCount(job.photos, job.options.halfframe)),
      0,
    );
  }

  carryoverBytes(): number {
    return this.carryover.reduce((sum, item) => sum + item.file.size, 0);
  }

  savedCount(batch: ActiveBatchView | null): number {
    const inBatch = batch ? batch.savedCount() : 0;
    return this.carriedSaved + inBatch + this.sharedIds.size;
  }

  /**
   * 判断某张照片是否正在导出或排队等待导出（批次停止后不再算进行中）。给了 `rev` 或 `presetFp` 时，
   * 正在跑/排队的那份是改之前或旧样式开始的就不算：主按钮要能在它后面排一次新导出。
   */
  isInProgress(id: string, batch: ActiveBatchView | null, rev?: number, presetFp?: string): boolean {
    if (!id) return false;
    for (const job of this.pendingQueue) {
      if (job.photos.some((p) => p.id === id) && presetFresh(optionPresetFp(job.options), presetFp)) return true;
    }
    if (batch && (batch.phase === 'running' || batch.phase === 'held')) {
      if (!presetFresh(batch.presetFp, presetFp)) return false;
      const made = batch.revs?.get(id);
      for (const [entryId, state] of batch.states) {
        if (basePhotoId(entryId) === id && (state === 'wait' || state === 'run')) {
          return !this.isBatchPhotoDropped(batch, id) && this.currentRev(id, made) && revFresh(made, rev);
        }
      }
    }
    return false;
  }

  /**
   * 判断某张照片是否已做好成片且尚未存进相册（只计入未共享的 carryover 或 ok 条目）。
   * 给了 `rev` 或 `presetFp` 时，做好以后又改过或切了出片样式的旧成片不算。
   */
  isReadyUnsaved(id: string, batch: ActiveBatchView | null, rev?: number, presetFp?: string): boolean {
    if (!id) return false;
    if (
      this.carryover.some(
        (entry) =>
          !this.sharedIds.has(entry.id) &&
          basePhotoId(entry.id) === id &&
          this.current(entry) &&
          revFresh(entry.rev, rev) &&
          presetFresh(entry.presetFp, presetFp),
      )
    ) {
      return true;
    }
    if (batch && batch.phase !== 'closed') {
      if (this.isBatchPhotoDropped(batch, id) || !presetFresh(batch.presetFp, presetFp)) return false;
      const made = batch.revs?.get(id);
      if (!this.currentRev(id, made) || !revFresh(made, rev)) return false;
      for (const [entryId, state] of batch.states) {
        if (basePhotoId(entryId) === id && state === 'ok' && !this.sharedIds.has(entryId)) return true;
      }
    }
    return false;
  }

  /** 区分「正在导出/排队」「已做好待存」「未加入」三态，避免导出中误报「已做好」。 */
  photoExportState(id: string, batch: ActiveBatchView | null, rev?: number, presetFp?: string): PhotoExportState {
    if (this.isInProgress(id, batch, rev, presetFp)) return 'busy';
    if (this.isReadyUnsaved(id, batch, rev, presetFp)) return 'ready';
    return 'idle';
  }

  /** 判断某张照片是否正在导出、已排队，或已做好（做好以后没再改、样式也没换）但还没存进相册。 */
  isQuickBlocked(id: string, batch: ActiveBatchView | null, rev?: number, presetFp?: string): boolean {
    return this.photoExportState(id, batch, rev, presetFp) !== 'idle';
  }

  /**
   * 就绪条要交出的全部成片：同一张照片在新批次里又做好了，就只交新的（旧的留着备用，直到新的做好）；
   * 改过或切换出片样式后作废的旧成片不再给。
   */
  readyEntries(
    carried: readonly ReadyEntry[],
    current: readonly ReadyEntry[],
    batch?: ActiveBatchView | null,
    activePresetFp?: string,
    excludeShared = false,
  ): ReadyEntry[] {
    const fresh = new Set(current.map((e) => e.id));
    const keep = (e: ReadyEntry, b?: ActiveBatchView | null) =>
      (!excludeShared || !this.sharedIds.has(e.id)) && this.current(e, b, activePresetFp);
    const currentFiltered = current.filter((e) => keep(e, batch));
    const carriedFiltered = carried.filter((e) => !fresh.has(e.id) && keep(e));
    return [...carriedFiltered, ...currentFiltered];
  }

  resetChunks(): void {
    this.chunks = [];
    this.chunk = 0;
    this.chunkSig = '';
    this.chunkExcluded = new Set<string>();
  }

  /**
   * 同步就绪条分批计划：原计划里的条目未变时保持批号稳定；一旦有条目被编辑/切样式作废，
   * 立即排除已经共享过的 `sharedIds`，仅按剩余未交出条目重新分批，绝不再次提供已共享文件。
   */
  planReadyChunks(allEntries: readonly ReadyEntry[], makeChunks: (sizes: number[]) => number[][]): ReadyEntry[] {
    const basis = this.chunkExcluded.size ? allEntries.filter((e) => !this.chunkExcluded.has(e.id)) : [...allEntries];
    const sig = basis.map((e) => e.id).join('\0');
    if (this.chunks.length > 0 && sig === this.chunkSig) return basis;
    const excluded = new Set(this.sharedIds);
    const unshared = excluded.size ? allEntries.filter((e) => !excluded.has(e.id)) : [...allEntries];
    this.chunkExcluded = excluded;
    if (unshared.length) {
      this.chunks = makeChunks(unshared.map((e) => e.file.size));
      this.chunk = 0;
      this.chunkSig = unshared.map((e) => e.id).join('\0');
    } else {
      this.chunks = [];
      this.chunk = 0;
      this.chunkSig = '';
    }
    return unshared;
  }

  /** held 批次待存成片全部作废时：仅将已共享条目转入已保存计数，去重同 id 避免与 batch.savedCount 双算。 */
  releaseEmptyHeld(batch: ActiveBatchView): ReadonlySet<string> {
    const batchShared = new Set<string>();
    for (const id of this.sharedIds) {
      if (batch.states.has(id)) batchShared.add(id);
    }
    let carryShared = 0;
    for (const entry of this.carryover) {
      if (this.sharedIds.has(entry.id) && !batchShared.has(entry.id)) carryShared += 1;
    }
    this.carryover = [];
    this.carriedSaved += carryShared;
    this.sharedIds.clear();
    this.resetChunks();
    return batchShared;
  }

  /** 快捷「存到相册」去重：忽略已在运行、排队或待存中（未改且同样式）的照片，同时去除本次重复 id。 */
  filterQuickPhotos(photos: readonly TPhoto[], batch: ActiveBatchView | null, presetFp?: string): TPhoto[] {
    const seen = new Set<string>();
    const out: TPhoto[] = [];
    for (const photo of photos) {
      if (seen.has(photo.id)) continue;
      seen.add(photo.id);
      if (this.isQuickBlocked(photo.id, batch, photo.rev, presetFp)) continue;
      out.push(photo);
    }
    return out;
  }

  /**
   * 这几张改过或切了样式以后要重新导出：旧成片作废（carryover 里的马上去掉，批次里的不再交出、不再拷进 carryover）。
   * 新的那份做好之前就绪条不给旧的；永远不同时给两份。
   */
  supersede(photos: readonly TPhoto[], batch?: ActiveBatchView | null, nextPresetFp?: string): void {
    const targetIds = new Set<string>();
    for (const photo of photos) {
      targetIds.add(photo.id);
      if (photo.rev === undefined) continue;
      this.superseded.set(photo.id, Math.max(photo.rev, this.superseded.get(photo.id) ?? photo.rev));
    }
    this.carryover = this.carryover.filter((entry) => {
      if (!this.current(entry)) return false;
      if (nextPresetFp !== undefined && targetIds.has(basePhotoId(entry.id)) && !presetFresh(entry.presetFp, nextPresetFp)) {
        this.droppedFiles.add(entry.file);
        return false;
      }
      return true;
    });
    if (batch && nextPresetFp !== undefined && !presetFresh(batch.presetFp, nextPresetFp)) {
      for (const id of targetIds) this.markBatchPhotoDropped(batch, id);
    }
  }

  /**
   * 用户在切换样式后显式点击「重试」：放行本次重试直到下一次再切换样式。
   * 传 `retryEntryIds`（原批次内重做失败子项）时仅按精确条目 id 豁免，绝不放行同照片（如半格 `#half:1` / 双联）其余已作废条目。
   */
  markBatchRetryExempt(batch: ActiveBatchView | null, retryEntryIds?: readonly string[]): void {
    if (!batch) return;
    if (retryEntryIds && retryEntryIds.length) {
      let set = this.retryExemptEntries.get(batch);
      if (!set) {
        set = new Set();
        this.retryExemptEntries.set(batch, set);
      }
      for (const entryId of retryEntryIds) set.add(entryId);
      return;
    }
    this.retryExemptBatches.add(batch);
  }

  /**
   * 切换/修改/删除激活的出片样式时立即失效所有指纹不匹配的未共享产物（不加入 owed，等待用户主动点导出）。
   * 正在 running 的批次继续跑完而不强行 cancel，但同时打上批次作废标记并失效已 ok 与后续 ok 条目，
   * 防止跑完进入 ready 后经就绪条/preserveBatch/share 把旧样式文件交出去。
   */
  invalidateForPresetChange(batch: ActiveBatchView | null, activePresetFp: string, fromUserSwitch = false): string[] {
    const prevBatchExempt = fromUserSwitch && batch ? this.retryExemptBatches.has(batch) : false;
    const prevEntryExempt = fromUserSwitch && batch ? this.retryExemptEntries.get(batch) : undefined;
    if (fromUserSwitch) {
      this.retryExemptBatches = new WeakSet();
      this.retryExemptEntries = new WeakMap();
      this.retryExemptFiles = new WeakSet();
    }
    const dropped = new Set<string>();
    this.carryover = this.carryover.filter((entry) => {
      if (this.retryExemptFiles.has(entry.file)) return true;
      if (!this.sharedIds.has(entry.id) && !presetFresh(entry.presetFp, activePresetFp)) {
        dropped.add(basePhotoId(entry.id));
        this.droppedFiles.add(entry.file);
        return false;
      }
      return true;
    });
    if (batch && batch.phase !== 'closed' && !this.retryExemptBatches.has(batch) && !presetFresh(batch.presetFp, activePresetFp)) {
      this.droppedPresetBatches.add(batch);
      const exempt = this.retryExemptEntries.get(batch);
      for (const item of batch.staged) {
        if (!this.sharedIds.has(item.id) && !exempt?.has(item.id)) this.droppedFiles.add(item.file);
      }
      for (const [entryId, state] of batch.states) {
        if (this.sharedIds.has(entryId) || exempt?.has(entryId)) continue;
        if (state === 'ok' || state === 'run' || state === 'wait') {
          const id = basePhotoId(entryId);
          const wasExempt = prevBatchExempt || (prevEntryExempt?.has(entryId) ?? false);
          const already = !wasExempt && (this.droppedBatchPhotos.get(batch)?.has(id) ?? false);
          this.markBatchPhotoDropped(batch, id);
          if (state === 'ok' && !already) dropped.add(id);
        }
      }
    }
    return [...dropped];
  }

  /**
   * 就绪条里（carryover 和这一批做好的）做好以后又改过的照片：成片作废（同 supersede），记下欠一次重做。返回这几张。
   * 传入 `activePresetFp` 时同时失效与当前预设指纹不匹配的已完成待存条目（预设失效不自动记入 owed）。
   */
  dropStale(
    batch: ActiveBatchView | null,
    photoNow: (id: string) => TPhoto | undefined,
    activePresetFp?: string,
  ): TPhoto[] {
    const made = new Map<string, number | undefined>();
    for (const entry of this.carryover) {
      if (this.current(entry) && !this.sharedIds.has(entry.id)) made.set(basePhotoId(entry.id), entry.rev);
    }
    if (batch && batch.phase !== 'closed') {
      for (const [entryId, state] of batch.states) {
        const id = basePhotoId(entryId);
        if (
          state === 'ok' &&
          !this.sharedIds.has(entryId) &&
          (this.isRetryExempt(batch, entryId) || !this.isBatchPhotoDropped(batch, id)) &&
          this.currentRev(id, batch.revs?.get(id))
        ) {
          made.set(id, batch.revs?.get(id));
        }
      }
    }
    const stale: TPhoto[] = [];
    for (const [id, rev] of made) {
      const photo = photoNow(id);
      if (photo && !revFresh(rev, photo.rev)) stale.push(photo);
    }
    this.supersede(stale);
    for (const photo of stale) this.owed.add(photo.id);
    if (activePresetFp !== undefined) {
      const presetDropped = this.invalidateForPresetChange(batch, activePresetFp);
      const seen = new Set(stale.map((p) => p.id));
      for (const id of presetDropped) {
        if (seen.has(id)) continue;
        const photo = photoNow(id);
        if (photo) {
          seen.add(id);
          stale.push(photo);
        }
      }
    }
    return stale;
  }

  /** 取出欠着重做的照片 id（取完就清空）。 */
  takeOwed(): string[] {
    const ids = [...this.owed];
    this.owed.clear();
    return ids;
  }

  /** 这几张要导出了：不再欠重做。 */
  forgetOwed(ids: readonly string[]): void {
    for (const id of ids) this.owed.delete(id);
  }

  /** 这份成片没有被改过以后的重新导出或样式切换顶掉。 */
  current(entry: ReadyEntry, batch?: ActiveBatchView | null, activePresetFp?: string): boolean {
    if (this.droppedFiles.has(entry.file)) return false;
    const pid = basePhotoId(entry.id);
    const exempt = this.isRetryExempt(batch, entry.id, entry.file);
    if (batch && !exempt && this.isBatchPhotoDropped(batch, pid)) return false;
    if (activePresetFp !== undefined && !exempt && !presetFresh(entry.presetFp, activePresetFp)) {
      return false;
    }
    return this.currentRev(pid, entry.rev);
  }

  private isRetryExempt(batch: ActiveBatchView | null | undefined, entryId?: string, file?: File): boolean {
    if (file && this.retryExemptFiles.has(file)) return true;
    if (!batch) return false;
    if (this.retryExemptBatches.has(batch)) return true;
    return entryId !== undefined && (this.retryExemptEntries.get(batch)?.has(entryId) ?? false);
  }

  private markBatchPhotoDropped(batch: ActiveBatchView, photoId: string): void {
    let set = this.droppedBatchPhotos.get(batch);
    if (!set) {
      set = new Set();
      this.droppedBatchPhotos.set(batch, set);
    }
    set.add(photoId);
  }

  private isBatchPhotoDropped(batch: ActiveBatchView, photoId: string): boolean {
    return this.droppedPresetBatches.has(batch) || (this.droppedBatchPhotos.get(batch)?.has(photoId) ?? false);
  }

  private currentRev(photoId: string, made: number | undefined): boolean {
    const floor = this.superseded.get(photoId);
    return floor === undefined || (made !== undefined && made >= floor);
  }

  private clearCarriedFailuresFor(photos: readonly TPhoto[], onlyIds?: readonly string[]): void {
    if (onlyIds) {
      for (const entryId of onlyIds) this.carriedFailures.delete(entryId);
      return;
    }
    const photoIds = new Set(photos.map((p) => p.id));
    for (const entryId of [...this.carriedFailures.keys()]) {
      if (photoIds.has(basePhotoId(entryId))) this.carriedFailures.delete(entryId);
    }
  }

  beginBatch(photos: readonly TPhoto[], options: ExportOptions, onlyIds?: readonly string[]): void {
    this.sharedIds.clear();
    this.currentOptions = cloneOptions(options);
    this.currentPhotos = new Map(photos.map((p) => [p.id, p]));
    this.clearCarriedFailuresFor(photos, onlyIds);
  }

  /** 把旧批次里「尚未共享」的成片与全部失败保留下来；已经共享过的分批绝不拷回 carryover。 */
  preserveBatch(batch: ActiveBatchView, entries: readonly ReadyEntry[]): void {
    // 先从现有 carryover 里移除已经共享过的条目（切到新导出时不再重复提供）。
    if (this.sharedIds.size) {
      let removedCarry = 0;
      this.carryover = this.carryover.filter((entry) => {
        if (!this.sharedIds.has(entry.id)) return true;
        removedCarry += 1;
        return false;
      });
      // 把本批次里已共享但尚未调用 release() 标成 saved 的条目计入 carriedSaved。
      const batchShared = entries.filter((e) => this.sharedIds.has(e.id)).length;
      this.carriedSaved += removedCarry + batchShared;
    }
    this.carriedSaved += batch.savedCount();

    for (const entry of entries) {
      if (this.sharedIds.has(entry.id) || !this.current(entry, batch)) continue;
      if (this.isRetryExempt(batch, entry.id, entry.file)) this.retryExemptFiles.add(entry.file);
      const idx = this.carryover.findIndex((c) => c.id === entry.id);
      if (idx >= 0) this.carryover[idx] = entry;
      else this.carryover.push(entry);
    }

    if (this.currentOptions) {
      for (const [id, failure] of batch.failures) {
        const photo = this.currentPhotos.get(basePhotoId(id));
        if (photo) {
          this.carriedFailures.set(id, {
            failure,
            photo,
            options: cloneOptions(this.currentOptions),
          });
        }
      }
    }
    this.sharedIds.clear();
  }

  /** 开始或排队新导出；返回 'queued' 表示已入队，'launch' 表示调用方可立即启动新批次。 */
  enqueueOrPrepareStart(
    photos: TPhoto[],
    options: ExportOptions,
    batch: ActiveBatchView | null,
    batchEntries: (b: ActiveBatchView) => ReadyEntry[],
  ): 'queued' | 'launch' {
    this.clearCarriedFailuresFor(photos);
    if (batch && (batch.phase === 'running' || batch.phase === 'held')) {
      this.pendingQueue.push({ photos, options: cloneOptions(options) });
      return 'queued';
    }
    if (batch && batch.phase !== 'closed') {
      this.preserveBatch(batch, batchEntries(batch));
    } else if (!this.carryover.length) {
      this.carriedSaved = 0; // 上一轮都存完了：这是新的一轮，「已存」从 0 数
    }
    this.beginBatch(photos, options);
    return 'launch';
  }

  /**
   * 批次进入任意非运行、非 held 状态（含失败后 ready、closed、stopped）且队列里还有任务时，
   * 保留旧批次未共享的成片和失败项，并取出下一项立即执行。
   */
  takeNextQueued(
    batch: ActiveBatchView | null,
    batchEntries: (b: ActiveBatchView) => ReadyEntry[],
  ): QueuedJob<TPhoto> | null {
    if (!this.pendingQueue.length) return null;
    if (batch && (batch.phase === 'running' || batch.phase === 'held')) return null;
    const next = this.pendingQueue.shift() ?? null;
    if (!next) return null;
    if (batch && batch.phase !== 'closed') {
      this.preserveBatch(batch, batchEntries(batch));
    } else if (!this.carryover.length) {
      this.carriedSaved = 0;
    }
    this.beginBatch(next.photos, next.options, next.onlyIds);
    return next;
  }

  /** 多批共享中刚完成一批（还不是最后一批）：记下已共享 id，避免切到新导出时再次提供。 */
  markChunkShared(ids: readonly string[]): void {
    for (const id of ids) this.sharedIds.add(id);
  }

  /** 运行中直接保存 carryover 成片（UX #11）：立刻移出已共享的 carryover 条目，不碰运行中的批次。 */
  consumeCarryover(ids: readonly string[]): void {
    const done = new Set(ids);
    const before = this.carryover.length;
    this.carryover = this.carryover.filter((entry) => !done.has(entry.id));
    this.carriedSaved += before - this.carryover.length;
  }

  /** 最后一批交出后：清空 carryover 与分批共享标记；保留 carriedFailures 以便用户继续重试。 */
  finishShare(): void {
    const carryCount = this.carryover.length;
    this.carryover = [];
    this.sharedIds.clear();
    // carryover 里的条目不在当前 batch.savedCount() 中，计入 carriedSaved。
    this.carriedSaved += carryCount;
  }

  /** 汇总当前保留失败与活动批次失败（同一 id 以当前批次为准）。 */
  allFailures(batch: ActiveBatchView | null): Failure[] {
    const merged = new Map<string, Failure>();
    for (const [id, carried] of this.carriedFailures) merged.set(id, carried.failure);
    if (batch && batch.phase !== 'closed') {
      for (const [id, failure] of batch.failures) merged.set(id, failure);
    }
    return [...merged.values()];
  }

  /** 取出全部保留的失败项，按导出选项分组成可立即启动或入队的重试任务（精确记录失败条目 id，不重做已成功的文件）。 */
  takeCarriedRetryJobs(resolvePhoto?: (photo: TPhoto) => TPhoto): QueuedJob<TPhoto>[] {
    if (!this.carriedFailures.size) return [];
    const grouped = new Map<string, { job: QueuedJob<TPhoto>; seen: Set<string>; onlyIds: Set<string> }>();
    for (const [entryId, item] of this.carriedFailures) {
      const key = optionsKey(item.options);
      let bucket = grouped.get(key);
      if (!bucket) {
        bucket = { job: { photos: [], options: cloneOptions(item.options) }, seen: new Set(), onlyIds: new Set() };
        grouped.set(key, bucket);
      }
      const photo = resolvePhoto ? resolvePhoto(item.photo) : item.photo;
      if (!bucket.seen.has(photo.id)) {
        bucket.seen.add(photo.id);
        bucket.job.photos.push(photo);
      }
      bucket.onlyIds.add(entryId);
    }
    this.carriedFailures.clear();
    return [...grouped.values()].map((b) => ({ ...b.job, onlyIds: [...b.onlyIds] }));
  }

  /** 前一批留下的失败里，读不了、照片还是同一张（没去掉）、这次选回来了的那几行：取出来做成重试任务，别的留着。 */
  takeCarriedRepicks(photoIds: readonly string[], photoNow: (id: string) => TPhoto | undefined): QueuedJob<TPhoto>[] {
    const want = new Set(photoIds);
    const failures = this.carriedFailures;
    const keep = [...failures].filter(([, c]) => c.failure.kind !== 'read' || !want.has(c.photo.id) || photoNow(c.photo.id) !== c.photo);
    if (keep.length === failures.size) return [];
    for (const [id] of keep) failures.delete(id);
    const jobs = this.takeCarriedRetryJobs((p) => photoNow(p.id) ?? p);
    for (const [id, c] of keep) failures.set(id, c);
    return jobs;
  }

  /** 点「停止」：清空排队任务（不留幽灵任务），但保留已做好成片与已有失败。 */
  stop(): void {
    this.pendingQueue = [];
  }

  /** 点「关闭」：清空排队任务、待存成片与失败记录。 */
  dismiss(): void {
    this.pendingQueue = [];
    this.carryover = [];
    this.carriedFailures.clear();
    this.sharedIds.clear();
    this.superseded.clear();
    this.droppedBatchPhotos = new WeakMap();
    this.droppedPresetBatches = new WeakSet();
    this.retryExemptBatches = new WeakSet();
    this.retryExemptEntries = new WeakMap();
    this.retryExemptFiles = new WeakSet();
    this.droppedFiles = new WeakSet();
    this.owed.clear();
    this.currentOptions = null;
    this.currentPhotos.clear();
    this.carriedSaved = 0;
  }

  /** 清空照片：全部重置。 */
  clear(): void {
    this.dismiss();
  }
}
