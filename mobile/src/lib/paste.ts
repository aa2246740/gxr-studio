// 把一张照片的编辑套用到别的照片，以及把一批撤销回去。照桌面 `render/paste.py` 的 `paste_one`、`PasteUndo`、`restore`：
// - 配方组：镜头单元不同 → unit_mismatch；只有 JPG → needs_raw（近似模式关着，`recipe_without_raw` 是 false）；
//   这份相机配方文件里这个单元没有这个配方 → recipe_rejected；否则换成这个配方和它的档位；来源的 memory 不是空的就整份跟过来，
//   是空的就保留目标原来的（`render/edits.write`：请求里没有 memory 键时沿用 sidecar 里的）。
// - 调整组：全部换成复制来的调整和曲线，0 和恒等曲线也算（恒等会把目标的曲线清掉）。
// - 复制时没带上的组 → not_copied。配方组要么整个套用，要么整个不套用。
// - 撤销只在照片还停在套用后的那一版（rev）时才还原；同一批里套到同一张两次，还原到最早的样子；只留最近 20 批。
// 纯函数，不碰界面和 WASM：镜头单元、配方列表由调用方给，Node 测试直接跑。

import type { Choice } from './recipes';
import type { Unit } from './calib';
import type { CropState, GeometryState } from './crop';
import { DEFAULT_FRAME, DEFAULT_STAMP, normalizeFrame, normalizeStamp, type FrameSpec, type StampSpec } from './frame_spec.ts';
import type { Frame } from './photo_size';
import type { GroupId, Outcome, Skip, UndoCounts } from './paste_text';
import type { Knobs } from '../app/model';
import { normalizeCreative, type CreativeSpec } from './creative_spec.ts';
import { CURVE_LABELS, curveJson, type CurveMap } from './export_request';

function zeroGeometry(): GeometryState {
  return { straighten: 0 };
}

function cloneCrop(crop: CropState | null): CropState | null {
  return crop ? { preset: crop.preset, rect: [crop.rect[0], crop.rect[1], crop.rect[2], crop.rect[3]], angle_deg: crop.angle_deg } : null;
}

function rectFromArray(a: readonly number[] | null | undefined): { x: number; y: number; w: number; h: number } {
  if (!Array.isArray(a) || a.length !== 4) return { x: 0, y: 0, w: 1, h: 1 };
  return { x: a[0], y: a[1], w: a[2], h: a[3] };
}

export const MAX_UNDO_BATCHES = 20;

export type KnobMap = Knobs;
export type Levels = Map<string, Record<string, number>>;

/** 一张照片这次会话里的编辑状态（`Photo` 的这几项）。 */
export interface Editable {
  id: string;
  rev: number;
  /** 文件的版本（重新选同一张照片就加一）。没有就不核对。 */
  version?: number;
  choice: Choice | null;
  /** 显式关闭拍摄配方采用（如套用了仅含 LUT 的剪贴板，对应桌面 sidecar recipe: null）。 */
  recipeOff?: boolean;
  /** 选中的 LUT（cube_id），null 表示不用 LUT。 */
  lut?: string | null;
  /** 选中的配方的档位（桌面 recipe.levels），键是 choice.id。 */
  levels: Levels;
  /** 桌面的 memory：切走的配方各自记着的档位。 */
  memory: Levels;
  knobs: KnobMap;
  /** 曲线。没有这个字段的旧对象，套用和撤销都不碰它。 */
  curve?: CurveMap | null;
  /** 创意效果。没有这个字段的旧对象，套用和撤销都不碰它。 */
  creative?: CreativeSpec | null;
  frame?: Frame | null;
  geometry?: GeometryState;
  crop?: CropState | null;
  border?: FrameSpec;
  stamp?: StampSpec;
}

/** 剪贴板：复制那一刻的深拷贝，之后来源再改也不影响。 */
export interface Clip {
  groups: GroupId[];
  from: { id: string; stem: string };
  /** levels 是选中那个配方的档位；memory 是空的时套用不动目标的 memory（桌面 recipeBody 只在非空时带 memory）。 */
  recipe: { choice: Choice; levels: Record<string, number>; memory: Levels } | null;
  lut?: string | null;
  knobs: KnobMap | null;
  /** 复制了调整组才有。null 是恒等，套用时清掉目标的曲线。 */
  curve?: CurveMap | null;
  /** 复制了创意组才有。null 表示清空创意效果。 */
  creative?: CreativeSpec | null;
  geometry: GeometryState | null;
  crop: { preset: string; rect: [number, number, number, number] } | null;
  border?: FrameSpec | null;
  stamp?: StampSpec | null;
}

/** 目标照片能不能用的判断依据。 */
export interface Target {
  photo: Editable;
  /** 有没有 DNG（桌面 `"dng" in files`）。 */
  raw: boolean;
  /** 照片的镜头单元（`unitOfLens`），认不出是 null：桌面这时不算单元不同。 */
  unit: Unit | null;
  /** 点「套用」那一刻的文件版本和编辑版本（不给就取这一批开始时的）。提交前核对，变了就不写。 */
  version?: number;
  rev?: number;
}

/** 桌面 `render/paste.py` 的 `_failed` 和 `api/paste_routes.py`：这一张没处理，结果里记成 error。 */
function failed(id: string, code: 'rev_conflict' | 'photo_not_found'): Outcome {
  const message = code === 'rev_conflict' ? '这张照片已在别处修改，没有粘贴。' : '找不到这张照片。';
  return { id, status: 'error', applied: [], skipped: [], code, message };
}

export interface Env {
  /** 这份相机配方文件里，这个单元列出了这张卡没有。 */
  listed(unit: Unit, cardId: string): boolean;
  /** 只有 JPG 能不能用配方。近似模式关着（`finish/approx.py` ENABLED），所以是 false。 */
  recipeWithoutRaw: boolean;
  /** 这个 LUT 需要 RAW 吗（非显示空间）；图库里已经删掉了就返回 `'missing'`。 */
  lutNeedsRaw?: (cubeId: string) => boolean | 'missing';
}

export interface GeomHooks {
  applyGeometry(
    photo: Editable,
    geometry: GeometryState,
  ): Promise<{ geometry: GeometryState; crop: CropState | null }>;
  applyCrop(
    photo: Editable,
    nextGeometry: GeometryState,
    nextCrop: CropState | null,
    preset: string,
    rect: [number, number, number, number],
  ): Promise<{ geometry: GeometryState; crop: CropState | null }>;
}

/** 套用之前这张照片的样子（撤销用）。 */
export interface Before {
  choice: Choice | null;
  recipeOff?: boolean;
  lut?: string | null;
  levels: Levels;
  memory: Levels;
  knobs: KnobMap;
  curve?: CurveMap | null;
  creative?: CreativeSpec | null;
  geometry?: GeometryState;
  crop?: CropState | null;
  border?: FrameSpec;
  stamp?: StampSpec;
}

export function cloneLevels(levels: Levels): Levels {
  const out: Levels = new Map();
  for (const [key, value] of levels) out.set(key, { ...value });
  return out;
}

export function snapshot(photo: Editable): Before {
  return {
    choice: photo.choice ? { ...photo.choice } : null,
    ...('recipeOff' in photo || photo.recipeOff ? { recipeOff: Boolean(photo.recipeOff) } : {}),
    lut: photo.lut ?? null,
    levels: cloneLevels(photo.levels),
    memory: cloneLevels(photo.memory),
    knobs: { ...photo.knobs },
    ...('curve' in photo ? { curve: curveJson(photo.curve) } : {}),
    ...('creative' in photo ? { creative: normalizeCreative(photo.creative) } : {}),
    ...(photo.geometry !== undefined ? { geometry: { straighten: photo.geometry.straighten } } : {}),
    ...('crop' in photo ? { crop: cloneCrop(photo.crop ?? null) } : {}),
    ...(photo.border !== undefined ? { border: { ...photo.border } } : {}),
    ...(photo.stamp !== undefined ? { stamp: { ...photo.stamp } } : {}),
  };
}

/** 配方组「设置过」：选了配方或 LUT。 */
export function recipeIsSet(photo: Editable): boolean {
  return photo.choice !== null || (photo.lut ?? null) !== null;
}

/** 调整组「设置过」：有一项调整不是 0，或者曲线不是恒等（桌面 `groupSource` 的 adjust）。 */
export function adjustIsSet(photo: Editable): boolean {
  return Object.values(photo.knobs).some((value) => Number(value) !== 0) || curveJson(photo.curve) !== null;
}

/** 04b 摘要里的曲线。名字用桌面曲线页的叫法：主曲线、红曲线、绿曲线、蓝曲线。 */
export function curveSummary(curve: CurveMap | null | undefined): string {
  const normalized = curveJson(curve);
  if (!normalized) return '';
  const names: string[] = [];
  for (const [key, label] of CURVE_LABELS) {
    if (normalized[key]) names.push(key === 'master' ? label : `${label}曲线`);
  }
  return names.join('、');
}

/** 几何组「设置过」：手机上只有拉直（旋转和翻转不算在内）。 */
export function geometryIsSet(photo: Editable): boolean {
  return (photo.geometry?.straighten ?? 0) !== 0;
}

/** 裁剪组「设置过」（`paste_core.js` cropIsSet）：比例不是原始，或框没有占满整张。 */
export function cropIsSet(photo: Editable): boolean {
  const c = photo.crop;
  if (!c) return false;
  const r = rectFromArray(c.rect);
  return c.preset !== 'original' || r.w < 0.999 || r.h < 0.999 || r.x > 0.001 || r.y > 0.001;
}

/** 边框组「设置过」（`paste_core.js` groupSource）：样式不是 `none`。 */
export function frameIsSet(photo: Editable): boolean {
  return Boolean(photo.border && photo.border.style !== 'none');
}

/** 时间戳组「设置过」（`paste_core.js` groupSource）：开关打开。 */
export function stampIsSet(photo: Editable): boolean {
  return Boolean(photo.stamp && photo.stamp.enabled);
}

/** 创意组「设置过」：非关闭且强度非 0。 */
export function creativeIsSet(photo: Editable): boolean {
  return normalizeCreative(photo.creative) !== null;
}

/** 这张照片里有设置、可以复制的组（`groupsPresent`）。 */
export function groupsPresent(photo: Editable): GroupId[] {
  const out: GroupId[] = [];
  if (recipeIsSet(photo)) out.push('recipe');
  if (adjustIsSet(photo)) out.push('adjust');
  if (geometryIsSet(photo)) out.push('geometry');
  if (cropIsSet(photo)) out.push('crop');
  if (frameIsSet(photo)) out.push('frame');
  if (stampIsSet(photo)) out.push('stamp');
  if (creativeIsSet(photo)) out.push('creative');
  return out;
}

/** `copyFromView`：勾选的、这张照片里确实有设置的组进剪贴板。没有可复制的就不给剪贴板。 */
export function copyFrom(photo: Editable, stem: string, groups: readonly GroupId[]): { clip: Clip | null; copied: GroupId[]; empty: GroupId[] } {
  const present = new Set(groupsPresent(photo));
  const copied = groups.filter((id) => present.has(id));
  const empty = groups.filter((id) => !present.has(id));
  if (!copied.length) return { clip: null, copied, empty };
  const hasRecipe = copied.includes('recipe');
  const clip: Clip = {
    groups: copied,
    from: { id: photo.id, stem },
    recipe:
      hasRecipe && photo.choice
        ? { choice: { ...photo.choice }, levels: { ...(photo.levels.get(photo.choice.id) ?? {}) }, memory: cloneLevels(photo.memory) }
        : null,
    lut: hasRecipe ? (photo.lut ?? null) : null,
    knobs: copied.includes('adjust') ? { ...photo.knobs } : null,
    ...(copied.includes('adjust') ? { curve: curveJson(photo.curve) } : {}),
    ...(copied.includes('creative') ? { creative: normalizeCreative(photo.creative) } : {}),
    geometry: copied.includes('geometry') ? { straighten: photo.geometry?.straighten ?? 0 } : null,
    crop: copied.includes('crop') && photo.crop ? { preset: photo.crop.preset, rect: [...photo.crop.rect] } : null,
    border: copied.includes('frame') && photo.border ? { ...normalizeFrame(photo.border) } : null,
    stamp: copied.includes('stamp') && photo.stamp ? { ...normalizeStamp(photo.stamp) } : null,
  };
  return { clip, copied, empty };
}

/** 剪贴板里有没有这一组的内容（桌面 `GROUP_KEYS` 里的键在不在来源里）。 */
function carries(clip: Clip, group: GroupId): boolean {
  if (group === 'recipe') return clip.recipe !== null || (clip.lut ?? null) !== null;
  if (group === 'adjust') return clip.knobs !== null || curveJson(clip.curve) !== null;
  if (group === 'geometry') return clip.geometry !== null;
  if (group === 'crop') return clip.crop !== null;
  if (group === 'frame') return (clip.border ?? null) !== null;
  if (group === 'stamp') return (clip.stamp ?? null) !== null;
  if (group === 'creative') return 'creative' in clip;
  return false;
}

interface Changes {
  recipe?: { choice: Choice | null; off: boolean; levels: Levels; memory: Levels | null };
  lut?: string | null;
  knobs?: KnobMap;
  curve?: CurveMap | null;
  creative?: CreativeSpec | null;
  border?: FrameSpec;
  stamp?: StampSpec;
}

function takeAdjust(clip: Clip, groups: readonly GroupId[]): Pick<Changes, 'knobs' | 'curve'> {
  if (!groups.includes('adjust') || !carries(clip, 'adjust')) return {};
  const out: Pick<Changes, 'knobs' | 'curve'> = {};
  if (clip.knobs) out.knobs = { ...clip.knobs };
  if ('curve' in clip) out.curve = curveJson(clip.curve);
  return out;
}

function applyAdjust(photo: Editable, changes: Changes): void {
  if (changes.knobs) Object.assign(photo.knobs, changes.knobs);
  if ('curve' in changes) photo.curve = curveJson(changes.curve);
}

function recipeChanges(target: Target, clip: Clip, env: Env, skips: Skip[]): Changes {
  const out: Changes = {};
  const recipe = clip.recipe;
  if (!recipe) {
    // 桌面 paste_core.js / paste.py:168-174：来源仅含 LUT 时写入 recipe: null，显式关闭目标照片的拍摄配方采用。
    out.recipe = { choice: null, off: true, levels: new Map(), memory: null };
  } else if (target.unit !== null && recipe.choice.unit !== target.unit) {
    skips.push({ group: 'recipe', reason: 'unit_mismatch', message: '这张照片的镜头和复制来源不是同一个，没有套用配方。', part: 'recipe' });
  } else if (!target.raw && !env.recipeWithoutRaw) {
    skips.push({ group: 'recipe', reason: 'needs_raw', message: '这张照片只有 JPG，没有套用配方。', part: 'recipe' });
  } else if (!env.listed(recipe.choice.unit, recipe.choice.id)) {
    skips.push({ group: 'recipe', reason: 'recipe_rejected', message: '这张照片用不了这个配方，没有套用。', part: 'recipe' });
  } else {
    out.recipe = {
      choice: { ...recipe.choice },
      off: false,
      levels: new Map([[recipe.choice.id, { ...recipe.levels }]]),
      memory: recipe.memory.size ? cloneLevels(recipe.memory) : null,
    };
  }
  const lut = clip.lut ?? null;
  if (lut === null) {
    out.lut = null;
  } else {
    const needsRaw = env.lutNeedsRaw ? env.lutNeedsRaw(lut) : 'missing';
    if (needsRaw === 'missing') {
      skips.push({ group: 'recipe', reason: 'lut_missing', message: '图库里找不到这个 LUT，没有套用 LUT。', part: 'lut' });
    } else if (needsRaw && !target.raw) {
      skips.push({ group: 'recipe', reason: 'needs_raw', message: '这个 LUT 需要 RAW 文件，这张照片只有 JPG，没有套用 LUT。', part: 'lut' });
    } else {
      out.lut = lut;
    }
  }
  return out;
}

/** `paste_one` 的判断：返回结果和要改的内容，不改照片。 */
export function planOne(target: Target, clip: Clip, groups: readonly GroupId[], env: Env): { outcome: Outcome; changes: Changes } {
  const skips: Skip[] = [];
  for (const group of groups) {
    if (!carries(clip, group)) skips.push({ group, reason: 'not_copied', message: '复制时没有带上这一项。' });
  }
  const changes: Changes = {};
  if (groups.includes('recipe') && carries(clip, 'recipe')) {
    const before = skips.length;
    const part = recipeChanges(target, clip, env, skips);
    // 配方（+ LUT）是一个整体的「风格」：有一半用不了，这一组整个不套用。
    if (skips.length === before) Object.assign(changes, part);
  }
  Object.assign(changes, takeAdjust(clip, groups));
  if (groups.includes('frame') && clip.border) changes.border = { ...normalizeFrame(clip.border) };
  if (groups.includes('stamp') && clip.stamp) changes.stamp = { ...normalizeStamp(clip.stamp) };
  if (groups.includes('creative') && carries(clip, 'creative')) changes.creative = normalizeCreative(clip.creative);
  const done = new Set<GroupId>();
  if (changes.recipe !== undefined || changes.lut !== undefined) done.add('recipe');
  if (changes.knobs || 'curve' in changes) done.add('adjust');
  if (changes.border) done.add('frame');
  if (changes.stamp) done.add('stamp');
  if ('creative' in changes) done.add('creative');
  const applied = groups.filter((g) => done.has(g));
  const whole = applied.length === groups.length && !skips.length;
  const status = whole ? 'applied' : applied.length ? 'partial' : 'skipped';
  return { outcome: { id: target.photo.id, status, applied, skipped: skips }, changes };
}

function makeOutcome(id: string, groups: readonly GroupId[], done: ReadonlySet<GroupId>, skips: Skip[], rev?: number): Outcome {
  const applied = groups.filter((g) => done.has(g));
  const whole = applied.length === groups.length && !skips.length;
  const status = whole ? 'applied' : applied.length ? 'partial' : 'skipped';
  return { id, status, applied, skipped: skips, ...(rev !== undefined ? { rev } : {}) };
}

function errorInfo(err: unknown): { code: string; message: string } {
  if (err && typeof err === 'object') {
    const rec = err as { code?: unknown; message?: unknown };
    return {
      code: typeof rec.code === 'string' && rec.code ? rec.code : 'rejected',
      message: typeof rec.message === 'string' && rec.message ? rec.message : '裁剪无效',
    };
  }
  return { code: 'rejected', message: '裁剪无效' };
}

/** 套用到一张：改了东西就加 rev，返回结果和套用之前的样子（没改就是 null）。 */
export function pasteOne(target: Target, clip: Clip, groups: readonly GroupId[], env: Env): { outcome: Outcome; before: Before | null } {
  const { outcome, changes } = planOne(target, clip, groups, env);
  if (
    changes.recipe === undefined &&
    changes.lut === undefined &&
    !changes.knobs &&
    !('curve' in changes) &&
    !('creative' in changes) &&
    !changes.border &&
    !changes.stamp
  ) {
    return { outcome, before: null };
  }
  const photo = target.photo;
  const before = snapshot(photo);
  if (changes.recipe) {
    photo.choice = changes.recipe.choice;
    if (changes.recipe.off) photo.recipeOff = true;
    else if ('recipeOff' in photo) photo.recipeOff = false;
    photo.levels = changes.recipe.levels;
    // 桌面 memory：来源记着的整份换过来；来源是空的就留着目标自己的。
    if (changes.recipe.memory) photo.memory = changes.recipe.memory;
  }
  if (changes.lut !== undefined && ('lut' in photo || changes.lut !== null)) {
    photo.lut = changes.lut;
  }
  applyAdjust(photo, changes);
  if ('creative' in changes) photo.creative = normalizeCreative(changes.creative);
  if (changes.border) photo.border = { ...changes.border };
  if (changes.stamp) photo.stamp = { ...changes.stamp };
  photo.rev += 1;
  outcome.rev = photo.rev;
  return { outcome, before };
}

/** 支持异步 WASM 几何 / 裁剪写入的套用（和桌面 `render/paste.py` paste_one 同序）。 */
export async function pasteOneAsync(
  target: Target,
  clip: Clip,
  groups: readonly GroupId[],
  env: Env,
  geom?: GeomHooks,
  staleCheck?: () => Outcome | null,
): Promise<{ outcome: Outcome; before: Before | null }> {
  const skips: Skip[] = [];
  for (const group of groups) {
    if (!carries(clip, group)) skips.push({ group, reason: 'not_copied', message: '复制时没有带上这一项。' });
  }
  const changes: Changes = {};
  if (groups.includes('recipe') && carries(clip, 'recipe')) {
    const beforeLen = skips.length;
    const part = recipeChanges(target, clip, env, skips);
    if (skips.length === beforeLen) Object.assign(changes, part);
  }
  Object.assign(changes, takeAdjust(clip, groups));
  if (groups.includes('frame') && clip.border) changes.border = { ...normalizeFrame(clip.border) };
  if (groups.includes('stamp') && clip.stamp) changes.stamp = { ...normalizeStamp(clip.stamp) };
  if (groups.includes('creative') && carries(clip, 'creative')) changes.creative = normalizeCreative(clip.creative);

  const done = new Set<GroupId>();
  if (changes.recipe !== undefined || changes.lut !== undefined) done.add('recipe');
  if (changes.knobs || 'curve' in changes) done.add('adjust');
  if (changes.border) done.add('frame');
  if (changes.stamp) done.add('stamp');
  if ('creative' in changes) done.add('creative');

  const photo = target.photo;
  let nextGeom: GeometryState = photo.geometry ? { straighten: photo.geometry.straighten } : zeroGeometry();
  let nextCrop: CropState | null = cloneCrop(photo.crop ?? null);
  let geomTouched = false;

  if (geom && groups.includes('geometry') && clip.geometry) {
    try {
      const reply = await geom.applyGeometry(photo, clip.geometry);
      nextGeom = { straighten: reply.geometry.straighten };
      nextCrop = cloneCrop(reply.crop);
      geomTouched = true;
      done.add('geometry');
    } catch (err) {
      const info = errorInfo(err);
      skips.push({ group: 'geometry', reason: 'rejected', message: info.message });
    }
  }

  if (geom && groups.includes('crop') && clip.crop) {
    try {
      const reply = await geom.applyCrop(photo, nextGeom, nextCrop, clip.crop.preset, clip.crop.rect);
      nextGeom = { straighten: reply.geometry.straighten };
      nextCrop = cloneCrop(reply.crop);
      geomTouched = true;
      done.add('crop');
    } catch (err) {
      const info = errorInfo(err);
      skips.push({ group: 'crop', reason: info.code, message: info.message });
    }
  }

  if (staleCheck) {
    const gone = staleCheck();
    if (gone) return { outcome: gone, before: null };
  }

  if (!done.size) {
    return { outcome: makeOutcome(photo.id, groups, done, skips), before: null };
  }

  const before = snapshot(photo);
  if (changes.recipe) {
    photo.choice = changes.recipe.choice;
    if (changes.recipe.off) photo.recipeOff = true;
    else if ('recipeOff' in photo) photo.recipeOff = false;
    photo.levels = changes.recipe.levels;
    if (changes.recipe.memory) photo.memory = changes.recipe.memory;
  }
  if (changes.lut !== undefined && ('lut' in photo || changes.lut !== null)) {
    photo.lut = changes.lut;
  }
  applyAdjust(photo, changes);
  if ('creative' in changes) photo.creative = normalizeCreative(changes.creative);
  if (geomTouched) {
    photo.geometry = nextGeom;
    photo.crop = nextCrop;
  }
  if (changes.border) photo.border = { ...changes.border };
  if (changes.stamp) photo.stamp = { ...changes.stamp };
  photo.rev += 1;
  return { outcome: makeOutcome(photo.id, groups, done, skips, photo.rev), before };
}

export interface UndoEntry {
  /** 套用之后的版本：撤销只在照片还是这一版时才还原。 */
  rev: number;
  before: Before;
}

/** 最近几批套用的「套用之前」。只在内存里：重新打开页面后不能再撤销（桌面重启后也不能）。 */
export class PasteUndo {
  private readonly batches = new Map<string, Map<string, UndoEntry>>();
  private readonly limit: number;

  constructor(limit = MAX_UNDO_BATCHES) {
    this.limit = limit;
  }

  add(batchId: string, photoId: string, rev: number, before: Before): void {
    let batch = this.batches.get(batchId);
    if (batch) this.batches.delete(batchId);
    else batch = new Map();
    this.batches.set(batchId, batch);
    const kept = batch.get(photoId);
    // 同一批里再次套用到同一张：还原到最早的样子。
    batch.set(photoId, { rev, before: kept ? kept.before : before });
    while (this.batches.size > this.limit) {
      const oldest = this.batches.keys().next().value;
      if (oldest === undefined) break;
      this.batches.delete(oldest);
    }
  }

  take(batchId: string): Map<string, UndoEntry> | null {
    const batch = this.batches.get(batchId) ?? null;
    this.batches.delete(batchId);
    return batch;
  }

  has(batchId: string): boolean {
    return this.batches.has(batchId);
  }

  size(): number {
    return this.batches.size;
  }

  clear(): void {
    this.batches.clear();
  }
}

export type RestoreStatus = 'restored' | 'changed' | 'error';

/** `restore`：照片还停在套用后的那一版才还原（并加 rev），否则什么都不改。 */
export function restore(photo: Editable | undefined, entry: UndoEntry): RestoreStatus {
  if (!photo) return 'error';
  if (photo.rev !== entry.rev) return 'changed';
  photo.choice = entry.before.choice ? { ...entry.before.choice } : null;
  if ('recipeOff' in entry.before) photo.recipeOff = entry.before.recipeOff;
  else if ('recipeOff' in photo) photo.recipeOff = false;
  if ('lut' in photo || entry.before.lut !== undefined) photo.lut = entry.before.lut ?? null;
  photo.levels = cloneLevels(entry.before.levels);
  photo.memory = cloneLevels(entry.before.memory);
  for (const key of Object.keys(photo.knobs) as Array<keyof Knobs>) photo.knobs[key] = entry.before.knobs[key] ?? 0;
  if ('curve' in entry.before) photo.curve = curveJson(entry.before.curve);
  if ('creative' in entry.before) photo.creative = normalizeCreative(entry.before.creative);
  else if ('creative' in photo) photo.creative = null;
  if (entry.before.geometry !== undefined) photo.geometry = { straighten: entry.before.geometry.straighten };
  if ('crop' in entry.before) photo.crop = cloneCrop(entry.before.crop ?? null);
  if (entry.before.border !== undefined) photo.border = { ...entry.before.border };
  else if ('border' in photo) photo.border = { ...DEFAULT_FRAME };
  if (entry.before.stamp !== undefined) photo.stamp = { ...entry.before.stamp };
  else if ('stamp' in photo) photo.stamp = { ...DEFAULT_STAMP };
  photo.rev += 1;
  return 'restored';
}

/** `undo_batch`：整批还原，数出还原了几张、改过的几张、找不到的几张。 */
export function undoBatch(entries: Map<string, UndoEntry>, find: (id: string) => Editable | undefined): { counts: Required<UndoCounts>; results: Array<{ id: string; status: RestoreStatus }> } {
  const counts = { restored: 0, changed: 0, error: 0 };
  const results: Array<{ id: string; status: RestoreStatus }> = [];
  for (const [id, entry] of entries) {
    const status = restore(find(id), entry);
    counts[status] += 1;
    results.push({ id, status });
  }
  return { counts, results };
}

/**
 * 一批里逐张套用。按时间片做：每片最多 `budgetMs`，片与片之间让出主线程（`yieldFn`），500 张也不会一帧超过 8 ms。
 * `alive()` 是假的时候（清空了照片）就停下，已经套用的照样记进撤销。
 */
export async function pasteBatch(
  targets: readonly Target[],
  clip: Clip,
  groups: readonly GroupId[],
  env: Env,
  undo: PasteUndo,
  batchId: string,
  options: {
    budgetMs?: number;
    now?: () => number;
    yieldFn?: () => Promise<void>;
    alive?: () => boolean;
    onSlice?: (ms: number) => void;
    /** 这张照片现在是哪个对象（清空、去掉、换了对象就是 undefined 或别的对象）。不给就认为一直是同一个。 */
    current?: (id: string) => Editable | undefined;
    geom?: GeomHooks;
  } = {},
): Promise<Outcome[]> {
  const budget = options.budgetMs ?? 4;
  const now = options.now ?? (() => performance.now());
  const pause = options.yieldFn ?? (() => new Promise<void>((done) => setTimeout(done, 0)));
  const alive = options.alive ?? (() => true);
  const outcomes: Outcome[] = [];
  // 每张照片这一批预期的版本：开始时的（或点套用那一刻的）；这一批自己写过一次就换成写完的 rev。
  const expected = new Map<string, { version: number | null; rev: number }>();
  for (const target of targets) {
    if (!expected.has(target.photo.id)) expected.set(target.photo.id, { version: target.version ?? target.photo.version ?? null, rev: target.rev ?? target.photo.rev });
  }
  const stale = (target: Target): Outcome | null => {
    const cur = options.current ? options.current(target.photo.id) : target.photo;
    if (!cur || cur !== target.photo) return failed(target.photo.id, 'photo_not_found');
    const want = expected.get(target.photo.id);
    if (!want || (cur.version ?? null) !== want.version || cur.rev !== want.rev) return failed(target.photo.id, 'rev_conflict');
    return null;
  };
  const needsGeom = !!options.geom && (groups.includes('geometry') || groups.includes('crop'));
  let i = 0;
  while (i < targets.length) {
    if (!alive()) break;
    const start = now();
    do {
      const target = targets[i];
      i += 1;
      if (target.photo.id === clip.from.id) continue; // 来源这张从来不是目标
      // 片与片之间这张被改过、重新选过、去掉或换了对象：不写，不记撤销，按桌面的 rev_conflict / photo_not_found 计数。
      const gone = stale(target);
      if (gone) {
        outcomes.push(gone);
        continue;
      }
      const { outcome, before } = needsGeom
        ? await pasteOneAsync(target, clip, groups, env, options.geom, () => (!alive() ? failed(target.photo.id, 'photo_not_found') : stale(target)))
        : pasteOne(target, clip, groups, env);
      if (before && outcome.rev !== undefined) {
        undo.add(batchId, target.photo.id, outcome.rev, before);
        const want = expected.get(target.photo.id);
        if (want) want.rev = outcome.rev;
      }
      outcomes.push(outcome);
    } while (i < targets.length && now() - start < budget);
    options.onSlice?.(now() - start);
    if (i < targets.length) await pause();
  }
  return outcomes;
}
