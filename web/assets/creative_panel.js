// 档位用原始整数增益，滑杆才写连续强度。漏光图案跟随本张照片的编辑会话。
import { button, h } from './dom.js';
import { beginChange, persist, schedulePreview } from './preview.js';

const MODES = [['none', '关闭'], ['hdf', 'HDF 柔光'], ['halation', '电影红晕'], ['light_leak', '漏光']];
const lastSeeds = new WeakMap();

function nextSeed(previous) {
  const random = crypto.getRandomValues(new Uint32Array(1))[0];
  return previous ? (previous + random % 65534) % 65535 + 1 : random % 65535 + 1;
}

function choices(label, options, change) {
  const controls = options.map(([value, text]) => h('button', {
    type: 'button', onclick: () => change(value), 'aria-pressed': 'false',
  }, text));
  const group = h('div', { class: 'seg', role: 'group', 'aria-label': label }, controls);
  group.select = (value) => controls.forEach((control, index) => {
    control.setAttribute('aria-pressed', String(options[index][0] === value));
  });
  return group;
}

export function creativePanel(view) {
  const ed = view.ed;
  function change(spec, live = false) {
    beginChange(view);
    ed.creative = spec;
    if (!live) persist(view, { creative: spec });
    schedulePreview(view, { full: !live });
    view.onChange?.();
    panel.sync();
  }

  const modes = choices('创意效果', MODES, (kind) => {
    if (kind === (ed.creative?.kind ?? 'none')) return;
    if (kind === 'none') return change(null);
    const spec = { kind, level: 2 };
    if (kind === 'light_leak') spec.seed = lastSeeds.get(ed) ?? nextSeed();
    change(spec);
  });
  const levels = choices('机内档位', [[1, '1'], [2, '2'], [3, '3']], (level) => {
    change({ ...ed.creative, level, strength: null });
  });
  const value = h('output', { class: 'creative-value' });
  const slider = h('input', { type: 'range', min: 0, max: 100, step: 1, 'aria-label': '创意强度' });
  slider.addEventListener('input', () => change({ ...ed.creative, strength: slider.valueAsNumber }, true));
  slider.addEventListener('change', () => {
    const next = slider.valueAsNumber === 0 ? null : { ...ed.creative, strength: slider.valueAsNumber };
    change(next);
  });
  const marks = h('div', { class: 'creative-marks', 'aria-hidden': 'true' },
    ...['0', '1', '2', '3'].map((text) => h('span', {}, text)));

  const seed = h('input', { type: 'number', min: 1, max: 65535, step: 1, required: true, 'aria-label': '漏光种子' });
  seed.addEventListener('change', () => {
    if (!seed.checkValidity()) {
      seed.reportValidity();
      seed.value = String(ed.creative.seed);
    } else if (seed.valueAsNumber !== ed.creative.seed) {
      change({ ...ed.creative, seed: seed.valueAsNumber });
    }
  });
  seed.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') seed.blur();
  });
  const reroll = button('换一次漏光', { ico: 'sparkles', onclick: () => {
    change({ ...ed.creative, seed: nextSeed(ed.creative.seed) });
  } });
  const leak = h('div', { class: 'field-line' }, h('label', { class: 'fine' }, '种子'), seed, reroll);
  const controls = h('div', { class: 'creative-controls' },
    h('div', { class: 'sec' }, '机内档位'), levels,
    h('div', { class: 'pane-head' }, h('span', { class: 'fine' }, '强度'), value), slider, marks, leak,
    button('重置创意效果', { kind: 'ghost', ico: 'rotate-ccw', onclick: () => change(null) }));
  const hasRaw = ed.caps?.raw ?? view.photo.has_dng ?? view.photo.has_raw;
  const panel = h('div', { class: 'pane creative-panel', dataset: { ready: '1' } },
    h('div', { class: 'pane-head' }, h('h2', {}, '创意外观')), modes, controls,
    h('p', { class: 'fine' }, hasRaw
      ? '基于原始 RAW 无损计算，可随时切换或关闭。'
      : '当前仅有 JPG：创意效果会叠加在现有画面上，无法剥离机内已烘焙效果。'),
    h('p', { class: 'fine' }, '「边框」中还可选择机内白边和机内胶片。'));

  panel.sync = () => {
    const spec = ed.creative;
    const kind = spec?.kind ?? 'none';
    modes.select(kind);
    controls.hidden = kind === 'none';
    leak.hidden = kind !== 'light_leak';
    if (controls.hidden) return;
    const level = spec.level ?? 2;
    levels.select(spec.strength == null ? level : null);
    slider.value = String(spec.strength ?? Math.round(level * 100 / 3));
    value.value = slider.value + '%';
    slider.style.setProperty('--lo', '0%');
    slider.style.setProperty('--hi', value.value);
    if (!leak.hidden) {
      lastSeeds.set(ed, spec.seed);
      seed.value = String(spec.seed);
    }
  };
  panel.sync();
  return panel;
}
