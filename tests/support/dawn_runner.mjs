// 零浏览器 Node + Dawn 真机 WebGPU 宿主：直接运行未修改的 web/assets/gpu/engine.js 与测试脚本（gpu_harness.mjs / histogram_harness.mjs）。
// 用法：node dawn_runner.mjs <base_url> <harness_path> <engine_path> <webgpu_module_path>
// 仅在显式设置 GXR_GPU_BACKEND=dawn 时由 tests/gpu_support.py 调用；默认仍走固定版本 Chromium + SwiftShader。
import module from 'node:module';
import { pathToFileURL } from 'node:url';

const [BASE_URL, HARNESS_PATH, ENGINE_PATH, WEBGPU_MODULE_PATH] = process.argv.slice(2);

if (!BASE_URL || !HARNESS_PATH || !ENGINE_PATH || !WEBGPU_MODULE_PATH) {
  console.error('Usage: node dawn_runner.mjs <base_url> <harness_path> <engine_path> <webgpu_module_path>');
  process.exit(2);
}

const origFetch = globalThis.fetch.bind(globalThis);
let donePosted = false;

async function reportFatal(err) {
  if (donePosted) return;
  donePosted = true;
  try {
    await origFetch(new URL('/done', BASE_URL), {
      method: 'POST',
      body: JSON.stringify({ error: String((err && err.stack) || err) }),
    });
  } catch { /* 本地服务已关闭则直接写 stderr 退出 */ }
}

if (typeof module.registerHooks !== 'function') {
  const err = new Error(`GXR_GPU_BACKEND=dawn 需要支持 module.registerHooks 的 Node.js（>=22.15），当前为 ${process.version}`);
  await reportFatal(err);
  console.error(err.message);
  process.exit(1);
}

try {
  // 1. 载入可选 webgpu（Dawn）模块，将 WebGPU 常量与类挂到 globalThis，并挂载 navigator.gpu
  const webgpu = await import(pathToFileURL(WEBGPU_MODULE_PATH).href);
  const { create, globals } = webgpu;
  if (typeof create !== 'function' || !globals || typeof globals !== 'object') {
    throw new Error(`无效的 webgpu 模块（缺少 create/globals 导出）：${WEBGPU_MODULE_PATH}`);
  }
  for (const [key, val] of Object.entries(globals)) {
    if (!(key in globalThis)) {
      Object.defineProperty(globalThis, key, {
        value: val,
        configurable: true,
        writable: true,
        enumerable: false,
      });
    }
  }
  const dawnFlags = (process.env.GXR_DAWN_FLAGS || '').split(',').map((s) => s.trim()).filter(Boolean);
  const gpu = create(dawnFlags);
  if (!('navigator' in globalThis) || !globalThis.navigator) {
    Object.defineProperty(globalThis, 'navigator', { value: { gpu }, configurable: true, writable: true });
  } else {
    Object.defineProperty(globalThis.navigator, 'gpu', { value: gpu, configurable: true, enumerable: true });
  }

  // 2. 拦截 GPUQueue.prototype.copyExternalImageToTexture：Dawn Node 没有 DOM ImageBitmap，
  //    将 createImageBitmap 垫片返回的原始 RGBA8 缓冲按 256 字节行对齐转写为 queue.writeTexture。
  if (globals.GPUQueue?.prototype?.copyExternalImageToTexture) {
    const origCopyExt = globals.GPUQueue.prototype.copyExternalImageToTexture;
    globals.GPUQueue.prototype.copyExternalImageToTexture = function copyExternalImageToTextureShim(src, dst, copySize) {
      const bmp = src?.source;
      if (bmp && bmp._rgba instanceof Uint8Array) {
        const w = Array.isArray(copySize) ? copySize[0] : (copySize?.width ?? bmp.width);
        const h = Array.isArray(copySize) ? copySize[1] : (copySize?.height ?? bmp.height);
        const rowBytes = w * 4;
        const stride = Math.ceil(rowBytes / 256) * 256;
        let data = bmp._rgba;
        let bytesPerRow = rowBytes;
        if (stride !== rowBytes) {
          const padded = new Uint8Array(stride * h);
          for (let y = 0; y < h; y += 1) {
            padded.set(bmp._rgba.subarray(y * rowBytes, (y + 1) * rowBytes), y * stride);
          }
          data = padded;
          bytesPerRow = stride;
        }
        this.writeTexture(
          { texture: dst.texture, mipLevel: dst.mipLevel ?? 0, origin: dst.origin ?? [0, 0, 0] },
          data,
          { bytesPerRow, rowsPerImage: h },
          [w, h],
        );
        return;
      }
      return origCopyExt.call(this, src, dst, copySize);
    };
  }

  // 3. 最小浏览器全局占位（离线读回路径不挂画布，但 engine.js 某些方法会读 devicePixelRatio）
  if (!('window' in globalThis)) {
    Object.defineProperty(globalThis, 'window', { value: { devicePixelRatio: 1 }, configurable: true, writable: true });
  }
  if (!('requestAnimationFrame' in globalThis)) {
    globalThis.requestAnimationFrame = (cb) => setTimeout(() => cb(performance.now()), 16);
    globalThis.cancelAnimationFrame = (id) => clearTimeout(id);
  }

  // 4. 包装 fetch：解析 harness 中的相对路径，并用 WeakMap 记住每个 Blob 对应的源路径以加速 /_decode
  const blobUrls = new WeakMap();
  globalThis.fetch = async (input, init) => {
    const origPath = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const urlStr = origPath.startsWith('/') ? new URL(origPath, BASE_URL).href : origPath;
    if (origPath === '/done') donePosted = true;
    const res = await origFetch(urlStr, init);
    if (origPath.startsWith('/') && !origPath.startsWith('/result/') && origPath !== '/done' && origPath !== '/progress') {
      const origBlob = res.blob.bind(res);
      res.blob = async () => {
        const b = await origBlob();
        blobUrls.set(b, origPath);
        return b;
      };
    }
    return res;
  };

  // 5. createImageBitmap 垫片：委派给测试 HTTP 服务的 Pillow /_decode（保留 EXIF 转正与无色彩转换 RGBA8）
  globalThis.createImageBitmap = async (source, opts = {}) => {
    const orient = opts?.imageOrientation ?? 'none';
    const knownPath = source && typeof source === 'object' ? blobUrls.get(source) : undefined;
    let res;
    if (knownPath) {
      res = await origFetch(new URL(`/_decode?path=${encodeURIComponent(knownPath)}&orientation=${encodeURIComponent(orient)}`, BASE_URL));
    } else if (source && typeof source.arrayBuffer === 'function') {
      const buf = await source.arrayBuffer();
      res = await origFetch(new URL(`/_decode?orientation=${encodeURIComponent(orient)}`, BASE_URL), { method: 'POST', body: buf });
    } else {
      throw new Error('createImageBitmap 垫片收到不支持的输入类型');
    }
    if (!res.ok) throw new Error(`/_decode 失败：${res.status} ${await res.text()}`);
    const width = Number(res.headers.get('X-Image-Width'));
    const height = Number(res.headers.get('X-Image-Height'));
    const rgba = new Uint8Array(await res.arrayBuffer());
    return {
      width,
      height,
      _rgba: rgba,
      close() {
        this._rgba = null;
      },
    };
  };

  // 6. 将未修改 harness 里的 `import '/engine.js'` 直接映射到目标 engine.js 文件
  const engineUrl = pathToFileURL(ENGINE_PATH).href;
  module.registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === '/engine.js') return { url: engineUrl, shortCircuit: true };
      return nextResolve(specifier, context);
    },
  });

  await import(pathToFileURL(HARNESS_PATH).href);
  setImmediate(() => process.exit(0));
} catch (err) {
  await reportFatal(err);
  console.error(String((err && err.stack) || err));
  process.exit(1);
}
