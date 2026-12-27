// PR 5 移动端导出状态机回归单测：S4-44, S4-45, S4-46 及 R1 P1/P2 边界回归。

import assert from 'node:assert/strict';
import { register } from 'node:module';
import test from 'node:test';
import { installDom } from './mini_dom.mjs';

const viteUrl = new URL('../../mobile/node_modules/vite/dist/node/index.js', import.meta.url).href;
const loaderSrc = `
import { fileURLToPath } from 'node:url';
import { transformWithOxc } from ${JSON.stringify(viteUrl)};
export async function resolve(spec, ctx, next) {
  if (/\\.(css|ttf|woff2?|png|svg|txt|wgsl)(\\?.*)?$/.test(spec)) {
    return { url: 'data:text/javascript,export default "";', shortCircuit: true };
  }
  try {
    return await next(spec, ctx);
  } catch (err) {
    if (spec.startsWith('.') && !/\\.[a-z]+$/.test(spec)) return await next(spec + '.ts', ctx);
    throw err;
  }
}
export async function load(url, ctx, next) {
  if (!url.endsWith('.ts')) return next(url, ctx);
  const res = await next(url, { ...ctx, format: 'module' });
  let text = typeof res.source === 'string' ? res.source : Buffer.from(res.source).toString('utf8');
  if (text.includes('import.meta.env')) text = text.replaceAll('import.meta.env.DEV', 'true');
  const out = await transformWithOxc(text, fileURLToPath(url));
  return { format: 'module', source: out.code, shortCircuit: true };
}
`;
register(`data:text/javascript;base64,${Buffer.from(loaderSrc).toString('base64')}`);

installDom();
globalThis.__GXR_BUILD__ = 'test';
globalThis.window ??= globalThis;
globalThis.window.setTimeout = setTimeout;
globalThis.window.clearTimeout = clearTimeout;
globalThis.window.innerWidth = 390;
globalThis.window.innerHeight = 844;
globalThis.window.devicePixelRatio = 2;
globalThis.window.matchMedia ??= () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
globalThis.requestAnimationFrame ??= (fn) => setTimeout(() => fn(0), 0);
globalThis.cancelAnimationFrame ??= (id) => clearTimeout(id);
globalThis.ResizeObserver ??= class {
  observe() {}
  disconnect() {}
};
globalThis.HTMLButtonElement ??= globalThis.HTMLElement;
globalThis.HTMLInputElement ??= globalThis.HTMLElement;
globalThis.HTMLCanvasElement ??= globalThis.HTMLElement;
globalThis.URL.createObjectURL ??= () => 'blob:mock';
globalThis.URL.revokeObjectURL ??= () => {};

const map = new Map();
globalThis.localStorage = {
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
    return map.has(k) ? map.get(k) : null;
  },
  setItem(k, v) {
    map.set(String(k), String(v));
  },
  removeItem(k) {
    map.delete(String(k));
  },
};

function makeExportHarness(opts = {}) {
  const shell = document.createElement('div');
  shell.dataset.screen = 'grid';
  document.body.append(shell);
  const perf = document.createElement('div');
  const book = {
    dat: null,
    pack: { kind: 'default', files: {} },
    loadingDefault: false,
    onChange: () => () => {},
    generationId: () => 0,
  };
  let photos = opts.photos;
  const app = {
    photos: () => photos,
    photo: (id) => photos.find((p) => p.id === id),
    session: () => 1,
    book: () => book,
    lutBook: () => ({ get: () => undefined, renderToken: () => '' }),
    markGone() {},
    onExported() {},
  };
  return { shell, perf, app };
}

function stubCore(flow, runImpl) {
  flow.core.begin = () => {};
  flow.core.stop = () => {};
  flow.core.release = () => {};
  flow.core.sizes = async () => ({
    ok: true,
    json: JSON.stringify({ photo: [100, 100], sizes: { original: [100, 100] } }),
    source: 10000,
  });
  flow.core.run = runImpl;
}

test('S4-44: cancelling finished batch A while B and C are queued runs B then C without dropping C', async () => {
  const { ExportFlow } = await import('../../mobile/src/app/export_ui.ts');
  const { newPhoto } = await import('../../mobile/src/app/new_photo.ts');

  const mk = (id, stem) => {
    const p = newPhoto(id, stem, 1000);
    p.status = 'ready';
    p.version = 1;
    p.jpg = new File([stem], `${stem}.JPG`);
    return p;
  };
  const h = makeExportHarness({ photos: [mk('a', 'R0001'), mk('b', 'R0002'), mk('c', 'R0003')] });
  const flow = new ExportFlow(h.shell, h.app, h.perf);
  const started = [];
  const gates = new Map();
  stubCore(flow, (req) => {
    const name = req.jpg.name;
    started.push(name);
    return new Promise((resolve) => {
      gates.set(name, () =>
        resolve({ ok: true, file: new Uint8Array([1, 2]).buffer, result: { file_name: `${name}_gxr.jpg` }, shot: {}, ms: 1 }),
      );
    });
  });

  flow.startQuick(['a']);
  await new Promise((r) => setTimeout(r, 10));
  flow.startQuick(['b']);
  flow.startQuick(['c']);
  assert.deepEqual(started, ['R0001.JPG']);

  gates.get('R0001.JPG')();
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(started, ['R0001.JPG', 'R0002.JPG'], 'B must launch next and C must stay queued, not be popped during A.cancel()');

  gates.get('R0002.JPG')();
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(started, ['R0001.JPG', 'R0002.JPG', 'R0003.JPG'], 'C must run after B finishes');

  gates.get('R0003.JPG')();
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(flow.allReadyEntries(flow.current()).map((e) => e.id).sort(), ['a', 'b', 'c']);
  flow.clear();
});

test('S4-45: editing an unshared photo after sharing chunk 1 never re-offers already-shared chunk 1 files', async () => {
  const { ExportFlow } = await import('../../mobile/src/app/export_ui.ts');
  const { newPhoto } = await import('../../mobile/src/app/new_photo.ts');

  const origNav = globalThis.navigator;
  const sharedBatches = [];
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)',
      maxTouchPoints: 5,
      canShare: () => true,
      share: async ({ files }) => {
        sharedBatches.push(files.map((f) => f.name));
      },
    },
  });

  try {
    const photos = [];
    for (let i = 1; i <= 22; i += 1) {
      const stem = `R${String(i).padStart(4, '0')}`;
      const p = newPhoto(`p${i}`, stem, 1000 + i);
      p.status = 'ready';
      p.version = 1;
      p.jpg = new File(['x'], `${stem}.JPG`);
      p.frame = { width: 100, height: 100, orientation: 1 };
      photos.push(p);
    }
    const h = makeExportHarness({ photos });
    const flow = new ExportFlow(h.shell, h.app, h.perf);
    stubCore(flow, async (req) => ({
      ok: true,
      file: new Uint8Array([1, 2, 3]).buffer,
      result: { file_name: `${req.jpg.name.replace('.JPG', '')}_gxr.jpg` },
      shot: {},
      ms: 1,
    }));

    flow.startQuick(photos.map((p) => p.id));
    await flow.current()?.settled();
    await new Promise((r) => setTimeout(r, 10));

    h.shell.querySelector('[data-act="share"]').click();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(sharedBatches.length, 1);
    assert.equal(sharedBatches[0].length, 20);

    photos[21].rev += 1;
    flow.onEdit();
    await new Promise((r) => setTimeout(r, 20));

    h.shell.querySelector('[data-act="share"]').click();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(sharedBatches.length, 2);
    assert.deepEqual(sharedBatches[1], ['R0021_gxr.jpg'], 'second share must hand off only remaining unshared p21');
    flow.clear();
  } finally {
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: origNav });
  }
});

test('S4-46: invalidating the sole staged entry during memory hold resumes remaining queued photo without marking stale item saved', async () => {
  const { ExportFlow } = await import('../../mobile/src/app/export_ui.ts');
  const { newPhoto } = await import('../../mobile/src/app/new_photo.ts');

  const pA = newPhoto('a', 'R0001', 1000);
  pA.status = 'ready';
  pA.version = 1;
  pA.jpg = new File(['a'], 'R0001.JPG');
  const pB = newPhoto('b', 'R0002', 2000);
  pB.status = 'ready';
  pB.version = 1;
  pB.jpg = new File(['b'], 'R0002.JPG');

  globalThis.window.__devExport = { holdAfter: 1 };
  try {
    const h = makeExportHarness({ photos: [pA, pB] });
    const flow = new ExportFlow(h.shell, h.app, h.perf);
    stubCore(flow, async (req) => ({
      ok: true,
      file: new Uint8Array([7, 8]).buffer,
      result: { file_name: `${req.jpg.name.replace('.JPG', '')}_gxr.jpg` },
      shot: {},
      ms: 1,
    }));

    flow.startQuick(['a', 'b']);
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(flow.current()?.phase, 'held', 'batch must hold after A due to holdAfter=1');

    pA.rev += 1;
    flow.onEdit();
    await new Promise((r) => setTimeout(r, 40));

    assert.equal(flow.current()?.phase, 'ready', 'batch must resume and finish B instead of wedging in held/stopped');
    assert.equal(flow.current()?.savedCount(), 0, 'invalidated unshared A must never be marked saved');
    assert.deepEqual(flow.allReadyEntries(flow.current()).map((e) => e.id), ['b']);
    flow.clear();
  } finally {
    delete globalThis.window.__devExport;
  }
});

test('R1 regressions: held clearFailures resumes, empty batch drains queued next, releaseEmptyHeld deduplicates savedCount', async () => {
  const { ExportFlow } = await import('../../mobile/src/app/export_ui.ts');
  const { ExportQueueState } = await import('../../mobile/src/app/export_queue.ts');
  const { newPhoto } = await import('../../mobile/src/app/new_photo.ts');

  const q = new ExportQueueState();
  q.carryover.push({ id: 'x', stem: 'R1', file: new File(['1'], 'R1.jpg'), position: 1, hdrRequested: false });
  q.markChunkShared(['x']);
  const batchShared = q.releaseEmptyHeld({
    phase: 'held',
    states: new Map([['x', 'ok']]),
    failures: new Map(),
    staged: [],
    stagedBytes: 0,
    pending: () => 1,
    savedCount: () => 0,
  });
  assert.deepEqual([...batchShared], ['x']);
  assert.equal(q.carriedSaved, 0, 'duplicate id already in batch.states must not double-count in carriedSaved');

  const mk = (id, stem) => {
    const p = newPhoto(id, stem, 1000);
    p.status = 'ready';
    p.version = 1;
    p.jpg = new File([stem], `${stem}.JPG`);
    return p;
  };
  const pA = mk('a', 'R0001');
  const pF = mk('f', 'R0002');
  const pB = mk('b', 'R0003');
  globalThis.window.__devExport = { holdAfter: 1 };
  try {
    const h = makeExportHarness({ photos: [pA, pF, pB] });
    const flow = new ExportFlow(h.shell, h.app, h.perf);
    stubCore(flow, async (req) =>
      req.jpg.name === 'R0002.JPG'
        ? { ok: false, kind: 'trap', code: 'trap', message: 'fail' }
        : { ok: true, file: new Uint8Array([1]).buffer, result: { file_name: `${req.jpg.name}_gxr.jpg` }, shot: {}, ms: 1 },
    );
    flow.startQuick(['a', 'f', 'b']);
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(flow.current()?.phase, 'held');
    pA.rev += 1;
    flow.onEdit();
    flow.clearFailures(flow.current());
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(flow.current()?.phase, 'ready', 'R1 P1-1: clearFailures on held batch must resume queued B');
    assert.deepEqual(flow.allReadyEntries(flow.current()).map((e) => e.id), ['b']);
    flow.clear();
  } finally {
    delete globalThis.window.__devExport;
  }

  const p1 = mk('p1', 'R0010');
  const p2 = mk('p2', 'R0011');
  const h2 = makeExportHarness({ photos: [p1, p2] });
  const flow2 = new ExportFlow(h2.shell, h2.app, h2.perf);
  const ran = [];
  stubCore(flow2, async (req) => {
    ran.push(req.jpg.name);
    return { ok: true, file: new Uint8Array([1]).buffer, result: { file_name: `${req.jpg.name}_gxr.jpg` }, shot: {}, ms: 1 };
  });
  flow2.queue.pendingQueue.push({ photos: [p2], options: { size: 'original', quality: 'high', hdr: false, halfframe: 'diptych' } });
  flow2.cancelAndLaunch(null, [p1], { size: 'original', quality: 'high', hdr: false, halfframe: 'diptych' }, ['p1#half:1']);
  await new Promise((r) => setTimeout(r, 40));
  assert.deepEqual(ran, ['R0011.JPG'], 'R1 P2-1: queued p2 must still launch after empty onlyIds batch closes synchronously');
  flow2.clear();
});
