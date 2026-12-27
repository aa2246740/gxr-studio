// 单张照片的会话内撤销 / 重做栈：复用 paste.ts 的 snapshot / restore 作为唯一编辑字段来源。
// 纯模块，不碰 DOM、WASM 或 model.ts，Node 测试直接跑。

import { sameCropState } from './crop';
import { normalizeCreative } from './creative_spec.ts';
import { CURVE_CHANNELS, curveJson, type CurveMap } from './export_request';
import { cloneLevels, restore, snapshot, type Before, type Editable, type Levels } from './paste';

export const MAX_HISTORY_STEPS = 40;

/** 历史引擎所需的可选缓存字段（避免静态导入 app/model.ts）。 */
export interface HistoryPhoto extends Editable {
  neutral?: { version: number; bitmap: { close?: () => void } } | null;
  looks?: Map<string, { version: number; bitmap: { close?: () => void } }>;
}

export interface HistoryStepResult {
  changed: boolean;
  geometryChanged: boolean;
  recipeChanged: boolean;
  lutChanged: boolean;
  decorChanged: boolean;
}

const NO_CHANGE: HistoryStepResult = {
  changed: false,
  geometryChanged: false,
  recipeChanged: false,
  lutChanged: false,
  decorChanged: false,
};

export interface EvictedSnapshot {
  entry: Before;
  sig: string;
}

interface PhotoStack {
  version: number | undefined;
  entries: Before[];
  signatures: string[];
  index: number;
}

function cloneCurve(curve: CurveMap | null | undefined): CurveMap | null {
  return curveJson(curve);
}

function cloneBefore(src: Before): Before {
  return {
    choice: src.choice ? { ...src.choice } : null,
    ...('recipeOff' in src ? { recipeOff: Boolean(src.recipeOff) } : {}),
    lut: src.lut ?? null,
    levels: cloneLevels(src.levels),
    memory: cloneLevels(src.memory),
    knobs: { ...src.knobs },
    ...('curve' in src ? { curve: cloneCurve(src.curve) } : {}),
    ...('creative' in src ? { creative: normalizeCreative(src.creative) } : {}),
    ...(src.geometry !== undefined ? { geometry: { straighten: src.geometry.straighten } } : {}),
    ...(
      'crop' in src
        ? {
            crop: src.crop
              ? {
                  preset: src.crop.preset,
                  rect: [src.crop.rect[0], src.crop.rect[1], src.crop.rect[2], src.crop.rect[3]],
                  angle_deg: src.crop.angle_deg,
                }
              : null,
          }
        : {}
    ),
    ...(src.border !== undefined ? { border: { ...src.border } } : {}),
    ...(src.stamp !== undefined ? { stamp: { ...src.stamp } } : {}),
  };
}

function sortedRecord(rec: Record<string, number>): Array<[string, number]> {
  return Object.keys(rec)
    .sort()
    .map((k) => [k, Number(rec[k])]);
}

function sortedLevels(levels: Levels): Array<[string, Array<[string, number]>]> {
  return [...levels.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => [k, sortedRecord(v)]);
}

function sortedFlat(rec: object | undefined): Array<[string, unknown]> | null {
  if (!rec) return null;
  const map = rec as Record<string, unknown>;
  return Object.keys(map)
    .sort()
    .map((k) => [k, map[k]]);
}

function normalizedCurve(curve: CurveMap | null | undefined): Array<[string, Array<[number, number]>]> | null {
  const clean = curveJson(curve);
  if (!clean) return null;
  const out: Array<[string, Array<[number, number]>]> = [];
  for (const ch of CURVE_CHANNELS) {
    const pts = clean[ch];
    if (pts) out.push([ch, pts]);
  }
  return out.length ? out : null;
}

/** 规范化快照签名，用于严格去重（无变化提交、裁剪回弹动画、空重置都不产生新历史步）。 */
export function snapshotSignature(snap: Before): string {
  return JSON.stringify({
    choice: snap.choice ? [snap.choice.unit, snap.choice.id] : null,
    recipeOff: Boolean(snap.recipeOff),
    lut: snap.lut ?? null,
    levels: sortedLevels(snap.levels),
    memory: sortedLevels(snap.memory),
    knobs: sortedRecord(snap.knobs as unknown as Record<string, number>),
    curve: normalizedCurve(snap.curve),
    creative: sortedFlat(normalizeCreative(snap.creative) ?? undefined),
    straighten: snap.geometry?.straighten ?? 0,
    crop: snap.crop ? [snap.crop.preset, snap.crop.rect, snap.crop.angle_deg ?? 0] : null,
    border: sortedFlat(snap.border),
    stamp: sortedFlat(snap.stamp),
  });
}

function invalidateThumbs(photo: HistoryPhoto, onInvalidateLooks?: (photo: HistoryPhoto) => void): void {
  photo.neutral?.bitmap?.close?.();
  photo.neutral = null;
  if (onInvalidateLooks) {
    onInvalidateLooks(photo);
  } else if (photo.looks) {
    for (const entry of photo.looks.values()) entry?.bitmap?.close?.();
    photo.looks.clear();
  }
}

function geometryDiffers(a: Before, b: Before): boolean {
  if ((a.geometry?.straighten ?? 0) !== (b.geometry?.straighten ?? 0)) return true;
  return !sameCropState(a.crop ?? null, b.crop ?? null);
}

function recipeDiffers(a: Before, b: Before): boolean {
  if ((a.choice?.id ?? null) !== (b.choice?.id ?? null)) return true;
  if ((a.choice?.unit ?? null) !== (b.choice?.unit ?? null)) return true;
  if (Boolean(a.recipeOff) !== Boolean(b.recipeOff)) return true;
  if (JSON.stringify(sortedLevels(a.levels)) !== JSON.stringify(sortedLevels(b.levels))) return true;
  return JSON.stringify(sortedLevels(a.memory)) !== JSON.stringify(sortedLevels(b.memory));
}

function decorDiffers(a: Before, b: Before): boolean {
  return (
    JSON.stringify(sortedFlat(a.border)) !== JSON.stringify(sortedFlat(b.border)) ||
    JSON.stringify(sortedFlat(a.stamp)) !== JSON.stringify(sortedFlat(b.stamp))
  );
}

/** 每张照片独立的编辑历史栈，按 `(session, photo.id, photo.version)` 隔离。 */
export class EditorHistory {
  private readonly maxSteps: number;
  private readonly onInvalidateLooks?: (photo: HistoryPhoto) => void;
  private currentSession: number | null = null;
  private readonly stacks = new Map<string, PhotoStack>();

  constructor(maxSteps = MAX_HISTORY_STEPS, onInvalidateLooks?: (photo: HistoryPhoto) => void) {
    this.maxSteps = Math.max(1, Math.floor(maxSteps));
    this.onInvalidateLooks = onInvalidateLooks;
  }

  private syncSession(session: number): void {
    if (this.currentSession !== session) {
      this.stacks.clear();
      this.currentSession = session;
    }
  }

  private getStack(session: number, photo: HistoryPhoto): PhotoStack | null {
    this.syncSession(session);
    const stack = this.stacks.get(photo.id);
    if (!stack) return null;
    if (stack.version !== photo.version) {
      this.stacks.delete(photo.id);
      return null;
    }
    return stack;
  }

  has(session: number, photo: HistoryPhoto): boolean {
    return this.getStack(session, photo) !== null;
  }

  /** 打开照片时若尚未建立基线快照则记录当前状态；已有同版本栈时保持不动。 */
  ensureBase(session: number, photo: HistoryPhoto): void {
    if (this.getStack(session, photo)) return;
    const base = cloneBefore(snapshot(photo));
    this.stacks.set(photo.id, {
      version: photo.version,
      entries: [base],
      signatures: [snapshotSignature(base)],
      index: 0,
    });
  }

  /** 记录一次已落定的编辑；与栈顶完全一致时忽略，有变化则清空重做分支并按上限裁剪最旧项。 */
  record(session: number, photo: HistoryPhoto): boolean {
    let stack = this.getStack(session, photo);
    if (!stack) {
      this.ensureBase(session, photo);
      return false;
    }
    const next = cloneBefore(snapshot(photo));
    const sig = snapshotSignature(next);
    if (stack.signatures[stack.index] === sig) return false;
    if (stack.index < stack.entries.length - 1) {
      stack.entries.splice(stack.index + 1);
      stack.signatures.splice(stack.index + 1);
    }
    stack.entries.push(next);
    stack.signatures.push(sig);
    stack.index = stack.entries.length - 1;
    const maxEntries = this.maxSteps + 1;
    if (stack.entries.length > maxEntries) {
      const drop = stack.entries.length - maxEntries;
      stack.entries.splice(0, drop);
      stack.signatures.splice(0, drop);
      stack.index = Math.max(0, stack.index - drop);
    }
    return true;
  }

  /** 首次滚轮入栈：与 record 等价，但若因满栈淘汰了 1 条最老快照则一并返回，供滚回原值时无损恢复。 */
  recordWithEvicted(session: number, photo: HistoryPhoto): { recorded: boolean; evicted: EvictedSnapshot | null } {
    const stack = this.getStack(session, photo);
    const prevFirst =
      stack && stack.index === stack.entries.length - 1 && stack.entries.length === this.maxSteps + 1
        ? { entry: stack.entries[0], sig: stack.signatures[0] }
        : null;
    const recorded = this.record(session, photo);
    const evicted = recorded && prevFirst && stack && stack.entries[0] !== prevFirst.entry ? prevFirst : null;
    return { recorded, evicted };
  }

  /** 合并连续滚轮微调：替换当前栈顶快照；若滚回前一步状态则弹出栈顶并按需恢复首步淘汰的最老快照。 */
  replaceTop(
    session: number,
    photo: HistoryPhoto,
    restoreEvicted?: EvictedSnapshot | null,
  ): 'recorded' | 'replaced' | 'popped' | 'noop' {
    const stack = this.getStack(session, photo);
    if (!stack || stack.index <= 0) return this.record(session, photo) ? 'recorded' : 'noop';
    const next = cloneBefore(snapshot(photo));
    const sig = snapshotSignature(next);
    if (stack.signatures[stack.index] === sig) return 'noop';
    if (stack.index < stack.entries.length - 1) {
      stack.entries.splice(stack.index + 1);
      stack.signatures.splice(stack.index + 1);
    }
    if (stack.signatures[stack.index - 1] === sig) {
      stack.entries.pop();
      stack.signatures.pop();
      stack.index -= 1;
      if (restoreEvicted && stack.entries.length < this.maxSteps + 1) {
        stack.entries.unshift(restoreEvicted.entry);
        stack.signatures.unshift(restoreEvicted.sig);
        stack.index += 1;
      }
      return 'popped';
    }
    stack.entries[stack.index] = next;
    stack.signatures[stack.index] = sig;
    return 'replaced';
  }

  canUndo(session: number, photo: HistoryPhoto): boolean {
    const stack = this.getStack(session, photo);
    return stack !== null && stack.index > 0;
  }

  canRedo(session: number, photo: HistoryPhoto): boolean {
    const stack = this.getStack(session, photo);
    return stack !== null && stack.index < stack.entries.length - 1;
  }

  counts(session: number, photo: HistoryPhoto): { undo: number; redo: number } {
    const stack = this.getStack(session, photo);
    if (!stack) return { undo: 0, redo: 0 };
    return { undo: stack.index, redo: stack.entries.length - 1 - stack.index };
  }

  undo(session: number, photo: HistoryPhoto): HistoryStepResult {
    return this.step(session, photo, -1);
  }

  redo(session: number, photo: HistoryPhoto): HistoryStepResult {
    return this.step(session, photo, 1);
  }

  clear(): void {
    this.stacks.clear();
    this.currentSession = null;
  }

  /** 就地替换某张照片历史栈（含撤销、重做分支与可选滚轮暂存快照）中自动继承的失效标志，不新增步数。 */
  amendBorderLogo(
    photoId: string,
    version: number | undefined,
    staleLogoId: string,
    replacement: {
      logo: string;
      show_logo: boolean;
      logo_size: 'small' | 'medium' | 'large';
      logo_mode: 'auto' | 'orig' | 'mono';
    },
    extra?: EvictedSnapshot | null,
  ): boolean {
    const stack = this.stacks.get(photoId);
    if (!stack || stack.version !== version) return false;
    let amended = false;
    const patch = (entry: Before): boolean => {
      if (!entry.border || entry.border.logo !== staleLogoId) return false;
      entry.border = {
        ...entry.border,
        logo: replacement.logo,
        show_logo: replacement.show_logo,
        logo_size: replacement.logo_size,
        logo_mode: replacement.logo_mode,
      };
      return true;
    };
    for (let i = 0; i < stack.entries.length; i += 1) {
      if (!patch(stack.entries[i])) continue;
      stack.signatures[i] = snapshotSignature(stack.entries[i]);
      amended = true;
    }
    if (extra && patch(extra.entry)) {
      extra.sig = snapshotSignature(extra.entry);
      amended = true;
    }
    return amended;
  }

  private step(session: number, photo: HistoryPhoto, delta: -1 | 1): HistoryStepResult {
    const stack = this.getStack(session, photo);
    if (!stack) return NO_CHANGE;
    const nextIndex = stack.index + delta;
    if (nextIndex < 0 || nextIndex >= stack.entries.length) return NO_CHANGE;
    const currentSnap = snapshot(photo);
    const target = cloneBefore(stack.entries[nextIndex]);
    const status = restore(photo, { rev: photo.rev, before: target });
    if (status !== 'restored') return NO_CHANGE;
    stack.index = nextIndex;
    const geometryChanged = geometryDiffers(currentSnap, target);
    if (geometryChanged) invalidateThumbs(photo, this.onInvalidateLooks);
    return {
      changed: true,
      geometryChanged,
      recipeChanged: recipeDiffers(currentSnap, target),
      lutChanged: (currentSnap.lut ?? null) !== (target.lut ?? null),
      decorChanged: decorDiffers(currentSnap, target),
    };
  }
}
