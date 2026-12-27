// 显卡一致性测试的页面脚本：载入提交的 web/assets/gpu/engine.js，按 /cases.json 逐个设置数据和参数，
// 读回成片纹理（1:1）发回测试进程。不访问工作室接口，所有数据由 tests/gpu_support.py 提供。
const post = (path, body) => fetch(path, { method: 'POST', body });
const progress = (phase, id = null, info = null) => post('/progress', JSON.stringify({ phase, id, info }));

async function bin(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url} ${res.status}`);
  return res.arrayBuffer();
}

try {
  await progress('import');
  const { Engine } = await import('/engine.js');
  const cases = await (await fetch('/cases.json')).json();
  await progress('create');
  const engine = await Engine.create();
  if (!engine) {
    await post('/done', JSON.stringify({ error: 'no WebGPU adapter' }));
  } else {
    await progress('ready', null, engine.info);
    const dualUrls = [];
    for (const c of cases) {
      if (c.dual) {
        for (const [i, url] of c.slots.entries()) {
          if (dualUrls[i] === url) continue;
          const image = await createImageBitmap(await (await fetch(url)).blob(), { colorSpaceConversion: 'none' });
          engine.setDualSlot(i, image);
          image.close();
          dualUrls[i] = url;
        }
        engine.setDual(c.dual);
        engine.setLook({ creative: c.creative ?? null });
        const rb = await engine.readback();
        await post(`/result/${c.id}?w=${rb.w}&h=${rb.h}`, rb.data);
        if (c.clear) {
          const histogram = await engine.histogram();
          if (histogram?.version !== engine.contentVersion) throw new Error('成片直方图版本不匹配');
          const display = await engine.readPresent(rb.w, rb.h);
          if (!display.data.every((v, i) => v === rb.data[i])) throw new Error('成片与显示不一致');
          engine.clearDual();
          dualUrls.length = 0;
          if (engine.dual || engine.finalTex || engine.geoTex || engine.finalSize() || engine.creative.buffers.length) {
            throw new Error('双张资源未释放');
          }
        }
        continue;
      }
      if (c.hdr) {
        await progress('hdr', c.id, engine.info);
        c.hdr.sdr = new Uint8Array(c.hdr.sdr);
        c.hdr.gain = new Uint8Array(c.hdr.gain);
        const rb = await engine.renderHdrSample(c.hdr);
        await post(`/result/${c.id}?w=${rb.width}&h=${rb.height}&fmt=f32`, new Uint8Array(rb.rgba.buffer, rb.rgba.byteOffset, rb.rgba.byteLength));
        continue;
      }
      await progress('source', c.id, engine.info);
      if (!engine.hasSource(c.source)) {
        if (c.raw) await engine.addRaw(c.source, c.raw.layout, await bin(c.raw.url), c.raw.scene || null, c.raw.scene_gr4 || null);
        else {
          const blob = await (await fetch(c.jpg)).blob();
          const bitmap = await createImageBitmap(blob, { imageOrientation: 'from-image', colorSpaceConversion: 'none', premultiplyAlpha: 'none' });
          engine.addJpg(c.source, bitmap);
          bitmap.close();
        }
      }
      await progress('tables', c.id, engine.info);
      if (c.bake && !engine.hasBake(c.bake.key)) engine.addBake(c.bake.key, c.bake.meta, await bin(c.bake.url));
      if (c.lut && !engine.hasLut(c.lut.key)) engine.addLut(c.lut.key, c.lut.meta, await bin(c.lut.url));
      engine.show(c.source);
      engine.setLook(c.look);
      engine.setGeometry(c.geometry);
      await progress('readback', c.id, engine.info);
      const rb = await engine.readback();
      await post(`/result/${c.id}?w=${rb.w}&h=${rb.h}`, rb.data);
      await progress('complete', c.id, engine.info);
    }
    await post('/done', JSON.stringify({ info: engine.info }));
  }
} catch (err) {
  await post('/done', JSON.stringify({ error: String((err && err.stack) || err) }));
}
