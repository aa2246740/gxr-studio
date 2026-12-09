// 底轨计数筛选浮层与「选片 -> 调色」智能收窄：
// - 全端（手机竖屏/横屏、iPad、桌面）统一通过点击底轨计数位（4 / 5 或 ● 留 1/2）弹出毛玻璃筛选菜单，不增加任何布局行；
// - 从「选片」切到「调色」且当前筛选为「全部」、已有部分「保留」时，自动收窄到「保留」并给 4 秒带「看全部」按钮的轻提示；
// - 透明遮罩层（.scrim.dock-filter-scrim）原生接入 keys.ts / sheet_lifecycle，保障 Esc 关闭、焦点归还与零点击穿透。

import {
  CULL_LOCAL_NOTE,
  PICK_FILTER_SHORT,
  PICK_FILTER_TEXT,
  PICK_FILTERS,
  type PickFilter,
  type PickStatus,
} from '../lib/cull';
import {
  combinedView,
  isCullMode,
  setCullMode,
  setFormatFilterAndNotify,
  setPickFilter,
  type CombinedView,
} from './cull_state';
import { button, el, icon } from './dom';
import { filterKinds, type FilterPhoto, type FormatFilter } from './grid_filter';
import { FORMAT_FILTER_TEXT } from './layout';
import { openable, type AppApi, type Photo } from './model';
import { registerSheet } from './sheet_lifecycle';
import { showToast } from './toast';

const CHECK_ICON = 'M5 12.5l4.5 4.5L19 7.5';
const FMT_LIST: readonly FormatFilter[] = ['all', 'dng', 'jpg'];

export interface DockPosDisplay {
  text: string;
  canFilter: boolean;
  filterActive: boolean;
  keepDot: boolean;
  ariaLabel: string;
}

/** 计算底轨中央计数位的文案与筛选态（纯函数，无 DOM 依赖）。 */
export function dockPosDisplay(
  view: Pick<CombinedView<unknown>, 'pickFilter' | 'showPickBar' | 'fmt'>,
  pos: number,
  count: number,
): DockPosDisplay {
  const canFilter = view.showPickBar || view.fmt.mixed;
  const pickActive = view.pickFilter !== 'all';
  const fmtActive = view.fmt.filter !== 'all';
  const filterActive = pickActive || fmtActive;
  const keepDot = view.pickFilter === 'keep';

  let text = `${pos} / ${count}`;
  if (pickActive) {
    text = `${PICK_FILTER_SHORT[view.pickFilter]} ${pos}/${count}`;
  } else if (fmtActive) {
    text = `${FORMAT_FILTER_TEXT[view.fmt.filter]} ${pos}/${count}`;
  }

  const parts: string[] = [];
  if (pickActive) parts.push(PICK_FILTER_TEXT[view.pickFilter]);
  if (fmtActive) parts.push(FORMAT_FILTER_TEXT[view.fmt.filter]);
  const scope = parts.length ? `筛选：${parts.join(' · ')}，` : canFilter ? '筛选范围：全部，' : '';
  const ariaLabel = `${scope}第 ${pos} 张，共 ${count} 张`;
  return { text, canFilter, filterActive, keepDot, ariaLabel };
}

export interface CullToEditPlan {
  narrowToKeep: boolean;
  keepCount: number;
  switchToId: string | null;
}

/** 判定「选片 -> 调色」是否应自动收窄到「保留」（纯函数，供测试与导航共用）。 */
export function planCullToEdit<T extends FilterPhoto & { id: string; pick?: PickStatus }>(
  photos: readonly T[],
  session: number,
  currentId: string,
  isOpenable: (photo: T) => boolean,
): CullToEditPlan {
  if (!isCullMode(session)) return { narrowToKeep: false, keepCount: 0, switchToId: null };
  const view = combinedView(photos, session);
  const openFmt = view.fmt.visible.filter(isOpenable);
  const openVis = view.visible.filter(isOpenable);
  const openKeep = openFmt.filter((p) => p.pick === 'keep');
  const emptyCurrent = openVis.length === 0 && openKeep.length > 0;
  const partialAll = view.pickFilter === 'all' && openKeep.length > 0 && openKeep.length < openFmt.length;
  if (!emptyCurrent && !partialAll) {
    return { narrowToKeep: false, keepCount: openKeep.length, switchToId: null };
  }
  const stayHere = openKeep.some((p) => p.id === currentId);
  return {
    narrowToKeep: true,
    keepCount: openKeep.length,
    switchToId: stayHere ? null : openKeep[0].id,
  };
}

/** 从「选片」进入「调色」：关闭选片自动跳张，若存在部分保留且筛选仍在「全部」，自动只看保留并附「看全部」按钮。 */
export function enterEditFromCull(
  shell: HTMLElement,
  api: AppApi,
  currentPhotoId: string,
  beforeLeave?: () => void,
): void {
  const session = api.session();
  const plan = planCullToEdit(api.photos(), session, currentPhotoId, openable);
  beforeLeave?.();
  setCullMode(false, session);
  if (!plan.narrowToKeep) return;
  setPickFilter('keep', session);
  if (plan.switchToId) api.open(plan.switchToId);
  showToast(shell, `已只看 ${plan.keepCount} 张保留`, 4000, 'cull-mode-toast', {
    label: '看全部',
    act: 'toast-show-all',
    onClick: () => {
      if (api.session() !== session) return;
      setPickFilter('all', session);
    },
  });
}

export interface DockFilterPopoverHandle {
  isOpen(): boolean;
  open(anchor: HTMLElement): void;
  close(): void;
}

/** 创建锚定在底轨计数上方的毛玻璃筛选菜单（透明遮罩拦截外部点击，零照片压暗、零点击穿透）。 */
export function createDockFilterPopover(
  shell: HTMLElement,
  api: AppApi,
  currentPhotoId: string,
): DockFilterPopoverHandle {
  let scrim: HTMLElement | null = null;
  let pop: HTMLElement | null = null;
  let unreg: (() => void) | null = null;
  let onResize: (() => void) | null = null;

  const close = (): void => {
    const r = unreg;
    unreg = null;
    r?.();
    if (onResize) {
      window.removeEventListener('resize', onResize);
      onResize = null;
    }
    pop?.remove();
    pop = null;
    scrim?.remove();
    scrim = null;
  };

  const applyAndFollow = (pick: PickFilter | null, fmt: FormatFilter | null): void => {
    const session = api.session();
    close();
    if (fmt !== null) {
      setFormatFilterAndNotify(fmt, session);
      const afterFmt = combinedView(api.photos(), session);
      const openVis = afterFmt.visible.filter((p) => openable(p));
      // 切格式后若当前选片子集在新格式下无图但新格式有图，自动退回「全部」避免空筛选。
      if (openVis.length === 0 && afterFmt.pickFilter !== 'all' && afterFmt.fmt.visible.some(openable)) {
        setPickFilter('all', session);
      }
    } else if (pick !== null) {
      setPickFilter(pick, session);
    }
    const nextVis = combinedView(api.photos(), session).visible.filter((p) => openable(p));
    if (nextVis.length > 0 && !nextVis.some((p) => p.id === currentPhotoId)) {
      api.open(nextVis[0].id);
    }
  };

  const placeAbove = (node: HTMLElement, anchor: HTMLElement): void => {
    const ar = anchor.getBoundingClientRect();
    const pr = node.getBoundingClientRect();
    const w = pr.width || 204;
    const h = pr.height || 180;
    const pad = 8;
    const left = Math.max(pad, Math.min(window.innerWidth - w - pad, ar.left + ar.width / 2 - w / 2));
    const preferTop = ar.top - h - 8;
    const top = preferTop >= pad ? preferTop : Math.max(pad, Math.min(window.innerHeight - h - pad, ar.bottom + 8));
    node.style.left = `${Math.round(left)}px`;
    node.style.top = `${Math.round(top)}px`;
  };

  const open = (anchor: HTMLElement): void => {
    close();
    const session = api.session();
    const photos = api.photos();
    const view = combinedView(photos, session);
    if (!view.showPickBar && !view.fmt.mixed) return;

    const backdrop = el('div', 'scrim dock-filter-scrim');
    backdrop.addEventListener('click', (ev) => {
      ev.stopPropagation();
      close();
    });

    const menu = el('div', 'dock-filter-pop');
    menu.dataset.dockFilterPop = '1';
    menu.setAttribute('role', 'dialog');
    menu.setAttribute('aria-label', '筛选查看范围');

    if (view.fmt.mixed) {
      const seg = el('div', 'dfp-fmt');
      seg.setAttribute('role', 'group');
      seg.setAttribute('aria-label', '按格式筛选');
      const openAll = photos.filter(openable);
      const kinds = filterKinds(photos);
      for (const f of FMT_LIST) {
        const cnt = view.fmt.counts[f];
        const hasOpen = f === 'all' ? openAll.length > 0 : openAll.some((p) => kinds.get(p.id) === f);
        const btn = button(f === view.fmt.filter ? 'dfp-fmt-btn on' : 'dfp-fmt-btn', `${FORMAT_FILTER_TEXT[f]} ${cnt}`);
        btn.dataset.dockFmt = f;
        btn.setAttribute('aria-pressed', String(f === view.fmt.filter));
        btn.disabled = f !== 'all' && f !== view.fmt.filter && !hasOpen;
        btn.addEventListener('click', () => applyAndFollow(null, f));
        seg.append(btn);
      }
      menu.append(seg);
    }

    if (view.showPickBar) {
      const list = el('div', 'dfp-list');
      list.setAttribute('role', 'group');
      list.setAttribute('aria-label', '按选片状态筛选');
      list.title = CULL_LOCAL_NOTE;
      const openFmt = view.fmt.visible.filter(openable);
      const openCountOf = (f: PickFilter): number => {
        if (f === 'all') return openFmt.length;
        if (f === 'keep') return openFmt.filter((p) => p.pick === 'keep').length;
        if (f === 'reject') return openFmt.filter((p) => p.pick === 'reject').length;
        return openFmt.filter((p) => !p.pick).length;
      };
      for (const f of PICK_FILTERS) {
        const active = f === view.pickFilter;
        const openCnt = openCountOf(f);
        const btn = button(active ? 'dfp-row on' : 'dfp-row', '');
        btn.dataset.dockPick = f;
        btn.setAttribute('aria-pressed', String(active));
        btn.disabled = f !== 'all' && !active && openCnt === 0;
        const lead = el('span', `dfp-lead kind-${f}`);
        lead.setAttribute('aria-hidden', 'true');
        const name = el('span', 'dfp-name', PICK_FILTER_TEXT[f]);
        const num = el('span', 'dfp-cnt num', String(view.picks[f]));
        const ck = el('span', 'dfp-ck');
        ck.setAttribute('aria-hidden', 'true');
        if (active) ck.append(icon(CHECK_ICON));
        btn.append(lead, name, num, ck);
        btn.addEventListener('click', () => applyAndFollow(f, null));
        list.append(btn);
      }
      menu.append(list);
    }

    scrim = backdrop;
    pop = menu;
    unreg = registerSheet(shell, close);
    shell.append(backdrop, menu);
    placeAbove(menu, anchor);
    onResize = () => {
      if (pop && anchor.isConnected) placeAbove(pop, anchor);
      else close();
    };
    window.addEventListener('resize', onResize);
  };

  return {
    isOpen: () => Boolean(pop && pop.isConnected),
    open,
    close,
  };
}

/** 选片标完当前列表最后一张时计算可用的保留数，决定是否提供「去调色」直达按钮。 */
export function openKeepCountInFormat(photos: readonly Photo[], session: number): number {
  const view = combinedView(photos, session);
  return view.fmt.visible.filter((p) => p.pick === 'keep' && openable(p)).length;
}
