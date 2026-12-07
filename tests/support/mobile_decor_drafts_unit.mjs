// 边框/时间戳默认偏好记忆（decor_pref.ts）与有界哈希编辑草稿（edit_drafts.ts）Node 单元测试。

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

const { DEFAULT_FRAME, DEFAULT_STAMP } = await import('../../mobile/src/lib/frame_spec.ts');
const {
  FRAME_PREF_KEY,
  STAMP_PREF_KEY,
  loadFramePref,
  loadStampPref,
  resetDecorPrefMemoryForTest,
  resolveInheritedFramePref,
  resolveInheritedStampPref,
  saveFramePrefPatch,
  saveStampPrefPatch,
} = await import('../../mobile/src/lib/decor_pref.ts');
const {
  EDIT_DRAFTS_KEY,
  MAX_DRAFTS,
  applyDraftToPhoto,
  buildDraftEntry,
  draftKeyOf,
  findRestorablePhotos,
  removePhotoDrafts,
  restorePhotoDrafts,
  syncPhotoDrafts,
} = await import('../../mobile/src/lib/edit_drafts.ts');

function mockStorage({ throwOnSet = false } = {}) {
  const m = new Map();
  return {
    _map: m,
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => {
      if (throwOnSet) throw new Error('QuotaExceededError');
      m.set(k, String(v));
    },
    removeItem: (k) => m.delete(k),
    clear: () => m.clear(),
  };
}

function makePhoto(over = {}) {
  return {
    stem: 'R0008801',
    jpg: { size: 123456, lastModified: 1730000001000 },
    dng: null,
    diptych: false,
    status: 'ready',
    rev: 0,
    choice: null,
    recipeOff: false,
    levels: new Map(),
    memory: new Map(),
    lut: null,
    knobs: {
      exposure_ev: 0,
      contrast: 0,
      highlight: 0,
      shadow: 0,
      black_point: 0,
      warm: 0,
      tint: 0,
      saturation: 0,
      vibrance: 0,
      vignette: 0,
    },
    curve: null,
    geometry: { straighten: 0 },
    crop: null,
    border: { ...DEFAULT_FRAME },
    stamp: { ...DEFAULT_STAMP },
    ...over,
  };
}

test('decor_pref: 仅记录显式改动的边框字段，常规色与奶油底样式隔离，film/instant 画幅隔离', () => {
  const s = mockStorage();
  globalThis.localStorage = s;
  resetDecorPrefMemoryForTest();

  saveFramePrefPatch('gallery', { color: 'black', weight: 'thick', output_ratio: '1:1', text: 'HELLO' });
  saveFramePrefPatch('leica', { show_params: false, show_date: false, model: false });
  saveFramePrefPatch('film', { fmt: '120', table: 'black' });
  saveFramePrefPatch('instant', { fmt: 'instax_wide' });

  const pref = loadFramePref();
  assert.deepEqual(pref, {
    color: 'black',
    weight: 'thick',
    output_ratio: '1:1',
    show_params: false,
    show_date: false,
    model: false,
    fmt_film: '120',
    table: 'black',
    fmt_instant: 'instax_wide',
  });
  assert.equal('text' in JSON.parse(s.getItem(FRAME_PREF_KEY)), false);

  // 未加边框首次切入 gallery：继承 color/weight/output_ratio
  assert.deepEqual(resolveInheritedFramePref({ ...DEFAULT_FRAME }, 'gallery', pref), {
    color: 'black',
    weight: 'thick',
    output_ratio: '1:1',
  });
  // 切入 slide_mount / thin_keyline：不被常规 black 覆写，维持默认 cream
  assert.deepEqual(resolveInheritedFramePref({ ...DEFAULT_FRAME }, 'slide_mount', pref), {
    output_ratio: '1:1',
  });
  // 在 slide_mount 上显式选 white 后单独记住 cream_color，不覆盖常规 color
  saveFramePrefPatch('slide_mount', { color: 'white' });
  const pref2 = loadFramePref();
  assert.equal(pref2.color, 'black');
  assert.equal(pref2.cream_color, 'white');
  assert.deepEqual(resolveInheritedFramePref({ ...DEFAULT_FRAME }, 'thin_keyline', pref2), {
    color: 'white',
    output_ratio: '1:1',
  });
  // 从展廊黑边切回 none（残留 color: 'black'）后再选 slide_mount / thin_keyline：不被残留颜色挡住 cream_color
  assert.deepEqual(
    resolveInheritedFramePref({ ...DEFAULT_FRAME, style: 'none', color: 'black' }, 'slide_mount', pref2),
    { color: 'white', output_ratio: '1:1' },
  );
  // 常规样式保留残留非默认颜色（不被 pref.color 覆盖），且 weight 残留非默认时同样不覆盖
  assert.deepEqual(
    resolveInheritedFramePref({ ...DEFAULT_FRAME, style: 'none', color: 'cream', weight: 'thin' }, 'gallery', pref2),
    { output_ratio: '1:1' },
  );
  // film 与 instant 各自继承对应画幅
  assert.equal(resolveInheritedFramePref({ ...DEFAULT_FRAME }, 'film', pref2).fmt, '120');
  assert.equal(resolveInheritedFramePref({ ...DEFAULT_FRAME }, 'instant', pref2).fmt, 'instax_wide');
  // 已加边框之间切样式不覆写
  assert.equal(resolveInheritedFramePref({ ...DEFAULT_FRAME, style: 'gallery' }, 'leica', pref2), null);
  // 隐私模式抛错回退到内存
  globalThis.localStorage = mockStorage({ throwOnSet: true });
  resetDecorPrefMemoryForTest();
  saveFramePrefPatch('gallery', { color: 'cream' });
  assert.deepEqual(loadFramePref(), { color: 'cream' });
});

test('decor_pref: 时间戳偏好排除 text/date_override，首次开启继承且尊重本次 patch 与非拍立得 placement', () => {
  const s = mockStorage();
  globalThis.localStorage = s;
  resetDecorPrefMemoryForTest();

  saveStampPrefPatch({
    enabled: true,
    font: 'typewriter',
    color: 'white',
    size: 'large',
    corner: 'bl',
    date_format: 'yyyy.mm.dd',
    show_time: true,
    glow: false,
    placement: 'border',
    text: 'SECRET',
    date_override: '2026-01-01',
  });
  const saved = JSON.parse(s.getItem(STAMP_PREF_KEY));
  assert.equal('text' in saved, false);
  assert.equal('date_override' in saved, false);
  assert.equal('enabled' in saved, false);

  const pref = loadStampPref();
  // 非拍立得边框不继承 placement: 'border'；显式 color: 'red' 优先生效
  const inherited = resolveInheritedStampPref({ ...DEFAULT_STAMP }, { enabled: true, color: 'red' }, pref, 'gallery');
  assert.deepEqual(inherited, {
    date_format: 'yyyy.mm.dd',
    show_time: true,
    font: 'typewriter',
    size: 'large',
    corner: 'bl',
    glow: false,
  });
  // 拍立得边框继承 placement: 'border'
  const instantInh = resolveInheritedStampPref({ ...DEFAULT_STAMP }, { enabled: true }, pref, 'instant');
  assert.equal(instantInh.placement, 'border');
  // 已经开启时不继承
  assert.equal(resolveInheritedStampPref({ ...DEFAULT_STAMP, enabled: true }, { color: 'yellow' }, pref, 'instant'), null);
});

test('edit_drafts: 哈希键不含明文文件名，未改动重刷不误删旧草稿，重置与清空会删除，且严格受 LRU 上限约束', () => {
  const s = mockStorage();
  const touched = new Set();
  const p1 = makePhoto({
    rev: 1,
    knobs: { ...makePhoto().knobs, exposure_ev: 1.2 },
    border: { ...DEFAULT_FRAME, style: 'gallery', color: 'black' },
    stamp: { ...DEFAULT_STAMP, enabled: true, corner: 'tl' },
  });
  const key1 = draftKeyOf(p1);
  assert.ok(key1 && !key1.includes('8801'));
  syncPhotoDrafts([p1], touched, 1000, s);
  const raw = s.getItem(EDIT_DRAFTS_KEY);
  assert.ok(raw && !raw.toLowerCase().includes('r0008801'));

  // 模拟页面重载：新会话 touched 为空、p1Reload rev=0；若用户未点恢复再次重载，syncPhotoDrafts 不得删掉旧草稿
  const nextTouched = new Set();
  const p1Reload = makePhoto({ rev: 0 });
  syncPhotoDrafts([p1Reload], nextTouched, 2000, s);
  assert.equal(findRestorablePhotos([p1Reload], nextTouched, s).length, 1);

  // 同名但文件大小不同不命中
  const diffSize = makePhoto({ jpg: { size: 999999, lastModified: 1730000001000 } });
  assert.equal(findRestorablePhotos([diffSize], nextTouched, s).length, 0);

  // 恢复后 rev 变为 1，参数完整还原
  assert.equal(restorePhotoDrafts([p1Reload], nextTouched, s), 1);
  assert.equal(p1Reload.rev, 1);
  assert.equal(p1Reload.knobs.exposure_ev, 1.2);
  assert.equal(p1Reload.border.color, 'black');
  assert.equal(p1Reload.stamp.corner, 'tl');
  assert.equal(findRestorablePhotos([p1Reload], nextTouched, s).length, 0);

  // 重置回默认后同步会删除草稿
  p1Reload.knobs.exposure_ev = 0;
  p1Reload.border = { ...DEFAULT_FRAME };
  p1Reload.stamp = { ...DEFAULT_STAMP };
  p1Reload.rev += 1;
  syncPhotoDrafts([p1Reload], nextTouched, 3000, s);
  assert.equal(s.getItem(EDIT_DRAFTS_KEY), null);

  // JPG-only 拒绝应用 RAW choice，非法 unit 被过滤，合法 DNG 可恢复
  const jpgTarget = makePhoto({ rev: 0, dng: null });
  const rawEntry = { v: 1, at: 10, choice: { unit: 'l08firm', id: 'positive' }, recipeOff: true, knobs: { contrast: 15 } };
  assert.equal(applyDraftToPhoto(jpgTarget, rawEntry), true);
  assert.equal(jpgTarget.choice, null);
  assert.equal(jpgTarget.recipeOff, false);
  assert.equal(jpgTarget.knobs.contrast, 15);
  const badUnitDng = makePhoto({ rev: 0, dng: { size: 500, lastModified: 1 } });
  assert.equal(applyDraftToPhoto(badUnitDng, { v: 1, at: 10, choice: { unit: 'invalid', id: 'positive' } }), false);
  assert.equal(applyDraftToPhoto(badUnitDng, { v: 1, at: 10, choice: { unit: 'l08firm', id: 'positive' } }), true);
  assert.deepEqual(badUnitDng.choice, { unit: 'l08firm', id: 'positive' });

  // 显式 removePhotoDrafts 删除指定条目
  const pKeep = makePhoto({ stem: 'R0008802', rev: 1, knobs: { ...makePhoto().knobs, warm: 8 } });
  const pDrop = makePhoto({ stem: 'R0008803', rev: 1, knobs: { ...makePhoto().knobs, warm: -8 } });
  syncPhotoDrafts([pKeep, pDrop], new Set(), 4000, s);
  removePhotoDrafts([pDrop], s);
  assert.equal(findRestorablePhotos([makePhoto({ stem: 'R0008802' })], new Set(), s).length, 1);
  assert.equal(findRestorablePhotos([makePhoto({ stem: 'R0008803' })], new Set(), s).length, 0);

  // 同键（同 stem / size / mtime）两张照片：一张有编辑、一张已重置，无论遍历顺序如何都保留有编辑的草稿
  const sDup1 = mockStorage();
  const sDup2 = mockStorage();
  const dupEdited = makePhoto({ stem: 'R0008810', rev: 1, knobs: { ...makePhoto().knobs, exposure_ev: 1.5 } });
  const dupReset = makePhoto({ stem: 'R0008810', rev: 2 });
  syncPhotoDrafts([dupEdited, dupReset], new Set(), 5000, sDup1);
  syncPhotoDrafts([dupReset, dupEdited], new Set(), 5000, sDup2);
  const dupKey = draftKeyOf(dupEdited);
  assert.equal(JSON.parse(sDup1.getItem(EDIT_DRAFTS_KEY))[dupKey].knobs.exposure_ev, 1.5);
  assert.equal(JSON.parse(sDup2.getItem(EDIT_DRAFTS_KEY))[dupKey].knobs.exposure_ev, 1.5);
  // 两张都重置回默认时才删除草稿
  syncPhotoDrafts([makePhoto({ stem: 'R0008810', rev: 3 }), dupReset], new Set(), 5100, sDup1);
  assert.equal(sDup1.getItem(EDIT_DRAFTS_KEY), null);

  // 超过 MAX_DRAFTS 时淘汰最旧条目
  const sBig = mockStorage();
  const many = [];
  for (let i = 0; i < MAX_DRAFTS + 12; i += 1) {
    const p = makePhoto({
      stem: `R001${String(i).padStart(4, '0')}`,
      jpg: { size: 1000 + i, lastModified: 1730000000000 + i },
      rev: 1,
      knobs: { ...makePhoto().knobs, exposure_ev: 0.5 },
    });
    many.push(p);
    syncPhotoDrafts([p], new Set(), 10_000 + i, sBig);
  }
  const stored = JSON.parse(sBig.getItem(EDIT_DRAFTS_KEY));
  assert.equal(Object.keys(stored).length, MAX_DRAFTS);
  assert.equal(draftKeyOf(many[0]) in stored, false);
  assert.equal(draftKeyOf(many[many.length - 1]) in stored, true);
  assert.equal(buildDraftEntry(makePhoto()), null);
});
