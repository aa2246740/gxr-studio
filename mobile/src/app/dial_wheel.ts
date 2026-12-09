// 徕卡两侧渐隐精密相机刻度拨轮（展开态快捷 4 项：曝光 / 对比 / 色温 / 饱和，与 10 根滑块双向同步）。
// 支持指针拖拽、滚轮微调、双击归零、键盘方向键/Home/0 无障碍调节与无显卡停用态。

import { button, el } from './dom';
import type { Knobs } from './model';

export interface DialParamSpec {
  key: keyof Knobs;
  label: string;
  min: number;
  max: number;
  step: number;
  unit?: string;
}

export const DIAL_SPECS: readonly DialParamSpec[] = [
  { key: 'exposure_ev', label: '曝光', min: -5, max: 5, step: 0.1, unit: 'EV' },
  { key: 'contrast', label: '对比', min: -100, max: 100, step: 1 },
  { key: 'warm', label: '色温', min: -100, max: 100, step: 1 },
  { key: 'saturation', label: '饱和', min: -100, max: 100, step: 1 },
];

const DIAL_KEYS = new Set<keyof Knobs>(DIAL_SPECS.map((s) => s.key));
const HALF_TRAVEL_PX = 140;

/** 按步进对齐并夹紧拨轮数值，消除浮点尾差（纯函数，供单测复用）。 */
export function snapDialValue(raw: number, min: number, max: number, step: number): number {
  const clamped = Math.max(min, Math.min(max, raw));
  const steps = Math.round(clamped / step);
  const precision = step < 1 ? Math.ceil(-Math.log10(step)) : 0;
  const snapped = Number((steps * step).toFixed(precision));
  return Object.is(snapped, -0) ? 0 : Math.max(min, Math.min(max, snapped));
}

/** 根据水平拖拽位移（px）计算新值：向右拖增加、向左拖减小，与滑块方向一致。 */
export function deltaToDialValue(
  startValue: number,
  dxPx: number,
  spec: Pick<DialParamSpec, 'min' | 'max' | 'step'>,
  fine = false,
): number {
  const halfSpan = Math.max(spec.step, (spec.max - spec.min) / 2);
  const scale = fine ? 0.35 : 1;
  const delta = (dxPx / HALF_TRAVEL_PX) * halfSpan * scale;
  return snapDialValue(startValue + delta, spec.min, spec.max, spec.step);
}

/** 计算刻度带水平偏移像素（模 32px 主刻度间距，保证长行程平滑循环不露底）。 */
export function dialTrackOffsetPx(value: number, spec: Pick<DialParamSpec, 'min' | 'max'>): number {
  const halfSpan = Math.max(1, (spec.max - spec.min) / 2);
  const raw = -(value / halfSpan) * HALF_TRAVEL_PX;
  const mod = raw % 32;
  return Object.is(mod, -0) ? 0 : mod;
}

export function isDialKey(key: keyof Knobs): boolean {
  return DIAL_KEYS.has(key);
}

export interface AdjustDialHooks {
  getValue(key: keyof Knobs): number;
  format(key: keyof Knobs, value: number): string;
  onDragStart(key: keyof Knobs): void;
  onInput(key: keyof Knobs, value: number): void;
  onCommit(key: keyof Knobs, coalesce?: boolean): void;
  onDragEnd(): void;
  onReset(key: keyof Knobs): void;
  onSelect?(key: keyof Knobs): void;
}

export class AdjustDialCard {
  private readonly root: HTMLElement;
  private readonly tabs = new Map<keyof Knobs, HTMLButtonElement>();
  private readonly readoutBtn: HTMLButtonElement;
  private readonly readoutVal: HTMLElement;
  private readonly readoutUnit: HTMLElement;
  private readonly wheel: HTMLElement;
  private readonly ticks: HTMLElement;
  private readonly hooks: AdjustDialHooks;
  private activeKey: keyof Knobs = 'exposure_ev';
  private disabled = false;
  private pointerId: number | null = null;
  private startX = 0;
  private startVal = 0;
  private destroyed = false;

  constructor(hooks: AdjustDialHooks) {
    this.hooks = hooks;
    this.root = el('div', 'dial-box');
    this.root.dataset.dialBox = '1';

    const tabRow = el('div', 'dial-tabs');
    tabRow.setAttribute('role', 'tablist');
    tabRow.setAttribute('aria-label', '快捷刻度拨轮');

    for (const spec of DIAL_SPECS) {
      const btn = button('dial-tab', spec.label);
      btn.dataset.dialKey = spec.key;
      btn.setAttribute('role', 'tab');
      const on = spec.key === this.activeKey;
      btn.classList.toggle('on', on);
      btn.setAttribute('aria-selected', String(on));
      btn.addEventListener('click', () => this.select(spec.key));
      this.tabs.set(spec.key, btn);
      tabRow.append(btn);
    }

    this.readoutBtn = button('dial-readout num', '');
    this.readoutBtn.dataset.act = 'dial-reset';
    this.readoutBtn.title = '双击归零';
    this.readoutVal = el('span', 'dial-num', '0.0');
    this.readoutUnit = el('small', 'dial-unit', 'EV');
    this.readoutBtn.append(this.readoutVal, this.readoutUnit);
    this.readoutBtn.addEventListener('dblclick', () => this.resetActive());

    this.wheel = el('div', 'dial-wheel');
    this.wheel.dataset.act = 'dial-wheel';
    this.wheel.tabIndex = 0;
    this.wheel.setAttribute('role', 'slider');
    this.ticks = el('div', 'dial-ticks');
    this.ticks.setAttribute('aria-hidden', 'true');
    const pin = el('i', 'dial-pin');
    pin.setAttribute('aria-hidden', 'true');
    this.wheel.append(this.ticks, pin);

    this.root.append(tabRow, this.readoutBtn, this.wheel);
    this.bind();
    this.sync();
  }

  el(): HTMLElement {
    return this.root;
  }

  select(key: keyof Knobs): void {
    if (!DIAL_KEYS.has(key) || this.activeKey === key) return;
    this.activeKey = key;
    this.hooks.onSelect?.(key);
    for (const [k, btn] of this.tabs) {
      const on = k === key;
      btn.classList.toggle('on', on);
      btn.setAttribute('aria-selected', String(on));
    }
    this.sync();
  }

  setDisabled(disabled: boolean): void {
    this.disabled = disabled;
    this.root.dataset.disabled = disabled ? '1' : '0';
    this.readoutBtn.disabled = disabled;
    this.wheel.setAttribute('aria-disabled', String(disabled));
    this.wheel.tabIndex = disabled ? -1 : 0;
    if (disabled) this.cancelPointer();
  }

  sync(): void {
    const spec = this.currentSpec();
    const val = this.hooks.getValue(spec.key);
    const text = this.hooks.format(spec.key, val);
    this.readoutVal.textContent = text;
    this.readoutVal.classList.toggle('nz', val !== 0);
    this.readoutUnit.textContent = spec.unit ?? '';
    this.readoutUnit.hidden = !spec.unit;
    this.readoutBtn.setAttribute('aria-label', `${spec.label} ${text}${spec.unit ? ` ${spec.unit}` : ''}，双击归零`);

    this.wheel.setAttribute('aria-label', `${spec.label}刻度拨轮`);
    this.wheel.setAttribute('aria-valuemin', String(spec.min));
    this.wheel.setAttribute('aria-valuemax', String(spec.max));
    this.wheel.setAttribute('aria-valuenow', String(val));
    this.wheel.setAttribute('aria-valuetext', spec.unit ? `${text} ${spec.unit}` : text);
    this.ticks.style.transform = `translate3d(${dialTrackOffsetPx(val, spec).toFixed(2)}px, 0, 0)`;

    for (const s of DIAL_SPECS) {
      this.tabs.get(s.key)?.classList.toggle('edited', this.hooks.getValue(s.key) !== 0);
    }
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.cancelPointer();
  }

  private currentSpec(): DialParamSpec {
    return DIAL_SPECS.find((s) => s.key === this.activeKey) ?? DIAL_SPECS[0];
  }

  private resetActive(): void {
    if (this.disabled) return;
    this.hooks.onReset(this.activeKey);
    this.sync();
  }

  private cancelPointer(): void {
    if (this.pointerId === null) return;
    const pid = this.pointerId;
    this.pointerId = null;
    try {
      if (this.wheel.hasPointerCapture?.(pid)) this.wheel.releasePointerCapture(pid);
    } catch {
      /* 忽略无指针捕获环境。 */
    }
    this.wheel.classList.remove('dragging');
    this.hooks.onDragEnd();
  }

  private bind(): void {
    this.wheel.addEventListener('pointerdown', (ev) => {
      if (this.disabled || this.destroyed) return;
      if (ev.pointerType === 'mouse' && ev.button !== 0) return;
      ev.preventDefault();
      this.pointerId = ev.pointerId;
      this.startX = ev.clientX;
      this.startVal = this.hooks.getValue(this.activeKey);
      this.wheel.classList.add('dragging');
      try {
        this.wheel.setPointerCapture(ev.pointerId);
      } catch {
        /* ignore */
      }
      this.hooks.onDragStart(this.activeKey);
    });

    this.wheel.addEventListener('pointermove', (ev) => {
      if (this.pointerId !== ev.pointerId || this.disabled || this.destroyed) return;
      const spec = this.currentSpec();
      const next = deltaToDialValue(this.startVal, ev.clientX - this.startX, spec, ev.shiftKey);
      if (next !== this.hooks.getValue(spec.key)) {
        this.hooks.onInput(spec.key, next);
        this.sync();
      }
    });

    const onEnd = (ev: PointerEvent) => {
      if (this.pointerId !== ev.pointerId) return;
      const key = this.activeKey;
      this.cancelPointer();
      this.hooks.onCommit(key);
    };
    this.wheel.addEventListener('pointerup', onEnd);
    this.wheel.addEventListener('pointercancel', onEnd);

    this.wheel.addEventListener('dblclick', () => this.resetActive());

    this.wheel.addEventListener(
      'wheel',
      (ev) => {
        if (this.disabled || this.destroyed) return;
        const raw = Math.abs(ev.deltaX) > Math.abs(ev.deltaY) ? ev.deltaX : -ev.deltaY;
        if (raw === 0) return;
        ev.preventDefault();
        const spec = this.currentSpec();
        const dir = raw > 0 ? 1 : -1;
        const mult = ev.shiftKey ? 5 : 1;
        const cur = this.hooks.getValue(spec.key);
        const next = snapDialValue(cur + dir * spec.step * mult, spec.min, spec.max, spec.step);
        if (next === cur) return;
        this.hooks.onInput(spec.key, next);
        this.hooks.onCommit(spec.key, true);
        this.sync();
      },
      { passive: false },
    );

    this.wheel.addEventListener('keydown', (ev) => {
      if (this.disabled || this.destroyed) return;
      const spec = this.currentSpec();
      const cur = this.hooks.getValue(spec.key);
      let next: number | null = null;
      const mult = ev.shiftKey ? 5 : 1;
      if (ev.key === 'ArrowRight' || ev.key === 'ArrowUp') next = snapDialValue(cur + spec.step * mult, spec.min, spec.max, spec.step);
      else if (ev.key === 'ArrowLeft' || ev.key === 'ArrowDown') next = snapDialValue(cur - spec.step * mult, spec.min, spec.max, spec.step);
      else if (ev.key === '0' || ev.key === 'Home') {
        ev.preventDefault();
        this.resetActive();
        return;
      } else return;
      ev.preventDefault();
      if (next !== cur) {
        this.hooks.onInput(spec.key, next);
        this.hooks.onCommit(spec.key);
        this.sync();
      }
    });
  }
}
