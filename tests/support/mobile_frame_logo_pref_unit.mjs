// 边框标志偏好持久化与继承纯函数的 Node 单元测试。

import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';

import {
  clearDeletedFrameLogoPref,
  effectiveCardLogoFields,
  FRAME_LOGO_PREF_KEY,
  isCustomLogoId,
  isDefaultFrameLogo,
  isValidFrameLogoId,
  loadFrameLogoPref,
  resetFrameLogoPrefMemoryForTest,
  resolveInheritedFrameLogo,
  resolveLogoPickPatch,
  saveFrameLogoChoice,
  saveFrameLogoMode,
  saveFrameLogoSize,
} from '../../mobile/src/lib/frame_logo_pref.ts';
import { DEFAULT_FRAME, normalizeFrame } from '../../mobile/src/lib/frame_spec.ts';

const origDesc = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');

function makeMockStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    failGet: false,
    failSet: false,
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(k) {
      if (this.failGet) throw new Error('SecurityError');
      return map.has(k) ? map.get(k) : null;
    },
    key(i) {
      return [...map.keys()][i] ?? null;
    },
    removeItem(k) {
      map.delete(k);
    },
    setItem(k, v) {
      if (this.failSet) throw new Error('QuotaExceededError');
      map.set(k, String(v));
    },
    rawMap: map,
  };
}

function setLocalStorage(value) {
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    writable: true,
    value,
  });
}

afterEach(() => {
  resetFrameLogoPrefMemoryForTest();
  if (origDesc) {
    Object.defineProperty(globalThis, 'localStorage', origDesc);
  } else {
    delete globalThis.localStorage;
  }
});

test('空存储返回 null，保存自定义标志、尺寸与颜色模式可正确读回', () => {
  const store = makeMockStorage();
  setLocalStorage(store);
  assert.equal(loadFrameLogoPref(), null);

  saveFrameLogoChoice('logo_abc_1', true);
  assert.deepEqual(loadFrameLogoPref(), { logo: 'logo_abc_1', logo_size: 'medium', logo_mode: 'auto' });

  saveFrameLogoSize('large');
  saveFrameLogoMode('orig');
  assert.deepEqual(loadFrameLogoPref(), { logo: 'logo_abc_1', logo_size: 'large', logo_mode: 'orig' });
  assert.deepEqual(JSON.parse(store.getItem(FRAME_LOGO_PREF_KEY)), {
    logo: 'logo_abc_1',
    logo_size: 'large',
    logo_mode: 'orig',
  });
});

test('切换到不显示或内置标志时保留已记住的尺寸和颜色模式', () => {
  setLocalStorage(makeMockStorage());
  saveFrameLogoChoice('logo_a', true, { logo_size: 'large', logo_mode: 'mono' });

  saveFrameLogoChoice('none', false, { logo_size: 'small', logo_mode: 'orig' });
  assert.deepEqual(loadFrameLogoPref(), { logo: 'none', logo_size: 'large', logo_mode: 'mono' });

  saveFrameLogoChoice('ricoh', true, { logo_size: 'small', logo_mode: 'orig' });
  assert.deepEqual(loadFrameLogoPref(), { logo: 'ricoh', logo_size: 'large', logo_mode: 'mono' });

  // showLogo === false 优先归一为 none
  saveFrameLogoChoice('logo_a', false);
  assert.equal(loadFrameLogoPref().logo, 'none');
  assert.equal(loadFrameLogoPref().logo_size, 'large');
});

test('存储为空时调整尺寸或颜色模式从当前边框补全，已有偏好时不覆盖已选标志', () => {
  setLocalStorage(makeMockStorage());
  saveFrameLogoSize('small', { logo: 'logo_seed', logo_mode: 'orig' });
  assert.deepEqual(loadFrameLogoPref(), { logo: 'logo_seed', logo_size: 'small', logo_mode: 'orig' });

  saveFrameLogoChoice('ricoh', true);
  saveFrameLogoSize('large', { logo: 'logo_other', logo_mode: 'mono' });
  saveFrameLogoMode('mono', { logo: 'logo_other', logo_size: 'small' });
  assert.deepEqual(loadFrameLogoPref(), { logo: 'ricoh', logo_size: 'large', logo_mode: 'mono' });
});

test('损坏或非法 JSON 安全降级，部分字段非法时回退默认值', () => {
  const store = makeMockStorage();
  setLocalStorage(store);

  for (const bad of ['{broken', '[]', '"str"', 'null', '{}', '{"logo":"BAD UPPER"}', '{"logo":"a b"}', `{"logo":"${'a'.repeat(65)}"}`]) {
    store.setItem(FRAME_LOGO_PREF_KEY, bad);
    assert.equal(loadFrameLogoPref(), null, `expected null for ${bad}`);
  }

  store.setItem(FRAME_LOGO_PREF_KEY, JSON.stringify({ logo: 'logo_ok', logo_size: 'huge', logo_mode: 'invert' }));
  assert.deepEqual(loadFrameLogoPref(), { logo: 'logo_ok', logo_size: 'medium', logo_mode: 'auto' });

  assert.equal(isValidFrameLogoId('ricoh'), true);
  assert.equal(isValidFrameLogoId('none'), true);
  assert.equal(isValidFrameLogoId('logo_1-a'), true);
  assert.equal(isValidFrameLogoId('Logo_Upper'), false);
  assert.equal(isCustomLogoId('ricoh'), false);
  assert.equal(isCustomLogoId('none'), false);
  assert.equal(isCustomLogoId('logo_1-a'), true);
});

test('隐私模式或 localStorage 抛错时使用按引用隔离的内存回退', () => {
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    get() {
      throw new Error('SecurityError');
    },
  });
  saveFrameLogoChoice('logo_priv', true, { logo_size: 'large', logo_mode: 'orig' });
  assert.deepEqual(loadFrameLogoPref(), { logo: 'logo_priv', logo_size: 'large', logo_mode: 'orig' });

  // 切换到新的 mock 存储引用后不能串用旧内存状态
  const s1 = makeMockStorage({
    [FRAME_LOGO_PREF_KEY]: JSON.stringify({ logo: 'logo_old', logo_size: 'small', logo_mode: 'auto' }),
  });
  setLocalStorage(s1);
  assert.deepEqual(loadFrameLogoPref(), { logo: 'logo_old', logo_size: 'small', logo_mode: 'auto' });

  // setItem 抛配额错时，同标签页应读到最新内存值而不是磁盘旧值
  s1.failSet = true;
  saveFrameLogoChoice('logo_new', true, { logo_size: 'large', logo_mode: 'mono' });
  assert.deepEqual(loadFrameLogoPref(), { logo: 'logo_new', logo_size: 'large', logo_mode: 'mono' });

  // 恢复可写后写回 localStorage 并退出内存回退
  s1.failSet = false;
  saveFrameLogoSize('small');
  assert.deepEqual(JSON.parse(s1.getItem(FRAME_LOGO_PREF_KEY)), {
    logo: 'logo_new',
    logo_size: 'small',
    logo_mode: 'mono',
  });

  // 换另一个存储引用完全隔离
  setLocalStorage(makeMockStorage());
  assert.equal(loadFrameLogoPref(), null);
});

test('删除自定义标志只清理匹配的偏好，重置颜色模式并保留尺寸', () => {
  setLocalStorage(makeMockStorage());
  saveFrameLogoChoice('logo_x', true, { logo_size: 'large', logo_mode: 'orig' });

  assert.equal(clearDeletedFrameLogoPref('ricoh'), false);
  assert.equal(clearDeletedFrameLogoPref('none'), false);
  assert.equal(clearDeletedFrameLogoPref('logo_y'), false);
  assert.deepEqual(loadFrameLogoPref(), { logo: 'logo_x', logo_size: 'large', logo_mode: 'orig' });

  assert.equal(clearDeletedFrameLogoPref('logo_x'), true);
  assert.deepEqual(loadFrameLogoPref(), { logo: 'ricoh', logo_size: 'large', logo_mode: 'auto' });
});

test('resolveInheritedFrameLogo 仅在默认无标志边框进入支持标志样式时继承', () => {
  const pref = { logo: 'logo_1', logo_size: 'large', logo_mode: 'orig' };
  const loadedHas = { loaded: () => true, has: (id) => id === 'logo_1' };
  const loadedMissing = { loaded: () => true, has: () => false };
  const unloaded = { loaded: () => false, has: () => false };

  const noneFrame = normalizeFrame({ ...DEFAULT_FRAME, style: 'none' });
  const galleryFrame = normalizeFrame({ ...DEFAULT_FRAME, style: 'gallery' });
  const leicaDefault = normalizeFrame({ ...DEFAULT_FRAME, style: 'leica' });
  const galleryCustom = normalizeFrame({ ...DEFAULT_FRAME, style: 'gallery', logo: 'logo_pasted' });
  const gallerySized = normalizeFrame({ ...DEFAULT_FRAME, style: 'gallery', logo_size: 'small' });

  assert.equal(isDefaultFrameLogo(noneFrame), true);
  assert.equal(isDefaultFrameLogo(galleryCustom), false);
  assert.equal(isDefaultFrameLogo(gallerySized), false);

  // none -> gallery 不继承
  assert.deepEqual(resolveInheritedFrameLogo(noneFrame, 'gallery', pref, loadedHas), {
    patch: null,
    pendingCustomId: null,
    missingCustomId: null,
  });

  // none -> leica 与 gallery -> hasselblad 均继承
  assert.deepEqual(resolveInheritedFrameLogo(noneFrame, 'leica', pref, loadedHas), {
    patch: { logo: 'logo_1', show_logo: true, logo_size: 'large', logo_mode: 'orig' },
    pendingCustomId: null,
    missingCustomId: null,
  });
  assert.deepEqual(resolveInheritedFrameLogo(galleryFrame, 'hasselblad', pref, loadedHas), {
    patch: { logo: 'logo_1', show_logo: true, logo_size: 'large', logo_mode: 'orig' },
    pendingCustomId: null,
    missingCustomId: null,
  });

  // 已加载但自定义标志缺失时返回 missingCustomId 且不注入
  assert.deepEqual(resolveInheritedFrameLogo(noneFrame, 'leica', pref, loadedMissing), {
    patch: null,
    pendingCustomId: null,
    missingCustomId: 'logo_1',
  });

  // 尚未加载完 IndexedDB 时先继承并标 pendingCustomId
  assert.deepEqual(resolveInheritedFrameLogo(noneFrame, 'leica', pref, unloaded), {
    patch: { logo: 'logo_1', show_logo: true, logo_size: 'large', logo_mode: 'orig' },
    pendingCustomId: 'logo_1',
    missingCustomId: null,
  });

  // 已在支持标志的样式间切换、或照片带粘贴/自定义字段时不覆盖
  assert.equal(resolveInheritedFrameLogo(leicaDefault, 'hasselblad', pref, loadedHas).patch, null);
  assert.equal(resolveInheritedFrameLogo(galleryCustom, 'hasselblad', pref, loadedHas).patch, null);
  assert.equal(resolveInheritedFrameLogo(gallerySized, 'hasselblad', pref, loadedHas).patch, null);

  // 偏好为 none 只写 logo/show_logo，不污染 logo_size/logo_mode
  assert.deepEqual(
    resolveInheritedFrameLogo(noneFrame, 'leica', { logo: 'none', logo_size: 'large', logo_mode: 'orig' }, loadedHas),
    { patch: { logo: 'none', show_logo: false }, pendingCustomId: null, missingCustomId: null },
  );

  // 偏好为 ricoh 无需 patch
  assert.equal(
    resolveInheritedFrameLogo(noneFrame, 'leica', { logo: 'ricoh', logo_size: 'large', logo_mode: 'orig' }, loadedHas).patch,
    null,
  );
});

test('resolveLogoPickPatch 与 effectiveCardLogoFields 行为符合预期', () => {
  const pref = { logo: 'none', logo_size: 'large', logo_mode: 'orig' };
  const baseRicoh = { logo: 'ricoh', logo_size: 'medium', logo_mode: 'auto' };
  const baseNone = { logo: 'none', logo_size: 'medium', logo_mode: 'auto' };
  const customSmall = { logo: 'logo_old', logo_size: 'small', logo_mode: 'mono' };

  // 从默认内置或不显示切到已有自定义标志，带出记住的尺寸和颜色
  assert.deepEqual(resolveLogoPickPatch(baseRicoh, 'logo_1', true, pref), {
    logo: 'logo_1',
    show_logo: true,
    logo_size: 'large',
    logo_mode: 'orig',
  });
  assert.deepEqual(resolveLogoPickPatch(baseNone, 'logo_1', true, pref), {
    logo: 'logo_1',
    show_logo: true,
    logo_size: 'large',
    logo_mode: 'orig',
  });

  // 新上传的自定义标志带出记住的尺寸，但颜色模式保持 auto
  assert.deepEqual(resolveLogoPickPatch(baseRicoh, 'logo_new', true, pref, { isNewUpload: true }), {
    logo: 'logo_new',
    show_logo: true,
    logo_size: 'large',
    logo_mode: 'auto',
  });

  // 照片已选自定义标志或非默认尺寸时保持当前照片设置
  assert.deepEqual(resolveLogoPickPatch(customSmall, 'logo_2', true, pref), {
    logo: 'logo_2',
    show_logo: true,
  });
  assert.deepEqual(resolveLogoPickPatch({ logo: 'ricoh', logo_size: 'small', logo_mode: 'auto' }, 'logo_2', true, pref), {
    logo: 'logo_2',
    show_logo: true,
  });

  // 预览条有效标志
  const noneFrame = normalizeFrame({ ...DEFAULT_FRAME, style: 'none' });
  const customPref = { logo: 'logo_1', logo_size: 'large', logo_mode: 'orig' };
  assert.deepEqual(
    effectiveCardLogoFields(noneFrame, customPref, { loaded: () => true, has: (id) => id === 'logo_1' }),
    { logo: 'logo_1', show_logo: true, logo_size: 'large', logo_mode: 'orig' },
  );
  assert.deepEqual(
    effectiveCardLogoFields(noneFrame, customPref, { loaded: () => true, has: () => false }),
    { logo: 'ricoh', show_logo: true, logo_size: 'medium', logo_mode: 'auto' },
  );
});
