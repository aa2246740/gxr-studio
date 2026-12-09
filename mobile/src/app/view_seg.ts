// 顶栏复用组件：徕卡品牌红点标识与毛玻璃三视图分段胶囊（图库 / 选片 / 调色）。

import { button, el } from './dom';

export type StudioView = 'gallery' | 'cull' | 'edit';

const VIEW_TABS: ReadonlyArray<{ id: StudioView; label: string }> = [
  { id: 'gallery', label: '图库' },
  { id: 'cull', label: '选片' },
  { id: 'edit', label: '调色' },
];

export interface ViewSegHandle {
  el: HTMLElement;
  setActive(view: StudioView): void;
  setCanOpen(opts: { cull: boolean; edit: boolean }): void;
  setHidden(hidden: boolean): void;
}

/** 创建顶栏正中三视图分段胶囊（图库 / 选片 / 调色）。 */
export function createViewSeg(opts: {
  active: StudioView;
  cullAct?: string;
  onSelect(view: StudioView): void;
}): ViewSegHandle {
  const root = el('div', 'mode-seg');
  root.dataset.modeSeg = '1';
  root.setAttribute('role', 'tablist');
  root.setAttribute('aria-label', '视图切换');

  const btns = new Map<StudioView, HTMLButtonElement>();
  let current: StudioView = opts.active;

  for (const spec of VIEW_TABS) {
    const btn = button('mode-seg-btn', spec.label);
    btn.dataset.view = spec.id;
    if (spec.id === 'cull' && opts.cullAct) btn.dataset.act = opts.cullAct;
    btn.setAttribute('role', 'tab');
    const on = spec.id === current;
    btn.classList.toggle('on', on);
    btn.setAttribute('aria-selected', String(on));
    btn.addEventListener('click', () => {
      if (btn.disabled || current === spec.id) return;
      opts.onSelect(spec.id);
    });
    btns.set(spec.id, btn);
    root.append(btn);
  }

  return {
    el: root,
    setActive(view) {
      current = view;
      for (const [id, btn] of btns) {
        const on = id === view;
        btn.classList.toggle('on', on);
        btn.setAttribute('aria-selected', String(on));
      }
    },
    setCanOpen(flags) {
      const cullBtn = btns.get('cull');
      const editBtn = btns.get('edit');
      if (cullBtn) cullBtn.disabled = !flags.cull;
      if (editBtn) editBtn.disabled = !flags.edit;
    },
    setHidden(hidden) {
      root.hidden = hidden;
    },
  };
}

/** 创建顶栏左上品牌标识（● GXR Studio）。 */
export function createNavBrand(): HTMLElement {
  const brand = el('span', 'nav-brand');
  brand.setAttribute('aria-hidden', 'true');
  const dot = el('i', 'nav-brand-dot');
  brand.append(dot, el('span', 'nav-brand-tx', 'GXR Studio'));
  return brand;
}
