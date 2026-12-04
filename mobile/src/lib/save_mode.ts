// 成片怎么交出去（2026-11-26）：电脑浏览器直接下载；手机和 iPad 开系统共享面板。
// iPadOS Safari（含配妙控键盘）报 Mac 的 UA 且有触摸点，仍算 iPad 走共享；
// Windows / 桌面 Linux / ChromeOS 触屏电脑会同时报 maxTouchPoints > 0 与 (pointer: fine)，明确识别为电脑。每次现查，不缓存。

export interface ComputerEnv {
  userAgent?: string;
  platform?: string;
  uaPlatform?: string;
  uaMobile?: boolean;
  maxTouchPoints?: number;
  /** `(pointer: fine)` 是否成立。 */
  finePointer?: boolean;
}

export function readComputerEnv(): ComputerEnv {
  const nav = typeof navigator === 'object' && navigator ? navigator : null;
  if (!nav) return {};
  const uad = (nav as Navigator & { userAgentData?: { platform?: unknown; mobile?: unknown } }).userAgentData;
  return {
    userAgent: typeof nav.userAgent === 'string' ? nav.userAgent : '',
    platform: typeof nav.platform === 'string' ? nav.platform : '',
    uaPlatform: typeof uad?.platform === 'string' ? uad.platform : '',
    uaMobile: typeof uad?.mobile === 'boolean' ? uad.mobile : undefined,
    maxTouchPoints: typeof nav.maxTouchPoints === 'number' ? nav.maxTouchPoints : undefined,
    finePointer: typeof globalThis.matchMedia === 'function' && globalThis.matchMedia('(pointer: fine)').matches,
  };
}

function isNonAppleDesktopOs(env: ComputerEnv): boolean {
  if (env.uaMobile === true) return false;
  const ua = env.userAgent ?? '';
  const platform = env.platform ?? '';
  const uaPlatform = env.uaPlatform ?? '';
  if (/\b(Android|iPhone|iPad|iPod|Mobile)\b/i.test(ua)) return false;
  if (/\b(Android|iPhone|iPad|iPod)\b/i.test(platform)) return false;
  if (/\b(Android|iOS|iPhone|iPad)\b/i.test(uaPlatform)) return false;
  if (/\bWindows\b/i.test(ua) || /^Win/i.test(platform) || /^Windows$/i.test(uaPlatform)) return true;
  if (/\bCrOS\b/i.test(ua) || /^Chrome OS$/i.test(uaPlatform)) return true;
  return /\bLinux\b/i.test(ua) && /\b(X11|Wayland|Ubuntu|Fedora)\b/i.test(ua);
}

/** 电脑浏览器判定（纯函数）：支持无触控电脑与带触屏/触控 HID 的 Windows/桌面 Linux/ChromeOS，绝不误判 iPad/iPhone/Android。 */
export function isComputerEnv(env: ComputerEnv = readComputerEnv()): boolean {
  if (env.finePointer !== true) return false;
  if (typeof env.maxTouchPoints !== 'number') return false;
  if (env.maxTouchPoints === 0) return true;
  return isNonAppleDesktopOs(env);
}

export function isComputer(): boolean {
  return isComputerEnv();
}

/** 底栏和导出选项上的主按钮：手机「存到相册」，电脑「导出」（做好后点就绪条的「下载 JPG」才下载，2026-11-30）。 */
export function saveWord(): string {
  return isComputer() ? '导出' : '存到相册';
}

/** 就绪条上交出成片的按钮：手机「存进相册」，电脑「下载」。 */
export function readyWord(): string {
  return isComputer() ? '下载' : '存进相册';
}

/** 底栏主按钮的读屏名称（Label in Name：含按钮上的字）。`ready` / `busy`：就绪条亮着、当前照片已做好或正在导出。 */
export function saveAria(state: 'default' | 'ready' | 'busy' = 'default'): string {
  const save = saveWord();
  if (state === 'ready') return `${save}：当前照片已做好，请点上方${isComputer() ? '下载 JPG' : readyWord()}`;
  if (state === 'busy') return `${save}：当前照片正在导出`;
  return isComputer() ? '导出当前照片并下载' : '导出当前照片并存到相册';
}
