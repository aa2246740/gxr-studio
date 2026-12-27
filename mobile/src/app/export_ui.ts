// 导出进相册：编辑器单点「存到相册」按记住的选项立即开始导出（不先弹选项表）；「导出选项」从 ⋯ 或 U2「更多」打开。
// 做好后在底栏上方弹出独立就绪条（「第 N 张做好了 · 存进相册」/「N 张做好了 · 存进相册」）；再次导出不丢未存成片（队列 + 暂存）。
// 系统共享面板关闭后自动收起就绪条，不再留一层「好」。

import { ExportCore, calibPack, type RunResult } from '../core/export_api';
import { cloneExportPreset, getActiveExportPreset, presetFingerprint, watchExportPreset } from '../lib/export_presets';
import { hdrAvailable } from '../lib/hdr_text';
import { loadExportHalfframe, loadExportHdr, loadExportQuality, loadExportSize } from '../lib/prefs';
import { isComputer } from '../lib/save_mode';
import { saveSessionCrumb } from '../lib/session_note';
import type { Book } from './book';
import { el } from './dom';
import { ExportBatch, ScreenWake, PAGE_BUDGET_BYTES, STAGE_CAP_BYTES, STAGE_CAP_HDR_BYTES, type BatchHost, type BatchItem } from './export_batch';
import { estimatePeak, type BatchFonts } from './export_budget';
import { exportReceiptText, markExportedEntries, type HandoffKind } from './export_feedback';
import { handOff, handOffChunks, showDownloadBackup, type DownloadBackup } from './export_handoff';
import { mountExportSheet, type OpenedExportSheet } from './export_options';
import { setExportPaused } from './export_pause';
import { calibGate } from './export_calib_wait';
import { dev } from './export_dev';
import { basePhotoId, ExportQueueState, type ExportOptions, type QueuedJob } from './export_queue';
import {
  ExportAnnouncer,
  batchEntriesOf,
  mountExportDock,
  orderedPhotosById,
  paintExportMemory,
  watchEdits,
  paintReadyBar,
  paintRunningSlot,
  stateAnnouncement,
  syncExportSaveButton,
  type ReadyEntry,
} from './export_ready';
import {
  applyAdoptedAndLogos,
  applyHalfframeFirstNeighbors,
  buildExportThumbs,
  cardsFor,
  prepareExportLaunch,
  requestPhoto,
  resolveHalfframeFirstNeighbors,
} from './export_request_prep';
import { ExportDetailsSheet } from './export_sheet';
import { cachedFontPack, ensureFontPack } from './font_loader';
import { logoStore } from './logo_store';
import type { LutBook } from './lut_book';
import { copyFileName, ensureCameraRecipes, needsCameraRecipe, type Photo } from './model';
import { showToast } from './toast';
import './export.css';

export { cardsFor, requestPhoto };

declare const __GXR_BUILD__: string;

/** 导出这边要的 App 接口。 */
export interface ExportApp {
  photos(): Photo[];
  photo(id: string): Photo | undefined;
  session(): number;
  book(): Book;
  lutBook?(): LutBook;
  markGone(id: string, version: number): void;
  onExported?(ids: readonly string[]): void;
}

type View = 'progress' | 'noshare';

const flowByShell = new WeakMap<HTMLElement, ExportFlow>();

/** 打开「导出选项」面板：供编辑器 ⋯ 与 U2「更多」调用，不改 boot.ts / model.ts 接口。 */
export function openExportOptions(shell: HTMLElement, ids: string[], onStart?: () => void): boolean {
  const flow = flowByShell.get(shell);
  if (!flow) return false;
  return flow.openOptions(ids, onStart);
}

/** 用记住的尺寸、品质与 HDR 立即开始导出：供编辑器单点「存到相册」调用。 */
export function startQuickExport(shell: HTMLElement, ids: string[], onStart?: () => void): boolean {
  const flow = flowByShell.get(shell);
  if (!flow) return false;
  return flow.startQuick(ids, onStart);
}

/** 切屏、换照片或展开/收起单带时同步导出条挂载位（单带顶 44pt 槽 vs 收起态/网格态贴底 40pt 条）。 */
export function syncExportDock(shell: HTMLElement): void {
  flowByShell.get(shell)?.syncHost();
}

export class ExportFlow {
  readonly core = new ExportCore();
  private batch: ExportBatch | null = null;
  private dock: HTMLElement | null = null;
  private slotBand: HTMLElement | null = null;
  private sheet: OpenedExportSheet | null = null;
  private readonly detailsSheet: ExportDetailsSheet;
  private readonly announcer: ExportAnnouncer;
  private view: View = 'progress';
  private detailsOpen = false;
  private launchingNext = false;
  private readonly wake = new ScreenWake();
  /** 队列、待存成片与失败保留状态机（供双击去重、失败后续跑、分批不重发与运行中保存共用）。 */
  private readonly queue = new ExportQueueState<Photo>();
  /** 下载兜底的对象 URL 全记在这里，重画、交出、清空、新的一批和批次结束时统一撤销（Sol r1 P2-03）。 */
  private readonly urls = new Set<string>();
  /** 就绪条蓝色主胶囊点下去做的事和它交出哪几张（没有时为 null）：编辑器主按钮在照片没改过时走同一条路。 */
  private pill: { run: () => void; photos: ReadonlySet<string> } | null = null;
  /** 电脑上一次下载几个文件后的兜底链接表：自己抄着文件和 URL，不跟着队列走。 */
  private backup: DownloadBackup | null = null;
  /** 默认校准还在路上时，开始导出前先等它落定（最多几秒，见 export_calib_wait.ts）。 */
  private readonly whenCalib = calibGate(() => this.app.book(), () => this.app.session());

  constructor(
    private readonly shell: HTMLElement,
    private readonly app: ExportApp,
    private readonly perf: HTMLElement | null,
  ) {
    flowByShell.set(shell, this);
    this.detailsSheet = new ExportDetailsSheet(shell);
    this.announcer = new ExportAnnouncer(shell);
    watchEdits(shell, () => this.onEdit());
    watchExportPreset(() => this.onPresetChange());
    const hooks = dev();
    if (hooks) {
      hooks.flow = this;
      hooks.core = this.core;
    }
  }

  current(): ExportBatch | null {
    return this.batch;
  }

  /** 图库多选栏「导出 N 张」：打开多选导出面板。`ids` 按网格顺序排好。 */
  open(ids: string[], onStart?: () => void): void {
    this.openSheet(ids, { onStart });
  }

  /** 编辑器「⋯ → 导出选项」与 U2「更多」：打开「导出选项」面板。 */
  openOptions(ids: string[], onStart?: () => void): boolean {
    return this.openSheet(ids, { title: '导出选项', onStart });
  }

  /** 编辑器单点主按钮：按记住的选项和激活的出片样式开始导出；已做好且未改未换样式直接交出；改过或换样式则重做。 */
  startQuick(ids: string[], onStart?: () => void): boolean {
    const asked = this.orderedPhotos(ids), pill = this.pill;
    if (!asked.length) return false;
    this.closeSheet();
    const fp = presetFingerprint(getActiveExportPreset());
    if (pill && asked.every((p) => pill.photos.has(p.id) && this.queue.photoExportState(p.id, this.batch, p.rev, fp) === 'ready')) { pill.run(); return true; } // 前面不能 await
    this.whenCalib(() => this.quick(ids, onStart));
    return true;
  }

  /** 按记住的选项与激活样式导出这几张，跳过导出/排队中和未改未换样式的就绪照片。 */
  private quick(ids: readonly string[], onStart?: () => void): void {
    const preset = cloneExportPreset(getActiveExportPreset());
    const presetFp = presetFingerprint(preset);
    const photos = this.queue.filterQuickPhotos(this.orderedPhotos([...ids]), this.batch, presetFp);
    if (!photos.length) return this.paint();
    onStart?.();
    const halfframe = photos.some((p) => Boolean(p.diptych)) ? loadExportHalfframe() : 'diptych';
    this.start(photos, {
      size: preset ? preset.size : loadExportSize(),
      quality: preset ? preset.quality : loadExportQuality(),
      hdr: hdrAvailable(photos) && loadExportHdr(),
      halfframe,
      preset,
      presetFp,
    });
  }

  /** 重做做好以后又改过的那几张（排在正在跑的后面）。 */
  private redo(ids: readonly string[]): void { if (ids.length) this.whenCalib(() => this.quick(ids)); }

  /** 用户松手、点按或按键以后：改过的照片的旧成片作废、就绪条重画；主按钮的「已做好」跟着现在的 rev。 */
  private onEdit(): void { if (this.dropStale().length && this.dock) this.paint(); else this.syncSave(); }

  /** 切换、重命名或删除激活的出片样式时：立刻失效不匹配的旧就绪产物，更新主按钮与就绪条。 */
  private onPresetChange(): void {
    const dropped = this.queue.invalidateForPresetChange(this.batch, presetFingerprint(getActiveExportPreset()), true);
    if (dropped.length && this.dock) this.paint();
    else this.syncSave();
  }

  private dropStale(): Photo[] {
    return this.queue.dropStale(this.batch, (id) => this.app.photo(id), presetFingerprint(getActiveExportPreset()));
  }

  /** 交出之前再查一次：点的这几份里有做好以后又改过或切了样式的，就不交了，改成重做或重画。 */
  private redoStale(picked: readonly ReadyEntry[]): boolean {
    this.dropStale();
    const fp = presetFingerprint(getActiveExportPreset());
    if (picked.every((e) => this.queue.current(e, this.batch, fp))) return false;
    const owed = this.queue.takeOwed();
    if (owed.length) this.redo(owed); else this.paint(); // 已经在重做了：只重画
    return true;
  }

  /** 页面进后台时释放空闲导出 Worker（有在跑或挂起批次时不动）。 */
  trimIdle(): void { if (!this.batch || (this.batch.phase !== 'running' && this.batch.phase !== 'held')) this.core.trimIdle(); }

  /** 清空照片：这一批和排队任务全部停下，待存成片与失败全丢，晚到的结果不会再到共享这一步。 */
  clear(): void {
    this.closeSheet();
    this.backup?.close();
    this.backup = null;
    this.detailsSheet.close(false);
    this.queue.clear();
    this.detailsOpen = false;
    this.announcer.forget();
    this.resetChunks();
    this.batch?.cancel();
    this.batch = null;
    this.removeDock();
  }

  private resetChunks(): void {
    this.queue.resetChunks();
  }

  /** 供编辑器/启动器在切屏、换图或展开/收起单带后重挂导出条。 */
  syncHost(): void {
    if (this.dock) this.mountDock(); else this.clearSlotFlag();
    this.syncSave();
  }
  private syncSave(): void { // 编辑器顶栏记着这张的 id（同名的两张 stem 一样）；没有再按 stem 找
    const fp = presetFingerprint(getActiveExportPreset());
    syncExportSaveButton(this.shell, this.dock, (s) => { const id = this.shell.querySelector<HTMLElement>('.screen.editor .nav')?.dataset.photoId ?? this.app.photos().find((p) => p.stem === s)?.id ?? ''; return this.queue.photoExportState(id, this.batch, this.app.photo(id)?.rev, fp); }); }

  /** 现在还没撤销的对象 URL 有几个（开发服务器的测试读）。 */
  liveUrls(): number {
    return this.urls.size;
  }

  private orderedPhotos(ids: string[]): Photo[] {
    return orderedPhotosById(ids, this.app.photos(), (id) => this.app.photo(id));
  }

  private openSheet(ids: string[], opts: { title?: string; onStart?: () => void }): boolean {
    const photos = this.orderedPhotos(ids);
    if (!photos.length) return false;
    this.closeSheet();
    this.sheet = mountExportSheet(
      {
        shell: this.shell,
        core: this.core,
        book: () => this.app.book(),
        lutBook: () => this.app.lutBook?.(),
        cardsFor,
        requestPhoto,
        isBatchClosed: () => !this.batch || this.batch.phase === 'closed',
        onStart: (picked, options) => this.whenCalib(() => this.start(picked, options)),
        onClose: () => this.closeSheet(),
      },
      photos,
      opts,
    );
    return true;
  }

  private revokeUrls(): void {
    for (const url of this.urls) URL.revokeObjectURL(url);
    this.urls.clear();
  }

  private closeSheet(): void {
    if (!this.sheet) return;
    this.sheet.cleanup();
    for (const node of this.sheet.nodes) node.remove();
    this.sheet = null;
  }

  private positionOf(id: string): number | null {
    const base = basePhotoId(id);
    const index = this.app.photos().findIndex((p) => p.id === base);
    return index >= 0 ? index + 1 : null;
  }

  private carryoverEntries(): ReadyEntry[] {
    return this.queue.carryover.map((entry) => ({
      ...entry,
      position: this.positionOf(entry.id) ?? entry.position,
    }));
  }

  private batchEntries(batch: ExportBatch): ReadyEntry[] {
    return batchEntriesOf(batch, (id) => this.app.photo(id), (id) => this.positionOf(id));
  }

  private allReadyEntries(batch: ExportBatch | null): ReadyEntry[] {
    const carried = this.carryoverEntries();
    const current = batch && batch.phase !== 'closed' ? this.batchEntries(batch) : [];
    return this.queue.readyEntries(carried, current, batch, presetFingerprint(getActiveExportPreset()));
  }

  private cancelAndLaunch(old: ExportBatch | null, photos: Photo[], options: ExportOptions, onlyIds?: readonly string[]): void {
    this.launchingNext = true;
    try {
      if (old && old.phase !== 'closed') { this.batch = null; old.cancel(); }
      this.launch(photos, options, onlyIds);
    } finally {
      this.launchingNext = false;
    }
    if (this.queue.queuedCount() > 0 && (!this.batch || (this.batch.phase !== 'running' && this.batch.phase !== 'held'))) this.paint();
  }

  /** 开始或排队一批导出：保留未共享的成片与失败记录，不丢结果。 */
  private start(photos: Photo[], options: ExportOptions): void {
    const fp = options.presetFp ?? presetFingerprint(options.preset ?? null);
    // 任何入口（主按钮、网格「导出 N 张」、导出选项）：这几张改过或切了样式以后的旧成片作废，不再欠重做。
    this.queue.supersede(photos, this.batch, fp);
    this.queue.forgetOwed(photos.map((p) => p.id));
    this.revokeUrls();
    this.view = 'progress';
    const current = this.batch;
    const action = this.queue.enqueueOrPrepareStart(photos, options, current, (b) => this.batchEntries(b as ExportBatch));
    if (action === 'queued') {
      this.paint();
      return;
    }
    this.cancelAndLaunch(current, photos, options);
  }

  private launch(photos: Photo[], options: ExportOptions, onlyIds?: readonly string[]): void {
    this.revokeUrls();
    const binding = dev()?.binding;
    const book = this.app.book();
    const dat = book.dat;
    const prep = prepareExportLaunch(photos, options, book, this.app.lutBook?.(), __GXR_BUILD__, binding, onlyIds);
    const { snapshots, items, resolvedOptions, presetFp, cubeIds, fontKeys, logoIds, warnings } = prep;
    if (warnings.length) showToast(this.shell, warnings[0], 4200);
    const pack = calibPack(book.pack?.files ?? null);
    const datCopy = dat ? dat.read.bytes.slice(0) : null;
    const libraryCopy = (dat?.library ?? dat?.read.library)?.slice(0) ?? null;
    const host: BatchHost = {
      run: (item, index) => this.run(item, index),
      stop: () => this.core.stop(),
      idle: () => this.core.release(!isComputer() && this.queue.queuedCount() === 0),
      session: () => this.app.session(),
      photo: (id) => {
        const p = this.app.photo(id);
        return p ? { version: p.version, dng: p.dng, jpg: p.jpg, copy: p.copy } : null;
      },
      markGone: (id, version) => this.app.markGone(id, version),
      busy: (on) => this.busy(on),
      changed: () => this.paint(),
      memoryPeak: () => this.core.marks.total,
      peakEstimate: (item) => {
        const hold = import.meta.env.DEV ? dev()?.holdAfter : undefined;
        return hold !== undefined && batch.staged.length >= hold ? Promise.resolve(PAGE_BUDGET_BYTES) : estimatePeak(this.core, item, resolvedOptions.size, fonts);
      },
      baseStagedBytes: () => this.queue.carryoverBytes(),
    };
    let fonts: BatchFonts = { fontIndex: '', fontPack: null };
    this.view = 'progress';
    this.resetChunks();
    const batch = new ExportBatch(items, host, resolvedOptions.hdr ? STAGE_CAP_HDR_BYTES : STAGE_CAP_BYTES);
    batch.revs = new Map(photos.map((p) => [p.id, p.rev])); // 和上面的请求同一刻取：成片就是这个 rev 的样子
    batch.presetFp = presetFp;
    this.batch = batch;
    const begin = (luts: Parameters<ExportCore['begin']>[0]['luts'], f: BatchFonts): void => {
      const packedLogos = logoStore.packLogos(logoIds);
      fonts = f;
      this.core.begin({
        dat: datCopy, library: libraryCopy,
        calibIndex: pack.calibIndex,
        calibBlob: pack.calibBlob,
        luts,
        fontIndex: f.fontIndex,
        fontPack: f.fontPack,
        logoIndex: packedLogos.logoIndex,
        logoBlob: packedLogos.logoBlob,
      });
      batch.start();
    };
    const lutBook = this.app.lutBook?.();
    const syncFonts = cachedFontPack(fontKeys);
    const logosReady = !logoIds.length || logoStore.loaded();
    const needAdopt = photos.some((p) => needsCameraRecipe(p, dat, { checkMissingDat: true }));
    const needNeighbors = items.some((it) => it.halfframeRole === 'first');
    if (!needAdopt && !needNeighbors && (!cubeIds.length || !lutBook) && syncFonts && logosReady) {
      begin({}, syncFonts);
      return;
    }
    this.paint();
    const lutTask = cubeIds.length && lutBook ? lutBook.exportSnapshot(cubeIds).catch(() => ({})) : Promise.resolve({});
    const fontTask = fontKeys.length
      ? ensureFontPack(fontKeys).catch(() => ({ fontIndex: '', fontPack: null }))
      : Promise.resolve({ fontIndex: '', fontPack: null });
    const logoTask = logoIds.length && !logoStore.loaded() ? logoStore.ensureLoaded().catch(() => []) : Promise.resolve([]);
    const adoptTask = needAdopt ? ensureCameraRecipes(photos, book, { checkMissingDat: true }) : Promise.resolve();
    const neighborTask = needNeighbors ? resolveHalfframeFirstNeighbors(photos, this.app.photos(), items) : Promise.resolve(new Map());
    void Promise.all([lutTask, fontTask, logoTask, adoptTask, neighborTask]).then(([luts, fonts0, , , neighbors]) => {
      if (this.batch !== batch || batch.phase !== 'running') return;
      if (needAdopt || logoIds.length) {
        const lateWarnings = applyAdoptedAndLogos(photos, snapshots, items, dat, needAdopt, logoIds.length > 0, resolvedOptions, __GXR_BUILD__, binding);
        if (lateWarnings.length) showToast(this.shell, lateWarnings[0], 4200);
      }
      if (neighbors.size) applyHalfframeFirstNeighbors(snapshots, items, neighbors, resolvedOptions, __GXR_BUILD__, binding);
      begin(luts, fonts0);
    });
  }

  private run(item: BatchItem, index: number): Promise<RunResult> {
    const d = dev();
    const trap = import.meta.env.DEV && d?.trapAt === index;
    const inkTrap = import.meta.env.DEV && d?.inkTrapAt === index;
    const canvasReport = import.meta.env.DEV && d?.canvasReportPrefix ? `${d.canvasReportPrefix}-${index}` : undefined;
    const forceCanvas = import.meta.env.DEV && d?.forceCanvas === true;
    const copy = this.app.photo(item.sourcePhotoId ?? basePhotoId(item.id))?.copy; // 同名另外留下的那张：成片叫「名字 (2)_gxr.jpg」，不和第一份撞名
    return this.core.run({
      dng: item.dng,
      jpg: item.jpg,
      req: item.req,
      ...(item.halfframeSource ? { halfframeSource: item.halfframeSource } : {}),
      ...(item.stripCopyright ? { stripCopyright: true } : {}),
      ...(trap ? { devTrap: true } : {}),
      ...(inkTrap ? { devInkTrap: true } : {}),
      ...(canvasReport ? { devCanvasReport: canvasReport } : {}),
      ...(canvasReport && forceCanvas ? { devForceCanvas: true } : {}),
    }).then((r) => (r.ok && copy && typeof r.result.file_name === 'string' ? { ...r, result: { ...r.result, file_name: copyFileName(r.result.file_name, item.stem, copy) } } : r));
  }

  private busy(on: boolean): void {
    setExportPaused(on);
    saveSessionCrumb(this.app.photos().length, on);
    this.wake.set(on, () => this.batch?.phase === 'running');
  }

  private clearSlotFlag(): void {
    if (this.slotBand) {
      this.slotBand.removeAttribute('data-export-slot');
      this.slotBand = null;
    }
  }

  private mountDock(): void {
    if (!this.dock) return;
    this.slotBand = mountExportDock(this.shell, this.dock, this.slotBand);
  }

  private removeDock(): void {
    this.revokeUrls();
    this.detailsSheet.close(false);
    this.detailsOpen = false;
    this.announcer.reset();
    this.clearSlotFlag();
    this.queue.takeOwed(); // 就绪条收起：欠着的重做不再自己开始
    this.pill = null;
    this.dock?.remove();
    this.dock = null;
    this.shell.removeAttribute('data-export');
    this.syncSave();
  }

  /** 44pt 顶槽 / 40pt 贴底导出条与「详情」底部工作表重画。 */
  private paint(): void {
    this.dropStale();
    const batch = this.batch;
    // 当前批次进入任意非运行、非 held 状态（含失败后 ready / closed / stopped）且还有排队任务：保留未共享成片与失败，自动跑下一项。
    if (!this.launchingNext) {
      const next = this.queue.takeNextQueued(batch, (b) => this.batchEntries(b as ExportBatch));
      if (next) {
        this.cancelAndLaunch(batch, next.photos, next.options, next.onlyIds);
        return;
      }
    }
    const batchLive = Boolean(batch && batch.phase !== 'closed');
    if (!batchLive && !this.queue.carryover.length && !this.queue.carriedFailures.size) {
      this.removeDock();
      return;
    }
    if (!this.dock) {
      this.dock = el('div', 'pdock');
      this.dock.setAttribute('role', 'region');
      this.dock.setAttribute('aria-label', '导出状态');
    }
    this.announcer.ensure();
    this.mountDock();
    const dock = this.dock;
    this.pill = null;
    const activeEl = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const dockFocusAct = !this.detailsOpen && activeEl && dock.contains(activeEl) ? (activeEl.dataset.act ?? null) : null;
    // 重画会丢掉旧的下载链接：它们的 URL 先撤销，需要的话导出详情表再建。
    this.revokeUrls();
    dock.className = 'pdock';
    dock.replaceChildren();
    const phase = batch && batch.phase !== 'closed' ? batch.phase : 'ready';
    this.shell.dataset.export = phase;
    dock.dataset.phase = phase;
    if (batch) this.paintMemory(batch);

    const restoreDockOpener = () => {
      const opener =
        this.dock?.querySelector<HTMLElement>('[data-act="toggle-details"]') ??
        this.dock?.querySelector<HTMLElement>('button');
      opener?.focus({ preventScroll: true });
    };
    const restoreDockFocus = () => {
      if (!dockFocusAct || this.detailsOpen || dock.contains(document.activeElement)) return;
      dock.querySelector<HTMLElement>(`[data-act="${dockFocusAct}"]`)?.focus({ preventScroll: true });
    };
    const toggleDetails = () => {
      const wasOpen = this.detailsOpen;
      this.detailsOpen = !this.detailsOpen;
      if (!this.detailsOpen && this.view === 'noshare') this.view = 'progress';
      this.paint();
      if (wasOpen && !this.detailsOpen) restoreDockOpener();
    };
    const closeDetails = (restoreFocus = true) => {
      if (!this.detailsOpen && this.view !== 'noshare') return;
      this.detailsOpen = false;
      if (this.view === 'noshare') {
        this.view = 'progress';
        this.revokeUrls();
      }
      this.paint();
      if (restoreFocus) restoreDockOpener();
    };

    if (batch && batch.phase === 'running') {
      this.resetChunks();
      const { done, total, current } = batch.progress();
      const carried = this.carryoverEntries();
      const carryChunks = handOffChunks(carried.map((e) => e.file.size), dev()?.chunkFiles);
      const picked = (carryChunks[0] ?? []).map((i) => carried[i]).filter((e): e is ReadyEntry => !!e);
      const stopNow = () => {
        this.queue.stop();
        batch.stop();
      };
      paintRunningSlot({
        dock,
        done,
        total,
        current,
        hdr: batch.hdr,
        queued: this.queue.queuedCount(),
        carried,
        carryChunk: 0,
        carryTotalChunks: carryChunks.length,
        detailsOpen: this.detailsOpen,
        onShareCarryover: () => this.shareCarryover(picked),
        onStop: stopNow,
        onToggleDetails: toggleDetails,
      });
      if (picked.length) this.pill = { run: () => this.shareCarryover(picked), photos: new Set(picked.map((e) => basePhotoId(e.id))) };
      this.syncSave();
      if (this.detailsOpen) {
        this.detailsSheet.render({
          phase,
          running: { done, total, current, hdr: batch.hdr, queued: this.queue.queuedCount() },
          entries: carried,
          failures: this.queue.allFailures(batch),
          savedCount: this.queue.savedCount(batch),
          failurePosition: (id) => this.positionOf(id),
          chunk: 0,
          totalChunks: carryChunks.length,
          noShare: this.view === 'noshare',
          thumbs: this.thumbs(batch),
          onShare: () => this.shareCarryover(picked),
          onStop: stopNow,
          onRetry: () => this.retry(batch),
          onClearFailures: () => this.clearFailures(batch),
          onFinishNoShare: () => {
            this.view = 'progress';
            this.detailsOpen = false;
            this.queue.consumeCarryover(picked.map((e) => e.id));
            this.paint();
          },
          onClose: closeDetails,
          trackUrl: (url) => this.urls.add(url),
        });
      } else {
        this.detailsSheet.close(false);
        restoreDockFocus();
      }
      return;
    }

    const entries = this.queue.planReadyChunks(this.allReadyEntries(batch), (sizes) => handOffChunks(sizes, dev()?.chunkFiles));
    const failures = this.queue.allFailures(batch);
    if (!entries.length && !failures.length && batch?.phase === 'held') {
      batch.dropStagedAndResume(this.queue.releaseEmptyHeld(batch));
      return;
    }
    if (!entries.length && !failures.length && (!batch || batch.phase === 'ready')) { // 做好的都作废了：收起，等主按钮重做
      if (batch) { this.batch = null; batch.cancel(); }
      this.queue.carryover = []; this.queue.sharedIds.clear(); this.resetChunks();
      this.removeDock();
      return;
    }
    const ann = stateAnnouncement(phase, entries, failures, (id) => this.positionOf(id));
    if (ann) this.announcer.announce(ann.text, ann.key);

    const onShare = () => this.share(batch, this.chunkEntries(entries));
    paintReadyBar({
      dock,
      phase,
      entries,
      failures,
      failurePosition: (id) => this.positionOf(id),
      chunk: this.queue.chunk,
      totalChunks: this.queue.chunks.length,
      rest: batch && batch.phase === 'held' ? batch.pending() + this.queue.queuedCount() : 0,
      detailsOpen: this.detailsOpen,
      onShare,
      onRetry: () => this.retry(batch),
      onToggleDetails: toggleDetails, onDismiss: () => this.dismiss(batch),
    });
    if (entries.length) this.pill = { run: onShare, photos: new Set(entries.map((e) => basePhotoId(e.id))) };
    this.syncSave();

    const showSheet = this.detailsOpen || (this.view === 'noshare' && entries.length > 0);
    if (showSheet) {
      const showThumbs = batch && batch.phase !== 'closed' && (failures.length > 0 || batch.phase === 'stopped');
      this.detailsSheet.render({
        phase,
        running: null,
        entries,
        failures,
        savedCount: this.queue.savedCount(batch),
        failurePosition: (id) => this.positionOf(id),
        replaced: (id) => Boolean(batch?.fileReplaced(id)),
        chunk: this.queue.chunk,
        totalChunks: this.queue.chunks.length,
        noShare: this.view === 'noshare',
        thumbs: showThumbs ? this.thumbs(batch) : null,
        onShare, onStop: () => undefined,
        onRetry: () => this.retry(batch),
        onClearFailures: () => this.clearFailures(batch),
        onFinishNoShare: () => this.finishShare(batch),
        onClose: closeDetails,
        trackUrl: (url) => this.urls.add(url),
      });
    } else {
      this.detailsSheet.close(false);
      restoreDockFocus();
    }
  }

  /**
   * 读不了失败以后这几张照片又选进来了（换了 File）：只重做它们那几行（这一批的，和前一批留下的），走手点「重试」的同一条路，
   * 排队也一样；做好停在就绪条，等点了才交出去。别的失败、清除了的、去掉了的照片不重试。
   */
  repicked(photoIds: readonly string[]): void {
    const batch = this.batch;
    const rows = batch?.repickRows(photoIds) ?? [];
    const carried = this.queue.takeCarriedRepicks(photoIds, (id) => this.app.photo(id));
    if (rows.length || carried.length) this.retry(batch, rows, carried);
  }

  /** `rows` / `picked`：重新选了照片以后自动重试，只做这几行和这几个前一批留下的任务；没给就是手点「重试」，全部重做。 */
  private retry(batch: ExportBatch | null, rows?: readonly string[], picked?: QueuedJob<Photo>[]): void {
    this.detailsOpen = false;
    this.resetChunks();
    const carriedJobs = picked ?? this.queue.takeCarriedRetryJobs((p) => this.app.photo(p.id) ?? p);
    if (batch && batch.phase !== 'closed' && batch.failures.size > 0 && (!rows || rows.length > 0)) {
      for (const job of carriedJobs) this.queue.pendingQueue.push(job);
      this.queue.markBatchRetryExempt(batch, rows ?? [...batch.failures.keys()]);
      batch.retry(rows);
      return;
    }
    const first = carriedJobs.shift();
    if (!first) return;
    if (batch && (batch.phase === 'running' || batch.phase === 'held')) {
      this.queue.pendingQueue.push(...carriedJobs);
      this.queue.pendingQueue.unshift(first);
      this.paint();
      return;
    }
    // 其余任务等 first 开跑以后再排队：cancel() 会立刻重画，launchingNext 防止重入抢跑。
    if (batch && batch.phase !== 'closed') this.queue.preserveBatch(batch, this.batchEntries(batch));
    this.queue.beginBatch(first.photos, first.options, first.onlyIds);
    this.cancelAndLaunch(batch, first.photos, first.options, first.onlyIds);
    this.queue.markBatchRetryExempt(this.batch);
    this.queue.pendingQueue.push(...carriedJobs);
    if (carriedJobs.length && (!this.batch || (this.batch.phase !== 'running' && this.batch.phase !== 'held'))) this.paint();
  }

  private clearFailures(batch: ExportBatch | null): void {
    const entries = this.allReadyEntries(batch).filter((e) => !this.queue.sharedIds.has(e.id));
    if (!entries.length && (!batch || (batch.phase !== 'running' && batch.phase !== 'held'))) {
      this.dismiss(batch);
      return;
    }
    this.queue.carriedFailures.clear();
    if (batch && batch.phase !== 'closed') batch.failures.clear();
    this.detailsOpen = false;
    this.paint();
  }

  private paintMemory(batch: ExportBatch): void {
    const stagedHigh = Math.max(batch.stagedHigh, batch.stagedBytes + this.queue.carryoverBytes());
    paintExportMemory(this.shell, this.perf, this.core.marks, stagedHigh, batch.times);
  }

  private thumbs(batch: ExportBatch): HTMLElement {
    const lb = this.app.lutBook?.();
    return buildExportThumbs(batch, (id) => this.app.photo(id), this.app.book().generationId(), (id) => (!lb ? id : lb.get(id) ? lb.renderToken(id) : null));
  }

  private chunkEntries(entries: readonly ReadyEntry[]): ReadyEntry[] {
    const pick = this.queue.chunks[this.queue.chunk] ?? [];
    return pick.map((i) => entries[i]).filter((e): e is ReadyEntry => !!e);
  }

  /** 运行中直接保存已做好待存的 carryover：同步在点击里调用 navigator.share（电脑上直接下载），绝不在前面 await。 */
  private shareCarryover(picked: ReadyEntry[]): void {
    if (this.redoStale(picked)) return;
    const session = this.app.session();
    const ids = picked.map((e) => e.id);
    const done = (how: HandoffKind, withBackup = false) => {
      if (this.app.session() !== session) return;
      this.recordExported(picked, how, undefined, withBackup);
      const owed = this.queue.takeOwed();
      this.view = 'progress';
      this.detailsOpen = false;
      this.queue.consumeCarryover(ids);
      this.resetChunks();
      this.paint();
      this.redo(owed);
    };
    this.handedOff(handOff(picked.map((e) => e.file), () => done('share')), picked, done);
  }

  private share(batch: ExportBatch | null, picked: ReadyEntry[]): void {
    if (this.redoStale(picked)) return;
    const ids = picked.map((e) => e.id);
    const done = (how: HandoffKind, withBackup = false) => {
      if (this.batch !== batch) return;
      this.recordExported(picked, how, batch?.revs, withBackup);
      const owed = this.queue.takeOwed();
      if (this.queue.chunk + 1 < this.queue.chunks.length) {
        this.queue.markChunkShared(ids);
        this.queue.chunk += 1;
        this.paint();
      } else {
        this.finishShare(batch);
      }
      this.redo(owed);
    };
    this.handedOff(handOff(picked.map((e) => e.file), () => done('share')), picked, done);
  }

  private recordExported(picked: readonly ReadyEntry[], how: HandoffKind, revs?: ReadonlyMap<string, number>, withBackup = false): void {
    const updated = markExportedEntries((id) => this.app.photo(id), picked, revs);
    if (updated.length) this.app.onExported?.(updated);
    if (!withBackup) showToast(this.shell, exportReceiptText(how, picked.length));
  }

  private handedOff(how: ReturnType<typeof handOff>, picked: readonly ReadyEntry[], done: (kind: HandoffKind, withBackup?: boolean) => void): void {
    if (how === 'share') return;
    if (how === 'none') {
      this.view = 'noshare';
      this.detailsOpen = true;
      this.paint();
      return;
    }
    let backup: DownloadBackup | null = null;
    if (picked.length > 1) {
      this.backup?.close();
      backup = showDownloadBackup(this.shell, picked.map((e) => e.file), how === 'zip');
      this.backup = backup;
    }
    done(how, Boolean(backup));
    if (backup && this.backup === backup) backup.focus();
  }

  private finishShare(batch: ExportBatch | null): void {
    this.revokeUrls();
    this.view = 'progress';
    this.detailsOpen = false;
    this.resetChunks();
    this.queue.finishShare();
    if (batch && batch.phase !== 'closed') {
      batch.release();
    }
    this.paint();
  }

  private dismiss(batch: ExportBatch | null): void {
    this.revokeUrls();
    this.view = 'progress';
    this.detailsOpen = false;
    this.resetChunks();
    this.queue.dismiss();
    if (batch && batch.phase !== 'closed') {
      this.batch = null;
      batch.cancel();
    }
    this.paint();
  }
}
