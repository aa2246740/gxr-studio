import { api } from './api.js';
import { confirmAction, h, openModal, toastError } from './dom.js';
import { fetchAllPhotos } from './photos.js';

export const MODES = {
  dblx_avg: '双曝平均', dblx_bright: '双曝变亮', dblx_dark: '双曝变暗',
  dblx_screen: '双曝滤色', wide_diptych: '宽联画', clone_shot: '羽化分身',
};

async function create(first, second, host, close) {
  if (host.inert) return;
  host.inert = true;
  try {
    const result = await api('/api/composites', { method: 'POST', body: { source_a: first, source_b: second } });
    if (!host.isConnected) return;
    close?.();
    location.hash = '#/composite/' + result.id;
  } catch (error) {
    toastError(error, '创建双张作品失败。');
  } finally {
    host.inert = false;
  }
}

export function dualSelection(stats, ids) {
  if (stats.items !== 2 || stats.pairs || ids.size !== 2) return [];
  const [a, b] = ids;
  return [h('button', {
    type: 'button', class: 'btn', 'data-act': 'dual-create', onclick: e => create(a, b, e.currentTarget),
  }, '双张创作')];
}

export async function openSecondPhotoPicker(current) {
  const list = h('div', { class: 'dual-picks' }, '正在读取图库…');
  const close = openModal('选择第二张照片', list, { wide: true });
  try {
    const photos = await fetchAllPhotos(null, { isCurrent: () => list.isConnected });
    if (!photos) return;
    const others = photos.filter(p => p.id !== current.id);
    list.replaceChildren(...others.map(p => h('button', {
      type: 'button', 'data-pick': p.id, onclick: () => create(current.id, p.id, list, close),
    }, h('img', { src: p.thumb_url, alt: '', loading: 'lazy' }), h('span', {}, p.name))));
    if (!others.length) list.textContent = '请先在图库导入另一张照片。';
  } catch (error) {
    list.textContent = error.message;
  }
}

export function deleteComposite(id, after) {
  return confirmAction('删除这幅双张作品？两张原片都会保留。', '删除作品', async () => {
    await api('/api/composites/' + id, { method: 'DELETE' });
    after();
  });
}

export function dualFilter(count) {
  const number = h('span', { class: 'n' }, count ?? '…');
  if (count == null) api('/api/composites').then(({ composites }) => {
    number.textContent = composites.length;
  }).catch(() => { number.textContent = '—'; });
  return h('button', { class: 'it', type: 'button', 'data-filter': 'composites',
    'aria-pressed': String(count != null), onclick: () => { location.hash = '#/composites'; },
  }, '双张作品', number);
}

export async function renderComposites(root, current) {
  try {
    const { composites } = await api('/api/composites');
    if (!current()) return;
    const grid = h('section', { class: 'dual-saved', 'aria-label': '双张作品' });
    const refresh = () => renderComposites(root, current);
    for (const c of composites) {
      const names = c.sources.map(s => s.name).join(' + ');
      const missing = c.sources.some(s => s.status === 'missing');
      const warning = missing ? '原片缺失' : c.sources.some(s => s.status === 'changed') ? '原片已变更' : '';
      const link = h('a', { href: '#/composite/' + c.id },
        missing ? h('div', { class: 'dual-placeholder' }, '预览不可用') : h('img', { src: c.thumb_url, alt: '', loading: 'lazy' }),
        h('span', { class: 'tag', 'data-mode': c.dual.mode }, MODES[c.dual.mode]),
        warning && h('span', { class: 'tag warn' }, warning),
        h('strong', {}, c.title || names), c.title && h('small', {}, names));
      grid.append(h('article', { 'data-composite': c.id }, link,
        h('button', { class: 'btn sm ghost', type: 'button', onclick: () => deleteComposite(c.id, refresh) }, '删除作品')));
    }
    if (!composites.length) grid.append(h('p', {}, '在图库选中两张照片，开始双张创作。'));
    root.replaceChildren(h('div', { class: 'library' },
      h('aside', { class: 'sidebar', 'aria-label': '筛选' }, h('div', { class: 'grp' }, '图库'),
        h('a', { class: 'it', href: '#/photos' }, '返回照片'), dualFilter(composites.length)), grid));
  } catch (error) {
    if (current()) toastError(error, '无法载入作品。');
  }
  return null;
}
