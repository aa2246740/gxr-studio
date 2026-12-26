// 持久化 LUT 库与照片编辑共用列表，所有名称都用文本节点显示。
import { api } from './api.js';
import { emit } from './state.js';
import { h, toast, toastError, openModal, confirmAction } from './dom.js';
import { busyButton, optimistic } from './busy.js';
import { photoUnit } from './lut_choices.js';

const DISPLAY_SPACES = new Set(['srgb', 'rec709', 'gamma24']);

let library = { luts: [], groups: [] };
let loaded = false;
const drafts = new Map();
let filter = '';
let starred = false;

export async function loadLutLibrary() {
  library = await api('/api/luts');
  loaded = true;
  return library;
}

export function librarySection({ select, onImport, selected, redraw, busy = false }) {
  const groupOptions = [['', '全部'], ['ungrouped', '未分组'], ...library.groups.map((g) => [g.id, g.name])];
  const groupSelect = h('select', { 'aria-label': '分组', onchange: (e) => { filter = e.target.value; redraw(); } },
    groupOptions.map(([value, text]) => h('option', { value, selected: filter === value }, text)));
  const section = h('section', { class: 'lut-card', dataset: { udCheck: 'lut-library' } },
    h('div', { class: 'recipe-head' }, h('h3', {}, 'LUT 库'), h('span', { class: 'grow' }),
      h('button', { class: 'btn primary', type: 'button', onclick: onImport }, '导入 LUT')),
    h('div', { class: 'field-row lut-tools' }, groupSelect,
      h('label', {}, h('input', { type: 'checkbox', checked: starred, onchange: (e) => { starred = e.target.checked; redraw(); } }), '已标星'),
      h('button', { class: 'btn', type: 'button', onclick: () => newGroup(redraw) }, '新建分组'),
      filter && filter !== 'ungrouped' ? h('button', { class: 'btn', type: 'button', onclick: () => renameGroup(redraw) }, '重命名') : null,
      filter && filter !== 'ungrouped' ? h('button', { class: 'btn', type: 'button', onclick: () => removeGroup(redraw) }, '删除分组') : null,
      filter ? h('button', { class: 'btn', type: 'button', onclick: (e) => busyButton(e.currentTarget, exportGroup, { busyText: '正在导出…' }) }, h('span', {}, '导出分组')) : null));
  const rows = library.luts.filter((l) => (!starred || l.starred) && (!filter || l.group === (filter === 'ungrouped' ? null : filter)));
  if (!rows.length) section.append(h('p', { class: 'small dim' }, !loaded ? '正在读取…' : library.luts.length ? '没有符合条件的 LUT' : '还没有 LUT'));
  for (const lut of rows) {
    const group = library.groups.find((g) => g.id === lut.group)?.name || '未分组';
    const row = h('div', { class: 'lut-library-row' },
      h('button', { class: 'btn lut-library-name', type: 'button', 'aria-pressed': String(selected === lut.cube_id), onclick: () => select(lut) }, lut.name),
      h('span', { class: 'small dim lut-group-name' }, group),
      lut.technical ? h('span', { class: 'tag' }, '转换 LUT') : null,
      starButton(lut, redraw),
      h('button', { class: 'btn sm', type: 'button', onclick: () => renameLut(lut, redraw) }, '重命名'),
      h('button', { class: 'btn sm', type: 'button', onclick: (e) => busyButton(e.currentTarget, () => exportLut(lut)) }, h('span', {}, '导出')),
      h('button', { class: 'btn sm', type: 'button', onclick: () => removeLut(lut, redraw) }, '删除'));
    section.append(row);
  }
  if (busy) for (const control of section.querySelectorAll('button,input,select')) control.disabled = true;
  return section;
}

async function change(id, body, redraw) {
  try {
    const result = await api(`/api/luts/${id}`, { method: 'PATCH', body });
    emit('luts-changed'); // 显卡预览的 LUT 表作废（gpu_stage.js）
    await loadLutLibrary();
    redraw(result);
  } catch (e) { toastError(e, '没有改好这个 LUT。请重试。'); }
}

async function newGroup(redraw) {
  const name = window.prompt('分组名称');
  if (name === null) return;
  try {
    const group = await api('/api/lut-groups', { method: 'POST', body: { name } });
    filter = group.id;
    await loadLutLibrary();
    redraw();
  } catch (e) { toastError(e, '没有建好分组。请重试。'); }
}

async function renameGroup(redraw) {
  const group = library.groups.find((g) => g.id === filter);
  const name = window.prompt('分组名称', group.name);
  if (name === null) return;
  try {
    await api(`/api/lut-groups/${group.id}`, { method: 'PATCH', body: { name } });
    await loadLutLibrary();
    redraw();
  } catch (e) { toastError(e, '没有改好分组名称。请重试。'); }
}

function removeGroup(redraw) {
  const group = library.groups.find((g) => g.id === filter);
  confirmAction(`删除「${group.name}」？`, '删除', async () => {
    await api(`/api/lut-groups/${group.id}`, { method: 'DELETE' });
    filter = '';
    await loadLutLibrary();
    redraw();
  });
}

function renameLut(lut, redraw) {
  const name = window.prompt('名称', lut.name);
  if (name !== null) change(lut.cube_id, { name }, redraw);
}

function removeLut(lut, redraw) {
  confirmAction(`删除「${lut.name}」？`, '删除', async () => {
    await api(`/api/luts/${lut.cube_id}`, { method: 'DELETE' });
    emit('luts-changed');
    drafts.delete(lut.cube_id);
    await loadLutLibrary();
    redraw({ deleted: lut.cube_id });
  });
}

function exportReceipt(exports) {
  const body = h('div', { class: 'lut-export-receipt' }, h('div', {}, '导出到'), exports.map((r) => h('p', { class: 'small' }, r.path)));
  openModal(`已导出 ${exports.length} 个 LUT`, body);
}

async function exportLut(lut) {
  try { exportReceipt([await api(`/api/luts/${lut.cube_id}/export`, { method: 'POST' })]); }
  catch (e) { toastError(e, '没有导出这个 LUT。请重试。'); }
}

async function exportGroup() {
  try { exportReceipt((await api('/api/lut-groups/export', { method: 'POST', body: { group: filter === 'ungrouped' ? null : filter } })).exports); }
  catch (e) { toastError(e, '没有导出这一组 LUT。请重试。'); }
}

// 标星：点了立刻变（乐观更新），后台再存；没存上就变回去并提示
function starButton(lut, redraw) {
  const btn = h('button', { class: 'btn sm', type: 'button' });
  const paint = (on) => {
    btn.setAttribute('aria-pressed', String(on));
    btn.setAttribute('aria-label', on ? '取消标星' : '标星');
    btn.textContent = on ? '已标星' : '标星';
  };
  paint(!!lut.starred);
  btn.addEventListener('click', () => {
    if (btn.dataset.busy === '1') return;
    const was = !!lut.starred;
    btn.dataset.busy = '1';
    optimistic({
      apply: () => { lut.starred = !was; paint(!was); },
      commit: async () => {
        await api(`/api/luts/${lut.cube_id}`, { method: 'PATCH', body: { starred: !was } });
        emit('luts-changed');
        await loadLutLibrary();
        if (starred) redraw();       // 只看已标星时，取消标星的这一行要拿掉
      },
      rollback: () => { lut.starred = was; paint(was); },
      onError: (e) => toastError(e, '没有存下标星。请重试。'),
    }).finally(() => { btn.dataset.busy = ''; });
  });
  return btn;
}

export function attributionFields(lut, onSaved) {
  const inputs = {};
  const draft = drafts.get(lut.cube_id) || { group: lut.group || '', source: lut.source || '', author: lut.author || '', license: lut.license || '' };
  if (draft.group && !library.groups.some((g) => g.id === draft.group)) draft.group = lut.group || '';
  const form = h('form', { class: 'lut-attribution', dataset: { udCheck: 'lut-attribution' } });
  const group = h('select', { 'aria-label': 'LUT 分组', onchange: (e) => { draft.group = e.target.value; drafts.set(lut.cube_id, draft); } }, [['', '未分组'], ...library.groups.map((g) => [g.id, g.name])]
    .map(([value, text]) => h('option', { value, selected: value === draft.group }, text)));
  form.append(h('label', { class: 'field' }, h('span', {}, '分组'), group));
  for (const [key, text] of [['source', '来源'], ['author', '作者'], ['license', '许可']]) {
    inputs[key] = h('textarea', { value: draft[key], rows: 2, maxLength: 8192, 'aria-label': text,
      oninput: (e) => { draft[key] = e.target.value; drafts.set(lut.cube_id, draft); } });
    form.append(h('label', { class: 'field' }, h('span', {}, text), inputs[key]));
  }
  const button = h('button', { class: 'btn', type: 'submit' }, '保存 LUT 信息');
  form.append(button);
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    button.disabled = true;
    await change(lut.cube_id, { group: group.value || null, ...Object.fromEntries(Object.entries(inputs).map(([k, el]) => [k, el.value])) }, (item) => {
      drafts.delete(lut.cube_id);
      toast('LUT 信息已保存', 'ok');
      onSaved(item);
    });
    button.disabled = false;
  });
  return form;
}

export function photoLutField(view, { beginChange, persist, endChange, schedulePreview }) {
  let latest = library;
  const is28Raw = photoUnit(view.photo) === 'qlaunch' && !!(view.ed?.caps?.raw ?? view.photo.has_raw);
  const bridgeInput = h('input', {
    type: 'checkbox',
    checked: !!view.ed.lutGr4Bridge,
    disabled: true,
    onchange: () => {
      beginChange(view);
      view.ed.lutGr4Bridge = bridgeInput.checked;
      persist(view, { lut_gr4_bridge: view.ed.lutGr4Bridge }).then(() => endChange(view));
      schedulePreview(view, { full: true });
    },
  });
  const bridgeRow = h('div', { class: 'lut-gr4-bridge', hidden: true, dataset: { role: 'lut-gr4-bridge' } },
    h('label', { class: 'small' }, bridgeInput, ' GR IV 实测校正（试验）'),
    h('p', { class: 'small dim' }, '试验选项，仅作用于 28mm Log LUT，使场景色更接近 GR IV（4200–5200 K 全量，向两侧渐退，3600 K 以下关闭）。'));
  function syncBridge(list) {
    const cur = list.luts.find((l) => l.cube_id === (view.ed.lut || ''));
    const show = is28Raw && !!cur && !!cur.input_space && !DISPLAY_SPACES.has(cur.input_space);
    bridgeRow.hidden = !show;
    bridgeInput.disabled = !show;
    bridgeInput.checked = !!view.ed.lutGr4Bridge;
  }
  const select = h('select', { 'aria-label': 'LUT', onchange: () => {
    beginChange(view);
    view.ed.lut = select.value || null;
    const patch = { lut: view.ed.lut };
    if (!view.ed.lut && view.ed.lutGr4Bridge) {
      view.ed.lutGr4Bridge = false;
      patch.lut_gr4_bridge = false;
    }
    syncBridge(latest);
    persist(view, patch).then(() => endChange(view));
    schedulePreview(view, { full: true });
  } });
  const field = h('div', { class: 'field', dataset: { udCheck: 'photo-lut' } },
    h('label', {}, h('span', {}, 'LUT'), select),
    bridgeRow);
  function fill(list) {
    latest = list;
    const current = view.ed.lut || '';
    select.replaceChildren(h('option', { value: '', selected: !current }, '无'), ...list.luts.map((l) => h('option', {
      value: l.cube_id, selected: l.cube_id === current, disabled: !l.input_space || (!view.photo.has_raw && !DISPLAY_SPACES.has(l.input_space)),
    }, l.input_space ? l.name : `${l.name} · 请选择输入色彩空间`)));
    if (current && !list.luts.some((l) => l.cube_id === current)) select.append(h('option', { value: current, selected: true }, 'LUT 已删除'));
    syncBridge(list);
  }
  fill(library);
  loadLutLibrary().then((list) => { if (field.isConnected) fill(list); }).catch((e) => toastError(e, '无法读取 LUT 库。请重试。'));
  return field;
}
