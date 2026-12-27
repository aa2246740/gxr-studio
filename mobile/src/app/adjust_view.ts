// 编辑器「调整」面板：
// - 手机竖屏、手机横屏、iPad 竖屏：16 项参数片 + 单根大滑块（紧凑 DOM，无隐藏重复控件）；
// - 电脑与 iPad 横屏（ipad-landscape）：快捷拨轮 + 五组滑块 + 底部「曲线 › / 还原」操作条。
// 滑块复位提示改为本机首次落定调整时的一次性非阻塞 toast，不再常驻占用面板。

import type { Adjust } from '../../../frontend/src/index';
import { curveJson } from '../lib/export_request';
import { isComputer } from '../lib/save_mode';
import { AdjustDialCard, isDialKey } from './dial_wheel';
import { button, el, icon } from './dom';
import { markControlDragEnd } from './drag_guard';

interface DialWheelHistorySink {
  record(photo: Photo, key: string): boolean;
  reset(): void;
}
let dialWheelHistory: DialWheelHistorySink | null = null;

/** 由 editor_history_wire 反向注册滚轮合并提交回调，避免 adjust_view 静态拉入字体等编辑器重依赖。 */
export function registerDialWheelHistory(sink: DialWheelHistorySink | null): void {
  dialWheelHistory = sink;
}
import { zeroKnobs, type Knobs, type Photo } from './model';
import { showToast } from './toast';

const HIST_ICON = 'M4 19V11M9 19V6M14 19V13M19 19V8M3 19h18';
/** 没有显卡预览时，调整滑块、曲线和配方微调一起停用，都说这一句（desktop-layout L7）。 */
export const ADJUST_NO_GPU_REASON = '无显卡预览，暂不能调整';
const ADJUST_REASON_ID = 'adj-disabled-reason';
export const SLIDER_RESET_HINT_KEY = 'gxr.mobile.slider_reset_hint_seen';

export interface SliderSpec {
  key: keyof Knobs;
  label: string;
  min: number;
  max: number;
  step: number;
}

export const SLIDERS: SliderSpec[] = [
  { key: 'exposure_ev', label: '曝光', min: -5, max: 5, step: 0.1 },
  { key: 'contrast', label: '对比', min: -100, max: 100, step: 1 },
  { key: 'highlight', label: '高光', min: -100, max: 100, step: 1 },
  { key: 'shadow', label: '阴影', min: -100, max: 100, step: 1 },
  { key: 'whites', label: '白色色阶', min: -100, max: 100, step: 1 },
  { key: 'black_point', label: '黑点', min: -100, max: 100, step: 1 },
  { key: 'warm', label: '色温', min: -100, max: 100, step: 1 },
  { key: 'tint', label: '色调', min: -100, max: 100, step: 1 },
  { key: 'saturation', label: '饱和度', min: -100, max: 100, step: 1 },
  { key: 'vibrance', label: '自然饱和度', min: -100, max: 100, step: 1 },
  { key: 'texture', label: '纹理', min: -100, max: 100, step: 1 },
  { key: 'clarity', label: '清晰度', min: -100, max: 100, step: 1 },
  { key: 'dehaze', label: '去朦胧', min: -100, max: 100, step: 1 },
  { key: 'denoise_luma', label: '明度降噪', min: 0, max: 100, step: 1 },
  { key: 'denoise_chroma', label: '色彩降噪', min: 0, max: 100, step: 1 },
  { key: 'vignette', label: '暗角', min: -100, max: 100, step: 1 },
];

export const SLIDER_GROUPS: ReadonlyArray<{
  id: 'light' | 'color' | 'presence' | 'denoise' | 'effect';
  label: string;
  keys: ReadonlyArray<keyof Knobs>;
}> = [
  { id: 'light', label: '光', keys: ['exposure_ev', 'contrast', 'highlight', 'shadow', 'whites', 'black_point'] },
  { id: 'color', label: '色', keys: ['warm', 'tint', 'saturation', 'vibrance'] },
  { id: 'presence', label: '质感', keys: ['texture', 'clarity', 'dehaze'] },
  { id: 'denoise', label: '降噪', keys: ['denoise_luma', 'denoise_chroma'] },
  { id: 'effect', label: '效果', keys: ['vignette'] },
];

const SPEC_BY_KEY = new Map<keyof Knobs, SliderSpec>(SLIDERS.map((s) => [s.key, s]));

/** 首次调整滑块落定后的一次性轻提示文案。 */
export function sliderResetHintText(): string {
  return isComputer() ? '双击滑块圆点可回到 0' : '点两下滑块圆点可回到 0';
}

/** 仅在隐私模式 localStorage 不可写时兜底，避免同一次打开反复弹 toast。 */
let resetHintMemorySeen = false;

function resetHintSeen(): boolean {
  try {
    const storage = globalThis.localStorage;
    if (storage && storage.getItem(SLIDER_RESET_HINT_KEY) === '1') return true;
  } catch {
    return resetHintMemorySeen;
  }
  return resetHintMemorySeen;
}

function markResetHintSeen(): void {
  try {
    const storage = globalThis.localStorage;
    if (!storage) {
      resetHintMemorySeen = true;
      return;
    }
    storage.setItem(SLIDER_RESET_HINT_KEY, '1');
  } catch {
    resetHintMemorySeen = true;
  }
}

export function formatKnob(key: keyof Knobs, value: number): string {
  if (key === 'denoise_luma' || key === 'denoise_chroma') return String(value);
  if (value === 0) return key === 'exposure_ev' ? '0.0' : '0';
  if (key === 'exposure_ev') return value > 0 ? `+${value.toFixed(1)}` : value.toFixed(1);
  return value > 0 ? `+${value}` : String(value);
}

export function toAdjust(knobs: Knobs): Adjust {
  return {
    exposure_ev: knobs.exposure_ev,
    wb: { warm: knobs.warm, tint: knobs.tint },
    contrast: knobs.contrast,
    highlight: knobs.highlight,
    shadow: knobs.shadow,
    whites: knobs.whites,
    black_point: knobs.black_point,
    saturation: knobs.saturation,
    vibrance: knobs.vibrance,
    texture: knobs.texture,
    clarity: knobs.clarity,
    dehaze: knobs.dehaze,
    denoise_luma: knobs.denoise_luma,
    denoise_chroma: knobs.denoise_chroma,
    vignette: knobs.vignette,
  };
}

export interface AdjustHost {
  photo(): Photo | null;
  push(): void;
  enterDrag(): void;
  leaveDrag(): void;
  dragging(): boolean;
  refreshCurves?(): void;
  openCurves?(): void;
  toggleHist?(): boolean;
  histVisible?(): boolean;
  onScrub?(text: string | null): void;
  onEditedChanged?(): void;
  onCommit?(): void;
}

interface ExpandedRow {
  spec: SliderSpec;
  input: HTMLInputElement;
  valEl: HTMLElement;
  committed: number;
}

function setTrackFill(input: HTMLInputElement, spec: SliderSpec, value: number): void {
  const span = spec.max - spec.min || 1;
  const pct = ((value - spec.min) / span) * 100;
  const zero = ((0 - spec.min) / span) * 100;
  input.style.setProperty('--a', `${Math.min(pct, zero)}%`);
  input.style.setProperty('--b', `${Math.max(pct, zero)}%`);
}

function setDisabledAttr(elNode: HTMLInputElement | HTMLButtonElement, disabled: boolean): void {
  elNode.disabled = disabled;
  if (disabled) elNode.setAttribute('aria-describedby', ADJUST_REASON_ID);
  else elNode.removeAttribute('aria-describedby');
}

export class AdjustView {
  private key: keyof Knobs = 'exposure_ev';
  private expanded = false;
  private disabled = false;
  private input: HTMLInputElement | null = null;
  private valueEl: HTMLElement | null = null;
  private labelEl: HTMLElement | null = null;
  private ipadLabEl: HTMLElement | null = null;
  private ipadValEl: HTMLElement | null = null;
  private histBtn: HTMLButtonElement | null = null;
  private disabledNoteEl: HTMLElement | null = null;
  private curvesBtn: HTMLButtonElement | null = null;
  private dial: AdjustDialCard | null = null;
  private readonly chipByKey = new Map<keyof Knobs, HTMLButtonElement>();
  private readonly expandedRows = new Map<keyof Knobs, ExpandedRow>();
  private committed = 0;
  private cleanupDrag: (() => void) | null = null;
  private readonly host: AdjustHost;
  private readonly head: HTMLElement;
  private readonly panel: HTMLElement;

  constructor(host: AdjustHost, _legacyHist?: HTMLElement) {
    void _legacyHist;
    this.host = host;
    this.head = el('div', 'band-adjust-hd');
    this.labelEl = el('b', 'adj-lab', '曝光');
    this.valueEl = el('span', 'val num', '0.0');
    this.head.append(this.labelEl, this.valueEl);
    this.panel = el('div', 'panel adjust');
    this.mountCompact();
  }

  headEl(): HTMLElement {
    return this.head;
  }

  panelEl(): HTMLElement {
    return this.panel;
  }

  /** 在紧凑（手机 / iPad 竖屏）与展开（电脑 / iPad 横屏）之间切换，只保留一套 DOM，不留隐藏副本。 */
  setExpandedMode(expanded: boolean): void {
    if (this.expanded === expanded && this.panel.childElementCount > 0) return;
    this.finishDrag();
    this.commitUnsettledDrag(true);
    this.expanded = expanded;
    if (expanded) this.mountExpanded();
    else this.mountCompact();
    this.applyDisabled();
    this.refresh();
  }

  refresh(): void {
    if (this.expanded) this.refreshExpanded();
    else this.showKnob();
    this.syncHistBtn();
    this.syncCurvesDot();
  }

  syncCurvesDot(): void {
    if (!this.curvesBtn) return;
    const photo = this.host.photo();
    this.curvesBtn.classList.toggle('edited', Boolean(photo && curveJson(photo.curve) !== null));
  }

  setDisabled(disabled: boolean): void {
    this.disabled = disabled;
    this.applyDisabled();
  }

  syncHistBtn(): void {
    if (!this.histBtn) return;
    const on = Boolean(this.host.histVisible?.());
    this.histBtn.classList.toggle('on', on);
    this.histBtn.setAttribute('aria-pressed', on ? 'true' : 'false');
  }

  destroy(): void {
    this.finishDrag();
    this.commitUnsettledDrag(false);
    this.clearBodyRefs();
    this.valueEl = null;
    this.labelEl = null;
  }

  /** 版式切换或销毁若发生在拖动未松手（尚未触发 change）期间，补一次落定提交，避免丢失 photo.rev、onCommit 与缩略图刷新。 */
  private commitUnsettledDrag(showHint = true): void {
    const photo = this.host.photo();
    if (!photo) return;
    let changed = false;
    if (this.expanded) {
      for (const row of this.expandedRows.values()) {
        const value = photo.knobs[row.spec.key];
        if (value !== row.committed) {
          row.committed = value;
          changed = true;
        }
      }
    } else if (this.input) {
      const value = photo.knobs[this.key];
      if (value !== this.committed) {
        this.committed = value;
        changed = true;
      }
    }
    if (!changed) return;
    photo.rev += 1;
    this.host.onEditedChanged?.();
    this.host.onCommit?.();
    if (showHint) this.maybeShowResetHint();
  }

  private clearBodyRefs(): void {
    this.input = null;
    this.ipadLabEl = null;
    this.ipadValEl = null;
    this.histBtn = null;
    this.curvesBtn = null;
    this.dial?.destroy();
    this.dial = null;
    this.disabledNoteEl = null;
    this.chipByKey.clear();
    this.expandedRows.clear();
  }

  private finishDrag(): void {
    const end = this.cleanupDrag;
    this.cleanupDrag = null;
    end?.();
  }

  private applyDisabled(): void {
    const disabled = this.disabled;
    this.panel.dataset.disabled = disabled ? '1' : '0';
    if (this.input) setDisabledAttr(this.input, disabled);
    this.dial?.setDisabled(disabled);
    for (const row of this.expandedRows.values()) setDisabledAttr(row.input, disabled);
    for (const btn of [this.histBtn, this.curvesBtn]) {
      if (btn) setDisabledAttr(btn, disabled);
    }
    if (this.disabledNoteEl) this.disabledNoteEl.hidden = !disabled;
  }

  private maybeShowResetHint(): void {
    if (resetHintSeen()) return;
    const shell = this.panel.closest<HTMLElement>('.app');
    if (!shell) return;
    markResetHintSeen();
    showToast(shell, sliderResetHintText(), 3600);
  }

  private resetAll(): void {
    const photo = this.host.photo();
    if (!photo) return;
    // 滑块全是 0 且没有曲线：没有修改，不加 rev（不然撤销套用时会当成套用之后又改过）。
    const knobsZero = Object.values(photo.knobs).every((value) => value === 0);
    const hasCurve = curveJson(photo.curve) !== null;
    if (knobsZero && !hasCurve) return;
    photo.knobs = zeroKnobs();
    photo.curve = null;
    photo.rev += 1;
    this.refresh();
    this.host.push();
    this.host.refreshCurves?.();
    this.host.onEditedChanged?.();
    this.host.onCommit?.();
  }

  private createDisabledNote(): HTMLElement {
    const reason = el('p', 'adj-disabled-note', ADJUST_NO_GPU_REASON);
    reason.id = ADJUST_REASON_ID;
    reason.dataset.adjustDisabledReason = '1';
    reason.hidden = !this.disabled;
    this.disabledNoteEl = reason;
    return reason;
  }

  private bindPointerDrag(input: HTMLInputElement, getScrub: () => string | null): void {
    const end = () => {
      window.removeEventListener('pointerup', end, true);
      window.removeEventListener('pointercancel', end, true);
      if (this.cleanupDrag === end) this.cleanupDrag = null;
      markControlDragEnd();
      this.host.onScrub?.(null);
      if (this.host.dragging()) this.host.leaveDrag();
    };
    input.addEventListener('pointerdown', () => {
      this.finishDrag();
      this.cleanupDrag = end;
      this.host.enterDrag();
      const text = getScrub();
      if (text) this.host.onScrub?.(text);
      window.addEventListener('pointerup', end, true);
      window.addEventListener('pointercancel', end, true);
    });
    input.addEventListener('pointerup', end);
    input.addEventListener('pointercancel', end);
  }

  private mountCompact(): void {
    this.clearBodyRefs();
    this.panel.dataset.mode = 'compact';

    const row = el('div', 'adjust-row');
    const chips = el('div', 'chips');

    for (const spec of SLIDERS) {
      const chip = button('chip', spec.label);
      chip.dataset.key = spec.key;
      if (spec.key === this.key) chip.classList.add('on');
      chip.addEventListener('click', () => {
        this.key = spec.key;
        for (const item of this.chipByKey.values()) item.classList.toggle('on', item === chip);
        this.showKnob();
      });
      this.chipByKey.set(spec.key, chip);
      chips.append(chip);
    }

    const reset = button('chip reset-chip', '还原');
    reset.dataset.act = 'adjust-reset';
    reset.addEventListener('click', () => this.resetAll());
    chips.append(reset);

    const curves = button('chip curves-chip deeper', '曲线 ›');
    curves.dataset.act = 'open-curves';
    curves.addEventListener('click', () => this.host.openCurves?.());
    this.curvesBtn = curves;
    chips.append(curves);

    this.histBtn = button('hist-toggle', '');
    this.histBtn.dataset.act = 'hist-toggle';
    this.histBtn.setAttribute('aria-label', '直方图');
    this.histBtn.setAttribute('aria-pressed', 'false');
    this.histBtn.append(icon(HIST_ICON));
    this.histBtn.addEventListener('click', () => {
      this.host.toggleHist?.();
      this.syncHistBtn();
    });

    row.append(chips, this.histBtn);

    const big = el('div', 'big');
    const l1 = el('div', 'adj-l1');
    this.ipadLabEl = el('b', '', '曝光');
    this.ipadValEl = el('span', 'val num', '0.0');
    l1.append(this.ipadLabEl, this.ipadValEl);
    this.input = document.createElement('input');
    this.input.type = 'range';
    this.input.dataset.key = this.key;
    const slider = el('div', 'slider');
    slider.append(this.input);
    big.append(l1, slider, this.createDisabledNote());

    const hintRow = el('div', 'adj-hint');
    const hintReset = button('fbtn', '还原');
    hintReset.dataset.act = 'adjust-reset-all';
    hintReset.addEventListener('click', () => this.resetAll());
    hintRow.append(hintReset);

    this.panel.replaceChildren(row, big, hintRow);
    this.showKnob();
    this.syncHistBtn();
    this.syncCurvesDot();

    const scrubText = (value: number): string => {
      const spec = SPEC_BY_KEY.get(this.key);
      return `${spec?.label ?? ''} ${formatKnob(this.key, value)}`.trim();
    };
    this.input.addEventListener('input', () => {
      const photo = this.host.photo();
      if (!photo || !this.input) return;
      const value = Number(this.input.value);
      if (!Number.isFinite(value)) return;
      photo.knobs[this.key] = value;
      this.paintSlider();
      this.paintChipDots();
      this.host.onScrub?.(scrubText(value));
      this.host.push();
      this.host.onEditedChanged?.();
    });
    // 松手（change）才算落定的修改，编辑状态的版本加一（撤销套用时据此判断改没改过）。
    this.input.addEventListener('change', () => {
      markControlDragEnd();
      if (!this.host.dragging()) this.host.onScrub?.(null);
      const photo = this.host.photo();
      if (!photo) return;
      const value = photo.knobs[this.key];
      if (value === this.committed) return;
      this.committed = value;
      photo.rev += 1;
      this.host.onEditedChanged?.();
      this.host.onCommit?.();
      this.maybeShowResetHint();
    });
    this.input.addEventListener('blur', () => {
      if (!this.host.dragging()) this.host.onScrub?.(null);
    });
    this.bindPointerDrag(this.input, () => {
      const photo = this.host.photo();
      return photo ? scrubText(photo.knobs[this.key]) : null;
    });
    this.input.addEventListener('dblclick', () => {
      const photo = this.host.photo();
      if (!photo || photo.knobs[this.key] === 0) return;
      photo.knobs[this.key] = 0;
      this.committed = 0;
      photo.rev += 1;
      this.showKnob();
      this.host.push();
      this.host.onEditedChanged?.();
      this.host.onCommit?.();
    });
  }

  private mountExpanded(): void {
    this.clearBodyRefs();
    this.panel.dataset.mode = 'expanded';

    const note = this.createDisabledNote();
    const dial = new AdjustDialCard({
      getValue: (key) => this.host.photo()?.knobs[key] ?? 0,
      format: (key, value) => formatKnob(key, value),
      onDragStart: (key) => {
        this.key = key;
        this.host.enterDrag();
        const photo = this.host.photo();
        const spec = SPEC_BY_KEY.get(key);
        if (photo && spec) this.host.onScrub?.(`${spec.label} ${formatKnob(key, photo.knobs[key])}`);
      },
      onInput: (key, value) => {
        const photo = this.host.photo();
        const row = this.expandedRows.get(key);
        if (!photo || !row) return;
        this.key = key;
        photo.knobs[key] = value;
        row.input.value = String(value);
        this.paintExpandedRow(row, value);
        this.host.onScrub?.(`${row.spec.label} ${formatKnob(key, value)}`);
        this.host.push();
        this.host.onEditedChanged?.();
      },
      onCommit: (key, coalesce) => {
        const photo = this.host.photo();
        const row = this.expandedRows.get(key);
        if (!photo || !row) return;
        const value = photo.knobs[key];
        if (value === row.committed) return;
        row.committed = value;
        photo.rev += 1;
        this.host.onEditedChanged?.();
        if (!coalesce || !dialWheelHistory?.record(photo, key)) this.host.onCommit?.();
        this.maybeShowResetHint();
      },
      onDragEnd: () => {
        markControlDragEnd();
        this.host.onScrub?.(null);
        if (this.host.dragging()) this.host.leaveDrag();
      },
      onReset: (key) => {
        const photo = this.host.photo();
        const row = this.expandedRows.get(key);
        if (!photo || !row || photo.knobs[key] === 0) return;
        this.key = key;
        photo.knobs[key] = 0;
        row.committed = 0;
        photo.rev += 1;
        row.input.value = '0';
        this.paintExpandedRow(row, 0);
        this.host.push();
        this.host.onEditedChanged?.();
        this.host.onCommit?.();
      },
      onSelect: () => dialWheelHistory?.reset(),
    });
    this.dial = dial;
    const groupsWrap = el('div', 'adj-exp');

    for (const group of SLIDER_GROUPS) {
      const section = el('section', 'adj-grp');
      section.dataset.group = group.id;
      section.setAttribute('aria-label', group.label);
      const heading = el('h3', 'adj-grp-hd', group.label);
      const rowsBox = el('div', 'adj-grp-rows');
      for (const key of group.keys) {
        const spec = SPEC_BY_KEY.get(key);
        if (!spec) continue;
        rowsBox.append(this.buildExpandedRow(spec));
      }
      section.append(heading, rowsBox);
      groupsWrap.append(section);
    }

    const acts = el('div', 'adj-acts');
    const curves = button('fbtn ctl curves-btn', '曲线 ›');
    curves.dataset.act = 'open-curves';
    curves.addEventListener('click', () => this.host.openCurves?.());
    this.curvesBtn = curves;

    const reset = button('fbtn reset-btn', '还原');
    reset.dataset.act = 'adjust-reset-all';
    reset.addEventListener('click', () => this.resetAll());

    acts.append(curves, reset);
    this.panel.replaceChildren(note, dial.el(), groupsWrap, acts);
  }

  private buildExpandedRow(spec: SliderSpec): HTMLElement {
    const rowEl = el('div', 'arow');
    rowEl.dataset.key = spec.key;
    const lab = el('span', 'lab', spec.label);
    const slider = el('div', 'slider');
    const input = document.createElement('input');
    input.type = 'range';
    input.dataset.key = spec.key;
    input.min = String(spec.min);
    input.max = String(spec.max);
    input.step = String(spec.step);
    input.setAttribute('aria-label', spec.label);
    slider.append(input);
    const valEl = el('span', 'val num', formatKnob(spec.key, 0));
    rowEl.append(lab, slider, valEl);

    const row: ExpandedRow = { spec, input, valEl, committed: 0 };
    this.expandedRows.set(spec.key, row);

    const scrubText = (value: number): string => `${spec.label} ${formatKnob(spec.key, value)}`;

    input.addEventListener('input', () => {
      const photo = this.host.photo();
      if (!photo) return;
      const value = Number(input.value);
      if (!Number.isFinite(value)) return;
      this.key = spec.key;
      photo.knobs[spec.key] = value;
      this.paintExpandedRow(row, value);
      if (isDialKey(spec.key)) {
        this.dial?.select(spec.key);
        this.dial?.sync();
      }
      this.host.onScrub?.(scrubText(value));
      this.host.push();
      this.host.onEditedChanged?.();
    });
    input.addEventListener('change', () => {
      markControlDragEnd();
      if (!this.host.dragging()) this.host.onScrub?.(null);
      const photo = this.host.photo();
      if (!photo) return;
      const value = photo.knobs[spec.key];
      if (value === row.committed) return;
      row.committed = value;
      photo.rev += 1;
      this.host.onEditedChanged?.();
      this.host.onCommit?.();
      this.maybeShowResetHint();
    });
    input.addEventListener('blur', () => {
      if (!this.host.dragging()) this.host.onScrub?.(null);
    });
    this.bindPointerDrag(input, () => {
      this.key = spec.key;
      const photo = this.host.photo();
      return photo ? scrubText(photo.knobs[spec.key]) : null;
    });
    input.addEventListener('dblclick', () => {
      const photo = this.host.photo();
      if (!photo || photo.knobs[spec.key] === 0) return;
      this.key = spec.key;
      photo.knobs[spec.key] = 0;
      row.committed = 0;
      photo.rev += 1;
      input.value = '0';
      this.paintExpandedRow(row, 0);
      if (isDialKey(spec.key)) {
        this.dial?.select(spec.key);
        this.dial?.sync();
      }
      this.host.push();
      this.host.onEditedChanged?.();
      this.host.onCommit?.();
    });

    return rowEl;
  }

  private paintExpandedRow(row: ExpandedRow, value: number): void {
    const text = formatKnob(row.spec.key, value);
    row.valEl.textContent = text;
    row.valEl.classList.toggle('changed', value !== 0);
    row.input.setAttribute('aria-valuetext', row.spec.key === 'exposure_ev' ? `${text} EV` : text);
    setTrackFill(row.input, row.spec, value);
    if (this.key === row.spec.key && this.labelEl && this.valueEl) {
      this.labelEl.textContent = row.spec.label;
      this.valueEl.textContent = text;
    }
  }

  private refreshExpanded(): void {
    const photo = this.host.photo();
    if (!photo) return;
    for (const row of this.expandedRows.values()) {
      const value = photo.knobs[row.spec.key];
      row.input.value = String(value);
      row.committed = value;
      this.paintExpandedRow(row, value);
    }
    this.dial?.sync();
  }

  private paintChipDots(): void {
    const photo = this.host.photo();
    if (!photo) return;
    for (const [key, node] of this.chipByKey) {
      node.classList.toggle('edited', photo.knobs[key] !== 0);
    }
  }

  private showKnob(): void {
    const spec = SPEC_BY_KEY.get(this.key);
    const photo = this.host.photo();
    if (!spec || !this.input || !this.labelEl || !photo) return;
    this.labelEl.textContent = spec.label;
    if (this.ipadLabEl) this.ipadLabEl.textContent = spec.label;
    this.input.min = String(spec.min);
    this.input.max = String(spec.max);
    this.input.step = String(spec.step);
    this.input.value = String(photo.knobs[this.key]);
    this.committed = photo.knobs[this.key];
    this.input.dataset.key = spec.key;
    this.input.setAttribute('aria-label', spec.label);
    this.paintSlider();
    this.paintChipDots();
  }

  private paintSlider(): void {
    const spec = SPEC_BY_KEY.get(this.key);
    const photo = this.host.photo();
    if (!spec || !this.input || !this.valueEl || !photo) return;
    const value = photo.knobs[this.key];
    const text = formatKnob(this.key, value);
    this.valueEl.textContent = text;
    if (this.ipadValEl) this.ipadValEl.textContent = text;
    // 读屏念看得见的数值和单位（曝光是 EV），不念滑块的原始数（desktop-layout L11）。
    this.input.setAttribute('aria-valuetext', this.key === 'exposure_ev' ? `${text} EV` : text);
    setTrackFill(this.input, spec, value);
  }
}
