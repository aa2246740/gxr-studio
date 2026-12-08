// 顶栏极简外观切换圆钮（暗房 / 浅灰画廊），1.25px 光学细线图标，自动随主题偏好同步。

import { loadTheme, toggleTheme, watchTheme, type ThemeMode } from '../lib/theme';
import { button, icon } from './dom';

const SUN_ICON =
  'M12 16a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM12 2.5v2M12 19.5v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2.5 12h2M19.5 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4';
const MOON_ICON = 'M19.5 13.8A7.5 7.5 0 0 1 10.2 4.5a7.5 7.5 0 1 0 9.3 9.3z';

function activeTheme(): ThemeMode {
  const cur = globalThis.document?.documentElement?.dataset.theme;
  return cur === 'light' || cur === 'dark' ? cur : loadTheme();
}

/** 创建可挂载到顶栏的 44×44pt 命中区外观切换按钮，并在节点脱离 DOM 后自动退订。 */
export function createThemeToggle(): HTMLButtonElement {
  const btn = button('nb plain theme-toggle', '');
  btn.dataset.act = 'theme-toggle';

  const paint = (mode: ThemeMode): void => {
    const isLight = mode === 'light';
    const nextLabel = isLight ? '切换到暗房外观' : '切换到浅灰外观';
    btn.dataset.mode = mode;
    btn.setAttribute('aria-label', nextLabel);
    btn.setAttribute('aria-pressed', String(isLight));
    btn.title = isLight ? '当前浅灰，点击切回暗房' : '当前暗房，点击切换浅灰';
    btn.replaceChildren(icon(isLight ? MOON_ICON : SUN_ICON));
  };

  paint(activeTheme());
  let off: (() => void) | null = null;
  off = watchTheme((mode) => {
    if (!btn.isConnected) {
      off?.();
      off = null;
      return;
    }
    paint(mode);
  });
  btn.addEventListener('click', () => {
    paint(toggleTheme());
  });
  return btn;
}
