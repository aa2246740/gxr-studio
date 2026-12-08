// 编辑器底栏（56pt + 安全区）：五个带图标的工具键（手机：配方 · 调整 · 裁剪 · 边框 · 更多；电脑和 iPad：调整 · 裁剪 · 边框 · 配方参数 · 更多）+ 右侧主按钮。

import { getActiveExportPreset, watchExportPreset } from '../lib/export_presets';
import { saveAria, saveWord } from '../lib/save_mode';
import { button, el, icon } from './dom';
import { ExportPresetMenu } from './export_preset_ui';
import type { Photo } from './model';
import { KNOB_TAB, LUT_TAB } from './recipe_names';

export type BarTool = 'recipe' | 'adjust' | 'crop' | 'frame' | 'more';
export type BandTool = 'recipe' | 'adjust' | 'crop' | 'more' | 'frame' | 'stamp';

export interface EditedFlags {
  recipe: boolean;
  adjust: boolean;
  crop: boolean;
  frame: boolean;
  more: boolean;
}

const TOOL_ICONS: Record<BarTool, string> = {
  // 胶片 / 色彩配方
  recipe: 'M4 6a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6zM8 4v16M16 4v16M4 9h4M4 15h4M16 9h4M16 15h4',
  // 三道调色滑块
  adjust: 'M4 7h6M14 7h6M12 7a2 2 0 1 1-4 0 2 2 0 0 1 4 0zM4 12h10M18 12h2M16 12a2 2 0 1 1-4 0 2 2 0 0 1 4 0zM4 17h4M12 17h8M10 17a2 2 0 1 1-4 0 2 2 0 0 1 4 0z',
  // 裁剪框
  crop: 'M6 2v14a2 2 0 0 0 2 2h14M18 22V8a2 2 0 0 0-2-2H2',
  // 相框 / 边框
  frame: 'M3 4h18v16H3zM6.5 7.5h11v7.5h-11z',
  // 更多（三点）
  more: 'M5 12h.01M12 12h.01M19 12h.01',
};

/** 电脑和 iPad 的顺序：调整 · 裁剪 · 边框 · 配方参数 · 更多。手机照旧是 TOOL_SPECS 的顺序。 */
const WIDE_ORDER: readonly BarTool[] = ['adjust', 'crop', 'frame', 'recipe', 'more'];

const TOOL_SPECS: ReadonlyArray<{ id: BarTool; label: string; isTab: boolean }> = [
  { id: 'recipe', label: '配方', isTab: true },
  { id: 'adjust', label: '调整', isTab: true },
  { id: 'crop', label: '裁剪', isTab: true },
  { id: 'frame', label: '边框', isTab: true },
  { id: 'more', label: '更多', isTab: false },
];

const CARET_ICON = 'M6 9l6 6 6-6';

export interface EditorBarHooks {
  shell: HTMLElement;
  stage: HTMLElement;
  photo(): Photo | null;
  onTool(tool: BarTool): void;
  onExport(): void;
  onOpenOptions(): void;
}

export class EditorBar {
  private readonly root: HTMLElement;
  private readonly stage: HTMLElement;
  private readonly buttons = new Map<BarTool, HTMLButtonElement>();
  private readonly saveSplit: HTMLElement;
  private readonly saveBtn: HTMLButtonElement;
  private readonly saveSub: HTMLElement;
  private readonly presetToggle: HTMLButtonElement;
  private readonly presetMenu: ExportPresetMenu;
  private readonly stagePill: HTMLButtonElement;
  private readonly stagePillText: HTMLElement;
  private readonly toolsWrap: HTMLElement;
  private readonly offPreset: () => void;
  private wide = false;
  private cropActive = false;

  constructor(hooks: EditorBarHooks) {
    this.stage = hooks.stage;
    this.root = el('div', 'toolbar');
    const toolsWrap = el('div', 'toolbar-tools');
    toolsWrap.setAttribute('role', 'tablist');
    this.toolsWrap = toolsWrap;

    for (const spec of TOOL_SPECS) {
      const btn = button('tbtn', '');
      btn.dataset.tool = spec.id;
      if (spec.isTab) {
        btn.setAttribute('role', 'tab');
        btn.setAttribute('aria-selected', spec.id === 'recipe' ? 'true' : 'false');
      } else {
        btn.setAttribute('aria-haspopup', 'dialog');
      }
      const ico = icon(TOOL_ICONS[spec.id]);
      if (spec.id === 'more') ico.setAttribute('stroke-width', '2.5');
      btn.append(ico, el('span', 'tlab', spec.label));
      btn.addEventListener('click', () => hooks.onTool(spec.id));
      this.buttons.set(spec.id, btn);
      toolsWrap.append(btn);
    }

    this.saveSplit = el('div', 'save-split');
    this.saveBtn = button('btn primary save-btn', '');
    this.saveBtn.dataset.act = 'export';
    this.saveBtn.setAttribute('aria-label', saveAria());
    this.saveSub = el('span', 'ep-save-sub', '');
    this.saveSub.dataset.role = 'export-preset-indicator';
    this.saveSub.hidden = true;
    this.saveBtn.append(el('span', 'ep-save-main', saveWord()), this.saveSub);
    this.saveBtn.addEventListener('click', () => hooks.onExport());

    this.presetToggle = button('save-preset-toggle', '');
    this.presetToggle.dataset.act = 'export-preset-toggle';
    this.presetToggle.setAttribute('aria-label', '切换出片样式');
    this.presetToggle.setAttribute('aria-haspopup', 'menu');
    this.presetToggle.setAttribute('aria-expanded', 'false');
    this.presetToggle.append(icon(CARET_ICON));
    this.presetMenu = new ExportPresetMenu({
      shell: hooks.shell,
      trigger: this.presetToggle,
      photo: hooks.photo,
    });

    // 手机端激活非默认预设时挂到舞台顶部的紧凑可点提示胶囊（默认态与电脑/iPad 不挂进 DOM，零重复控件）。
    this.stagePill = button('ep-stage-pill', '');
    this.stagePill.dataset.act = 'export-preset-pill';
    this.stagePillText = el('span', 'ep-pill-tx', '');
    const dot = el('span', 'ep-pill-dot');
    dot.setAttribute('aria-hidden', 'true');
    const caret = el('span', 'ep-pill-caret', '▾');
    caret.setAttribute('aria-hidden', 'true');
    this.stagePill.append(dot, this.stagePillText, caret);
    // 阻断向 .stage 冒泡，避免 stage_zoom.ts 的 setPointerCapture / 长按看原图 / 单击收起拦截胶囊点击。
    this.stagePill.addEventListener('pointerdown', (ev) => ev.stopPropagation());
    this.stagePill.addEventListener('pointerup', (ev) => ev.stopPropagation());
    this.stagePill.addEventListener('click', (ev) => {
      ev.stopPropagation();
      hooks.onOpenOptions();
    });

    this.saveSplit.append(this.saveBtn);
    this.root.append(toolsWrap, this.saveSplit);
    this.offPreset = watchExportPreset(() => this.syncPresetUi());
    this.syncPresetUi();
  }

  el(): HTMLElement {
    return this.root;
  }

  destroy(): void {
    this.offPreset();
    this.presetMenu.destroy();
    this.stagePill.remove();
  }

  /** 版式变了或下面那条换了「配方 / LUT」：排工具键的顺序，写配方那一键的名字。`data-tool="recipe"` 不变。 */
  syncLayout(wide: boolean, lut: boolean): void {
    this.wide = wide;
    const order = wide ? WIDE_ORDER : TOOL_SPECS.map((spec) => spec.id);
    order.forEach((id, i) => {
      const btn = this.buttons.get(id);
      if (btn && this.toolsWrap.children[i] !== btn) this.toolsWrap.insertBefore(btn, this.toolsWrap.children[i] ?? null);
    });
    const lab = this.buttons.get('recipe')?.querySelector('.tlab');
    const want = wide ? (lut ? LUT_TAB : KNOB_TAB) : '配方';
    if (lab && lab.textContent !== want) lab.textContent = want;
    if (wide) {
      if (this.presetToggle.parentElement !== this.saveSplit) this.saveSplit.append(this.presetToggle);
    } else {
      this.presetMenu.close(false);
      this.presetToggle.remove();
    }
    this.syncPresetUi();
  }

  private syncPresetUi(): void {
    const active = getActiveExportPreset();
    this.saveSplit.dataset.presetActive = active ? '1' : '0';
    if (active) {
      this.saveBtn.title = `出片样式：${active.name}`;
      if (this.wide) {
        this.saveSub.textContent = active.name;
        this.saveSub.hidden = false;
        this.stagePill.remove();
      } else if (this.cropActive) {
        this.saveSub.textContent = '';
        this.saveSub.hidden = true;
        this.stagePill.remove();
      } else {
        this.saveSub.textContent = '';
        this.saveSub.hidden = true;
        this.stagePillText.textContent = `样式：${active.name}`;
        this.stagePill.setAttribute('aria-label', `当前出片样式：${active.name}，点此切换`);
        if (this.stagePill.parentElement !== this.stage) this.stage.append(this.stagePill);
      }
    } else {
      this.saveBtn.removeAttribute('title');
      this.saveSub.textContent = '';
      this.saveSub.hidden = true;
      this.stagePill.remove();
    }
  }

  toolButton(id: BarTool): HTMLButtonElement | null {
    return this.buttons.get(id) ?? null;
  }

  setActive(activeBand: BandTool, collapsed: boolean): void {
    const activeBar: BarTool =
      activeBand === 'stamp' || activeBand === 'more' ? 'more' : activeBand;
    const nextCrop = activeBand === 'crop';
    this.root.dataset.collapsed = collapsed ? '1' : '0';
    for (const [id, btn] of this.buttons) {
      const on = !collapsed && id === activeBar;
      btn.classList.toggle('on', on);
      if (id !== 'more') btn.setAttribute('aria-selected', on ? 'true' : 'false');
    }
    if (nextCrop !== this.cropActive) {
      this.cropActive = nextCrop;
      this.syncPresetUi();
    }
  }

  setEdited(flags: EditedFlags): void {
    for (const id of ['recipe', 'adjust', 'crop', 'frame', 'more'] as const) {
      this.buttons.get(id)?.classList.toggle('edited', flags[id]);
    }
  }
}
