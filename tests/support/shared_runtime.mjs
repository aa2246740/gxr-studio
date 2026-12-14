// 透明包装全局 Playwright runtime.mjs：启用共享 Chromium 代理时复用到 worker 级
// BrowserServer（通过 chromium.connect 接入、每个驱动独享隔离 BrowserContext、close 只关本驱动上下文），
// 未启用或遇到非标准启动项时无感回退到原始 launchPinnedChromium。

import { homedir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const realPath =
  process.env.GXR_REAL_PLAYWRIGHT_RUNTIME ||
  process.env.GXR_PLAYWRIGHT_RUNTIME ||
  path.join(homedir(), '.codex', 'playwright-runtime', 'runtime.mjs');

const real = await import(pathToFileURL(realPath).href);

export const pinnedRuntime = real.pinnedRuntime;
export const verifyPinnedRuntime = real.verifyPinnedRuntime;
export const loadPinnedPlaywright = real.loadPinnedPlaywright;

const SUPPORTED_KEYS = new Set(['args', 'headless', 'executablePath']);

function canShare(options) {
  if (process.env.GXR_SHARED_CHROMIUM === '0') return false;
  if (!process.env.GXR_CHROMIUM_BROKER_URL) return false;
  if (!options || typeof options !== 'object') return true;
  if (options.headless === false) return false;
  if (options.executablePath && options.executablePath !== pinnedRuntime.executablePath) return false;
  for (const key of Object.keys(options)) {
    if (!SUPPORTED_KEYS.has(key)) return false;
  }
  return true;
}

const BROKER_ENDPOINT_TIMEOUT_MS = Number(process.env.GXR_CHROMIUM_BROKER_TIMEOUT_MS || 30_000);
const BROKER_RELEASE_TIMEOUT_MS = 5_000;

async function postBroker(brokerUrl, route, payload, timeoutMs = BROKER_ENDPOINT_TIMEOUT_MS) {
  const res = await fetch(`${brokerUrl}${route}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`broker ${route} failed: ${res.status}`);
  return res.json();
}

export async function launchPinnedChromium(options = {}) {
  if (!canShare(options)) {
    return real.launchPinnedChromium(options);
  }
  const brokerUrl = process.env.GXR_CHROMIUM_BROKER_URL;
  let lease = null;
  try {
    lease = await postBroker(brokerUrl, '/endpoint', { args: Array.isArray(options.args) ? options.args : [] });
    const { chromium } = await loadPinnedPlaywright();
    const rawBrowser = await chromium.connect(lease.wsEndpoint);
    const ownedContexts = new Set();
    let closed = false;

    const releaseLease = async () => {
      if (closed) return;
      closed = true;
      await Promise.allSettled([...ownedContexts].map((ctx) => ctx.close()));
      ownedContexts.clear();
      try {
        await rawBrowser.close();
      } catch {
        // 断开连接时忽略远端已关闭错误
      }
      if (lease?.key) {
        await postBroker(brokerUrl, '/release', { key: lease.key }, BROKER_RELEASE_TIMEOUT_MS).catch(() => {});
      }
    };

    return new Proxy(rawBrowser, {
      get(target, prop, receiver) {
        if (prop === 'newContext') {
          return async (...args) => {
            const ctx = await target.newContext(...args);
            ownedContexts.add(ctx);
            ctx.once('close', () => ownedContexts.delete(ctx));
            return ctx;
          };
        }
        if (prop === 'newPage') {
          return async (...args) => {
            const page = await target.newPage(...args);
            const ctx = page.context();
            ownedContexts.add(ctx);
            ctx.once('close', () => ownedContexts.delete(ctx));
            return page;
          };
        }
        if (prop === 'close') {
          return releaseLease;
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
  } catch {
    if (lease?.key) {
      await postBroker(brokerUrl, '/release', { key: lease.key }, BROKER_RELEASE_TIMEOUT_MS).catch(() => {});
    }
    return real.launchPinnedChromium(options);
  }
}
