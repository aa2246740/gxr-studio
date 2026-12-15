// Probe whether headless Chromium can actually present a WebGPU <canvas> swapchain.
// On headless Linux + SwiftShader, navigator.gpu.requestAdapter() succeeds (offscreen
// compute/readback works), but Chromium's GPU process cannot build a SharedImage for
// WebGPUSwapBufferProvider. On macOS (Metal) and GPU-backed hosts this returns true.
export async function canPresentWebGpuCanvas(page) {
  if (process.platform === 'darwin' || process.env.GXR_REQUIRE_GPU_TEST === '1') return true;
  return page.evaluate(async () => {
    if (!navigator.gpu) return false;
    let device = null;
    let buf = null;
    try {
      const adapter = await navigator.gpu.requestAdapter();
      if (!adapter) return false;
      device = await adapter.requestDevice();
      const canvas = document.createElement('canvas');
      canvas.width = 4;
      canvas.height = 4;
      const ctx = canvas.getContext('webgpu');
      if (!ctx) return false;
      ctx.configure({
        device,
        format: navigator.gpu.getPreferredCanvasFormat(),
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
      });
      const tex = ctx.getCurrentTexture();
      buf = device.createBuffer({ size: 256 * 4, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
      const enc = device.createCommandEncoder();
      enc.copyTextureToBuffer({ texture: tex }, { buffer: buf, bytesPerRow: 256 }, [4, 4]);
      device.queue.submit([enc.finish()]);
      await buf.mapAsync(GPUMapMode.READ);
      buf.unmap();
      return true;
    } catch (err) {
      const name = String(err?.name ?? '');
      const msg = String(err?.message ?? err ?? '');
      if (name === 'AbortError' || name === 'OperationError' || /mapAsync|SharedImage|Instance|webgpu|device/i.test(msg)) {
        return false;
      }
      throw err;
    } finally {
      try {
        buf?.destroy();
      } catch {
        /* ignore cleanup error after device loss */
      }
      try {
        device?.destroy();
      } catch {
        /* ignore cleanup error after device loss */
      }
    }
  });
}
