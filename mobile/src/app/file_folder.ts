// 「选文件夹」走 showDirectoryPicker({ mode: 'read' }) 时（2026-12-01）：Chromium 问的是「能否查看这个文件夹」，不再是误导的「上传」。
// 目录句柄按拖文件夹的规矩展开（点开头跳过、层数和文件数上限，同 walkEntries / folderFiles）。
// 句柄给的 File 没有 webkitRelativePath：把每个文件的相对文件夹（比如 `CARD/DCIM/100RICOH`）记在 WeakMap 里，
// folderOf() 先看这里，配对 RAW+JPG 和半格邻居同 <input webkitdirectory>。

const folders = new WeakMap<File, string>();

/** 记下这个文件在选中文件夹里的相对文件夹（含选中的那一层）。 */
export function rememberFolder(file: File, folder: string): void {
  folders.set(file, folder);
}

/** 走目录时记下的相对文件夹；不是这样来的文件给 undefined。 */
export function rememberedFolder(file: File): string | undefined {
  return folders.get(file);
}

/** 目录句柄里用得到的那几样（Node 单测用假的一棵树）。 */
export interface FolderHandle {
  readonly kind: 'file' | 'directory';
  readonly name: string;
  getFile?(): Promise<File>;
  values?(): AsyncIterable<FolderHandle>;
}

/** 一个文件夹里的全部句柄，按名字排好（目录顺序每次可能不同）。读不了就当空的。 */
async function listDir(dir: FolderHandle): Promise<FolderHandle[]> {
  const all: FolderHandle[] = [];
  try {
    if (dir.values) for await (const child of dir.values()) all.push(child);
  } catch {
    return [];
  }
  return all.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

async function readHandle(handle: FolderHandle): Promise<File | null> {
  try {
    return handle.getFile ? await handle.getFile() : null;
  } catch {
    return null;
  }
}

/**
 * 选中的文件夹展开成文件，每个文件记下相对文件夹。选中的文件夹是第 0 层，同 folderFiles：第 `maxDepth` 层的文件还读，
 * 更深的文件夹不进；名字 `.` 开头的（.Trashes、._R0001.JPG，连同选中的文件夹本身）跳过；收满 `maxFiles` 个就停。
 */
export async function walkFolder(root: FolderHandle, maxDepth: number, maxFiles: number): Promise<{ files: File[]; capped: boolean }> {
  const files: File[] = [];
  let capped = false;
  if (root.name.startsWith('.')) return { files, capped };
  const visit = async (dir: FolderHandle, path: string, depth: number): Promise<void> => {
    for (const child of await listDir(dir)) {
      if (files.length >= maxFiles) {
        capped = true;
        return;
      }
      if (child.name.startsWith('.')) continue;
      if (child.kind === 'file') {
        const file = await readHandle(child);
        if (file) {
          rememberFolder(file, path);
          files.push(file);
        }
      } else if (depth >= maxDepth) {
        capped = true;
      } else {
        await visit(child, `${path}/${child.name}`, depth + 1);
      }
    }
  };
  await visit(root, root.name, 1);
  return { files, capped };
}
