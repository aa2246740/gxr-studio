// PR 2 基线复现与回归测试：覆盖 S3-111, S3-106, S3-108, S3-112, S3-113, S3-17, S3-18, S3-19, S3-25, S3-67, S3-69, S3-74, S3-82。
import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const [modDir, scenario] = process.argv.slice(2);
const load = (name) => import(pathToFileURL(path.join(modDir, name)).href);

const dom = await import(pathToFileURL(path.join(path.dirname(modDir), 'mini_dom.mjs')).href);
dom.installDom();
globalThis.requestAnimationFrame = (fn) => setTimeout(() => fn(Date.now()), 0);
globalThis.cancelAnimationFrame = (id) => clearTimeout(id);
globalThis.URL.createObjectURL = () => 'blob:test';
globalThis.URL.revokeObjectURL = () => {};
globalThis.performance = globalThis.performance || { now: () => Date.now() };
globalThis.localStorage = globalThis.localStorage || {
  _m: new Map(),
  getItem(k) { return this._m.has(k) ? this._m.get(k) : null; },
  setItem(k, v) { this._m.set(k, String(v)); },
  removeItem(k) { this._m.delete(k); },
};

const keyEvent = (key, extra = {}) => Object.assign(new Event('keydown', { bubbles: true, cancelable: true }), { key, ...extra });
const flushTicks = async (n = 8) => {
  for (let i = 0; i < n; i += 1) await Promise.resolve();
};
const defer = () => {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
};

const baseEdit = (rev = 1, extra = {}) => ({
  rev,
  recipe: null,
  memory: {},
  lut: null,
  lut_gr4_bridge: false,
  adjust: { exposure_ev: 0, contrast: 0, highlight: 0, shadow: 0, wb: { warm: 0, tint: 0 } },
  curve: null,
  geometry: { straighten: 0, vertical: 0, horizontal: 0, distortion: 0 },
  frame: null,
  stamp: null,
  render: null,
  ...extra,
});
const baseCrop = (rev = 1, preset = 'original', rect = [0, 0, 1, 1]) => ({
  rev,
  preset,
  rect,
  angle_deg: 0,
  orientation: 'landscape',
  frame: { width: 640, height: 480 },
});
const makeView = (id = 'p1', extra = {}) => ({
  photo: { id, name: `${id}.JPG`, date: '2026-10-20', unit: 'qlaunch', has_raw: true },
  ed: {
    v2: true,
    rev: 1,
    frames: null,
    defaults: null,
    caps: { recipe: 'full', raw: true },
    meta: null,
    seq: 0,
    timer: null,
    ctl: null,
    urls: { final: null, uncropped: null },
    valid: null,
    label: null,
    error: null,
    busy: false,
    memory: {},
    lut: null,
    lutGr4Bridge: false,
    recipe: null,
    adj: {
      exposure_ev: 0, warm: 0, tint: 0, contrast: 0, highlight: 0, shadow: 0,
      whites: 0, black_point: 0, saturation: 0, vibrance: 0, texture: 0, clarity: 0,
      dehaze: 0, denoise_luma: 0, denoise_chroma: 0, vignette: 0,
    },
    curve: null,
    geometry: { straighten: 0, vertical: 0, horizontal: 0, distortion: 0 },
    frame: { style: 'none' },
    frameFrom: 'default',
    stamp: { enabled: false },
    stampFrom: 'default',
    render: null,
    warning: null,
  },
  crop: { ...baseCrop(1), rect: { x: 0, y: 0, w: 1, h: 1 } },
  disposed: false,
  undo: [],
  redo: [],
  pending: null,
  stageArea: document.createElement('div'),
  redrawSide() { this._redraws = (this._redraws || 0) + 1; },
  onChange() { this._changes = (this._changes || 0) + 1; },
  ...extra,
});

globalThis.apiBlobStub = async () => ({ blob: new Blob(['jpg']), headers: new Headers() });

if (scenario === 's3-111') {
  const preview = await load('preview.js');
  const saves = await load('saves.js');
  const { ApiError } = await load('api.js');

  let failEditPut = true;
  let failEditGet = true;
  let failCropGet = false;
  let serverEdit = baseEdit(1);
  let serverCrop = baseCrop(1);

  globalThis.apiStub = async (url, opts = {}) => {
    if (url.endsWith('/edit') && opts.method === 'PUT') {
      if (failEditPut) throw new ApiError(500, 'io_error', '写失败');
      serverEdit = { ...serverEdit, ...opts.body, rev: serverEdit.rev + 1 };
      return serverEdit;
    }
    if (url.endsWith('/edit')) {
      if (failEditGet) throw new ApiError(503, 'offline', '读编辑失败');
      return serverEdit;
    }
    if (url.endsWith('/crop')) {
      if (failCropGet) throw new ApiError(503, 'offline', '读裁剪失败');
      return serverCrop;
    }
    if (url.startsWith('/api/camdata') || url.endsWith('/caps')) return {};
    return {};
  };

  const view = makeView('p111');
  preview.syncRev(view, 1);
  view.ed.adj.exposure_ev = 1.5;
  const ok = await preview.persist(view, { adjust: preview.adjustBody(view.ed) });
  assert.equal(ok, false);
  assert.equal(saves.saveStatus('p111'), 'failed');

  // 1) GET /edit 失败时放弃修改：不得清除 failed 状态，flushPhotos 仍拒绝
  await preview.discardFailed(view);
  assert.equal(saves.saveStatus('p111'), 'failed', 'GET /edit 失败后必须保持 failed');
  await assert.rejects(() => saves.flushPhotos(['p111']));

  // 2) GET /edit 成功但 GET /crop 失败：不得清除 failed，也不得提前用服务端编辑覆盖未保存滑块值
  failEditGet = false;
  failCropGet = true;
  await preview.discardFailed(view);
  assert.equal(saves.saveStatus('p111'), 'failed', 'GET /crop 失败后必须保持 failed');
  assert.equal(view.ed.adj.exposure_ev, 1.5, 'GET /crop 失败时不得把未保存曝光覆盖回服务端值');

  // 3) 两者都成功且有裁剪失败记录时：恢复服务端裁剪并清除 failed
  failCropGet = false;
  const rec = saves.saveRecord('p111');
  rec.failed.crop = { preset: '1:1', rect: [0.1, 0.1, 0.8, 0.8] };
  view.crop = { ...baseCrop(1, '1:1'), rect: { x: 0.1, y: 0.1, w: 0.8, h: 0.8 } };
  serverCrop = baseCrop(1, 'original', [0, 0, 1, 1]);
  await preview.discardFailed(view);
  assert.notEqual(saves.saveStatus('p111'), 'failed', '两端重读成功后应清除 failed');
  assert.equal(view.crop.preset, 'original', '应以服务端裁剪覆盖未保存裁剪');
  assert.equal(view.ed.adj.exposure_ev, 0);

  // 4) 重读期间若有更新的写入失败到达，不能清掉新失败
  failEditPut = true;
  view.ed.adj.exposure_ev = 2.0;
  await preview.persist(view, { adjust: preview.adjustBody(view.ed) });
  const gate = defer();
  const prevApi = globalThis.apiStub;
  let intercepted = false;
  globalThis.apiStub = async (url, opts = {}) => {
    if (url.endsWith('/edit') && !opts.method && !intercepted) {
      intercepted = true;
      await gate.promise;
    }
    return prevApi(url, opts);
  };
  const discarding = preview.discardFailed(view);
  await flushTicks();
  // 在 discardFailed 等待 GET /edit 期间发起一笔新的失败写入
  view.ed.adj.contrast = 35;
  const newer = preview.persist(view, { adjust: preview.adjustBody(view.ed) });
  gate.resolve();
  await newer;
  await discarding;
  assert.equal(saves.saveStatus('p111'), 'failed', '放弃期间的新失败不能被旧放弃清除');
  assert.equal(view.ed.adj.exposure_ev, 2.0, '放弃期间有新失败写入时不得回写旧服务端曝光');
  assert.equal(view.ed.adj.contrast, 35, '放弃期间有新失败写入时不得回写旧服务端对比度');
  console.log(JSON.stringify({ ok: true }));
} else if (scenario === 's3-106') {
  const preview = await load('preview.js');
  const saves = await load('saves.js');
  const { openOffImageDialog } = await load('off_image.js');
  const { ApiError } = await load('api.js');

  let previewCalls = 0;
  globalThis.apiStub = async (url, opts = {}) => {
    if (url.endsWith('/edit') && opts.method === 'PUT') throw new ApiError(500, 'io_error', '磁盘写失败');
    if (url.startsWith('/api/off-image/preview')) {
      previewCalls += 1;
      return { ok: true, token: 'tok', bytes: 12000, quality: 85, preview_data_url: 'data:image/jpeg;base64,AA==' };
    }
    return {};
  };

  const view = makeView('p106');
  preview.syncRev(view, 1);
  view.ed.adj.exposure_ev = 1.2;
  await preview.persist(view, { adjust: preview.adjustBody(view.ed) });
  assert.equal(saves.saveStatus('p106'), 'failed');

  openOffImageDialog({ photo: view.photo });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(previewCalls, 0, '未保存失败时不得忽略错误并请求旧版关机图预览');
  const exportBtn = [...document.querySelectorAll('button')].find((b) => b.textContent.includes('导出'));
  assert.ok(exportBtn && exportBtn.disabled, '存在未保存错误时导出按钮应保持禁用');
  console.log(JSON.stringify({ ok: true }));
} else if (scenario === 's3-108') {
  const preview = await load('preview.js');
  const saves = await load('saves.js');
  const pasteCore = await load('paste_core.js');
  const pasteEdits = await load('paste_edits.js');
  const { ApiError } = await load('api.js');
  const { on } = await load('state.js');

  let failPut = true;
  let serverEdit = baseEdit(1, { lut: 'loglut1', lut_gr4_bridge: false });
  globalThis.apiStub = async (url, opts = {}) => {
    if (url.endsWith('/edit') && opts.method === 'PUT') {
      if (failPut) throw new ApiError(500, 'err', '写失败');
      serverEdit = { ...serverEdit, ...opts.body, rev: serverEdit.rev + 1 };
      return serverEdit;
    }
    if (url.endsWith('/edit')) return serverEdit;
    if (url === '/api/edits/paste') {
      return {
        results: [{
          id: 'p108b',
          status: 'applied',
          applied: ['recipe'],
          skipped: [],
          rev: 2,
          edit: baseEdit(2, { lut: 'loglut1', lut_gr4_bridge: true }),
          crop: null,
        }],
      };
    }
    return {};
  };

  const view = makeView('p108');
  view.ed.lut = 'loglut1';
  view.ed.lutGr4Bridge = true;
  preview.syncRev(view, 1);
  await preview.persist(view, { lut_gr4_bridge: true });
  // 模拟切走再回：界面状态先是关闭
  view.ed.lutGr4Bridge = false;
  on('save-retried', (e) => {
    if (e.detail.id === view.photo.id) preview.applyRetried(view, e.detail);
  });
  failPut = false;
  await saves.retrySaves('p108');
  assert.equal(view.ed.lutGr4Bridge, true, '重试成功后应把 lut_gr4_bridge=true 同步回视图');

  // 粘贴回包也应同步 lut_gr4_bridge
  const target = makeView('p108b');
  location.hash = '#/photo/p108b';
  pasteCore.setClipboard({ source: { recipe: null, lut: 'loglut1', lut_gr4_bridge: true }, groups: ['recipe'], from: { id: 'p108', name: 'src' } });
  await pasteEdits.pasteEdits(target);
  assert.equal(target.ed.lutGr4Bridge, true, '粘贴回包应同步 lut_gr4_bridge=true');
  console.log(JSON.stringify({ ok: true }));
} else if (scenario === 's3-112') {
  const saves = await load('saves.js');
  const rec = saves.saveRecord('p112');
  const gateA = defer();
  const gateB = defer();
  const gateRead = defer();
  let serverVal = 0;

  const pA = saves.enqueue(rec, async () => { await gateA.promise; serverVal = 1; });
  let readStartedVal = null;
  const reading = saves.readFresh('p112', async () => {
    readStartedVal = serverVal;
    if (readStartedVal < 2) await gateRead.promise;
    return readStartedVal;
  });
  await flushTicks();
  // 在 readFresh 等待 A 期间入队 B
  const pB = saves.enqueue(rec, async () => { await gateB.promise; serverVal = 2; });
  gateA.resolve();
  await flushTicks();
  // B 完成，再放行可能已发出的旧读
  gateB.resolve();
  await pA;
  await pB;
  gateRead.resolve();
  const result = await reading;
  assert.equal(result, 2, `readFresh 不得采用旧读结果 ${result}，应等到 B 完成后读到 2`);
  console.log(JSON.stringify({ ok: true }));
} else if (scenario === 's3-113') {
  const preview = await load('preview.js');
  const pasteCore = await load('paste_core.js');
  const pasteEdits = await load('paste_edits.js');

  const pasteGate = defer();
  const target = makeView('p113');
  preview.syncRev(target, 1);
  location.hash = '#/photo/p113';
  let serverRev = 1;

  globalThis.apiStub = async (url, opts = {}) => {
    if (url === '/api/edits/paste') {
      await pasteGate.promise;
      serverRev += 1;
      return {
        results: [{
          id: 'p113',
          status: 'applied',
          applied: ['adjust', 'frame'],
          skipped: [],
          rev: serverRev,
          edit: baseEdit(serverRev, { adjust: { exposure_ev: 1.0, wb: { warm: 0, tint: 0 } }, frame: { version: 2, style: 'gallery' } }),
          crop: null,
        }],
      };
    }
    if (url.endsWith('/edit') && opts.method === 'PUT') {
      serverRev += 1;
      return baseEdit(serverRev, { adjust: opts.body.adjust });
    }
    return {};
  };

  pasteCore.setClipboard({
    source: { adjust: { exposure_ev: 1.0 }, frame: { style: 'gallery' } },
    groups: ['adjust', 'frame'],
    from: { id: 'src113', name: 'src' },
  });
  const pasting = pasteEdits.pasteEdits(target);
  await flushTicks();
  // 粘贴在途期间用户把曝光改成 2.5 并保存
  target.ed.adj.exposure_ev = 2.5;
  const newer = preview.persist(target, { adjust: preview.adjustBody(target.ed) });
  pasteGate.resolve();
  await pasting;
  await newer;
  assert.equal(target.ed.adj.exposure_ev, 2.5, '粘贴回包不得用旧曝光覆盖粘贴在途后用户改的新曝光');
  assert.equal(target.ed.frame.style, 'gallery', '未被后续编辑的粘贴组（边框）仍应生效');

  // 2) 粘贴含 geometry 并附带服务端收框，但在途期间用户改过 geometry（即使写失败）：不得把旧粘贴几何对应的框套进本地
  const target2 = makeView('p113b');
  preview.syncRev(target2, 1);
  location.hash = '#/photo/p113b';
  const geomGate = defer();
  globalThis.apiStub = async (url, opts = {}) => {
    if (url === '/api/edits/paste') {
      await geomGate.promise;
      return {
        results: [{
          id: 'p113b',
          status: 'applied',
          applied: ['geometry'],
          skipped: [],
          rev: 2,
          edit: baseEdit(2, { geometry: { straighten: 5, vertical: 0, horizontal: 0, distortion: 0 } }),
          crop: baseCrop(2, 'free', [0.2, 0.2, 0.6, 0.6]),
        }],
      };
    }
    if (url.endsWith('/edit') && opts.method === 'PUT') throw new Error('offline');
    return {};
  };
  pasteCore.setClipboard({
    source: { geometry: { straighten: 5, vertical: 0, horizontal: 0, distortion: 0 } },
    groups: ['geometry'],
    from: { id: 'src113', name: 'src' },
  });
  const pasting2 = pasteEdits.pasteEdits(target2);
  await flushTicks();
  target2.ed.geometry = { straighten: -3, vertical: 0, horizontal: 0, distortion: 0 };
  const newerGeom = preview.persist(target2, { geometry: target2.ed.geometry });
  geomGate.resolve();
  await pasting2;
  await newerGeom;
  assert.equal(target2.ed.geometry.straighten, -3, '粘贴在途修改几何后不得被旧粘贴几何覆盖');
  assert.equal(target2.crop.preset, 'original', '粘贴在途修改几何后不得被旧粘贴几何对应的裁切框覆盖');
  console.log(JSON.stringify({ ok: true }));
} else if (scenario === 's3-17') {
  const preview = await load('preview.js');
  const { adjustPanel } = await load('adjust.js');

  const gateA = defer();
  const gateB = defer();
  let nPut = 0;
  globalThis.apiStub = async (url, opts = {}) => {
    if (url.endsWith('/edit') && opts.method === 'PUT') {
      nPut += 1;
      if (nPut === 1) await gateA.promise;
      else if (nPut === 2) await gateB.promise;
      return baseEdit(1 + nPut, { adjust: opts.body.adjust });
    }
    return {};
  };

  const view = makeView('p17');
  preview.syncRev(view, 1);
  const pane = adjustPanel(view);
  const contrastInput = pane.querySelector('input[aria-label="对比度"]');
  assert.ok(contrastInput);

  // 手势 A：0 -> 10 松手，写请求在途
  contrastInput.dispatchEvent(new Event('pointerdown'));
  contrastInput.value = '10';
  contrastInput.dispatchEvent(new Event('input'));
  contrastInput.dispatchEvent(new Event('pointerup'));
  assert.equal(view.ed.adj.contrast, 10);
  assert.equal(view.undo.length, 1);

  // 手势 B：A 未返回前按下开始（起点 10）
  contrastInput.dispatchEvent(new Event('pointerdown'));
  assert.ok(view.pending, '手势 B 按下后应持有 pending 快照');

  // A 返回！不得清空 B 的 pending
  gateA.resolve();
  await flushTicks(12);
  assert.ok(view.pending, '手势 A 保存返回不得清空正在进行的手势 B 的 pending 快照');

  // B 拖到 20 松手
  contrastInput.value = '20';
  contrastInput.dispatchEvent(new Event('input'));
  contrastInput.dispatchEvent(new Event('pointerup'));
  gateB.resolve();
  await flushTicks(12);
  assert.equal(view.ed.adj.contrast, 20);
  assert.equal(view.undo.length, 2, '两次拖动应记录两步撤销');
  preview.undoChange(view);
  assert.equal(view.ed.adj.contrast, 10, '撤销一次应回到 10 而非跳回 0');
  console.log(JSON.stringify({ ok: true }));
} else if (scenario === 's3-18') {
  const domMod = await load('dom.js');
  const fs = await import('node:fs');
  // 替换 viewer.js 为最小可观测 undo/redo 替身，测试真实 app.js 的 bindGlobalKeys 模态守卫
  fs.writeFileSync(path.join(modDir, 'viewer.js'), `
let u = 0, r = 0;
export const TABS = [];
export const counts = () => ({ u, r });
export async function renderViewer() {}
export function refreshPanes() {}
export function viewerKeys() { return { undo: () => { u += 1; return true; }, redo: () => { r += 1; return true; }, down: () => false }; }
export function leaveViewer() {}
export function exportCurrentPhoto() {}
export function refreshViewerPhoto() {}
export function currentView() { return null; }
`);
  for (const id of ['view', 'banner', 'card-status', 'btn-export-top', 'btn-settings', 'btn-help', 'card-chip', 'titlebar']) {
    const el = document.createElement('div');
    el.id = id;
    document.body.append(el);
  }
  globalThis.apiStub = async (url) => {
    if (url === '/api/settings') return { library_dir: '/tmp/lib', export_dir: '/tmp/exp' };
    if (url === '/api/prefs') return {};
    if (url === '/api/cards') return [];
    if (url === '/api/cards/status') return { access_denied: false };
    return {};
  };
  location.hash = '#/photo/a18';
  await load('app.js');
  const viewerMod = await load('viewer.js');
  await new Promise((r) => setTimeout(r, 20));

  // 打开模态框后按 Ctrl+Z / Ctrl+Y：不得改写背后照片
  const close = domMod.openModal('快捷键', document.createElement('div'));
  assert.equal(domMod.modalOpen(), true);
  document.dispatchEvent(keyEvent('z', { ctrlKey: true }));
  document.dispatchEvent(keyEvent('y', { ctrlKey: true }));
  assert.deepEqual(viewerMod.counts(), { u: 0, r: 0 }, '模态框打开时 Ctrl+Z / Ctrl+Y 不得触发背景照片撤销/重做');

  // 负对照：关掉模态框后 Ctrl+Z 照常工作
  close();
  assert.equal(domMod.modalOpen(), false);
  document.dispatchEvent(keyEvent('z', { ctrlKey: true }));
  assert.equal(viewerMod.counts().u, 1, '关闭模态框后 Ctrl+Z 应恢复生效');
  console.log(JSON.stringify({ ok: true }));
} else if (scenario === 's3-19') {
  const { openMenu, closeMenus } = await load('crop.js');
  const anchor = document.createElement('button');
  anchor.getBoundingClientRect = () => ({ left: 10, bottom: 20, top: 0, right: 80, width: 70, height: 20 });
  document.body.append(anchor);
  openMenu(anchor, [{ title: '比例', items: [{ id: '1:1', label: '1:1', on: true }, { id: '3:2', label: '3:2', on: false }] }], () => {});
  const menu = document.querySelector('.menu');
  assert.ok(menu);
  for (const key of ['ArrowDown', 'ArrowUp']) {
    let stopped = false;
    const ev = keyEvent(key);
    ev.stopPropagation = () => { stopped = true; };
    menu.dispatchEvent(ev);
    assert.equal(stopped, true, `裁剪菜单按 ${key} 时必须 stopPropagation 阻止冒泡到 document 触发拉直快捷键`);
  }
  closeMenus();
  console.log(JSON.stringify({ ok: true }));
} else if (scenario === 's3-25') {
  const { film } = await load('finish_frame_objects.js');
  const metrics = {
    upm: () => 1000,
    glyph: () => [600, [0, 0, 600, 720]],
    ascent: (_f, px) => px * 0.9,
  };
  const out = film(100, 2, { style: 'film', fmt: '135', table: 'light' }, { date: '2026-10-20' }, metrics, null);
  assert.ok(out && Number.isFinite(out.width) && Number.isFinite(out.height) && out.width > 0 && out.height > 0, '100x2 135 胶片版面应在有限步内返回');
  // 负对照：正常尺寸仍有打孔对象
  const normal = film(1200, 800, { style: 'film', fmt: '135', table: 'light' }, { date: '2026-10-20' }, metrics, null);
  assert.ok(normal.items.some((it) => it.k === 'hole'), '正常尺寸 135 胶片仍应保留打孔');
  console.log(JSON.stringify({ ok: true, w: out.width, h: out.height }));
} else if (scenario === 's3-67') {
  const { openUploadDialog } = await load('frame_logo_ui.js');
  const slowA = defer();
  const fastB = defer();
  const pngHeader = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  const makeFakeFile = (name, size = 128) => ({
    name,
    size,
    type: 'image/png',
    slice: () => ({ arrayBuffer: async () => pngHeader.buffer }),
  });

  // 替换 URL.createObjectURL、ImageData 与 Image 模拟 A 慢解码、B 快解码
  globalThis.URL.createObjectURL = (file) => `blob:${file.name}`;
  globalThis.ImageData = class FakeImageData {
    constructor(data, width, height) { this.data = data; this.width = width; this.height = height; }
  };
  globalThis.Image = class FakeImage {
    set src(url) {
      this.naturalWidth = 100;
      this.naturalHeight = 100;
      const gate = url === 'blob:slowA.png' ? slowA.promise : fastB.promise;
      gate.then(() => this.onload?.());
    }
  };
  const origCreate = document.createElement.bind(document);
  document.createElement = (tag) => {
    const el = origCreate(tag);
    if (tag === 'canvas') {
      el.getContext = () => ({
        clearRect() {},
        drawImage() {},
        putImageData() {},
        getImageData: (x, y, w, h) => ({ width: w, height: h, data: new Uint8ClampedArray(w * h * 4).fill(255) }),
      });
    }
    return el;
  };

  let uploadedName = null;
  globalThis.apiStub = async (url, opts = {}) => {
    if (url.startsWith('/api/logos?')) {
      uploadedName = opts.body?.name ?? null;
      return { logo: { id: 'l1', name: 'B' }, logos: [] };
    }
    return {};
  };

  const view = makeView('p67');
  openUploadDialog(view, () => {});
  const fileInput = [...document.querySelectorAll('input')].find((el) => el.type === 'file');
  assert.ok(fileInput);

  // 先选慢文件 A
  fileInput.files = [makeFakeFile('slowA.png')];
  fileInput.dispatchEvent(new Event('change'));
  await flushTicks();

  // 再选快文件 B，让 B 先完成
  fileInput.files = [makeFakeFile('fastB.png')];
  fileInput.dispatchEvent(new Event('change'));
  fastB.resolve();
  await flushTicks(12);

  // 然后 A 迟到完成：不得覆盖已选中的 B
  slowA.resolve();
  await flushTicks(12);

  const saveBtn = [...document.querySelectorAll('button')].find((b) => b.textContent.includes('保存'));
  assert.ok(saveBtn && !saveBtn.disabled);
  saveBtn.click();
  await flushTicks(12);
  assert.equal(uploadedName, 'fastB.png', `迟到的 slowA 不得覆盖 fastB，实际上传=${uploadedName}`);
  console.log(JSON.stringify({ ok: true }));
} else if (scenario === 's3-69') {
  const catalog = await load('logo_catalog.js');
  let calls = 0;
  let sentIfNoneMatch = null;
  globalThis.fetch = async (_url, opts = {}) => {
    calls += 1;
    sentIfNoneMatch = opts.headers?.['If-None-Match'] ?? null;
    if (calls === 1) {
      return {
        status: 200,
        ok: true,
        headers: new Headers({ ETag: '"etag-1"' }),
        async json() { throw new Error('body truncated'); },
      };
    }
    if (sentIfNoneMatch === '"etag-1"') {
      return { status: 304, ok: false, headers: new Headers() };
    }
    return {
      status: 200,
      ok: true,
      headers: new Headers({ ETag: '"etag-1"' }),
      async json() { return { logos: [{ id: 'l1', name: 'Mark', w: 64, h: 64, coverage: 0.5, opaque: false, lum: 0.2 }] }; },
    };
  };

  await assert.rejects(() => catalog.ensureLogosLoaded());
  assert.equal(catalog.logosLoaded(), false);
  // 第二次必须不发脏 ETag（且若收到 304 也不得把未加载状态当成功缓存）
  await catalog.ensureLogosLoaded();
  assert.equal(sentIfNoneMatch, null, '首次正文读取失败后不得缓存 ETag 并发送 If-None-Match');
  assert.equal(catalog.logosLoaded(), true);
  assert.equal(catalog.getLogoList().length, 1);
  console.log(JSON.stringify({ ok: true }));
} else if (scenario === 's3-74') {
  // 替换 gpu/engine.js 为 3 槽 LRU 替身验证淘汰后表重下失败不陷入无间隔死循环
  const fs = await import('node:fs');
  fs.writeFileSync(path.join(modDir, 'gpu', 'engine.js'), `
export const expands = () => false;
export const validRect = () => [0, 0, 1, 1];
export const canvasOf = (_g, s) => s;
export class Engine {
  constructor() { this.luts = new Map(); this.sources = new Map(); this.cur = null; }
  static async create() { return new Engine(); }
  hasSource(k) { return this.sources.has(k); }
  sourceSize(k) { return this.sources.get(k) || { w: 640, h: 480 }; }
  addJpg(k) { this.sources.set(k, { w: 640, h: 480 }); }
  hasLut(k) { return this.luts.has(k); }
  addLut(k) {
    this.luts.set(k, true);
    if (this.luts.size > 3) this.luts.delete(this.luts.keys().next().value);
  }
  currentKey() { return this.cur; }
  finalSize() { return { w: 640, h: 480 }; }
  canvasSize() { return { w: 640, h: 480 }; }
  show(k) { this.cur = k; }
  setLook() {}
  setGeometry() {}
  setView() {}
  setDisplayAspect() {}
  setClipOverlay() {}
  setOutput() {}
  attach() {}
  detach() {}
  schedule() {}
  isLost = false;
}
`);
  const { state } = await load('state.js');
  state.settings = { gpu_preview: true };
  Object.defineProperty(globalThis, 'navigator', { value: { gpu: {} }, configurable: true });
  const gpuStage = await load('gpu_stage.js');
  let failLut1 = false;
  let lut1Requests = 0;

  globalThis.apiStub = async (url) => {
    if (url.endsWith('/gpu')) return { enabled: true, raw_reason: 'no_raw', jpg: { url: '/api/photos/p74/original', layer: [640, 480], full: [640, 480] } };
    if (url.endsWith('/gpu/box')) return { box: [0, 0, 1, 1], valid: [0, 0, 1, 1] };
    return {};
  };
  globalThis.fetch = async (url) => {
    if (url.includes('/api/luts/lut1/table')) {
      lut1Requests += 1;
      if (failLut1) return { ok: false, status: 500, headers: new Headers() };
    }
    const m = /\/api\/luts\/(lut\d+)\/table/.exec(url);
    if (m) {
      const id = m[1];
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'X-GXR-Lut': encodeURIComponent(JSON.stringify({ key: `${id}@v1`, table8: true, size: 17 })) }),
        async arrayBuffer() { return new ArrayBuffer(16); },
      };
    }
    return {
      ok: true,
      status: 200,
      headers: new Headers({ 'Content-Type': 'image/jpeg' }),
      async blob() { return new Blob(['jpg']); },
    };
  };
  globalThis.createImageBitmap = async () => ({ width: 640, height: 480, close() {} });

  const view = makeView('p74');
  view.gpuStage = document.createElement('canvas');
  const ctx = { stage: 'final', recipe: null, adjust: {}, curve: null, geometry: {}, crop: null, geometryKey: '0' };
  const runUntilSettled = async (limit = 12) => {
    let last = null;
    for (let i = 0; i < limit; i += 1) {
      let called = false;
      const p = defer();
      last = gpuStage.route(view, ctx, () => { called = true; p.resolve(); });
      if (last !== 'wait') return last;
      await Promise.race([p.promise, new Promise((r) => setTimeout(r, 20))]);
      if (!called) await flushTicks(6);
    }
    return last;
  };

  for (const id of ['lut1', 'lut2', 'lut3', 'lut4']) {
    view.ed.lut = id;
    let mode = null;
    for (let attempt = 0; attempt < 15; attempt += 1) {
      const p = defer();
      mode = gpuStage.route(view, ctx, () => p.resolve());
      if (mode === 'gpu') break;
      await Promise.race([p.promise, new Promise((r) => setTimeout(r, 20))]);
    }
    assert.equal(mode, 'gpu', `${id} 首次应正常走 gpu`);
  }
  // 此时 lut1 已被 Engine 的 3 槽 LRU 淘汰，但 lutMeta 仍保留它
  failLut1 = true;
  lut1Requests = 0;
  view.ed.lut = 'lut1';
  let reruns = 0;
  let lastMode = null;
  const trigger = () => {
    reruns += 1;
    if (reruns > 8) return;
    lastMode = gpuStage.route(view, ctx, trigger);
  };
  lastMode = gpuStage.route(view, ctx, trigger);
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(lastMode, 'server', '被淘汰 LUT 重下失败后应退回 server');
  assert.equal(lut1Requests, 1, `被淘汰 LUT 重下失败不应反复请求，实际请求次数=${lut1Requests}`);
  console.log(JSON.stringify({ ok: true }));
} else if (scenario === 's3-82') {
  const { renderLutPage } = await load('lut.js');
  let savedJobId = null;
  let sources = [
    { id: 'qA', unit: 'jlaunch', coverage: { train: 10, photo_iso200: 5, photo_other_iso: 5 }, missing: [] },
    { id: 'qB', unit: 'jlaunch', coverage: { train: 12, photo_iso200: 6, photo_other_iso: 6 }, missing: [] },
  ];
  const doneJob = (id) => ({
    job_id: id,
    state: 'done',
    unit: 'jlaunch',
    result: {
      candidates: [{
        unit: 'jlaunch',
        similarity: 96,
        recipe: { base: 'std', levels: {} },
        quality: { state: 'passed', failures: [], missing: [] },
        fit: { holdout: { median: 0.9 } },
      }],
    },
  });
  globalThis.apiStub = async (url, opts = {}) => {
    if (url === '/api/lut/spaces') {
      return {
        spaces: [{ id: 'srgb', label: 'sRGB' }],
        units: [{ id: 'jlaunch', label: 'A12 50mm', fit_supported: true }],
      };
    }
    if (url === '/api/my-recipes' && !opts.method) return { recipes: [], legacy_unmigrated: 0 };
    if (url === '/api/my-recipes' && opts.method === 'POST') {
      savedJobId = opts.body?.job_id ?? null;
      return { id: 'r1', name: 'Test', recipe: { unit: 'jlaunch' } };
    }
    if (url === '/api/lut/quality' && !opts.method) return { sources };
    if (url === '/api/lut/quality' && opts.method === 'POST') {
      const next = { id: 'qC', unit: 'jlaunch', coverage: { train: 14, photo_iso200: 7, photo_other_iso: 7 }, missing: [] };
      sources = [...sources, next];
      return next;
    }
    if (url === '/api/luts') {
      return {
        groups: [],
        luts: [{
          cube_id: 'c1', name: 'Test', filename: 'test.cube', title: 'Test', kind: '3d', size_3d: 17,
          input_space: 'srgb', default_input_space: 'srgb', output_space: 'srgb', output_gamut: '',
        }],
      };
    }
    if (url.startsWith('/api/photos')) return [];
    if (url === '/api/lut/fit' && opts.method === 'POST') return { job_id: 'jobA', state: 'running', unit: 'jlaunch' };
    if (url === '/api/lut/fit/jobA') return doneJob('jobA');
    return {};
  };

  const root = document.createElement('div');
  document.body.append(root);
  renderLutPage(root);
  await new Promise((r) => setTimeout(r, 30));

  // 点击列表选中 LUT 并启动拟合 qA，等轮询落到 done
  const useBtn = [...root.querySelectorAll('button')].find((b) => b.textContent.includes('Test'));
  assert.ok(useBtn, '应能选中测试 LUT');
  useBtn.click();
  await new Promise((r) => setTimeout(r, 30));
  const startBtn = [...root.querySelectorAll('button')].find((b) => b.textContent.includes('生成完整配方'));
  assert.ok(startBtn, '应出现生成完整配方按钮');
  startBtn.click();
  await new Promise((r) => setTimeout(r, 850));
  const saveDoneBtn = [...root.querySelectorAll('button')].find((b) => b.textContent.includes('保存本机完整配方'));
  assert.ok(saveDoneBtn, 'qA 拟合完成后应显示保存配方结果页');

  // 1) 切换质量包从 qA 到 qB：必须清除 qA 的完成态并恢复生成按钮
  const qSel = [...root.querySelectorAll('select')].find((s) => s.getAttribute('aria-label') === '私有质量输入');
  assert.ok(qSel && !qSel.disabled, '应找到可交互的私有质量输入选择器');
  qSel.value = 'qB';
  qSel.dispatchEvent(new Event('change'));
  await flushTicks(10);

  const startBtnAfter = [...root.querySelectorAll('button')].find((b) => b.textContent.includes('生成完整配方'));
  assert.ok(startBtnAfter, '切换质量包为 qB 后必须清掉旧 qA 完成态并重新显示生成按钮');
  assert.equal([...root.querySelectorAll('button')].find((b) => b.textContent.includes('保存本机完整配方')), undefined);

  // 2) 再跑完一轮后通过「导入私有质量包」切到新包 qC：同样必须清掉旧完成态
  startBtnAfter.click();
  await new Promise((r) => setTimeout(r, 850));
  assert.ok([...root.querySelectorAll('button')].find((b) => b.textContent.includes('保存本机完整配方')));
  const pathInput = [...root.querySelectorAll('input')].find((el) => el.getAttribute('aria-label') === '私有质量包路径');
  pathInput.value = '/tmp/qC';
  pathInput.dispatchEvent(new Event('input'));
  const importBtn = [...root.querySelectorAll('button')].find((b) => b.textContent === '导入');
  assert.ok(importBtn && !importBtn.disabled);
  importBtn.click();
  await new Promise((r) => setTimeout(r, 30));
  assert.ok([...root.querySelectorAll('button')].find((b) => b.textContent.includes('生成完整配方')), '导入新质量包 qC 后也应清除旧拟合结果');
  assert.equal(savedJobId, null);
  console.log(JSON.stringify({ ok: true }));
} else {
  throw new Error(`unknown scenario: ${scenario}`);
}
process.exit(0);
