// 两次解码严格串行。跨片只带走紧凑 RGB 和尺寸，着墨、编码都不再需要原文件。
import {
  color_resolve, dual_export_render_slot, dual_export_compose_prepare, export_ink, export_complete, export_meta_preview,
} from '../wasm-pkg/gxr_wasm.js';
import { shotSize } from '../lib/photo_size';
import { shouldRetryWithCameraJpg } from '../lib/export_request';
import { LUT_ERRORS } from '../lib/lut';
import type { DualExportJob, ExportJob, ExportSetup, ExportMemory, ExportOut } from './export_protocol';

interface Pixels { data: Uint8Array; width: number; height: number }
interface Dependencies {
  setup: ExportSetup;
  post(msg: ExportOut, transfer?: Transferable[]): void;
  memory(id: number, stage: ExportMemory['stage'], js: number): void;
  readAll(file: File): Promise<Uint8Array>;
  decodeJpeg(bytes: Uint8Array): Promise<Pixels>;
  fromHex(text: string): Uint8Array;
  coreFail(err: unknown): { code: string; message: string; kind: string };
}

const EMPTY = new Uint8Array(0);
const NO_LAYER = new Float32Array(0);
const bytes = (buffer?: ArrayBuffer | null) => buffer ? new Uint8Array(buffer) : EMPTY;

async function renderSlot(job: ExportJob, deps: Dependencies): Promise<Pixels> {
  const { setup, readAll, decodeJpeg } = deps;
  const { req } = job;
  let jpgBytes = job.jpg ? await readAll(job.jpg) : null;
  let dngBytes = job.dng ? await readAll(job.dng) : null;
  let decoded = req.needsJpg && jpgBytes ? await decodeJpeg(jpgBytes) : null;
  const shot = JSON.stringify({ ...req.shot, ...shotSize(jpgBytes, dngBytes) });
  const dat = bytes(setup.dat);
  let entry: Uint8Array = EMPTY;
  if (req.resolve && dat.length) {
    try {
      const json = color_resolve(dat, new TextEncoder().encode(req.resolve), setup.library ? bytes(setup.library) : undefined);
      entry = deps.fromHex(JSON.parse(json).entry);
    } catch (err) { if (req.side.recipe) throw err; }
  }
  const lut = typeof req.side.lut === 'string' ? setup.luts?.[req.side.lut] : null;
  if (req.side.lut && !lut) throw JSON.stringify({ error: { kind: 'cube_not_found', message: LUT_ERRORS.cube_not_found } });
  const render = (preview?: Pixels) => dual_export_render_slot(
    shot, JSON.stringify(req.side), req.base, dat, bytes(setup.library), entry, setup.calibIndex, bytes(setup.calibBlob),
    req.binding, dngBytes ?? EMPTY, jpgBytes ?? EMPTY, bytes(lut?.cube), lut?.space || '',
    decoded?.data ?? EMPTY, decoded?.width ?? 0, decoded?.height ?? 0,
    preview?.data ?? EMPTY, preview?.width ?? 0, preview?.height ?? 0,
  );
  let slot;
  try {
    slot = render();
  } catch (err) {
    const fail = deps.coreFail(err);
    if (jpgBytes && shouldRetryWithCameraJpg({
      hasJpg: true, alreadyDecodedJpg: !!decoded, failKind: fail.kind, failCode: fail.code, failMessage: fail.message,
    })) {
      decoded = await decodeJpeg(jpgBytes);
      slot = render();
    } else {
      if (!dngBytes || !['raw_unreadable', 'no_jpg_source', 'raw_decode'].includes(fail.code)) throw err;
      const at = JSON.parse(export_meta_preview(dngBytes));
      if (!at) throw err;
      slot = render(await decodeJpeg(dngBytes.subarray(at.offset, at.offset + at.length)));
    }
  }
  try {
    return { width: slot.width, height: slot.height, data: slot.data() };
  } finally {
    slot.free();
    decoded = jpgBytes = dngBytes = null;
  }
}

// 预览复用相同的单片渲染，只把缩小后的像素交给主线程。
export async function previewSlot(job: ExportJob, deps: Dependencies): Promise<void> {
  const { width, height, data } = await renderSlot(job, deps);
  const scale = Math.min(1, 2048 / Math.max(width, height), Math.sqrt(1800000 / (width * height)));
  const w = Math.max(1, Math.round(width * scale));
  const h = Math.max(1, Math.round(height * scale));
  const rgba = new Uint8ClampedArray(w * h * 4);
  for (let y = 0, i = 0; y < h; y++) {
    const row = Math.floor((y + 0.5) * height / h) * width;
    for (let x = 0; x < w; x++) {
      const j = (row + Math.floor((x + 0.5) * width / w)) * 3;
      rgba[i++] = data[j];
      rgba[i++] = data[j + 1];
      rgba[i++] = data[j + 2];
      rgba[i++] = 255;
    }
  }
  const image = await createImageBitmap(new ImageData(rgba, w, h));
  deps.post({ op: 'slot-preview', id: job.id, ok: true, image }, [image]);
}

export async function runDual(job: DualExportJob, deps: Dependencies): Promise<void> {
  const start = performance.now();
  const { id, slots, dual, shared, name } = job;
  const { setup, memory, post } = deps;
  const { req } = slots[dual.swap ? 1 : 0];
  let slotA: Pixels | null = await renderSlot(slots[0], deps);
  memory(id, 'slot_a', slotA.data.byteLength);
  let slotB: Pixels | null = await renderSlot(slots[1], deps);
  memory(id, 'slot_b', slotA.data.byteLength + slotB.data.byteLength);
  const index = setup.fontIndex ?? '';
  const fonts = bytes(setup.fontPack);
  const prep = dual_export_compose_prepare(
    slotA.data, slotA.width, slotA.height, slotB.data, slotB.width, slotB.height, JSON.stringify(dual), JSON.stringify(shared),
    JSON.stringify(req.defaults), JSON.stringify(req.layout), name, req.quality, req.longEdge, index, fonts,
  );
  slotA = slotB = null;
  let canvas: Uint8Array, width: number, height: number, json: string;
  try {
    width = prep.width;
    height = prep.height;
    json = prep.json();
    canvas = prep.canvas();
  } finally { prep.free(); }
  memory(id, 'prepare', canvas.byteLength);
  const ink = export_ink(canvas, width, height, json, index, fonts, '', EMPTY);
  canvas = EMPTY;
  let exact: boolean;
  try {
    width = ink.width;
    height = ink.height;
    exact = ink.exact;
    canvas = ink.canvas();
  } finally { ink.free(); }
  memory(id, 'ink', canvas.byteLength);
  const done = export_complete(canvas, width, height, JSON.stringify(JSON.parse(json).prepared.state), EMPTY, NO_LAYER, EMPTY, 0, 0);
  canvas = EMPTY;
  let file: ArrayBuffer, result: Record<string, unknown>;
  try {
    file = done.file().buffer as ArrayBuffer;
    result = JSON.parse(done.json()).result;
  } finally { done.free(); }
  memory(id, 'complete', file.byteLength);
  post({ op: 'done', id, ok: true, file, result, exact, shot: { name, width, height }, ms: performance.now() - start }, [file]);
}
