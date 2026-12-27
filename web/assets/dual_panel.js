import { flipRect, rotateRect90 } from './geom.js';
import { h } from './dom.js';
import { MODES } from './dual_gallery.js';
import { FRAME_NAMES } from './frame_panel.js';

export const action = (label, onclick, props) => h('button', { type: 'button', class: 'btn', onclick, ...props }, label);
const group = (...nodes) => h('div', { class: 'dual-group' }, nodes);
const selected = value => ({ 'aria-pressed': String(value) });

function range(label, key, value, min, max, send, step = 1, suffix = '') {
  const output = h('output', {}, Number(value.toFixed(2)) + suffix);
  const input = h('input', { type: 'range', min, max, step, value, 'aria-label': label, 'data-field': key });
  input.oninput = () => {
    output.value = input.value + suffix;
    send(input.valueAsNumber, true);
  };
  input.onchange = () => send(input.valueAsNumber, false);
  return h('label', { class: 'dual-range' }, label, output, input);
}

function composition(state, change) {
  const d = state.dual;
  const set = (patch, live) => change({ dual: { ...d, ...patch } }, live);
  const percent = (label, key, min, max, step) =>
    range(label, key, d[key] * 100, min, max, (v, live) => set({ [key]: v / 100 }, live), step, '%');
  const nodes = [
    group(...Object.entries(MODES).map(([mode, label]) =>
      action(label, () => set({ mode }), { ...selected(mode === d.mode), 'data-mode': mode }))),
    action('交换顺序', () => set({ swap: !d.swap }), { ...selected(d.swap), 'data-act': 'swap' }),
  ];
  if (d.mode === 'wide_diptych') nodes.push(
    percent('上图垂直偏移', 'offset_a', -100, 100), percent('下图垂直偏移', 'offset_b', -100, 100),
    action('居中重置', () => set({ offset_a: 0, offset_b: 0 })));
  if (d.mode === 'clone_shot') nodes.push(
    percent('接缝位置', 'split', 10, 90), percent('羽化宽度', 'feather', 0, 25, 0.01),
    action('相机默认', () => set({ split: 0.5, feather: 64 / 4288 })));
  return nodes;
}

function slot(state, letter, change, sync) {
  const key = 'slot_' + letter;
  const edit = state[key] || {};
  const adj = edit.adjust || {};
  const g = edit.geometry || {};
  const geometry = patch => {
    const updated = { ...edit, geometry: { ...g, ...patch } };
    if (edit.crop?.rect) {
      const [x, y, w, h] = edit.crop.rect;
      const rect = ('flip' in patch ? flipRect : rotateRect90)({ x, y, w, h });
      updated.crop = { ...edit.crop, rect: [rect.x, rect.y, rect.w, rect.h] };
    }
    change({ [key]: updated });
  };
  const fields = { exposure_ev: '曝光', warm: '色温', tint: '色调', contrast: '对比度', highlight: '高光', shadow: '阴影', saturation: '饱和度' };
  return [
    ...Object.entries(fields).map(([name, label]) => {
      const ev = name === 'exposure_ev';
      const wb = name === 'warm' || name === 'tint';
      const value = (wb ? adj.wb : adj)?.[name] ?? 0;
      return range(label, name, value, ev ? -2 : -100, ev ? 2 : 100, (v, live) => {
        const patch = wb ? { wb: { ...adj.wb, [name]: v } } : { [name]: v };
        change({ [key]: { ...edit, adjust: { ...adj, ...patch } } }, live);
      }, ev ? 0.05 : 1);
    }),
    group(action('向左旋转 90°', () => geometry({ rotate90: ((g.rotate90 || 0) + 1) % 4 })),
      action('水平翻转', () => geometry({ flip: !g.flip }), selected(!!g.flip))),
    group(action('从原片同步', () => sync(letter)), action('重置此片', () => change({ [key]: null }))),
  ];
}

function shared(state, frames, change) {
  const c = state.creative;
  const kinds = { none: '关闭', hdf: 'HDF 柔光', halation: '电影红晕', light_leak: '漏光' };
  const set = (creative, live) => change({ creative }, live);
  const reroll = () => ((c?.seed || 0) + Math.floor(Math.random() * 65534)) % 65535 + 1;
  const parts = [group(...Object.entries(kinds).map(([kind, label]) =>
    action(label, () => set(kind === 'none' ? null : { kind, level: 2, seed: kind === 'light_leak' ? reroll() : 1 }),
      { ...selected((c?.kind || 'none') === kind), 'data-creative': kind })))];
  if (c) {
    parts.push(group(...[1, 2, 3].map(level => action(String(level), () => set({ ...c, level, strength: null }),
      selected(c.strength == null && c.level === level)))),
    range('创意强度', 'strength', c.strength ?? Math.round(c.level * 100 / 3), 0, 100,
      (v, live) => set(!live && !v ? null : { ...c, strength: v }, live), 1, '%'));
    if (c.kind === 'light_leak') {
      const input = h('input', { type: 'number', 'aria-label': '漏光种子', min: 1, max: 65535, required: true, value: c.seed });
      input.onchange = () => { if (input.checkValidity()) set({ ...c, seed: input.valueAsNumber }); else input.value = c.seed; };
      parts.push(group(input, action('换一次漏光', () => set({ ...c, seed: reroll() }))));
    }
  }
  const styles = new Set(['none', 'camera_white', 'camera_film', ...Object.values(frames.styles || {}).map(s => s.id)]);
  const select = h('select', { 'aria-label': '共享边框' }, [...styles].map(id =>
    h('option', { value: id, selected: id === (state.border?.style || 'none') }, id === 'none' ? '无边框' : FRAME_NAMES[id] || id)));
  select.onchange = () => change({ border: select.value === 'none' ? null : { style: select.value } });
  const stamp = h('input', { type: 'checkbox', checked: !!state.stamp?.enabled });
  stamp.onchange = () => change({ stamp: stamp.checked ? { enabled: true } : null });
  parts.push(h('label', { class: 'dual-select' }, '共享边框', select), h('label', {}, stamp, ' 日期戳'));
  return parts;
}

export function inspector(host, frames, change, sync) {
  let tab = 0;
  let current;
  const body = h('div', { class: 'dual-body' });
  const tabs = ['合成', '画面 1', '画面 2', '公共效果'].map((label, i) => action(label, () => {
    tab = i;
    draw(current);
    body.scrollTop = 0;
  }, { 'data-dual-tab': i }));
  host.append(h('nav', { 'aria-label': '双张工具' }, tabs), body);
  function draw(state) {
    current = state;
    const controls = 'button,input,select';
    const focus = [...body.querySelectorAll(controls)].indexOf(document.activeElement);
    tabs.forEach((b, i) => b.setAttribute('aria-pressed', String(tab === i)));
    const nodes = tab === 0 ? composition(state, change)
      : tab === 3 ? shared(state, frames, change) : slot(state, tab === 1 ? 'a' : 'b', change, sync);
    body.replaceChildren(...nodes);
    if (focus >= 0) body.querySelectorAll(controls)[focus]?.focus({ preventScroll: true });
  }
  return draw;
}
