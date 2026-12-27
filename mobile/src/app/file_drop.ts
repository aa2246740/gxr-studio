// 把文件或文件夹拖进窗口（2026-11-26，电脑浏览器；iPad 分屏拖进来也走这里，手机没有文件拖放）。
// 带文件的拖动在每一屏都在 window 上取消 dragover / drop，浏览器就不会拿拖进来的照片换掉整个应用。
// 开始页和网格：松开后和「选照片」走同一个 take(files)。编辑器里不导入，只提示回到照片列表。
// 不带文件的拖动（文字、链接、页面自己的滑块）一概不管。
// 「选文件夹」（2026-11-28，只在电脑上）：<input webkitdirectory> 选出来的文件按拖文件夹的规矩筛一遍（点开头跳过、层数和文件数上限），
// 再走同一个 take(files)。File 对象原样传下去，webkitRelativePath 留着。
// 有 showDirectoryPicker 的浏览器（Chromium，2026-12-01）先走目录句柄（file_folder.ts）：问的是「查看」，不是误导的「上传」。

import { rememberFolder, walkFolder, type FolderHandle } from './file_folder';
import { showToast } from './toast';

/** 拖进文件夹时最多往下走几层、最多收几个文件。到了上限就停下，提示一句。 */
export const DROP_MAX_DEPTH = 4;
export const DROP_MAX_FILES = 5000;
export const DROP_CAP_NOTE = `文件夹里的文件太多，只读了前 ${DROP_MAX_FILES} 个（最多往下 ${DROP_MAX_DEPTH} 层）`;
export const DROP_EDITOR_NOTE = '回到照片列表再拖进来';
export const DROP_HINT = '松开就能导入照片和相机配方文件';

/** `webkitGetAsEntry()` 给的条目里用得到的那几样（Node 单测用假的一棵树）。 */
export interface DropEntry {
  readonly name: string;
  readonly isFile: boolean;
  readonly isDirectory: boolean;
  file?(ok: (file: File) => void, fail?: (err: unknown) => void): void;
  createReader?(): { readEntries(ok: (entries: DropEntry[]) => void, fail?: (err: unknown) => void): void };
}

export interface Walked {
  files: File[];
  /** 文件太多或文件夹太深，有没读的。 */
  capped: boolean;
}

function readFile(entry: DropEntry): Promise<File | null> {
  return new Promise((done) => {
    if (!entry.file) return done(null);
    entry.file(done, () => done(null));
  });
}

/** 一个文件夹里的全部条目：readEntries 一次只给一批，读到空批为止。读不了就当空的。 */
async function readDir(entry: DropEntry): Promise<DropEntry[]> {
  const reader = entry.createReader?.();
  if (!reader) return [];
  const all: DropEntry[] = [];
  for (;;) {
    const batch = await new Promise<DropEntry[]>((done) => reader.readEntries(done, () => done([])));
    if (!batch.length) return all;
    all.push(...batch);
  }
}

/**
 * 拖进来的条目按顺序展开成文件。`.` 开头的（.Trashes、._R0001.JPG 之类）跳过。
 * 拖进来的那一层是第 0 层，文件夹里的东西最多到第 `maxDepth` 层；文件收满 `maxFiles` 个就停。
 */
export async function walkEntries(entries: readonly DropEntry[], maxDepth = DROP_MAX_DEPTH, maxFiles = DROP_MAX_FILES): Promise<Walked> {
  const files: File[] = [];
  let capped = false;
  const visit = async (list: readonly DropEntry[], path: string, depth: number): Promise<void> => {
    for (const entry of list) {
      if (files.length >= maxFiles) {
        capped = true;
        return;
      }
      if (entry.name.startsWith('.')) continue;
      if (entry.isFile) {
        const file = await readFile(entry);
        if (file) {
          if (path) rememberFolder(file, path);
          files.push(file);
        }
      } else if (entry.isDirectory) {
        if (depth >= maxDepth) {
          capped = true;
          continue;
        }
        const nextPath = path ? `${path}/${entry.name}` : entry.name;
        await visit(await readDir(entry), nextPath, depth + 1);
      }
    }
  };
  await visit(entries, '', 0);
  return { files, capped };
}

/** 选文件夹拿到的文件里用得到的那几样（Node 单测用假的）。`webkitRelativePath` 以选中的文件夹开头，比如 `CARD/DCIM/100RICOH/R0000001.JPG`。 */
export interface PickedFile {
  readonly name: string;
  readonly webkitRelativePath: string;
}

/**
 * 选文件夹拿到的文件按拖文件夹的规矩筛：路径里哪一段是 `.` 开头（.Trashes/、._R0001.JPG）就跳过；
 * 选中的文件夹是第 0 层，比 `maxDepth` 更深的文件夹里的不要；收满 `maxFiles` 个就停。留下的是原来的对象，顺序不变。
 */
export function folderFiles<T extends PickedFile>(picked: readonly T[], maxDepth = DROP_MAX_DEPTH, maxFiles = DROP_MAX_FILES): { files: T[]; capped: boolean } {
  const files: T[] = [];
  let capped = false;
  for (const file of picked) {
    const parts = (file.webkitRelativePath || file.name).split('/');
    if (parts.some((part) => part.startsWith('.'))) continue;
    // 文件在第 parts.length - 1 层；第 maxDepth 层的文件还能读到（同 walkEntries）。
    if (parts.length - 1 > maxDepth) {
      capped = true;
      continue;
    }
    if (files.length >= maxFiles) {
      capped = true;
      break;
    }
    files.push(file);
  }
  return { files, capped };
}

export const FOLDER_PICK_LABEL = '选文件夹';
/** 走 <input webkitdirectory> 时 Chromium 会问「将 N 个文件上传到此网站？」，这句先说清楚。只在这条路上显示。 */
export const FOLDER_PICK_NOTE = '浏览器可能会问是否“上传”，其实文件只在这台电脑上读取，不会传出去。';
/** 走 showDirectoryPicker 时浏览器问的是能否查看这个文件夹。 */
export const FOLDER_VIEW_NOTE = '浏览器会问能否查看这个文件夹；照片只在这台电脑上读取，不会上传。';
export const FOLDER_DENIED_NOTE = '浏览器没有允许查看这个文件夹';

type DirectoryPicker = (options: { mode: 'read' }) => Promise<FolderHandle>;

let folderShell: HTMLElement | null = null;
let folderTake: ((files: File[]) => void) | null = null;
let folderInput: HTMLInputElement | null = null;
/** 目录选择窗口报过 SecurityError（比如嵌在别的网站里）：这一页以后都走 <input webkitdirectory>。 */
let pickerBroken = false;
let pickerOpen = false;

function directoryPicker(): DirectoryPicker | null {
  if (pickerBroken || typeof window === 'undefined') return null;
  const picker = (window as Window & { showDirectoryPicker?: unknown }).showDirectoryPicker;
  return typeof picker === 'function' ? (picker.bind(window) as DirectoryPicker) : null;
}

/** 「选文件夹」旁边那句小字：看这次会走哪条路。 */
export function folderPickNote(): string {
  return directoryPicker() ? FOLDER_VIEW_NOTE : FOLDER_PICK_NOTE;
}

const takesOn = (shell: HTMLElement) => shell.dataset.screen === 'start' || shell.dataset.screen === 'grid';

function openFolderInput(shell: HTMLElement, take: (files: File[]) => void): void {
  if (!folderInput) {
    const input = document.createElement('input');
    input.type = 'file';
    input.multiple = true;
    input.webkitdirectory = true;
    input.className = 'folderpick';
    // 和别的选择框一样：不进 Tab 顺序，读屏跳过，可见的按钮负责打开。
    input.tabIndex = -1;
    input.setAttribute('aria-hidden', 'true');
    input.addEventListener('change', () => {
      const picked = input.files ? Array.from(input.files) : [];
      input.value = '';
      const { files, capped } = folderFiles(picked);
      if (files.length && takesOn(shell)) take(files);
      if (capped) showToast(shell, DROP_CAP_NOTE, 5000);
    });
    shell.append(input);
    folderInput = input;
  }
  folderInput.click();
}

function errorName(err: unknown): string {
  return err && typeof err === 'object' && 'name' in err ? String((err as { name: unknown }).name) : '';
}

/** 目录句柄这条路：取消不说话；不允许查看说一句；SecurityError 以后改走选择框（这次也试着打开它）。 */
async function pickWithHandle(picker: DirectoryPicker, shell: HTMLElement, take: (files: File[]) => void): Promise<void> {
  let root: FolderHandle;
  try {
    root = await picker({ mode: 'read' });
  } catch (err) {
    const name = errorName(err);
    if (name === 'AbortError') return;
    if (name === 'SecurityError' || name === 'TypeError') {
      pickerBroken = true;
      // 开始页那句小字不会自己重画（只跟配方本变化）：这里马上换成「上传」那句，和接下来浏览器弹的对上（review r1 P2）。
      for (const note of shell.querySelectorAll<HTMLElement>('[data-state="folder-note"]')) note.textContent = FOLDER_PICK_NOTE;
      openFolderInput(shell, take);
      return;
    }
    showToast(shell, FOLDER_DENIED_NOTE);
    return;
  }
  const clearedFrom = shell.dataset.screen === 'grid';
  const { files, capped } = await walkFolder(root, DROP_MAX_DEPTH, DROP_MAX_FILES);
  // 展开期间换了一页（重新绑过）、点开了照片，或在网格上清空了照片：这次作废。同拖进来的文件夹。
  if (folderShell !== shell || folderTake !== take) return;
  const cleared = clearedFrom && shell.dataset.screen === 'start';
  if (files.length && takesOn(shell) && !cleared) take(files);
  if (capped) showToast(shell, DROP_CAP_NOTE, 5000);
}

/**
 * 「选文件夹」按钮调这个，在这次点击里同步打开。有 showDirectoryPicker 走目录句柄；没有（Safari、Firefox）或报过 SecurityError
 * 时第一次用才建 <input webkitdirectory>（手机和 iPad 上不会有）。
 */
export function pickFolder(): void {
  const shell = folderShell;
  const take = folderTake;
  if (!shell || !take) return;
  const picker = directoryPicker();
  if (!picker) {
    openFolderInput(shell, take);
    return;
  }
  if (pickerOpen) return; // 窗口已经开着（连点两下）
  pickerOpen = true;
  pickWithHandle(picker, shell, take)
    .catch(() => showToast(shell, FOLDER_DENIED_NOTE))
    .finally(() => {
      pickerOpen = false;
    });
}

function hasFiles(event: DragEvent): boolean {
  const types = event.dataTransfer?.types;
  return Boolean(types && Array.from(types).includes('Files'));
}

/** 松开那一刻同步取下条目（之后 DataTransfer 就空了），再慢慢展开文件夹。没有 webkitGetAsEntry 时只拿顶层文件。 */
function droppedFiles(data: DataTransfer): Promise<Walked> {
  const entries: DropEntry[] = [];
  const loose: File[] = [];
  for (const item of Array.from(data.items ?? [])) {
    if (item.kind !== 'file') continue;
    const entry = typeof item.webkitGetAsEntry === 'function' ? (item.webkitGetAsEntry() as DropEntry | null) : null;
    if (entry) entries.push(entry);
    else {
      const file = item.getAsFile();
      if (file && !file.name.startsWith('.')) loose.push(file);
    }
  }
  if (!entries.length && !loose.length) loose.push(...Array.from(data.files ?? []).filter((file) => !file.name.startsWith('.')));
  return walkEntries(entries).then((walked) => ({ files: [...loose, ...walked.files], capped: walked.capped }));
}

/** 在 window 上接住带文件的拖动，也记下「选文件夹」要用的 take。`take` 就是「选照片」那条路；屏幕看 shell 的 data-screen。 */
export function bindFileDrop(shell: HTMLElement, take: (files: File[]) => void): void {
  // 「选文件夹」走同一个 take（pickFolder）。
  folderShell = shell;
  folderTake = take;
  folderInput = null;
  pickerBroken = false;
  const overlay = document.createElement('div');
  overlay.className = 'filedrop';
  overlay.setAttribute('aria-hidden', 'true');
  overlay.textContent = DROP_HINT;
  shell.append(overlay);
  let leaveTimer = 0;
  const show = (on: boolean) => {
    window.clearTimeout(leaveTimer);
    leaveTimer = 0;
    shell.dataset.filedrop = on ? '1' : '0';
  };
  const takes = () => shell.dataset.screen === 'start' || shell.dataset.screen === 'grid';
  const over = (event: DragEvent) => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
    show(takes());
  };
  window.addEventListener('dragenter', over);
  window.addEventListener('dragover', over);
  // 指针在页面里的元素之间移动也会有 dragleave：等一小会儿，没有接着的 dragover 才算真的离开了窗口。
  window.addEventListener('dragleave', (event) => {
    if (!hasFiles(event) || shell.dataset.filedrop !== '1') return;
    window.clearTimeout(leaveTimer);
    leaveTimer = window.setTimeout(() => show(false), 120);
  });
  window.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && shell.dataset.filedrop === '1') show(false);
  });
  window.addEventListener('drop', (event) => {
    if (!hasFiles(event) || !event.dataTransfer) return;
    event.preventDefault();
    show(false);
    if (!takes()) {
      showToast(shell, DROP_EDITOR_NOTE);
      return;
    }
    const clearedFrom = shell.dataset.screen === 'grid';
    droppedFiles(event.dataTransfer).then(
      ({ files, capped }) => {
        // 展开文件夹期间点开了照片，或在网格上清空了照片（回到开始页）：这次作废。从开始页进了网格照样加进去。
        const cleared = clearedFrom && shell.dataset.screen === 'start';
        if (files.length && takes() && !cleared) take(files);
        if (capped) showToast(shell, DROP_CAP_NOTE, 5000);
      },
      () => undefined,
    );
  });
}
