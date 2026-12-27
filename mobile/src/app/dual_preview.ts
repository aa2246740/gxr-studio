import { Engine } from '../../../frontend/src/index';
import { applyCreative } from '../core/api';
import { normalizeFrame, normalizeStamp } from '../lib/frame_spec';
import { el } from './dom';
import { composeCanvas } from './dual_canvas';
import { slotPreview } from './dual_export';
import type { Draft, Pair } from './dual_store';
import { ensureFrameMeta, resolveStageDeco } from './frame_state';
import type { AppApi, Photo } from './model';
import { applyDecor, clearDecor, fitDecoInStage } from './stage_finish';

export function dualPreview(stage: HTMLElement, api: AppApi, pair: Pair, signal: AbortSignal, fail: (msg: string) => void) {
  const pv = el('div', 'dual-photo');
  const gpu = el('canvas');
  const still = el('canvas');
  pv.append(gpu, still);
  stage.append(pv);
  let latest: Draft;
  let engine: Engine | null = null;
  const images: ImageBitmap[] = [];
  const keys: string[] = [];
  let generation = 0, painted = 0, raf = 0;
  let busy = false;
  let resume: (() => void) | undefined;
  let decoration = 0;
  let decoratedPhoto: Photo | null = null;
  let backdrop: { canvas: HTMLCanvasElement; key: string } | null = null;
  const observer = new ResizeObserver(() => { engine?.redraw(); void decorate(); });
  observer.observe(stage);

  function fallback() {
    if (engine) {
      engine.onLost = null;
      engine.dispose();
      engine = null;
    }
    if (latest && !signal.aborted) paint(latest);
  }

  // 与单片编辑器共用边框版面和着墨。使用独立画布，避免覆盖编辑器的 GPU 上下文。
  const ready = (async () => {
    if (!api.gpu() || !gpu.getContext('webgpu')) return;
    const e = await Engine.create().catch(() => null);
    if (!e) return;
    if (signal.aborted) return e.dispose();
    engine = e;
    engine.onLost = fallback;
    try { engine.attach(gpu); } catch { fallback(); }
  })();

  async function decorate() {
    const token = ++decoration;
    if (signal.aborted || !decoratedPhoto) return;
    const alive = () => token === decoration && !signal.aborted;
    const repaint = () => { if (alive()) void decorate(); };
    const media = engine ? gpu : still;
    try {
      const deco = await resolveStageDeco(decoratedPhoto, null, repaint, fail, alive);
      if (!alive()) return;
      const fit = deco && fitDecoInStage(stage, deco);
      if (deco && fit) applyDecor(pv, media, fit, deco, decoratedPhoto, backdrop, repaint);
      else clearDecor(pv, media);
      engine?.redraw();
    } catch { if (alive()) fail('边框预览暂不可用'); }
  }

  async function draw(draft: Draft, ticket: number) {
    const expired = () => ticket !== generation || signal.aborted;
    await ready;
    for (const i of [0, 1] as const) {
      if (expired()) return;
      const key = JSON.stringify(draft.slots[i]);
      if (keys[i] === key) continue;
      const image = await slotPreview(api, pair[i], draft.slots[i], signal);
      if (signal.aborted) { image.close(); return; }
      images[i]?.close();
      images[i] = image;
      keys[i] = key;
      try { engine?.setDualSlot(i, image); } catch { fallback(); return; }
    }
    if (expired()) return;
    gpu.hidden = !engine;
    still.hidden = !!engine;
    const primary = +draft.dual.swap;
    const { width, height } = images[primary];
    backdrop = null;
    if (engine) {
      engine.setDual(draft.dual);
      engine.setLook({ creative: draft.creative });
      if (draft.border === 'blur_fill') {
        const rb = await engine.readback();
        if (expired()) return;
        const canvas = el('canvas');
        canvas.width = rb.w; canvas.height = rb.h;
        canvas.getContext('2d')!.putImageData(new ImageData(new Uint8ClampedArray(rb.data), rb.w, rb.h), 0, 0);
        backdrop = { canvas, key: String(ticket) };
      }
    } else {
      let image = composeCanvas(images, draft.dual);
      if (draft.creative?.kind && draft.creative.strength !== 0) image = await applyCreative(image, draft.creative);
      if (expired()) return;
      still.width = width;
      still.height = height;
      still.getContext('2d')!.putImageData(image, 0, 0);
      backdrop = { canvas: still, key: String(ticket) };
    }
    stage.dataset.preview = engine ? 'gpu' : 'wasm';
    decoratedPhoto = null;
    if (draft.border !== 'none' || draft.stamp) {
      const photo = pair[primary];
      const meta = await ensureFrameMeta(photo);
      if (expired()) return;
      decoratedPhoto = {
        ...photo, border: normalizeFrame({ style: draft.border }), stamp: normalizeStamp({ enabled: draft.stamp }),
        frameMeta: meta ? { ...meta, width, height } : null, frame: { orientation: 1, width, height },
        crop: null, geometry: { ...photo.geometry, straighten: 0 },
      };
      await decorate();
    } else {
      decoration++;
      clearDecor(pv, engine ? gpu : still);
      engine?.redraw();
    }
    if (!expired()) stage.dataset.paintRev = String(++painted);
  }

  // 同时至多一份 WASM 任务。手势中取最后一个参数快照，旧结果不得回写。
  function schedule() {
    if (busy || raf || signal.aborted) return;
    raf = requestAnimationFrame(() => {
      raf = 0;
      busy = true;
      const ticket = generation;
      draw(latest, ticket).catch((e: unknown) => {
        if (!signal.aborted && generation === ticket) fail(e instanceof Error ? e.message : '无法预览');
      }).finally(() => {
        busy = false;
        if (signal.aborted || ticket === generation) {
          stage.dataset.paintBusy = '0';
          resume?.();
          resume = undefined;
        }
        else schedule();
      });
    });
  }
  function paint(draft: Draft) {
    latest = draft;
    generation++;
    stage.dataset.paintBusy = '1';
    schedule();
  }
  signal.addEventListener('abort', () => {
    generation++;
    cancelAnimationFrame(raf);
    resume?.();
    observer.disconnect();
    stage.dataset.paintBusy = '0';
    for (const image of images) image.close();
    if (engine) { engine.onLost = null; engine.dispose(); }
  }, { once: true });
  // 导出不能和还在解码的预览 Worker 同时占用两份大图。
  function idle(): Promise<void> {
    if (signal.aborted || (!busy && !raf)) return Promise.resolve();
    return new Promise(resolve => { resume = resolve; });
  }
  if (import.meta.env.DEV) {
    Object.assign(window, {
      __gxrDualReadback: async () => {
        await idle();
        let w: number, h: number, data: Uint8ClampedArray;
        if (engine) {
          const rb = await engine.readback();
          w = rb.w; h = rb.h; data = new Uint8ClampedArray(rb.data);
        } else {
          const img = still.getContext('2d')!.getImageData(0, 0, still.width, still.height);
          w = img.width; h = img.height; data = img.data;
        }
        const cv = new OffscreenCanvas(w, h);
        cv.getContext('2d')!.putImageData(new ImageData(data as ImageDataArray, w, h), 0, 0);
        const blob = await cv.convertToBlob({ type: 'image/png' });
        const bytes = new Uint8Array(await blob.arrayBuffer());
        let binary = '';
        for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
        return { w, h, png: btoa(binary) };
      },
    });
  }
  return { paint, idle };
}
