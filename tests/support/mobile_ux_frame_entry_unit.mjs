// UX #3 相框快捷入口纯单元测试（Node --experimental-strip-types）：
// 1. styleSupportsLogo 对全量 15 种边框风格的精确判定（绝不给不支持标志的风格生成假按钮）；
// 2. ratioButtonLabel / ratioButtonAriaLabel 对全量 OUTPUT_CHOICES 的文案格式化；
// 3. consumeFrameRatioHint 在正常 localStorage、清除重建与隐私模式（getter / getItem / setItem 抛错）下的内存降级；
// 4. syncContainerNodes 原地保序同步不无故摘除已挂载节点。

import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';

registerHooks({
  resolve(spec, ctx, next) {
    if (/\.(css|ttf|woff2?|png|svg|wasm)$/.test(spec) || spec.includes('?')) {
      return { shortCircuit: true, url: 'data:text/javascript,export default ""' };
    }
    try {
      return next(spec, ctx);
    } catch (err) {
      if (spec.startsWith('.') && !/\.[a-z]+$/.test(spec)) return next(`${spec}.ts`, ctx);
      throw err;
    }
  },
});

const { FRAME_ORDER, LOGO_STYLES, OUTPUT_CHOICES, STYLE_OPTIONS } = await import('../../mobile/src/lib/frame_spec.ts');
const {
  consumeFrameRatioHint,
  FRAME_RATIO_HINT_TEXT,
  ratioButtonAriaLabel,
  ratioButtonLabel,
  resetFrameRatioHintForTest,
  styleSupportsLogo,
  syncContainerNodes,
} = await import('../../mobile/src/app/frame_quick_ui.ts');

function setStorage(descriptor) {
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, ...descriptor });
}

function makeMemoryStorage(seed = {}) {
  const map = new Map(Object.entries(seed));
  return {
    map,
    storage: {
      getItem: (k) => (map.has(k) ? map.get(k) : null),
      setItem: (k, v) => map.set(k, String(v)),
      removeItem: (k) => map.delete(k),
      clear: () => map.clear(),
    },
  };
}

test('styleSupportsLogo matches LOGO_STYLES and STYLE_OPTIONS across all 15 frame styles', () => {
  assert.equal(FRAME_ORDER.length, 15);
  const expectedNoLogo = new Set(['none', 'gallery', 'instant', 'film', 'darkroom', 'camera_white', 'camera_film']);
  for (const style of FRAME_ORDER) {
    const got = styleSupportsLogo(style);
    const expected = !expectedNoLogo.has(style);
    assert.equal(got, expected, `style=${style}: got ${got}, want ${expected}`);
    assert.equal(got, style !== 'none' && LOGO_STYLES.includes(style) && STYLE_OPTIONS[style].includes('logo'));
  }
});

test('ratioButtonLabel and ratioButtonAriaLabel cover all OUTPUT_CHOICES', () => {
  assert.equal(ratioButtonLabel('original'), '比例');
  assert.equal(ratioButtonLabel('3:4'), '比例 · 3:4');
  assert.equal(ratioButtonLabel('16:9'), '比例 · 16:9');
  for (const [value, text] of OUTPUT_CHOICES) {
    assert.equal(ratioButtonAriaLabel(value), `成品比例：${text}`);
  }
  assert.equal(FRAME_RATIO_HINT_TEXT, '调整外框成品比例，不改变裁剪构图');
});

test('consumeFrameRatioHint persists to localStorage and respects clear', () => {
  resetFrameRatioHintForTest();
  const { map, storage } = makeMemoryStorage();
  setStorage({ value: storage });

  assert.equal(consumeFrameRatioHint(), true);
  assert.equal(map.get('gxr.mobile.frame_ratio_hint_seen'), '1');
  assert.equal(consumeFrameRatioHint(), false);

  storage.clear();
  assert.equal(consumeFrameRatioHint(), true);
  assert.equal(consumeFrameRatioHint(), false);
});

test('consumeFrameRatioHint degrades safely to memory when localStorage getter throws', () => {
  resetFrameRatioHintForTest();
  setStorage({
    get() {
      throw new Error('SecurityError: storage disabled');
    },
  });

  assert.equal(consumeFrameRatioHint(), true);
  assert.equal(consumeFrameRatioHint(), false);
  assert.equal(consumeFrameRatioHint(), false);
});

test('consumeFrameRatioHint degrades safely to memory when getItem or setItem throws', () => {
  resetFrameRatioHintForTest();
  setStorage({
    value: {
      getItem() {
        throw new Error('SecurityError: getItem denied');
      },
      setItem() {
        throw new Error('QuotaExceededError: setItem denied');
      },
    },
  });

  assert.equal(consumeFrameRatioHint(), true);
  assert.equal(consumeFrameRatioHint(), false);

  // Only setItem throws (e.g. Safari private mode quota=0): getItem returns null every time, memory fallback still prevents repeats.
  resetFrameRatioHintForTest();
  setStorage({
    value: {
      getItem: () => null,
      setItem() {
        throw new Error('QuotaExceededError');
      },
    },
  });

  assert.equal(consumeFrameRatioHint(), true);
  assert.equal(consumeFrameRatioHint(), false);
});

test('syncContainerNodes preserves already-positioned nodes without unnecessary moves', () => {
  const moves = [];
  const children = [];
  const link = () => {
    for (let i = 0; i < children.length; i += 1) {
      children[i].parentElement = parent;
      children[i].parentNode = parent;
      children[i].nextSibling = children[i + 1] ?? null;
    }
  };
  const parent = {
    insertBefore(node, ref) {
      moves.push(node.id);
      const oldIdx = children.indexOf(node);
      if (oldIdx >= 0) children.splice(oldIdx, 1);
      const refIdx = ref ? children.indexOf(ref) : -1;
      if (refIdx >= 0) children.splice(refIdx, 0, node);
      else children.push(node);
      link();
      return node;
    },
  };
  const makeNode = (id) => ({ id, parentElement: null, parentNode: null, nextSibling: null });
  const title = makeNode('title');
  const ratio = makeNode('ratio');
  const logo = makeNode('logo');
  const opts = makeNode('opts');
  children.push(title, opts);
  link();

  // First mount: [ratio] before opts
  syncContainerNodes(parent, [ratio], opts);
  assert.deepEqual(children.map((n) => n.id), ['title', 'ratio', 'opts']);
  assert.deepEqual(moves, ['ratio']);

  // Adding logo after ratio must NOT re-insert already-positioned ratio
  moves.length = 0;
  syncContainerNodes(parent, [ratio, logo], opts);
  assert.deepEqual(children.map((n) => n.id), ['title', 'ratio', 'logo', 'opts']);
  assert.deepEqual(moves, ['logo']);

  // Idempotent sync performs 0 moves
  moves.length = 0;
  syncContainerNodes(parent, [ratio, logo], opts);
  assert.deepEqual(moves, []);
});
