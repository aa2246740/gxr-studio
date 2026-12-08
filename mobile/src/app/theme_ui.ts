// 顶栏极简外观切换圆钮（暗房 / 浅灰画廊），1.25px 光学细线图标。
// 使用模块级单次主题订阅统一刷新当前文档内按钮，避免页面重建后残留离屏闭包。

import { loadTheme, toggleTheme, watchTheme, type ThemeMode } from '../lib/theme';
import { button, icon } from './dom';

const SUN_ICON =
  'M12 16a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM12 2.5v2M12 19.5v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2.5 12h2M19.5 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4';
const MOON_ICON = 'M19.5 13.8A7.5 7.5 0 0 1 10.2 4.5a7.5 7.5 0 1 0 9.3 9.3z';

let subscribed = false;

function activeTheme(): ThemeMode {
  const cur = globalThis.document?.documentElement?.dataset.theme;
  return cur === 'light' || cur === 'dark' ? cur : loadTheme();
}

function paintToggle(btn: HTMLButtonElement, mode: ThemeMode): void {
  const isLight = mode === 'light';
  const nextLabel = isLight ? '切换到暗房外观' : '切换到浅灰外观';
  btn.dataset.mode = mode;
  btn.setAttribute('aria-label', nextLabel);
  btn.setAttribute('aria-pressed', String(isLight));
  btn.title = isLight ? '当前浅灰，点击切回暗房' : '当前暗房，点击切换浅灰';
  btn.replaceChildren(icon(isLight ? MOON_ICON : SUN_ICON));
}

function ensureThemeWatcher(): void {
  if (subscribed) return;
  subscribed = true;
  watchTheme((mode) => {
    const doc = globalThis.document;
    if (!doc) return;
    for (const node of doc.querySelectorAll<HTMLButtonElement>('[data-act="theme-toggle"]')) {
      paintToggle(node, mode);
    }
  });
}

/** 创建可挂载到顶栏的 44×44pt 命中区外观切换按钮。 */
export function createThemeToggle(): HTMLButtonElement {
  ensureThemeWatcher();
  const btn = button('nb plain theme-toggle', '');
  btn.dataset.act = 'theme-toggle';
  paintToggle(btn, activeTheme());
  btn.addEventListener('click', () => {
    paintToggle(btn, toggleTheme());
  });
  return btn;
}
