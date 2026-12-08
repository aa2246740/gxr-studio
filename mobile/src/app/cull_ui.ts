// 挑片与双端联动筛选 UI：
// 1. 网格顶部筛选与挑片条（格式胶囊 + 挑片胶囊 +「开始挑片」+「导出保留」）；
// 2. 网格 / 胶片条轻量挑片角标（保留绿旗 / 淘汰暗叉 + 缩略图降暗）；
// 3. 编辑器顶栏「保留 / 淘汰」双键与 P / X / U 快捷键；
// 4. 挑片模式状态横幅（进度 + 仅本次筛选不删卡 + 退出）；
// 5. 胶片条左侧 / 手机端顶栏下方紧凑筛选胶囊。

import {
  CULL_LOCAL_NOTE,
  cullBarSummary,
  firstCullPhotoId,
  nextAfterPick,
  PICK_FILTER_SHORT,
  PICK_FILTER_TEXT,
  PICK_FILTERS,
  REJECT_HINT_TOAST,
  togglePick,
  type PickFilter,
  type PickStatus,
} from '../lib/cull';
import { isComputer } from '../lib/save_mode';
import {
  combinedView,
  consumeRejectHint,
  isCullMode,
  onCullChange,
  setCullMode,
  setFormatFilterAndNotify,
  setPhotoPick,
  setPickFilter,
  type CombinedView,
} from './cull_state';
import { button, el, icon } from './dom';
import { formatBar, paintFormatBar, type FormatFilter } from './grid_filter';
import { inTextField, sheetOpen } from './keys';
import { FORMAT_FILTER_TEXT } from './layout';
import { openable, type AppApi, type Photo } from './model';
import { showToast } from './toast';

const KEEP_ICON = 'M5 13l4 4L19 7';
const REJECT_ICON = 'M6.5 6.5l11 11M17.5 6.5l-11 11';
const PLAY_CULL_ICON = 'M4.5 5.5h15v13h-15zM10 9.6l5 2.4-5 2.4z';

/** 自动跳张后短暂屏蔽同一会话内的指针连点，避免手抖误标下一张（键盘仍由 ev.repeat 保护；跨张会重建控件，不能在 destroy 中清零）。 */
const AUTO_ADVANCE_GUARD_MS = 300;
let lastAdvanceAt = 0;
let lastAdvanceSession = -1;

const FMT_LIST: readonly FormatFilter[] = ['all', 'dng', 'jpg'];

/** 在网格或胶片条格子上原地刷新挑片角标与淘汰降暗态。 */
export function paintPickBadge(cell: HTMLElement, photo: Pick<Photo, 'pick'>): void {
  const status = photo.pick ?? null;
  if (status) cell.dataset.pick = status;
  else delete cell.dataset.pick;
  const cur = cell.querySelector<HTMLElement>('.pick-bdg');
  if (!status) {
    cur?.remove();
    return;
  }
  if (cur && cur.dataset.kind === status) return;
  cur?.remove();
  const badge = el('span', `pick-bdg pick-${status}`);
  badge.dataset.kind = status;
  badge.setAttribute('aria-hidden', 'true');
  badge.title = status === 'keep' ? `已保留（${CULL_LOCAL_NOTE}）` : `已排除（${CULL_LOCAL_NOTE}）`;
  badge.append(icon(status === 'keep' ? KEEP_ICON : REJECT_ICON));
  cell.append(badge);
}

export interface GridCullBarHandle {
  el: HTMLElement;
  sync(view: CombinedView<Photo>, opts: { selecting: boolean }): void;
}

/** 网格顶部的格式筛选、挑片筛选、「开始挑片」与「导出保留」合体栏。 */
export function createGridCullBar(hooks: {
  onFormat(filter: FormatFilter): void;
  onPick(filter: PickFilter): void;
  onStartCull(): void;
  onExportKeep(ids: string[]): void;
}): GridCullBarHandle {
  const wrap = el('div', 'grid-cull-bar');
  wrap.dataset.cullBar = '1';
  wrap.hidden = true;

  const filters = el('div', 'grid-cull-filters');
  const fmtBar = formatBar(hooks.onFormat);

  const pickBar = el('div', 'chips pick-filter');
  pickBar.setAttribute('role', 'group');
  pickBar.setAttribute('aria-label', '按选片状态筛选');
  pickBar.title = CULL_LOCAL_NOTE;
  pickBar.hidden = true;
  for (const filter of PICK_FILTERS) {
    const chip = button('chip', '');
    chip.dataset.pickFilter = filter;
    chip.addEventListener('click', () => hooks.onPick(filter));
    pickBar.append(chip);
  }
  filters.append(fmtBar, pickBar);

  const acts = el('div', 'grid-cull-acts');
  const exportKeepBtn = button('cull-act-btn keep-export', '');
  exportKeepBtn.dataset.act = 'export-keep';
  exportKeepBtn.hidden = true;
  let lastKeepIds: string[] = [];
  exportKeepBtn.addEventListener('click', () => {
    if (lastKeepIds.length) hooks.onExportKeep(lastKeepIds);
  });

  const startBtn = button('cull-act-btn start-cull', '');
  startBtn.dataset.act = 'start-cull';
  startBtn.title = `进入大图快速选片（${CULL_LOCAL_NOTE}）`;
  const startLabel = el('span', '', '选片');
  startBtn.append(icon(PLAY_CULL_ICON), startLabel);
  startBtn.addEventListener('click', () => hooks.onStartCull());
  startBtn.hidden = true;

  acts.append(exportKeepBtn, startBtn);
  wrap.append(filters, acts);

  return {
    el: wrap,
    sync(view, opts) {
      paintFormatBar(fmtBar, view.fmt);
      pickBar.hidden = !view.showPickBar;
      if (view.showPickBar) {
        for (const chip of pickBar.querySelectorAll<HTMLButtonElement>('.chip[data-pick-filter]')) {
          const f = chip.dataset.pickFilter as PickFilter;
          chip.textContent = `${PICK_FILTER_TEXT[f]} ${view.picks[f]}`;
          chip.classList.toggle('on', f === view.pickFilter);
          chip.setAttribute('aria-pressed', String(f === view.pickFilter));
        }
      }
      const summary = cullBarSummary(view.fmt.visible, view.visible, openable);
      const canCull = !opts.selecting && summary.canCull;
      startBtn.hidden = !canCull;
      if (canCull) {
        startLabel.textContent = summary.resume ? '继续选片' : '选片';
      }
      lastKeepIds = summary.keepIds;
      exportKeepBtn.hidden = opts.selecting || lastKeepIds.length === 0;
      if (!exportKeepBtn.hidden) {
        exportKeepBtn.textContent = `导出 ${lastKeepIds.length}`;
        exportKeepBtn.title =
          lastKeepIds.length < view.picks.keep
            ? `仅导出当前筛选格式下可打开的 ${lastKeepIds.length} 张保留照片（未就绪或损坏照片已跳过）`
            : `导出当前筛选格式下保留的 ${lastKeepIds.length} 张照片`;
      }
      acts.hidden = startBtn.hidden && exportKeepBtn.hidden;
      filters.hidden = fmtBar.hidden && pickBar.hidden;
      wrap.hidden = filters.hidden && acts.hidden;
    },
  };
}

/** 网格开启挑片：在当前格式×挑片联合视图里打开第一张未标照片（空则重置挑片筛选回当前格式全部），并激活自动下一张。 */
export function launchGridCull(api: AppApi): void {
  const session = api.session();
  const view = combinedView(api.photos(), session);
  const summary = cullBarSummary(view.fmt.visible, view.visible, openable);
  const target = firstCullPhotoId(summary.pool);
  if (!target) return;
  if (summary.usedFallback && view.pickFilter !== 'all') setPickFilter('all', session);
  setCullMode(true, session);
  api.open(target);
}

/** 网格在挑片/格式筛选结果为空时的提示与一键重置按钮。 */
export function createCullEmptyState(filter: PickFilter, onReset: () => void): HTMLElement {
  const box = el('div', 'cull-empty');
  box.dataset.state = 'cull-empty';
  const label = PICK_FILTER_TEXT[filter];
  box.append(
    el('p', '', `当前「${label}」筛选下没有照片`),
    el('small', '', CULL_LOCAL_NOTE),
  );
  const reset = button('btn', '显示全部');
  reset.dataset.act = 'cull-reset-filter';
  reset.addEventListener('click', onReset);
  box.append(reset);
  return box;
}

export interface EditorFilterBarHandle {
  el: HTMLElement;
  sync(): void;
  destroy(): void;
}

/**
 * 编辑器内的紧凑联动筛选条：
 * - compact=true：挂在 iPad/桌面胶片条左侧（sticky），用短文案「留/未/汰」节省横向空间；
 * - compact=false：挂在手机端顶栏下方（单行可横滑）。
 * 既不混合格式、也没有任何挑片标记且不在挑片模式时自动 hidden，零额外占位。
 */
export function createEditorFilterBar(
  api: AppApi,
  getCurrentId: () => string,
  opts: { compact: boolean; onChanged: (switchToId: string | null) => void },
): EditorFilterBarHandle {
  const root = el('div', opts.compact ? 'film-filter compact' : 'film-filter phone-strip');
  root.dataset.editorFilter = opts.compact ? 'filmstrip' : 'phone';
  root.hidden = true;

  const fmtGrp = el('div', 'ff-grp');
  fmtGrp.setAttribute('role', 'group');
  fmtGrp.setAttribute('aria-label', '按格式筛选');
  const fmtBtns = new Map<FormatFilter, HTMLButtonElement>();
  for (const f of FMT_LIST) {
    const b = button('ff-chip', '');
    b.dataset.editorFmt = f;
    b.addEventListener('click', () => {
      setFormatFilterAndNotify(f, api.session());
      notifySwitch();
    });
    fmtBtns.set(f, b);
    fmtGrp.append(b);
  }

  const sep = el('span', 'ff-sep');
  sep.setAttribute('aria-hidden', 'true');

  const pickGrp = el('div', 'ff-grp');
  pickGrp.setAttribute('role', 'group');
  pickGrp.setAttribute('aria-label', '按选片状态筛选');
  pickGrp.title = CULL_LOCAL_NOTE;
  const pickBtns = new Map<PickFilter, HTMLButtonElement>();
  for (const f of PICK_FILTERS) {
    const b = button('ff-chip', '');
    b.dataset.editorPick = f;
    b.addEventListener('click', () => {
      setPickFilter(f, api.session());
      notifySwitch();
    });
    pickBtns.set(f, b);
    pickGrp.append(b);
  }

  root.append(fmtGrp, sep, pickGrp);

  const notifySwitch = (): void => {
    const view = combinedView(api.photos(), api.session());
    const curId = getCurrentId();
    const openVis = view.visible.filter((p) => openable(p));
    if (openVis.length > 0 && !openVis.some((p) => p.id === curId)) {
      opts.onChanged(openVis[0].id);
    } else {
      opts.onChanged(null);
    }
  };

  const sync = (): void => {
    const view = combinedView(api.photos(), api.session());
    const showFmt = view.fmt.mixed;
    const showPick = view.showPickBar;
    fmtGrp.hidden = !showFmt;
    pickGrp.hidden = !showPick;
    sep.hidden = !(showFmt && showPick);
    root.hidden = !showFmt && !showPick;
    if (showFmt) {
      for (const f of FMT_LIST) {
        const b = fmtBtns.get(f);
        if (!b) continue;
        b.textContent = `${FORMAT_FILTER_TEXT[f]} ${view.fmt.counts[f]}`;
        b.classList.toggle('on', f === view.fmt.filter);
        b.setAttribute('aria-pressed', String(f === view.fmt.filter));
      }
    }
    if (showPick) {
      const labels = opts.compact ? PICK_FILTER_SHORT : PICK_FILTER_TEXT;
      for (const f of PICK_FILTERS) {
        const b = pickBtns.get(f);
        if (!b) continue;
        b.textContent = `${labels[f]} ${view.picks[f]}`;
        b.classList.toggle('on', f === view.pickFilter);
        b.setAttribute('aria-pressed', String(f === view.pickFilter));
      }
    }
  };

  sync();
  const off = onCullChange(sync);
  return {
    el: root,
    sync,
    destroy: () => {
      off();
      root.remove();
    },
  };
}

export interface EditorCullHandle {
  sync(): void;
  destroy(): void;
}

/** 挂载编辑器顶栏「保留 / 淘汰」双键与 P / X / U 快捷键，并同步挑片模式状态。 */
export function mountEditorCullControls(
  shell: HTMLElement,
  navRight: HTMLElement,
  insertBeforeEl: Element | null,
  api: AppApi,
  photo: Photo,
  onSyncNav: () => void,
): EditorCullHandle {
  const grp = el('div', 'nav-cull');
  grp.setAttribute('role', 'group');
  grp.setAttribute('aria-label', '选片标记（仅本次筛选，不修改存储卡）');

  const keepBtn = button('nav-cull-btn keep', '');
  keepBtn.dataset.act = 'pick-keep';
  keepBtn.setAttribute('aria-label', '保留');
  keepBtn.title = isComputer() ? `保留（P）· ${CULL_LOCAL_NOTE}` : `保留 · ${CULL_LOCAL_NOTE}`;
  const keepRing = el('span', 'keep-ring');
  keepRing.setAttribute('aria-hidden', 'true');
  keepBtn.append(keepRing, el('span', 'nav-cull-lab', '保留'));

  const rejectBtn = button('nav-cull-btn reject', '');
  rejectBtn.dataset.act = 'pick-reject';
  rejectBtn.setAttribute('aria-label', '排除');
  rejectBtn.title = isComputer() ? `排除（X）· ${CULL_LOCAL_NOTE}` : `排除 · ${CULL_LOCAL_NOTE}`;
  rejectBtn.append(icon(REJECT_ICON), el('span', 'nav-cull-lab', '排除'));

  const applyPick = (want: 'keep' | 'reject' | null, fromPointer = false): void => {
    const session = api.session();
    if (fromPointer && lastAdvanceSession === session && Date.now() - lastAdvanceAt < AUTO_ADVANCE_GUARD_MS) return;
    const beforeOpen = combinedView(api.photos(), session).visible.filter((p) => openable(p));
    const next: PickStatus = want === null ? null : togglePick(photo.pick, want);
    const changed = setPhotoPick(photo, next);
    if (!changed && want === null) return;
    if (changed && next === 'reject' && consumeRejectHint(session)) {
      showToast(shell, REJECT_HINT_TOAST, 3200);
    }
    const afterOpen = combinedView(api.photos(), session).visible.filter((p) => openable(p));
    const autoAdvance = isCullMode(session) && next !== null;
    const targetId = nextAfterPick(beforeOpen, afterOpen, photo.id, autoAdvance);
    sync();
    onSyncNav();
    if (targetId && targetId !== photo.id) {
      if (autoAdvance) {
        lastAdvanceAt = Date.now();
        lastAdvanceSession = session;
      }
      api.open(targetId);
    } else if (autoAdvance) {
      showToast(shell, '选片已完成当前列表最后一张', 2200);
    } else if (afterOpen.length === 0) {
      showToast(shell, '当前筛选下没有更多照片', 2200);
    }
  };

  // ev.detail > 0 仅拦真实指针连点，不拦焦点按钮上的 Enter / Space 键盘激活（detail === 0）。
  keepBtn.addEventListener('click', (ev) => applyPick('keep', ev.detail > 0));
  rejectBtn.addEventListener('click', (ev) => applyPick('reject', ev.detail > 0));
  grp.append(rejectBtn, keepBtn);
  navRight.insertBefore(grp, insertBeforeEl);

  const sync = (): void => {
    const pick = photo.pick ?? null;
    keepBtn.classList.toggle('on', pick === 'keep');
    keepBtn.setAttribute('aria-pressed', String(pick === 'keep'));
    rejectBtn.classList.toggle('on', pick === 'reject');
    rejectBtn.setAttribute('aria-pressed', String(pick === 'reject'));
  };
  sync();

  const onKey = (ev: KeyboardEvent): void => {
    if (ev.defaultPrevented || ev.repeat || ev.altKey || ev.ctrlKey || ev.metaKey || ev.shiftKey) return;
    if (!grp.isConnected || sheetOpen() || inTextField(ev.target)) return;
    const k = ev.key.toLowerCase();
    if (k === 'p') {
      ev.preventDefault();
      applyPick('keep');
    } else if (k === 'x') {
      ev.preventDefault();
      applyPick('reject');
    } else if (k === 'u') {
      ev.preventDefault();
      applyPick(null);
    }
  };
  window.addEventListener('keydown', onKey);
  const off = onCullChange(sync);

  return {
    sync,
    destroy: () => {
      window.removeEventListener('keydown', onKey);
      off();
      grp.remove();
    },
  };
}

/** 挑片模式顶部极轻状态条（仅 cullMode=true 时显示，平时 hidden 不占高度）。 */
export function createCullBanner(api: AppApi): { el: HTMLElement; sync(): void; destroy(): void } {
  const bar = el('div', 'cull-banner');
  bar.dataset.cullBanner = '1';
  bar.setAttribute('role', 'status');
  bar.hidden = true;

  const text = el('span', 'cull-banner-tx', '');
  const exit = button('cull-banner-exit', '退出选片');
  exit.dataset.act = 'exit-cull';
  exit.addEventListener('click', () => setCullMode(false, api.session()));
  bar.append(text, exit);

  const sync = (): void => {
    const session = api.session();
    const on = isCullMode(session);
    bar.hidden = !on;
    if (!on) return;
    const view = combinedView(api.photos(), session);
    const done = view.picks.keep + view.picks.reject;
    const hint = isComputer() ? 'P 保留 · X 排除 · U 未选 · 自动下一张' : '标完自动下一张 · 不删卡';
    text.textContent = `选片中 ${done}/${view.picks.all}（留 ${view.picks.keep} · 排 ${view.picks.reject}）· ${hint}`;
  };
  sync();
  const off = onCullChange(sync);

  return {
    el: bar,
    sync,
    destroy: () => {
      off();
      bar.remove();
    },
  };
}
