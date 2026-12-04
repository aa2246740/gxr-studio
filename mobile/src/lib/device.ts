// 设备名称判定（iPad / iPhone / 电脑）：纯函数，便于 Node 单测传参验证，浏览器运行时自动读取 navigator。
// iPadOS Safari 默认将 UA/platform 报成 Macintosh，需结合 maxTouchPoints > 1 识别；横屏手机保持 iPhone。
// 电脑与 lib/save_mode.ts 的 isComputer() 共用同一套纯规则（含触屏 Windows / 桌面 Linux / ChromeOS）。

import { isComputerEnv, readComputerEnv, type ComputerEnv } from './save_mode.ts';

export { saveWord } from './save_mode.ts';

export type DeviceEnv = ComputerEnv;

export type DeviceName = 'iPad' | 'iPhone' | '电脑';

/** 判定当前环境是否为 iPad：需同时满足多点触控（maxTouchPoints > 1）与 Mac/iPad 平台或 UA，不靠视口尺寸。 */
export function isIpadDevice(env: DeviceEnv = readComputerEnv()): boolean {
  const ua = env.userAgent ?? '';
  const platform = env.platform ?? '';
  const touch = env.maxTouchPoints ?? 0;
  if (touch <= 1) return false;
  return /\b(iPad|Macintosh|MacIntel)\b/i.test(ua) || /\biPad\b/i.test(platform) || /Mac/i.test(platform);
}

/** 电脑浏览器：与 isComputer() 共用 isComputerEnv，确保触屏 Windows/Linux/ChromeOS 识别为电脑且绝不误判 iPad。 */
export function isComputerDevice(env: DeviceEnv = readComputerEnv()): boolean {
  return !isIpadDevice(env) && isComputerEnv(env);
}

/** 界面文案使用的设备名：iPadOS 返回「iPad」，电脑返回「电脑」，其余（含横屏手机与非触控测试环境）返回「iPhone」。 */
export function deviceName(env: DeviceEnv = readComputerEnv()): DeviceName {
  if (isIpadDevice(env)) return 'iPad';
  return isComputerDevice(env) ? '电脑' : 'iPhone';
}

/**
 * 「这台 iPhone」「这台 iPad」「这台电脑」，可带上后面的话。中文和拉丁字之间留一个空格，中文和中文之间不留：
 * `thisDevice('上')` 是「这台 iPhone 上」或「这台电脑上」；标点前不留空格。
 */
export function thisDevice(tail = '', env: DeviceEnv = readComputerEnv()): string {
  const name = deviceName(env);
  const phrase = name === '电脑' ? '这台电脑' : `这台 ${name}`;
  return /[A-Za-z]$/.test(phrase) && /^[一-鿿]/.test(tail) ? `${phrase} ${tail}` : phrase + tail;
}

/** 起始页的帮助链接、帮助面板标题和网格「更多」那一行：手机「怎么把卡插到 iPhone」，电脑「怎么把存储卡接到电脑」。 */
export function cardHelpTitle(env: DeviceEnv = readComputerEnv()): string {
  return isComputerDevice(env) ? '怎么把存储卡接到电脑' : `怎么把卡插到 ${deviceName(env)}`;
}
