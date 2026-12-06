// 开发期可开关 UI 事件轨迹缓冲（window.__devTrace）：定位 popover 竞态、焦点跳转与右键时序。
// 仅在 import.meta.env.DEV 下由 main.ts 动态加载，生产构建完全剔除（mobile-check 拦截 __dev）。
// 隐私约束：绝不记录照片名、文件名、EXIF、文本内容或输入框值，仅记录元素标签/id/class/data-act 与事件元数据。

export interface TraceEntry {
  t: number;
  type: string;
  target: string;
  key?: string;
  code?: string;
  mods?: string;
  button?: number;
  pointerId?: number;
  pointerType?: string;
  oldState?: string;
  newState?: string;
  tag?: string;
  detail?: string;
}

export interface DevTraceHook {
  enable: (maxEntries?: number) => void;
  disable: () => void;
  isEnabled: () => boolean;
  clear: () => void;
  dump: () => TraceEntry[];
  mark: (tag: string, detail?: string) => void;
}

const DEFAULT_LIMIT = 500;
const MAX_LIMIT = 5000;
const CAPTURED_EVENTS = ['pointerdown', 'pointerup', 'contextmenu', 'keydown', 'focusin', 'toggle'] as const;

function describeTarget(node: EventTarget | null): string {
  if (!(node instanceof Element)) return node === window ? 'window' : node === document ? 'document' : 'other';
  let out = node.tagName.toLowerCase();
  if (node.id && /^[A-Za-z0-9_-]{1,40}$/.test(node.id)) out += `#${node.id}`;
  const cls = Array.from(node.classList)
    .filter((name) => /^[A-Za-z0-9_-]{1,32}$/.test(name))
    .slice(0, 3);
  if (cls.length) out += `.${cls.join('.')}`;
  const act = node.getAttribute('data-act');
  if (act && /^[A-Za-z0-9_-]{1,40}$/.test(act)) out += `[data-act=${act}]`;
  const role = node.getAttribute('role');
  if (role && /^[a-z-]{1,24}$/.test(role)) out += `[role=${role}]`;
  return out;
}

function formatMods(ev: KeyboardEvent): string | undefined {
  const parts: string[] = [];
  if (ev.metaKey) parts.push('M');
  if (ev.ctrlKey) parts.push('C');
  if (ev.altKey) parts.push('A');
  if (ev.shiftKey) parts.push('S');
  return parts.length ? parts.join('+') : undefined;
}

function nowMs(): number {
  return Math.round(performance.now() * 10) / 10;
}

export function installDevTrace(): DevTraceHook | null {
  if (!import.meta.env.DEV) return null;
  const scope = window as unknown as { __devTrace?: DevTraceHook };
  if (scope.__devTrace) return scope.__devTrace;

  let active = false;
  let limit = DEFAULT_LIMIT;
  let ring: TraceEntry[] = [];

  const push = (entry: TraceEntry): void => {
    ring.push(entry);
    if (ring.length > limit) ring = ring.slice(ring.length - limit);
  };

  const listener = (ev: Event): void => {
    if (!active) return;
    const entry: TraceEntry = { t: nowMs(), type: ev.type, target: describeTarget(ev.target) };
    if (ev instanceof PointerEvent) {
      entry.button = ev.button;
      entry.pointerId = ev.pointerId;
      entry.pointerType = ev.pointerType;
    } else if (ev instanceof MouseEvent && ev.type === 'contextmenu') {
      entry.button = ev.button;
    } else if (ev instanceof KeyboardEvent) {
      // 不记录输入控件内的具体字符键，防止意外落入文本输入内容。
      const inEditable =
        ev.target instanceof HTMLInputElement ||
        ev.target instanceof HTMLTextAreaElement ||
        (ev.target instanceof HTMLElement && ev.target.isContentEditable);
      entry.key = inEditable && ev.key.length === 1 ? '<char>' : ev.key;
      entry.code = inEditable ? undefined : ev.code;
      entry.mods = formatMods(ev);
    } else if (ev.type === 'toggle') {
      const tev = ev as Event & { oldState?: string; newState?: string };
      if (tev.oldState) entry.oldState = tev.oldState;
      if (tev.newState) entry.newState = tev.newState;
    }
    push(entry);
  };

  const hook: DevTraceHook = {
    enable(maxEntries?: number) {
      if (typeof maxEntries === 'number' && Number.isFinite(maxEntries) && maxEntries >= 10) {
        limit = Math.min(Math.floor(maxEntries), MAX_LIMIT);
        if (ring.length > limit) ring = ring.slice(ring.length - limit);
      }
      if (active) return;
      active = true;
      for (const name of CAPTURED_EVENTS) document.addEventListener(name, listener, true);
    },
    disable() {
      if (!active) return;
      active = false;
      for (const name of CAPTURED_EVENTS) document.removeEventListener(name, listener, true);
    },
    isEnabled: () => active,
    clear() {
      ring = [];
    },
    dump: () => ring.map((item) => ({ ...item })),
    mark(tag: string, detail?: string) {
      if (!active) return;
      const entry: TraceEntry = { t: nowMs(), type: 'mark', target: 'app', tag: String(tag).slice(0, 64) };
      if (detail !== undefined) entry.detail = String(detail).slice(0, 120);
      push(entry);
    },
  };

  scope.__devTrace = hook;
  if (new URLSearchParams(location.search).get('trace') === '1') hook.enable();
  return hook;
}
