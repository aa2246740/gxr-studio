// 编辑一张：大照片舞台（纯黑底边到边）+ 固定 128pt 单带 + 4 工具底栏（配方 · 调整 · 裁剪 · 更多 + 存到相册）+ U1 顶栏与一键导出。
// 拖滑块和切换工具时不重排舞台；顶栏与一键「存到相册」/ 就绪条衔接 U1。

import type { Engine } from '../../../frontend/src/index';
import { NEUTRAL_BAKE_KEY } from '../lib/neutral';
import { AdjustView, toAdjust } from './adjust_view';
import { CompareButton } from './compare_btn';
import { CropStage, DEFAULT_GEOMETRY } from './crop_stage';
import { openCurvesSheet } from './curves_sheet';
import { mountCurves, previewCurve, type CurvesView } from './curves_view';
import { shouldCompactDock } from './dock_state';
import { el } from './dom';
import { EditorBand, positionFloatHist } from './editor_band';
import { EditorThumbCapturer } from './edited_thumb_render';
import { EditorBar, type BandTool, type BarTool } from './editor_bar';
import { createHistWidget, editedFlagsOf, fitGpuCanvas, HistPoller, observeStageBox, syncEditorBarOrder, type HistWidget, type StageBoxCache } from './editor_hist';
import { EditorHistoryController } from './editor_history_wire';
import { createEditorIpadBridge, type EditorIpadBridge } from './editor_ipad_bridge';
import { EditorMedia, NO_GPU_DETAIL, NO_GPU_RAW_DETAIL, NO_GPU_TITLE, type MediaMode } from './editor_media';
import { openExportOptions, startQuickExport, syncExportDock } from './export_ui';
import { releaseFinishDrawResources } from './finish_draw';
import { photoExportSize } from './frame_state';
import { FrameView } from './frame_view';
import { NO_PREVIEW_TEXT, noPreviewPlaceholder } from './gpu_loss';
import { createHdrPreview } from './hdr_hookup';
import { isIpadLayout, loadIpadHist, openingTool, saveIpadHist, type LayoutMode } from './layout';
import { lookCache } from './looks';
import { LutView } from './lut_view';
import { zeroKnobs, type AppApi, type Photo } from './model';
import { openMoreSheet } from './more_sheet';
import { pasteState } from './paste_state';
import { mountEditorNav, openPhotoInfoSheet, type EditorNavHandle } from './editor_nav';
import { RecipeView } from './recipe_view';
import { SameAsPrevUi } from './same_as_prev_ui';
import { ScrubPill } from './scrub_pill';
import { cancelHostSheets } from './sheet_lifecycle';
import { StageContextMenu } from './stage_context_menu';
import { StageDecorController } from './stage_finish';
import { StageZoom } from './stage_zoom';
import { StampBandView } from './stamp_band';
import { showToast } from './toast';
import './frame.css';
import './ipad.css';

export class EditorView {
  private token = 0;
  private openGen = 0;
  private photo: Photo | null = null;
  private mode: MediaMode = 'still';
  private dragging = false;
  private holding = false;
  private histOpen = false;
  private histWidget: HistWidget | null = null;
  private scrubPill: ScrubPill | null = null;
  private stageLabel: HTMLElement | null = null;
  private stage: HTMLElement | null = null;
  private pv: HTMLElement | null = null;
  private gpuCanvas: HTMLCanvasElement | null = null;
  private still: HTMLCanvasElement | null = null;
  private caption = '';
  private lookCaption = '';
  private sharp: ImageBitmap | null = null;
  private placeholder: HTMLElement | null = null;
  private screen: HTMLElement | null = null;
  private band: EditorBand | null = null;
  private bar: EditorBar | null = null;
  private stageZoom: StageZoom | null = null;
  private recipes: RecipeView | null = null;
  private luts: LutView | null = null;
  private adjust: AdjustView | null = null;
  private curves: CurvesView | null = null;
  private cropStage: CropStage | null = null;
  private frames: FrameView | null = null;
  private stampBand: StampBandView | null = null;
  private ipad: EditorIpadBridge | null = null;
  private layoutMode: LayoutMode = 'phone-portrait';
  private pvObserver: ResizeObserver | null = null;
  private readonly boxCache: StageBoxCache = { pv: null, stage: null };
  private decor: StageDecorController | null = null;
  /** 舞台上套的烘焙表（中性转换或某个配方）。 */
  private recipeKey = NEUTRAL_BAKE_KEY;
  /** 舞台上套的 LUT 渲染令牌和名称。 */
  private lutToken: string | null = null;
  private lutLabel: string | null = null;
  private activeTool: BandTool = 'recipe';
  private recipeSub: 'recipe' | 'lut' = 'recipe';
  /** 这张读完、清楚的图也换上之后才 resolve。只给截图和测试等。 */
  settled: Promise<void> = Promise.resolve();
  private offPaste: (() => void) | null = null;
  private navCtrl: EditorNavHandle | null = null;
  private compareBtn: CompareButton | null = null;
  private samePrev: SameAsPrevUi | null = null;
  private stageMenu: StageContextMenu | null = null;
  private readonly thumbCap = new EditorThumbCapturer({
    api: () => this.api, engine: () => this.engine, photo: () => this.photo, mode: () => this.mode,
    recipeKey: () => this.recipeKey, lutToken: () => this.lutToken, dragging: () => this.dragging, holding: () => this.holding,
  });
  private readonly historyCtrl: EditorHistoryController;
  private readonly host: HTMLElement;
  private readonly shell: HTMLElement;
  private readonly api: AppApi;
  private readonly engine: Engine | null;
  private readonly media: EditorMedia;
  private readonly histPoller = new HistPoller({
    engine: () => this.engine, token: () => this.token, isStill: () => this.mode === 'still',
    isOpen: () => this.histOpen, isDragging: () => this.dragging, widget: () => this.histWidget,
    fitStageCanvas: () => this.fitStageCanvas(true),
  });
  private readonly hdr = createHdrPreview({
    photo: () => this.photo, api: () => this.api, dragging: () => this.dragging, holding: () => this.holding,
    engine: () => this.engine, onShowing: () => this.renderStageLabel(), recipeKey: () => this.recipeKey,
    lutToken: () => this.lutToken, knobs: () => this.photo?.knobs ?? zeroKnobs(), mode: () => this.mode,
  });

  constructor(host: HTMLElement, shell: HTMLElement, api: AppApi, engine: Engine | null) {
    this.host = host; this.shell = shell; this.api = api; this.engine = engine;
    this.media = new EditorMedia({
      api: () => this.api, engine: () => this.engine, host: () => this.host, shell: () => this.shell,
      photo: () => this.photo, mode: () => this.mode, setMode: (m) => { this.mode = m; },
      nextToken: () => ++this.token, same: (token, photo, version, session, rev) => this.same(token, photo, version, session, rev),
      gpuCanvas: () => this.gpuCanvas, stillCanvas: () => this.still, placeholderEl: () => this.placeholder,
      cropStage: () => this.cropStage, setSharp: (bitmap) => { this.sharp?.close(); this.sharp = bitmap; },
      setLookCaption: (text) => { this.lookCaption = text; }, lookCaption: () => this.lookCaption, caption: () => this.caption,
      isCropActive: () => this.activeTool === 'crop', setLabel: (text) => this.setLabel(text), push: () => this.push(),
      setAdjustDisabled: (disabled) => this.adjust?.setDisabled(disabled), startRecipes: (key) => this.recipes?.start(key),
      refreshRecipes: () => { this.recipes?.refresh(); this.navCtrl?.refresh(); },
      setNeutralRecipe: (bitmap) => this.recipes?.neutral(bitmap), startLuts: (key) => this.luts?.start(key),
      onMediaReady: () => { this.fitStageCanvas(true); this.decor?.onMediaReady(); this.ipad?.syncNoGpu(); if (!this.engine) this.hdr.sync(); },
      syncFloatHistPos: () => this.syncFloatHistPos(),
    });
    this.historyCtrl = new EditorHistoryController({
      api: () => this.api, photo: () => this.photo, mode: () => this.mode, token: () => this.token,
      dragging: () => this.dragging, media: () => this.media, navCtrl: () => this.navCtrl,
      recipes: () => this.recipes, luts: () => this.luts, adjust: () => this.adjust, curves: () => this.curves,
      frames: () => this.frames, stampBand: () => this.stampBand, cropStage: () => this.cropStage,
      decor: () => this.decor, invalidateHdr: () => this.hdr.invalidate(), push: () => this.push(),
      fitStageCanvas: (r) => this.fitStageCanvas(r), syncFloatHistPos: () => this.syncFloatHistPos(),
      updateEditedDots: () => this.updateEditedDots(),
    });
  }

  open(photo: Photo): void {
    cancelHostSheets(this.shell);
    this.openGen += 1;
    const index = this.api.photos().findIndex((item) => item.id === photo.id);
    lookCache.setOpen(photo);
    pasteState.gridLeft();
    this.historyCtrl.onOpen(photo);
    this.offPaste?.();
    this.offPaste = pasteState.onEdit((ids) => {
      if (this.photo && ids.has(this.photo.id) && this.api.photo(this.photo.id) === this.photo) this.api.open(this.photo.id);
    });
    this.build(photo, index);
    this.shell.dataset.settled = '0';
    this.settled = this.media
      .load(photo)
      .then(() => this.media.sharpeningPromise())
      .finally(() => {
        if (this.photo === photo) this.shell.dataset.settled = photo.stem;
      });
  }

  /** 模拟器没有显卡，滑块是停用的。截图时只把拖动中的版式摆出来。 */
  forceDrag(): void {
    this.enterDrag();
  }

  syncExported(ids?: readonly string[]): void { this.ipad?.syncExported(ids); }
  syncThumb(id: string): void { this.ipad?.syncThumb(id); }

  destroy(): void {
    this.adjust?.destroy(); this.adjust = null; // 照片与历史仍有效时补提交未松手拖动
    this.thumbCap.flush();
    cancelHostSheets(this.shell);
    this.openGen += 1;
    this.token += 1;
    this.photo = null;
    lookCache.setOpen(null);
    this.offPaste?.();
    this.offPaste = null;
    this.navCtrl?.destroy(); this.navCtrl = null;
    this.historyCtrl.destroy();
    this.compareBtn?.destroy(); this.compareBtn = null;
    this.samePrev?.destroy(); this.samePrev = null;
    this.stageMenu?.destroy(); this.stageMenu = null;
    this.dragging = this.holding = this.histOpen = false;
    this.stageZoom?.destroy(); this.cropStage?.destroy(); this.pvObserver?.disconnect(); this.sharp?.close();
    this.recipes?.destroy(); this.curves?.destroy(); this.frames?.destroy();
    this.ipad?.destroy(); this.scrubPill?.destroy(); this.decor?.destroy(); this.luts?.destroy(); this.bar?.destroy();
    this.stageZoom = this.cropStage = this.pvObserver = this.sharp = null;
    this.boxCache.pv = this.boxCache.stage = null;
    this.recipes = this.adjust = this.curves = this.frames = this.stampBand = null;
    this.ipad = this.band = this.bar = this.screen = this.stage = this.pv = null;
    this.scrubPill = this.decor = this.luts = null;
    this.media.reset();
    this.histPoller.stop();
    this.shell.dataset.drag = '0';
    this.shell.dataset.settled = '0';
    releaseFinishDrawResources();
    this.hdr.close();
    for (const cv of [this.histWidget?.canvas ?? null, this.still, this.gpuCanvas]) {
      if (cv) cv.width = cv.height = 0;
    }
    this.histWidget = null;
    this.still = this.gpuCanvas = null;
    this.engine?.detach();
    syncExportDock(this.shell);
  }

  private build(photo: Photo, index: number): void {
    this.photo = photo;
    const gen = this.openGen;
    const version = photo.version;
    const session = this.api.session();
    const viewAlive = (): boolean =>
      gen === this.openGen &&
      this.photo === photo &&
      this.api.photo(photo.id) === photo &&
      photo.version === version &&
      this.api.session() === session;

    this.activeTool = openingTool(this.shell); // 换下一张时回到开头那一页（电脑和 iPad「调整」，手机「配方」）；单带收起状态由 EditorBand 记住
    this.recipeSub = 'recipe';
    this.histOpen = false;
    this.lookCaption = '';
    this.pvObserver?.disconnect();
    this.pvObserver = null;
    this.boxCache.pv = this.boxCache.stage = null;
    this.stageZoom?.destroy();
    this.stageZoom = null;
    this.cropStage?.destroy();
    this.scrubPill?.destroy();
    this.scrubPill = new ScrubPill(this.shell);
    const onScrub = (text: string | null) => {
      if (text) this.scrubPill?.show(text);
      else this.scrubPill?.release();
    };

    this.cropStage = new CropStage(this.shell, this.api, this.engine, {
      photo: () => this.photo,
      mode: () => this.mode,
      active: () => this.activeTool === 'crop',
      sharp: () => this.sharp,
      stillCanvas: () => this.still, gpuCanvas: () => this.gpuCanvas, fitCanvas: () => this.fitStageCanvas(true),
      placeholderEl: () => this.placeholder,
      pvEl: () => this.pv,
      caption: () => this.caption,
      holding: () => this.holding,
      setHolding: (on) => this.compareBtn?.setStageHold(on),
      setLabel: (text) => this.setLabel(text),
      enterDrag: () => this.enterDrag(),
      leaveDrag: () => this.leaveDrag(),
      dragging: () => this.dragging,
      requestHist: () => this.requestHist(),
      swipe: (id, dir) => this.api.swipe(id, dir),
      resetZoom: () => this.stageZoom?.reset(),
      onScrub,
      onCommitted: (target, changed) => {
        if (changed && this.photo === target) {
          if (this.mode === 'raw') {
            this.recipes?.neutral(null);
            void this.media.neutralCards(target, `raw:${target.id}`, this.token);
          }
          this.recipes?.refresh();
          this.decor?.onCropChanged();
          this.frames?.refresh();
          this.updateEditedDots(); this.historyCtrl.record();
          this.syncFloatHistPos();
        }
      },
      restLabelText: () => this.restLabelText(),
    });

    this.host.replaceChildren();
    const photos = this.api.photos();
    const screen = el('section', 'screen editor');
    screen.dataset.photo = photo.stem;
    this.screen = screen;
    this.navCtrl?.destroy();
    this.navCtrl = mountEditorNav(this.shell, this.api, photo, index, photos.length, {
      onToggleFullView: () => this.toggleBandCollapsed(),
      onRefresh: () => this.ipad?.syncDockRail(this.recipeSub),
      sdrNote: () => this.hdr.screenNoteText(),
      onUndo: () => { this.historyCtrl.undo(); },
      onRedo: () => { this.historyCtrl.redo(); },
    });
    this.historyCtrl.syncNav();
    const nav = this.navCtrl.el;

    const stage = el('div', 'stage');
    this.stage = stage;
    const pv = el('div', 'pv');
    this.pv = pv;
    this.gpuCanvas = document.createElement('canvas');
    this.gpuCanvas.className = 'gpu';
    this.gpuCanvas.hidden = !this.engine;
    this.still = document.createElement('canvas');
    this.still.className = 'still';
    this.still.hidden = true;
    this.placeholder = noPreviewPlaceholder();
    this.placeholder.hidden = true;

    pv.append(this.gpuCanvas, this.still, this.placeholder);
    this.cropStage.mountOverlay(pv);

    const histWidget = createHistWidget();
    histWidget.root.hidden = true;
    this.histWidget = histWidget;
    this.compareBtn?.destroy();
    this.holding = false;
    this.compareBtn = new CompareButton({ onHold: (on) => this.setHolding(on) });
    stage.append(pv, histWidget.root, this.scrubPill.el(), this.compareBtn.el());

    this.pvObserver = observeStageBox(stage, pv, this.boxCache, () => {
      this.fitStageCanvas();
      this.engine?.redraw();
      if (this.activeTool === 'crop') this.cropStage?.onStageResize();
      this.syncFloatHistPos();
    });

    this.stageZoom = new StageZoom(stage, pv, {
      isCropActive: () => this.activeTool === 'crop',
      onTap: () => this.toggleBandCollapsed(),
      onSwipe: (dir) => { if (this.photo) this.api.swipe(this.photo.id, dir); },
      onHold: (on) => this.compareBtn?.setStageHold(on),
      imageSize: () => (this.photo ? photoExportSize(this.photo, this.engine) : null),
      // 电脑上：Ctrl/⌘ + 滚轮、捏合、双击和 + / - / 0 缩放，F 收起面板，按住 \ 看原图（stage_zoom.ts）。
    });
    this.cropStage.bindGesture(stage);

    this.recipeKey = NEUTRAL_BAKE_KEY;
    this.lutToken = null;
    this.lutLabel = null;
    const cropGeo = () =>
      this.cropStage?.resolveBoxGeometry(photo) ?? Promise.resolve({ geometry: { ...DEFAULT_GEOMETRY }, cropped: false });

    this.recipes = new RecipeView(this.api, this.engine, photo, {
      mode: () => this.mode,
      look: (key, label) => this.useLook(key, label),
      dragging: () => this.dragging,
      recipeTab: () => (this.activeTool === 'recipe' || isIpadLayout(this.layoutMode)) && this.recipeSub === 'recipe',
      geometry: cropGeo,
      openLut: () => this.setRecipeSub('lut'),
      lutActive: () => this.photo?.lut !== null,
      onScrub,
      onEditedChanged: () => this.updateEditedDots(),
      onCommit: () => this.historyCtrl.record(),
    });
    this.samePrev?.destroy();
    this.samePrev = new SameAsPrevUi({
      shell: this.shell, stage, stripWrap: this.recipes.stripWrapEl(), api: this.api, photo, isAlive: viewAlive,
      onAppliedInPlace: (geom) => this.historyCtrl.syncExternalApply(geom), onUndo: () => this.historyCtrl.undo(),
    });
    this.stageMenu?.destroy();
    this.stageMenu = new StageContextMenu({
      shell: this.shell, stage, isCropActive: () => this.activeTool === 'crop', isDragging: () => this.dragging,
      canCopy: () => this.samePrev?.canCopyCurrent() ?? false, canPaste: () => this.samePrev?.canPasteToCurrent() ?? false,
      canApplyGroup: () => this.samePrev?.canApplyToGroup() ?? false,
      onCopy: () => this.samePrev?.copyCurrent(), onPaste: () => { void this.samePrev?.pasteToCurrent(); },
      onApplyGroup: () => this.samePrev?.openApplyToGroup(),
      isCompareHolding: () => this.holding, setCompareLatched: (on) => this.compareBtn?.setLatchedHold(on),
      onExport: () => { if (!startQuickExport(this.shell, [photo.id])) this.api.exportPhotos([photo.id]); },
      onPhotoInfo: () => openPhotoInfoSheet(this.shell, this.api, photo),
    });
    this.luts = new LutView(this.shell, this.api, this.engine, photo, {
      mode: () => this.mode,
      recipeGpuKey: () => this.recipeKey,
      stageLut: (token, label) => this.useLut(token, label),
      dragging: () => this.dragging,
      lutTab: () => (this.activeTool === 'recipe' || isIpadLayout(this.layoutMode)) && this.recipeSub === 'lut',
      lutChanged: () => {
        this.recipes?.syncLutDot();
        this.ipad?.syncSub(this.recipeSub, this.photo?.lut !== null);
        this.updateEditedDots();
      },
      onCommit: () => this.historyCtrl.record(),
      openRecipe: () => this.setRecipeSub('recipe'),
    });
    this.adjust?.destroy();
    this.adjust = new AdjustView({
      photo: () => this.photo,
      push: () => this.push(),
      enterDrag: () => this.enterDrag(),
      leaveDrag: () => this.leaveDrag(),
      dragging: () => this.dragging,
      refreshCurves: () => this.curves?.refresh(),
      openCurves: () => this.openCurves(),
      toggleHist: () => this.toggleHist(),
      histVisible: () => this.histOpen,
      onScrub,
      onEditedChanged: () => this.updateEditedDots(),
      onCommit: () => this.historyCtrl.record(),
    });
    if (!this.engine) this.adjust.setDisabled(true);
    const cropPanelEl = this.cropStage.createPanel();
    const cropHeadEl = this.cropStage.panelHeadEl();

    this.decor?.destroy();
    this.decor = new StageDecorController({
      pv, stage, photo, engine: this.engine, gpuCanvas: this.gpuCanvas, still: this.still,
      mode: () => this.mode,
      frameTab: () => this.activeTool === 'frame' || this.activeTool === 'stamp',
      cropTab: () => this.activeTool === 'crop', holding: () => this.holding,
      geometry: cropGeo,
      isAlive: viewAlive,
      onMeta: () => { this.frames?.refresh(); this.stampBand?.refresh(); },
      onBackdrop: () => this.frames?.backdropUpdated(),
      onDecorClear: () => this.fitStageCanvas(true),
      onToast: (msg) => showToast(this.shell, msg),
    });

    this.frames?.destroy();
    this.frames = new FrameView(this.shell, photo, {
      ew: () => photoExportSize(photo, this.engine),
      backdrop: () => this.decor?.backdropCanvas() ?? null,
      backdropKey: () => this.decor?.backdrop()?.key ?? '',
      isAlive: viewAlive,
      onBack: () => this.selectBandTool('more', true),
      onStamp: () => this.selectBandTool('stamp', true),
      onPreview: () => { void this.decor?.sync(); this.hdr.invalidate(); this.stampBand?.refresh(); this.updateEditedDots(); },
      onChange: () => { void this.decor?.sync(); this.hdr.invalidate(); this.stampBand?.refresh(); this.updateEditedDots(); this.historyCtrl.record(); },
    });

    this.stampBand = new StampBandView(this.shell, photo, {
      isAlive: viewAlive,
      onBack: () => this.selectBandTool('more', true),
      onPreview: () => { void this.decor?.sync(); this.hdr.invalidate(); this.frames?.refresh(); this.updateEditedDots(); },
      onChange: () => { void this.decor?.sync(); this.hdr.invalidate(); this.frames?.refresh(); this.updateEditedDots(); this.historyCtrl.record(); },
    });

    this.curves = mountCurves(this.curves, {
      photo: () => this.photo,
      push: () => { this.push(); this.updateEditedDots(); },
      enterDrag: () => this.enterDrag(false),
      leaveDrag: () => this.leaveDrag(),
      dragging: () => this.dragging,
      onCommit: () => this.historyCtrl.record(),
    });
    this.curves.panelEl().hidden = true;

    const band = new EditorBand();
    this.band = band;
    this.stageLabel = band.labelEl();
    this.ipad?.destroy();
    this.ipad = createEditorIpadBridge({
      shell: this.shell, api: this.api, photo, index, total: photos.length, hasGpu: this.engine !== null, moreHooks: this.moreHooksOf(photo),
      onLayoutChange: (mode) => this.applyLayout(mode),
      onToggleHist: () => { this.toggleHist(); },
      onSubChange: (sub) => this.setRecipeSub(sub),
      onRecipeFilter: () => this.recipes?.openFilter(),
    });

    const recipeSlot = el('div', 'band-slot');
    this.luts.panelEl().hidden = true;
    recipeSlot.append(this.recipes.panelEl(), this.luts.panelEl());
    const recipeHeadSlot = el('div', 'band-head-slot');
    this.luts.headEl().hidden = true;
    recipeHeadSlot.append(this.recipes.headEl(), this.luts.headEl());

    band.register('recipe', recipeSlot, recipeHeadSlot);
    band.register('adjust', this.adjust.panelEl(), this.adjust.headEl());
    band.register('crop', cropPanelEl, cropHeadEl ?? undefined);
    band.register('frame', this.frames.panelEl(), this.frames.headEl());
    band.register('stamp', this.stampBand.panelEl(), el('b', 'stamp-hd-title', '时间戳'));
    band.register('more', this.ipad.morePanelEl(), el('b', 'more-hd-title', '更多'));

    this.bar?.destroy();
    const bar = new EditorBar({
      shell: this.shell,
      stage,
      photo: () => this.photo,
      onTool: (tool) => this.onBarTool(tool),
      onExport: () => { if (!startQuickExport(this.shell, [photo.id])) this.api.exportPhotos([photo.id]); },
      onOpenOptions: () => { if (!openExportOptions(this.shell, [photo.id])) this.api.exportPhotos([photo.id]); },
    });
    this.bar = bar;
    const cropBtn = bar.toolButton('crop');
    if (cropBtn) this.cropStage.attachTabButton(cropBtn);

    band.setTool(this.activeTool);
    bar.setActive(this.activeTool, band.isCollapsed());
    screen.dataset.collapsed = band.isCollapsed() ? '1' : '0';
    this.navCtrl.setFullView(band.isCollapsed());
    this.updateEditedDots();

    screen.append(nav, stage, band.el(), bar.el());
    this.host.append(screen);
    this.applyLayout(this.ipad.mode(), true);
    syncExportDock(this.shell);
    if (this.engine && this.gpuCanvas) this.engine.attach(this.gpuCanvas);
    this.cropStage.paintTabDot();
    this.cropStage.paintStill(photo.bitmap);
    void this.decor.sync();
  }

  private moreHooksOf(photo: Photo) {
    return {
      onFrame: () => this.selectBandTool('frame', true),
      onStamp: () => this.selectBandTool('stamp', true),
      onExport: () => { if (!openExportOptions(this.shell, [photo.id])) this.api.exportPhotos([photo.id]); },
    };
  }

  private applyLayout(mode: LayoutMode, initial = false): void {
    const wasIpad = isIpadLayout(this.layoutMode);
    const nowIpad = isIpadLayout(mode);
    this.layoutMode = mode;
    syncEditorBarOrder(this.screen, this.band?.el() ?? null, this.bar?.el() ?? null, mode === 'phone-landscape');
    if (initial || wasIpad !== nowIpad) {
      this.histOpen = this.engine !== null && nowIpad ? loadIpadHist() : false;
      if (!nowIpad && this.activeTool === 'more') this.selectBandTool('recipe', false);
    }
    this.syncIpad(mode, this.recipeSub);
    this.frames?.setLayoutMode(mode);
    this.adjust?.setExpandedMode(mode === 'ipad-landscape'); this.adjust?.syncHistBtn();
    if (this.histOpen) this.requestHist();
    else this.histPoller.stop();
    if (initial) return; // 打开照片时版式已经在挂进 DOM 前定好，舞台照常由 mount 和 ResizeObserver 摆
    const body = this.band?.el().querySelector('.band-body');
    if (body) body.scrollTop = 0;
    this.refitStage();
  }

  private onBarTool(tool: BarTool): void {
    const photo = this.photo;
    if (!photo) return;
    if (tool === 'more') {
      if (this.ipad?.isIpad()) {
        this.ipad.refreshMore(photo);
        this.selectBandTool('more', true);
      } else {
        openMoreSheet(this.shell, photo, this.moreHooksOf(photo));
      }
      return;
    }
    if (this.band?.isCollapsed()) {
      this.expandBand();
    } else if (tool === 'recipe' && this.activeTool === 'recipe') {
      if (this.recipeSub === 'lut') { this.setRecipeSub('recipe'); return; }
      if (this.recipes?.isFineTuning()) { this.recipes.exitFineTune(); return; }
    }
    this.selectBandTool(tool, false);
  }

  private expandBand(): void {
    if (!this.band?.isCollapsed()) return;
    this.band.setCollapsed(false);
    if (this.screen) this.screen.dataset.collapsed = '0';
    this.navCtrl?.setFullView(false);
    this.syncDockCompact();
    syncExportDock(this.shell);
    this.refitStage();
  }

  private selectBandTool(tool: BandTool, expand: boolean): void {
    const prev = this.activeTool;
    if (expand) this.expandBand();
    this.activeTool = tool;
    this.stageMenu?.releaseCompare();
    this.ipad?.dismissDockPeek();
    const dockChanged = this.syncDockCompact();
    if (tool === 'crop') { this.stageZoom?.reset(); this.stageZoom?.cancel(); }
    if (tool === 'recipe' && this.recipeSub === 'recipe') this.recipes?.tabOpened();
    else if (tool === 'recipe' && this.recipeSub === 'lut') this.luts?.tabOpened();
    if (tool === 'frame') { this.frames?.tabOpened(); this.decor?.onFrameTabOpened(); }
    else if (prev === 'frame') this.frames?.tabClosed();
    if (tool === 'stamp') { this.stampBand?.refresh(); this.decor?.onFrameTabOpened(); }
    if (tool === 'adjust') this.adjust?.refresh();
    if (tool === 'more' && this.photo) this.ipad?.refreshMore(this.photo);
    this.band?.setTool(tool);
    this.bar?.setActive(tool, Boolean(this.band?.isCollapsed()));
    if (prev === 'crop' || tool === 'crop') { void this.decor?.sync(); this.cropStage?.syncTabMode(); }
    this.compareBtn?.setHidden(tool === 'crop' || this.dragging);
    if (dockChanged) this.refitStage();
    this.syncFloatHistPos();
  }

  private setRecipeSub(sub: 'recipe' | 'lut'): void {
    this.recipeSub = sub;
    if (this.recipes) {
      if (sub === 'lut') this.recipes.exitFineTune();
      this.recipes.panelEl().hidden = sub !== 'recipe';
      this.recipes.headEl().hidden = sub !== 'recipe';
    }
    if (this.luts) {
      this.luts.panelEl().hidden = sub !== 'lut';
      this.luts.headEl().hidden = sub !== 'lut';
      if (sub === 'lut') this.luts.tabOpened();
    }
    if (sub === 'recipe' && this.activeTool === 'recipe') this.recipes?.tabOpened(); // 配方参数页这时才露出来（「?」自己弹那一次）
    this.syncIpad(this.layoutMode, sub);
  }

  private syncIpad(mode: LayoutMode, recipeSub: 'recipe' | 'lut'): void {
    const ipad = isIpadLayout(mode);
    this.bar?.syncLayout(ipad, recipeSub === 'lut');
    this.navCtrl?.setIpadLayout(ipad);
    this.navCtrl?.setFullView(Boolean(this.band?.isCollapsed()));
    this.ipad?.apply({
      mode, histOpen: this.histOpen, recipeSub, lutActive: this.photo?.lut !== null, band: this.band?.el() ?? null,
      stage: this.stage, histWidget: this.histWidget, recipes: this.recipes, luts: this.luts,
    });
    this.syncDockCompact();
  }

  private syncDockCompact(): boolean {
    const ipad = isIpadLayout(this.layoutMode);
    const compact = shouldCompactDock(this.layoutMode, this.activeTool, Boolean(this.band?.isCollapsed()));
    return this.ipad?.setDockCompact(compact, ipad) ?? false;
  }

  private toggleBandCollapsed(): void {
    if (!this.band) return;
    const collapsed = this.band.toggleCollapsed();
    if (this.screen) this.screen.dataset.collapsed = collapsed ? '1' : '0';
    this.bar?.setActive(this.activeTool, collapsed);
    this.navCtrl?.setFullView(collapsed);
    this.syncDockCompact();
    syncExportDock(this.shell);
    this.refitStage();
  }

  private refitStage(): void {
    this.boxCache.pv = null;
    this.boxCache.stage = null;
    this.fitStageCanvas();
    this.syncFloatHistPos();
    if (this.activeTool === 'crop') this.cropStage?.onStageResize();
    const token = this.token;
    requestAnimationFrame(() => {
      if (token !== this.token) return;
      this.fitStageCanvas();
      this.engine?.redraw();
      if (this.activeTool === 'crop') this.cropStage?.onStageResize();
      void this.decor?.sync();
      this.syncFloatHistPos();
    });
  }

  private fitStageCanvas(redraw = false): void {
    if (this.mode === 'still') return;
    const engineSize = typeof this.engine?.finalSize === 'function' ? this.engine.finalSize() : null;
    const size = engineSize ?? (this.photo?.bitmap ? { w: this.photo.bitmap.width, h: this.photo.bitmap.height } : null);
    if (fitGpuCanvas(this.stage, this.pv, this.gpuCanvas, size, this.boxCache.pv ?? this.boxCache.stage) && redraw) {
      this.engine?.redraw();
    }
  }

  private openCurves(): void {
    if (!this.curves || !this.screen) return;
    openCurvesSheet(this.shell, this.screen, this.curves, () => this.updateEditedDots());
  }

  private toggleHist(): boolean {
    if (!this.engine) return false;
    this.histOpen = !this.histOpen;
    if (isIpadLayout(this.layoutMode)) {
      saveIpadHist(this.histOpen);
      this.ipad?.syncHistUi(this.histOpen);
    }
    if (this.histWidget) this.histWidget.root.hidden = !this.histOpen;
    this.adjust?.syncHistBtn();
    if (this.histOpen) {
      this.syncFloatHistPos();
      this.requestHist();
    } else {
      this.histPoller.stop();
      this.syncFloatHistPos();
    }
    return this.histOpen;
  }

  private syncFloatHistPos(): void {
    if (!isIpadLayout(this.layoutMode) && this.histOpen && this.stage && this.pv && this.histWidget) {
      const photo = this.photo;
      const dims = photo ? photoExportSize(photo, this.engine) : null;
      positionFloatHist(this.stage, this.pv, this.histWidget.root, dims ? { w: dims[0], h: dims[1] } : null);
    }
    this.compareBtn?.position(this.stage, this.histWidget?.root ?? null);
  }

  private setHolding(on: boolean): void {
    if (!this.photo) { this.holding = false; return; }
    this.holding = on;
    this.navCtrl?.setHolding(on);
    this.renderStageLabel();
    this.push(true);
    this.decor?.onHoldingChanged(on);
  }

  private updateEditedDots(): void {
    if (this.photo && this.bar) this.bar.setEdited(editedFlagsOf(this.photo));
    if (this.photo) { this.ipad?.refreshMore(this.photo); this.ipad?.syncExported([this.photo.id]); }
    this.navCtrl?.refresh(); this.adjust?.syncCurvesDot(); this.samePrev?.sync(); this.thumbCap.schedule();
  }

  /** 配方那边定下了舞台该用哪张烘焙表。 */
  private useLook(key: string, label: string): void {
    this.recipeKey = key;
    this.lookCaption = label;
    if (this.activeTool !== 'crop') this.setLabel(label);
    this.navCtrl?.refresh();
    this.push();
    this.luts?.recipeUpdated();
  }

  /** LUT 这边定下了舞台该用哪张 3D LUT 纹理。 */
  private useLut(token: string | null, label: string | null): void {
    this.lutToken = token;
    this.lutLabel = label;
    this.renderStageLabel();
    this.navCtrl?.refresh();
    this.push();
  }

  private push(skipDecor = false): void {
    if (!this.engine || !this.photo || this.mode === 'still') return;
    if (!this.dragging) this.fitStageCanvas();
    const knobs = this.holding ? zeroKnobs() : this.photo.knobs;
    const lut = this.holding ? null : this.lutToken;
    if (lut && !this.engine.hasLut(lut)) this.luts?.ensureActive();
    this.engine.setLook({
      // 按住看原图：中性转换、不用 LUT、调整归零；边框与画幅位置保持锁定以实现同位置像素对比。
      recipe: this.mode === 'raw' ? (this.holding ? NEUTRAL_BAKE_KEY : this.recipeKey) : null,
      lut,
      lutStrength: 1,
      curve: previewCurve(this.photo.curve, this.holding),
      adjust: toAdjust(knobs),
    });
    this.requestHist(false, false);
    if (!skipDecor && !this.holding) this.decor?.onLookChanged(this.dragging);
    this.hdr.sync();
    if (!this.dragging && !this.holding) this.thumbCap.schedule();
  }

  private setLabel(text: string): void {
    this.caption = text;
    this.renderStageLabel();
  }

  private renderStageLabel(): void {
    if (!this.stageLabel) return;
    this.stageLabel.replaceChildren();
    const noGpu = !this.engine && !this.holding && this.caption === NO_GPU_TITLE;
    const rawOnly = noGpu && !this.photo?.jpg && !this.photo?.bitmap; // 舞台显示「预览不了」时，这里说同一句话
    this.stageLabel.classList.toggle('nogpu', noGpu);
    const text = this.holding ? '原图' : rawOnly ? NO_PREVIEW_TEXT : noGpu ? this.caption : this.lutLabel ? `LUT · ${this.lutLabel}${this.caption ? ` · ${this.caption}` : ''}` : this.caption;
    if (text) this.stageLabel.append(el('span', 'tag neutral', text));
    if (noGpu) this.stageLabel.append(el('span', 'nogpu-note', rawOnly ? NO_GPU_RAW_DETAIL : NO_GPU_DETAIL));
    this.hdr.paintLabel(this.stageLabel, this.stage); this.navCtrl?.syncHdrNote(this.hdr.screenNoteText(), { autoShow: true });
  }

  private enterDrag(layout = true): void {
    if (this.dragging) return;
    this.dragging = true;
    if (layout) this.shell.dataset.drag = '1';
    this.compareBtn?.setHidden(this.activeTool === 'crop' || layout);
    this.api.watch('drag', true);
    const token = this.token;
    requestAnimationFrame(() => {
      if (token === this.token) this.engine?.redraw();
    });
  }

  private leaveDrag(): void {
    this.dragging = false;
    this.shell.dataset.drag = '0';
    this.compareBtn?.setHidden(this.activeTool === 'crop');
    this.syncFloatHistPos();
    this.api.watch('drag', false);
    const token = this.token;
    requestAnimationFrame(() => {
      if (token !== this.token) return;
      this.fitStageCanvas();
      this.engine?.redraw();
      this.decor?.onLookChanged(false);
      this.hdr.sync();
    });
  }

  private requestHist(retry = false, fit = !retry): void {
    this.histPoller.request(retry, fit);
  }

  private restLabelText(): string {
    return this.mode === 'raw' ? this.lookCaption || '中性转换' : this.mode === 'jpg' ? '相机 JPG' : this.lookCaption || (this.photo?.jpg ? '相机 JPG' : '只有 RAW');
  }

  private same(token: number, photo: Photo, version: number, session: number, rev?: number): boolean {
    return (
      token === this.token &&
      this.photo === photo &&
      this.api.session() === session &&
      this.api.photo(photo.id) === photo &&
      photo.version === version &&
      (rev === undefined || photo.rev === rev)
    );
  }
}
