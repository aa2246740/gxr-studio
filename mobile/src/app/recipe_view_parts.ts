// 配方视图（recipe_view.ts）的几块独立代码，原样从 recipe_view.ts、recipe_band.ts 挪过来，免得两个文件超过 800 行。

import type { Geometry } from '../../../frontend/src/index';
import { unitOfLens, type Unit } from '../lib/calib';
import { mergeMeta } from '../lib/exif';
import { adoptedSelectionOf, cameraRecipeErrorOf, DEFAULT_CARD, KNOB_NAMES, recipeUnitOf, shelf } from '../lib/recipes';
import type { AdoptedSelection, CameraRecipeError, Card, Control, Shelves } from '../lib/recipes';
import type { Book, UnitState } from './book';
import { button, el, icon } from './dom';
import { lookCache } from './looks';
import type { Photo } from './model';
import { RESTORE } from './recipe_names';

export const GEOMETRY: Geometry = { straighten: 0, rotate90: 0, flip: false, vertical: 0, horizontal: 0, distortion: 0, box: null };
export const ADJUST = {
  exposure_ev: 0,
  wb: { warm: 0, tint: 0 },
  contrast: 0,
  highlight: 0,
  shadow: 0,
  whites: 0,
  black_point: 0,
  saturation: 0,
  vibrance: 0,
  texture: 0,
  clarity: 0,
  dehaze: 0,
  denoise_luma: 0,
  denoise_chroma: 0,
  vignette: 0,
};

export interface StageHooks {
  /** 照片现在是显卡上的 RAW、显卡上的相机 JPG，还是静态图。 */
  mode(): 'raw' | 'jpg' | 'still';
  /** 换成这张烘焙表，并写舞台上的标签。 */
  look(key: string, label: string): void;
  dragging(): boolean;
  /** 「配方」页现在开着没有。 */
  recipeTab(): boolean;
  /** 几何与裁切框（给配方卡小图裁剪预览）。 */
  geometry(): Promise<{ geometry: Geometry; cropped: boolean }>;
  /** 点带首「LUT」切到 LUT 子视图。 */
  openLut?(): void;
  /** 当前照片是否选中了 LUT（控制「LUT」键蓝点）。 */
  lutActive?(): boolean;
  /** 配方微调拖动时的数值胶囊。 */
  onScrub?(text: string | null): void;
  /** 配方改动后刷新底栏圆点。 */
  onEditedChanged?(): void;
  /** 配方选择、旋钮落定或还原后写入撤销栈。 */
  onCommit?(): void;
}

export interface Scene {
  raw: boolean;
  gpu: boolean;
  dat: boolean;
  photoUnit: Unit | null;
  unit: Unit;
  iso: number | null;
  state: UnitState;
  list: Shelves | null;
  generation: number | null;
  adopted: AdoptedSelection | null;
  camError: CameraRecipeError | null;
}

/** 配方视图现在的场景（原样从 recipe_view.ts 的 scene() 挪过来）。 */
export function sceneOf(book: Book, gpu: boolean, photo: Photo): Scene {
  const rawDat = book.dat;
  const dat = book.usableDatFor(photo);
  const adopted = adoptedSelectionOf(photo, dat);
  const camError = cameraRecipeErrorOf(photo, rawDat);
  const meta = mergeMeta(photo.jpgMeta, photo.dngMeta);
  const photoUnit = unitOfLens(meta.lens);
  const unit = recipeUnitOf(photo.choice, adopted, photoUnit);
  return {
    raw: photo.dng !== null,
    gpu,
    dat: dat !== null,
    photoUnit,
    unit,
    iso: meta.iso,
    state: book.unitStateFor(photo, unit),
    list: book.shelvesFor(photo, unit),
    generation: dat?.generation ?? null,
    adopted,
    camError,
  };
}

/** 下面三个原样从 recipe_view.ts 挪过来：这张卡现在的档位、选中（或采用）的那张卡、旋钮顺序（强度在前）。 */
export function levelsOfCard(photo: Photo, card: Card, scene: Scene): Record<string, number> | undefined {
  const choice = photo.choice;
  if (choice?.id === card.id) return photo.levels.get(card.id);
  if (!choice && scene.adopted?.choice.id === card.id) return scene.adopted.levels;
  if (!choice && !scene.adopted && card.id === DEFAULT_CARD) return undefined;
  return photo.memory.get(card.id);
}

export function activeCardOf(photo: Photo, scene: Scene): Card | null {
  const choice = photo.choice;
  const adopted = scene.adopted;
  const find = (id: string) => (scene.list ? (shelf(scene.list, 'all').find((card) => card.id === id) ?? null) : null);
  if (choice && choice.unit === scene.unit) return find(choice.id);
  if (!choice && adopted && adopted.choice.unit === scene.unit) return find(adopted.choice.id);
  return null;
}

export function orderedControls(card: Card): Control[] {
  const amount = card.controls.filter((c) => c.name === 'amount');
  const rest = card.controls.filter((c) => c.name !== 'amount');
  return [...amount, ...rest];
}

/** 这张照片的拍摄配方和拍摄时记下的档位，不看现在选了什么（「还原」用）。 */
export function shotOf(photo: Photo, book: Book): AdoptedSelection | null {
  return adoptedSelectionOf({ ...photo, choice: null, recipeOff: false }, book.usableDatFor(photo));
}

export function centerStripCard(strip: HTMLElement, cardId: string): boolean {
  if (!strip.isConnected || strip.clientWidth <= 0) return false;
  const active = strip.querySelector<HTMLElement>('.rc.on');
  if (!active || active.dataset.card !== cardId) return false;
  const sr = strip.getBoundingClientRect();
  const cr = active.getBoundingClientRect();
  let targetLeft = strip.scrollLeft + (cr.left - sr.left) + cr.width / 2 - sr.width / 2;
  const usable = (el: Element | null): HTMLElement | null =>
    el instanceof HTMLElement && el.classList.contains('rc') && !el.classList.contains('lockd') ? el : null;
  const neighbor = usable(active.nextElementSibling) ?? usable(active.previousElementSibling);
  if (neighbor) {
    const nr = neighbor.getBoundingClientRect();
    const pairLeft = Math.min(cr.left, nr.left);
    const pairWidth = Math.max(cr.right, nr.right) - pairLeft;
    const gap = Math.max(0, pairWidth - cr.width - nr.width);
    // 390pt 竖屏下横条可视宽约 231pt，只把选中卡放正中会把左右邻卡各裁切一截；
    // 让「选中卡 + 一张邻卡」靠边缘完整落入视口，另一侧邻卡中心也保留在视口内，兼顾完整邻卡点击与三卡中心可达。
    if (pairWidth <= sr.width && (sr.width - cr.width) / 2 < nr.width + gap) {
      const edgeInset = Math.max(2, Math.min(6, Math.floor(sr.width - pairWidth - gap - cr.width / 2 - 2)));
      targetLeft =
        nr.left >= cr.left
          ? strip.scrollLeft + (nr.right - sr.right) + edgeInset
          : strip.scrollLeft + (nr.left - sr.left) - edgeInset;
    }
  }
  const maxScroll = Math.max(0, strip.scrollWidth - strip.clientWidth);
  strip.scrollLeft = Math.max(0, Math.min(maxScroll, targetLeft));
  return true;
}

/** 位图的身份号（原样从 recipe_band.ts 挪过来）。 */
const bitmapIds = new WeakMap<ImageBitmap, number>();
let nextBitmapId = 1;

export function bitmapId(bitmap: ImageBitmap): number {
  let id = bitmapIds.get(bitmap);
  if (!id) {
    id = nextBitmapId++;
    bitmapIds.set(bitmap, id);
  }
  return id;
}

export function stripStateOf(scene: Scene): string {
  if (!scene.raw) return 'jpg-only';
  if (!scene.dat) return 'no-recipe-file';
  return scene.state.state === 'ready' ? 'calibrated' : 'uncalibrated';
}

export interface PaintSlotTarget {
  card: Card;
  thumb: HTMLElement;
  sub: HTMLElement;
}

export function paintRecipeSlots(
  slots: readonly PaintSlotTarget[],
  scene: Scene,
  photo: Photo,
  book: Book,
  mode: 'raw' | 'jpg' | 'still',
  neutralBitmap: ImageBitmap | null,
  neutralLabel: string,
  predictedLabel: string,
): void {
  const cropped = photo.crop !== null || photo.geometry.straighten !== 0;
  for (const slot of slots) {
    const { card, thumb, sub } = slot;
    let bitmap: ImageBitmap | null = null;
    let text = '';
    let source = '';
    if (!scene.raw) {
      bitmap = photo.bitmap;
      source = '相机 JPG';
    } else if (!scene.gpu) {
      bitmap = photo.bitmap;
      source = text = photo.jpg ? '相机 JPG' : photo.bitmap ? '内嵌预览' : '只有 RAW';
    } else if (!scene.dat) {
      const useJpg = mode === 'jpg' && photo.bitmap !== null;
      bitmap = useJpg ? photo.bitmap : photo.neutral?.bitmap === neutralBitmap ? neutralBitmap : null;
      source = useJpg ? '相机 JPG' : neutralLabel;
    } else if (scene.state.state !== 'ready') {
      bitmap = photo.neutral?.bitmap === neutralBitmap ? neutralBitmap : null;
      source = text = neutralLabel;
    } else {
      const key = book.bakeKey(card, scene.unit, scene.iso, levelsOfCard(photo, card, scene));
      const look = key ? lookCache.get(photo, key) : null;
      if (look) {
        bitmap = look;
        source = predictedLabel;
      }
      text = card.desc ?? '';
    }
    sub.textContent = text;
    thumb.dataset.cropped = cropped && scene.raw && scene.gpu ? '1' : '0';
    const want = bitmap ? `${source}:${bitmapId(bitmap)}` : '';
    if (thumb.dataset.drawn === want) continue;
    thumb.querySelector('canvas')?.remove();
    thumb.dataset.drawn = want;
    thumb.dataset.source = bitmap ? source : '';
    if (!bitmap) continue;
    const mini = document.createElement('canvas');
    mini.width = bitmap.width;
    mini.height = bitmap.height;
    mini.getContext('2d')?.drawImage(bitmap, 0, 0);
    thumb.prepend(mini);
  }
}

const CHECK_PATH = 'M5 12.5l4.5 4.5L19 7.5';

export function syncCardMark(node: HTMLElement, thumb: HTMLElement, on: boolean): void {
  node.classList.toggle('on', on);
  const existing = thumb.querySelector('.ckk');
  if (on && !existing) {
    const tick = el('span', 'ckk');
    tick.append(icon(CHECK_PATH));
    thumb.append(tick);
  } else if (!on && existing) {
    existing.remove();
  }
}

export function buildPhoneFineTopRow(
  controls: readonly Control[],
  activeKnob: string,
  canRestore: boolean,
  knobsBox: HTMLElement,
  onSelect: (name: string) => void,
  onBack: () => void,
  onRestore: () => void,
): HTMLElement {
  const topRow = el('div', 'fine-top');
  const back = button('chip fine-back', '‹ 配方');
  back.dataset.act = 'recipe-back';
  back.addEventListener('click', onBack);
  const knobChips = el('div', 'chips knob-chips');
  for (const control of controls) {
    const chip = button(control.name === activeKnob ? 'chip on' : 'chip', KNOB_NAMES[control.name] ?? control.label);
    chip.dataset.knobChip = control.name;
    chip.addEventListener('click', () => {
      onSelect(control.name);
      for (const item of knobChips.querySelectorAll('.chip')) item.classList.toggle('on', item === chip);
      for (const row of knobsBox.querySelectorAll<HTMLElement>('.krow')) row.hidden = row.dataset.knob !== control.name;
    });
    knobChips.append(chip);
  }
  const restore = button('chip restore-chip', RESTORE);
  restore.dataset.act = 'recipe-restore';
  restore.disabled = !canRestore;
  restore.addEventListener('click', onRestore);
  knobChips.append(restore);
  topRow.append(back, knobChips);
  return topRow;
}
