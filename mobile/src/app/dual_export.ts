import { libraryFor } from '../core/api';
import { calibPack } from '../core/export_api';
import type { ExportIn, ExportJob, ExportOut, ExportSetup, ExportMemory } from '../core/export_protocol';
import { borderJson, buildRequest, stampJson } from '../lib/export_request';
import { fontsNeeded, GXR_MARK } from '../lib/fonts';
import { normalizeFrame, normalizeStamp, momentFromIso } from '../lib/frame_spec';
import { cardsFor, requestPhoto } from './export_request_prep';
import { ensureFontPack } from './font_loader';
import { ensureFrameMeta } from './frame_state';
import { ensureCameraRecipes, type AppApi, type Photo } from './model';
import type { Draft, Pair, Slot } from './dual_store';

declare const __GXR_BUILD__: string;

function slotJob(api: AppApi, photo: Photo, slot: Slot, id: number): ExportJob {
  const input = requestPhoto(photo, api.lutBook(), api.book());
  const { flip, rotate90, ...knobs } = slot;
  Object.assign(input.knobs, knobs);
  input.creative = input.stamp = input.border = null;
  const req = buildRequest(input, cardsFor(api.book(), photo), { size: 'original', quality: 95 }, __GXR_BUILD__);
  if (rotate90 || flip) {
    req.side.geometry = { ...(req.side.geometry as object), rotate90, flip };
    if (input.crop) {
      let [x, y, w, h] = input.crop.rect;
      for (let turn = 0; turn < rotate90; turn++) [x, y, w, h] = [y, 1 - x - w, h, w];
      req.side.crop = { ...input.crop, rect: [flip ? 1 - x - w : x, y, w, h] };
    }
  }
  return { id, req, jpg: photo.jpg, dng: photo.dng };
}

async function resources(api: AppApi, photos: Photo[]): Promise<ExportSetup> {
  const book = api.book();
  for (const p of photos) await ensureCameraRecipes([p], book, { checkMissingDat: true });
  const dat = book.dat?.read.bytes ?? null;
  const library = book.dat?.library ?? book.dat?.read.library ?? libraryFor(dat);
  const ids = photos.flatMap(p => p.lut ? [p.lut] : []);
  const luts = ids.length ? await api.lutBook().exportSnapshot(ids) : {};
  return { dat, library, luts, ...calibPack(book.pack?.files ?? null) };
}

type Success = Extract<ExportOut, { op: 'done' | 'slot-preview'; ok: true }>;

// 每次完成、失败或退出都终止 Worker，归还 WASM 线性内存。
function execute(setup: ExportSetup, message: ExportIn, signal: AbortSignal, marks: ExportMemory[] = []): Promise<Success> {
  signal.throwIfAborted();
  const worker = new Worker(new URL('../core/export_worker.ts', import.meta.url), { type: 'module' });
  let abort: () => void;
  return new Promise<Success>((resolve, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    worker.onmessage = (event: MessageEvent<ExportOut>) => {
      const m = event.data;
      if (m.op === 'mem') marks.push(m.mem);
      else if (!m.ok) reject(new Error(m.message || '双张处理失败，请检查原片。'));
      else if (m.op === 'done' || m.op === 'slot-preview') resolve(m);
    };
    worker.onerror = e => reject(new Error(e.message || '无法启动导出工具'));
    worker.onmessageerror = () => reject(new Error('无法读取导出结果'));
    worker.postMessage({ op: 'setup', setup });
    worker.postMessage(message);
  }).finally(() => {
    signal.removeEventListener('abort', abort);
    worker.terminate();
  });
}

export async function slotPreview(api: AppApi, photo: Photo, slot: Slot, signal: AbortSignal): Promise<ImageBitmap> {
  const setup = await resources(api, [photo]);
  const job = slotJob(api, photo, slot, 0);
  const reply = await execute(setup, { op: 'dual-preview', job }, signal);
  if (reply.op !== 'slot-preview') throw new Error('无法生成单片预览');
  return reply.image;
}

export async function exportDual(api: AppApi, pair: Pair, draft: Draft, signal: AbortSignal): Promise<File> {
  const setup = await resources(api, pair);
  const slots: [ExportJob, ExportJob] = [slotJob(api, pair[0], draft.slots[0], 0), slotJob(api, pair[1], draft.slots[1], 1)];
  const primary = draft.dual.swap ? 1 : 0;
  const meta = await ensureFrameMeta(pair[primary]);
  const border = normalizeFrame({ style: draft.border });
  const stamp = normalizeStamp({ enabled: draft.stamp });
  const needed = fontsNeeded(border, stamp);
  if (needed.length) Object.assign(setup, await ensureFontPack(needed));
  slots[primary].req.layout = {
    meta: meta?.frame ?? {}, taken: momentFromIso(meta?.taken), file_time: momentFromIso(meta?.file_time), mark: GXR_MARK, logos: [],
  };
  const name = pair[primary].stem + '_' + pair[1 - primary].stem + '_' + draft.dual.mode;
  const shared = { creative: draft.creative, border: borderJson(border), stamp: stampJson(stamp) };
  const marks: ExportMemory[] = [];
  const reply = await execute(setup, { op: 'run-dual', job: { id: 1, slots, shared, name, dual: draft.dual } }, signal, marks);
  if (reply.op !== 'done') throw new Error('没有收到 JPEG 成片');
  const file = new File([reply.file], name + '.jpg', { type: 'image/jpeg' });
  if (import.meta.env.DEV) Object.assign(window, {
    __gxrLastDualExport: { file, bytes: reply.file.byteLength, marks, peak: Math.max(...marks.map(m => m.wasm)), result: reply.result },
  });
  return file;
}
