// 编辑器顶栏（返回、配方名与第几张、HDR、⋯）、⋯ 菜单和照片信息面板。只在编辑器分包里：⋯ 菜单直接打开导出选项和关机图。
// 从 paste_ui.ts 原样移出，网格那边的复制 / 套用不再连带导出模块。

import { unitOfLens } from '../lib/calib';
import { copyrightFromJpeg, mergeCopyright, mergeMeta } from '../lib/exif';
import { getActiveExportPreset } from '../lib/export_presets';
import { formatClock, formatDay } from '../lib/group';
import { findFirstHalfNeighbor } from '../lib/halfframe';
import { formatShootingRecipeTag, parseRecipeTag } from '../lib/recipe_tags';
import { HDR_NO_RAW } from '../lib/hdr_text';
import { loadExportHdr, saveExportHdr, watchExportHdr } from '../lib/prefs';
import { adoptedSelectionOf, DEFAULT_CARD, namesOnly, recipeUnitOf, shelf, shelves, tagAmountLevels } from '../lib/recipes';
import { NOTHING_COPIED, ONLY_SOURCE } from '../lib/paste_text';
import { isComputer } from '../lib/save_mode';
import { calibDetail, camFilesRowState, showCalibSheet } from './calib_ui';
import { combinedView, isCullMode, onCullChange, setCullMode } from './cull_state';
import { enterEditFromCull } from './dock_filter_pop';
import { clearCullUndo, createStageDock, maybeShowCullModeToast } from './stage_dock';
import { createViewSeg } from './view_seg';
import { fullViewButtonState } from './dock_state';
import { button, el, icon, ICON } from './dom';
import { arrowsOwned, sheetOpen } from './keys';
import { DIPTYCH_BADGE, DIPTYCH_NOTE } from './layout';
import { openExportOptions } from './export_ui';
import { closeHdrNote, syncHdrNoteIndicator } from './hdr_note';
import { nameOf, onCameraRecipe, photoMs, photoName, type AppApi, type Photo } from './model';
import { openOffImageSheet } from './off_image_sheet';
import { closePasteSheets, groupBody, groupsNow, openConfirm, openCopySheet, overlay } from './paste_ui';
import { groupsAnd, groupsText, pasteState, rangeOf } from './paste_state';
import { showToast } from './toast';

const jpegCopyrightCache = new WeakMap<File, Promise<string | null>>();
const UNDO_ICON = 'M9 14L4 9l5-5M4 9h10.5a5.5 5.5 0 0 1 0 11H11';
const REDO_ICON = 'M15 14l5-5-5-5M20 9H9.5a5.5 5.5 0 0 0 0 11H13';

async function photoCopyright(photo: Photo): Promise<string | null> {
  const known = mergeCopyright(photo.jpgMeta?.copyright, photo.dngMeta?.copyright);
  if (known !== null) return known;
  if (!photo.jpg) return null;
  let pending = jpegCopyrightCache.get(photo.jpg);
  if (!pending) {
    pending = photo.jpg
      .slice(0, 128 << 10)
      .arrayBuffer()
      .then((buf) => copyrightFromJpeg(new Uint8Array(buf)))
      .catch(() => null);
    jpegCopyrightCache.set(photo.jpg, pending);
  }
  return pending;
}

/** 当前照片生效的配方名（用于编辑器顶栏与照片信息；绝不返回文件名）。 */
/** 编辑器顶栏的名字：配方，叠了 LUT 时是「配方 + LUT 名」（P3-18）。半格双联不在这里（顶栏写「半格」）。 */
export function editorTitle(api: AppApi, photo: Photo): string {
  const recipe = currentRecipeLabel(api, photo);
  const lut = photo.lut ? api.lutBook().get(photo.lut) : undefined;
  return lut ? `${recipe} + ${lut.name}` : recipe;
}

export function currentRecipeLabel(api: AppApi, photo: Photo): string {
  if (photo.diptych) return '半格双联';
  if (!photo.dng) return '相机 JPG';
  if (photo.recipeOff) return '中性转换';
  const book = api.book();
  const dat = typeof book.usableDatFor === 'function' ? book.usableDatFor(photo) : book.dat;
  const adopted = adoptedSelectionOf(photo, dat);
  const sel = photo.choice ?? adopted?.choice ?? null;
  if (dat) {
    const photoUnit = unitOfLens(mergeMeta(photo.jpgMeta, photo.dngMeta).lens);
    const unit = recipeUnitOf(photo.choice, adopted, photoUnit);
    const cards = shelf(shelves(dat.listing, unit), 'all');
    const id = sel?.id ?? DEFAULT_CARD;
    const card = cards.find((c) => c.id === id) ?? cards[0] ?? null;
    if (card?.name) return card.name;
  }
  if (photo.choice) {
    const named = namesOnly().find((c) => c.id === photo.choice?.id);
    if (named?.name) return named.name;
  }
  return !book.dat && photo.jpg ? '相机 JPG' : '中性转换';
}

/** 照片信息底部面板：保留文件名、拍摄时间、格式、当前配方、尺寸、镜头和 ISO；半格双联补每格拍摄配方。 */
export function openPhotoInfoSheet(host: HTMLElement, api: AppApi, photo: Photo): void {
  closePasteSheets(host);
  const sheet = el('div', 'ms paste-sheet');
  sheet.dataset.state = 'photo-info';
  const head = el('div', 'hd');
  head.append(el('h2', '', '照片信息'));
  const done = button('nb', '完成');
  head.append(done);
  const view = overlay(host, sheet, () => view.close());
  done.addEventListener('click', () => view.close());

  const ms = photoMs(photo);
  const meta = mergeMeta(photo.jpgMeta, photo.dngMeta);
  const names = [photo.dng?.name, photo.jpg?.name].filter((v): v is string => Boolean(v));
  const format = photo.diptych
    ? '相机 JPG（半格双联）'
    : photo.dng && photo.jpg
      ? 'RAW + JPG'
      : photo.dng
        ? '只有 RAW'
        : '只有 JPG';
  const rows: Array<[string, string]> = [
    ['文件名', names.length ? names.join(' · ') : photo.stem],
    ['拍摄时间', `${formatDay(ms)} ${formatClock(ms)}`],
    ['格式', format],
    ['当前配方', currentRecipeLabel(api, photo)],
  ];
  if (photo.copy) rows[0][1] += ` (${photo.copy})`; // 同名另外留下的那张：文件名后面加「(2)」
  const tailRows: Array<[string, string]> = [];
  if (photo.frame) tailRows.push(['尺寸', `${photo.frame.width} × ${photo.frame.height}`]);
  if (meta.lens) tailRows.push(['镜头', meta.lens]);
  if (meta.iso != null) tailRows.push(['ISO', `ISO ${meta.iso}`]);

  const appendRow = (label: string, value: string): void => {
    const line = el('div', 'lrow');
    const text = el('div');
    text.append(el('b', '', label), el('small', 'num', value));
    line.append(text);
    sheet.append(line);
  };

  sheet.append(el('div', 'grab'), head);
  for (const [label, value] of rows) appendRow(label, value);

  if (photo.diptych) {
    const line = el('div', 'lrow');
    line.dataset.role = 'halfframe-recipes';
    const text = el('div');
    const fmtTag = (raw: string | null | undefined) => formatShootingRecipeTag(raw, tagAmountLevels(parseRecipeTag(raw), api.book().dat));
    const secondKnown = mergeCopyright(photo.jpgMeta?.copyright, photo.dngMeta?.copyright);
    const secondEl = el('small', 'num', `第 2 格：${fmtTag(secondKnown)}`);
    secondEl.dataset.half = 'second';
    text.append(el('b', '', '拍摄配方'), secondEl);
    line.append(text);
    sheet.append(line);

    const library = api.photos();
    void (async () => {
      if (secondKnown === null && photo.jpg) {
        const secondTag = await photoCopyright(photo);
        if (sheet.isConnected) secondEl.textContent = `第 2 格：${fmtTag(secondTag)}`;
      }
      const prev = await findFirstHalfNeighbor(photo, library);
      if (!sheet.isConnected) return;
      if (!prev) {
        line.dataset.firstChecked = 'absent';
        return;
      }
      const firstTag = await photoCopyright(prev);
      if (!sheet.isConnected) return;
      const firstEl = el('small', 'num', `第 1 格：${fmtTag(firstTag)}`);
      firstEl.dataset.half = 'first';
      text.insertBefore(firstEl, secondEl);
      line.dataset.firstChecked = 'ready';
    })();
  }

  for (const [label, value] of tailRows) appendRow(label, value);
}

/** 编辑器顶栏 ⋯ 菜单：复制调整、粘贴、套用到这一组、导出选项、照片信息，全部复用既有面板。 */
export function openEditorMoreSheet(host: HTMLElement, api: AppApi, photo: Photo): void {
  closePasteSheets(host);
  const isIpad = Boolean(host.dataset.layout?.startsWith('ipad'));
  const sheet = el('div', isIpad ? 'ms paste-sheet popover' : 'ms paste-sheet');
  sheet.dataset.state = 'editor-more';
  if (isIpad) sheet.dataset.popover = '1';
  const head = el('div', 'hd');
  head.append(el('h2', '', '这张照片')); // 只有底栏那个叫「更多」（2026-11-30）
  const done = button('nb', '完成');
  head.append(done);
  const view = overlay(host, sheet, () => view.close());
  done.addEventListener('click', () => view.close());

  const clip = pasteState.clip;
  const group = groupsNow(api).find((item) => item.ids.includes(photo.id));
  const groupDetail = group ? `${group.rangeLabel} · ${group.ids.length} 张` : '当前照片所在分组';

  const entries: Array<[string, string, string, () => void]> = [
    [
      'more-copy',
      '复制配方和调整',
      '选要复制的项目，套用到别的照片',
      () => openCopySheet(host, api, photo, () => undefined),
    ],
  ];
  if (clip) {
    entries.push(
      [
        'more-paste',
        '粘贴',
        `来自 ${nameOf(api, clip.from)} · ${groupsText(clip.groups)}`,
        () => {
          const current = pasteState.clip;
          if (!current) {
            showToast(host, NOTHING_COPIED);
            return;
          }
          const targets = pasteState.targets(api, [photo.id]);
          if (!targets.length) {
            showToast(host, ONLY_SOURCE);
            return;
          }
          openConfirm(host, api, {
            title: '套用到这张？',
            body: `这张会换成 ${nameOf(api, current.from)} 的${groupsAnd(current.groups)}。别的设置不变。`,
            targets,
            range: rangeOf(targets),
            afterApply: () => undefined,
            leaveFirst: false,
          });
        },
      ],
      [
        'more-apply-group',
        '套用到这一组',
        groupDetail,
        () => {
          const current = pasteState.clip;
          if (!current) {
            showToast(host, NOTHING_COPIED);
            return;
          }
          const nowGroup = groupsNow(api).find((item) => item.ids.includes(photo.id));
          const ids = nowGroup?.ids ?? [photo.id];
          const targets = pasteState.targets(api, ids);
          if (!targets.length) {
            showToast(host, ONLY_SOURCE);
            return;
          }
          openConfirm(host, api, {
            title: `套用到这一组的 ${targets.length} 张？`,
            body: groupBody(nowGroup?.rangeLabel ?? '', targets.length, ids.includes(current.from.id), nameOf(api, current.from)),
            targets,
            range: nowGroup?.rangeLabel ?? rangeOf(targets),
            afterApply: () => undefined,
            leaveFirst: true,
          });
        },
      ],
    );
  }
  const activePreset = getActiveExportPreset();
  entries.push(
    [
      'more-export-options',
      '导出选项',
      activePreset ? `样式：${activePreset.name} · 尺寸、品质与 HDR` : '尺寸、品质与 HDR 说明',
      () => {
        openExportOptions(host, [photo.id]);
      },
    ],
    [
      'more-off-image',
      '做成关机图',
      '生成 640×480 的 GXROFF.JPG',
      () => openOffImageSheet(host, api, photo),
    ],
    [
      'more-photo-info',
      '照片信息',
      '文件名、拍摄时间与镜头',
      () => openPhotoInfoSheet(host, api, photo),
    ],
    [
      'more-calib',
      '校准与配方文件',
      `${calibDetail(api)} · ${camFilesRowState(api)}`,
      () => showCalibSheet(host, api),
    ],
  );

  sheet.append(isIpad ? el('i', 'arrow up') : el('div', 'grab'), head);
  for (const [act, label, detail, run] of entries) {
    const line = button('lrow', '');
    line.dataset.act = act;
    const text = el('div');
    text.append(el('b', '', label), el('small', '', detail));
    line.append(text);
    line.addEventListener('click', () => {
      view.close();
      run();
    });
    sheet.append(line);
  }
}

export interface EditorNavHandle {
  el: HTMLElement;
  refresh(): void;
  syncHdrNote(message?: string | null, opts?: { autoShow?: boolean; forceShow?: boolean }): void;
  setHolding(on: boolean): void;
  setIpadLayout(ipad: boolean): void;
  setFullView(collapsed: boolean): void;
  setHistory(canUndo: boolean, canRedo: boolean): void;
  destroy(): void;
}

/** 编辑器顶栏：返回「照片」、中间配方名 +「第几张 / 共几张」（不含文件名，长按看原图时第二行切为「原图」）、右侧渐进撤销/重做、全屏（仅电脑/iPad）、HDR 开关与可用 ⋯。 */
export function mountEditorNav(
  shell: HTMLElement,
  api: AppApi,
  photo: Photo,
  index: number,
  total: number,
  hooks?: {
    onToggleFullView?: () => void;
    onRefresh?: () => void;
    sdrNote?: () => string | null;
    onUndo?: () => void;
    onRedo?: () => void;
  },
): EditorNavHandle {
  const sdrNote = hooks?.sdrNote;
  const nav = el('header', 'nav');
  nav.dataset.photoId = photo.id; // 导出条按它找这张（同名的两张 stem 一样）
  const back = button('nb nav-back', '');
  back.setAttribute('aria-label', '照片');
  back.append(icon(ICON.back), el('span', 'nav-back-lab', '照片'));
  back.addEventListener('click', () => api.back());

  const title = el('div', 't');
  // 半格双联：顶栏和图库角标一样写「半格」，悬停和读屏说清按相机拼好的双联图调整、没有 HDR（Import P3-3）。
  const recipeEl = el('b');
  const syncHead = () => {
    recipeEl.textContent = photo.diptych ? DIPTYCH_BADGE : editorTitle(api, photo);
    if (photo.diptych) {
      recipeEl.title = DIPTYCH_NOTE;
      recipeEl.setAttribute('role', 'img'); // 普通的 <b> 上 aria-label 会被读屏丢掉，标成 img 才把这句当名字
      recipeEl.setAttribute('aria-label', DIPTYCH_NOTE);
    } else {
      recipeEl.removeAttribute('title');
      recipeEl.removeAttribute('role');
      recipeEl.removeAttribute('aria-label');
    }
  };
  syncHead();
  // 「第几张 / 共几张」按网格与胶片条共用的联合筛选数；这张不在筛选里时照旧用传进来的数。
  const computePosText = (): string => {
    const shown = combinedView(api.photos(), api.session()).visible;
    const at = shown.findIndex((item) => item.id === photo.id);
    const [pos, count] = at >= 0 ? [at + 1, shown.length] : [index + 1, total];
    return photo.copy ? `${photoName(photo)} · ${pos} / ${count}` : `${pos} / ${count}`; // 同名另外留下的那张写上「名字 (2)」
  };
  let posText = computePosText();
  const posEl = el('small', 'num', posText);
  let holdingNow = false;
  const syncPos = (): void => {
    posText = computePosText();
    if (!holdingNow) posEl.textContent = posText;
  };
  title.append(recipeEl, posEl);

  const right = el('div', 'nav-r');
  const histGroup = el('div', 'nav-history');
  histGroup.setAttribute('role', 'group');
  histGroup.setAttribute('aria-label', '撤销与重做');
  histGroup.hidden = true;
  const mac = /Mac|iPhone|iPad/i.test(navigator.platform || navigator.userAgent);
  const undoBtn = button('nav-hist-btn', '');
  undoBtn.dataset.act = 'undo';
  undoBtn.setAttribute('aria-label', '撤销');
  undoBtn.disabled = true;
  if (isComputer()) undoBtn.title = mac ? '撤销（⌘Z）' : '撤销（Ctrl+Z）';
  undoBtn.append(icon(UNDO_ICON), el('span', 'nav-hist-lab', '撤销'));
  undoBtn.addEventListener('click', () => hooks?.onUndo?.());

  const redoBtn = button('nav-hist-btn', '');
  redoBtn.dataset.act = 'redo';
  redoBtn.setAttribute('aria-label', '重做');
  redoBtn.disabled = true;
  if (isComputer()) redoBtn.title = mac ? '重做（⇧⌘Z）' : '重做（Ctrl+Y）';
  redoBtn.append(icon(REDO_ICON), el('span', 'nav-hist-lab', '重做'));
  redoBtn.addEventListener('click', () => hooks?.onRedo?.());
  histGroup.append(undoBtn, redoBtn);

  const setHistory = (canUndo: boolean, canRedo: boolean) => {
    histGroup.hidden = !canUndo && !canRedo;
    undoBtn.disabled = !canUndo;
    redoBtn.disabled = !canRedo;
  };

  const fullViewBtn = button('full-view-btn', '全屏');
  fullViewBtn.dataset.act = 'full-view';
  fullViewBtn.setAttribute('aria-pressed', 'false');
  fullViewBtn.addEventListener('click', () => hooks?.onToggleFullView?.());
  const setFullView = (collapsed: boolean) => {
    const state = fullViewButtonState(collapsed, isComputer());
    if (fullViewBtn.textContent !== state.label) fullViewBtn.textContent = state.label;
    fullViewBtn.setAttribute('aria-pressed', state.pressed);
    if (state.title) fullViewBtn.title = state.title;
    else fullViewBtn.removeAttribute('title');
  };
  setFullView(false);

  const canHdr = photo.dng !== null;
  const hdrWrap = el('span', 'hdr-wrap');
  const hdrBtn = button('hdr-toggle', 'HDR');
  hdrBtn.dataset.act = 'hdr-toggle';
  hdrBtn.setAttribute('role', 'switch');
  hdrBtn.setAttribute('aria-label', 'HDR');
  const syncHdrNote = (message?: string | null, opts: { autoShow?: boolean; forceShow?: boolean } = {}) => {
    const resolved = canHdr ? (message === undefined ? (sdrNote?.() ?? null) : message) : null;
    syncHdrNoteIndicator(hdrBtn, resolved, opts);
  };
  const syncHdr = () => {
    if (!canHdr) {
      hdrBtn.disabled = true;
      hdrBtn.classList.remove('on');
      hdrBtn.setAttribute('aria-checked', 'false');
      hdrBtn.dataset.reason = HDR_NO_RAW;
      hdrBtn.title = HDR_NO_RAW;
      syncHdrNoteIndicator(hdrBtn, null);
      return;
    }
    const on = loadExportHdr();
    hdrBtn.disabled = false;
    hdrBtn.classList.toggle('on', on);
    hdrBtn.setAttribute('aria-checked', on ? 'true' : 'false');
    delete hdrBtn.dataset.reason;
    syncHdrNoteIndicator(hdrBtn, sdrNote?.() ?? null);
  };
  syncHdr();
  hdrBtn.addEventListener('click', () => {
    if (!canHdr) return;
    const next = !loadExportHdr();
    saveExportHdr(next);
    if (next) {
      const msg = sdrNote?.() ?? null;
      if (msg) syncHdrNoteIndicator(hdrBtn, msg, { forceShow: true });
    }
  });
  hdrWrap.addEventListener('click', () => {
    if (!canHdr) showToast(shell, HDR_NO_RAW);
  });
  hdrWrap.append(hdrBtn);

  const more = button('nb plain', '…');
  more.dataset.act = 'editor-more';
  more.setAttribute('aria-label', '这张照片');
  more.addEventListener('click', () => openEditorMoreSheet(shell, api, photo));

  const left = el('div', 'nav-l');
  left.append(back, title);

  const viewSeg = createViewSeg({
    active: isCullMode(api.session()) ? 'cull' : 'edit',
    onSelect: (view) => {
      const session = api.session();
      if (view === 'gallery') {
        api.back();
        return;
      }
      if (view === 'cull') {
        const scr = nav.parentElement;
        if (scr?.querySelector(':scope > .band[data-tool="crop"]')) {
          scr.querySelector<HTMLButtonElement>(':scope > .toolbar .tbtn[data-tool="adjust"]')?.click();
        }
        setCullMode(true, session);
        maybeShowCullModeToast(shell, session);
        return;
      }
      enterEditFromCull(shell, api, photo.id, clearCullUndo);
    },
  });

  right.append(histGroup, hdrWrap, more);
  nav.append(left, viewSeg.el, right);

  const stageDock = createStageDock(shell, api, photo, index, total, () => refresh());
  const syncCullScreen = () => {
    const on = isCullMode(api.session());
    viewSeg.setActive(on ? 'cull' : 'edit');
    const screen = nav.parentElement;
    if (screen) screen.dataset.cullMode = on ? '1' : '0';
    // 手机横屏调色态右侧顶栏仅 197px：将三视图分段胶囊无损挂入舞台底轨左侧，切回选片或其他版式时回到顶栏居中。
    if (!on && shell.dataset.layout === 'phone-landscape') {
      stageDock.setViewSeg(viewSeg.el);
    } else if (viewSeg.el.parentElement !== nav) {
      nav.insertBefore(viewSeg.el, right);
    }
  };
  if (isCullMode(api.session())) maybeShowCullModeToast(shell, api.session());

  const setIpadLayout = (ipad: boolean) => {
    const screen = nav.parentElement;
    const stage = screen?.querySelector<HTMLElement>(':scope > .stage') ?? null;
    if (stage) stageDock.attach(stage);
    syncCullScreen();
    if (ipad) {
      if (fullViewBtn.parentElement !== right) right.insertBefore(fullViewBtn, hdrWrap);
    } else {
      fullViewBtn.remove();
    }
  };

  const refresh = () => {
    syncHead();
    syncPos();
    syncHdr();
    syncCullScreen();
    stageDock.sync();
    hooks?.onRefresh?.();
  };
  const setHolding = (on: boolean) => {
    holdingNow = on;
    posEl.textContent = on ? '原图' : posText;
    posEl.classList.toggle('holding', on);
  };
  // 电脑键盘：焦点不在输入框、滑块、旋转尺、菜单这类自己用方向键的控件上，也没开着面板时，←/→ 换上一张、下一张（同左右滑）。
  const onArrow = (ev: KeyboardEvent) => {
    if (ev.defaultPrevented || (ev.key !== 'ArrowLeft' && ev.key !== 'ArrowRight') || ev.altKey || ev.ctrlKey || ev.metaKey || ev.shiftKey) return;
    if (!nav.isConnected || sheetOpen() || arrowsOwned(ev.target)) return;
    ev.preventDefault();
    api.swipe(photo.id, ev.key === 'ArrowLeft' ? -1 : 1);
  };
  window.addEventListener('keydown', onArrow);
  const offHdr = watchExportHdr(syncHdr);
  const offBook = api.book().onChange(() => refresh());
  const offCam = onCameraRecipe((id) => {
    if (id === photo.id) refresh();
  });
  const offCull = onCullChange(() => {
    syncPos();
    syncCullScreen();
    hooks?.onRefresh?.();
  });

  return {
    el: nav,
    refresh,
    syncHdrNote,
    setHolding,
    setIpadLayout,
    setFullView,
    setHistory,
    destroy: () => {
      closeHdrNote(false);
      window.removeEventListener('keydown', onArrow);
      offHdr();
      offBook();
      offCam();
      offCull();
      stageDock.destroy();
    },
  };
}
