// 创意外观参数规范化（纯逻辑零依赖，供缩略图签名、草稿、粘贴、历史和导出共用）。

export interface CreativeSpec {
  kind: 'none' | 'hdf' | 'halation' | 'light_leak';
  level?: 1 | 2 | 3;
  strength?: number | null;
  seed?: number;
}

const CREATIVE_KINDS = new Set<string>(['hdf', 'halation', 'light_leak']);

/** 规范化创意效果：无效果或强度为 0 时返回 null，其余只保留有效键。 */
export function normalizeCreative(raw: unknown): CreativeSpec | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  if (typeof o.kind !== 'string' || !CREATIVE_KINDS.has(o.kind)) return null;
  const kind = o.kind as 'hdf' | 'halation' | 'light_leak';
  const rawLevel = o.level;
  const level: 1 | 2 | 3 = rawLevel === 1 || rawLevel === 2 || rawLevel === 3 ? rawLevel : 2;
  let strength: number | null | undefined;
  if (o.strength !== undefined && o.strength !== null) {
    if (typeof o.strength !== 'number' || !Number.isFinite(o.strength)) return null;
    const clamped = Math.max(0, Math.min(100, Math.round(o.strength * 10000) / 10000));
    if (clamped === 0) return null;
    strength = clamped;
  }
  const out: CreativeSpec = { kind, level };
  if (strength !== undefined) out.strength = strength;
  if (kind === 'light_leak') {
    const rawSeed = o.seed;
    const seed =
      typeof rawSeed === 'number' && Number.isInteger(rawSeed) && rawSeed >= 1 && rawSeed <= 65535
        ? rawSeed
        : 1;
    out.seed = seed;
  }
  return out;
}
