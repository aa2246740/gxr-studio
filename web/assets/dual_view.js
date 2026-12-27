import { api } from './api.js';
import { h, openModal, toastError } from './dom.js';
import { deleteComposite } from './dual_gallery.js';
import { action, inspector } from './dual_panel.js';
import { dualStage } from './dual_stage.js';

let active;
export function leaveComposite() {
  active?.stop();
  active = null;
}
export function compositeKeys() {
  return active?.keys || null;
}

// 后端按字段合并单片编辑。撤销时必须显式清掉目标快照没有的字段。
function slot(edit) {
  return edit && Object.keys(edit).length ? {
    recipe: null, lut: null, lut_gr4_bridge: false, adjust: null, curve: null, geometry: null, crop: null, ...edit,
  } : null;
}

function snapshot(record) {
  return {
    title: record.title ?? null, dual: record.dual, slot_a: slot(record.sources[0].edit), slot_b: slot(record.sources[1].edit),
    creative: record.creative ?? null, border: record.border ?? null, stamp: record.stamp ?? null,
  };
}

function exportDialog(path, ready) {
  const choices = (name, items) => h('select', { 'aria-label': name },
    items.map(([value, label]) => h('option', { value }, label)));
  const size = choices('尺寸', [['original', '原尺寸'], ['large', '大'], ['medium', '中'], ['small', '小']]);
  const format = choices('格式', [['jpeg', 'JPEG'], ['png', 'PNG']]);
  const quality = h('input', { type: 'number', min: 1, max: 100, value: 95, required: true, 'aria-label': '质量' });
  format.onchange = () => { quality.disabled = format.value === 'png'; };
  const result = h('div', { role: 'status' });
  const start = action('导出', async () => {
    if (!quality.reportValidity()) return;
    start.disabled = true;
    try {
      if (!await ready()) {
        result.textContent = '作品已变更或未能保存，请确认当前画面后重新导出。';
        return;
      }
      const body = { size: size.value, quality: quality.disabled ? 95 : quality.valueAsNumber, format: format.value };
      const file = await api(path + '/export', { method: 'POST', body });
      result.replaceChildren(h('p', {}, file.filename + ' · ' + file.width + ' × ' + file.height),
        action('在访达中显示', () => api('/api/exports/' + file.export_id + '/reveal', { method: 'POST' })
          .catch(e => toastError(e, '无法打开导出位置。'))));
    } catch (e) { toastError(e, '导出失败。'); }
    finally { start.disabled = false; }
  }, { class: 'btn primary', 'data-act': 'export-start' });
  openModal('导出双张作品', h('div', { class: 'dual-export' }, h('label', {}, '尺寸', size),
    h('label', {}, '格式', format), h('label', {}, '质量', quality), result), { foot: start });
}

export async function renderComposite(root, id, current) {
  leaveComposite();
  const path = '/api/composites/' + id;
  root.replaceChildren(h('p', {}, '正在加载双张作品…'));
  let record, frames;
  try {
    [record, frames] = await Promise.all([api(path), api('/api/frames')]);
  } catch (e) {
    if (current()) root.replaceChildren(h('p', {}, e.message, h('a', { href: '#/photos' }, ' 返回图库')));
    return;
  }
  if (!current()) return;
  const history = [], future = [];
  let model = snapshot(record);
  let saved = Promise.resolve(true);
  let epoch = 0;
  const head = h('header', { class: 'dual-head' });
  const stage = h('section', { class: 'dual-stage' });
  const panel = h('aside', { class: 'dual-inspector' });
  const warnings = h('div', { class: 'dual-warn', role: 'status' });
  const host = h('div', { class: 'dual-work' }, head, warnings, stage, panel);
  root.replaceChildren(host);
  const preview = dualStage(stage, path, record.sources, model, e => toastError(e, '预览失败。'));
  const savedState = h('small', { role: 'status' });
  const title = h('input', { type: 'text', 'aria-label': '作品标题', placeholder: '未命名双张作品', maxLength: 120 });
  title.onchange = () => change({ title: title.value.trim() || null });
  title.onkeydown = e => { if (e.key === 'Enter') title.blur(); };
  const undo = action('撤销', () => step(history, future));
  const redo = action('重做', () => step(future, history));
  const back = async () => { if (await saved && current()) location.hash = '#/photos'; };
  const exportNow = () => {
    if (exportButton.disabled) return;
    const version = epoch;
    exportDialog(path, async () => await saved && current() && epoch === version && !exportButton.disabled);
  };
  const exportButton = action('导出…', exportNow, { class: 'btn primary' });
  head.append(action('← 图库', back), title, savedState, undo, redo,
    action('删除作品', async () => { if (await saved && current()) deleteComposite(id, back); }),
    exportButton);
  const draw = inspector(panel, frames, change, letter => change({}, false, letter));
  function refresh() {
    title.value = model.title || '';
    undo.disabled = !history.length;
    redo.disabled = !future.length;
    updateSources();
    draw(model);
    preview.paint(model);
  }

  function updateSources() {
    preview.updateSources(record.sources);
    exportButton.disabled = record.sources.some(s => s.status === 'missing');
    warnings.replaceChildren();
    record.sources.forEach((source, i) => {
      if (source.status === 'ok') return;
      const label = '画面 ' + (i + 1) + ' · ' + source.name;
      warnings.append(source.status === 'missing' ? label + ' 的原片缺失，请重新导入。'
        : h('span', {}, label + ' 的原片已变更。', action('从原片同步', () => change({}, false, i ? 'b' : 'a'))));
    });
  }

  function save(sync) {
    const ticket = epoch;
    const next = model;
    host.dataset.saved = '0';
    savedState.textContent = '保存中…';
    if (sync) host.inert = true;
    const write = async () => {
      if (ticket !== epoch) return host.dataset.saved === '1';
      const body = { ...(sync ? { sync_from_source: sync } : next), expected_rev: record.rev };
      try {
        const previous = record.sources;
        record = await api(path, { method: 'PUT', body });
        if (!sync && current() && record.sources.some((s, i) => s.status !== previous[i].status)) {
          updateSources();
          preview.paint(model);
        }
        if (sync) {
          preview.invalidate(sync === 'a' ? 0 : 1);
          model = snapshot(record);
          if (current()) refresh();
        }
        if (next === model || sync) {
          host.dataset.saved = '1';
          savedState.textContent = '已保存';
        }
        return true;
      } catch (e) {
        epoch++;
        host.inert = true;
        if (!current()) return false;
        toastError(e, '保存失败，已停止后续写入。');
        history.length = future.length = 0;
        try {
          record = await api(path);
          if (!current()) return false;
          model = snapshot(record);
          preview.invalidate(0);
          preview.invalidate(1);
          refresh();
          savedState.textContent = '已重新载入';
          host.dataset.saved = '1';
          if (saved === chain) saved = Promise.resolve(true);
          return false;
        } catch {
          savedState.textContent = '保存失败，请刷新';
          return false;
        }
      } finally { if (sync || ticket !== epoch) host.inert = false; }
    };
    const chain = saved.then(write);
    saved = chain;
  }
  function change(patch, live, sync) {
    const next = { ...model, ...patch };
    for (const key of ['slot_a', 'slot_b']) if (key in patch) next[key] = slot(patch[key]);
    if (live) return preview.paint(next);
    if (!sync && JSON.stringify(next) === JSON.stringify(model)) return preview.paint(model);
    history.push(model);
    if (history.length > 80) history.shift();
    future.length = 0;
    model = next;
    if (!sync) refresh();
    save(sync);
  }
  function step(from, to) {
    if (!from.length || host.inert) return false;
    to.push(model);
    model = from.pop();
    refresh();
    save();
    return true;
  }
  active = {
    stop: preview.stop,
    keys: { undo: () => step(history, future), redo: () => step(future, history), export: exportNow, back, down: () => false },
  };
  refresh();
}
