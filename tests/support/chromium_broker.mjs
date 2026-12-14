// 按 pytest worker 复用的 Chromium launchServer 代理。
// 只在 127.0.0.1 随机端口监听，按规范化启动参数桶复用同一个 headless Chromium 实例，
// 测试之间各自用独立 BrowserContext 隔离，退出时用 server.close() 正常关闭避免残留进程。

import http from 'node:http';
import { pathToFileURL } from 'node:url';

const [realRuntimePath] = process.argv.slice(2);
if (!realRuntimePath) {
  console.error('usage: node chromium_broker.mjs <runtime.mjs>');
  process.exit(2);
}

const realRuntime = await import(pathToFileURL(realRuntimePath).href);
const pinned = realRuntime.verifyPinnedRuntime();
const { chromium } = await realRuntime.loadPinnedPlaywright();

const MAX_SERVERS = Number(process.env.GXR_CHROMIUM_BROKER_MAX || 2);
const LAUNCH_TIMEOUT_MS = Number(process.env.GXR_CHROMIUM_LAUNCH_TIMEOUT_MS || 25_000);
/** @type {Map<string, { server: any, wsEndpoint: string, args: string[], active: number, lastUsed: number }>} */
const pool = new Map();
/** @type {Map<string, Promise<any>>} */
const inflight = new Map();

function canonicalKey(args) {
  const list = Array.isArray(args) ? args.map(String) : [];
  return JSON.stringify([...list].sort());
}

async function launchServerWithTimeout(cleanArgs) {
  let timedOut = false;
  let timer = null;
  const launchPromise = chromium.launchServer({
    headless: true,
    executablePath: pinned.executablePath,
    args: cleanArgs,
  });
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      reject(new Error(`chromium.launchServer timed out after ${LAUNCH_TIMEOUT_MS}ms`));
    }, LAUNCH_TIMEOUT_MS);
  });
  try {
    return await Promise.race([launchPromise, timeoutPromise]);
  } catch (err) {
    if (timedOut) {
      // 若超时后浏览器仍延迟拉起，立即关闭避免残留进程
      void launchPromise.then((lateServer) => lateServer.close().catch(() => {})).catch(() => {});
    }
    throw err;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function evictIfNeeded(skipKey) {
  if (pool.size < MAX_SERVERS) return;
  const idle = [...pool.entries()]
    .filter(([k, entry]) => k !== skipKey && entry.active <= 0)
    .sort((a, b) => a[1].lastUsed - b[1].lastUsed);
  for (const [k, entry] of idle) {
    if (pool.size < MAX_SERVERS) break;
    pool.delete(k);
    try {
      await entry.server.close();
    } catch {
      // 忽略关闭异常
    }
  }
}

async function acquire(args) {
  const cleanArgs = Array.isArray(args) ? args.map(String) : [];
  const key = canonicalKey(cleanArgs);
  const existing = pool.get(key);
  if (existing && existing.server.process()?.exitCode === null) {
    existing.active += 1;
    existing.lastUsed = Date.now();
    return { key, wsEndpoint: existing.wsEndpoint };
  }
  if (existing) pool.delete(key);

  if (inflight.has(key)) {
    const entry = await inflight.get(key);
    entry.active += 1;
    entry.lastUsed = Date.now();
    return { key, wsEndpoint: entry.wsEndpoint };
  }

  const startPromise = (async () => {
    await evictIfNeeded(key);
    const server = await launchServerWithTimeout(cleanArgs);
    const entry = {
      server,
      wsEndpoint: server.wsEndpoint(),
      args: cleanArgs,
      active: 0,
      lastUsed: Date.now(),
    };
    server.on('close', () => {
      if (pool.get(key) === entry) pool.delete(key);
    });
    pool.set(key, entry);
    return entry;
  })();

  inflight.set(key, startPromise);
  // 防止首个调用方先断开后出现未捕获拒绝，并在失败时立即清掉 inflight 避免后续请求传染卡死
  startPromise.catch(() => {
    if (inflight.get(key) === startPromise) inflight.delete(key);
  });
  try {
    const entry = await startPromise;
    entry.active += 1;
    entry.lastUsed = Date.now();
    return { key, wsEndpoint: entry.wsEndpoint };
  } catch (err) {
    if (inflight.get(key) === startPromise) inflight.delete(key);
    throw err;
  } finally {
    if (inflight.get(key) === startPromise) inflight.delete(key);
  }
}

function release(key) {
  const entry = pool.get(key);
  if (!entry) return;
  entry.active = Math.max(0, entry.active - 1);
  entry.lastUsed = Date.now();
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      try {
        resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {});
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

const httpServer = http.createServer(async (req, res) => {
  try {
    if (req.method === 'GET' && req.url === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, servers: pool.size }));
      return;
    }
    if (req.method === 'POST' && req.url === '/endpoint') {
      const body = await readJson(req);
      const data = await acquire(body.args || []);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(data));
      return;
    }
    if (req.method === 'POST' && req.url === '/release') {
      const body = await readJson(req);
      if (body.key) release(String(body.key));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
      return;
    }
    res.writeHead(404);
    res.end('not found');
  } catch (err) {
    res.writeHead(500, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
  }
});

let shuttingDown = false;
async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  httpServer.close();
  const entries = [...pool.values()];
  pool.clear();
  await Promise.allSettled(entries.map((entry) => entry.server.close()));
  process.exit(0);
}

process.on('SIGTERM', () => { void shutdown(); });
process.on('SIGINT', () => { void shutdown(); });
process.stdin.resume();
process.stdin.on('end', () => { void shutdown(); });

httpServer.listen(0, '127.0.0.1', () => {
  const addr = httpServer.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  process.stdout.write(`${JSON.stringify({ port })}\n`);
});
