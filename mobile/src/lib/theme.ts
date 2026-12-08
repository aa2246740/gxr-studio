// 徕卡暗房（默认）与浅灰画廊双主题偏好：纯逻辑与轻量 DOM 应用，无外部依赖。

export type ThemeMode = 'dark' | 'light';

export const THEME_STORAGE_KEY = 'gxr.mobile.theme';
export const THEME_COLORS: Readonly<Record<ThemeMode, string>> = {
  dark: '#030304',
  light: '#f3f3f4',
};
export const STATUS_BAR_STYLES: Readonly<Record<ThemeMode, string>> = {
  dark: 'black-translucent',
  light: 'default',
};

const watchers = new Set<(mode: ThemeMode) => void>();

function storage(): Storage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

export function normalizeTheme(raw: unknown): ThemeMode {
  return raw === 'light' ? 'light' : 'dark';
}

export function loadTheme(): ThemeMode {
  try {
    return normalizeTheme(storage()?.getItem(THEME_STORAGE_KEY));
  } catch {
    return 'dark';
  }
}

export function applyTheme(mode: ThemeMode, doc: Document | undefined = globalThis.document): ThemeMode {
  const next = normalizeTheme(mode);
  if (!doc) return next;
  const root = doc.documentElement;
  if (root) {
    root.dataset.theme = next;
    root.style.colorScheme = next;
  }
  const meta = doc.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  if (meta) meta.content = THEME_COLORS[next];
  const statusBar = doc.querySelector<HTMLMetaElement>('meta[name="apple-mobile-web-app-status-bar-style"]');
  if (statusBar) statusBar.content = STATUS_BAR_STYLES[next];
  return next;
}

export function saveTheme(mode: ThemeMode, doc: Document | undefined = globalThis.document): ThemeMode {
  const next = applyTheme(mode, doc);
  try {
    storage()?.setItem(THEME_STORAGE_KEY, next);
  } catch {
    /* 隐私模式或存储受限时仅生效于本次会话。 */
  }
  for (const fn of [...watchers]) {
    try {
      fn(next);
    } catch {
      /* 单个订阅方异常不阻断其余控件刷新。 */
    }
  }
  return next;
}

export function toggleTheme(doc: Document | undefined = globalThis.document): ThemeMode {
  const current = doc?.documentElement?.dataset.theme;
  const cur = current === 'light' || current === 'dark' ? current : loadTheme();
  return saveTheme(cur === 'dark' ? 'light' : 'dark', doc);
}

export function initTheme(doc: Document | undefined = globalThis.document): ThemeMode {
  return applyTheme(loadTheme(), doc);
}

export function watchTheme(fn: (mode: ThemeMode) => void): () => void {
  watchers.add(fn);
  return () => {
    watchers.delete(fn);
  };
}
