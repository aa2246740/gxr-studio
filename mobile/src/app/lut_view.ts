// 编辑器 128pt 单带里的 LUT 子视图：带首「配方 | LUT」切换 + 不用 LUT + 已导入 LUT 卡，顶栏放色彩空间、状态提示与导入 LUT。
// 后台按单队列调用短命 Worker（lut_table）生成卡片小图与主舞台 3D LUT 纹理；拖动或导出时暂停后台小图。

import type { Engine, Geometry } from '../../../frontend/src/index';
import {
  LUT_ERRORS,
  SOURCE_TAGS,
  computeInputChoice,
  isDisplaySpace,
  lutFootnote,
  lutRenderToken,
  spaceShortLabel,
  type LutRecord,
} from '../lib/lut';
import { NEUTRAL_BAKE_KEY } from '../lib/neutral';
import { currentCardBakeEdge } from './layout';
import { button, el, icon } from './dom';
import { exportPaused } from './export_pause';
import { lookCache } from './looks';
import { closeLutSheets, openLutActionSheet, openLutSpaceSheet } from './lut_sheet';
import type { AppApi, Photo } from './model';
import { createLutPinMenu, makeRecipeLutSwitch, type LutPinMenuHandle } from './recipe_band';
import './lut_deck.css';

const CHECK = 'M5 12.5l4.5 4.5L19 7.5';
const PLUS = 'M12 5v14M5 12h14';
const GEOMETRY: Geometry = { straighten: 0, rotate90: 0, flip: false, vertical: 0, horizontal: 0, distortion: 0, box: null };
const ADJUST = {
  exposure_ev: 0,
  wb: { warm: 0, tint: 0 },
  contrast: 0,
  highlight: 0,
  shadow: 0,
  whites: 0,
  black_point: 0,
  saturation: 0,
  vibrance: 0,
  texture: 0,
  clarity: 0,
  dehaze: 0,
  denoise_luma: 0,
  denoise_chroma: 0,
  vignette: 0,
};

export interface LutStageHooks {
  mode(): 'raw' | 'jpg' | 'still';
  /** 当前舞台用的烘焙表键（RAW 模式为配方或中性键，JPG 模式不用）。 */
  recipeGpuKey(): string;
  /** 把准备好的 LUT 纹理令牌交到舞台（未准备好前不清空上一张）。 */
  stageLut(token: string | null, label: string | null): void;
  dragging(): boolean;
  lutTab(): boolean;
  /** 通知编辑器 LUT 选中状态变了（更新蓝点指示）。 */
  lutChanged(): void;
  /** LUT 选中或清除落定后写入撤销栈。 */
  onCommit?(): void;
  /** 点带首「配方」切回配方子视图。 */
  openRecipe?(): void;
}

interface Slot {
  record: LutRecord | null;
  node: HTMLButtonElement;
  thumb: HTMLElement;
  nameEl: HTMLElement;
  sub: HTMLElement;
}

/**
 * 色彩空间短名拆成一个个不折行的词（ipad.css 在手机横屏给 `.lut-space-w` 设 nowrap）：空格分开的每一段，以及全角左括号开头的一段。
 * 只在词之间（空格处、括号前的 <wbr>）折行。Chromium 会在「S-Log3」的连字符处折行，WebKit 会把「（」挂在行尾。
 */
function spaceWords(label: string): Node[] {
  const out: Node[] = [];
  label.split(' ').forEach((piece, i) => {
    if (i) out.push(document.createTextNode(' '));
    piece.split(/(?=（)/).forEach((part, j) => {
      if (j) out.push(document.createElement('wbr'));
      out.push(el('span', 'lut-space-w', part));
    });
  });
  return out;
}

export class LutView {
  private token = 0;
  private thumbToken = 0;
  private sourceKey: string | null = null;
  private readonly shell: HTMLElement;
  private readonly api: AppApi;
  private readonly engine: Engine | null;
  private readonly photo: Photo;
  private readonly hooks: LutStageHooks;
  private readonly head = el('div', 'band-lut-hd');
  private readonly headTitle = el('b', 'lut-hd-name', 'LUT');
  private readonly panel = el('div', 'panel lut');
  private readonly stripWrap = el('div', 'lut-strip-wrap');
  private readonly pin = el('div', 'lut-pin');
  private readonly strip = el('div', 'strip');
  private readonly statusEl = el('div', 'lut-err', '');
  private readonly footEl = el('p', 'lut-foot', lutFootnote());
  private readonly spaceBtn = button('rc filter-tile lut-space-tile', '');
  private readonly spaceTxt = el('span', 'lut-space-txt', '色彩空间');
  private readonly addBtn = button('rc filter-tile lut-import-tile', '');
  private readonly pinMenu: LutPinMenuHandle;
  private readonly ipadMeta = el('div', 'ipad-lut-meta');
  private readonly ipadName = el('b', 'rname', '不用 LUT');
  private readonly ipadSpaceBtn = button('lrow ipad-lut-row', '');
  private readonly ipadSpaceVal = el('span', 'dim small', '色彩空间');
  private readonly ipadAddBtn = button('lrow ipad-lut-row', '');
  private ipadMode = false;
  private modeSwitchEl: HTMLElement | null = null;
  private stripKeys: string[] = [];
  private slots: Slot[] = [];
  private statusMsg = '';
  private seenNotice = 0;
  private stageWanted = '';
  private stageReadyToken: string | null = null;
  private readonly off: () => void;

  constructor(
    shell: HTMLElement,
    api: AppApi,
    engine: Engine | null,
    photo: Photo,
    hooks: LutStageHooks,
  ) {
    this.shell = shell;
    this.api = api;
    this.engine = engine;
    this.photo = photo;
    this.hooks = hooks;
    this.panel.dataset.panel = 'lut';
    this.strip.dataset.luts = '1';

    this.statusEl.dataset.state = 'lut-status';
    this.statusEl.hidden = true;

    this.addBtn.dataset.act = 'lut-import';
    this.addBtn.setAttribute('aria-label', '导入 LUT');
    const addTh = el('div', 'th filter-th');
    addTh.append(icon(PLUS));
    this.addBtn.append(addTh, el('span', 'nm', '导入 LUT'));
    this.addBtn.addEventListener('click', () => this.api.pickLut());

    this.spaceBtn.dataset.act = 'lut-space';
    this.spaceBtn.setAttribute('aria-label', '色彩空间');
    const spaceTh = el('div', 'th filter-th');
    spaceTh.append(this.spaceTxt);
    this.spaceBtn.append(spaceTh);
    const openSelectedSpace = () => {
      const rec = this.photo.lut ? this.api.lutBook().get(this.photo.lut) : undefined;
      if (rec) this.openSpaceFor(rec, false);
    };
    this.spaceBtn.addEventListener('click', openSelectedSpace);
    this.pinMenu = createLutPinMenu(() => this.api.pickLut(), openSelectedSpace);

    const metaHd = el('div', 'rmeta');
    metaHd.append(this.ipadName);
    this.ipadSpaceBtn.dataset.act = 'lut-space-panel';
    this.ipadSpaceBtn.append(el('span', 'grow', '输入色彩空间'), this.ipadSpaceVal);
    this.ipadSpaceBtn.addEventListener('click', openSelectedSpace);
    this.ipadAddBtn.dataset.act = 'lut-import-panel';
    this.ipadAddBtn.append(icon(PLUS), el('span', 'grow', '导入 LUT'));
    this.ipadAddBtn.addEventListener('click', () => this.api.pickLut());
    this.ipadMeta.append(metaHd, this.ipadSpaceBtn, this.ipadAddBtn);

    this.head.append(this.headTitle);
    this.pin.append(this.pinMenu.trigger, this.pinMenu.popover, this.addBtn, this.spaceBtn);
    this.stripWrap.append(this.pin, this.strip);
    this.panel.append(this.makeModeSwitch());
    this.footEl.hidden = true;
    this.panel.append(this.stripWrap, this.ipadMeta, this.footEl, this.statusEl);

    this.seenNotice = api.lutBook().lastNotice().seq;
    this.off = api.lutBook().onChange(() => {
      const notice = api.lutBook().lastNotice();
      if (notice.seq !== this.seenNotice) {
        this.seenNotice = notice.seq;
        this.statusMsg = notice.text;
      }
      this.refresh();
    });
    this.build();
  }

  headEl(): HTMLElement {
    return this.head;
  }

  stripWrapEl(): HTMLElement {
    return this.stripWrap;
  }

  panelEl(): HTMLElement {
    return this.panel;
  }

  setIpadMode(on: boolean): void {
    if (this.ipadMode === on) return;
    this.ipadMode = on;
    if (on) this.pinMenu.close(false, false);
    this.modeSwitchEl?.remove();
    this.modeSwitchEl = on ? null : this.makeModeSwitch();
    if (this.modeSwitchEl) this.panel.prepend(this.modeSwitchEl);
    this.stripKeys = [];
    this.build();
  }

  destroy(): void {
    this.token += 1;
    this.thumbToken += 1;
    this.pinMenu.destroy();
    this.off();
    closeLutSheets(this.shell);
  }

  setStatus(message: string): void {
    this.statusMsg = message;
    this.build();
  }

  start(sourceKey: string): void {
    this.sourceKey = sourceKey;
    this.refresh();
  }

  recipeUpdated(): void {
    if (this.hooks.lutTab()) {
      void this.renderCards(++this.thumbToken);
    }
  }

  tabOpened(): void {
    if (this.sourceKey && this.engine) {
      void this.renderCards(++this.thumbToken);
    }
  }

  ensureActive(): void {
    void this.applyStageLut();
  }

  refresh(): void {
    this.token += 1;
    this.build();
    this.hooks.lutChanged();
    void this.applyStageLut();
    if (this.hooks.lutTab() && this.sourceKey && this.engine) {
      void this.renderCards(++this.thumbToken);
    }
  }

  private hasRaw(): boolean {
    return this.photo.dng !== null;
  }

  private isUsable(record: LutRecord): boolean {
    if (!record.input_space) return false;
    if (!this.hasRaw() && !isDisplaySpace(record.input_space)) return false;
    return true;
  }

  private spaceButtonLabel(record: LutRecord | undefined): { text: string; warn: boolean; base: string; tag: string } {
    if (!record) return { text: '色彩空间', warn: false, base: '色彩空间', tag: '' };
    const choice = computeInputChoice(record);
    if (!record.input_space) return { text: '选色彩空间', warn: true, base: '选色彩空间', tag: '' };
    const tag = choice.default_input_source === 'required' ? '' : SOURCE_TAGS[choice.default_input_source];
    const base = spaceShortLabel(record.input_space);
    return { text: tag ? `${base} · ${tag}` : base, warn: false, base, tag };
  }

  private makeModeSwitch(): HTMLElement {
    const sw = makeRecipeLutSwitch('lut', this.photo.lut !== null, (mode) => {
      if (mode === 'recipe') this.hooks.openRecipe?.();
    });
    this.modeSwitchEl = sw;
    return sw;
  }

  private build(): void {
    const lutBook = this.api.lutBook();
    const list = lutBook.list();
    const selectedId = this.photo.lut;
    const selectedRec = selectedId ? lutBook.get(selectedId) : undefined;
    const deleted = Boolean(selectedId && !selectedRec);

    const nextKeys = ['none', ...(deleted ? ['deleted'] : []), ...list.map((r) => r.cube_id)];
    const sameStrip =
      nextKeys.length === this.stripKeys.length &&
      nextKeys.every((k, i) => k === this.stripKeys[i]) &&
      this.slots.length === 1 + list.length;

    if (sameStrip) {
      this.syncMark(this.slots[0].node, this.slots[0].thumb, selectedId === null);
      for (let i = 0; i < list.length; i += 1) {
        const record = list[i];
        const slot = this.slots[i + 1];
        slot.record = record;
        slot.nameEl.textContent = record.name;
        const needsSpace = !record.input_space;
        const needsRaw = !this.hasRaw() && Boolean(record.input_space && !isDisplaySpace(record.input_space));
        slot.sub.textContent = needsSpace ? '请选择色彩空间' : needsRaw ? '需要 RAW 文件' : '';
        slot.node.classList.toggle('lockd', needsSpace || needsRaw);
        this.syncMark(slot.node, slot.thumb, selectedId === record.cube_id);
      }
    } else {
      const scrollLeft = this.strip.scrollLeft;
      this.strip.replaceChildren();
      this.slots = [];
      this.stripKeys = nextKeys;

      const noneBtn = button(selectedId === null ? 'rc on' : 'rc', '');
      noneBtn.dataset.lut = 'none';
      const noneThumb = el('div', 'th lut-none');
      noneThumb.textContent = '×';
      const noneName = el('span', 'nm', '不用 LUT');
      const noneSub = el('span', 'sub');
      noneBtn.append(noneThumb, noneName, noneSub);
      noneBtn.addEventListener('click', () => {
        if (this.photo.lut === null) return;
        this.photo.lut = null;
        this.photo.rev += 1;
        this.statusMsg = '';
        this.refresh();
        this.hooks.onCommit?.();
      });
      this.strip.append(noneBtn);
      this.slots.push({ record: null, node: noneBtn, thumb: noneThumb, nameEl: noneName, sub: noneSub });

      if (deleted) {
        const delCard = button('rc on lockd', '');
        delCard.dataset.lut = 'deleted';
        const delThumb = el('div', 'th lut-deleted-th');
        delThumb.textContent = '!';
        const delSub = el('span', 'sub', '找不到这个 LUT');
        delCard.append(delThumb, el('span', 'nm', 'LUT 已删除'), delSub);
        delCard.addEventListener('click', () => {
          this.statusMsg = LUT_ERRORS.cube_not_found;
          this.build();
        });
        this.strip.append(delCard);
      }

      for (const record of list) {
        const card = button('rc', '');
        card.dataset.lut = record.cube_id;
        const thumb = el('div', 'th');
        const needsSpace = !record.input_space;
        const needsRaw = !this.hasRaw() && Boolean(record.input_space && !isDisplaySpace(record.input_space));
        const subText = needsSpace ? '请选择色彩空间' : needsRaw ? '需要 RAW 文件' : '';
        const nameEl = el('span', 'nm', record.name);
        const sub = el('span', 'sub', subText);
        if (needsSpace || needsRaw) card.classList.add('lockd');
        this.syncMark(card, thumb, selectedId === record.cube_id);
        card.append(thumb, nameEl, sub);

        this.bindCardGestures(card, record.cube_id);
        this.strip.append(card);
        this.slots.push({ record, node: card, thumb, nameEl, sub });
      }
      if (this.ipadMode) {
        const addCard = button('rc addlut', '');
        addCard.dataset.act = 'lut-import';
        const addThumb = el('div', 'th addlut-th');
        addThumb.append(icon(PLUS));
        addCard.append(addThumb, el('span', 'nm', '导入 LUT'));
        addCard.addEventListener('click', () => this.api.pickLut());
        this.strip.append(addCard);
      }
      if (scrollLeft > 0) this.strip.scrollLeft = scrollLeft;
    }

    const lutModeBtn = this.modeSwitchEl?.querySelector('[data-mode="lut"]');
    if (lutModeBtn) lutModeBtn.classList.toggle('dot', selectedId !== null);

    const emptyLibrary = !this.ipadMode && !list.length && !deleted;
    this.footEl.hidden = !emptyLibrary;
    this.panel.dataset.lutEmpty = emptyLibrary ? '1' : '0';

    this.pin.hidden = this.ipadMode;
    const sp = this.spaceButtonLabel(selectedRec);
    // 来源标记单独一段：手机横屏的窄瓷砖只显示短名（ipad.css 藏掉这段），全文仍在 aria-label 和色彩空间面板里。
    this.spaceTxt.replaceChildren(...spaceWords(sp.base));
    if (sp.tag) this.spaceTxt.append(el('span', 'lut-space-src', ` · ${sp.tag}`));
    this.spaceBtn.classList.toggle('warn', sp.warn);
    this.spaceBtn.disabled = !selectedRec;
    this.spaceBtn.classList.toggle('collapsed', !selectedRec);
    this.spaceBtn.setAttribute('aria-label', selectedRec ? `色彩空间：${sp.text}` : '色彩空间');
    this.pinMenu.sync(
      Boolean(selectedRec),
      selectedRec?.input_space ? spaceShortLabel(selectedRec.input_space) : null,
      sp.text,
      sp.warn,
    );
    this.headTitle.textContent = selectedRec ? selectedRec.name : deleted ? 'LUT 已删除' : 'LUT';
    this.ipadName.textContent = selectedRec ? selectedRec.name : deleted ? 'LUT 已删除' : '不用 LUT';
    this.ipadSpaceVal.textContent = sp.text;
    this.ipadSpaceBtn.classList.toggle('warn', sp.warn);
    this.ipadSpaceBtn.disabled = !selectedRec;

    const statusText = this.statusMsg || (deleted ? LUT_ERRORS.cube_not_found : '');
    this.statusEl.textContent = statusText;
    this.statusEl.hidden = !statusText;
    this.panel.dataset.lutDeleted = deleted ? '1' : '0';

    this.paintThumbs();
  }

  private bindCardGestures(card: HTMLButtonElement, cubeId: string): void {
    let suppressTap = false;
    let pressTimer = 0;
    let startX = 0;
    let startY = 0;
    let moved = false;

    card.addEventListener('pointerdown', (ev) => {
      if (ev.button !== 0) return;
      startX = ev.clientX;
      startY = ev.clientY;
      moved = false;
      suppressTap = false;
      window.clearTimeout(pressTimer);
      pressTimer = window.setTimeout(() => {
        if (moved) return;
        const record = this.api.lutBook().get(cubeId);
        if (!record) return;
        suppressTap = true;
        openLutActionSheet(this.shell, this.api.lutBook(), record, {
          onChanged: () => this.refresh(),
          onDeleted: (deletedId) => {
            if (this.photo.lut === deletedId) {
              this.statusMsg = '';
            }
            this.refresh();
          },
        });
      }, 450);
    });

    card.addEventListener('pointermove', (ev) => {
      if (pressTimer && Math.hypot(ev.clientX - startX, ev.clientY - startY) > 10) {
        moved = true;
        window.clearTimeout(pressTimer);
        pressTimer = 0;
      }
    });

    const cancelPress = () => {
      if (pressTimer) {
        window.clearTimeout(pressTimer);
        pressTimer = 0;
      }
    };
    card.addEventListener('pointerup', cancelPress);
    card.addEventListener('pointercancel', cancelPress);

    card.addEventListener('click', () => {
      if (suppressTap) {
        suppressTap = false;
        return;
      }
      const record = this.api.lutBook().get(cubeId);
      if (!record) return;
      if (!record.input_space) {
        this.openSpaceFor(record, true);
        return;
      }
      if (!this.hasRaw() && !isDisplaySpace(record.input_space)) {
        this.statusMsg = LUT_ERRORS.lut_needs_raw;
        this.build();
        return;
      }
      if (this.photo.lut === record.cube_id) return;
      this.photo.lut = record.cube_id;
      this.photo.rev += 1;
      this.statusMsg = '';
      this.refresh();
      this.hooks.onCommit?.();
    });
  }

  private openSpaceFor(record: LutRecord, applyIfUsable: boolean): void {
    openLutSpaceSheet(this.shell, this.api.lutBook(), record, {
      hasRaw: this.hasRaw(),
      onUpdated: (updated) => {
        let committed = false;
        if (applyIfUsable) {
          if (this.isUsable(updated)) {
            if (this.photo.lut !== updated.cube_id) {
              this.photo.lut = updated.cube_id;
              this.photo.rev += 1;
              committed = true;
            }
            this.statusMsg = '';
          } else if (updated.input_space && !this.hasRaw() && !isDisplaySpace(updated.input_space)) {
            this.statusMsg = LUT_ERRORS.lut_needs_raw;
          }
        }
        this.refresh();
        if (committed) this.hooks.onCommit?.();
      },
    });
  }

  private syncMark(node: HTMLElement, thumb: HTMLElement, on: boolean): void {
    node.classList.toggle('on', on);
    if (thumb.classList.contains('lut-none')) return;
    const existing = thumb.querySelector('.ckk');
    if (on && !existing) {
      const tick = el('span', 'ckk');
      tick.append(icon(CHECK));
      thumb.append(tick);
    } else if (!on && existing) {
      existing.remove();
    }
  }

  private thumbCacheKey(record: LutRecord): string {
    const token = lutRenderToken(record);
    const mode = this.hooks.mode();
    const recKey = mode === 'raw' ? this.hooks.recipeGpuKey() : '';
    return `lut:${token}:${this.sourceKey ?? ''}:${recKey}`;
  }

  private paintThumbs(): void {
    const mode = this.hooks.mode();
    for (const slot of this.slots) {
      const rec = slot.record;
      if (!rec) continue;
      const usable = this.isUsable(rec);
      let bitmap: ImageBitmap | null = null;
      if (usable && this.engine && this.sourceKey && (mode === 'raw' || mode === 'jpg')) {
        bitmap = lookCache.get(this.photo, this.thumbCacheKey(rec));
      }
      if (!bitmap && (mode === 'still' || !this.engine)) {
        bitmap = this.photo.bitmap;
      }
      const want = bitmap ? `bmp:${bitmapId(bitmap)}` : '';
      if (slot.thumb.dataset.drawn === want) continue;
      slot.thumb.querySelector('canvas')?.remove();
      slot.thumb.dataset.drawn = want;
      if (!bitmap) continue;
      const mini = document.createElement('canvas');
      mini.width = bitmap.width;
      mini.height = bitmap.height;
      mini.getContext('2d')?.drawImage(bitmap, 0, 0);
      slot.thumb.prepend(mini);
    }
  }

  private async applyStageLut(): Promise<void> {
    const mode = this.hooks.mode();
    const token = this.token;
    const cubeId = this.photo.lut;
    const appShell = this.panel.closest('.app');
    if (!cubeId) {
      this.stageWanted = '';
      this.stageReadyToken = null;
      appShell?.removeAttribute('data-lut-token');
      this.hooks.stageLut(null, null);
      return;
    }
    const record = this.api.lutBook().get(cubeId);
    if (!record || !this.isUsable(record)) {
      this.stageWanted = '';
      this.stageReadyToken = null;
      appShell?.removeAttribute('data-lut-token');
      this.hooks.stageLut(null, null);
      return;
    }
    if (!this.engine || mode === 'still') {
      this.stageReadyToken = null;
      this.hooks.stageLut(null, record.name);
      return;
    }
    const renderToken = lutRenderToken(record);
    this.stageWanted = renderToken;
    const gpu = this.api.lutGpu();
    if (gpu.has(renderToken)) {
      this.stageReadyToken = renderToken;
      appShell?.setAttribute('data-lut-token', renderToken);
      this.hooks.stageLut(renderToken, record.name);
      return;
    }
    const res = await gpu.ensure(record);
    if (token !== this.token || this.stageWanted !== renderToken || !this.panel.isConnected) return;
    if (!res.ok) {
      this.statusMsg = res.message || LUT_ERRORS.cube_unreadable;
      this.build();
      return;
    }
    this.stageReadyToken = res.token;
    appShell?.setAttribute('data-lut-token', res.token);
    this.hooks.stageLut(res.token, record.name);
  }

  private async renderCards(thumbToken: number): Promise<void> {
    const engine = this.engine;
    const source = this.sourceKey;
    const mode = this.hooks.mode();
    if (!engine || !source || (mode !== 'raw' && mode !== 'jpg')) return;
    const photo = this.photo;
    const version = photo.version;
    const session = this.api.session();
    const alive = () =>
      thumbToken === this.thumbToken &&
      this.api.photo(photo.id) === photo &&
      photo.version === version &&
      this.api.session() === session &&
      this.panel.isConnected;

    const list = [...this.api.lutBook().list()];
    const gpu = this.api.lutGpu();

    for (const record of list) {
      if (!alive()) return;
      if (!this.isUsable(record)) continue;
      const cacheKey = this.thumbCacheKey(record);
      if (lookCache.get(photo, cacheKey)) continue;

      while (alive() && (this.hooks.dragging() || exportPaused())) {
        await new Promise((done) => setTimeout(done, 120));
      }
      if (!alive()) return;

      const built = await gpu.ensure(record);
      if (!alive()) return;
      if (!built.ok) continue;

      const recKey = mode === 'raw' ? this.hooks.recipeGpuKey() || NEUTRAL_BAKE_KEY : null;
      const out = await engine.thumb({
        source,
        // 移动端 LUT 卡同配方卡只展示底图 + LUT 基色（不叠加创意 / 曲线 / 调整）以复用缓存。
        look: { recipe: recKey, lut: built.token, lutStrength: 1, creative: null, curve: null, adjust: ADJUST },
        geometry: GEOMETRY,
        aspect: null,
        maxEdge: currentCardBakeEdge(),
      });
      if (!out || !alive()) return;
      const bitmap = await createImageBitmap(new ImageData(new Uint8ClampedArray(out.data), out.w, out.h));
      if (!alive()) {
        bitmap.close();
        return;
      }
      if (lookCache.get(photo, cacheKey)) {
        bitmap.close();
        continue;
      }
      lookCache.put(photo, cacheKey, version, bitmap, `lut:${record.cube_id}`);
      this.paintThumbs();
    }

    if (alive() && this.stageReadyToken && !gpu.has(this.stageReadyToken)) {
      await this.applyStageLut();
    }
  }
}

const ids = new WeakMap<ImageBitmap, number>();
let nextId = 1;

function bitmapId(bitmap: ImageBitmap): number {
  let id = ids.get(bitmap);
  if (!id) {
    id = nextId++;
    ids.set(bitmap, id);
  }
  return id;
}
