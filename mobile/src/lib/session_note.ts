// 会话异常重载面包屑：记下当前打开的照片数与是否在导出；主动清空时移除。
// 下次开机若残留 count > 0，说明页面曾被刷新或系统回收，在开始页给出一句明确提示。

export const SESSION_CRUMB_KEY = 'gxr.mobile.session_crumb';

export interface SessionCrumb {
  count: number;
  exporting: boolean;
  ts: number;
}

/** 隐私模式或 localStorage 不可读写时的内存回退（绑定存储引用，换 mock 存储不串状态）。 */
let memoryRef: unknown = null;
let memoryValue: string | null = null;
let memoryActive = false;

function getStorage(): Storage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

function syncScope(storage: Storage | null): void {
  const ref = storage ?? null;
  if (ref !== memoryRef) {
    memoryRef = ref;
    memoryValue = null;
    memoryActive = false;
  }
}

function readRaw(): string | null {
  const s = getStorage();
  syncScope(s);
  if (!s || memoryActive) return memoryValue;
  try {
    return s.getItem(SESSION_CRUMB_KEY);
  } catch {
    return memoryValue;
  }
}

function writeRaw(value: string | null): void {
  const s = getStorage();
  syncScope(s);
  if (!s) {
    memoryValue = value;
    memoryActive = true;
    return;
  }
  try {
    if (value === null) s.removeItem(SESSION_CRUMB_KEY);
    else s.setItem(SESSION_CRUMB_KEY, value);
    memoryValue = null;
    memoryActive = false;
  } catch {
    memoryValue = value;
    memoryActive = true;
  }
}

export function resetSessionNoteMemoryForTest(): void {
  memoryRef = null;
  memoryValue = null;
  memoryActive = false;
}

export function saveSessionCrumb(count: number, exporting: boolean, now: number = Date.now()): void {
  if (!Number.isFinite(count) || count <= 0) {
    writeRaw(null);
    return;
  }
  writeRaw(JSON.stringify({ count: Math.floor(count), exporting: Boolean(exporting), ts: now }));
}

export function clearSessionCrumb(): void {
  writeRaw(null);
}

export function parseSessionCrumb(raw: string | null): SessionCrumb | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const obj = parsed as Record<string, unknown>;
    if (typeof obj.count !== 'number' || !Number.isFinite(obj.count) || obj.count <= 0) return null;
    return {
      count: Math.floor(obj.count),
      exporting: Boolean(obj.exporting),
      ts: typeof obj.ts === 'number' && Number.isFinite(obj.ts) ? obj.ts : 0,
    };
  } catch {
    return null;
  }
}

/** 开机调用一次：若上次会话有照片且未主动清空，返回提示语并消费该记录。 */
export function consumeUnexpectedReloadNote(): string | null {
  const crumb = parseSessionCrumb(readRaw());
  writeRaw(null);
  if (!crumb) return null;
  if (crumb.exporting) {
    return `上次导出期间页面被刷新或系统回收，${crumb.count} 张照片已清空，请重新选照片。`;
  }
  return `上次打开的 ${crumb.count} 张照片因页面刷新或系统回收已清空，请重新选照片。`;
}
