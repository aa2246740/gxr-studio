// 导出的开发服务器钩子（window.__devExport），从 export_ui.ts 原样搬出来（文件不超过 800 行）。

import type { ExportCore } from '../core/export_api';
import type { FontKey } from '../lib/fonts';
import type { ExportFlow } from './export_ui';
import { replaceFontBytesForDev } from './font_loader';

/** 只在开发服务器里：测试改 binding、分批上限、在第几张模拟陷阱，读批次和内存。生产包里没有这段。 */
interface DevExport {
  binding?: string;
  chunkFiles?: number;
  trapAt?: number;
  inkTrapAt?: number;
  canvasReportPrefix?: string;
  /** 去 hint 的第二次导出：exact 时也把画布交出来。 */
  forceCanvas?: boolean;
  /** 待存满这么多张时，下一张的峰值估算按整页预算算：这一批停在 held，等交出去（模拟内存上限）。 */
  holdAfter?: number;
  installFonts?: (entries: Array<[FontKey, Uint8Array]>) => void;
  flow?: ExportFlow;
  core?: ExportCore;
}

export function dev(): DevExport | null {
  if (!import.meta.env.DEV) return null;
  const scope = window as unknown as { __devExport?: DevExport };
  scope.__devExport ??= {};
  const hook = scope.__devExport;
  hook.installFonts ??= (entries) => replaceFontBytesForDev(entries);
  return hook;
}
