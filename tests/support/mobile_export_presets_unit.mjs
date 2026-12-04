// UX #8（出片样式 / Export Presets，安全导出层覆盖版）纯逻辑单元测试。
// Node 直接跑 TypeScript，全是合成数据，不触碰真实照片、DOM 或 WASM。

import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';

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

const presets = await import('../../mobile/src/lib/export_presets.ts');
const req = await import('../../mobile/src/lib/export_request.ts');
const { DEFAULT_FRAME, DEFAULT_STAMP, normalizeFrame } = await import('../../mobile/src/lib/frame_spec.ts');
const { ExportQueueState } = await import('../../mobile/src/app/export_queue.ts');
const { buildBatchItems, prepareExportLaunch, singleHalfRequestPhoto } = await import('../../mobile/src/app/export_request_prep.ts');
const { estimatePeak } = await import('../../mobile/src/app/export_budget.ts');

const ZERO = {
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
};

function makeMemoryLocalStorage(opts = {}) {
  const map = new Map();
  return {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    key(i) {
      return [...map.keys()][i] ?? null;
    },
    getItem(k) {
      if (opts.throwGet) throw new Error('SecurityError: getItem blocked');
      return map.has(k) ? map.get(k) : null;
    },
    setItem(k, v) {
      if (opts.throwSet) throw new Error('QuotaExceededError: setItem blocked');
      map.set(String(k), String(v));
    },
    removeItem(k) {
      if (opts.throwSet) throw new Error('QuotaExceededError: removeItem blocked');
      map.delete(String(k));
    },
    _map: map,
  };
}

function withLocalStorage(storageOrGetter, fn) {
  const desc = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  if (typeof storageOrGetter === 'function') {
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, get: storageOrGetter });
  } else {
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: storageOrGetter, writable: true });
  }
  presets.resetPresetMemoryStorage();
  try {
    return fn();
  } finally {
    if (desc) Object.defineProperty(globalThis, 'localStorage', desc);
    else delete globalThis.localStorage;
    presets.resetPresetMemoryStorage();
  }
}

function sampleReqPhoto(over = {}) {
  return {
    stem: 'R0008001',
    dngName: 'R0008001.DNG',
    jpgName: 'R0008001.JPG',
    lens: 'RICOH A12 50mm F2.5 MACRO',
    iso: 400,
    choice: { id: 'builtin:3', unit: 'jlaunch' },
    levels: new Map([['builtin:3', { contrast: 1 }]]),
    memory: new Map([['builtin:4', {}]]),
    knobs: { ...ZERO, exposure_ev: 0.6, contrast: 12 },
    curve: { rgb: [[0, 0], [0.5, 0.55], [1, 1]], r: [[0, 0], [1, 1]], g: [[0, 0], [1, 1]], b: [[0, 0], [1, 1]] },
    lut: { id: 'lut-demo', name: 'Demo', size: 17, strength: 80 },
    lutInputSpace: 'srgb',
    geometry: { straighten: 1.5 },
    crop: { preset: '16:9', rect: [0.1, 0.15, 0.7, 0.65], angle_deg: 0 },
    border: normalizeFrame({ style: 'leica', color: 'black', weight: 'thick', output_ratio: 'original' }),
    stamp: {
      ...DEFAULT_STAMP,
      enabled: true,
      content: 'date',
      date_format: 'yyyy.mm.dd',
      show_time: true,
      date_override: '2020-01-02',
      text: 'NEVER_FREEZE_ME',
      font: 'typewriter',
      color: 'white',
      size: 'large',
      corner: 'tl',
      glow: false,
      placement: 'border',
    },
    sourceModified: Date.UTC(2026, 9, 10, 8, 30, 0),
    ...over,
  };
}

test('built-in starter presets match specification and default active preset is null', () => {
  withLocalStorage(makeMemoryLocalStorage(), () => {
    assert.equal(presets.getActiveExportPresetId(), null);
    assert.equal(presets.getActiveExportPreset(), null);
    assert.equal(presets.presetFingerprint(null), 'default');
    assert.equal(presets.activePresetDisplayName(null), '按照片当前设置');

    const all = presets.listExportPresets();
    assert.equal(all.length, 3);
    assert.equal(all[0].name, '小红书 · 3:4 · 白边');
    assert.equal(all[0].border.style, 'gallery');
    assert.equal(all[0].border.color, 'white');
    assert.equal(all[0].border.output_ratio, '3:4');
    assert.equal(all[0].stamp.enabled, false);
    assert.equal(all[0].size, 2048);
    assert.equal(all[0].quality, 92);

    assert.equal(all[1].name, '朋友圈 · 原比例 · 无边框');
    assert.equal(all[1].border.style, 'none');
    assert.equal(all[1].border.output_ratio, 'original');
    assert.equal(all[1].stamp.enabled, false);
    assert.equal(all[1].size, 2048);
    assert.equal(all[1].quality, 90);

    assert.equal(all[2].name, '存档 · 原尺寸 · 最高品质');
    assert.equal(all[2].border.style, 'none');
    assert.equal(all[2].border.output_ratio, 'original');
    assert.equal(all[2].stamp.enabled, false);
    assert.equal(all[2].size, 'original');
    assert.equal(all[2].quality, 98);
  });
});

test('CRUD persistence, validation, 12-preset cap, built-in protection, and delete-active fallback', () => {
  const storage = makeMemoryLocalStorage();
  withLocalStorage(storage, () => {
    let notified = 0;
    const unwatch = presets.watchExportPreset(() => {
      notified += 1;
    });

    assert.equal(presets.validatePresetName('   ').ok, false);
    assert.equal(presets.validatePresetName('123456789012345678901').ok, false);
    assert.deepEqual(presets.validatePresetName('  胶片\n白边  '), { ok: true, name: '胶片白边' });

    const created = presets.createUserExportPreset({
      name: '  日常小红书  ',
      border: normalizeFrame({ style: 'gallery', output_ratio: '4:5', color: 'white' }),
      stamp: { ...DEFAULT_STAMP, enabled: true, date_format: 'yyyy.mm.dd', show_time: true, date_override: '1999-12-31', text: 'CUSTOM' },
      size: 2048,
      quality: 92,
    });
    assert.equal(created.ok, true);
    assert.equal(created.preset.name, '日常小红书');
    assert.equal(presets.getActiveExportPresetId(), created.preset.id);
    assert.equal(storage._map.get(presets.EXPORT_PRESET_ACTIVE_KEY), created.preset.id);
    assert.ok(storage._map.has(presets.EXPORT_PRESETS_KEY));
    assert.equal(notified, 1);

    // Built-in cannot be renamed or deleted
    const builtinId = presets.BUILTIN_EXPORT_PRESETS[0].id;
    assert.equal(presets.renameUserExportPreset(builtinId, '改名').ok, false);
    assert.equal(presets.deleteUserExportPreset(builtinId).ok, false);

    // Rename user preset
    const renamed = presets.renameUserExportPreset(created.preset.id, '街拍 4:5');
    assert.equal(renamed.ok, true);
    assert.equal(renamed.preset.name, '街拍 4:5');
    assert.equal(presets.getActiveExportPreset()?.name, '街拍 4:5');

    // Fill to max 12 user presets; 13th must fail cleanly
    for (let i = 2; i <= presets.MAX_USER_EXPORT_PRESETS; i += 1) {
      const r = presets.createUserExportPreset({
        name: `样式${i}`,
        border: DEFAULT_FRAME,
        stamp: DEFAULT_STAMP,
        size: 'large',
        quality: 'high',
      });
      assert.equal(r.ok, true);
    }
    assert.equal(presets.loadUserExportPresets().length, 12);
    const over = presets.createUserExportPreset({
      name: '第13个',
      border: DEFAULT_FRAME,
      stamp: DEFAULT_STAMP,
      size: 'large',
      quality: 'high',
    });
    assert.equal(over.ok, false);

    // Deleting active preset resets active back to null
    const curId = presets.getActiveExportPresetId();
    assert.ok(curId);
    const delActive = presets.deleteUserExportPreset(curId);
    assert.deepEqual(delActive, { ok: true, wasActive: true });
    assert.equal(presets.getActiveExportPresetId(), null);
    assert.equal(presets.getActiveExportPreset(), null);

    // Deleting inactive preset preserves currently selected built-in preset
    presets.setActiveExportPresetId(builtinId);
    const delInactive = presets.deleteUserExportPreset(created.preset.id);
    assert.deepEqual(delInactive, { ok: true, wasActive: false });
    assert.equal(presets.getActiveExportPresetId(), builtinId);

    unwatch();
  });
});

test('privacy mode fallback when localStorage getter, getItem, or setItem throws', () => {
  // 1. Getter throws SecurityError
  withLocalStorage(() => {
    throw new Error('SecurityError: storage denied');
  }, () => {
    assert.equal(presets.getActiveExportPresetId(), null);
    const r = presets.createUserExportPreset({
      name: '隐私模式样式',
      border: normalizeFrame({ style: 'leica' }),
      stamp: DEFAULT_STAMP,
      size: 1600,
      quality: 88,
    });
    assert.equal(r.ok, true);
    assert.equal(presets.getActiveExportPreset()?.name, '隐私模式样式');
    assert.equal(presets.deleteUserExportPreset(r.preset.id).ok, true);
    assert.equal(presets.getActiveExportPresetId(), null);
  });

  // 2. setItem / removeItem throws QuotaExceededError
  withLocalStorage(makeMemoryLocalStorage({ throwSet: true }), () => {
    const r = presets.createUserExportPreset({
      name: '配额满样式',
      border: DEFAULT_FRAME,
      stamp: DEFAULT_STAMP,
      size: 'medium',
      quality: 'medium',
    });
    assert.equal(r.ok, true);
    assert.equal(presets.getActiveExportPreset()?.name, '配额满样式');
    presets.setActiveExportPresetId(null);
    assert.equal(presets.getActiveExportPresetId(), null);
  });

  // 3. getItem throws
  withLocalStorage(makeMemoryLocalStorage({ throwGet: true }), () => {
    assert.deepEqual(presets.loadUserExportPresets(), []);
    assert.equal(presets.getActiveExportPresetId(), null);
  });
});

test('resolvePresetForPhoto only overrides export layer and never mutates crop, geometry, recipe, or EXIF date', () => {
  const basePhoto = sampleReqPhoto();
  const basePhotoSnap = JSON.stringify({
    crop: basePhoto.crop,
    geometry: basePhoto.geometry,
    choice: basePhoto.choice,
    knobs: basePhoto.knobs,
    curve: basePhoto.curve,
    lut: basePhoto.lut,
    border: basePhoto.border,
    stamp: basePhoto.stamp,
  });
  const baseOpts = { size: 'large', quality: 'high', hdr: true, halfframe: 'diptych' };

  // null preset -> exact passthrough
  const pass = presets.resolvePresetForPhoto(basePhoto, null, baseOpts);
  assert.equal(pass.photo, basePhoto);
  assert.equal(pass.options, baseOpts);
  assert.equal(pass.warning, null);

  // Built-in XHS 3:4 gallery preset
  const xhs = presets.BUILTIN_EXPORT_PRESETS[0];
  const res = presets.resolvePresetForPhoto(basePhoto, xhs, baseOpts);
  assert.notEqual(res.photo, basePhoto);
  // Export layer overridden
  assert.equal(res.photo.border?.style, 'gallery');
  assert.equal(res.photo.border?.output_ratio, '3:4');
  assert.equal(res.photo.stamp?.enabled, false);
  assert.equal(res.options.size, 2048);
  assert.equal(res.options.quality, 92);
  // hdr & halfframe preserved from baseOptions
  assert.equal(res.options.hdr, true);
  assert.equal(res.options.halfframe, 'diptych');
  // Photo edits 100% preserved
  assert.deepEqual(res.photo.crop, basePhoto.crop);
  assert.deepEqual(res.photo.geometry, basePhoto.geometry);
  assert.deepEqual(res.photo.choice, basePhoto.choice);
  assert.deepEqual([...res.photo.levels.entries()], [...basePhoto.levels.entries()]);
  assert.deepEqual([...res.photo.memory.entries()], [...basePhoto.memory.entries()]);
  assert.deepEqual(res.photo.knobs, basePhoto.knobs);
  assert.deepEqual(res.photo.curve, basePhoto.curve);
  assert.deepEqual(res.photo.lut, basePhoto.lut);
  assert.equal(res.photo.sourceModified, basePhoto.sourceModified);
  // Input object untouched
  assert.equal(
    JSON.stringify({
      crop: basePhoto.crop,
      geometry: basePhoto.geometry,
      choice: basePhoto.choice,
      knobs: basePhoto.knobs,
      curve: basePhoto.curve,
      lut: basePhoto.lut,
      border: basePhoto.border,
      stamp: basePhoto.stamp,
    }),
    basePhotoSnap,
  );

  // buildRequest honors numeric longEdge & quality while keeping crop/geometry intact
  const built = req.buildRequest(res.photo, [], res.options, 'testbuild');
  assert.equal(built.longEdge, 2048);
  assert.equal(built.quality, 92);
  assert.equal(built.hdr, true);
  assert.deepEqual(built.side.crop, basePhoto.crop);
  assert.equal(built.side.geometry?.straighten, 1.5);
  assert.equal(built.side.border?.style, 'gallery');
  assert.equal(built.side.border?.output_ratio, '3:4');
  assert.equal(built.side.stamp, undefined);
});

test('stamp preset never freezes literal date_override or custom text across photos', () => {
  const sourcePhoto = sampleReqPhoto();
  const captured = presets.presetStampFromPhoto(sourcePhoto.stamp);
  assert.equal(captured.enabled, true);
  assert.equal(captured.content, 'date');
  assert.equal(captured.dateFormat, 'yyyy.mm.dd');
  assert.equal(captured.showTime, true);
  assert.equal(captured.font, 'typewriter');
  assert.equal(captured.position, 'tl');
  assert.equal(captured.placement, 'border');
  assert.equal('date_override' in captured, false);
  assert.equal('text' in captured, false);

  // Pure text-only stamp on source photo must not copy literal text to preset
  const textOnly = presets.presetStampFromPhoto({ ...DEFAULT_STAMP, enabled: true, content: 'text', text: 'HELLO' });
  assert.equal(textOnly.enabled, false);
  assert.equal(textOnly.content, 'date');

  const stampPreset = {
    id: 'user_stamp_1',
    name: '日期戳样式',
    border: normalizeFrame({ style: 'gallery', output_ratio: 'original' }),
    stamp: captured,
    size: 2048,
    quality: 92,
  };
  const photoA = sampleReqPhoto({ stem: 'R0008001', sourceModified: Date.UTC(2026, 0, 15, 9, 0, 0) });
  const photoB = sampleReqPhoto({ stem: 'R0008002', sourceModified: Date.UTC(2026, 6, 20, 18, 45, 0) });

  const resA = presets.resolvePresetForPhoto(photoA, stampPreset, { size: 'original', quality: 'high' });
  const resB = presets.resolvePresetForPhoto(photoB, stampPreset, { size: 'original', quality: 'high' });
  assert.equal(resA.photo.stamp?.date_override, null);
  assert.equal(resA.photo.stamp?.text, '');
  assert.equal(resB.photo.stamp?.date_override, null);
  assert.equal(resB.photo.stamp?.text, '');

  const reqA = req.buildRequest(resA.photo, [], resA.options, 'b');
  const reqB = req.buildRequest(resB.photo, [], resB.options, 'b');
  assert.equal(reqA.mtimeMs, photoA.sourceModified);
  assert.equal(reqB.mtimeMs, photoB.sourceModified);
  assert.notEqual(reqA.mtimeMs, reqB.mtimeMs);
  assert.equal(reqA.side.stamp?.date_override, null);
  assert.equal(reqB.side.stamp?.date_override, null);
  assert.equal(reqA.side.stamp?.content, 'date');
  assert.equal(reqA.side.stamp?.date_format, 'yyyy.mm.dd');
});

test('presetFingerprint changes on every meaningful mutation', () => {
  const base = presets.cloneExportPreset(presets.BUILTIN_EXPORT_PRESETS[0]);
  const fp0 = presets.presetFingerprint(base);
  const mutations = [
    { ...base, id: 'other' },
    { ...base, name: '改名了' },
    { ...base, border: normalizeFrame({ ...base.border, style: 'leica' }) },
    { ...base, border: normalizeFrame({ ...base.border, output_ratio: '4:5' }) },
    { ...base, border: normalizeFrame({ ...base.border, color: 'black' }) },
    { ...base, border: normalizeFrame({ ...base.border, weight: 'thin' }) },
    { ...base, stamp: { ...base.stamp, enabled: true } },
    { ...base, stamp: { ...base.stamp, enabled: true, dateFormat: "mm dd 'yy" } },
    { ...base, size: 'original' },
    { ...base, size: 1600 },
    { ...base, quality: 90 },
  ];
  for (const mutated of mutations) {
    assert.notEqual(presets.presetFingerprint(mutated), fp0);
  }
  assert.notEqual(presets.presetFingerprint(base), presets.presetFingerprint(null));
});

test('missing custom logo falls back cleanly to built-in logo with warning', () => {
  const customLogoPreset = {
    id: 'user_logo_1',
    name: '自定义标志徕卡',
    border: normalizeFrame({ style: 'leica', logo: 'gone_logo_99', show_logo: true }),
    stamp: { ...presets.DEFAULT_PRESET_STAMP },
    size: 2048,
    quality: 92,
  };
  const photo = sampleReqPhoto();

  // Existing logo -> preserved
  const okLookup = {
    loaded: () => true,
    info: (id) => (id === 'gone_logo_99' ? { id, name: 'My Mark', w: 200, h: 60 } : null),
  };
  const okRes = presets.resolvePresetForPhoto(photo, customLogoPreset, { size: 'original', quality: 'high' }, okLookup);
  assert.equal(okRes.missingLogoId, null);
  assert.equal(okRes.warning, null);
  assert.equal(okRes.photo.border?.logo, 'gone_logo_99');
  assert.deepEqual(okRes.photo.logoInfo, { id: 'gone_logo_99', name: 'My Mark', w: 200, h: 60 });

  // Deleted logo -> safe fallback to built-in ricoh + warning
  const missingLookup = { loaded: () => true, info: () => null };
  const fbRes = presets.resolvePresetForPhoto(photo, customLogoPreset, { size: 'original', quality: 'high' }, missingLookup);
  assert.equal(fbRes.missingLogoId, 'gone_logo_99');
  assert.equal(fbRes.warning, presets.PRESET_MISSING_LOGO_WARNING);
  assert.equal(fbRes.photo.border?.logo, 'ricoh');
  assert.equal(fbRes.photo.border?.show_logo, true);
  assert.equal(fbRes.photo.logoInfo, null);
});

test('half-frame single-split strips preset border/stamp/crop while honoring preset size/quality', () => {
  const borderedStampPreset = {
    id: 'user_hf_1',
    name: '白边+日期戳',
    border: normalizeFrame({ style: 'gallery', output_ratio: '3:4', color: 'white' }),
    stamp: { ...presets.DEFAULT_PRESET_STAMP, enabled: true, dateFormat: 'yyyy.mm.dd' },
    size: 2048,
    quality: 91,
  };
  const rawPhoto = sampleReqPhoto({ stem: 'R0008010' });
  const resolved = presets.resolvePresetForPhoto(rawPhoto, borderedStampPreset, {
    size: 'original',
    quality: 'high',
    hdr: true,
    halfframe: 'both',
  });
  const snap = {
    id: 'r0008010',
    stem: 'R0008010',
    version: 1,
    diptych: true,
    dng: null,
    jpg: null,
    reqPhoto: resolved.photo,
    cards: [],
  };
  const items = buildBatchItems(
    [snap],
    {
      ...resolved.options,
      preset: borderedStampPreset,
      presetFp: presets.presetFingerprint(borderedStampPreset),
    },
    'testbuild',
  );
  assert.equal(items.length, 3);
  const [diptych, half1, half2] = items;
  // Diptych keeps preset border & stamp
  assert.equal(diptych.req.side.border?.style, 'gallery');
  assert.equal(diptych.req.side.stamp?.content, 'date');
  assert.equal(diptych.req.longEdge, 2048);
  assert.equal(diptych.req.quality, 91);

  // Both single-half splits strip border, stamp, crop, geometry, and HDR, while honoring size & quality
  for (const half of [half1, half2]) {
    assert.equal(half.req.side.border, undefined);
    assert.equal(half.req.side.stamp, undefined);
    assert.equal(half.req.side.crop, undefined);
    assert.equal(half.req.side.geometry, undefined);
    assert.equal(half.req.hdr, false);
    assert.equal(half.req.longEdge, 2048);
    assert.equal(half.req.quality, 91);
  }
  const directHalf = singleHalfRequestPhoto(resolved.photo, 'second');
  assert.equal(directHalf.border, null);
  assert.equal(directHalf.stamp, null);
  assert.equal(directHalf.crop, null);
  assert.equal(directHalf.geometry, undefined);
});

test('prepareExportLaunch evaluates fonts, logos, and preset snapshot on resolved photo', () => {
  const borderedStampPreset = {
    id: 'user_prep_1',
    name: '边框+打字机日期',
    border: normalizeFrame({ style: 'leica', logo: 'logo_42', show_logo: true }),
    stamp: { ...presets.DEFAULT_PRESET_STAMP, enabled: true, font: 'typewriter', placement: 'photo' },
    size: 2048,
    quality: 92,
  };
  const photo = {
    id: 'r0008020',
    stem: 'R0008020',
    version: 1,
    rev: 0,
    diptych: false,
    dng: null,
    jpg: new File([new Uint8Array(32)], 'R0008020.JPG', { type: 'image/jpeg', lastModified: Date.UTC(2026, 4, 1) }),
    lens: 'RICOH A12 50mm F2.5 MACRO',
    iso: 200,
    choice: null,
    levels: new Map(),
    memory: new Map(),
    knobs: { ...ZERO },
    curve: null,
    lut: null,
    border: { ...DEFAULT_FRAME },
    stamp: { ...DEFAULT_STAMP },
    crop: { preset: '3:2', rect: [0.05, 0.05, 0.9, 0.9], angle_deg: 0 },
    geometry: { straighten: 0 },
    frame: null,
    cameraRecipe: null,
    recipeOff: false,
  };
  const emptyBook = { dat: null, pack: null, cards: () => [] };
  const launch = prepareExportLaunch(
    [photo],
    {
      size: 'original',
      quality: 'high',
      hdr: false,
      preset: borderedStampPreset,
      presetFp: presets.presetFingerprint(borderedStampPreset),
    },
    emptyBook,
    undefined,
    'testbuild',
  );
  assert.ok(launch.fontKeys.includes('courier'));
  assert.deepEqual(launch.logoIds, ['logo_42']);
  assert.equal(launch.items.length, 1);
  assert.equal(launch.items[0].req.side.border?.style, 'leica');
  assert.equal(launch.items[0].req.side.stamp?.content, 'date');
  assert.deepEqual(launch.items[0].req.side.crop, photo.crop);
  assert.equal(launch.items[0].req.longEdge, 2048);
  assert.equal(launch.items[0].req.quality, 92);
  assert.equal(launch.items[0].presetFp, presets.presetFingerprint(borderedStampPreset));
});

test('ExportQueueState invalidates stale ready entries on preset change and preserves queued/retried snapshots', () => {
  const presetA = presets.BUILTIN_EXPORT_PRESETS[0];
  const presetB = presets.BUILTIN_EXPORT_PRESETS[1];
  const fpA = presets.presetFingerprint(presetA);
  const fpB = presets.presetFingerprint(presetB);
  const photo = { id: 'p1', rev: 0 };

  const q = new ExportQueueState();
  const optsA = { size: presetA.size, quality: presetA.quality, hdr: false, preset: presetA, presetFp: fpA };
  q.beginBatch([photo], optsA);

  const fileA = new File([new Uint8Array([1, 2, 3])], 'P1_A.JPG', { type: 'image/jpeg' });
  const entryA = { id: 'p1', stem: 'P1', file: fileA, position: 1, hdrRequested: false, rev: 0, presetFp: fpA };
  const batchA = {
    phase: 'ready',
    states: new Map([['p1', 'ok']]),
    failures: new Map(),
    staged: [{ id: 'p1', file: fileA }],
    revs: new Map([['p1', 0]]),
    presetFp: fpA,
    savedCount: () => 0,
  };

  // Same preset -> ready
  assert.equal(q.photoExportState('p1', batchA, 0, fpA), 'ready');
  // Different preset without editing photo (same rev=0) -> NOT ready
  assert.equal(q.photoExportState('p1', batchA, 0, fpB), 'idle');

  // invalidateForPresetChange immediately drops Preset A's ready output
  assert.deepEqual(q.invalidateForPresetChange(batchA, fpB), ['p1']);
  assert.equal(q.current(entryA, batchA), false);
  assert.equal(q.photoExportState('p1', batchA, 0, fpA), 'idle');
  // A brand-new batchA2 with fpA later works normally (WeakMap isolation).
  const batchA2 = { ...batchA };
  assert.equal(q.photoExportState('p1', batchA2, 0, fpA), 'ready');

  // While batchRunning (Preset A) is running (with p1 already ok and p2 still running),
  // switching to Preset B invalidates BOTH the already-ok item AND the whole running batch
  // so once it transitions to ready it NEVER leaks stale Preset A files into readyEntries/preserveBatch/share.
  const q2 = new ExportQueueState();
  const photo2 = { id: 'p2', stem: 'P2', rev: 0 };
  const mutablePresetA = presets.cloneExportPreset(presetA);
  const fileA1 = new File([new Uint8Array(12)], 'P1.jpg', { type: 'image/jpeg' });
  const fileA2 = new File([new Uint8Array(14)], 'P2.jpg', { type: 'image/jpeg' });
  q2.beginBatch([photo, photo2], { size: mutablePresetA.size, quality: mutablePresetA.quality, hdr: false, preset: mutablePresetA, presetFp: fpA });
  const batchRunning = {
    phase: 'running',
    states: new Map([['p1', 'ok'], ['p2', 'run']]),
    failures: new Map(),
    staged: [{ id: 'p1', file: fileA1 }],
    revs: new Map([['p1', 0], ['p2', 0]]),
    presetFp: fpA,
    savedCount: () => 0,
  };
  assert.deepEqual(q2.invalidateForPresetChange(batchRunning, fpB, true), ['p1']);
  assert.equal(q2.photoExportState('p1', batchRunning, 0, fpA), 'idle');
  assert.equal(q2.photoExportState('p2', batchRunning, 0, fpB), 'idle');

  // Batch continues running without cancel and later completes into ready:
  batchRunning.states.set('p2', 'ok');
  batchRunning.staged.push({ id: 'p2', file: fileA2 });
  batchRunning.phase = 'ready';
  const entryA1 = { id: 'p1', stem: 'P1', file: fileA1, rev: 0, presetFp: fpA };
  const entryA2 = { id: 'p2', stem: 'P2', file: fileA2, rev: 0, presetFp: fpA };
  assert.deepEqual(q2.readyEntries([], [entryA1, entryA2], batchRunning, fpB), []);
  assert.deepEqual(q2.readyEntries([], [entryA1, entryA2], batchRunning), []);
  // Shallow-cloned ReadyEntry (as carryoverEntries builds) is still blocked by File identity
  assert.equal(q2.current({ ...entryA1 }, batchRunning, fpB), false);
  assert.equal(q2.current({ ...entryA2 }, batchRunning, fpB), false);
  q2.preserveBatch(batchRunning, [entryA1, entryA2]);
  assert.equal(q2.carryover.length, 0);

  // Queueing Preset B behind a fresh running Preset A batch freezes both snapshots cleanly
  const q3 = new ExportQueueState();
  const mutablePresetA2 = presets.cloneExportPreset(presetA);
  q3.beginBatch([photo], { size: mutablePresetA2.size, quality: mutablePresetA2.quality, hdr: false, preset: mutablePresetA2, presetFp: fpA });
  const batchRunning2 = {
    phase: 'running',
    states: new Map([['p1', 'run']]),
    failures: new Map(),
    staged: [],
    revs: new Map([['p1', 0]]),
    presetFp: fpA,
    savedCount: () => 0,
  };
  const mutablePresetB = presets.cloneExportPreset(presetB);
  const enq = q3.enqueueOrPrepareStart(
    [photo],
    { size: mutablePresetB.size, quality: mutablePresetB.quality, hdr: false, preset: mutablePresetB, presetFp: fpB },
    batchRunning2,
    () => [],
  );
  assert.equal(enq, 'queued');
  // Mutating original objects after enqueue must not affect frozen snapshot
  mutablePresetB.name = 'MUTATED';
  mutablePresetB.size = 64;
  assert.equal(q3.pendingQueue[0].options.preset?.name, presetB.name);
  assert.equal(q3.pendingQueue[0].options.preset?.size, presetB.size);
  assert.equal(q3.pendingQueue[0].options.presetFp, fpB);

  // Carried failure retry retains Batch 1's Preset A snapshot even after Preset B is active,
  // and markBatchRetryExempt lets explicit retry deliver its file until a subsequent preset switch.
  const failedBatchA = {
    ...batchRunning2,
    phase: 'done',
    states: new Map([['p1', 'fail']]),
    failures: new Map([['p1', { id: 'p1', stem: 'P1', kind: 'error', reason: 'mock fail' }]]),
  };
  mutablePresetA2.name = 'MUTATED_A';
  q3.preserveBatch(failedBatchA, []);
  const retryJobs = q3.takeCarriedRetryJobs();
  assert.equal(retryJobs.length, 1);
  assert.equal(retryJobs[0].options.preset?.name, presetA.name);
  assert.equal(retryJobs[0].options.presetFp, fpA);

  const retryFile = new File([new Uint8Array(16)], 'P1-retry.jpg', { type: 'image/jpeg' });
  const retryBatch = {
    phase: 'ready',
    states: new Map([['p1', 'ok']]),
    failures: new Map(),
    staged: [{ id: 'p1', file: retryFile }],
    revs: new Map([['p1', 0]]),
    presetFp: fpA,
    savedCount: () => 0,
  };
  const retryEntry = { id: 'p1', stem: 'P1', file: retryFile, rev: 0, presetFp: fpA };
  q3.markBatchRetryExempt(retryBatch);
  assert.deepEqual(q3.dropStale(retryBatch, () => photo, fpB), []);
  assert.equal(q3.readyEntries([], [retryEntry], retryBatch, fpB).length, 1);
  // A new user preset switch after the retry clears the exemption and invalidates it
  const fpC = presets.presetFingerprint(null);
  assert.deepEqual(q3.invalidateForPresetChange(retryBatch, fpC, true), ['p1']);
  assert.deepEqual(q3.readyEntries([], [retryEntry], retryBatch, fpC), []);

  // Half-frame / "both" mode R2 regression:
  // While running, p1 (diptych) and p1#half:1 are still running when user switches Preset A -> Preset B;
  // afterwards p1#half:1 finishes ok (never in droppedFiles at switch time) and p1#half:2 fails.
  // Retrying ONLY p1#half:2 in-place must exempt ONLY p1#half:2, NEVER un-dropping p1 or p1#half:1!
  const q4 = new ExportQueueState();
  const hfFileDiptych = new File([new Uint8Array(20)], 'P1.jpg', { type: 'image/jpeg' });
  const hfFile1 = new File([new Uint8Array(18)], 'P1-1.jpg', { type: 'image/jpeg' });
  const hfFile2Retry = new File([new Uint8Array(19)], 'P1-2.jpg', { type: 'image/jpeg' });
  const hfBatch = {
    phase: 'running',
    states: new Map([
      ['p1', 'run'],
      ['p1#half:1', 'wait'],
      ['p1#half:2', 'wait'],
    ]),
    failures: new Map(),
    staged: [],
    revs: new Map([['p1', 0]]),
    presetFp: fpA,
    savedCount: () => 0,
  };
  assert.deepEqual(q4.invalidateForPresetChange(hfBatch, fpB, true), []);
  // Switch happened while all 3 were still running/waiting; now diptych + half:1 turn ok and half:2 fails:
  hfBatch.states.set('p1', 'ok');
  hfBatch.states.set('p1#half:1', 'ok');
  hfBatch.states.set('p1#half:2', 'fail');
  hfBatch.staged.push({ id: 'p1', file: hfFileDiptych }, { id: 'p1#half:1', file: hfFile1 });
  hfBatch.failures.set('p1#half:2', { id: 'p1#half:2', stem: 'P1', kind: 'error', message: 'fail' });
  hfBatch.phase = 'ready';

  const hfEntryDip = { id: 'p1', stem: 'P1', file: hfFileDiptych, rev: 0, presetFp: fpA };
  const hfEntry1 = { id: 'p1#half:1', stem: 'P1', file: hfFile1, rev: 0, presetFp: fpA };
  assert.deepEqual(q4.readyEntries([], [hfEntryDip, hfEntry1], hfBatch, fpB), []);

  // User clicks Retry on p1#half:2 -> only p1#half:2 is exempted!
  q4.markBatchRetryExempt(hfBatch, ['p1#half:2']);
  hfBatch.failures.clear();
  hfBatch.states.set('p1#half:2', 'ok');
  hfBatch.staged.push({ id: 'p1#half:2', file: hfFile2Retry });
  const hfEntry2 = { id: 'p1#half:2', stem: 'P1', file: hfFile2Retry, rev: 0, presetFp: fpA };

  // paint() runs dropStale(..., fpB): stale diptych & half:1 MUST stay blocked while retried half:2 succeeds
  q4.dropStale(hfBatch, () => photo, fpB);
  const hfReady = q4.readyEntries([], [hfEntryDip, hfEntry1, hfEntry2], hfBatch, fpB);
  assert.deepEqual(hfReady.map((e) => e.id), ['p1#half:2']);
  assert.equal(q4.current(hfEntryDip, hfBatch, fpB), false);
  assert.equal(q4.current(hfEntry1, hfBatch, fpB), false);
  assert.equal(q4.current(hfEntry2, hfBatch, fpB), true);

  // Another preset switch invalidates even the retried half:2 immediately and reports ['p1'] for repaint
  assert.deepEqual(q4.invalidateForPresetChange(hfBatch, fpC, true), ['p1']);
  assert.deepEqual(q4.readyEntries([], [hfEntryDip, hfEntry1, hfEntry2], hfBatch, fpC), []);
  assert.equal(q4.current(hfEntry2, hfBatch, fpC), false);
});

test('estimatePeak evaluates preset-resolved item and scales numeric ExportSize properly', async () => {
  const xhs = presets.BUILTIN_EXPORT_PRESETS[0];
  const resolved = presets.resolvePresetForPhoto(sampleReqPhoto(), xhs, { size: 'original', quality: 'high', hdr: false });
  const item = {
    id: 'p1',
    stem: 'R0008001',
    version: 1,
    dng: null,
    jpg: new File([new Uint8Array(1024)], 'R0008001.JPG', { type: 'image/jpeg' }),
    req: req.buildRequest(resolved.photo, [], resolved.options, 'b'),
  };
  let seenSide = null;
  const fakeCore = {
    sizes: async (job) => {
      seenSide = job.side;
      return {
        ok: true,
        source: 4000 * 3000,
        json: JSON.stringify({
          photo: [4000, 3000],
          sizes: {
            original: [4000, 3000],
            large: [3000, 2250],
            medium: [2048, 1536],
            small: [1600, 1200],
          },
        }),
      };
    },
  };
  const fonts = { fontIndex: '', fontPack: null };
  const full = await estimatePeak(fakeCore, item, 'original', fonts);
  const edge2048 = await estimatePeak(fakeCore, item, 2048, fonts);
  const med = await estimatePeak(fakeCore, item, 'medium', fonts);
  const custom1000 = await estimatePeak(fakeCore, item, 1000, fonts);
  assert.equal(seenSide?.border?.style, 'gallery');
  assert.equal(seenSide?.border?.output_ratio, '3:4');
  assert.equal(edge2048, med);
  assert.ok(custom1000 < edge2048 && edge2048 < full);
});
