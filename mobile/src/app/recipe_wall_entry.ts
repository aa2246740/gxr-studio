// 配方墙单 DOM 入口按钮与宿主生命周期控制：严格维持全页至多 1 个 [data-act="recipe-wall"]，不可用或 LUT 子模式时彻底摘除。

import type { Engine, Geometry } from '../../../frontend/src/index';
import { normalizeCreative } from '../lib/creative_spec';
import { curveJson } from '../lib/export_request';
import type { Card, Shelf } from '../lib/recipes';
import { canOpenRecipeWall, hasNonRecipeVisualEdits } from '../lib/recipe_wall_state';
import { button, el, icon } from './dom';
import type { CardBakeController } from './looks';
import type { AppApi, Photo } from './model';
import type { Scene } from './recipe_view_parts';
import { openRecipeWall, type RecipeWallHandle, type WallCloseReason } from './recipe_wall';

const GRID_ICON = 'M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h6v6h-6z';

export type WallHostMount = (btn: HTMLButtonElement | null) => void;

export interface WallEntryMountOpts {
  btn: HTMLButtonElement;
  scene: Scene;
  photo: Photo;
  recipeSub: 'recipe' | 'lut';
  ipadMode: boolean;
  fineTune: boolean;
  ipadMount: WallHostMount | null;
  phoneHead: HTMLElement;
}

export interface RecipeWallHostCtx {
  shell: () => HTMLElement | null;
  api: AppApi;
  engine: Engine | null;
  photo: Photo;
  rawKey: () => string | null;
  scene: () => Scene;
  levelsOf: (card: Card, scene: Scene) => Record<string, number> | undefined;
  activeCard: (scene: Scene) => Card | null;
  geometry: () => Promise<{ geometry: Geometry; cropped: boolean }>;
  isDragging: () => boolean;
  bakeCtrl: CardBakeController<Card>;
  currentShelf: () => Shelf;
  ipadMode: () => boolean;
  fineTune: () => boolean;
  phoneHead: HTMLElement;
  onPick: (card: Card, pickedShelf: Shelf) => void;
  onClosed: (reason: WallCloseReason) => void;
}

/** 创建唯一的「配方墙」入口按钮（点击前确保自身获焦，关墙后 keys.ts 可稳定把焦点归还到此按钮）。 */
export function createWallTrigger(onOpen: () => void): HTMLButtonElement {
  const btn = button('recipe-wall-btn', '');
  btn.dataset.act = 'recipe-wall';
  btn.setAttribute('aria-label', '配方墙');
  btn.setAttribute('aria-haspopup', 'dialog');
  btn.append(icon(GRID_ICON), el('span', 'recipe-wall-lab', '配方墙'));
  btn.addEventListener('click', () => {
    if (document.activeElement !== btn) btn.focus({ preventScroll: true });
    onOpen();
  });
  return btn;
}

export function isWallAvailable(scene: Scene, photo: Photo, recipeSub: 'recipe' | 'lut'): boolean {
  return canOpenRecipeWall({
    raw: scene.raw,
    diptych: photo.diptych,
    dat: scene.dat,
    gpu: scene.gpu,
    calibrated: scene.state.state === 'ready',
    list: scene.list,
    recipeSub,
  });
}

export function photoHasBaseNoteEdits(photo: Photo): boolean {
  return hasNonRecipeVisualEdits({
    lut: photo.lut,
    hasCurve: curveJson(photo.curve) !== null,
    knobs: photo.knobs as unknown as Record<string, number>,
    hasCreative: normalizeCreative(photo.creative) !== null,
  });
}

/**
 * 同步唯一按钮在当前布局中的挂载位置：
 * - 不可用（纯 JPG / 半格双联 / 缺 DAT / 无 GPU / 未校准 / LUT 子模式）或手机处于微调子页：从 DOM 彻底摘除。
 * - 电脑与 iPad：通过 ipadMount 挂到 .ipad-recipe-strip 左侧控制区（紧邻 .vseg，不挤占「同上一张」）。
 * - 手机竖屏 / 横屏：挂到 .band-recipe-hd 顶栏右侧（与「参数」胶囊并排，128pt 单带零增高）。
 */
export function syncWallTriggerMount(opts: WallEntryMountOpts): boolean {
  const available = isWallAvailable(opts.scene, opts.photo, opts.recipeSub);
  if (!available || (!opts.ipadMode && opts.fineTune)) {
    opts.ipadMount?.(null);
    opts.btn.remove();
    return false;
  }
  if (opts.ipadMode) {
    if (opts.ipadMount) {
      opts.ipadMount(opts.btn);
    } else {
      opts.btn.remove();
      return false;
    }
    return true;
  }
  opts.ipadMount?.(null);
  if (opts.btn.parentElement !== opts.phoneHead) {
    opts.phoneHead.append(opts.btn);
  }
  return true;
}

/** 挂在 RecipeView 上的配方墙宿主控制器：管理单按钮挂载与全屏配方墙开关生命周期。 */
export class RecipeWallHost {
  private readonly btn: HTMLButtonElement;
  private readonly ctx: RecipeWallHostCtx;
  private sub: 'recipe' | 'lut' = 'recipe';
  private ipadMount: WallHostMount | null = null;
  private handle: RecipeWallHandle | null = null;

  constructor(ctx: RecipeWallHostCtx) {
    this.ctx = ctx;
    this.btn = createWallTrigger(() => this.open());
  }

  isOpen(): boolean {
    return this.handle !== null;
  }

  syncMount(mount: WallHostMount | null, sub: 'recipe' | 'lut'): void {
    this.ipadMount = mount;
    this.sub = sub;
    if (sub !== 'recipe') this.handle?.close('dismiss');
    this.syncTrigger(this.ctx.scene());
  }

  syncTrigger(scene: Scene): void {
    syncWallTriggerMount({
      btn: this.btn,
      scene,
      photo: this.ctx.photo,
      recipeSub: this.sub,
      ipadMode: this.ctx.ipadMode(),
      fineTune: this.ctx.fineTune(),
      ipadMount: this.ipadMount,
      phoneHead: this.ctx.phoneHead,
    });
  }

  refresh(): void {
    this.handle?.refresh();
  }

  open(): void {
    const shell = this.ctx.shell();
    const engine = this.ctx.engine;
    if (!shell || !engine) return;
    this.handle?.close('dismiss');
    this.handle = openRecipeWall({
      shell,
      api: this.ctx.api,
      engine,
      photo: this.ctx.photo,
      rawKey: this.ctx.rawKey,
      scene: this.ctx.scene,
      levelsOf: this.ctx.levelsOf,
      activeCard: this.ctx.activeCard,
      geometry: this.ctx.geometry,
      isDragging: this.ctx.isDragging,
      bakeCtrl: this.ctx.bakeCtrl,
      initialShelf: this.ctx.currentShelf(),
      onPick: this.ctx.onPick,
      onClose: (reason) => {
        this.handle = null;
        this.ctx.onClosed(reason);
      },
    });
  }

  destroy(): void {
    this.handle?.close('dismiss');
    this.handle = null;
    this.ipadMount?.(null);
    this.btn.remove();
  }
}
