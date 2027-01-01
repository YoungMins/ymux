// DOM renderer for one workspace's canvas: absolutely positioned panel frames
// laid out from `ws.panels` + `ws.view`. Frames live in a `.canvas__world` layer
// at world * zoom; a pan only translates that layer (and the dot grid), so no
// panel is repainted per frame: screen = layer position + `layerOffset(view)`
// (identity in fullscreen and split mode, which draw in screen space). Pane
// elements are never transformed: terminals scale their font (grid pinned),
// browsers are live at any zoom (the page zoom follows), everything below the card threshold shows a
// card over the still-mounted pane.
import { isDuplicateTitle } from "./titleDup";
import { iconSvg } from "../ui/icons";
import { t } from "../i18n/i18n";
import { hasMod } from "../platform";
import type { CanvasPanel, CanvasView, Uuid, Workspace } from "../types";
import { followPointer, swallowNextClick } from "../ui/pointerDrag";
import type { Pane } from "../layout/Pane";
import { Minimap } from "./Minimap";
import { viewCenteredOn } from "./minimapModel";
import { applyCanvasSurface, type CanvasSettings } from "./surface";
import { onAppearanceChange } from "../appearance/appearance";
import { ALIGN_ACTIONS, alignMinCount, moveGroup, runAlign, type AlignAction } from "./align";
import {
  FALLBACK_AREA, bringIntoView, browserLive, browserPageZoom, ensureVisible as ensureVisibleView, gridOffset, insideAreaAvoiding, isCard, isFullZoom,
  layerOffset, layerRectToScreen, normalizeView, panBy, rectToLayer, resizeRect, screenToWorld, viewportCenterWorld, worldToScreen, zoomAt,
  snapResize,
  type Edge, type Point, type Rect, type SnapGuide, type Size,
} from "./geometry";
import { zoomAction } from "./zoomApply";
import { NO_SHIFT, syncBannerShift, unshiftedView, type BannerShift } from "./bannerShift";
import { findPanel, panelList, raisePanel, setPanelRect } from "./panels";
import {
  buildFromRects, dragRatio, insertLeaf, swapLeaves, layoutSplit as layoutSplitTree, leaves, longerSide, parseSplit,
  reconcile, removeLeaf, resolveLayoutMode, serializeSplit, setRatio,
  type Divider, type LayoutMode, type SplitDirKey, type SplitNode,
} from "./splitTree";

export interface CanvasHost {
  paneOf(id: Uuid): Pane | undefined;
  titleOf(id: Uuid): string;
  cardInfo(id: Uuid): { kind: string; status: string; cwd: string };
  baseFontPx(): number;
  persist(): void;
  /** Pan/zoom only: save later, but nothing else changed for the tree or remote. Falls back to `persist`. */
  persistView?(): void;
  onFocusPanel(id: Uuid): void;
  onClosePanel(id: Uuid): void;
  onToggleFullscreen(id: Uuid): void;
  onPanelContextMenu(id: Uuid, ev: MouseEvent): void;
  /** The panel's chat / terminal toggle (experimental); null = no button. */
  chatToggle?(id: Uuid): { on: boolean } | null;
  onToggleChat?(id: Uuid): void;
  minimapEnabled(): boolean;
  setMinimapEnabled(on: boolean): void;
  /** The user's colour settings; absent = all automatic. */
  canvasSettings?(): CanvasSettings;
  /** Add a memo panel centred on `at` (world coordinates), else the view centre. */
  addMemo?(at?: Point): void;
  /** The user's default layout mode (`Config.default_layout_mode`), for a workspace with no choice of its own. */
  defaultLayoutMode?(): string;
  /** The focused panel, where split mode puts a new tile. */
  focusedId?(): Uuid | null;
  /** Right click on empty canvas; `world` is the clicked point. */
  onCanvasContextMenu?(world: Point, ev: MouseEvent): void;
}

const BAR_H = 22;
/** `.canvas-panel`'s CSS `border` width (style.css). The frame is border-box, so its size is the pane box + bar + 2 borders; keep in step with the CSS. */
const PANEL_BORDER = 1;
const CHROME_W = 2 * PANEL_BORDER;
const CHROME_H = BAR_H + 2 * PANEL_BORDER;
/** Split mode: the strip at the bottom that the toolbar sits in, so it never covers a tile's last rows. */
const SPLIT_TOOLBAR_H = 36;
const MIN_AREA_H = 80;
const EDGES: Edge[] = ["n", "s", "e", "w", "ne", "nw", "se", "sw"];
const WHEEL_END_MS = 150;
const DRAG_SLOP = 3;
const ALIGN_GLYPH: Record<AlignAction, string> = {
  left: "\u21E4", centerX: "\u2194", right: "\u21E5", top: "\u2912", middleY: "\u2195", bottom: "\u2913",
  distH: "\u21FF", distV: "\u21F3", sameW: "W=", sameH: "H=", grid: "\u25A6",
};
const RETRY_MS = 200;
const RETRY_MAX = 20;
const FULLSCREEN_Z = "1000000";
const SPACE_BLOCKERS = "button, select, a, input, textarea, dialog, [role=button], [role=dialog], [contenteditable], .pane";

interface Frame {
  el: HTMLElement;
  bar: HTMLElement;
  title: HTMLElement;
  body: HTMLElement;
  card: HTMLElement;
  paused: HTMLElement | null;
  /** Last box the terminal reported at `boxZoom`. */
  box: { width: number; height: number } | null;
  boxZoom: number;
  /** A real fit at the stored rect was requested since the pane's grid last stopped being trusted. */
  fitted: boolean;
  /** The first real fit is in flight: the held frame gets sub-cell slack (see layoutFrame). */
  firstFit: boolean;
  /** Size comes from rect * zoom while true (resize drag, post-refit settle). */
  hold: boolean;
  /** The next measured box also refreshes the panel's world w/h (after a real fit). */
  reconcile: boolean;
  /** The last setCanvasZoom answered "unmeasured"; the retry timer relays out. */
  unmeasured: boolean;
  wasCard: boolean;
  live: boolean | null;
  /** The page zoom last handed to the pane while live. */
  liveZoom: number;
  retries: number;
  /** Inside the world layer (screen space in fullscreen / split mode). A move drag updates it without relaying out. */
  drawn: Rect;
  /** The left/top the DOM currently has; a move drag translates by `drawn - laid`. */
  laid: Point;
  /** Split mode: the tile the pane was last fitted to (null = fit on the next layout). */
  lastSplit: Rect | null;
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, parent?: HTMLElement): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  e.className = cls;
  parent?.appendChild(e);
  return e;
}

function inTextInput(): boolean {
  const a = document.activeElement;
  return !!a && !!a.closest(".pane, input, textarea, [contenteditable]");
}

export class WorkspaceCanvas {
  readonly element: HTMLElement;
  readonly overlay: SVGSVGElement;
  /** Holds every panel frame; translated by the pan. */
  private readonly world: HTMLElement;
  private readonly grid: HTMLElement;
  private structure = 0;
  private lastCell = NaN;
  readonly toolbar: HTMLElement;

  private readonly frames = new Map<Uuid, Frame>();
  private readonly viewCbs = new Set<(v: CanvasView) => void>();
  private readonly geoCbs = new Set<() => void>();
  private readonly zoomBtn: HTMLButtonElement;
  private readonly minimapBtn: HTMLButtonElement;
  private readonly layoutBtn: HTMLButtonElement;
  /** Split layout mode: panel frames sit at `tiles` (screen space, zoom 1); `ws.panels` rects are never touched. */
  private split = false;
  /** A divider is being dragged: tiles follow the pointer but panes are fitted once, at the end. */
  private dragging = false;
  private tree: SplitNode | null = null;
  private tiles = new Map<Uuid, Rect>();
  private dividers: Divider[] = [];
  private readonly dividerEls: HTMLElement[] = [];
  private minimap: Minimap | null = null;
  private fs: Uuid | null = null;
  private guideLayer: SVGGElement | null = null;
  private panning = false;
  private wheeling = false;
  /** Pointer gestures under way (pan, move, resize, divider, band): a native browser is hidden meanwhile. */
  private gesturing = 0;
  private wheelTimer: ReturnType<typeof setTimeout> | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private spaceDown = false;
  /** Runtime-only multi-selection (this canvas = one workspace); closed panels are dropped on sync. */
  private readonly selected = new Set<Uuid>();
  private alignBar: HTMLElement | null = null;
  private band: HTMLElement | null = null;
  private disposed = false;
  /** Re-runs the active move/resize snap with the last pointer position (Alt or zoom changed). */
  private redoSnap: ((alt: boolean | null) => void) | null = null;
  private readonly gestures = new Set<() => void>();
  private readonly frameGestures = new Map<Uuid, () => void>();
  private ro: ResizeObserver | null = null;
  private readonly cleanups: Array<() => void> = [];
  private readonly disposeCbs = new Set<() => void>();

  constructor(container: HTMLElement, private readonly ws: Workspace, private readonly host: CanvasHost) {
    this.element = el("div", "canvas");
    this.grid = el("div", "canvas__grid", this.element);
    this.world = el("div", "canvas__world", this.element);
    this.overlay = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    this.overlay.setAttribute("class", "canvas__overlay");
    this.element.appendChild(this.overlay);
    this.toolbar = el("div", "canvas__toolbar", this.element);
    const memoBtn = el("button", "canvas__memo", this.toolbar);
    memoBtn.type = "button";
    memoBtn.textContent = t("memo.add");
    memoBtn.title = t("memo.buttonTitle");
    memoBtn.addEventListener("click", () => this.host.addMemo?.());
    this.layoutBtn = el("button", "canvas__layout-toggle", this.toolbar);
    this.layoutBtn.type = "button";
    this.layoutBtn.textContent = "\u25EB";
    this.layoutBtn.title = t("canvas.splitToggle");
    this.layoutBtn.addEventListener("click", () => this.toggleMode());
    this.minimapBtn = el("button", "canvas__minimap-toggle", this.toolbar);
    this.minimapBtn.type = "button";
    this.minimapBtn.textContent = "\u25A3";
    this.minimapBtn.title = t("canvas.minimap");
    this.minimapBtn.setAttribute("aria-pressed", String(host.minimapEnabled()));
    this.minimapBtn.addEventListener("click", () => this.host.setMinimapEnabled(!this.host.minimapEnabled()));
    this.zoomBtn = el("button", "canvas__zoom", this.toolbar);
    this.zoomBtn.type = "button";
    this.zoomBtn.title = t("canvas.zoomReset");
    this.zoomBtn.addEventListener("click", () => this.resetZoom());
    container.appendChild(this.element);

    const on = <T extends Event>(target: EventTarget, type: string, fn: (e: T) => void, opts?: AddEventListenerOptions): void => {
      target.addEventListener(type, fn as EventListener, opts);
      this.cleanups.push(() => target.removeEventListener(type, fn as EventListener, opts));
    };
    on<WheelEvent>(this.element, "wheel", (e) => this.onWheel(e), { capture: true, passive: false });
    on<PointerEvent>(this.element, "pointerdown", (e) => this.onPanDown(e, false), { capture: true });
    on<PointerEvent>(this.element, "pointerdown", (e) => this.onPanDown(e, true));
    on<MouseEvent>(this.element, "contextmenu", (e) => {
      if (e.target !== this.element && e.target !== (this.overlay as unknown as Node)) return;
      e.preventDefault();
      const o = this.element.getBoundingClientRect();
      this.host.onCanvasContextMenu?.(this.screenToWorld({ x: e.clientX - o.left, y: e.clientY - o.top }), e);
    });
    // `overflow: hidden` still lets the browser scroll the canvas box (focusing a
    // terminal that sits past the edge, a selection drag): the dot grid, minimap and
    // toolbar then ride up with it. Pan/zoom is ours alone, so undo any such scroll.
    on<Event>(this.element, "scroll", () => {
      if (this.element.scrollTop !== 0) this.element.scrollTop = 0;
      if (this.element.scrollLeft !== 0) this.element.scrollLeft = 0;
    });
    on<KeyboardEvent>(window, "keydown", (e) => this.onKey(e, true), { capture: true });
    on<KeyboardEvent>(window, "keyup", (e) => this.onKey(e, false), { capture: true });
    on<Event>(window, "blur", () => this.setSpace(false));
    if (typeof ResizeObserver !== "undefined") {
      this.ro = new ResizeObserver(() => {
        this.layoutAll();
        this.emitGeometry();
      });
      this.ro.observe(this.element);
    }
    this.applyViewVars();
    this.refreshSurface();
    // The automatic surface follows the chrome's --bg, which a new appearance changes.
    this.cleanups.push(onAppearanceChange(() => this.refreshSurface()));
    this.minimap = new Minimap(this, host);
    this.applyMode();
  }

  // ----- layout mode -----------------------------------------------------

  /** The mode this workspace shows: its own choice, else the user's default. */
  mode(): LayoutMode {
    return resolveLayoutMode(this.ws.layout_mode, this.host.defaultLayoutMode?.());
  }

  isSplit(): boolean {
    return this.split;
  }

  /** Stores an explicit choice for this workspace. */
  setMode(mode: LayoutMode): void {
    this.ws.layout_mode = mode;
    this.applyMode();
    this.host.persist();
  }

  toggleMode(): void {
    this.setMode(this.split ? "canvas" : "split");
  }

  /** The default changed: re-resolve (a no-op for a workspace with its own choice). */
  refreshMode(): void {
    this.applyMode();
  }

  private applyMode(): void {
    const want = this.mode() === "split";
    this.layoutBtn.setAttribute("aria-pressed", String(want));
    if (want === this.split) return;
    this.split = want;
    this.element.classList.toggle("canvas--split", want);
    this.clearSelection();
    this.tree = null;
    if (want) {
      this.reconcileTree();
      for (const f of this.frames.values()) {
        f.boxZoom = NaN;
        f.box = null;
        f.hold = false;
        f.lastSplit = null;
      }
      this.layoutAll();
    } else {
      this.tiles.clear();
      this.dividers = [];
      this.renderDividers();
      // Back to the free layout: the stored rects are drawn again and every pane
      // gets the same real fit a finished resize gets (rule 14).
      const zoom = this.view().zoom;
      for (const [id, f] of this.frames) {
        f.lastSplit = null;
        f.boxZoom = NaN;
        f.box = null;
        this.host.paneOf(id)?.setCanvasZoom?.(zoom);
      }
      this.refitPanels([...this.frames.keys()]);
    }
    this.minimap?.update();
    this.emitGeometry();
  }

  private storeTree(): void {
    const json = this.tree ? serializeSplit(this.tree) : "";
    if (json === (this.ws.split_layout ?? "")) return;
    this.ws.split_layout = json;
    this.host.persist();
  }

  /** Make the tree match the panel list; builds a first one from the canvas rects when none is stored. */
  private reconcileTree(): void {
    const list = panelList(this.ws);
    const base =
      this.tree ??
      parseSplit(this.ws.split_layout ?? "") ??
      buildFromRects(list.map((p) => ({ id: p.spec.id, x: p.x, y: p.y, w: p.w, h: p.h })));
    const focus = this.host.focusedId?.() ?? null;
    const tile = (focus && this.tiles.get(focus)) || this.splitArea();
    this.tree = reconcile(base, list.map((p) => p.spec.id), focus, longerSide(tile));
    this.storeTree();
  }

  /**
   * Split mode: put the new panel `id` into the tree next to `anchorId` (default: the
   * focused tile), along `dir` or, without one, the anchor tile's longer side.
   */
  splitInsert(id: Uuid, anchorId: Uuid | null, dir: SplitDirKey | null): void {
    if (!this.split) return;
    if (!this.tree) this.reconcileTree();
    if (this.tree && leaves(this.tree).includes(id)) this.tree = removeLeaf(this.tree, id);
    const anchor = anchorId ?? this.host.focusedId?.() ?? null;
    const tile = (anchor && this.tiles.get(anchor)) || this.splitArea();
    this.tree = insertLeaf(this.tree, anchor, id, dir ?? longerSide(tile));
    this.storeTree();
  }

  /** Where the tiles go: the whole area minus the toolbar strip. */
  private splitArea(): Rect {
    const a = this.areaSize();
    return { x: 0, y: 0, w: a.w, h: Math.max(MIN_AREA_H, a.h - SPLIT_TOOLBAR_H) };
  }

  /** Split mode: the panes in tile order (tree order). */
  tileOrder(): Uuid[] {
    if (!this.split) return [];
    if (!this.tree) this.reconcileTree();
    return this.tree ? leaves(this.tree) : [];
  }

  /** Split mode: exchange two tiles; stored panel rects are untouched. */
  swapTiles(a: Uuid, b: Uuid): void {
    if (!this.split || !this.tree) return;
    this.tree = swapLeaves(this.tree, a, b);
    this.storeTree();
    this.layoutAll();
    this.emitGeometry();
  }

  private layoutTiles(): void {
    if (this.tree) {
      const r = layoutSplitTree(this.tree, this.splitArea());
      this.tiles = r.tiles;
      this.dividers = r.dividers;
    } else {
      this.tiles = new Map();
      this.dividers = [];
    }
    this.renderDividers();
  }

  private renderDividers(): void {
    const shown = this.fs === null ? this.dividers : [];
    while (this.dividerEls.length > shown.length) this.dividerEls.pop()!.remove();
    while (this.dividerEls.length < shown.length) {
      const i = this.dividerEls.length;
      const d = el("div", "canvas__divider", this.element);
      d.addEventListener("pointerdown", (ev) => this.startDivider(i, d, ev));
      this.dividerEls.push(d);
    }
    shown.forEach((dv, i) => {
      const d = this.dividerEls[i];
      d.className = `canvas__divider canvas__divider--${dv.dir}` + (d.classList.contains("canvas__divider--drag") ? " canvas__divider--drag" : "");
      d.style.left = `${dv.rect.x}px`;
      d.style.top = `${dv.rect.y}px`;
      d.style.width = `${dv.rect.w}px`;
      d.style.height = `${dv.rect.h}px`;
    });
  }

  private startDivider(i: number, handle: HTMLElement, ev: PointerEvent): void {
    const d = this.dividers[i];
    if (!d || ev.button !== 0 || !this.tree) return;
    ev.preventDefault();
    ev.stopPropagation();
    const o = this.element.getBoundingClientRect();
    handle.classList.add("canvas__divider--drag");
    this.dragging = true;
    const held = [...this.frames.keys()].map((pid) => this.host.paneOf(pid));
    for (const pane of held) pane?.holdBoxObserver?.(true);
    this.follow(
      ev,
      (m) => {
        if (!this.tree) return;
        const pos = d.dir === "h" ? m.clientX - o.left : m.clientY - o.top;
        this.tree = setRatio(this.tree, d.path, dragRatio(d.parent, d.dir, pos));
        this.layoutAll();
        this.emitGeometry();
      },
      () => {
        handle.classList.remove("canvas__divider--drag");
        swallowNextClick();
        this.storeTree();
        // One real fit per pane, now that the tiles have settled.
        this.dragging = false;
        for (const pane of held) pane?.holdBoxObserver?.(false);
        this.layoutAll();
        this.emitGeometry();
      },
    );
  }

  // ----- view ------------------------------------------------------------

  view(): CanvasView {
    return normalizeView(this.ws.view);
  }

  setView(v: CanvasView): void {
    const prevZoom = this.view().zoom;
    this.ws.view = normalizeView(v);
    this.applyViewVars();
    if (this.split || this.view().zoom !== prevZoom) this.layoutAll();
    else {
      // A pure pan moved the world layer only: nothing is laid out again.
      if (!this.panning) {
        this.updateLive();
        // The webview is an OS window: it follows only when told (scheduleFit is one rAF-debounced send).
        for (const [id, f] of this.frames) if (f.live) this.host.paneOf(id)?.scheduleFit();
      }
      this.updateAlignBar();
    }
    this.redoSnap?.(null);
    for (const cb of [...this.viewCbs]) cb(this.view());
    if (this.host.persistView) this.host.persistView();
    else this.host.persist();
  }

  private banner: BannerShift = NO_SHIFT;

  /// A banner row above the host changed the canvas height to fit `h`: translate the
  /// view the other way so panels keep their screen position. A pure translate: no
  /// panel rect changes, no PTY resize, and nothing is saved by this call.
  /// The view as a save must store it: without the banner compensation.
  savedView(): CanvasView {
    return unshiftedView(this.view(), this.banner);
  }

  syncBanner(h: number): void {
    const r = syncBannerShift(this.view(), this.banner, h);
    this.banner = r.state;
    if (r.view.pan_y === this.view().pan_y) return;
    this.ws.view = normalizeView(r.view);
    this.applyViewVars();
    if (!this.split && this.fs === null) {
      this.updateLive();
      this.updateAlignBar();
    }
    for (const cb of [...this.viewCbs]) cb(this.view());
  }

  zoomTo(zoom: number, anchor?: Point): void {
    const a = anchor ?? { x: this.areaSize().w / 2, y: this.areaSize().h / 2 };
    this.setView(zoomAt(this.view(), a, zoom));
  }

  resetZoom(): void {
    this.zoomTo(1);
  }

  areaSize(): Size {
    const w = this.element.clientWidth;
    const h = this.element.clientHeight;
    return w > 0 && h > 0 ? { w, h } : FALLBACK_AREA;
  }

  worldToScreen(p: Point): Point {
    return worldToScreen(this.view(), p);
  }

  screenToWorld(p: Point): Point {
    return screenToWorld(this.view(), p);
  }

  viewportCenterWorld(): Point {
    return viewportCenterWorld(this.view(), this.areaSize());
  }

  isPanning(): boolean {
    return this.panning || this.wheeling;
  }

  onViewChange(cb: (v: CanvasView) => void): () => void {
    this.viewCbs.add(cb);
    return () => void this.viewCbs.delete(cb);
  }

  onGeometryChange(cb: () => void): () => void {
    this.geoCbs.add(cb);
    return () => void this.geoCbs.delete(cb);
  }

  /** `cb` runs once when the canvas is disposed (mounted layers clean up here). */
  onDispose(cb: () => void): () => void {
    this.disposeCbs.add(cb);
    return () => void this.disposeCbs.delete(cb);
  }

  private emitGeometry(): void {
    for (const cb of [...this.geoCbs]) cb();
  }

  private applyViewVars(): void {
    const v = this.view();
    // Set on the grid layer only: an inherited custom property would restyle every panel below.
    const cell = 24 * v.zoom;
    if (cell !== this.lastCell) {
      this.lastCell = cell;
      this.grid.style.setProperty("--cell", `${cell}px`);
    }
    const g = gridOffset(layerOffset(v), cell);
    this.grid.style.transform = `translate3d(${g.x}px, ${g.y}px, 0)`;
    this.applyWorld();
    const label = `${Math.round(v.zoom * 100)}%`;
    if (this.zoomBtn.textContent !== label) this.zoomBtn.textContent = label;
  }

  /** The world layer's offset in the canvas element: the rounded pan, none in fullscreen / split mode. */
  worldOffset(): Point {
    return this.split || this.fs !== null ? { x: 0, y: 0 } : layerOffset(this.view());
  }

  private applyWorld(): void {
    const o = this.worldOffset();
    const tf = o.x === 0 && o.y === 0 ? "" : `translate3d(${o.x}px, ${o.y}px, 0)`;
    if (this.world.style.transform !== tf) this.world.style.transform = tf;
  }

  /** Bumped whenever the set of panel frames may have changed (handles re-sync on it). */
  structureVersion(): number {
    return this.structure;
  }

  panelIds(): Uuid[] {
    return [...this.frames.keys()];
  }

  // ----- panels ----------------------------------------------------------

  panelFrame(id: Uuid): HTMLElement | null {
    return this.frames.get(id)?.el ?? null;
  }

  /** The panel's rect inside the world layer (add `worldOffset()` for the canvas element's coordinates). */
  panelRect(id: Uuid): Rect | null {
    const f = this.frames.get(id);
    return f ? { ...f.drawn } : null;
  }

  hitTestPanel(clientX: number, clientY: number): Uuid | null {
    const o = this.element.getBoundingClientRect();
    const off = this.worldOffset();
    const x = clientX - o.left - off.x;
    const y = clientY - o.top - off.y;
    let best: { id: Uuid; z: number } | null = null;
    for (const p of panelList(this.ws)) {
      const f = this.frames.get(p.spec.id);
      if (!f || f.el.style.visibility === "hidden") continue;
      const r = f.drawn;
      if (x < r.x || y < r.y || x > r.x + r.w || y > r.y + r.h) continue;
      const z = this.fs === p.spec.id ? Infinity : p.z;
      if (!best || z > best.z) best = { id: p.spec.id, z };
    }
    return best?.id ?? null;
  }

  ensureVisible(id: Uuid): void {
    const f = this.frames.get(id);
    if (!f || this.split) return;
    const v = this.view();
    const w: Rect = { x: f.drawn.x / v.zoom, y: f.drawn.y / v.zoom, w: f.drawn.w / v.zoom, h: f.drawn.h / v.zoom };
    const next = ensureVisibleView(v, w, this.areaSize());
    if (next !== v) this.setView(next);
  }

  /**
   * Zoom 1 and pan so the panel is fully in view; when it cannot fit the
   * area, make it fullscreen instead.
   */
  showAtFullZoom(id: Uuid): void {
    if (this.split) return;
    const p = panelList(this.ws).find((q) => q.spec.id === id);
    if (!p) return;
    const next = bringIntoView(p, this.areaSize());
    if (next) this.setView(next);
    else {
      // Fullscreen at 100%, as the paused overlay's click has always done.
      if (!isFullZoom(this.view().zoom)) this.zoomTo(1);
      if (this.fs !== id) this.host.onToggleFullscreen(id);
    }
  }

  fullscreenId(): Uuid | null {
    return this.fs;
  }

  setFullscreen(id: Uuid | null): void {
    if (id !== null && !this.frames.has(id)) id = null;
    if (id === this.fs) return;
    // The dividers hide while a panel is fullscreen and come back with the tiles.
    const prev = this.fs;
    this.fs = id;
    if (prev !== null) this.leaveFullscreen(prev, id === null);
    if (id !== null) {
      const pane = this.host.paneOf(id);
      this.holdFrame(id);
      // It may have been hidden (behind another fullscreen panel, or a card):
      // a display:none box cannot be measured.
      const fr = this.frames.get(id);
      if (fr) {
        this.setHidden(fr, false);
        fr.body.style.display = "";
      }
      pane?.setCanvasZoom?.(1);
      this.layoutAll();
      pane?.scheduleFit();
    }
    this.emitGeometry();
  }

  /** Restore a panel that was fullscreen; `toCanvas` = no other panel takes over. */
  private leaveFullscreen(prev: Uuid, toCanvas: boolean): void {
    const zoom = this.split ? 1 : this.view().zoom;
    const pane = this.host.paneOf(prev);
    const f = this.frames.get(prev);
    if (f) f.boxZoom = NaN;
    pane?.setCanvasZoom?.(zoom);
    this.refit(prev);
    // A hidden frame's hotkey bar may have changed, unmeasured: box it again.
    if (toCanvas && zoom !== 1) {
      for (const [pid, fr] of this.frames) if (pid !== prev) fr.boxZoom = NaN;
    }
    this.layoutAll();
    if (!toCanvas) return;
    for (const [pid, fr] of this.frames) {
      if (pid === prev) continue;
      const p = this.host.paneOf(pid);
      if (p?.setCanvasZoom && !fr.wasCard) p.scheduleFit({ pinGrid: zoom !== 1 });
    }
  }

  /**
   * A real fit of a held frame (size = rect * zoom meanwhile). Pane rAF
   * callbacks run in registration order, so ours, registered right after
   * scheduleFit(), runs after the fit has landed; only then is the settled
   * grid measured and the world size reconciled from it.
   */
  private refit(id: Uuid): void {
    const f = this.frames.get(id);
    const pane = this.host.paneOf(id);
    if (!f || !pane) return;
    f.hold = true;
    pane.scheduleFit();
    const done = (): void => {
      if (this.disposed || this.frames.get(id) !== f) return;
      f.hold = false;
      f.firstFit = false;
      f.reconcile = true;
      f.boxZoom = NaN;
      this.layoutAll();
      this.emitGeometry();
    };
    if (typeof requestAnimationFrame === "function") requestAnimationFrame(done);
    else setTimeout(done, 16);
  }

  /** Pan so `world` is the viewport centre; zoom unchanged. */
  centerOn(world: Point): void {
    this.setView(viewCenteredOn(this.view(), this.areaSize(), world));
  }

  /** Every panel's world rect, for the minimap. */
  panelRects(): Array<{ id: Uuid; rect: Rect }> {
    return panelList(this.ws).map((p) => ({ id: p.spec.id, rect: { x: p.x, y: p.y, w: p.w, h: p.h } }));
  }

  /** Re-apply the surface colours, dot grid and panel shadow from the theme and the user's settings. */
  refreshSurface(): void {
    applyCanvasSurface(this.element, undefined, this.host.canvasSettings?.() ?? {});
  }

  /** Re-read the minimap setting and redraw it. */
  refreshMinimap(): void {
    this.minimapBtn.setAttribute("aria-pressed", String(this.host.minimapEnabled()));
    this.minimap?.setVisible(this.host.minimapEnabled());
    this.minimap?.update();
  }

  minimapElement(): HTMLElement | null {
    return this.minimap?.element ?? null;
  }

  /**
   * Refit every panel that is shown: not hidden behind a fullscreen panel, not
   * a card. At zoom != 1 the grid stays pinned (rule 14), except for the
   * fullscreen panel, which is always at 100%.
   */
  refitAll(): void {
    const pin = !this.split && this.view().zoom !== 1;
    for (const [id, f] of this.frames) {
      if (f.wasCard || f.el.style.visibility === "hidden") continue;
      this.host.paneOf(id)?.scheduleFit({ pinGrid: pin && this.fs !== id });
    }
    if (pin && !this.rebox) {
      // Shown after being hidden at zoom != 1: re-box frames to the pinned
      // size of their current grid (setCanvasZoom resizes no PTY). At most
      // once per frame, since resize events call this un-debounced.
      this.rebox = requestAnimationFrame(() => {
        this.rebox = 0;
        if (this.disposed || this.split || this.view().zoom === 1) return;
        for (const [id, f] of this.frames) {
          if (!f.wasCard && f.el.style.visibility !== "hidden" && this.fs !== id) f.boxZoom = NaN;
        }
        this.layoutAll();
      });
    }
  }

  private rebox = 0;

  /**
   * The stored rects of `ids` changed (a swap): draw them at rect * zoom, then
   * refit like a finished resize so a terminal's cached box does not keep the
   * old pixel size.
   */
  refitPanels(ids: readonly Uuid[]): void {
    const live = ids.filter((id) => this.frames.has(id) && this.fs !== id);
    for (const id of live) this.holdFrame(id);
    this.layoutAll();
    for (const id of live) {
      if (this.host.paneOf(id)) this.refit(id);
      else this.releaseHold(id);
    }
    this.emitGeometry();
  }

  refreshTitles(): void {
    for (const [id, f] of this.frames) this.fillTexts(id, f);
  }

  /** Reconcile frames with ws.panels; existing pane elements are not moved. */
  sync(): void {
    const ids = new Set(panelList(this.ws).map((p) => p.spec.id));
    let fsClosed = false;
    for (const [id, f] of this.frames) {
      if (ids.has(id)) continue;
      this.frameGestures.get(id)?.();
      f.el.remove();
      this.frames.delete(id);
      this.selected.delete(id);
      if (this.fs === id) {
        this.fs = null;
        fsClosed = true;
      }
    }
    for (const p of panelList(this.ws)) {
      const id = p.spec.id;
      let f = this.frames.get(id);
      if (!f) {
        f = this.createFrame(id);
        this.frames.set(id, f);
        this.world.appendChild(f.el);
      }
      const pane = this.host.paneOf(id);
      if (pane && !f.body.contains(pane.element)) f.body.appendChild(pane.element);
      f.retries = 0;
      this.fillTexts(id, f);
    }
    this.structure++;
    if (this.split) this.reconcileTree();
    this.layoutAll();
    // The fullscreen panel was closed: the panels it hid are shown again and
    // need the refit `leaveFullscreen` would have given them (rule 14).
    if (fsClosed) this.refitAll();
    this.emitGeometry();
  }

  private createFrame(id: Uuid): Frame {
    const root = el("div", "canvas-panel");
    root.dataset.panelId = id;
    const bar = el("div", "canvas-panel__bar", root);
    const title = el("span", "canvas-panel__title", bar);
    const full = el("button", "canvas-panel__full", bar);
    full.type = "button";
    full.innerHTML = iconSvg("expand", 12);
    full.title = t("canvas.fullscreen");
    full.setAttribute("aria-label", t("canvas.fullscreen"));
    const close = el("button", "canvas-panel__close", bar);
    close.type = "button";
    close.innerHTML = iconSvg("close", 12);
    close.title = t("canvas.close");
    close.setAttribute("aria-label", t("canvas.close"));
    const body = el("div", "canvas-panel__body", root);
    const card = el("div", "canvas-panel__card", root);
    for (const e of EDGES) {
      const h = el("div", `canvas-panel__handle canvas-panel__handle--${e}`, root);
      h.addEventListener("pointerdown", (ev) => this.startResize(id, e, ev));
    }
    const pane = this.host.paneOf(id);
    const paused = pane?.setCanvasLive ? el("div", "canvas-panel__paused", root) : null;
    if (paused) {
      paused.textContent = t("canvas.browserPaused");
      paused.setAttribute("role", "button");
      paused.tabIndex = 0;
      // A press here is not a panel drag or a pan.
      paused.addEventListener("pointerdown", (ev) => ev.stopPropagation());
      paused.addEventListener("click", () => this.showAtFullZoom(id));
      paused.addEventListener("keydown", (ev) => {
        if (ev.key !== "Enter" && ev.key !== " ") return;
        ev.preventDefault();
        ev.stopPropagation();
        this.showAtFullZoom(id);
      });
    }

    root.addEventListener("pointerdown", (ev) => {
      this.focusPanel(id);
      // A plain press on a panel outside the selection ends the selection.
      if (!ev.shiftKey && !hasMod(ev) && !this.selected.has(id)) this.clearSelection();
    }, true);
    bar.addEventListener("pointerdown", (ev) => {
      if (this.split || (ev.target as HTMLElement).closest("button")) return;
      if (ev.button === 0 && (ev.shiftKey || hasMod(ev))) {
        ev.preventDefault();
        // preventDefault keeps DOM focus in the pane; blur it so Esc reaches the canvas.
        const a = document.activeElement;
        if (a instanceof HTMLElement && a.closest(".pane")) a.blur();
        this.toggleSelection(id);
        return;
      }
      this.startMove(id, ev);
    });
    bar.addEventListener("contextmenu", (ev) => {
      ev.preventDefault();
      this.host.onPanelContextMenu(id, ev);
    });
    full.addEventListener("click", () => this.host.onToggleFullscreen(id));
    close.addEventListener("click", () => this.host.onClosePanel(id));

    return {
      el: root, bar, title, body, card, paused, box: null, boxZoom: NaN, fitted: false, firstFit: false, hold: false, reconcile: false, unmeasured: false,
      wasCard: false, live: null, liveZoom: 1, retries: 0, drawn: { x: 0, y: 0, w: 0, h: 0 }, lastSplit: null,
      laid: { x: 0, y: 0 },
    };
  }

  /** The bar's chat button exists only while the panel can be a chat. */
  private fillChatButton(id: Uuid, f: Frame): void {
    const state = this.host.chatToggle?.(id) ?? null;
    let btn = f.bar.querySelector<HTMLButtonElement>(".canvas-panel__chat");
    if (!state) {
      btn?.remove();
      return;
    }
    if (!btn) {
      btn = el("button", "canvas-panel__chat");
      btn.type = "button";
      btn.addEventListener("click", () => this.host.onToggleChat?.(id));
      f.bar.insertBefore(btn, f.bar.querySelector(".canvas-panel__full"));
    }
    const label = t(state.on ? "chat.showTerminal" : "chat.showChat");
    btn.innerHTML = iconSvg(state.on ? "terminal" : "chat", 12);
    btn.title = label;
    btn.setAttribute("aria-label", label);
  }

  private fillTexts(id: Uuid, f: Frame): void {
    this.fillChatButton(id, f);
    const title = this.host.titleOf(id);
    f.title.textContent = title;
    // A pane whose own title row says exactly what the frame bar says (browser,
    // files, git, ...) drops it; a different one (dirty mark, page title) stays.
    const own = this.host.paneOf(id)?.element.querySelector<HTMLElement>(":scope > .pane-title");
    if (own && !own.querySelector(".pane-title__text")) own.classList.toggle("pane-title--dup", isDuplicateTitle(own.textContent, title));
    const info = this.host.cardInfo(id);
    f.card.textContent = "";
    el("div", "canvas-panel__card-title", f.card).textContent = title;
    el("div", "canvas-panel__card-meta", f.card).textContent = `${info.kind} \u00b7 ${info.status}`;
    el("div", "canvas-panel__card-cwd", f.card).textContent = info.cwd;
  }

  private focusPanel(id: Uuid): void {
    if (!this.split && raisePanel(this.ws, id)) {
      const p = findPanel(this.ws, id);
      const f = this.frames.get(id);
      if (p && f && this.fs !== id) f.el.style.zIndex = String(p.z);
      this.host.persist();
      this.emitGeometry();
    }
    this.host.onFocusPanel(id);
  }

  // ----- layout ----------------------------------------------------------

  private holdFrame(id: Uuid): void {
    const f = this.frames.get(id);
    if (f) f.hold = true;
  }

  private releaseHold(id: Uuid): void {
    const f = this.frames.get(id);
    if (f) f.hold = false;
  }

  /// A panel's chrome changed height. At zoom != 1 its frame is the pinned
  /// grid plus the chrome, so measure again: the frame grows or shrinks and the
  /// grid (and PTY) stay. At zoom 1 the frame is the stored rect and the pane's
  /// own observer refits the grid to what is left.
  reboxPanel(id: Uuid): void {
    const f = this.frames.get(id);
    if (!f || this.split || this.view().zoom === 1) return;
    f.boxZoom = NaN;
    this.layoutAll();
  }

  private layoutAll(): void {
    let unmeasured = false;
    this.applyWorld();
    if (this.split) this.layoutTiles();
    for (const p of panelList(this.ws)) {
      const f = this.frames.get(p.spec.id);
      if (f && this.layoutFrame(p, f)) unmeasured = true;
    }
    if (unmeasured) this.scheduleRetry();
    this.updateLive();
    this.updateSelectionUi();
  }

  /** Returns true when a terminal was "unmeasured" and needs a retry. */
  private layoutFrame(p: CanvasPanel, f: Frame): boolean {
    const id = p.spec.id;
    const v = this.view();
    const pane = this.host.paneOf(id);
    const fs = this.fs;
    const isFs = fs === id;
    const s = f.el.style;
    // A wheel-tracking transform must never survive into a measurement or another mode.
    if (s.transform && !(this.wheeling && !this.split && !isFs)) {
      s.transform = "";
      s.transformOrigin = "";
    }
    if (this.split && !isFs) return this.layoutTile(id, f, pane);
    const card = !isFs && isCard(this.host.baseFontPx(), v.zoom);

    // Its hotkey bar may have changed behind the card, unmeasured: box it again.
    if (f.wasCard && !card && v.zoom !== 1) f.boxZoom = NaN;
    f.el.classList.toggle("canvas-panel--fullscreen", isFs);
    f.el.classList.toggle("canvas-panel--card", card);
    this.setHidden(f, fs !== null && !isFs);
    // A card covers the body: take it out of rendering altogether (xterm keeps
    // painting a merely invisible one). Shown again before any measuring below.
    f.body.style.display = card ? "none" : "";

    let unmeasured = false;
    let scaled = false;
    let natW = 0;
    let natH = 0;
    const r = rectToLayer(v.zoom, p);
    let w = r.w;
    let h = r.h;
    if (isFs) {
      s.left = "0px";
      s.top = "0px";
      s.width = "100%";
      s.height = "100%";
      s.zIndex = FULLSCREEN_Z;
      const a = this.areaSize();
      f.drawn = { x: 0, y: 0, w: a.w, h: a.h };
      f.laid = { x: 0, y: 0 };
    } else {
      if (pane?.setCanvasZoom) {
        if (!f.hold) {
          const act = zoomAction({
            shown: !card && fs === null,
            wheeling: this.wheeling,
            hasBox: f.box !== null,
            appliedZoom: f.boxZoom,
            zoom: v.zoom,
          });
          if (act === "apply") {
            if (s.transform) {
              s.transform = "";
              s.transformOrigin = "";
            }
            const res = pane.setCanvasZoom(v.zoom);
            if (res === "unmeasured") {
              f.unmeasured = true;
              unmeasured = true;
            } else if (res && !f.fitted && f.box === null) {
              // First measurement on this canvas: the grid may still be xterm's
              // 80x24 default (spawn's fit comes later), so don't size the
              // frame to it. Font only, then a real fit at the stored rect.
              f.unmeasured = false;
              // Not while wheeling (the wheel-end pass fits) or while the pane has
              // no layout box (a workspace switched away from): fitting then would
              // reconcile the rect from the default grid. boxZoom intentionally
              // stays NaN here, so the next visible apply comes back to this branch.
              if (!this.wheeling && pane.element.clientWidth > 0 && pane.element.clientHeight > 0) {
                f.retries = 0;
                f.fitted = true;
                f.firstFit = true;
                this.refit(id);
              }
            } else if (res) {
              f.unmeasured = false;
              f.box = res;
              f.boxZoom = v.zoom;
              f.retries = 0;
              if (v.zoom === 1 || f.reconcile) {
                this.refreshWorldSize(p, (res.width + CHROME_W) / v.zoom, (res.height + CHROME_H) / v.zoom);
              }
              f.reconcile = false;
            } else {
              // No box (editors, notes): the zoom is still applied, once.
              f.unmeasured = false;
              f.boxZoom = v.zoom;
            }
          }
          if (act === "track" && f.box) {
            // Wheel gesture: scale the frame as it was last laid out; the
            // wheel-end pass applies the zoom once.
            const ratio = v.zoom / f.boxZoom;
            w = (f.box.width + CHROME_W) * ratio;
            h = (f.box.height + CHROME_H) * ratio;
            s.transformOrigin = "0 0";
            s.transform = `scale(${ratio})`;
            scaled = true;
            natW = f.box.width + CHROME_W;
            natH = f.box.height + CHROME_H;
          } else if (act !== "defer" && f.box) {
            w = f.box.width + CHROME_W;
            h = f.box.height + CHROME_H;
          }
        }
      } else if (f.boxZoom !== v.zoom) {
        f.boxZoom = v.zoom;
        pane?.setCanvasZoom?.(v.zoom);
      }
      if (f.hold && f.firstFit) {
        // rect = (box + chrome) / zoom was saved by a previous run; rect * zoom
        // can land an ulp below box + chrome, and FitAddon floors
        // (avail - pad) / cellW, so a column would go missing on every launch.
        // Half a pixel is far under a cell, so it never adds one either.
        w += 0.5;
        h += 0.5;
      }
      s.left = `${r.x}px`;
      s.top = `${r.y}px`;
      s.width = `${scaled ? natW : w}px`;
      s.height = `${scaled ? natH : h}px`;
      s.zIndex = String(p.z);
      f.drawn = { x: r.x, y: r.y, w, h };
      f.laid = { x: r.x, y: r.y };
    }

    if (!scaled && s.transform) {
      s.transform = "";
      s.transformOrigin = "";
    }
    if (f.wasCard && !card && pane) pane.scheduleFit({ pinGrid: v.zoom !== 1 });
    f.wasCard = card;
    return unmeasured;
  }

  /**
   * Hide a frame behind a fullscreen panel / without a tile. `visibility` stays
   * the flag the rest of the canvas reads; `display: none` also stops its
   * terminal rendering. Shown again (both cleared) before it is measured.
   */
  private setHidden(f: Frame, hidden: boolean): void {
    f.el.style.visibility = hidden ? "hidden" : "";
    f.el.style.display = hidden ? "none" : "";
  }

  /** Split mode: the frame fills its tile; the pane is fitted to it (rule 14). Never touches `ws.panels`. */
  private layoutTile(id: Uuid, f: Frame, pane: Pane | undefined): boolean {
    const tile = this.tiles.get(id);
    const s = f.el.style;
    f.el.classList.remove("canvas-panel--fullscreen", "canvas-panel--card");
    f.body.style.display = "";
    f.wasCard = false;
    this.setHidden(f, this.fs !== null || !tile);
    if (!tile) return false;
    let unmeasured = false;
    if (f.boxZoom !== 1) {
      const res = pane?.setCanvasZoom?.(1);
      if (res === "unmeasured") {
        f.unmeasured = true;
        unmeasured = true;
      } else {
        f.unmeasured = false;
        f.boxZoom = 1;
        f.box = null;
        f.fitted = false;
      }
    }
    s.left = `${tile.x}px`;
    s.top = `${tile.y}px`;
    s.width = `${tile.w}px`;
    s.height = `${tile.h}px`;
    s.zIndex = "1";
    const last = f.lastSplit;
    const changed = !last || last.x !== tile.x || last.y !== tile.y || last.w !== tile.w || last.h !== tile.h;
    f.drawn = { ...tile };
    f.laid = { x: tile.x, y: tile.y };
    if (this.dragging) return unmeasured;
    f.lastSplit = { ...tile };
    if (changed || unmeasured) pane?.scheduleFit();
    return unmeasured;
  }

  private refreshWorldSize(p: CanvasPanel, w: number, h: number): void {
    if (Math.abs(p.w - w) < 0.5 && Math.abs(p.h - h) < 0.5) return;
    setPanelRect(this.ws, p.spec.id, { x: p.x, y: p.y, w, h });
    this.host.persist();
  }

  private scheduleRetry(): void {
    if (this.retryTimer !== null) return;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      const pending = [...this.frames.values()].filter((f) => f.unmeasured && f.retries < RETRY_MAX);
      for (const f of pending) f.retries++;
      if (pending.length > 0) {
        this.layoutAll();
        this.emitGeometry();
      }
    }, RETRY_MS);
  }

  /** The canvas's own floating UI in canvas coordinates: a native webview would paint over it. */
  private ownUiRects(): Rect[] {
    const o = this.element.getBoundingClientRect();
    const els: (HTMLElement | null)[] = [this.toolbar, this.alignBar];
    if (this.host.minimapEnabled()) els.push(this.minimap?.element ?? null);
    const out: Rect[] = [];
    for (const e of els) {
      if (!e) continue;
      const r = e.getBoundingClientRect();
      out.push({ x: r.left - o.left, y: r.top - o.top, w: r.width, h: r.height });
    }
    return out;
  }

  private updateLive(): void {
    const v = this.view();
    const area = this.areaSize();
    const busy = this.wheeling || this.gesturing > 0;
    const measured = this.element.clientWidth > 0 && this.element.clientHeight > 0;
    const avoid = this.split ? [] : this.ownUiRects();
    for (const p of panelList(this.ws)) {
      const id = p.spec.id;
      const f = this.frames.get(id);
      const pane = this.host.paneOf(id);
      if (!f || !pane?.setCanvasLive) continue;
      const card = !this.split && isCard(this.host.baseFontPx(), v.zoom);
      const inView = this.split ? this.tiles.has(id) : insideAreaAvoiding(v, p, area, avoid);
      const live = browserLive({
        measured, busy, card, isFullscreen: this.fs === id, anyFullscreen: this.fs !== null, inView,
      });
      // A fullscreen or tiled panel is drawn at 100%; a free one at the canvas zoom.
      const pageZoom = this.split || this.fs === id ? 1 : browserPageZoom(v.zoom);
      f.el.classList.toggle("canvas-panel--paused", !live && !busy);
      if (f.live !== live || (live && f.liveZoom !== pageZoom)) {
        f.live = live;
        f.liveZoom = pageZoom;
        pane.setCanvasLive(live, pageZoom);
      }
    }
  }

  // ----- gestures --------------------------------------------------------

  private onWheel(ev: WheelEvent): void {
    if (this.split || !(ev.ctrlKey || ev.metaKey)) return;
    ev.preventDefault();
    ev.stopPropagation();
    const o = this.element.getBoundingClientRect();
    const v = this.view();
    this.wheeling = true;
    this.element.classList.add("canvas--panning");
    if (this.wheelTimer) clearTimeout(this.wheelTimer);
    this.wheelTimer = setTimeout(() => this.endWheel(), WHEEL_END_MS);
    this.setView(zoomAt(v, { x: ev.clientX - o.left, y: ev.clientY - o.top }, v.zoom * Math.exp(-ev.deltaY * 0.0015)));
  }

  /** Apply the zoom of a wheel gesture now (also when a drag starts inside its settle delay). */
  private endWheel(): void {
    if (this.wheelTimer) clearTimeout(this.wheelTimer);
    this.wheelTimer = null;
    if (!this.wheeling) return;
    this.wheeling = false;
    if (this.disposed) return;
    if (!this.panning) this.element.classList.remove("canvas--panning");
    // The one real zoom application of the gesture (tracking frames were only scaled).
    this.layoutAll();
    this.emitGeometry();
  }

  private onPanDown(ev: PointerEvent, bubble: boolean): void {
    if (this.split) return;
    const target = ev.target as Node;
    const onBackground = target === this.element || target === (this.overlay as unknown as Node);
    const start =
      bubble ? ev.button === 0 && onBackground
        : ev.button === 1 || (ev.button === 0 && this.spaceDown);
    if (!start) return;
    if (bubble && ev.shiftKey) {
      ev.preventDefault();
      this.startBand(ev);
      return;
    }
    if (bubble) this.clearSelection();
    if (!bubble || ev.button === 0) ev.preventDefault();
    if (!bubble) ev.stopPropagation();
    this.startPan(ev);
  }

  private startPan(ev: PointerEvent): void {
    if (this.panning) return;
    this.panning = true;
    const base = this.view();
    const x0 = ev.clientX;
    const y0 = ev.clientY;
    let moved = false;
    this.follow(
      ev,
      (m) => {
        const dx = m.clientX - x0;
        const dy = m.clientY - y0;
        if (Math.abs(dx) + Math.abs(dy) > DRAG_SLOP) moved = true;
        // A click is not a pan: the canvas looks idle until the pointer really moves.
        if (moved) this.element.classList.add("canvas--panning");
        this.setView(panBy(base, dx, dy));
      },
      () => {
        this.panning = false;
        this.element.classList.remove("canvas--panning");
        if (moved) swallowNextClick();
        // The one real pass of the gesture: browsers get their bounds, links and the minimap catch up.
        this.updateLive();
        this.emitGeometry();
      },
    );
  }

  private startMove(id: Uuid, ev: PointerEvent): void {
    const p = findPanel(this.ws, id);
    if (!p || ev.button !== 0 || this.fs === id || this.split) return;
    ev.preventDefault();
    this.endWheel();
    // A selected panel drags the whole selection; anything else drags alone.
    const ids = this.selected.has(id) && this.selected.size > 1 ? this.selectedIds() : [id];
    const group = new Set(ids);
    const starts = ids.map((gid) => {
      const gp = findPanel(this.ws, gid)!;
      return { x: gp.x, y: gp.y, w: gp.w, h: gp.h };
    });
    const x0 = ev.clientX;
    const y0 = ev.clientY;
    let moved = false;
    let dragClass = false;
    const last = { x: x0, y: y0, alt: false };
    // Below the slop a click on the bar must not nudge the panel.
    const apply = (): void => {
      if (!moved) return;
      const z = this.view().zoom;
      // Snap on the drawn size (a pinned terminal box differs from the stored one).
      const sized = starts.map((st, i) => {
        const f = this.frames.get(ids[i]);
        return f ? { ...st, w: f.drawn.w / z, h: f.drawn.h / z } : st;
      });
      const s = moveGroup(sized, (last.x - x0) / z, (last.y - y0) / z, this.othersWorld(group), z, last.alt);
      ids.forEach((gid, i) => setPanelRect(this.ws, gid, { ...starts[i], x: s.rects[i].x, y: s.rects[i].y }));
      this.drawGuides(s.guides);
      // Only the dragged frames move, by a compositor translate; left/top are written once, on release.
      if (!dragClass) {
        dragClass = true;
        this.element.classList.add("canvas--dragging");
      }
      ids.forEach((gid, i) => {
        const f = this.frames.get(gid);
        if (!f) return;
        f.drawn = { ...f.drawn, x: s.rects[i].x * z, y: s.rects[i].y * z };
        f.el.style.willChange = "transform";
        f.el.style.transform = `translate3d(${f.drawn.x - f.laid.x}px, ${f.drawn.y - f.laid.y}px, 0)`;
      });
      this.updateAlignBar();
      this.emitGeometry();
    };
    this.redoSnap = (alt) => {
      if (alt !== null) last.alt = alt;
      apply();
    };
    this.follow(
      ev,
      (m) => {
        last.x = m.clientX;
        last.y = m.clientY;
        last.alt = m.altKey;
        if (Math.abs(last.x - x0) + Math.abs(last.y - y0) > DRAG_SLOP) moved = true;
        apply();
      },
      () => {
        this.redoSnap = null;
        this.drawGuides([]);
        if (dragClass) {
          this.element.classList.remove("canvas--dragging");
          for (const gid of ids) {
            const f = this.frames.get(gid);
            if (f) f.el.style.willChange = "";
          }
          // Commit: left/top from the stored rects, transforms cleared.
          this.layoutAll();
          this.emitGeometry();
        }
        if (moved) {
          swallowNextClick();
          this.host.persist();
        }
      },
      id,
    );
  }

  private startResize(id: Uuid, edge: Edge, ev: PointerEvent): void {
    const p = findPanel(this.ws, id);
    const f = this.frames.get(id);
    if (!p || !f || ev.button !== 0 || this.fs === id || this.split) return;
    ev.preventDefault();
    ev.stopPropagation();
    const v = this.view();
    // Start from what is drawn (a pinned terminal box differs from rect * zoom).
    const start: Rect = { x: p.x, y: p.y, w: f.drawn.w / v.zoom, h: f.drawn.h / v.zoom };
    setPanelRect(this.ws, id, start);
    this.holdFrame(id);
    // The box changes every frame: no PTY resize until the drag ends.
    this.host.paneOf(id)?.holdBoxObserver?.(true);
    const x0 = ev.clientX;
    const y0 = ev.clientY;
    let moved = false;
    const last = { x: x0, y: y0, alt: false };
    const finish = (): void => {
      this.redoSnap = null;
      this.drawGuides([]);
      this.host.paneOf(id)?.holdBoxObserver?.(false);
      if (moved) {
        swallowNextClick();
        this.host.persist();
      }
      if (moved && this.host.paneOf(id)) this.refit(id);
      else this.releaseHold(id);
      this.layoutAll();
      this.emitGeometry();
    };
    const apply = (): void => {
      const z = this.view().zoom;
      const raw = resizeRect(start, edge, (last.x - x0) / z, (last.y - y0) / z);
      const s = last.alt ? { rect: raw, guides: [] } : snapResize(raw, edge, this.othersWorld(new Set([id])), z);
      setPanelRect(this.ws, id, s.rect);
      this.drawGuides(s.guides);
      this.layoutAll();
      this.emitGeometry();
    };
    this.redoSnap = (alt) => {
      if (!moved) return;
      if (alt !== null) last.alt = alt;
      apply();
    };
    this.follow(
      ev,
      (m) => {
        moved = true;
        last.x = m.clientX;
        last.y = m.clientY;
        last.alt = m.altKey;
        apply();
      },
      finish,
      id,
    );
  }

  // ----- keyboard arrange (arrange.ts / arrangeMode.ts) --------------------

  /** The panel's stored rect (what is saved), not what is drawn. */
  storedRect(id: Uuid): Rect | null {
    const p = findPanel(this.ws, id);
    return p ? { x: p.x, y: p.y, w: p.w, h: p.h } : null;
  }

  /** Start a keyboard move/resize: holds the frame and the terminal's box observer (no PTY resize storm). Returns the drawn rect in world units. */
  arrangeBegin(id: Uuid): Rect | null {
    const p = findPanel(this.ws, id);
    const f = this.frames.get(id);
    if (!p || !f || this.fs !== null || this.split) return null;
    const z = this.view().zoom;
    const start: Rect = { x: p.x, y: p.y, w: f.drawn.w / z, h: f.drawn.h / z };
    setPanelRect(this.ws, id, start);
    this.holdFrame(id);
    this.host.paneOf(id)?.holdBoxObserver?.(true);
    return start;
  }

  /** One step: stored rect only, nothing saved. */
  arrangeSet(id: Uuid, r: Rect): void {
    if (!this.frames.has(id)) return;
    setPanelRect(this.ws, id, r);
    this.layoutAll();
    this.emitGeometry();
    this.ensureVisible(id);
  }

  /** Release the hold; one refit when the size changed. The caller persists a commit. */
  arrangeEnd(id: Uuid, resized: boolean): void {
    this.host.paneOf(id)?.holdBoxObserver?.(false);
    // Plain scheduleFit, as startResize/alignSelection do: a real size change re-derives the
    // grid from the new box, so the zoom pin (pinGrid, for a show-after-hidden) does not apply.
    if (resized && this.host.paneOf(id)) this.refit(id);
    else this.releaseHold(id);
    this.layoutAll();
    this.emitGeometry();
  }

  /** Every other panel in world units, sized as drawn (empty behind a fullscreen panel). */
  private othersWorld(exclude: ReadonlySet<Uuid>): Rect[] {
    if (this.fs) return [];
    const z = this.view().zoom;
    const out: Rect[] = [];
    for (const p of panelList(this.ws)) {
      const f = this.frames.get(p.spec.id);
      if (exclude.has(p.spec.id) || !f) continue;
      out.push({ x: p.x, y: p.y, w: f.drawn.w / z, h: f.drawn.h / z });
    }
    return out;
  }

  /** Snap guide lines in the overlay; an empty list clears them. */
  private drawGuides(guides: readonly SnapGuide[]): void {
    if (!this.guideLayer) {
      if (guides.length === 0) return;
      this.guideLayer = document.createElementNS("http://www.w3.org/2000/svg", "g");
      this.guideLayer.setAttribute("class", "canvas-snap-guides");
      this.overlay.appendChild(this.guideLayer);
    }
    this.guideLayer.replaceChildren();
    const v = this.view();
    const off = this.worldOffset();
    for (const g of guides) {
      const a = g.axis === "x" ? { x: g.at, y: g.from } : { x: g.from, y: g.at };
      const b = g.axis === "x" ? { x: g.at, y: g.to } : { x: g.to, y: g.at };
      const p = { x: a.x * v.zoom + off.x, y: a.y * v.zoom + off.y };
      const q = { x: b.x * v.zoom + off.x, y: b.y * v.zoom + off.y };
      const line = document.createElementNS("http://www.w3.org/2000/svg", "line");
      line.setAttribute("class", "canvas-snap-guide");
      line.setAttribute("x1", String(p.x));
      line.setAttribute("y1", String(p.y));
      line.setAttribute("x2", String(q.x));
      line.setAttribute("y2", String(q.y));
      this.guideLayer.appendChild(line);
    }
  }

  /** followPointer whose gesture dies with the canvas (or the panel's frame). */
  private follow(
    origin: PointerEvent,
    move: (ev: PointerEvent) => void,
    end: (ev: PointerEvent | null) => void,
    frameId?: Uuid,
  ): void {
    let cancel: () => void = () => {};
    // A plain click is not a gesture: live browsers are hidden only once the pointer really moves.
    let busy = false;
    cancel = followPointer(
      (m) => {
        if (this.disposed) return;
        if (!busy && Math.abs(m.clientX - origin.clientX) + Math.abs(m.clientY - origin.clientY) > DRAG_SLOP) {
          busy = true;
          this.gesturing++;
          this.updateLive();
        }
        move(m);
      },
      (ev) => {
        this.gestures.delete(cancel);
        if (frameId !== undefined && this.frameGestures.get(frameId) === cancel) this.frameGestures.delete(frameId);
        if (busy) this.gesturing = Math.max(0, this.gesturing - 1);
        if (!this.disposed) {
          end(ev);
          // Bounds are sent once, now the gesture is over.
          this.updateLive();
        }
      },
    );
    this.gestures.add(cancel);
    if (frameId !== undefined) this.frameGestures.set(frameId, cancel);
  }

  private onKey(ev: KeyboardEvent, down: boolean): void {
    if (ev.key === "Alt") this.redoSnap?.(down);
    if (down && ev.key === "Escape" && this.selected.size > 0 && !inTextInput() && this.element.getClientRects().length > 0) {
      this.clearSelection();
    }
    if (this.split || ev.code !== "Space" || hasMod(ev)) return;
    if (down) {
      if (this.spaceDown) {
        ev.preventDefault();
        return;
      }
      if (!this.spaceTarget(ev) || inTextInput()) return;
      this.setSpace(true);
      ev.preventDefault();
    } else if (this.spaceDown) {
      this.setSpace(false);
    }
  }

  /** Space pans only this visible canvas, and never steals it from a control. */
  private spaceTarget(ev: KeyboardEvent): boolean {
    if (!this.element.isConnected || this.element.getClientRects().length === 0) return false;
    const tg = ev.target;
    if (!(tg instanceof Element)) return tg === document || tg === window || tg === null;
    const neutral = tg === document.body || tg === document.documentElement;
    if (!neutral && !this.element.contains(tg)) return false;
    return !tg.closest(SPACE_BLOCKERS);
  }

  private setSpace(on: boolean): void {
    this.spaceDown = on;
    this.element.classList.toggle("canvas--space", on);
  }

  // ----- selection -------------------------------------------------------

  /** Selected panels that still exist, in panel order. */
  selectedIds(): Uuid[] {
    return panelList(this.ws).map((p) => p.spec.id).filter((id) => this.selected.has(id));
  }

  setSelection(ids: Iterable<Uuid>): void {
    this.selected.clear();
    for (const id of ids) if (this.frames.has(id)) this.selected.add(id);
    this.updateSelectionUi();
  }

  toggleSelection(id: Uuid): void {
    if (!this.frames.has(id)) return;
    if (!this.selected.delete(id)) this.selected.add(id);
    this.updateSelectionUi();
  }

  clearSelection(): void {
    if (this.selected.size === 0) return;
    this.selected.clear();
    this.updateSelectionUi();
  }

  private updateSelectionUi(): void {
    for (const id of [...this.selected]) if (!this.frames.has(id)) this.selected.delete(id);
    for (const [id, f] of this.frames) f.el.classList.toggle("canvas-panel--selected", this.selected.has(id));
    this.updateAlignBar();
    this.updateLive(); // the align bar may now cover a browser
  }

  /** Floating bar above the selection's bounding box (screen space). */
  private updateAlignBar(): void {
    const ids = this.selectedIds();
    if (ids.length < 2 || this.fs !== null) {
      this.alignBar?.remove();
      this.alignBar = null;
      return;
    }
    if (!this.alignBar) {
      const bar = el("div", "canvas__align", this.element);
      bar.addEventListener("pointerdown", (e) => e.stopPropagation());
      for (const a of ALIGN_ACTIONS) {
        const b = el("button", "canvas__align-btn", bar);
        b.type = "button";
        b.dataset.align = a;
        b.textContent = ALIGN_GLYPH[a];
        b.title = t(`canvas.align.${a}`);
        b.addEventListener("click", () => this.alignSelection(a));
      }
      this.alignBar = bar;
    }
    const off = this.worldOffset();
    const rects = ids.map((id) => layerRectToScreen(this.frames.get(id)!.drawn, off));
    const x = Math.min(...rects.map((r) => r.x));
    const y = Math.min(...rects.map((r) => r.y));
    this.alignBar.style.left = `${Math.max(4, x)}px`;
    this.alignBar.style.top = `${Math.max(4, y - 34)}px`;
    for (const b of this.alignBar.querySelectorAll<HTMLButtonElement>("button")) {
      b.disabled = ids.length < alignMinCount(b.dataset.align as AlignAction);
    }
  }

  /** Apply one align / arrange action to the selection: one save. */
  alignSelection(action: AlignAction): void {
    const ids = this.selectedIds();
    if (this.fs !== null || ids.length < alignMinCount(action)) return;
    const before = ids.map((id) => {
      const p = findPanel(this.ws, id)!;
      return { x: p.x, y: p.y, w: p.w, h: p.h };
    });
    const after = runAlign(action, before);
    // Geometry runs on the stored rects; only the size actions write w/h back
    // (a pinned terminal's drawn size at zoom != 1 never leaks into storage).
    const sizing = action === "sameW" || action === "sameH";
    const resized: Uuid[] = [];
    ids.forEach((id, i) => {
      const p = findPanel(this.ws, id)!;
      if (sizing) {
        setPanelRect(this.ws, id, after[i]);
        if (after[i].w !== p.w || after[i].h !== p.h) resized.push(id);
      } else {
        setPanelRect(this.ws, id, { x: after[i].x, y: after[i].y, w: p.w, h: p.h });
      }
    });
    if (resized.length > 0) this.refitPanels(resized);
    else {
      this.layoutAll();
      this.emitGeometry();
    }
    this.host.persist();
  }

  /** Shift+drag on empty canvas: panels the rectangle touches join the selection. */
  private startBand(ev: PointerEvent): void {
    if (this.band || this.fs !== null) return;
    const o = this.element.getBoundingClientRect();
    const base = new Set(this.selected);
    const x0 = ev.clientX - o.left;
    const y0 = ev.clientY - o.top;
    const band = el("div", "canvas__band", this.element);
    this.band = band;
    let moved = false;
    this.follow(
      ev,
      (m) => {
        const x1 = m.clientX - o.left;
        const y1 = m.clientY - o.top;
        if (Math.abs(x1 - x0) + Math.abs(y1 - y0) > DRAG_SLOP) moved = true;
        const r: Rect = { x: Math.min(x0, x1), y: Math.min(y0, y1), w: Math.abs(x1 - x0), h: Math.abs(y1 - y0) };
        band.style.left = `${r.x}px`;
        band.style.top = `${r.y}px`;
        band.style.width = `${r.w}px`;
        band.style.height = `${r.h}px`;
        const hit = new Set(base);
        const off = this.worldOffset();
        for (const [id, f] of this.frames) {
          const d = layerRectToScreen(f.drawn, off);
          if (f.el.style.visibility === "hidden") continue;
          if (d.x < r.x + r.w && d.x + d.w > r.x && d.y < r.y + r.h && d.y + d.h > r.y) hit.add(id);
        }
        this.setSelection(hit);
      },
      () => {
        band.remove();
        this.band = null;
        if (moved) swallowNextClick();
      },
    );
  }

  dispose(): void {
    if (this.rebox) cancelAnimationFrame(this.rebox);
    this.rebox = 0;
    this.disposed = true;
    this.minimap?.dispose();
    this.minimap = null;
    for (const cb of [...this.disposeCbs]) cb();
    this.disposeCbs.clear();
    for (const cancel of [...this.gestures]) cancel();
    this.gestures.clear();
    this.frameGestures.clear();
    for (const c of this.cleanups) c();
    this.cleanups.length = 0;
    this.ro?.disconnect();
    for (const tm of [this.wheelTimer, this.retryTimer]) if (tm) clearTimeout(tm);
    this.frames.clear();
    this.viewCbs.clear();
    this.geoCbs.clear();
    this.element.remove();
  }
}
