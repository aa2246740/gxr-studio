// UX #7 第一期：全视口可滚动懒加载配方预览墙（仅配方墙，不做分屏对比，不触碰 Look.recipe2）。
// 严格复用全局 lookCache（32 MiB）、Book（KEEP_BAKES = 16 / GPU_SLOTS = 24）与 RecipeView 既有 CardBakeController：
// 命中缓存的卡片同步绘制；未命中卡片经 IntersectionObserver 可视区优先按需懒烘焙；关闭或切换分类时立即中止队列、
// 断开观察者并将墙内全部 <canvas> 宽高归零释放缓冲内存（绝不 close() 属于 lookCache 共享持有的 ImageBitmap）。

import type { Engine, Geometry } from '../../../frontend/src/index';
import { shelf } from '../lib/recipes';
import type { Card, Shelf } from '../lib/recipes';
import { initialWallShelf, isWallCardActive, wallCardAspect, wallShelves } from '../lib/recipe_wall_state';
import { button, el, icon } from './dom';
import { exportPaused } from './export_pause';
import { CardBakeController, lookCache, renderCardThumb } from './looks';
import { needsCameraRecipe, type AppApi, type Photo } from './model';
import { ADJUST, bitmapId, GEOMETRY, shotOf, type Scene } from './recipe_view_parts';
import { photoHasBaseNoteEdits } from './recipe_wall_entry';
import { registerSheet } from './sheet_lifecycle';

const CHECK = 'M5 12.5l4.5 4.5L19 7.5';
const VIS_MARGIN = 120;
const BASE_NOTE_TEXT = '小样展示配方基色';

interface WallSlot {
  card: Card;
  node: HTMLButtonElement;
  th: HTMLElement;
  sub: HTMLElement | null;
}

export type WallCloseReason = 'dismiss' | 'pick';

export interface RecipeWallHandle {
  close(reason?: WallCloseReason): void;
  refresh(): void;
}

export interface RecipeWallOpts {
  shell: HTMLElement;
  api: AppApi;
  engine: Engine;
  photo: Photo;
  rawKey: () => string | null;
  scene: () => Scene;
  levelsOf: (card: Card, scene: Scene) => Record<string, number> | undefined;
  activeCard: (scene: Scene) => Card | null;
  geometry: () => Promise<{ geometry: Geometry; cropped: boolean }>;
  isDragging: () => boolean;
  bakeCtrl: CardBakeController<Card>;
  initialShelf: Shelf;
  onPick: (card: Card, activeShelf: Shelf) => void;
  onClose: (reason: WallCloseReason) => void;
}

/** 释放墙内全部 <canvas> 后备缓冲内存，绝不触碰 lookCache 共享持有的 ImageBitmap。 */
function releaseWallCanvases(root: ParentNode): void {
  for (const cv of root.querySelectorAll('canvas')) {
    cv.width = 0;
    cv.height = 0;
  }
}

function paintCardBitmap(th: HTMLElement, bitmap: ImageBitmap): void {
  const want = String(bitmapId(bitmap));
  if (th.dataset.drawn === want) return;
  let cv = th.querySelector('canvas');
  if (!cv) {
    cv = document.createElement('canvas');
    th.prepend(cv);
  }
  cv.width = bitmap.width;
  cv.height = bitmap.height;
  cv.getContext('2d')?.drawImage(bitmap, 0, 0);
  th.dataset.drawn = want;
  th.dataset.painted = '1';
}

export function openRecipeWall(opts: RecipeWallOpts): RecipeWallHandle | null {
  const initScene = opts.scene();
  if (!initScene.raw || !initScene.dat || !initScene.gpu || initScene.state.state !== 'ready' || !initScene.list) {
    return null;
  }
  const shelfOptions = wallShelves(initScene.list);
  if (!shelfOptions.length) return null;

  const scrim = el('div', 'scrim recipe-wall-scrim');
  const wall = el('div', 'recipe-wall');
  wall.dataset.recipeWall = '1';
  wall.setAttribute('role', 'dialog');
  wall.setAttribute('aria-modal', 'true');
  wall.setAttribute('aria-label', '配方墙');

  let currentShelf: Shelf = initialWallShelf(initScene.list, opts.initialShelf);
  let closed = false;
  let renderToken = 0;
  let wakeRaf = 0;
  let slots: WallSlot[] = [];
  let wallObserver: IntersectionObserver | null = null;
  const visibleIds = new Set<string>();
  let unregister: () => void = () => undefined;

  const disconnectObserver = (): void => {
    wallObserver?.disconnect();
    wallObserver = null;
    visibleIds.clear();
  };

  const cancelPending = (): void => {
    renderToken += 1;
    if (wakeRaf) {
      cancelAnimationFrame(wakeRaf);
      wakeRaf = 0;
    }
    opts.bakeCtrl.cancel();
    opts.bakeCtrl.clearObserver();
    disconnectObserver();
  };

  const close = (reason: WallCloseReason = 'dismiss'): void => {
    if (closed) return;
    closed = true;
    unregister();
    cancelPending();
    releaseWallCanvases(grid);
    slots = [];
    scrim.remove();
    wall.remove();
    opts.onClose(reason);
  };

  unregister = registerSheet(opts.shell, () => close('dismiss'));
  scrim.addEventListener('click', () => close('dismiss'));

  // 顶栏：左侧「‹ 返回」、中间可横滑分类胶囊（保留全部 4 组非空类，含 Looks）、右侧诚实基色说明。
  const header = el('header', 'recipe-wall-hd');
  const backBtn = button('nb recipe-wall-back', '‹ 返回');
  backBtn.dataset.act = 'wall-close';
  backBtn.setAttribute('aria-label', '返回');
  backBtn.addEventListener('click', () => close('dismiss'));

  const shelvesBar = el('div', 'recipe-wall-shelves');
  shelvesBar.setAttribute('role', 'tablist');
  shelvesBar.setAttribute('aria-label', '配方分类');

  const baseNote = el('span', 'recipe-wall-note', BASE_NOTE_TEXT);
  baseNote.dataset.wallBaseNote = '1';
  baseNote.hidden = !photoHasBaseNoteEdits(opts.photo);

  header.append(backBtn, shelvesBar, baseNote);

  const body = el('div', 'recipe-wall-body');
  const grid = el('div', 'recipe-wall-grid');
  grid.dataset.wallGrid = '1';
  body.append(grid);
  wall.append(header, body);

  const buildShelvesBar = (scene: Scene): void => {
    shelvesBar.replaceChildren();
    if (!scene.list) return;
    const items = wallShelves(scene.list);
    if (!items.some((item) => item.id === currentShelf)) currentShelf = 'all';
    for (const item of items) {
      const active = item.id === currentShelf;
      const chip = button(active ? 'chip wall-shelf-chip on' : 'chip wall-shelf-chip', `${item.label} ${item.count}`);
      chip.dataset.wallShelf = item.id;
      chip.setAttribute('role', 'tab');
      chip.setAttribute('aria-selected', active ? 'true' : 'false');
      chip.addEventListener('click', () => {
        if (closed || currentShelf === item.id) return;
        currentShelf = item.id;
        for (const tab of shelvesBar.querySelectorAll<HTMLButtonElement>('[data-wall-shelf]')) {
          const on = tab.dataset.wallShelf === currentShelf;
          tab.classList.toggle('on', on);
          tab.setAttribute('aria-selected', on ? 'true' : 'false');
        }
        body.scrollTop = 0;
        renderShelf();
      });
      shelvesBar.append(chip);
    }
  };

  const paintHits = (scene: Scene): void => {
    const book = opts.api.book();
    for (const slot of slots) {
      const key = book.bakeKey(slot.card, scene.unit, scene.iso, opts.levelsOf(slot.card, scene));
      if (!key) continue;
      const bitmap = lookCache.get(opts.photo, key);
      if (bitmap) paintCardBitmap(slot.th, bitmap);
    }
  };

  const syncVisibleRects = (): void => {
    if (closed || !body.isConnected) return;
    const br = body.getBoundingClientRect();
    if (br.width <= 0 || br.height <= 0) return;
    const top = br.top - VIS_MARGIN;
    const bottom = br.bottom + VIS_MARGIN;
    for (const slot of slots) {
      const r = slot.node.getBoundingClientRect();
      const inRange = r.width > 0 && r.height > 0 && r.bottom >= top && r.top <= bottom;
      if (inRange) visibleIds.add(slot.card.id);
      else visibleIds.delete(slot.card.id);
    }
  };

  const startLazyBakes = (scene: Scene, token: number, activeId: string | null): void => {
    const source = opts.rawKey();
    const book = opts.api.book();
    if (!source || !scene.raw || !scene.dat || !scene.list || scene.state.state !== 'ready' || needsCameraRecipe(opts.photo, book.dat)) {
      return;
    }
    const photo = opts.photo;
    const version = photo.version;
    const session = opts.api.session();
    const generation = book.generationId();
    const alive = (): boolean =>
      !closed &&
      token === renderToken &&
      opts.api.photo(photo.id) === photo &&
      photo.version === version &&
      opts.api.session() === session &&
      book.generationId() === generation;

    const jobs: Array<{ id: string; item: Card }> = [];
    for (const slot of slots) {
      if (!slot.card.controls.length) continue;
      const key = book.bakeKey(slot.card, scene.unit, scene.iso, opts.levelsOf(slot.card, scene));
      if (key && lookCache.get(photo, key)) continue;
      jobs.push({ id: slot.card.id, item: slot.card });
    }
    if (!jobs.length) return;

    const nodes = slots.map((slot) => slot.node);
    opts.bakeCtrl.attachInput(wall, body);
    opts.bakeCtrl.observe(nodes, body);
    syncVisibleRects();

    if (typeof IntersectionObserver === 'function') {
      wallObserver = new IntersectionObserver(
        (entries) => {
          if (!alive()) return;
          let revealed = false;
          for (const entry of entries) {
            const id = (entry.target as HTMLElement).dataset?.card;
            if (!id) continue;
            if (entry.isIntersecting) {
              if (!visibleIds.has(id)) {
                visibleIds.add(id);
                revealed = true;
              }
            } else {
              visibleIds.delete(id);
            }
          }
          if (revealed) opts.bakeCtrl.wake();
        },
        { root: body, rootMargin: `${VIS_MARGIN}px 0px`, threshold: 0.01 },
      );
      for (const node of nodes) wallObserver.observe(node);
    } else {
      for (const slot of slots.slice(0, 8)) visibleIds.add(slot.card.id);
    }

    const geomPromise = opts.geometry().then((info) => info.geometry, () => GEOMETRY);
    const isBusy = (): boolean => opts.isDragging() || exportPaused();

    opts.bakeCtrl.start(jobs, {
      isAlive: alive,
      isBusy,
      isDeferred: (id) => !visibleIds.has(id) || opts.bakeCtrl.isStageBaking(id),
      isPriority: (id) => activeId !== null && id === activeId,
      run: (card) => {
        const levels = opts.levelsOf(card, scene);
        return renderCardThumb({
          engine: opts.engine,
          source,
          photo,
          version,
          cardId: card.id,
          geometry: () => geomPromise,
          adjust: ADJUST,
          alive,
          isBusy,
          bakeCtrl: opts.bakeCtrl,
          bakeKey: () => book.bakeKey(card, scene.unit, scene.iso, levels),
          gpuKey: (k) => book.gpuKey(k),
          bake: () => book.bake(card, scene.unit, scene.iso, levels, true),
          onError: (err) => {
            const slot = slots.find((item) => item.card.id === card.id);
            if (!slot) return;
            slot.node.dataset.error = '1';
            slot.th.dataset.painted = 'error';
            slot.node.title = err instanceof Error ? err.message : String(err);
            if (slot.sub) slot.sub.textContent = '无法预览';
          },
          onPainted: () => {
            if (alive()) paintHits(scene);
          },
        });
      },
    });

    wakeRaf = requestAnimationFrame(() => {
      wakeRaf = 0;
      if (!alive()) return;
      syncVisibleRects();
      opts.bakeCtrl.syncVisible(nodes, body);
      opts.bakeCtrl.wake();
    });
  };

  const renderShelf = (): void => {
    cancelPending();
    releaseWallCanvases(grid);
    grid.replaceChildren();
    slots = [];

    const scene = opts.scene();
    if (!scene.raw || !scene.dat || !scene.gpu || scene.state.state !== 'ready' || !scene.list) {
      close('dismiss');
      return;
    }

    baseNote.hidden = !photoHasBaseNoteEdits(opts.photo);
    const cards = shelf(scene.list, currentShelf);
    const active = opts.activeCard(scene);
    const activeId = active?.id ?? null;
    const shot = shotOf(opts.photo, opts.api.book());
    const shotId = shot && shot.choice.unit === scene.unit ? shot.choice.id : null;
    const aspect = wallCardAspect(opts.photo.frame, opts.photo.bitmap);
    const cropped = opts.photo.crop !== null || opts.photo.geometry.straighten !== 0;

    const frag = document.createDocumentFragment();
    for (const card of cards) {
      const isActive = isWallCardActive(activeId, card.id);
      const isShot = shotId !== null && shotId === card.id;
      const usable = card.controls.length > 0;

      const node = button(isActive ? 'wall-card on' : 'wall-card', '');
      node.dataset.wallCard = card.id;
      node.dataset.card = card.id;
      node.dataset.active = isActive ? '1' : '0';
      node.setAttribute('aria-pressed', isActive ? 'true' : 'false');
      if (!usable) {
        node.classList.add('lockd');
        node.disabled = true;
      }

      const th = el('div', 'wall-th');
      th.style.aspectRatio = String(aspect);
      th.dataset.cropped = cropped ? '1' : '0';
      th.dataset.painted = '0';

      if (isShot) {
        const badge = el('span', 'wall-badge', '拍摄配方');
        badge.dataset.wallShot = '1';
        th.append(badge);
      }
      if (isActive) {
        const ck = el('span', 'wall-ck');
        ck.setAttribute('aria-hidden', 'true');
        ck.append(icon(CHECK));
        th.append(ck);
      }

      const meta = el('div', 'wall-meta');
      meta.append(el('span', 'wall-nm', card.name));
      const sub = card.desc ? el('span', 'wall-sub', card.desc) : null;
      if (sub) meta.append(sub);

      node.append(th, meta);
      node.addEventListener('click', () => {
        if (closed || !usable) return;
        const pickedShelf = currentShelf;
        if (isWallCardActive(activeId, card.id)) {
          close('dismiss');
          return;
        }
        close('pick');
        opts.onPick(card, pickedShelf);
      });

      frag.append(node);
      slots.push({ card, node, th, sub });
    }
    grid.append(frag);

    const token = renderToken;
    paintHits(scene);
    startLazyBakes(scene, token, activeId);
  };

  buildShelvesBar(initScene);
  opts.shell.append(scrim, wall);
  renderShelf();

  return {
    close,
    refresh() {
      if (closed) return;
      const scene = opts.scene();
      if (!scene.raw || !scene.dat || !scene.gpu || scene.state.state !== 'ready' || !scene.list) {
        close('dismiss');
        return;
      }
      buildShelvesBar(scene);
      renderShelf();
    },
  };
}
