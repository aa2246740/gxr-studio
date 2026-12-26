// camfiles-once 单元测试：库目录 ID 提取、不匹配判定规则、「未校准」文案拆分与过时提示清理。

import assert from 'node:assert/strict';
import test from 'node:test';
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

test('camfiles: extractLibraryCatalogId reads GXRFX.BIN[84:89] as lowercase 10-hex', async () => {
  const { extractLibraryCatalogId, camFilesRememberedLabel } = await import('../../mobile/src/lib/camfiles.ts');
  const buf = new Uint8Array(128);
  buf.set([0x0c, 0xcc, 0x86, 0xc1, 0x9b], 84);
  assert.equal(extractLibraryCatalogId(buf.buffer), '0ccc86c19b');
  assert.equal(extractLibraryCatalogId(buf), '0ccc86c19b');
  assert.equal(extractLibraryCatalogId(new Uint8Array(88).buffer), null);
  assert.equal(extractLibraryCatalogId(null), null);
  assert.equal(camFilesRememberedLabel(266), '已记住 · 第 266 代');
  assert.equal(camFilesRememberedLabel(null), '已记住');
});

test('camfiles: describeCamFilesMismatch distinguishes library gen, catalog id, unknown future id, and allows g262/g266 same-lib', async () => {
  const { describeCamFilesMismatch } = await import('../../mobile/src/lib/camfiles.ts');
  const { parseRecipeTag } = await import('../../mobile/src/lib/recipe_tags.ts');

  const kubikTag = parseRecipeTag('GXR1 0ccc86c19b 50 68 879999999-');
  const kubikBaseTag = parseRecipeTag('GXR1 0ccc86c19b 50 01 A99999999-');
  const forteTag = parseRecipeTag('GXR1 e401e454a6 50 71 AA9999999-');
  const drTag = parseRecipeTag('GXR1 6bc10fc11e 28 75 A99999999-');
  const dr2Tag = parseRecipeTag('GXR1 6bc10fc11e 50 86 AA9999999-');
  const gen2SpctraTag = parseRecipeTag('GXR1 b3f1ae9a05 28 27 A99999999-');
  const gen2Dr1Tag = parseRecipeTag('GXR1 b3f1ae9a05 28 72 AA9999999-');
  const gen2Dr2Tag = parseRecipeTag('GXR1 b3f1ae9a05 MT 85 A99999999-');
  const gen2OobTag = parseRecipeTag('GXR1 b3f1ae9a05 50 86 A99999999-');
  const g176Tag = parseRecipeTag('GXR1 d25d2f0a68 50 01');
  const futureTag = parseRecipeTag('GXR1 deadbeef01 50 06 A99999999-');

  assert.equal(forteTag?.name, 'Forte Chrm');
  assert.equal(forteTag?.levels?.contrast, 1);
  assert.equal(drTag?.name, 'Forte DR1');
  assert.equal(dr2Tag?.name, 'Forte DR2');
  assert.equal(dr2Tag?.levels?.contrast, 1);
  assert.equal(gen2SpctraTag?.name, 'Leica Spctra');
  assert.equal(gen2Dr1Tag?.name, 'Forte DR1');
  assert.equal(gen2Dr1Tag?.levels?.contrast, 1);
  assert.equal(gen2Dr2Tag?.name, 'Forte DR2');
  assert.equal(gen2OobTag?.name, null);

  // Same-library firmware update (g262 DAT + KUBIK lib serving g266 KUBIK photo): valid, not a mismatch.
  assert.equal(describeCamFilesMismatch(kubikTag, { generation: 262, libraryCatalogId: '0ccc86c19b' }), null);
  assert.equal(describeCamFilesMismatch(kubikTag, { generation: 266, libraryCatalogId: '0ccc86c19b' }), null);
  assert.equal(describeCamFilesMismatch(forteTag, { generation: 267, libraryCatalogId: 'e401e454a6' }), null);
  assert.equal(describeCamFilesMismatch(forteTag, { generation: 280, libraryCatalogId: 'e401e454a6' }), null);
  assert.equal(describeCamFilesMismatch(drTag, { generation: 280, libraryCatalogId: '6bc10fc11e' }), null);
  assert.equal(describeCamFilesMismatch(gen2SpctraTag, { generation: 280, libraryCatalogId: 'b3f1ae9a05' }), null);
  assert.equal(describeCamFilesMismatch(gen2Dr1Tag, { generation: 280, libraryCatalogId: 'b3f1ae9a05' }), null);
  // No tag on photo: never a mismatch.
  assert.equal(describeCamFilesMismatch(null, { generation: 158, libraryCatalogId: null }), null);

  // Cross library generation: remembered single-file g158 or g176 vs g266 KUBIK photo.
  assert.equal(describeCamFilesMismatch(kubikTag, { generation: 158, libraryCatalogId: null })?.reason, 'library_generation');
  assert.equal(describeCamFilesMismatch(kubikTag, { generation: 176, libraryCatalogId: 'd25d2f0a68' })?.reason, 'library_generation');
  assert.equal(describeCamFilesMismatch(g176Tag, { generation: 266, libraryCatalogId: '0ccc86c19b' })?.reason, 'library_generation');
  assert.equal(describeCamFilesMismatch(g176Tag, { generation: 280, libraryCatalogId: '6bc10fc11e' })?.reason, 'library_generation');

  // Same library_generation (178) but different catalog_identity: non-KUBIK g185 / g250 vs KUBIK photo, and KUBIK vs FORTE vs DR r2.
  assert.equal(describeCamFilesMismatch(kubikTag, { generation: 185, libraryCatalogId: '6a3a5a3c02' })?.reason, 'catalog_identity');
  assert.equal(describeCamFilesMismatch(kubikBaseTag, { generation: 250, libraryCatalogId: '6adf847602' })?.reason, 'catalog_identity');
  assert.equal(describeCamFilesMismatch(forteTag, { generation: 267, libraryCatalogId: '0ccc86c19b' })?.reason, 'catalog_identity');
  assert.equal(describeCamFilesMismatch(kubikTag, { generation: 267, libraryCatalogId: 'e401e454a6' })?.reason, 'catalog_identity');
  assert.equal(describeCamFilesMismatch(drTag, { generation: 280, libraryCatalogId: 'e401e454a6' })?.reason, 'catalog_identity');
  assert.equal(describeCamFilesMismatch(forteTag, { generation: 280, libraryCatalogId: '6bc10fc11e' })?.reason, 'catalog_identity');
  assert.equal(describeCamFilesMismatch(gen2Dr1Tag, { generation: 280, libraryCatalogId: '6bc10fc11e' })?.reason, 'catalog_identity');
  assert.equal(describeCamFilesMismatch(drTag, { generation: 280, libraryCatalogId: 'b3f1ae9a05' })?.reason, 'catalog_identity');
  assert.equal(describeCamFilesMismatch(g176Tag, { generation: 280, libraryCatalogId: 'b3f1ae9a05' })?.reason, 'library_generation');

  // Unknown / future catalog identity.
  assert.equal(describeCamFilesMismatch(futureTag, { generation: 266, libraryCatalogId: '0ccc86c19b' })?.reason, 'unknown_catalog');
});

test('recipe_band: splits no-calibration warning from ISO out-of-range neutral prediction and removes old copy', async () => {
  const { readFileSync } = await import('node:fs');
  const { recipeStatusSpec } = await import('../../mobile/src/app/recipe_band.ts');
  const base = {
    raw: true,
    dat: true,
    photoUnit: 'jlaunch',
    unit: 'jlaunch',
    iso: 200,
    state: { state: 'ready' },
    adopted: null,
    camError: null,
  };

  // No calibration at all -> warning tile 「未校准」
  const noCal = recipeStatusSpec({ ...base, state: { state: 'none' } }, false, false);
  assert.equal(noCal?.stateAttr, 'no-calibration');
  assert.equal(noCal?.tone, 'warn');
  assert.equal(noCal?.label, '未校准');

  // Calibrated, but photo ISO outside real-shot calibrated range (ISO 1250) -> neutral dim tile 「校准范围外（推算）」
  const isoOut = recipeStatusSpec({ ...base, iso: 1250 }, false, false);
  assert.equal(isoOut?.stateAttr, 'uncalibrated');
  assert.equal(isoOut?.tone, 'dim');
  assert.equal(isoOut?.label, '校准范围外（推算）');

  // Calibrated + datError -> still warns and preserves stateAttr='uncalibrated'
  const datErr = recipeStatusSpec(base, false, true);
  assert.equal(datErr?.stateAttr, 'uncalibrated');
  assert.equal(datErr?.tone, 'warn');

  // Misleading 「每张卡选一次就行」 must be removed from recipe_band.ts.
  const src = readFileSync(new URL('../../mobile/src/app/recipe_band.ts', import.meta.url), 'utf8');
  assert.equal(src.includes('每张卡选一次就行'), false, 'recipe_band.ts must not contain 「每张卡选一次就行」');
});

test('book_camfiles: corrupt stored record is tombstoned on restore so next launch skips readDat', async () => {
  const { CamFilesController } = await import('../../mobile/src/app/book_camfiles.ts');
  let stored = {
    dat: new Uint8Array(64).buffer,
    datName: 'GXRCE.DAT',
    library: null,
    generation: 266,
    libraryHash: null,
    catalogId: null,
    savedAt: 1000,
  };
  let readDatCalls = 0;
  let deleteCalls = [];
  const io = {
    async readFile() { return null; },
    async readDat() {
      readDatCalls += 1;
      throw new Error('corrupt dat');
    },
    async loadCamFiles() {
      return stored && stored.dat ? stored : null;
    },
    async deleteCamFiles(at) {
      deleteCalls.push(at);
      if (at > stored.savedAt) {
        stored = { ...stored, dat: null, datName: '', library: null, savedAt: at };
        return true;
      }
      return false;
    },
    async camFilesWatermark() {
      return stored.savedAt;
    },
  };
  const host = { onBump() {}, onChanged() {} };

  const c1 = new CamFilesController(io, host);
  await c1.restore();
  assert.equal(c1.dat, null);
  assert.equal(readDatCalls, 1);
  assert.equal(deleteCalls.length, 1, 'corrupt restore must tombstone IndexedDB row');
  assert.ok(deleteCalls[0] > 1000);
  assert.equal(stored.dat, null);

  // Next launch: row is tombstoned, so readDat is never called again.
  const c2 = new CamFilesController(io, host);
  await c2.restore();
  assert.equal(c2.dat, null);
  assert.equal(readDatCalls, 1, 'next launch must not re-parse tombstoned corrupt bytes');
});

test('book_camfiles: stale out-of-order readDat with same DAT bytes never overwrites remembered library', async () => {
  const { readFileSync } = await import('node:fs');
  const { CamFilesController } = await import('../../mobile/src/app/book_camfiles.ts');
  const { extractLibraryCatalogId } = await import('../../mobile/src/lib/camfiles.ts');
  const { libraryFor, rememberLibrary } = await import('../../mobile/src/core/api.ts');
  const { ExportCore } = await import('../../mobile/src/core/export_api.ts');

  const makeLib = (hex) => {
    const buf = new Uint8Array(96);
    for (let i = 0; i < 5; i += 1) buf[84 + i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
    return buf.buffer;
  };
  const sameDat = new Uint8Array([1, 2, 3, 4, 26, 7, 8, 9]).buffer;
  const kubikLib = makeLib('0ccc86c19b');
  const forteLib = makeLib('e401e454a6');
  const makeRead = (bytes, lib) => ({
    summary: JSON.stringify({ generation: 267 }),
    listing: JSON.stringify({ units: [] }),
    entries: new Uint8Array(24 * 552),
    bytes,
    library: lib,
  });
  const deferred = () => {
    let resolve;
    const promise = new Promise((r) => { resolve = r; });
    return { promise, resolve };
  };

  // 1) restore(KUBIK) 挂起，期间用户换入同 DAT + FORTE 先完成，随后旧 restore 返回：不得覆盖已记住的库。
  const slowRestore = deferred();
  const remembered = [];
  const io = {
    async readFile(file) { return file._buf.slice(0); },
    async readDat(bytes, library) {
      const id = extractLibraryCatalogId(library);
      if (id === '0ccc86c19b') {
        await slowRestore.promise;
      }
      return makeRead(bytes, library);
    },
    rememberLibrary(dat, library) {
      remembered.push(extractLibraryCatalogId(library));
      rememberLibrary(dat, library);
    },
    async loadCamFiles() {
      return {
        dat: sameDat.slice(0),
        datName: 'GXRCE.DAT',
        library: kubikLib.slice(0),
        generation: 267,
        libraryHash: 'old',
        catalogId: '0ccc86c19b',
        savedAt: 1000,
      };
    },
    async camFilesWatermark() { return 1000; },
  };
  const ctrl = new CamFilesController(io, { onBump() {}, onChanged() {} });
  const restorePromise = ctrl.restore();
  await new Promise((r) => setTimeout(r, 0));
  const datFile = { name: 'GXRCE.DAT', size: sameDat.byteLength, _buf: sameDat };
  const forteFile = { name: 'GXRFX.BIN', size: forteLib.byteLength, _buf: forteLib };
  const kubikFile = { name: 'GXRFX.BIN', size: kubikLib.byteLength, _buf: kubikLib };
  await ctrl.setDat(datFile, 1, forteFile);
  assert.equal(ctrl.dat?.libraryCatalogId, 'e401e454a6');
  assert.deepEqual(remembered, ['e401e454a6']);
  assert.equal(extractLibraryCatalogId(libraryFor(sameDat)), 'e401e454a6');

  slowRestore.resolve();
  await restorePromise;
  assert.equal(ctrl.dat?.libraryCatalogId, 'e401e454a6');
  assert.deepEqual(remembered, ['e401e454a6'], 'stale restore must not call rememberLibrary');
  assert.equal(extractLibraryCatalogId(libraryFor(sameDat)), 'e401e454a6');

  // 2) 连续两次 setDat（先 KUBIK 慢返回、后 FORTE 快返回）同样不得覆盖。
  const slowPick = deferred();
  const io2 = {
    async readFile(file) { return file._buf.slice(0); },
    async readDat(bytes, library) {
      if (extractLibraryCatalogId(library) === '0ccc86c19b') await slowPick.promise;
      return makeRead(bytes, library);
    },
    rememberLibrary(dat, library) {
      remembered.push(extractLibraryCatalogId(library));
      rememberLibrary(dat, library);
    },
  };
  const ctrl2 = new CamFilesController(io2, { onBump() {}, onChanged() {} });
  const firstPick = ctrl2.setDat(datFile, 1, kubikFile);
  await new Promise((r) => setTimeout(r, 0));
  await ctrl2.setDat(datFile, 1, forteFile);
  slowPick.resolve();
  await firstPick;
  assert.equal(ctrl2.dat?.libraryCatalogId, 'e401e454a6');
  assert.deepEqual(remembered, ['e401e454a6', 'e401e454a6']);

  // 3) ExportCore 显式传入 library（含 null）时优先于全局 libraryFor，即使全局缓存被写入旧库。
  rememberLibrary(sameDat, kubikLib);
  const prevWindow = globalThis.window;
  globalThis.window = { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout };
  try {
    const captureSetup = async (explicitLibrary) => {
      const posted = [];
      const core = new ExportCore(() => {
        const fake = {
          onmessage: null,
          onerror: null,
          onmessageerror: null,
          postMessage(msg) {
            posted.push(msg);
            if (msg.op === 'run') {
              queueMicrotask(() => core.stop());
            }
          },
          terminate() {},
        };
        return fake;
      });
      core.begin({ dat: sameDat.slice(0), library: explicitLibrary, calibIndex: '', calibBlob: null });
      await core.run({ dng: null, jpg: null, req: '{}' });
      core.stop();
      return posted.find((m) => m.op === 'setup');
    };
    const forteSetup = await captureSetup(forteLib.slice(0));
    assert.equal(extractLibraryCatalogId(forteSetup?.setup?.library), 'e401e454a6');
    const nullSetup = await captureSetup(null);
    assert.equal(nullSetup?.setup?.library, null);
  } finally {
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
  }

  // 4) readDat 不再抢先写 rememberLibrary；export_ui 与 off_image_sheet 的 begin 均显式传 library。
  const apiSrc = readFileSync(new URL('../../mobile/src/core/api.ts', import.meta.url), 'utf8');
  const readDatBody = apiSrc.slice(apiSrc.indexOf('export async function readDat('), apiSrc.indexOf('export interface Resolved'));
  assert.equal(readDatBody.includes('rememberLibrary('), false, 'readDat must not write global libraries before commit');
  for (const rel of ['../../mobile/src/app/export_ui.ts', '../../mobile/src/app/off_image_sheet.ts']) {
    const src = readFileSync(new URL(rel, import.meta.url), 'utf8');
    const at = src.indexOf('core.begin({');
    assert.ok(at >= 0, rel);
    assert.ok(src.slice(at, at + 220).includes('library:'), `${rel} must pass explicit library to core.begin`);
  }
});

test('book: catalog mismatch makes usableDatFor/shelvesFor null and unitStateFor non-ready for that photo', async () => {
  const { Book } = await import('../../mobile/src/app/book.ts');
  const { datKeyOf } = await import('../../mobile/src/lib/recipes.ts');
  const book = new Book({
    readFile: async () => null,
    readDat: async () => { throw new Error('unused'); },
    importCalib: async () => { throw new Error('unused'); },
    restoreCalib: async () => null,
    bake: async () => { throw new Error('unused'); },
    resolve: async () => { throw new Error('unused'); },
    calibCheck: async () => ({ model_iso: 200, ctx: 'c', ring: 'r' }),
    deletePack: async () => true,
    watermark: async () => 0,
  });
  const listing = {
    units: [
      {
        id: 'jlaunch',
        recipes: [{ slot: 4, name: '原厂标准', kind: 'builtin', number: '04', controls: [{ name: 'amount', label: '强度', default: 100, levels: [0, 100] }] }],
        looks: [],
        users: [],
      },
    ],
  };
  book.dat = {
    name: 'GXRCE.DAT',
    read: { bytes: new ArrayBuffer(16), entries: new Uint8Array(24 * 552), summary: '{}', listing: '{}', library: null },
    generation: 158,
    listing,
    library: null,
    libraryHash: null,
    libraryCatalogId: null,
    savedAt: 1,
  };
  const key = datKeyOf(book.dat);
  const mismatchedPhoto = {
    dng: {},
    diptych: false,
    choice: null,
    recipeOff: false,
    jpgMeta: { copyright: 'GXR1 0ccc86c19b 50 68 879999999-' },
    dngMeta: null,
    cameraRecipe: { datKey: key, copyright: 'GXR1 0ccc86c19b 50 68 879999999-', version: 1, result: { status: 'error', error: { code: 'camera_recipe_catalog_missing', message: '请先导入拍摄时使用的相机配方文件。' } } },
  };
  const matchingPhoto = {
    dng: {},
    diptych: false,
    choice: null,
    recipeOff: false,
    jpgMeta: { copyright: null },
    dngMeta: null,
    cameraRecipe: { datKey: key, copyright: null, version: 1, result: { status: 'none' } },
  };
  assert.equal(book.usableDatFor(mismatchedPhoto), null);
  assert.equal(book.shelvesFor(mismatchedPhoto, 'jlaunch'), null);
  assert.notEqual(book.unitStateFor(mismatchedPhoto, 'jlaunch').state, 'ready');
  assert.equal(book.usableDatFor(matchingPhoto), book.dat);
  assert.ok(book.shelvesFor(matchingPhoto, 'jlaunch'));
});
