// 单带只保存当前照片的选择。拖动时预览，松手才推进版本、历史与草稿。
import { normalizeCreative, type CreativeSpec } from '../lib/creative_spec';
import { button, el } from './dom';
import { scheduleDraftSave } from './draft_bar';
import { forgetEditedThumb } from './edited_thumbs';
import type { Photo } from './model';

const names = { none: '关', hdf: 'HDF 柔光', halation: '电影红晕', light_leak: '漏光' };
type Kind = CreativeSpec['kind'];

export function creativeSummary(photo: Photo): string {
  const spec = normalizeCreative(photo.creative);
  if (!spec) return '关';
  const value = spec.strength == null ? spec.level : spec.strength + '%';
  return names[spec.kind] + ' · ' + (spec.kind === 'light_leak' ? '#' + spec.seed : value);
}

function nextSeed(previous?: number): number {
  const random = crypto.getRandomValues(new Uint32Array(1))[0];
  return previous ? (previous + random % 65534) % 65535 + 1 : random % 65535 + 1;
}

interface CreativeHooks {
  back(): void;
  preview(): void;
  commit(): void;
}

export class CreativeBand {
  readonly panel = el('div', 'creative-band');
  private readonly levels = el('div', 'creative-levels');
  private readonly slider = el('input', 'creative-slider');
  private readonly value = el('output', 'creative-value');
  private readonly seed = el('span', 'creative-seed');
  private readonly reset = button('creative-action', '重置');
  private readonly reroll = button('creative-action', '换一次');
  private readonly modes = new Map<Kind, HTMLButtonElement>();
  private lastSeed?: number;
  private sliding = false;

  constructor(private readonly photo: Photo, private readonly hooks: CreativeHooks) {
    this.panel.dataset.panel = 'creative';
    const header = el('div', 'creative-header');
    const back = button('creative-action', '‹ 更多');
    back.addEventListener('click', () => hooks.back());
    const title = el('div', 'creative-title');
    title.append(el('b', '', '创意外观'));
    if (!photo.dng) title.append(el('small', '', '仅 JPG · 叠加在现有画面上'));
    this.reset.addEventListener('click', () => this.commit(null));
    this.reroll.addEventListener('click', () => {
      if (photo.creative) this.commit({ ...photo.creative, seed: nextSeed(photo.creative.seed) });
    });
    header.append(back, title, this.seed, this.reroll, this.reset);

    const modes = el('div', 'creative-modes');
    modes.setAttribute('role', 'group');
    modes.setAttribute('aria-label', '创意效果');
    for (const kind of Object.keys(names) as Kind[]) {
      const mode = button('creative-chip', names[kind]);
      mode.dataset.kind = kind;
      mode.addEventListener('click', () => {
        if ((photo.creative?.kind ?? 'none') === kind) return;
        if (kind === 'none') return this.commit(null);
        const spec: CreativeSpec = { kind, level: 2 };
        if (kind === 'light_leak') spec.seed = this.lastSeed ?? nextSeed();
        this.commit(spec);
      });
      modes.append(mode);
      this.modes.set(kind, mode);
    }
    this.levels.setAttribute('role', 'group');
    this.levels.setAttribute('aria-label', '机内档位与强度');
    for (const level of [1, 2, 3] as const) {
      const chip = button('creative-chip', String(level));
      chip.dataset.level = String(level);
      chip.addEventListener('click', () => {
        if (photo.creative) this.commit({ ...photo.creative, level, strength: null });
      });
      this.levels.append(chip);
    }
    this.slider.type = 'range';
    this.slider.min = '0';
    this.slider.max = '100';
    this.slider.setAttribute('aria-label', '创意强度');
    this.slider.addEventListener('input', () => {
      if (!photo.creative) return;
      this.sliding = true;
      photo.creative = { ...photo.creative, strength: this.slider.valueAsNumber };
      this.refresh();
      hooks.preview();
    });
    this.slider.addEventListener('change', () => this.flush());
    this.slider.addEventListener('blur', () => this.flush());
    this.levels.append(this.slider, this.value);
    this.panel.append(header, modes, this.levels);
    this.refresh();
  }

  flush(): void {
    if (this.sliding) this.commit(this.photo.creative ?? null);
  }

  private commit(spec: CreativeSpec | null): void {
    this.sliding = false;
    this.photo.creative = normalizeCreative(spec);
    this.photo.rev += 1;
    forgetEditedThumb(this.photo.id, true);
    scheduleDraftSave();
    this.refresh();
    this.hooks.commit();
  }

  refresh(): void {
    const spec = this.photo.creative;
    const kind = spec?.kind ?? 'none';
    for (const [key, mode] of this.modes) mode.setAttribute('aria-pressed', String(key === kind));
    this.levels.hidden = this.reset.hidden = kind === 'none';
    this.reroll.hidden = this.seed.hidden = kind !== 'light_leak';
    if (!spec) return;
    if (kind === 'light_leak') {
      this.lastSeed = spec.seed ?? 1;
      this.seed.textContent = '#' + this.lastSeed;
    }
    const level = spec.level ?? 2;
    for (const chip of this.levels.querySelectorAll('button')) {
      chip.setAttribute('aria-pressed', String(spec.strength == null && Number(chip.dataset.level) === level));
    }
    this.slider.value = String(spec.strength ?? Math.round(level * 100 / 3));
    this.value.value = this.slider.value + '%';
  }
}
