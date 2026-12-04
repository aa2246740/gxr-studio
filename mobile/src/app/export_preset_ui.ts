// 出片样式 UI（UX #8）：电脑/iPad 拆分按钮弹出菜单（popover="auto" + 向上锚定 + JS 视口夹紧）、
// 导出选项面板内置样式选择器，以及保存/重命名/删除轻量模态对话框。

import {
  EXPORT_PRESET_NAME_MAX,
  MAX_USER_EXPORT_PRESETS,
  PRESET_MISSING_LOGO_WARNING,
  activePresetDisplayName,
  createUserExportPreset,
  deleteUserExportPreset,
  getActiveExportPreset,
  getActiveExportPresetId,
  listExportPresets,
  loadUserExportPresets,
  presetDetailSummary,
  presetStampFromPhoto,
  presetSummary,
  renameUserExportPreset,
  setActiveExportPresetId,
  validatePresetName,
  watchExportPreset,
  type ExportPreset,
} from '../lib/export_presets';
import { usedLogoId, type ExportQuality, type ExportSize } from '../lib/export_request';
import { DEFAULT_FRAME, DEFAULT_STAMP, type FrameSpec, type StampSpec } from '../lib/frame_spec';
import { loadExportQuality, loadExportSize } from '../lib/prefs';
import { button, el } from './dom';
import { logoStore } from './logo_store';
import type { Photo } from './model';
import { registerSheet } from './sheet_lifecycle';
import { showToast } from './toast';

const GAP = 8;

function isPopoverOpen(node: HTMLElement): boolean {
  try {
    return node.matches(':popover-open') || node.dataset.open === '1';
  } catch {
    return node.dataset.open === '1';
  }
}

/** 优先向上锚定在触发按钮正上方并右对齐，空间不足自动翻到下方，最终严格夹紧在视口边距内。 */
export function placePresetPopover(menu: HTMLElement, trigger: HTMLElement): void {
  const t = trigger.getBoundingClientRect();
  const m = menu.getBoundingClientRect();
  const mw = m.width || 276;
  const mh = m.height || 260;
  let left = t.right - mw;
  let top = t.top - GAP - mh;
  if (top < GAP && t.bottom + GAP + mh <= window.innerHeight - GAP) {
    top = t.bottom + GAP;
  }
  const maxLeft = Math.max(GAP, window.innerWidth - mw - GAP);
  const maxTop = Math.max(GAP, window.innerHeight - mh - GAP);
  left = Math.round(Math.max(GAP, Math.min(maxLeft, left)));
  top = Math.round(Math.max(GAP, Math.min(maxTop, top)));
  menu.style.left = `${left}px`;
  menu.style.top = `${top}px`;
}

export interface CaptureSource {
  border: FrameSpec;
  stamp: StampSpec;
  size: ExportSize;
  quality: ExportQuality;
}

function captureFromPhoto(photo: Photo | null | undefined, size?: ExportSize, quality?: ExportQuality): CaptureSource {
  return {
    border: photo?.border ? { ...photo.border } : { ...DEFAULT_FRAME },
    stamp: photo?.stamp ? { ...photo.stamp } : { ...DEFAULT_STAMP },
    size: size ?? loadExportSize(),
    quality: quality ?? loadExportQuality(),
  };
}

/** 轻量命名对话框：用于「＋ 把现在的设置存成样式」与用户自定义样式重命名（不调用 window.prompt）。 */
export function openPresetNameDialog(
  shell: HTMLElement,
  opts: {
    mode: 'create' | 'rename';
    initialName?: string;
    summaryText?: string;
    onSubmit(name: string): { ok: true; preset: ExportPreset } | { ok: false; error: string };
    onDone?(preset: ExportPreset): void;
  },
): () => void {
  const scrim = el('div', 'scrim ep-dialog-scrim');
  const dlg = el('div', 'ms ep-dialog');
  dlg.dataset.state = opts.mode === 'create' ? 'preset-create' : 'preset-rename';
  dlg.setAttribute('role', 'dialog');
  dlg.setAttribute('aria-modal', 'true');
  dlg.setAttribute('aria-label', opts.mode === 'create' ? '把现在的设置存成样式' : '重命名出片样式');

  let closed = false;
  let unregister: () => void = () => undefined;
  const close = () => {
    if (closed) return;
    closed = true;
    unregister();
    scrim.remove();
    dlg.remove();
  };
  unregister = registerSheet(shell, close);
  scrim.addEventListener('click', close);

  const hd = el('div', 'hd');
  hd.append(el('h2', '', opts.mode === 'create' ? '存成出片样式' : '重命名出片样式'));
  const cancelTop = button('nb', '取消');
  cancelTop.dataset.act = 'preset-dialog-cancel';
  cancelTop.addEventListener('click', close);
  hd.append(cancelTop);

  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'lut-name-input ep-name-input';
  input.placeholder = '输入样式名称（1–20 个字）';
  input.maxLength = 40;
  input.value = opts.initialName ?? '';
  input.setAttribute('aria-label', '样式名称');

  const meta = el('p', 'ep-dialog-meta', '');
  const errEl = el('p', 'ep-dialog-err', '');
  errEl.hidden = true;

  const updateMeta = () => {
    const trimmed = input.value.trim();
    const count = Array.from(trimmed).length;
    meta.textContent = opts.summaryText
      ? `${opts.summaryText} · ${count}/${EXPORT_PRESET_NAME_MAX} 字`
      : `${count}/${EXPORT_PRESET_NAME_MAX} 字`;
  };
  updateMeta();

  const submit = () => {
    const checked = validatePresetName(input.value);
    if (!checked.ok) {
      errEl.textContent = checked.error;
      errEl.hidden = false;
      input.focus();
      return;
    }
    const res = opts.onSubmit(checked.name);
    if (!res.ok) {
      errEl.textContent = res.error;
      errEl.hidden = false;
      input.focus();
      return;
    }
    close();
    opts.onDone?.(res.preset);
  };

  input.addEventListener('input', () => {
    errEl.hidden = true;
    updateMeta();
  });
  input.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter') {
      ev.preventDefault();
      submit();
    } else if (ev.key === 'Escape') {
      ev.preventDefault();
      ev.stopPropagation();
      close();
    }
  });

  const acts = el('div', 'acts');
  const cancelBtn = button('btn', '取消');
  cancelBtn.addEventListener('click', close);
  const saveBtn = button('btn primary', '保存');
  saveBtn.dataset.act = 'preset-dialog-save';
  saveBtn.addEventListener('click', submit);
  acts.append(cancelBtn, saveBtn);

  dlg.append(hd);
  if (opts.mode === 'create') {
    dlg.append(el('p', 'lead', '仅覆盖导出时的边框、日期戳格式与尺寸品质，不修改照片的原裁剪与 EXIF 拍摄时间。'));
  }
  dlg.append(input, meta, errEl, acts);
  shell.append(scrim, dlg);
  requestAnimationFrame(() => {
    if (!closed && input.isConnected) {
      input.focus({ preventScroll: true });
      if (opts.mode === 'rename') input.select();
    }
  });
  return close;
}

/** 删除自定义出片样式确认弹窗（不调用 window.confirm）。 */
export function openPresetDeleteDialog(
  shell: HTMLElement,
  preset: ExportPreset,
  onDeleted?: (wasActive: boolean) => void,
): () => void {
  const scrim = el('div', 'scrim ep-dialog-scrim');
  const dlg = el('div', 'dlg ep-confirm-dlg');
  dlg.dataset.state = 'preset-delete';
  dlg.setAttribute('role', 'dialog');
  dlg.setAttribute('aria-modal', 'true');
  dlg.setAttribute('aria-label', '删除出片样式');

  let closed = false;
  let unregister: () => void = () => undefined;
  const close = () => {
    if (closed) return;
    closed = true;
    unregister();
    scrim.remove();
    dlg.remove();
  };
  unregister = registerSheet(shell, close);
  scrim.addEventListener('click', close);

  const isActive = getActiveExportPresetId() === preset.id;
  const body = isActive
    ? '该样式正在使用，删除后将自动切回「按照片当前设置」。照片本身不受影响。'
    : '删除后无法恢复，照片本身不受影响。';
  const acts = el('div', 'acts');
  const cancelBtn = button('btn', '取消');
  cancelBtn.dataset.act = 'preset-delete-cancel';
  cancelBtn.addEventListener('click', close);
  const delBtn = button('btn danger', '删除');
  delBtn.dataset.act = 'preset-delete-confirm';
  delBtn.addEventListener('click', () => {
    const res = deleteUserExportPreset(preset.id);
    close();
    if (res.ok) {
      showToast(shell, res.wasActive ? '已删除样式，已切回「按照片当前设置」' : `已删除样式「${preset.name}」`);
      onDeleted?.(res.wasActive);
    }
  });
  acts.append(cancelBtn, delBtn);
  dlg.append(el('h2', '', `删除样式「${preset.name}」？`), el('p', '', body), acts);
  shell.append(scrim, dlg);
  return close;
}

/** 快捷打开「把现在的设置存成样式」对话框并自动激活。 */
export function openSaveCurrentPresetDialog(
  shell: HTMLElement,
  source: CaptureSource,
  onCreated?: (preset: ExportPreset) => void,
): void {
  const preview: ExportPreset = {
    id: 'preview',
    name: 'preview',
    border: source.border,
    stamp: presetStampFromPhoto(source.stamp),
    size: source.size,
    quality: source.quality,
  };
  openPresetNameDialog(shell, {
    mode: 'create',
    summaryText: presetDetailSummary(preview),
    onSubmit: (name) =>
      createUserExportPreset({
        name,
        border: source.border,
        stamp: source.stamp,
        size: source.size,
        quality: source.quality,
      }),
    onDone: (preset) => {
      showToast(shell, `已保存并启用「${preset.name}」`);
      onCreated?.(preset);
    },
  });
}

export interface ExportPresetMenuHooks {
  shell: HTMLElement;
  trigger: HTMLButtonElement;
  photo(): Photo | null;
}

/** 电脑 & iPad 底栏导出拆分按钮 `▾` 的 popover="auto" 菜单。 */
export class ExportPresetMenu {
  private readonly hooks: ExportPresetMenuHooks;
  private menu: HTMLElement | null = null;
  private primaryItems: HTMLButtonElement[] = [];
  private unregisterSheet: (() => void) | null = null;
  private fallbackOutsideBound = false;
  private suppressNextClick = false;
  private destroyed = false;

  constructor(hooks: ExportPresetMenuHooks) {
    this.hooks = hooks;
    hooks.trigger.addEventListener('pointerdown', this.onTriggerPointerDown);
    hooks.trigger.addEventListener('click', this.onTriggerClick);
    hooks.trigger.addEventListener('keydown', this.onTriggerKeyDown);
  }

  isOpen(): boolean {
    return Boolean(this.menu && isPopoverOpen(this.menu));
  }

  close(restoreFocus = false): void {
    const node = this.menu;
    if (!node) return;
    const active = document.activeElement;
    const shouldRestore = restoreFocus && (!active || active === document.body || node.contains(active));
    this.menu = null;
    this.primaryItems = [];
    this.hooks.trigger.setAttribute('aria-expanded', 'false');
    const unreg = this.unregisterSheet;
    this.unregisterSheet = null;
    unreg?.();
    this.setFallbackListeners(false);
    window.removeEventListener('resize', this.onWindowResize);
    delete node.dataset.open;
    const pop = node as HTMLElement & { hidePopover?: () => void };
    if (typeof pop.hidePopover === 'function') {
      try {
        if (node.matches(':popover-open')) pop.hidePopover();
      } catch {
        /* 忽略已关闭态。 */
      }
    }
    node.remove();
    if (shouldRestore && this.hooks.trigger.isConnected) {
      this.hooks.trigger.focus({ preventScroll: true });
    }
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.suppressNextClick = false;
    this.hooks.trigger.removeEventListener('pointerdown', this.onTriggerPointerDown);
    this.hooks.trigger.removeEventListener('click', this.onTriggerClick);
    this.hooks.trigger.removeEventListener('keydown', this.onTriggerKeyDown);
    this.close(false);
  }

  private readonly onTriggerPointerDown = (): void => {
    // popover="auto" 可能在 pointerdown 阶段先触发 light-dismiss，再触发 click；记下打开状态避免二次点击被立即重开。
    this.suppressNextClick = this.isOpen();
  };

  private readonly onTriggerClick = (ev: MouseEvent): void => {
    ev.stopPropagation();
    if (ev.detail !== 0 && this.suppressNextClick) {
      this.suppressNextClick = false;
      this.close(false);
      return;
    }
    this.suppressNextClick = false;
    if (this.isOpen()) this.close(false);
    else this.open(ev.detail === 0);
  };

  private readonly onTriggerKeyDown = (ev: KeyboardEvent): void => {
    if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
      ev.preventDefault();
      if (!this.isOpen()) this.open(true);
      else this.focusItem(ev.key === 'ArrowUp' ? this.primaryItems.length - 1 : 0);
    }
  };

  private open(focusFirst: boolean): void {
    if (this.destroyed) return;
    this.close(false);
    const activeId = getActiveExportPresetId();
    const all = listExportPresets();
    const builtins = all.filter((p) => p.builtin);
    const users = all.filter((p) => !p.builtin);

    const menu = el('div', 'ep-popover');
    menu.dataset.exportPresetMenu = '1';
    menu.setAttribute('popover', 'auto');
    menu.setAttribute('role', 'menu');
    menu.setAttribute('aria-label', '出片样式');
    menu.tabIndex = -1;

    const primary: HTMLButtonElement[] = [];

    const addSelectItem = (
      preset: ExportPreset | null,
      title: string,
      summary: string,
      selected: boolean,
    ): HTMLElement => {
      const row = el('div', selected ? 'ep-item-row on' : 'ep-item-row');
      const btn = button('ep-item', '');
      btn.setAttribute('role', 'menuitemradio');
      btn.setAttribute('aria-checked', selected ? 'true' : 'false');
      btn.dataset.presetId = preset ? preset.id : 'default';
      const tx = el('span', 'ep-item-tx');
      tx.append(el('span', 'ep-item-name', title), el('span', 'ep-item-sub', summary));
      btn.append(tx);
      btn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        this.close(false);
        setActiveExportPresetId(preset ? preset.id : null);
      });
      primary.push(btn);
      row.append(btn);
      if (preset && !preset.builtin) {
        const acts = el('span', 'ep-row-acts');
        const ren = button('ep-mini-btn', '改名');
        ren.setAttribute('role', 'menuitem');
        ren.dataset.act = 'preset-rename';
        ren.dataset.presetId = preset.id;
        ren.setAttribute('aria-label', `重命名 ${preset.name}`);
        ren.addEventListener('click', (ev) => {
          ev.stopPropagation();
          this.close(false);
          openPresetNameDialog(this.hooks.shell, {
            mode: 'rename',
            initialName: preset.name,
            onSubmit: (name) => renameUserExportPreset(preset.id, name),
            onDone: (next) => showToast(this.hooks.shell, `已重命名为「${next.name}」`),
          });
        });
        const del = button('ep-mini-btn danger', '删');
        del.setAttribute('role', 'menuitem');
        del.dataset.act = 'preset-delete';
        del.dataset.presetId = preset.id;
        del.setAttribute('aria-label', `删除 ${preset.name}`);
        del.addEventListener('click', (ev) => {
          ev.stopPropagation();
          this.close(false);
          openPresetDeleteDialog(this.hooks.shell, preset);
        });
        acts.append(ren, del);
        row.append(acts);
        primary.push(ren, del);
      }
      return row;
    };

    menu.append(
      addSelectItem(null, '按照片当前设置', '沿用照片边框、时间戳与导出选项', activeId === null),
    );
    menu.append(el('hr', 'ep-sep'));
    menu.append(el('div', 'ep-group-hd', '内置示例'));
    for (const preset of builtins) {
      menu.append(addSelectItem(preset, preset.name, presetSummary(preset), activeId === preset.id));
    }

    if (users.length) {
      menu.append(el('hr', 'ep-sep'));
      menu.append(el('div', 'ep-group-hd', `我的样式 (${users.length}/${MAX_USER_EXPORT_PRESETS})`));
      for (const preset of users) {
        menu.append(addSelectItem(preset, preset.name, presetSummary(preset), activeId === preset.id));
      }
    }

    menu.append(el('hr', 'ep-sep'));
    const saveBtn = button('ep-item ep-save-action', '');
    saveBtn.setAttribute('role', 'menuitem');
    saveBtn.dataset.act = 'preset-save-current';
    const full = users.length >= MAX_USER_EXPORT_PRESETS;
    saveBtn.disabled = full;
    saveBtn.append(
      el('span', 'ep-item-tx', full ? `已达 ${MAX_USER_EXPORT_PRESETS} 个样式上限` : '＋ 把现在的设置存成样式'),
    );
    saveBtn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      if (saveBtn.disabled) return;
      this.close(false);
      openSaveCurrentPresetDialog(this.hooks.shell, captureFromPhoto(this.hooks.photo()));
    });
    primary.push(saveBtn);
    menu.append(saveBtn);

    menu.addEventListener('keydown', this.onMenuKeyDown);
    menu.addEventListener('toggle', (ev) => {
      if ((ev as ToggleEvent).newState === 'closed' && this.menu === menu) {
        this.close(true);
      }
    });

    this.menu = menu;
    this.primaryItems = primary;
    this.hooks.trigger.setAttribute('aria-expanded', 'true');
    // 切照片、退回网格时自动关闭；Esc 由浏览器原生 popover="auto" 独自关闭，不退编辑器。
    this.unregisterSheet = registerSheet(this.hooks.shell, () => this.close(false), { escCancels: false });
    this.hooks.shell.append(menu);

    const pop = menu as HTMLElement & { showPopover?: (opts?: { source?: HTMLElement }) => void };
    if (typeof pop.showPopover === 'function') {
      try {
        pop.showPopover({ source: this.hooks.trigger });
      } catch {
        try {
          pop.showPopover();
        } catch {
          menu.dataset.open = '1';
          this.setFallbackListeners(true);
        }
      }
    } else {
      menu.dataset.open = '1';
      this.setFallbackListeners(true);
    }

    placePresetPopover(menu, this.hooks.trigger);
    window.addEventListener('resize', this.onWindowResize);

    if (focusFirst) {
      const checkedIdx = primary.findIndex((b) => !b.disabled && b.getAttribute('aria-checked') === 'true');
      this.focusItem(checkedIdx >= 0 ? checkedIdx : 0);
    }
  }

  private enabledItems(): HTMLButtonElement[] {
    return this.primaryItems.filter((btn) => !btn.disabled);
  }

  private focusItem(index: number): void {
    const enabled = this.enabledItems();
    if (!enabled.length) return;
    const clamped = ((index % enabled.length) + enabled.length) % enabled.length;
    enabled[clamped].focus({ preventScroll: true });
  }

  private readonly onMenuKeyDown = (ev: KeyboardEvent): void => {
    const menu = this.menu;
    if (!menu || !isPopoverOpen(menu)) return;
    if (ev.key === 'Escape') {
      if (menu.dataset.open === '1') {
        ev.preventDefault();
        ev.stopPropagation();
        this.close(true);
      }
      return;
    }
    if (ev.key === 'Tab') {
      ev.preventDefault();
      this.close(true);
      return;
    }
    const enabled = this.enabledItems();
    if (!enabled.length) return;
    if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
      ev.preventDefault();
      const cur = enabled.indexOf(document.activeElement as HTMLButtonElement);
      const next = cur < 0 ? (ev.key === 'ArrowUp' ? enabled.length - 1 : 0) : cur + (ev.key === 'ArrowUp' ? -1 : 1);
      this.focusItem(next);
    } else if (ev.key === 'Home') {
      ev.preventDefault();
      this.focusItem(0);
    } else if (ev.key === 'End') {
      ev.preventDefault();
      this.focusItem(enabled.length - 1);
    } else if (ev.key === 'Enter' || ev.key === ' ') {
      const cur = document.activeElement;
      if (cur instanceof HTMLButtonElement && enabled.includes(cur)) {
        ev.preventDefault();
        cur.click();
      }
    }
  };

  private readonly onWindowResize = (): void => {
    if (this.menu && isPopoverOpen(this.menu)) placePresetPopover(this.menu, this.hooks.trigger);
  };

  private setFallbackListeners(on: boolean): void {
    if (on === this.fallbackOutsideBound) return;
    this.fallbackOutsideBound = on;
    if (on) document.addEventListener('pointerdown', this.onFallbackOutside, true);
    else document.removeEventListener('pointerdown', this.onFallbackOutside, true);
  }

  private readonly onFallbackOutside = (ev: PointerEvent): void => {
    if (!this.menu) return;
    if (ev.target instanceof Node && (this.menu.contains(ev.target) || this.hooks.trigger.contains(ev.target))) return;
    this.close(false);
  };
}

export interface PresetSheetSectionHandle {
  el: HTMLElement;
  refresh(): void;
  destroy(): void;
}

/**
 * 挂载在「导出选项」及网格「导出 N 张」面板顶部的出片样式选择器区块。
 * 不使用 `.frow` 类名，确保既有测试对 `.ms.export .frow`（尺寸/品质）的顺序定位零影响。
 */
export function mountPresetSheetSection(opts: {
  shell: HTMLElement;
  photos: readonly Photo[];
  currentSize(): ExportSize;
  currentQuality(): ExportQuality;
  onChange(preset: ExportPreset | null): void;
}): PresetSheetSectionHandle {
  const root = el('div', 'ep-sheet-sec');
  root.dataset.role = 'export-preset-section';

  const head = el('div', 'ep-sheet-hd');
  const titleBox = el('div', 'ep-sheet-title');
  const titleEl = el('b', '', '出片样式');
  const batchLine = el('small', 'ep-batch-sum', '');
  batchLine.dataset.role = 'export-batch-preset-summary';
  titleBox.append(titleEl, batchLine);

  const saveCurrentBtn = button('ep-sheet-add', '＋ 把现在的设置存成样式');
  saveCurrentBtn.dataset.act = 'preset-save-current';
  saveCurrentBtn.addEventListener('click', () => {
    if (loadUserExportPresets().length >= MAX_USER_EXPORT_PRESETS) {
      showToast(opts.shell, `最多保存 ${MAX_USER_EXPORT_PRESETS} 个自定义样式，请先删除一个。`);
      return;
    }
    const sample = opts.photos[0] ?? null;
    openSaveCurrentPresetDialog(
      opts.shell,
      captureFromPhoto(sample, opts.currentSize(), opts.currentQuality()),
    );
  });
  head.append(titleBox, saveCurrentBtn);

  const list = el('div', 'ep-sheet-list');
  list.dataset.role = 'export-preset-list';
  list.setAttribute('role', 'group');
  list.setAttribute('aria-label', '出片样式');

  const metaLine = el('div', 'ep-sheet-meta');
  const logoWarn = el('p', 'ep-logo-warn', PRESET_MISSING_LOGO_WARNING);
  logoWarn.dataset.state = 'preset-logo-warn';
  logoWarn.hidden = true;

  root.append(head, list, metaLine, logoWarn);

  const paint = () => {
    const active = getActiveExportPreset();
    const activeId = active?.id ?? null;
    const all = listExportPresets();
    const usersCount = all.filter((p) => !p.builtin).length;
    saveCurrentBtn.disabled = usersCount >= MAX_USER_EXPORT_PRESETS;

    if (opts.photos.length > 1) {
      batchLine.textContent = `共 ${opts.photos.length} 张 · 样式：${activePresetDisplayName(active)}`;
      batchLine.hidden = false;
    } else {
      batchLine.textContent = '';
      batchLine.hidden = true;
    }

    list.replaceChildren();
    const addPill = (id: string | null, label: string, selected: boolean) => {
      const btn = button(selected ? 'ep-pill on' : 'ep-pill', label);
      btn.dataset.presetId = id ?? 'default';
      btn.setAttribute('aria-pressed', selected ? 'true' : 'false');
      btn.addEventListener('click', () => {
        setActiveExportPresetId(id);
      });
      list.append(btn);
    };

    addPill(null, '按照片当前设置', activeId === null);
    for (const preset of all) {
      addPill(preset.id, preset.name, activeId === preset.id);
    }

    metaLine.replaceChildren();
    if (active) {
      const desc = el('span', 'ep-meta-tx', `${presetDetailSummary(active)} · 保留照片原裁剪与拍摄时间`);
      metaLine.append(desc);
      if (!active.builtin) {
        const acts = el('span', 'ep-meta-acts');
        const ren = button('ep-mini-btn', '重命名');
        ren.dataset.act = 'preset-rename';
        ren.dataset.presetId = active.id;
        ren.addEventListener('click', () => {
          openPresetNameDialog(opts.shell, {
            mode: 'rename',
            initialName: active.name,
            onSubmit: (name) => renameUserExportPreset(active.id, name),
            onDone: (next) => showToast(opts.shell, `已重命名为「${next.name}」`),
          });
        });
        const del = button('ep-mini-btn danger', '删除');
        del.dataset.act = 'preset-delete';
        del.dataset.presetId = active.id;
        del.addEventListener('click', () => openPresetDeleteDialog(opts.shell, active));
        acts.append(ren, del);
        metaLine.append(acts);
      }
      metaLine.hidden = false;
    } else {
      metaLine.hidden = true;
    }

    const logoId = active ? usedLogoId(active.border) : null;
    const missingLogo = Boolean(logoId && logoStore.loaded() && !logoStore.info(logoId));
    logoWarn.hidden = !missingLogo;
  };

  paint();
  const offPreset = watchExportPreset(() => {
    paint();
    opts.onChange(getActiveExportPreset());
  });
  const offLogos = logoStore.onChange(() => paint());

  return {
    el: root,
    refresh: paint,
    destroy: () => {
      offPreset();
      offLogos();
    },
  };
}
