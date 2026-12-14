// grid-format-badge 单元测试（Node --experimental-strip-types）：每张照片算 DNG 还是只有 JPG、半格第 2 张跟着第 1 张、
// 「两种都有」才给筛选、筛选只在这次会话里记着，以及筛选那一排的字和选中状态。

import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';

registerHooks({
  resolve(spec, ctx, next) {
    if (spec.endsWith('.css')) return { shortCircuit: true, url: 'data:text/javascript,export default ""' };
    try {
      return next(spec, ctx);
    } catch (err) {
      if (spec.startsWith('.') && !/\.[a-z]+$/.test(spec)) return next(`${spec}.ts`, ctx);
      throw err;
    }
  },
});

const F = await import('../../mobile/src/app/grid_filter.ts');

const file = {};
let n = 0;
/** kind：'pair' 配了 JPG 的 DNG，'dng' 只有 DNG，'jpg' 只有 JPG，'dip' 半格第 2 张（自己的 DNG 已经丢掉）。 */
function photo(stem, kind, over = {}) {
  n += 1;
  return {
    id: `p${n}`,
    stem,
    dng: kind === 'pair' || kind === 'dng' ? file : null,
    jpg: kind === 'dng' ? null : file,
    diptych: kind === 'dip',
    folder: '',
    captureMs: null,
    ...over,
  };
}

test('badgeKind：有 DNG 是 DNG（配不配 JPG），否则 JPG；半格第 2 张自己的角标是 JPG', () => {
  assert.equal(F.badgeKind(photo('R0000001', 'pair')), 'dng');
  assert.equal(F.badgeKind(photo('R0000002', 'dng')), 'dng');
  assert.equal(F.badgeKind(photo('R0000003', 'jpg')), 'jpg');
  assert.equal(F.badgeKind(photo('R0000004', 'dip')), 'jpg');
});

test('filterKinds：半格第 2 张跟着编号小 1 的第 1 张走；找不到第 1 张按自己的', () => {
  const first = photo('R0000010', 'pair');
  const second = photo('R0000011', 'dip');
  const lone = photo('R0000020', 'dip'); // R0000019 不在这次里
  const jpgFirst = photo('R0000030', 'jpg');
  const jpgSecond = photo('r0000031', 'dip'); // 名字大小写不同也认
  const kinds = F.filterKinds([first, second, lone, jpgFirst, jpgSecond]);
  assert.equal(kinds.get(second.id), 'dng');
  assert.equal(kinds.get(lone.id), 'jpg');
  assert.equal(kinds.get(jpgSecond.id), 'jpg');
  // 同名的第 1 张不止一张：同一个文件夹的先，再挑拍摄时间最近的（和 findFirstHalfNeighbor 一样）。
  const otherFolder = photo('R0000040', 'jpg', { folder: 'b', captureMs: 1000 });
  const sameFolderFar = photo('R0000040', 'pair', { folder: 'a', captureMs: 9000 });
  const dip = photo('R0000041', 'dip', { folder: 'a', captureMs: 1100 });
  assert.equal(F.filterKinds([otherFolder, sameFolderFar, dip]).get(dip.id), 'dng');
  // 前一张也是双联、或者没有 JPG：不是第 1 张。
  const dipBefore = photo('R0000050', 'dip');
  const dipAfter = photo('R0000051', 'dip');
  const rawOnly = photo('R0000060', 'dng');
  const afterRaw = photo('R0000061', 'dip');
  const k2 = F.filterKinds([dipBefore, dipAfter, rawOnly, afterRaw]);
  assert.equal(k2.get(dipAfter.id), 'jpg');
  assert.equal(k2.get(afterRaw.id), 'jpg');
});

test('firstHalfOf：两张的方向都读到了又不一样，就不是第 1 张；有一张还没读到方向时照旧按名字认', () => {
  const ori = (orientation) => ({ frame: { orientation } });
  const sideways = photo('R0000080', 'pair', ori(6));
  const dip = photo('R0000081', 'dip', ori(1));
  assert.equal(F.filterKinds([sideways, dip]).get(dip.id), 'jpg');
  const same = photo('R0000090', 'pair', ori(1));
  const dip2 = photo('R0000091', 'dip', ori(1));
  assert.equal(F.filterKinds([same, dip2]).get(dip2.id), 'dng');
  const unknown = photo('R0000100', 'pair', { frame: null });
  const dip3 = photo('R0000101', 'dip', ori(8));
  assert.equal(F.filterKinds([unknown, dip3]).get(dip3.id), 'dng');
  // 同名两张：方向对不上的那张跳过，挑下一张。
  const wrong = photo('R0000110', 'pair', { ...ori(3), folder: '' });
  const right = photo('R0000110', 'jpg', { ...ori(1), folder: 'x' });
  const dip4 = photo('R0000111', 'dip', ori(1));
  assert.equal(F.filterKinds([wrong, right, dip4]).get(dip4.id), 'jpg');
  assert.equal(F.firstHalfOf(dip4, new Map([['r0000110', [wrong, right]]])), right);
});

test('swipeTarget：前后一张；到头是 null；这张不在筛选里（-1）不换，不会跳到第一张', () => {
  const list = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
  assert.equal(F.swipeTarget(list, 'b', 1), 'c');
  assert.equal(F.swipeTarget(list, 'b', -1), 'a');
  assert.equal(F.swipeTarget(list, 'c', 1), null);
  assert.equal(F.swipeTarget(list, 'a', -1), null);
  assert.equal(F.swipeTarget(list, 'gone', 1), null);
  assert.equal(F.swipeTarget(list, 'gone', -1), null);
  assert.equal(F.swipeTarget([], 'a', 1), null);
});

test('isMixed / formatCounts：至少一张有 DNG、至少一张只有 JPG 才两种都有', () => {
  const counts = (list) => F.formatCounts(F.filterKinds(list));
  assert.deepEqual(counts([photo('R1', 'pair'), photo('R2', 'jpg'), photo('R3', 'dng')]), { all: 3, dng: 2, jpg: 1 });
  assert.equal(F.isMixed(counts([photo('R1', 'pair'), photo('R2', 'jpg')])), true);
  assert.equal(F.isMixed(counts([photo('R1', 'pair'), photo('R2', 'dng')])), false);
  assert.equal(F.isMixed(counts([photo('R1', 'jpg'), photo('R2', 'jpg')])), false);
  assert.equal(F.isMixed(counts([])), false);
  // 唯一只有 JPG 的是跟着 DNG 第 1 张的半格第 2 张：筛 JPG 会是空的，不算两种都有。
  assert.equal(F.isMixed(counts([photo('R0000070', 'pair'), photo('R0000071', 'dip')])), false);
});

test('formatView：按顺序筛；半格一对一起留下、一起藏；不再两种都有或换了会话就回到全部', () => {
  const a = photo('R0000100', 'pair');
  const b = photo('R0000101', 'dip');
  const c = photo('R0000102', 'jpg');
  const d = photo('R0000103', 'dng');
  const list = [a, b, c, d];
  const ids = (view) => view.visible.map((p) => p.id);
  let view = F.formatView(list, 1);
  assert.equal(view.filter, 'all');
  assert.equal(view.mixed, true);
  assert.deepEqual(view.counts, { all: 4, dng: 3, jpg: 1 });
  assert.deepEqual(ids(view), [a.id, b.id, c.id, d.id]);

  F.setFormatFilter('dng', 1);
  view = F.formatView(list, 1);
  assert.equal(view.filter, 'dng');
  assert.deepEqual(ids(view), [a.id, b.id, d.id]);
  F.setFormatFilter('jpg', 1);
  assert.deepEqual(ids(F.formatView(list, 1)), [c.id]);

  // 新加的照片让它不再两种都有（只剩有 DNG 的）：回到全部，之后再两种都有也是全部。
  assert.equal(F.formatView([a, b, d], 1).filter, 'all');
  assert.equal(F.formatView(list, 1).filter, 'all');

  // 清空换了会话：上次的筛选不带过来。
  F.setFormatFilter('dng', 1);
  assert.equal(F.formatView(list, 1).filter, 'dng');
  assert.equal(F.formatView(list, 2).filter, 'all');
});

// 放在最后：要装上 mini_dom 的 document。
test('formatBar / paintFormatBar：三个按钮带张数、选中的 .on + aria-pressed；不两种都有时整排藏起来', async () => {
  const { installDom } = await import('./mini_dom.mjs');
  installDom();
  const picked = [];
  const bar = F.formatBar((f) => picked.push(f));
  assert.equal(bar.getAttribute('role'), 'group');
  assert.equal(bar.getAttribute('aria-label'), '按格式筛选');
  assert.equal(bar.hidden, true);
  F.paintFormatBar(bar, { filter: 'dng', mixed: true, counts: { all: 438, dng: 400, jpg: 38 } });
  const chips = bar.querySelectorAll('.chip');
  assert.deepEqual(chips.map((c) => c.textContent), ['全部 438', 'DNG 400', 'JPG 38']);
  assert.deepEqual(chips.map((c) => c.getAttribute('aria-pressed')), ['false', 'true', 'false']);
  assert.deepEqual(chips.map((c) => c.classList.contains('on')), [false, true, false]);
  assert.equal(bar.hidden, false);
  chips[2].click();
  assert.deepEqual(picked, ['jpg']);
  F.paintFormatBar(bar, { filter: 'all', mixed: false, counts: { all: 3, dng: 3, jpg: 0 } });
  assert.equal(bar.hidden, true);
});

test('胶片条：这张掉出了筛选时没有高亮、不滚动；在筛选里时照常高亮、滚到它', async () => {
  const { installDom } = await import('./mini_dom.mjs');
  installDom();
  let frames = 0;
  globalThis.requestAnimationFrame = () => { frames += 1; return frames; };
  globalThis.cancelAnimationFrame = () => {};
  const { FilmstripView } = await import('../../mobile/src/app/filmstrip.ts');
  const base = Date.UTC(2026, 11, 1, 10, 0, 0);
  const list = [photo('R0000201', 'pair'), photo('R0000202', 'jpg'), photo('R0000203', 'pair')].map((p, i) => ({ ...p, captureMs: base + i * 1000, lastModified: base, status: 'ready', bitmap: null }));
  const byId = new Map(list.map((p) => [p.id, p]));
  const api = {
    photos: () => list,
    photo: (id) => byId.get(id),
    gap: () => 5,
    order: () => 'oldest',
    open: () => {},
    session: () => 7,
    book: () => ({ generationId: () => 0 }),
    lutBook: () => ({ get: () => undefined, renderToken: () => null }),
  };
  F.formatView(list, 7);
  F.setFormatFilter('dng', 7);
  const hidden = new FilmstripView(api, list[1].id); // 只有 JPG 的那张，筛到 DNG 后不在条里
  hidden.setActive(true);
  const cells = hidden.el().querySelectorAll('.cell');
  assert.equal(cells.length, 2);
  assert.equal(hidden.el().querySelectorAll('.cur').length, 0);
  assert.equal(frames, 0, 'no scroll is scheduled when the current photo is not in the strip');
  const shown = new FilmstripView(api, list[2].id);
  shown.setActive(true);
  assert.equal(shown.el().querySelectorAll('.cur').length, 1);
  assert.equal(frames, 1);
});
