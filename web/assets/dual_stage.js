import { apiBlob } from './api.js';
import { h } from './dom.js';
import { gpuPreference } from './gpu_pref.js';
import { state } from './state.js';

// 单片只在编辑快照改变时重新请求。模式、接缝和公共创意完全留在显卡。
export function dualStage(host, path, sources, modelAtOpen, error) {
  const canvas = h('canvas', { 'aria-label': '双张合成预览' });
  const photo = h('img', { alt: '双张合成预览', hidden: true });
  const thumbs = sources.map(s => h('img', { alt: '', src: s.status === 'missing' ? null : s.thumb_url }));
  const labels = sources.map((s, i) => h('span', {}, thumbs[i], h('b'), h('small', {}, s.name)));
  const order = h('div', { class: 'dual-order' }, labels);
  host.append(h('div', { class: 'dual-image' }, canvas, photo), order);
  const observer = new ResizeObserver(() => engine?.redraw());
  observer.observe(host);
  let engine = null;
  let stopped = false;
  let latest, timer, request, url;
  let generation = 0;
  const slots = [];
  const initial = [modelAtOpen.slot_a, modelAtOpen.slot_b].map(edit => JSON.stringify(edit));
  const ready = (async () => {
    if (!state.settings?.gpu_preview || !gpuPreference() || !canvas.getContext('webgpu')) return;
    try {
      const { Engine } = await import('./gpu/engine.js');
      const gpu = await Engine.create();
      if (!gpu) return;
      if (stopped) return gpu.dispose();
      engine = gpu;
      gpu.onLost = fallback;
      gpu.attach(canvas);
    } catch { fallback(); }
  })();

  function fallback() {
    if (stopped) return;
    if (engine) {
      engine.onLost = null;
      engine.dispose();
      engine = null;
    }
    if (latest) paint(latest);
  }

  function upload(i, edit) {
    const key = JSON.stringify(edit);
    if (slots[i]?.key === key) return slots[i].promise;
    slots[i]?.controller.abort();
    const stage = i ? 'slot_b' : 'slot_a';
    const controller = new AbortController();
    const options = key === initial[i] ? { method: 'GET' } : { body: { [stage]: edit } };
    initial[i] = undefined;
    const promise = apiBlob(path + '/render?stage=' + stage + '&size=preview&quality=98', {
      ...options, signal: controller.signal,
    }).then(async ({ blob }) => {
      const bitmap = await createImageBitmap(blob, { colorSpaceConversion: 'none', premultiplyAlpha: 'none' });
      try {
        if (controller.signal.aborted || stopped || !engine) return;
        engine.setDualSlot(i, bitmap);
        const thumb = URL.createObjectURL(blob);
        URL.revokeObjectURL(thumbs[i].src);
        thumbs[i].src = thumb;
      } finally { bitmap.close(); }
    }).catch(e => {
      if (slots[i]?.controller === controller) slots[i] = null;
      throw e;
    });
    slots[i] = { key, controller, promise };
    return promise;
  }

  async function paint(model) {
    if (stopped) return;
    latest = model;
    const ticket = ++generation;
    clearTimeout(timer);
    request?.abort();
    const swap = model.dual.swap;
    labels.forEach((label, i) => {
      label.style.order = swap ? 1 - i : i;
      label.querySelector('b').textContent = (swap ? 2 - i : i + 1) + ' · ' + (i ? 'B' : 'A');
    });
    if (sources.some(s => s.status === 'missing')) {
      canvas.hidden = photo.hidden = true;
      delete host.dataset.preview;
      return;
    }
    await ready;
    if (ticket !== generation) return;
    if (engine && !model.border && !model.stamp?.enabled) {
      try {
        await Promise.all([upload(0, model.slot_a), upload(1, model.slot_b)]);
        if (ticket !== generation || !engine) return;
        canvas.hidden = false;
        photo.hidden = true;
        engine.setDual(model.dual);
        engine.setLook({ creative: model.creative });
        host.dataset.preview = 'gpu';
      } catch (e) {
        if (ticket === generation && e.name !== 'AbortError') fallback();
      }
      return;
    }
    timer = setTimeout(async () => {
      request = new AbortController();
      try {
        const { blob } = await apiBlob(path + '/render?size=preview', { body: model, signal: request.signal });
        if (ticket !== generation) return;
        if (url) URL.revokeObjectURL(url);
        photo.src = url = URL.createObjectURL(blob);
        photo.hidden = false;
        canvas.hidden = true;
        host.dataset.preview = 'server';
      } catch (e) { if (ticket === generation && e.name !== 'AbortError') error(e); }
    }, 85);
  }
  return {
    paint,
    updateSources(next) {
      sources = next;
      sources.forEach((s, i) => { labels[i].querySelector('small').textContent = s.name; });
    },
    invalidate(i) {
      slots[i]?.controller.abort();
      slots[i] = null;
      initial[i] = undefined;
    },
    stop() {
      stopped = true;
      generation++;
      clearTimeout(timer);
      observer.disconnect();
      request?.abort();
      slots.forEach(s => s?.controller.abort());
      for (const img of thumbs) URL.revokeObjectURL(img.src);
      if (url) URL.revokeObjectURL(url);
      if (engine) { engine.onLost = null; engine.dispose(); }
    },
  };
}
