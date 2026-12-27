// 编辑器撤销 / 重做编排：维护会话级单实例历史栈、同步 pasteState.onEdit、响应 ⌘Z / ⇧⌘Z 并在恢复后重同步 GPU 与全部子视图。

import { EditorHistory, MAX_HISTORY_STEPS, type EvictedSnapshot, type HistoryPhoto } from '../lib/editor_history';
import { registerDialWheelHistory, type AdjustView } from './adjust_view';
import type { CropStage } from './crop_stage';
import type { CurvesView } from './curves_view';
import { scheduleDraftSave } from './draft_bar';
import type { EditorMedia, MediaMode } from './editor_media';
import type { EditorNavHandle } from './editor_nav';
import { registerBorderHistoryAmender } from './frame_state';
import type { FrameView } from './frame_view';
import { setEditorHistoryKeys, type EditorHistoryKeys } from './keys';
import type { LutView } from './lut_view';
import { releaseLooks, type AppApi, type Photo } from './model';
import { pasteState } from './paste_state';
import type { RecipeView } from './recipe_view';
import type { StageDecorController } from './stage_finish';
import type { StampBandView } from './stamp_band';

export const editorHistory = new EditorHistory(MAX_HISTORY_STEPS, (photo) => {
  releaseLooks(photo as unknown as Photo);
});

let boundApi: AppApi | null = null;
let pasteWired = false;
let activeRefresh: (() => void) | null = null;
let wheelCoalesce: { session: number; photoId: string; key: string; version: number | undefined; evicted: EvictedSnapshot | null } | null = null;

/** 结束拨轮滚轮合并（切换拨轮标签或其他控件接管时调用）。 */
export function breakDialWheelCoalesce(): void {
  wheelCoalesce = null;
}

/** 拨轮连续滚轮微调：首步立即入栈（快速换张不丢撤销），同照片同参数连续滚动就地合并为单条撤销步；满栈滚回原值时恢复首步淘汰快照。 */
export function recordCoalescedDialStep(photo: Photo, key: string): boolean {
  if (!boundApi) return false;
  const session = boundApi.session();
  const hp = photo as unknown as HistoryPhoto;
  const same =
    wheelCoalesce !== null &&
    wheelCoalesce.session === session &&
    wheelCoalesce.photoId === photo.id &&
    wheelCoalesce.version === photo.version &&
    wheelCoalesce.key === key;
  if (same && wheelCoalesce) {
    const res = editorHistory.replaceTop(session, hp, wheelCoalesce.evicted);
    wheelCoalesce = res === 'popped' ? null : wheelCoalesce;
    activeRefresh?.();
    return res !== 'noop';
  }
  const { recorded, evicted } = editorHistory.recordWithEvicted(session, hp);
  wheelCoalesce = recorded ? { session, photoId: photo.id, version: photo.version, key, evicted } : null;
  activeRefresh?.();
  return recorded;
}

function exposeDevHistory(api: AppApi): void {
  if (!import.meta.env?.DEV) return;
  const find = (key: string): Photo | undefined => {
    const direct = api.photo(key);
    if (direct) return direct;
    return api.photos().find((p) => p.stem === key || p.id === key.toLowerCase());
  };
  const w = window as unknown as {
    __gxrHistory?: {
      counts(key: string): { undo: number; redo: number };
      canUndo(key: string): boolean;
      canRedo(key: string): boolean;
    };
  };
  w.__gxrHistory = {
    counts: (key) => {
      const p = find(key);
      return p ? editorHistory.counts(api.session(), p as unknown as HistoryPhoto) : { undo: 0, redo: 0 };
    },
    canUndo: (key) => {
      const p = find(key);
      return p ? editorHistory.canUndo(api.session(), p as unknown as HistoryPhoto) : false;
    },
    canRedo: (key) => {
      const p = find(key);
      return p ? editorHistory.canRedo(api.session(), p as unknown as HistoryPhoto) : false;
    },
  };
}

/** 绑定全局 pasteState.onEdit 同步：粘贴或撤销粘贴改动任何已跟踪照片时，历史栈紧跟最新状态。 */
export function syncHistoryApi(api: AppApi): void {
  boundApi = api;
  exposeDevHistory(api);
  if (pasteWired) return;
  pasteWired = true;
  registerBorderHistoryAmender((photo, staleLogoId, replacement) => {
    const extra =
      wheelCoalesce && wheelCoalesce.photoId === photo.id && wheelCoalesce.version === photo.version
        ? wheelCoalesce.evicted
        : null;
    editorHistory.amendBorderLogo(photo.id, photo.version, staleLogoId, replacement, extra);
  });
  pasteState.onEdit((ids) => {
    if (!boundApi) return;
    if (wheelCoalesce && ids.has(wheelCoalesce.photoId)) wheelCoalesce = null;
    const session = boundApi.session();
    for (const id of ids) {
      const photo = boundApi.photo(id);
      if (photo && editorHistory.has(session, photo as unknown as HistoryPhoto)) {
        editorHistory.record(session, photo as unknown as HistoryPhoto);
      }
    }
    activeRefresh?.();
  });
}

export interface EditorHistoryContext {
  api(): AppApi;
  photo(): Photo | null;
  mode(): MediaMode;
  token(): number;
  dragging(): boolean;
  media(): EditorMedia;
  navCtrl(): EditorNavHandle | null;
  recipes(): RecipeView | null;
  luts(): LutView | null;
  adjust(): AdjustView | null;
  curves(): CurvesView | null;
  frames(): FrameView | null;
  stampBand(): StampBandView | null;
  cropStage(): CropStage | null;
  decor(): StageDecorController | null;
  invalidateHdr(): void;
  push(): void;
  fitStageCanvas(redraw?: boolean): void;
  syncFloatHistPos(): void;
  updateEditedDots(): void;
}

export class EditorHistoryController {
  private restoring = false;
  private readonly keyHooks: EditorHistoryKeys;
  private readonly refreshHook: () => void;
  private readonly ctx: EditorHistoryContext;

  constructor(ctx: EditorHistoryContext) {
    this.ctx = ctx;
    this.keyHooks = {
      undo: () => {
        this.undo();
      },
      redo: () => {
        this.redo();
      },
    };
    this.refreshHook = () => this.syncNav();
  }

  onOpen(photo: Photo): void {
    wheelCoalesce = null;
    registerDialWheelHistory({ record: recordCoalescedDialStep, reset: breakDialWheelCoalesce });
    const api = this.ctx.api();
    syncHistoryApi(api);
    editorHistory.ensureBase(api.session(), photo as unknown as HistoryPhoto);
    activeRefresh = this.refreshHook;
    setEditorHistoryKeys(this.keyHooks, this.keyHooks);
  }

  syncNav(): void {
    const nav = this.ctx.navCtrl();
    const photo = this.ctx.photo();
    if (!nav || !photo) return;
    const session = this.ctx.api().session();
    const hp = photo as unknown as HistoryPhoto;
    nav.setHistory(editorHistory.canUndo(session, hp), editorHistory.canRedo(session, hp));
  }

  record(): boolean {
    if (this.restoring) return false;
    wheelCoalesce = null;
    const photo = this.ctx.photo();
    if (!photo) return false;
    const session = this.ctx.api().session();
    const recorded = editorHistory.record(session, photo as unknown as HistoryPhoto);
    this.syncNav();
    return recorded;
  }

  /** 原地外部套用（「同上一张」或 ⌘V）落定后：严格只记一条历史步并同步全部子视图与 GPU，不重建编辑器；返回是否实际新入栈。 */
  syncExternalApply(geometryChanged: boolean): boolean {
    const photo = this.ctx.photo();
    if (!photo) return false;
    this.ctx.curves()?.cancelDrag();
    const recorded = this.record();
    this.syncOpenViews(photo, geometryChanged);
    return recorded;
  }

  undo(): boolean {
    return this.apply('undo');
  }

  redo(): boolean {
    return this.apply('redo');
  }

  destroy(): void {
    wheelCoalesce = null;
    if (activeRefresh === this.refreshHook) {
      activeRefresh = null;
      registerDialWheelHistory(null);
    }
    setEditorHistoryKeys(null, this.keyHooks);
  }

  private apply(dir: 'undo' | 'redo'): boolean {
    if (this.restoring || this.ctx.dragging()) return false;
    wheelCoalesce = null;
    const photo = this.ctx.photo();
    if (!photo) return false;
    this.ctx.curves()?.cancelDrag();
    const session = this.ctx.api().session();
    const hp = photo as unknown as HistoryPhoto;
    this.restoring = true;
    try {
      const res = dir === 'undo' ? editorHistory.undo(session, hp) : editorHistory.redo(session, hp);
      if (!res.changed) return false;
      scheduleDraftSave();
      this.syncOpenViews(photo, res.geometryChanged);
      return true;
    } finally {
      this.restoring = false;
    }
  }

  private syncOpenViews(photo: Photo, geometryChanged: boolean): void {
    const cropStage = this.ctx.cropStage();
    if (geometryChanged) {
      cropStage?.syncFromPhoto(false);
      if (this.ctx.mode() === 'raw') {
        this.ctx.recipes()?.neutral(null);
        void this.ctx.media().neutralCards(photo, `raw:${photo.id}`, this.ctx.token());
      }
      this.ctx.decor()?.onCropChanged();
    } else {
      cropStage?.syncFromPhoto(true);
    }
    this.ctx.recipes()?.refresh();
    this.ctx.luts()?.refresh();
    this.ctx.adjust()?.refresh();
    this.ctx.curves()?.refresh();
    this.ctx.frames()?.refresh();
    this.ctx.stampBand()?.refresh();
    void this.ctx.decor()?.sync();
    this.ctx.invalidateHdr();
    this.ctx.push();
    if (geometryChanged) {
      this.ctx.fitStageCanvas(true);
      this.ctx.syncFloatHistPos();
    }
    this.ctx.updateEditedDots();
    this.syncNav();
  }
}
