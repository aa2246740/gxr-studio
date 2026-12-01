// 「选文件夹」的单元测试（2026-11-28）：Mac 在卡上生成的 ._ 文件和别的点开头文件，分类时直接跳过（拖和选都走这里）；
// 选文件夹拿到的文件按拖文件夹的规矩筛（路径里点开头的段、层数和文件数上限），留下的是原来的对象，webkitRelativePath 还在。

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

const incoming = (names) => names.map((name, i) => ({ name, lastModified: 1000 + i }));

test('classify: ._ AppleDouble and other dot-files are skipped, not counted as unused', async () => {
  const { classify } = await import('../../mobile/src/lib/group.ts');
  const got = classify(incoming(['R0000001.DNG', '._R0000001.DNG', 'R0000001.JPG', '._R0000001.JPG', '.DS_Store', '._GXRCE.DAT', 'GXRCE.DAT', 'GXRFX.BIN', 'notes.txt']));
  assert.deepEqual(got.photos.map((p) => [p.stem, p.dngIndex, p.jpgIndex]), [['R0000001', 0, 2]]);
  assert.equal(got.datIndex, 6);
  assert.equal(got.datCount, 1);
  assert.equal(got.binIndex, 7);
  assert.equal(got.ignored, 1);
  assert.equal(got.unusable, 1);
});

test('classify: a batch of only ._ files says nothing', async () => {
  const { classify } = await import('../../mobile/src/lib/group.ts');
  const { unusedNote } = await import('../../mobile/src/app/import_note.ts');
  const got = classify(incoming(['._R0000001.JPG', '._R0000002.DNG']));
  assert.equal(got.unusable, 0);
  assert.equal(unusedNote(got), null);
});

const picked = (paths) => paths.map((p) => ({ name: p.split('/').pop(), webkitRelativePath: p }));

test('folderFiles: dot segments skipped, objects and relative paths kept, order unchanged', async () => {
  const { folderFiles } = await import('../../mobile/src/app/file_drop.ts');
  const files = picked([
    'CARD/GXRCE.DAT',
    'CARD/.DS_Store',
    'CARD/.Trashes/501/R0009999.JPG',
    'CARD/DCIM/100RICOH/R0000001.DNG',
    'CARD/DCIM/100RICOH/._R0000001.DNG',
    'CARD/DCIM/100RICOH/R0000001.JPG',
    'CARD/MISC/notes.txt',
  ]);
  const got = folderFiles(files);
  assert.equal(got.capped, false);
  assert.deepEqual(got.files.map((f) => f.webkitRelativePath), ['CARD/GXRCE.DAT', 'CARD/DCIM/100RICOH/R0000001.DNG', 'CARD/DCIM/100RICOH/R0000001.JPG', 'CARD/MISC/notes.txt']);
  assert.equal(got.files[1], files[3]);
});

test('folderFiles: same depth cap as a dropped folder', async () => {
  const { folderFiles, walkEntries, DROP_MAX_DEPTH } = await import('../../mobile/src/app/file_drop.ts');
  assert.equal(DROP_MAX_DEPTH, 4);
  const got = folderFiles(picked(['a/b/c/d/R4.JPG', 'a/b/c/d/e/R5.JPG']));
  assert.deepEqual(got.files.map((f) => f.name), ['R4.JPG']);
  assert.equal(got.capped, true);
  assert.equal(folderFiles(picked(['a/b/R2.JPG'])).capped, false);
  // 同一棵树拖进来，读到的也一样。
  const file = (name) => ({ name, isFile: true, isDirectory: false, file: (ok) => ok(new File([name], name)) });
  const dir = (name, children) => ({ name, isFile: false, isDirectory: true, createReader() { let done = false; return { readEntries(ok) { ok(done ? [] : children); done = true; } }; } });
  const walked = await walkEntries([dir('a', [dir('b', [dir('c', [dir('d', [file('R4.JPG'), dir('e', [file('R5.JPG')])])])])])]);
  assert.deepEqual(walked.files.map((f) => f.name), got.files.map((f) => f.name));
  assert.equal(walked.capped, got.capped);
});

test('folderFiles: file cap stops at 5000 and says so', async () => {
  const { folderFiles, DROP_MAX_FILES } = await import('../../mobile/src/app/file_drop.ts');
  const many = picked(Array.from({ length: DROP_MAX_FILES + 3 }, (_, i) => `DCIM/R${String(i).padStart(7, '0')}.JPG`));
  const got = folderFiles(many);
  assert.equal(got.files.length, DROP_MAX_FILES);
  assert.equal(got.capped, true);
  assert.equal(folderFiles(many.slice(0, DROP_MAX_FILES)).capped, false);
});

test('folderFiles: a plain file without a relative path is filtered by its name', async () => {
  const { folderFiles } = await import('../../mobile/src/app/file_drop.ts');
  const got = folderFiles([{ name: '._R0000001.JPG', webkitRelativePath: '' }, { name: 'R0000001.JPG', webkitRelativePath: '' }]);
  assert.deepEqual(got.files.map((f) => f.name), ['R0000001.JPG']);
});

// ── 2026-12-01：有 showDirectoryPicker 时走目录句柄（file_folder.ts），浏览器问「查看」而不是误导的「上传」。 ──

/** 假的目录句柄树：`{ 名字: 子树 }` 是文件夹，字符串是文件内容。values() 故意倒序给，展开时要按名字排。 */
function handleTree(name, tree) {
  return {
    kind: 'directory',
    name,
    async *values() {
      for (const key of Object.keys(tree).reverse()) {
        const value = tree[key];
        if (typeof value === 'string') yield { kind: 'file', name: key, getFile: async () => new File([value], key) };
        else yield handleTree(key, value);
      }
    },
  };
}

test('walkFolder: same files as the input path, relative folders remembered, dot entries skipped', async () => {
  const { walkFolder, rememberedFolder } = await import('../../mobile/src/app/file_folder.ts');
  const { folderOf } = await import('../../mobile/src/app/new_photo.ts');
  const root = handleTree('CARD', {
    'GXRCE.DAT': 'd',
    '.DS_Store': 'x',
    '.Trashes': { 501: { 'R0009999.JPG': 'x' } },
    DCIM: { '100RICOH': { 'R0000001.DNG': 'r', '._R0000001.DNG': 'x', 'R0000001.JPG': 'j' } },
    MISC: { 'notes.txt': 'n' },
  });
  const got = await walkFolder(root, 4, 5000);
  assert.equal(got.capped, false);
  const paths = got.files.map((f) => `${rememberedFolder(f)}/${f.name}`);
  assert.deepEqual(paths, ['CARD/DCIM/100RICOH/R0000001.DNG', 'CARD/DCIM/100RICOH/R0000001.JPG', 'CARD/GXRCE.DAT', 'CARD/MISC/notes.txt']);
  // folderOf 先看记下的文件夹（句柄给的 File 没有 webkitRelativePath），和 <input webkitdirectory> 一样去掉文件名。
  assert.equal(got.files[0].webkitRelativePath ?? '', '');
  assert.deepEqual(got.files.map((f) => folderOf(f)), ['CARD/DCIM/100RICOH', 'CARD/DCIM/100RICOH', 'CARD', 'CARD/MISC']);
  // 和选择框那条路筛出来的是同一组。
  const { folderFiles } = await import('../../mobile/src/app/file_drop.ts');
  const viaInput = folderFiles(picked(['CARD/GXRCE.DAT', 'CARD/.DS_Store', 'CARD/.Trashes/501/R0009999.JPG', 'CARD/DCIM/100RICOH/R0000001.DNG', 'CARD/DCIM/100RICOH/._R0000001.DNG', 'CARD/DCIM/100RICOH/R0000001.JPG', 'CARD/MISC/notes.txt']));
  assert.deepEqual([...paths].sort(), viaInput.files.map((f) => f.webkitRelativePath).sort());
  // 选中的文件夹本身点开头：同 folderFiles，一个都不要。
  assert.deepEqual((await walkFolder(handleTree('.hidden', { 'R1.JPG': 'j' }), 4, 5000)).files, []);
});

test('walkFolder: depth and file caps match the input and drop paths', async () => {
  const { walkFolder } = await import('../../mobile/src/app/file_folder.ts');
  const { folderFiles, DROP_MAX_DEPTH, DROP_MAX_FILES } = await import('../../mobile/src/app/file_drop.ts');
  const deep = await walkFolder(handleTree('a', { b: { c: { d: { 'R4.JPG': 'j', e: { 'R5.JPG': 'j' } } } } }), DROP_MAX_DEPTH, DROP_MAX_FILES);
  const viaInput = folderFiles(picked(['a/b/c/d/R4.JPG', 'a/b/c/d/e/R5.JPG']));
  assert.deepEqual(deep.files.map((f) => f.name), viaInput.files.map((f) => f.name));
  assert.equal(deep.capped, true);
  const many = Object.fromEntries(Array.from({ length: 7 }, (_, i) => [`R000000${i}.JPG`, 'j']));
  const capped = await walkFolder(handleTree('DCIM', many), DROP_MAX_DEPTH, 5);
  assert.deepEqual(capped.files.map((f) => f.name), ['R0000000.JPG', 'R0000001.JPG', 'R0000002.JPG', 'R0000003.JPG', 'R0000004.JPG']);
  assert.equal(capped.capped, true);
  assert.equal((await walkFolder(handleTree('DCIM', many), DROP_MAX_DEPTH, 7)).capped, false);
});

test('walkFolder: unreadable files and folders are skipped, not thrown', async () => {
  const { walkFolder } = await import('../../mobile/src/app/file_folder.ts');
  const broken = { kind: 'directory', name: 'BAD', values() { throw new Error('gone'); } };
  const gone = { kind: 'file', name: 'R0000002.JPG', getFile: async () => { throw new Error('NotReadableError'); } };
  const ok = { kind: 'file', name: 'R0000001.JPG', getFile: async () => new File(['j'], 'R0000001.JPG') };
  const root = { kind: 'directory', name: 'CARD', async *values() { yield broken; yield gone; yield ok; } };
  const got = await walkFolder(root, 4, 5000);
  assert.deepEqual(got.files.map((f) => f.name), ['R0000001.JPG']);
});

test('gather: picker files pair RAW+JPG per remembered folder, like webkitRelativePath', async () => {
  const { rememberFolder } = await import('../../mobile/src/app/file_folder.ts');
  const { gather } = await import('../../mobile/src/app/new_photo.ts');
  const make = (folder, name) => {
    const f = new File(['x'], name, { lastModified: 1000 });
    rememberFolder(f, folder);
    return f;
  };
  // 两个文件夹里同名的一对：各配各的，不跨文件夹。
  const files = [make('CARD/100RICOH', 'R0000001.DNG'), make('CARD/100RICOH', 'R0000001.JPG'), make('CARD/101RICOH', 'R0000001.DNG'), make('CARD/101RICOH', 'R0000001.JPG')];
  const got = gather(files);
  assert.equal(got.buckets.length, 0);
  assert.deepEqual(got.items.map((item) => [item.folder, item.dng === files[item.folder.endsWith('100RICOH') ? 0 : 2], item.jpg === files[item.folder.endsWith('100RICOH') ? 1 : 3]]).sort(), [
    ['CARD/100RICOH', true, true],
    ['CARD/101RICOH', true, true],
  ]);
});

test('folderPickNote: the 「上传」 note only where the input fallback is used', async () => {
  const drop = await import('../../mobile/src/app/file_drop.ts');
  assert.notEqual(drop.FOLDER_VIEW_NOTE, drop.FOLDER_PICK_NOTE);
  assert.ok(!drop.FOLDER_VIEW_NOTE.includes('“上传”'));
  const had = Object.prototype.hasOwnProperty.call(globalThis, 'window');
  const saved = globalThis.window;
  try {
    globalThis.window = {};
    assert.equal(drop.folderPickNote(), drop.FOLDER_PICK_NOTE);
    globalThis.window = { showDirectoryPicker: async () => null };
    assert.equal(drop.folderPickNote(), drop.FOLDER_VIEW_NOTE);
  } finally {
    if (had) globalThis.window = saved;
    else delete globalThis.window;
  }
});
