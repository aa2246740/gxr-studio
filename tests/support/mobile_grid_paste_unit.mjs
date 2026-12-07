// 网格选择性粘贴、快捷粘贴分组解析与小批量确认跳过规则的 Node 单元测试。

import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';

registerHooks({
  resolve(spec, ctx, next) {
    try {
      return next(spec, ctx);
    } catch (err) {
      if (spec.startsWith('.') && !/\.[a-z]+$/.test(spec)) return next(`${spec}.ts`, ctx);
      throw err;
    }
  },
});

const {
  DIRECT_PASTE_MAX,
  hasSavedGroupChoice,
  mergeRememberedGroups,
  orderGroups,
  resolveGridActionTargets,
  resolveQuickPasteGroups,
  shouldSkipConfirm,
} = await import('../../mobile/src/lib/selective_paste.ts');

function memStore(initial = {}) {
  const map = new Map(Object.entries(initial));
  return { getItem: (k) => (map.has(k) ? map.get(k) : null) };
}

test('hasSavedGroupChoice 区分未保存、损坏 JSON 与有效数组', () => {
  assert.equal(hasSavedGroupChoice(memStore()), false);
  assert.equal(hasSavedGroupChoice(memStore({ 'gxr-studio.paste-groups': '{bad' })), false);
  assert.equal(hasSavedGroupChoice(memStore({ 'gxr-studio.paste-groups': '"adjust"' })), false);
  assert.equal(hasSavedGroupChoice(memStore({ 'gxr-studio.paste-groups': '["adjust"]' })), true);
  assert.equal(hasSavedGroupChoice(null), false);
});

test('resolveQuickPasteGroups 在未保存与已保存偏好下按直觉解析并兜底', () => {
  // 未保存偏好：默认带上全部非裁剪组（含边框与时间戳），排除裁剪与几何
  assert.deepEqual(
    resolveQuickPasteGroups(['stamp', 'crop', 'adjust', 'frame', 'geometry'], ['recipe', 'adjust'], false),
    ['adjust', 'frame', 'stamp'],
  );
  // 剪贴板只有裁剪/几何时回退到自身，避免无法粘贴
  assert.deepEqual(resolveQuickPasteGroups(['crop'], ['recipe', 'adjust'], false), ['crop']);

  // 已保存偏好：取交集并按六组标准顺序排列
  assert.deepEqual(
    resolveQuickPasteGroups(['recipe', 'adjust', 'frame'], ['frame', 'recipe'], true),
    ['recipe', 'frame'],
  );
  // 已保存偏好与当前剪贴板无交集（例如只改了边框）：回退到剪贴板非裁剪组
  assert.deepEqual(resolveQuickPasteGroups(['frame'], ['recipe', 'adjust'], true), ['frame']);
  assert.deepEqual(resolveQuickPasteGroups(['geometry', 'crop'], ['adjust'], true), ['geometry', 'crop']);
  assert.deepEqual(resolveQuickPasteGroups([], ['adjust'], true), []);
});

test('mergeRememberedGroups 仅覆盖剪贴板包含的组，保留未出现组的历史勾选', () => {
  const prev = ['recipe', 'adjust', 'frame', 'stamp'];
  // 纯 JPG 剪贴板只有 adjust + frame，用户取消 frame：recipe 和 stamp 仍应保留
  assert.deepEqual(
    mergeRememberedGroups(prev, ['adjust', 'frame'], ['adjust']),
    ['recipe', 'adjust', 'stamp'],
  );
  // 剪贴板含 crop，用户勾选 crop：并入并保持标准顺序
  assert.deepEqual(
    mergeRememberedGroups(['recipe', 'adjust'], ['adjust', 'crop'], ['adjust', 'crop']),
    ['recipe', 'adjust', 'crop'],
  );
  assert.deepEqual(orderGroups(['stamp', 'recipe', 'stamp', 'adjust']), ['recipe', 'adjust', 'stamp']);
});

test('shouldSkipConfirm 仅对 1..20 张且不含 geometry/crop 的粘贴跳过确认框', () => {
  assert.equal(DIRECT_PASTE_MAX, 20);
  assert.equal(shouldSkipConfirm(0, ['adjust']), false);
  assert.equal(shouldSkipConfirm(1, ['recipe', 'adjust', 'frame', 'stamp']), true);
  assert.equal(shouldSkipConfirm(20, ['adjust', 'frame']), true);
  assert.equal(shouldSkipConfirm(21, ['adjust']), false);
  assert.equal(shouldSkipConfirm(1, ['adjust', 'crop']), false);
  assert.equal(shouldSkipConfirm(1, ['geometry']), false);
});

test('resolveGridActionTargets 在多选内右键作用于整组选区，其余仅作用于当前格', () => {
  const visible = ['a', 'b', 'c', 'd'];
  const sel = new Set(['d', 'b']);
  assert.deepEqual(resolveGridActionTargets('b', true, sel, visible), ['b', 'd']);
  assert.deepEqual(resolveGridActionTargets('c', true, sel, visible), ['c']);
  assert.deepEqual(resolveGridActionTargets('b', false, sel, visible), ['b']);
  assert.deepEqual(resolveGridActionTargets('a', true, new Set(), visible), ['a']);
});
