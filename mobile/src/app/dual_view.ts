import type { DualMode, DualSpec } from '../../../frontend/src/index';
import { normalizeCreative, type CreativeSpec } from '../lib/creative_spec';
import { FRAME_NAMES } from '../lib/frame_spec';
import { button, el } from './dom';
import { exportDual } from './dual_export';
import { dualPreview } from './dual_preview';
import { borders, modes, persist, restore, type Draft, type Pair, type Slot } from './dual_store';
import { openable, photoName, type AppApi, type Photo } from './model';
import { registerSheet } from './sheet_lifecycle';

const control = (name: string, run: () => void, pressed?: boolean) => {
  const b = button('', name);
  b.onclick = run;
  if (pressed != null) b.setAttribute('aria-pressed', String(pressed));
  return b;
};

function dialog(shell: HTMLElement, name: string, cls: string) {
  const host = el('dialog', cls);
  host.setAttribute('aria-label', name);
  const controller = new AbortController();
  const close = () => {
    if (controller.signal.aborted) return;
    controller.abort();
    unregister();
    host.close();
    host.remove();
  };
  const unregister = registerSheet(shell, close, { escCancels: false });
  host.addEventListener('keydown', e => {
    e.stopPropagation();
    if (e.key === 'Escape') { e.preventDefault(); close(); }
  });
  host.oncancel = close;
  shell.append(host);
  return { host, close, signal: controller.signal };
}

export function openDual(shell: HTMLElement, api: AppApi, list: Photo[]) {
  if (shell.querySelector('.dual-mobile,.dual-picker') || !list.length) return;
  const first = list[0];
  if (list.length === 2 && list.every(openable)) return workbench(shell, api, [first, list[1]]);
  const { host, close } = dialog(shell, '选择第二张照片', 'dual-picker');
  host.append(el('h2', '', '选择第二张照片'), control('取消', close));
  const others = api.photos().filter(p => p.id !== first.id && openable(p));
  if (!others.length) host.append(el('p', '', '请先在图库中再添加一张可用的照片。'));
  for (const photo of others) {
    const pick = control(photoName(photo), () => {
      if (!openable(photo) || !openable(first)) return;
      close();
      workbench(shell, api, [first, photo]);
    });
    pick.dataset.pick = photo.id;
    if (photo.bitmap) {
      const thumb = el('canvas');
      thumb.width = 84; thumb.height = 64;
      thumb.getContext('2d')?.drawImage(photo.bitmap, 0, 0, 84, 64);
      pick.prepend(thumb);
    }
    host.append(pick);
  }
  host.showModal();
}

function workbench(shell: HTMLElement, api: AppApi, pair: Pair) {
  const { host, close, signal } = dialog(shell, '双张创作', 'dual-mobile');
  let model = restore(pair);
  const past: Draft[] = [], future: Draft[] = [];
  let tab = 0;
  const header = el('header');
  const stage = el('section', 'dual-stage');
  const tools = el('section', 'dual-tools');
  const nav = el('nav');
  const panel = el('div', 'dual-controls');
  const note = el('div', 'dual-note');
  note.setAttribute('role', 'status');
  const fail = (msg: string) => { note.textContent = msg; };
  const { paint, idle } = dualPreview(stage, api, pair, signal, fail);
  const undo = control('撤销', () => step(past, future));
  const redo = control('重做', () => step(future, past));
  const save = control('导出', () => void download());
  const name = el('span', 'dual-caption');
  const tabs = ['合成', '画面 1', '画面 2', '创意', '边框'].map((label, i) => {
    const b = control(label, () => { tab = i; render(); panel.scrollTop = 0; });
    b.dataset.dualTab = String(i);
    return b;
  });
  header.append(control('返回', close), name, undo, redo, save);
  nav.append(...tabs);
  tools.append(nav, panel);
  host.append(header, stage, tools, note);
  host.showModal();
  host.addEventListener('keydown', e => {
    if (!(e.metaKey || e.ctrlKey) || e.key.toLowerCase() !== 'z' || (e.target instanceof HTMLInputElement && e.target.type !== 'range')) return;
    e.preventDefault();
    if (e.shiftKey) step(future, past); else step(past, future);
  });
  let downloadUrl = '';
  signal.addEventListener('abort', () => URL.revokeObjectURL(downloadUrl));
  async function download() {
    if (save.disabled) return;
    save.disabled = true;
    tools.inert = true;
    host.dataset.export = 'running';
    note.textContent = '正在导出 JPEG…';
    try {
      await idle();
      signal.throwIfAborted();
      const file = await exportDual(api, pair, model, signal);
      if (signal.aborted) return;
      URL.revokeObjectURL(downloadUrl);
      downloadUrl = URL.createObjectURL(file);
      const link = el('a', '', '保存 JPEG');
      link.href = downloadUrl;
      link.download = file.name;
      note.replaceChildren(link);
      if (navigator.canShare?.({ files: [file] })) {
        note.append(control('分享', () => void navigator.share({ files: [file] }).catch(() => {})));
      }
      host.dataset.export = 'ready';
      link.click();
    } catch (e) {
      if (!signal.aborted) { fail(e instanceof Error ? e.message : '导出失败'); host.dataset.export = 'error'; }
    } finally {
      tools.inert = false;
      save.disabled = false;
    }
  }

  function step(from: Draft[], to: Draft[]) {
    if (!from.length || save.disabled) return;
    to.push(model);
    model = from.pop()!;
    commit();
  }
  function commit() {
    note.replaceChildren();
    if (!persist(pair, model)) fail('浏览器无法保存草稿，本次仍可编辑。');
    render();
    paint(model);
  }
  function change(patch: Partial<Draft>, live = false) {
    const next = { ...model, ...patch };
    if (live) { paint(next); return; }
    if (JSON.stringify(next) === JSON.stringify(model)) { paint(model); return; }
    past.push(model);
    if (past.length > 64) past.shift();
    future.length = 0;
    model = next;
    commit();
  }
  function range(label: string, key: string, value: number, min: number, max: number,
    set: (value: number, live: boolean) => void, step = 1, suffix = '') {
    const row = el('label', 'dual-range', label);
    const output = el('output', '', Number(value.toFixed(2)) + suffix);
    const input = el('input');
    input.type = 'range';
    input.min = String(min); input.max = String(max); input.step = String(step);
    input.value = String(value);
    input.dataset.field = key;
    input.setAttribute('aria-label', label);
    input.oninput = () => {
      output.value = input.value + suffix;
      set(input.valueAsNumber, true);
    };
    input.onchange = () => set(input.valueAsNumber, false);
    row.append(input, output);
    panel.append(row);
  }
  function composition() {
    const d = model.dual;
    const set = (patch: Partial<DualSpec>, live = false) => change({ dual: { ...d, ...patch } }, live);
    for (const mode of Object.keys(modes) as DualMode[]) {
      const b = control(modes[mode], () => set({ mode }), mode === d.mode);
      b.dataset.mode = mode;
      panel.append(b);
    }
    const swap = control('交换', () => set({ swap: !d.swap }), d.swap);
    swap.dataset.act = 'swap';
    panel.append(swap);
    const percent = (key: 'split' | 'feather' | 'offset_a' | 'offset_b', label: string, min: number, max: number) =>
      range(label, key, d[key]*100, min, max, (v, live) => set({ [key]: v/100 }, live), key === 'feather' ? 0.01 : 1, '%');
    if (d.mode === 'wide_diptych') {
      panel.append(control('居中重置', () => set({ offset_a: 0, offset_b: 0 })));
      percent('offset_a', '上图偏移', -100, 100);
      percent('offset_b', '下图偏移', -100, 100);
    }
    if (d.mode === 'clone_shot') {
      panel.append(control('相机默认', () => set({ split: 0.5, feather: 64/4288 })));
      percent('split', '接缝位置', 10, 90);
      percent('feather', '羽化宽度', 0, 25);
    }
  }
  function slot(i: number) {
    const s = model.slots[i];
    const set = (patch: Partial<Slot>, live = false) => {
      const slots: Draft['slots'] = [...model.slots];
      slots[i] = { ...s, ...patch };
      change({ slots }, live);
    };
    panel.append(el('small', '', photoName(pair[i])));
    range('曝光', 'exposure_ev', s.exposure_ev, -2, 2, (exposure_ev, live) => set({ exposure_ev }, live), 0.05);
    range('对比度', 'contrast', s.contrast, -100, 100, (contrast, live) => set({ contrast }, live));
    range('色温', 'warm', s.warm, -100, 100, (warm, live) => set({ warm }, live));
    panel.append(control('向左转 90°', () => set({ rotate90: (s.rotate90+1)%4 })),
      control('水平翻转', () => set({ flip: !s.flip }), s.flip));
  }
  function creative() {
    const c = model.creative;
    const seed = () => ((c?.seed || 0) + Math.floor(Math.random()*65534)) % 65535 + 1;
    const choose = (spec: CreativeSpec, live = false) => change({ creative: normalizeCreative(spec) }, live);
    const kinds = { none: '关闭', hdf: 'HDF 柔光', halation: '电影红晕', light_leak: '漏光' };
    for (const kind of Object.keys(kinds) as CreativeSpec['kind'][]) {
      panel.append(control(kinds[kind], () => choose({ kind, level: 2, seed: seed() }), kind === (c?.kind || 'none')));
    }
    if (!c) return;
    for (const level of [1, 2, 3] as const) panel.append(control(String(level),
      () => choose({ ...c, level, strength: null }), c.strength == null && c.level === level));
    range('强度', 'strength', c.strength ?? Math.round((c.level ?? 2)*100/3), 0, 100,
      (strength, live) => choose({ ...c, strength }, live), 1, '%');
    if (c.kind !== 'light_leak') return;
    const input = el('input');
    input.type = 'number'; input.min = '1'; input.max = '65535'; input.required = true;
    input.setAttribute('aria-label', '漏光种子');
    input.value = String(c.seed);
    input.onchange = () => { if (input.checkValidity()) choose({ ...c, seed: input.valueAsNumber }); else input.value = String(c.seed); };
    panel.append(input, control('换一次漏光', () => choose({ ...c, seed: seed() })));
  }
  function finish() {
    for (const border of borders) {
      const b = control(border === 'none' ? '无边框' : FRAME_NAMES[border], () => change({ border }), model.border === border);
      b.dataset.style = border;
      panel.append(b);
    }
    panel.append(control('日期戳', () => change({ stamp: !model.stamp }), model.stamp));
  }
  function render() {
    const focus = [...panel.querySelectorAll('input,button')].indexOf(document.activeElement!);
    undo.disabled = !past.length;
    redo.disabled = !future.length;
    name.textContent = model.dual.swap ? 'B + A' : 'A + B';
    tabs.forEach((b, i) => b.setAttribute('aria-pressed', String(i === tab)));
    panel.replaceChildren();
    if (!tab) composition();
    else if (tab <= 2) slot(tab-1);
    else if (tab === 3) creative();
    else finish();
    if (focus >= 0) panel.querySelectorAll<HTMLElement>('input,button')[focus]?.focus({ preventScroll: true });
  }
  render();
  paint(model);
}
