// 真浏览器驱动脚本共用：显卡预览没有接手时，把判断「为什么」要用到的东西交出去。
// 内容和 viewer_browser.mjs 里「collect WebGPU diagnostics」那一步相同（开关、本机选择、适配器、这张照片的 /gpu、引擎能不能建、
// 页面自己那台引擎有没有），再加 Chrome 日志里的两样：和显卡有关的最后 30 行，以及「画布的共享图像建不起来」这一种错误
// （Linux 无头 Chrome 的软件显卡：设备建得起来，但 WebGPU 画布显示不出来，页面的引擎随即失效，退回服务器出图）。
// Python 那边的 cannot_present()（tests/test_viewer_browser.py）据此决定 Linux 上跳过、macOS 强制跑。
import { readFileSync } from 'node:fs';

// 画布上不了屏时 Chrome 日志里的错：共享图像建不起来（Unable to create shared image），或者取不到（ProduceMemory … non-existent mailbox，
// 软件显卡上画布会短暂出现、引擎还活着、画面却一直出不来时是这一种）。两个驱动脚本都用它。
export const SHARED_IMAGE_ERROR = /Unable to create shared image|SharedImageBackingFactory|SharedImageManager::ProduceMemory|non-existent mailbox/;

// Chrome 的日志文件：尾部、整份、和显卡有关的行。整份日志只用来查有没有某一种错误（只看尾部会漏掉早先的报错）。
export function chromeLogReader(path) {
  const read = () => {
    try {
      return readFileSync(path, 'utf8');
    } catch {
      return '';
    }
  };
  return {
    tail: (n = 3000) => read().slice(-n),
    full: read,
    gpuLines: () => read().split('\n').filter((l) => /gpu|webgpu|dawn|swiftshader|vulkan|watchdog|lost|context|shared ?image|mailbox/i.test(l)).slice(-30).map((l) => l.slice(0, 300)),
    sharedImageError: () => SHARED_IMAGE_ERROR.test(read()),
  };
}

// 在页面里跑的诊断（返回 Promise 的表达式）。photoId：要看的这张照片。
export const diagnosticsExpression = (photoId) => `(async () => {
  const d = { navigatorGpu: !!navigator.gpu, pref: localStorage.getItem('gxr-studio.gpu-preview') };
  try { d.flag = (await (await fetch('/api/settings')).json()).gpu_preview; } catch (e) { d.settingsError = String(e); }
  try { const g = await (await fetch('/api/photos/${photoId}/gpu')).json(); d.photo = { enabled: g.enabled, keys: Object.keys(g).slice(0, 24) }; } catch (e) { d.photoError = String(e); }
  try {
    const a = navigator.gpu ? await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' }) : null;
    d.adapter = a ? { vendor: a.info?.vendor, architecture: a.info?.architecture, description: a.info?.description, fallback: a.info?.isFallbackAdapter } : null;
  } catch (e) { d.adapterError = String(e); }
  try { const m = await import('/assets/gpu/engine.js'); d.engine = (await m.Engine.create()) ? 'created' : 'null'; } catch (e) { d.engineError = String(e).slice(0, 300); }
  // 页面自己的那台引擎（和页面同一个模块实例）：没建起来，还是建了又丢了（设备丢失后整个会话都走服务器）
  try {
    const st = await import('/assets/gpu_stage.js');
    const e = st.gpuEngineForTests();
    d.pageEngine = e ? { lost: !!e.lost, currentKey: typeof e.currentKey === 'function' ? e.currentKey() : null } : null;
  } catch (e) { d.pageEngineError = String(e).slice(0, 300); }
  d.stage = { classes: document.querySelector('.stage-area, .stage')?.className || null, img: !!document.querySelector('.pv-img'), canvas: !!document.querySelector('canvas') };
  return d;
})()`;

// 等显卡画布出现并接手（readyExpr 为页面内返回真值的表达式）。
// Linux 无头 Chrome 的软件显卡能建设备但画布共享图像建不起来时，Chrome 日志会立刻出现 SHARED_IMAGE_ERROR，
// 页面引擎随即退回服务器出图；未设 GXR_REQUIRE_GPU_TEST=1 时不必干等满 120 秒再交给 Python 跳过。
// macOS 或 GXR_REQUIRE_GPU_TEST=1 保持原有单次 timeoutMs 等待，行为不变。
export async function waitForGpuCanvas({ evalIn, gpuLog, readyExpr, settleMs = 0, timeoutMs = 120000 }) {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const waitBody = (ms) => `(async () => {
    const wait = (n) => new Promise((r) => setTimeout(r, n));
    const t0 = performance.now();
    while (performance.now() - t0 < ${ms}) {
      if (${readyExpr}) return Math.round(performance.now() - t0);
      await wait(15);
    }
    return null;
  })()`;
  const started = Date.now();
  const canFastFail = process.platform === 'linux' && process.env.GXR_REQUIRE_GPU_TEST !== '1';
  if (!canFastFail) {
    const ok = await evalIn(waitBody(timeoutMs), timeoutMs + 10000);
    if (ok === null) return null;
    if (settleMs > 0) await sleep(settleMs);
    return Date.now() - started;
  }
  let sharedErrAt = null;
  while (Date.now() - started < timeoutMs) {
    const remain = timeoutMs - (Date.now() - started);
    const slice = Math.min(1000, remain);
    const ok = await evalIn(waitBody(slice), slice + 10000);
    if (ok !== null) {
      // Linux 无头 SwiftShader 的 .gpu 画布可能短暂挂载后再报 SharedImage 错并退回服务器，
      // 至少稳住 1 秒确认没有退回也没有 SharedImage 报错才算真正接手。
      await sleep(Math.max(settleMs, 1000));
      const stillReady = await evalIn(`Boolean(${readyExpr})`, 5000).catch(() => false);
      if (stillReady && !gpuLog.sharedImageError()) return Date.now() - started;
    }
    if (gpuLog.sharedImageError()) {
      if (sharedErrAt === null) sharedErrAt = Date.now();
      // 等页面把失效引擎清成 null（cannot_present 需要 pageEngine === null），最多宽限 5 秒防卡死
      const engine = await evalIn(
        `import('/assets/gpu_stage.js').then((st) => { const e = st.gpuEngineForTests(); return e ? { lost: !!e.lost } : null; })`,
        5000,
      ).catch(() => ({ probeError: true }));
      if (engine === null || Date.now() - sharedErrAt >= 5000) return null;
    }
  }
  return null;
}
