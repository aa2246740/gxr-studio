// PR 5 移动端 13 项高风险缺陷复现与回归单元测试：
// S4-54, S4-104, S4-159, S4-167, S4-198, S4-149, S4-08, S4-112, S4-34, S4-35, S4-44, S4-45, S4-46.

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
globalThis.ImageData ??= class {
  constructor(data, width, height) {
    this.data = data;
    this.width = width;
    this.height = height;
  }
};
globalThis.HTMLButtonElement ??= globalThis.HTMLElement;
globalThis.HTMLInputElement ??= globalThis.HTMLElement;
globalThis.HTMLCanvasElement ??= globalThis.HTMLElement;
globalThis.URL.createObjectURL ??= () => 'blob:mock';
globalThis.URL.revokeObjectURL ??= () => {};

function makeStorage(opts = {}) {
  const map = new Map();
  let throwSet = Boolean(opts.throwSet);
  return {
    map,
    setThrowSet(v) {
      throwSet = v;
    },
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
      if (throwSet) throw new Error('QuotaExceededError');
      map.set(String(k), String(v));
    },
    removeItem(k) {
      if (throwSet) throw new Error('QuotaExceededError');
      map.delete(String(k));
    },
  };
}

globalThis.localStorage = makeStorage();

function fileEntry(name) {
  return { name, isFile: true, isDirectory: false, file: (ok) => queueMicrotask(() => ok(new File([name], name))) };
}

function dirEntry(name, children) {
  return {
    name,
    isFile: false,
    isDirectory: true,
    createReader() {
      let done = false;
      return {
        readEntries(ok) {
          const batch = done ? [] : children;
          done = true;
          queueMicrotask(() => ok(batch));
        },
      };
    },
  };
}

test('S4-54: walkEntries preserves subfolder path so cross-folder same-stem RAW/JPG do not pair', async () => {
  const { walkEntries } = await import('../../mobile/src/app/file_drop.ts');
  const { folderOf, gather } = await import('../../mobile/src/app/new_photo.ts');

  const root = dirEntry('TRIP', [
    dirEntry('A', [fileEntry('R0001.DNG'), fileEntry('R0002.DNG'), fileEntry('R0002.JPG')]),
    dirEntry('B', [fileEntry('R0001.JPG')]),
  ]);
  const loose = fileEntry('R0003.JPG');
  const walked = await walkEntries([root, loose]);
  assert.equal(walked.files.length, 5);

  const byPath = walked.files.map((f) => [folderOf(f), f.name]);
  assert.deepEqual(byPath, [
    ['TRIP/A', 'R0001.DNG'],
    ['TRIP/A', 'R0002.DNG'],
    ['TRIP/A', 'R0002.JPG'],
    ['TRIP/B', 'R0001.JPG'],
    ['', 'R0003.JPG'],
  ]);

  const { items, buckets } = gather(walked.files);
  assert.equal(buckets.length, 0);
  const r0001 = items.filter((it) => it.stem === 'R0001');
  assert.equal(r0001.length, 2, 'cross-folder R0001.DNG and R0001.JPG must stay two separate arrivals');
  assert.equal(r0001.filter((it) => it.dng && !it.jpg).length, 1);
  assert.equal(r0001.filter((it) => !it.dng && it.jpg).length, 1);
  const r0002 = items.filter((it) => it.stem === 'R0002');
  assert.equal(r0002.length, 1, 'same-folder R0002 RAW+JPG must still pair');
  assert.ok(r0002[0].dng && r0002[0].jpg);
});

test('S4-104: groupsNow respects cull pick filter so hidden photos are excluded from group apply', async () => {
  const { groupsNow } = await import('../../mobile/src/app/paste_ui.ts');
  const { setPickFilter } = await import('../../mobile/src/app/cull_state.ts');
  const { newPhoto } = await import('../../mobile/src/app/new_photo.ts');

  const session = 901;
  const pA = newPhoto('a', 'R0001', 1_700_000_000_000);
  pA.jpg = new File(['a'], 'R0001.JPG');
  pA.status = 'ready';
  pA.pick = 'keep';
  const pB = newPhoto('b', 'R0002', 1_700_000_010_000);
  pB.jpg = new File(['b'], 'R0002.JPG');
  pB.status = 'ready';
  pB.pick = 'reject';

  const api = {
    photos: () => [pA, pB],
    session: () => session,
    gap: () => 5,
    order: () => 'oldest',
  };

  setPickFilter('keep', session);
  const keptGroups = groupsNow(api);
  assert.deepEqual(
    keptGroups.map((g) => g.ids),
    [['a']],
    'rejected photo hidden by pick filter must not appear in groupsNow',
  );

  setPickFilter('all', session);
  const allGroups = groupsNow(api);
  assert.deepEqual(
    allGroups.map((g) => g.ids),
    [['a', 'b']],
  );
});

test('S4-159: one malformed curve entry does not wipe unrelated valid drafts', async () => {
  const { EDIT_DRAFTS_KEY, draftKeyOf, findRestorablePhotos } = await import('../../mobile/src/lib/edit_drafts.ts');
  const st = makeStorage();

  const goodPhoto = { stem: 'R0010', rev: 0, status: 'ready', jpg: { name: 'R0010.JPG', size: 123, lastModified: 1000 }, dng: null };
  const badPhoto = { stem: 'R0011', rev: 0, status: 'ready', jpg: { name: 'R0011.JPG', size: 456, lastModified: 2000 }, dng: null };
  const curvePhoto = { stem: 'R0012', rev: 0, status: 'ready', jpg: { name: 'R0012.JPG', size: 789, lastModified: 3000 }, dng: null };
  const goodKey = draftKeyOf(goodPhoto);
  const badKey = draftKeyOf(badPhoto);
  const curveKey = draftKeyOf(curvePhoto);
  st.setItem(
    EDIT_DRAFTS_KEY,
    JSON.stringify({
      [goodKey]: { v: 1, at: 1000, pick: 'keep' },
      [badKey]: { v: 1, at: 2000, curve: { master: {} }, knobs: { exposure_ev: 0.5 } },
      [curveKey]: { v: 1, at: 3000, curve: { master: [[0, 0], [128, 150], [255, 255]] } },
    }),
  );

  const restorable = findRestorablePhotos([goodPhoto, badPhoto, curvePhoto], new Set(), st);
  assert.ok(restorable.some((p) => p.stem === 'R0010'), 'valid sibling draft must survive corrupt curve entry');
  assert.ok(restorable.some((p) => p.stem === 'R0011'), 'valid sibling fields on bad-curve entry survive');
  assert.ok(restorable.some((p) => p.stem === 'R0012'), 'valid curve draft must still restore');
});

test('S4-167: memory fallback takes precedence over stale localStorage value after quota write failure', async () => {
  const presets = await import('../../mobile/src/lib/export_presets.ts');
  const st = makeStorage();
  globalThis.localStorage = st;
  presets.resetPresetMemoryStorage();

  const created = presets.createUserExportPreset({
    name: '样式A',
    size: 'original',
    quality: 'high',
    border: { style: 'none', ratio: 'auto', bg: 'white', padding: 'm', text: 'none', note: '' },
    stamp: { enabled: false, dateFormat: 'ymd_slash', showTime: false, position: 'br', placement: 'photo', font: 'seg7', color: 'orange', size: 'medium' },
  });
  assert.equal(created.ok, true);

  st.setThrowSet(true);
  const renamed = presets.renameUserExportPreset(created.preset.id, '样式B');
  assert.equal(renamed.ok, true);
  const afterRename = presets.loadUserExportPresets();
  assert.equal(afterRename.length, 1);
  assert.equal(afterRename[0].name, '样式B', 'failed write must not be shadowed by stale localStorage value');

  // Delete under quota failure must not resurrect old value.
  presets.deleteUserExportPreset(created.preset.id);
  assert.equal(presets.loadUserExportPresets().length, 0);

  // When storage becomes writable again, subsequent write clears fallback cleanly.
  st.setThrowSet(false);
  const created2 = presets.createUserExportPreset({
    name: '样式C',
    size: 'large',
    quality: 'medium',
    border: { style: 'none', ratio: 'auto', bg: 'white', padding: 'm', text: 'none', note: '' },
    stamp: { enabled: false, dateFormat: 'ymd_slash', showTime: false, position: 'br', placement: 'photo', font: 'seg7', color: 'orange', size: 'medium' },
  });
  assert.equal(created2.ok, true);
  assert.equal(presets.loadUserExportPresets()[0].name, '样式C');
});

test('S4-198: saveExportHdr(false) sticks in memory when localStorage write throws', async () => {
  const prefs = await import('../../mobile/src/lib/prefs.ts');
  const st = makeStorage({ throwSet: true });
  globalThis.localStorage = st;

  assert.equal(prefs.loadExportHdr(), true);
  let observedInWatcher = null;
  const off = prefs.watchExportHdr(() => {
    observedInWatcher = prefs.loadExportHdr();
  });
  try {
    prefs.saveExportHdr(false);
    assert.equal(observedInWatcher, false, 'synchronous watcher must observe false instead of default true');
    assert.equal(prefs.loadExportHdr(), false);
    prefs.saveExportSize('medium');
    assert.equal(prefs.loadExportSize(), 'medium');
    prefs.saveExportQuality('low');
    assert.equal(prefs.loadExportQuality(), 'low');
    prefs.saveExportHalfframe('singles');
    assert.equal(prefs.loadExportHalfframe(), 'singles');
  } finally {
    off();
    globalThis.localStorage = makeStorage();
  }
});

test('S4-149: HdrFitHost clears inflight and drains pending when spawn/postMessage throws synchronously', async () => {
  const { HdrFitHost } = await import('../../mobile/src/core/hdr_fit_host.ts');
  let spawns = 0;
  const host = new HdrFitHost(() => {
    spawns += 1;
    if (spawns === 1) throw new Error('spawn boom');
    const port = {
      onmessage: null,
      onerror: null,
      terminated: false,
      postMessage(msg) {
        queueMicrotask(() => {
          port.onmessage?.({ data: { id: msg.id, ok: true, json: JSON.stringify({ ok: true, width: 2, height: 2 }), buffers: [new ArrayBuffer(4)] } });
        });
      },
      terminate() {
        port.terminated = true;
      },
    };
    return port;
  });

  const makeJob = () => ({
    sdr: new Uint8Array([1, 2, 3, 4]),
    width: 1,
    height: 1,
    dng: new ArrayBuffer(4),
    jpg: null,
    base: null,
    baseWidth: 0,
    baseHeight: 0,
    geometryJson: null,
    cropJson: null,
    box: null,
    frameLayoutJson: null,
    factor: 1,
  });

  await assert.rejects(() => host.request(makeJob()), /spawn boom/);
  const second = await Promise.race([
    host.request(makeJob()),
    new Promise((_, rej) => setTimeout(() => rej(new Error('S4-149 hung after first sync throw')), 300)),
  ]);
  assert.equal(second.ok, true);
  assert.equal(spawns, 2);
  host.stop();
});

test('S4-08: session-only camera recipe files (savedAt=null) are not labeled remembered', async () => {
  const { CamFilesController } = await import('../../mobile/src/app/book_camfiles.ts');
  const { camFilesCard, camFilesRowState } = await import('../../mobile/src/app/calib_ui.ts');
  const { renderStart } = await import('../../mobile/src/app/start.ts');

  const ctrl = new CamFilesController(
    {
      readFile: async (f) => await f.arrayBuffer(),
      readDat: async (bytes) => ({
        bytes,
        library: null,
        entries: new Uint8Array(24 * 552),
        summary: JSON.stringify({ generation: 266 }),
        listing: JSON.stringify({ units: {} }),
      }),
      saveCamFiles: async () => false,
    },
    { onBump() {}, onChanged() {} },
  );
  await ctrl.setDat(new File([new Uint8Array(16)], 'GXRCE.DAT'), 1, null);
  assert.ok(ctrl.dat);
  assert.equal(ctrl.dat.savedAt, null);

  const book = {
    dat: ctrl.dat,
    datBusy: false,
    datError: null,
    pack: null,
    packBusy: false,
    packError: null,
    loadingDefault: false,
    defaultError: null,
    onChange: () => () => {},
  };
  const api = { book: () => book, pickDat() {}, addPhotos() {}, pickCalib() {} };

  const rowText = camFilesRowState(api);
  assert.ok(!rowText.includes('已记住'), `row state must not claim remembered: ${rowText}`);
  assert.ok(rowText.includes('未保存') || rowText.includes('仅本次'), `row state should indicate session-only: ${rowText}`);

  const card = camFilesCard(api);
  assert.equal(card.dataset.camfiles, 'session');
  assert.ok(!card.textContent.includes('已记住'), `card must not claim remembered: ${card.textContent}`);

  const host = document.createElement('div');
  renderStart(host, api);
  const screen = host.querySelector('.screen');
  assert.equal(screen.dataset.camfiles, 'session');
  assert.ok(!host.textContent.includes('已记住'), `start page must not claim remembered: ${host.textContent}`);

  // Control: persisted dat (savedAt != null) keeps exact 'remembered' behavior.
  book.dat = { ...ctrl.dat, savedAt: 123456 };
  assert.equal(camFilesRowState(api), '相机配方文件已记住 · 第 266 代');
  assert.equal(camFilesCard(api).dataset.camfiles, 'remembered');
});

test('S4-112: Worker failing on module load is evicted instead of returned to idle queue', async () => {
  const { ThumbQueue } = await import('../../mobile/src/app/queue.ts');
  const OrigWorker = globalThis.Worker;
  let created = 0;
  let terminated = 0;
  globalThis.Worker = class BrokenModuleWorker {
    constructor() {
      created += 1;
      this.onmessage = null;
      this.onerror = null;
      this.failed = false;
    }
    postMessage() {
      if (!this.failed) {
        this.failed = true;
        queueMicrotask(() => this.onerror?.({ message: 'module load failed' }));
      }
      // Subsequent posts to a dead module worker never get any reply.
    }
    terminate() {
      terminated += 1;
    }
  };

  try {
    const q = new ThumbQueue(1);
    const r1 = await q.read(new File(['a'], 'A.JPG'));
    assert.equal(r1.ok, false);
    const r2 = await Promise.race([
      q.read(new File(['b'], 'B.JPG')),
      new Promise((_, rej) => setTimeout(() => rej(new Error('S4-112 hung posting to broken worker')), 300)),
    ]);
    assert.equal(r2.ok, false);
    assert.equal(created, 1, 'startup module failure must not enter respawn loop');
    assert.equal(terminated, 1, 'broken worker must be terminated');
    q.stop();
  } finally {
    globalThis.Worker = OrigWorker;
  }
});

test('S4-34: grid thumb pass does not reuse stale GPU JPG source across batches with same id & version', async () => {
  const { scheduleGridThumbPass } = await import('../../mobile/src/app/edited_thumb_render.ts');
  const { displayBitmapOf, forgetEditedThumb } = await import('../../mobile/src/app/edited_thumbs.ts');
  const { newPhoto } = await import('../../mobile/src/app/new_photo.ts');

  const OrigCreate = globalThis.createImageBitmap;
  globalThis.createImageBitmap = async (imgData) => ({
    width: imgData.width,
    height: imgData.height,
    tag: imgData.data[0],
    close() {},
  });

  try {
    const gpuSources = new Map();
    const engine = {
      hasSource: (k) => gpuSources.has(k),
      addJpg: (k, bmp) => {
        gpuSources.set(k, bmp);
      },
      thumb: async ({ source }) => {
        const bmp = gpuSources.get(source);
        return { w: 1, h: 1, data: new Uint8Array([bmp.marker, 0, 0, 255]) };
      },
    };

    const makePhoto = (marker, exposure) => {
      const p = newPhoto('r0001', 'R0001', 1000);
      p.version = 1;
      p.status = 'ready';
      p.jpg = new File([String(marker)], 'R0001.JPG');
      p.bitmap = { width: 100, height: 100, marker, close() {} };
      p.knobs.exposure_ev = exposure;
      return p;
    };

    let currentSession = 1;
    let currentPhoto = makePhoto(11, 0.5);
    const api = {
      session: () => currentSession,
      photo: (id) => (id === currentPhoto.id ? currentPhoto : undefined),
      book: () => ({ generationId: () => 0, dat: null }),
      lutBook: () => ({ get: () => undefined, renderToken: () => '' }),
    };

    scheduleGridThumbPass({ api, engine: () => engine, visibleIds: () => ['r0001'], isActive: () => true });
    await new Promise((r) => setTimeout(r, 140));
    const thumb1 = displayBitmapOf(currentPhoto, 0, null);
    assert.ok(thumb1);
    assert.equal(thumb1.tag, 11);

    // Second batch: cleared & re-imported different photo with same id='r0001', version=1.
    forgetEditedThumb('r0001');
    currentSession = 2;
    currentPhoto = makePhoto(99, 1.0);
    scheduleGridThumbPass({ api, engine: () => engine, visibleIds: () => ['r0001'], isActive: () => true });
    await new Promise((r) => setTimeout(r, 140));
    const thumb2 = displayBitmapOf(currentPhoto, 0, null);
    assert.ok(thumb2);
    assert.equal(thumb2.tag, 99, 'new batch photo must re-upload its own bitmap instead of reusing old batch GPU source');
  } finally {
    globalThis.createImageBitmap = OrigCreate;
  }
});

test('S4-35: EditorView.destroy commits unsettled slider drag before clearing photo and history', async () => {
  const { EditorView } = await import('../../mobile/src/app/editor.ts');
  const { newPhoto } = await import('../../mobile/src/app/new_photo.ts');

  const photo = newPhoto('p1', 'R0001', 1000);
  photo.status = 'ready';
  photo.jpg = new File(['x'], 'R0001.JPG');
  const host = document.createElement('div');
  const shell = document.createElement('div');
  shell.append(host);
  document.body.append(shell);

  const book = {
    dat: null,
    usableDatFor: () => null,
    unitStateFor: () => ({ state: 'none' }),
    unitState: () => ({ state: 'none' }),
    shelvesFor: () => null,
    mismatchFor: () => null,
    onChange: () => () => {},
    generationId: () => 0,
  };
  const api = {
    photos: () => [photo],
    photo: (id) => (id === photo.id ? photo : undefined),
    session: () => 1,
    book: () => book,
    lutBook: () => ({
      get: () => undefined,
      list: () => [],
      onChange: () => () => {},
      renderToken: () => '',
      lastNotice: () => ({ seq: 0, text: '' }),
      clearNotice() {},
    }),
    open() {},
    back() {},
    swipe() {},
    gap: () => 5,
    order: () => 'oldest',
    still: async () => null,
    readFull: async () => null,
    keepWarm() {},
    exportPhotos() {},
    markGone() {},
  };

  const fakeEngine = new Proxy(
    {
      frame: () => null,
      layerSize: () => null,
      hasSource: () => false,
      histogram: async () => null,
      thumb: async () => null,
    },
    { get: (target, prop) => (prop in target ? target[prop] : () => {}) },
  );

  const view = new EditorView(host, shell, api, fakeEngine);
  view.open(photo);
  const rangeInput = view.adjust?.panelEl().querySelector('input');
  assert.ok(rangeInput, 'compact adjust slider input must exist');
  rangeInput.value = '1.5';
  rangeInput.dispatchEvent(new Event('input'));
  assert.equal(photo.knobs.exposure_ev, 1.5);
  assert.equal(photo.rev, 0, 'unsettled input has not committed rev yet');

  view.destroy();
  assert.equal(photo.rev, 1, 'EditorView.destroy must commit unsettled adjust drag before clearing this.photo');
});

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
  return { shell, perf, app, setPhotos: (next) => { photos = next; } };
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
  const pA = mk('a', 'R0001');
  const pB = mk('b', 'R0002');
  const pC = mk('c', 'R0003');
  const h = makeExportHarness({ photos: [pA, pB, pC] });
  const flow = new ExportFlow(h.shell, h.app, h.perf);

  const started = [];
  const gates = new Map();
  flow.core.begin = () => {};
  flow.core.stop = () => {};
  flow.core.release = () => {};
  flow.core.sizes = async () => ({
    ok: true,
    json: JSON.stringify({ photo: [100, 100], sizes: { original: [100, 100] } }),
    source: 10000,
  });
  flow.core.run = (req) => {
    const name = req.jpg.name;
    started.push(name);
    return new Promise((resolve) => {
      gates.set(name, () =>
        resolve({ ok: true, file: new Uint8Array([1, 2]).buffer, result: { file_name: `${name}_gxr.jpg` }, shot: {}, ms: 1 }),
      );
    });
  };

  flow.startQuick(['a']);
  await new Promise((r) => setTimeout(r, 10));
  flow.startQuick(['b']);
  flow.startQuick(['c']);
  assert.deepEqual(started, ['R0001.JPG']);

  // Finish A -> transitions to ready, paint() pops B, cancels A (which synchronously triggers changed/paint!).
  gates.get('R0001.JPG')();
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(started, ['R0001.JPG', 'R0002.JPG'], 'B must launch next and C must stay queued, not be popped during A.cancel()');

  gates.get('R0002.JPG')();
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(started, ['R0001.JPG', 'R0002.JPG', 'R0003.JPG'], 'C must run after B finishes');

  gates.get('R0003.JPG')();
  await new Promise((r) => setTimeout(r, 20));
  const ready = flow.allReadyEntries(flow.current());
  assert.deepEqual(ready.map((e) => e.id).sort(), ['a', 'b', 'c']);
  flow.clear();
});

test('S4-45: editing an unshared photo after sharing chunk 1 never re-offers already-shared chunk 1 files', async () => {
  const { ExportFlow } = await import('../../mobile/src/app/export_ui.ts');
  const { newPhoto } = await import('../../mobile/src/app/new_photo.ts');

  // Force mobile share mode (touch + narrow viewport + navigator.canShare/share).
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
    flow.core.begin = () => {};
    flow.core.stop = () => {};
    flow.core.release = () => {};
    flow.core.sizes = async () => ({
      ok: true,
      json: JSON.stringify({ photo: [100, 100], sizes: { original: [100, 100] } }),
      source: 10000,
    });
    flow.core.run = async (req) => ({
      ok: true,
      file: new Uint8Array([1, 2, 3]).buffer,
      result: { file_name: `${req.jpg.name.replace('.JPG', '')}_gxr.jpg` },
      shot: {},
      ms: 1,
    });

    flow.startQuick(photos.map((p) => p.id));
    await flow.current()?.settled();
    await new Promise((r) => setTimeout(r, 10));

    // Share chunk 1 (first 20 files).
    h.shell.querySelector('[data-act="share"]').click();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(sharedBatches.length, 1);
    assert.equal(sharedBatches[0].length, 20, `chunk 1 got ${JSON.stringify(sharedBatches[0])}`);

    // Edit photo #22 (unshared) -> dropStale + re-plan must only offer photo #21, never #1..#20 again!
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
    flow.core.begin = () => {};
    flow.core.stop = () => {};
    flow.core.release = () => {};
    flow.core.sizes = async () => ({
      ok: true,
      json: JSON.stringify({ photo: [100, 100], sizes: { original: [100, 100] } }),
      source: 10000,
    });
    flow.core.run = async (req) => ({
      ok: true,
      file: new Uint8Array([7, 8]).buffer,
      result: { file_name: `${req.jpg.name.replace('.JPG', '')}_gxr.jpg` },
      shot: {},
      ms: 1,
    });

    flow.startQuick(['a', 'b']);
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(flow.current()?.phase, 'held', 'batch must hold after A due to holdAfter=1');

    // Edit A so the sole staged entry becomes stale -> must drop staged A without marking saved and resume B!
    pA.rev += 1;
    flow.onEdit();
    await new Promise((r) => setTimeout(r, 40));

    assert.equal(flow.current()?.phase, 'ready', 'batch must resume and finish B instead of wedging in held/stopped');
    assert.equal(flow.current()?.savedCount(), 0, 'invalidated unshared A must never be marked saved');
    const ready = flow.allReadyEntries(flow.current());
    assert.deepEqual(ready.map((e) => e.id), ['b']);
    flow.clear();
  } finally {
    delete globalThis.window.__devExport;
  }
});
