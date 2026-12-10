# Canvas Snapping and Minimap Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Panels snap to each other's edges and to an 8 px grid while moved or resized (Alt bypasses), and a toggleable minimap in the canvas corner shows every panel and the viewport and pans the view.

**Architecture:** Snapping is two pure functions in `src/canvas/geometry.ts` that `WorkspaceCanvas.startMove` / `startResize` call on every pointer move, plus a thin guide-line layer in the existing SVG overlay. The minimap is a pure model (`minimapModel.ts`) plus a small DOM class (`Minimap.ts`) mounted by `WorkspaceCanvas`; its on/off state is a new user setting `canvas_minimap` (Rust `Config`, TS `Config`, copied in `merge_layouts_from`) flipped through new `CanvasHost` methods.

**Tech Stack:** TypeScript (vanilla DOM, SVG overlay, vitest + jsdom), Rust (`config/model.rs`).

**Spec:** `docs/superpowers/specs/2026-12-10-link-followups-design.md`, item 6 "Canvas snapping and minimap" (plus "Calls made after the builder check", Minimap setting).

## Global Constraints

- Snap threshold: an edge snaps to another panel's left, right, top or bottom edge or centre line within **6 screen px (`6/zoom` world units)**; failing that, to an **8-world-px grid**. Thresholds may be tuned if tests show 6 or 8 feels wrong, but keep them named constants.
- **Alt disables snapping for that frame** (read `altKey` on each pointer move event).
- While a snap to another panel is active, a thin guide line is drawn in the overlay. No guide for a grid snap.
- `MIN_W` (240) / `MIN_H` (120) still win over any snap.
- Minimap: bottom-right of the canvas, every panel rect scaled, agent-status colour where known, plus the current viewport rect; click or drag pans the view; toolbar toggle; hidden while a panel is fullscreen.
- Setting: `canvas_minimap: bool`, **default true**, **copied in `merge_layouts_from`** (a setting missing there reverts on every restart). Toolbar toggle only, no Settings row; it saves through the normal config save at once. Additive with a serde default: no `CONFIG_VERSION` bump (rule 8).
- Rule 3: plain `bool`, not `Option`. Rule 7: every new string in `src/i18n/i18n.ts` with all 13 languages (en, ko, ja, zh, hi, es, fr, ar, pt, ru, tr, de, vi). Rule 14: nothing here shows a hidden pane element, so no new refit path; keep it that way (the minimap must not re-parent panels).
- Snapping must not fight the user: no snapping while a gesture is Alt-held, and no snap state survives the gesture (guides removed on release, cancel and dispose).
- Do not stage `.omc/`, `.superpowers/`, `.omo/`, `.github/release-notes/`. Commit trailer: `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Review Focus

- Zoom 0.25 / 2: the threshold is `6/zoom` world units, so at 0.25 it is 24 world units and at 2 it is 3; tests pin both ends (Task 1).
- Resize snap that would shrink a panel below 240x120: the snap is dropped and the raw (already clamped) size kept (Task 1).
- Moving or resizing the only panel (no others) and a panel with `NaN`/non-finite `others` rects: grid snap only, no throw, no `NaN` rect written (Task 1).
- A gesture cut short (pointercancel, blur, panel closed, canvas disposed) leaves no guide line in the overlay (Task 2).
- Minimap with zero panels, one panel, panels far apart (bounds union with the viewport), and a click far outside any panel: never divides by zero, always yields a finite view (Task 4).
- Fullscreen on, then off: minimap hidden, then back at the right place without a stale layout (Task 5).

---

## File Structure

- `src/canvas/geometry.ts` (modify): `SNAP_PX`, `GRID_PX`, `SnapGuide`, `SnapResult`, `snapMove`, `snapResize`.
- `src/canvas/geometry.test.ts` (modify): snap tests.
- `src/canvas/WorkspaceCanvas.ts` (modify): call the snappers in `startMove` / `startResize`, guide layer, minimap mount, toolbar toggle, `CanvasHost` additions, `centerOn`, `refreshMinimap`.
- `src/canvas/WorkspaceCanvas.test.ts` (modify): gesture tests, host stub additions.
- `src/canvas/minimapModel.ts` (create): pure layout + hit mapping.
- `src/canvas/minimapModel.test.ts` (create).
- `src/canvas/Minimap.ts` (create): DOM half.
- `src-tauri/src/config/model.rs` (modify): `canvas_minimap` field, default, merge, tests.
- `src/types.ts` (modify): `Config.canvas_minimap?`.
- `src/workspace/WorkspaceManager.ts` (modify): `canvasHost` gains the two methods; `setCanvasMinimap`.
- `src/i18n/i18n.ts` (modify): `canvas.minimap` string.
- `src/style.css` (modify): guide line, minimap, toggle button.

Plan A (link core) also adds a toolbar button in `LinkLayer.ts`; this plan only appends its own button in `WorkspaceCanvas`'s constructor, so the two touch different lines.

---

### Task 1: Pure snapping in geometry.ts

**Files:**
- Modify: `src/canvas/geometry.ts` (append after `resizeRect`, before `overlaps`)
- Test: `src/canvas/geometry.test.ts`

**Interfaces:**
- Consumes: `Rect`, `Edge`, `MIN_W`, `MIN_H` (already in the file).
- Produces (all exported, world units):
  ```ts
  export const SNAP_PX = 6;      // screen px
  export const GRID_PX = 8;      // world px
  export interface SnapGuide { axis: "x" | "y"; at: number; from: number; to: number }
  export interface SnapResult { rect: Rect; guides: SnapGuide[] }
  export function snapMove(rect: Rect, others: readonly Rect[], zoom: number): SnapResult;
  export function snapResize(rect: Rect, edge: Edge, others: readonly Rect[], zoom: number): SnapResult;
  ```
  `snapMove`: `rect` is the raw dragged rect; the result keeps `w`/`h`. `snapResize`: `rect` is the raw result of `resizeRect` (already clamped); only the edges named in `edge` can move, the opposite edges stay fixed. A `SnapGuide` is a line in world coordinates: `axis:"x"` is a vertical line at `x = at` spanning `y` from `from` to `to`; `axis:"y"` is a horizontal line at `y = at` spanning `x`.

Rules the implementation must follow (they decide what the tests assert):
- Threshold `thr = SNAP_PX / zoom` (a non-finite or non-positive `zoom` counts as 1).
- Per axis, independently. `snapMove` candidates on x: the moving rect's left, centre (`x + w/2`) and right against every other's left, centre and right; the pair with the smallest `|delta|` ≤ `thr` wins, ties go to the earlier other, then left < centre < right. No match on that axis: the moving rect's left (top) edge rounds to a multiple of `GRID_PX` (`Math.round(v / 8) * 8`).
- `snapResize`: only the moving edge is a candidate (against the others' left/centre/right, or top/centre/bottom); no match: that edge rounds to the grid. Then the rect is rebuilt from the fixed opposite edge; if the snapped width < `MIN_W` or height < `MIN_H`, that axis keeps the raw value (no grid fallback).
- Others with any non-finite field are ignored. The result never contains a non-finite number.
- Guides only for panel snaps (not grid): the line sits at the target coordinate and spans from the smaller to the larger of (moving rect, matched other) extent on the other axis, computed from the final snapped rect.

- [ ] **Step 1: Write the failing tests** in `geometry.test.ts` (import `snapMove`, `snapResize`). With `other = { x: 500, y: 0, w: 300, h: 200 }`:
  - `snaps_move_right_edge_to_other_left`: `snapMove({x:196,y:10,w:300,h:200},[other],1).rect` is `{x:200,y:8,w:300,h:200}` (x by panel: right edge 496 to other's left 500; y has no panel match within 6, so grid 10 to 8). `guides` is `[{axis:"x",at:500,from:0,to:208}]` (the moving rect spans y 8..208 after the snap; `from`/`to` are the min top and max bottom of the two rects).
  - `threshold_scales_with_zoom`: at zoom 0.5, `snapMove({x:196,y:10,w:300,h:200},[other],0.5).rect.y` is `0` (delta 10 within 12); at zoom 2, `snapMove({x:195,y:10,w:300,h:200},[other],2).rect.x` is `192` (delta 5 > 3, so grid 195 to 192).
  - `snaps_to_centre_line`: moving `{x:0,y:0,w:100,h:100}` placed so its centre is 3 from `other`'s centre x (650): `{x:597,...}` gives `rect.x === 600` and a guide at `650`.
  - `grid_when_no_others`: `snapMove({x:13,y:-5,w:300,h:200},[],1).rect` is `{x:16,y:-8,w:300,h:200}` and `guides` is `[]`.
  - `ignores_non_finite_others`: others `[{x:NaN,y:0,w:1,h:1}]` gives the same result as `[]`, all fields finite.
  - `resize_east_edge_snaps`: `snapResize({x:0,y:0,w:497,h:203},"e",[other],1).rect` is `{x:0,y:0,w:500,h:203}` with a guide at `500`; the unnamed edges are untouched (`h` stays 203, not grid-rounded).
  - `resize_west_edge_keeps_right_edge_fixed`: `snapResize({x:100,y:0,w:400,h:200},"w",[{x:0,y:300,w:103,h:50}],1).rect` is `{x:103,y:0,w:397,h:200}` (left snaps 100 to the other's right edge 103; right edge stays 500).
  - `resize_never_below_min`: `snapResize({x:0,y:0,w:242,h:200},"e",[{x:0,y:300,w:238,h:50}],1).rect.w` is `242`.
  - `resize_se_snaps_both_axes_independently`: raw `{x:0,y:0,w:497,h:398}`, other `{x:500,y:400,w:100,h:100}`, edge `"se"`: result `{x:0,y:0,w:500,h:400}`, two guides.

- [ ] **Step 2: Run to verify failure**

Run: `npx vitest run src/canvas/geometry.test.ts`
Expected: FAIL (`snapMove` is not exported).

- [ ] **Step 3: Implement `snapMove` and `snapResize`** in `src/canvas/geometry.ts` with the signatures above. Share one private helper (e.g. `snapAxis(values: number[], targets: number[], thr: number)` returning the best delta or null) between the two functions and across both axes; do not duplicate the loop four times.

- [ ] **Step 4: Run to verify pass**

Run: `npx vitest run src/canvas/geometry.test.ts` then `npx tsc --noEmit`
Expected: PASS, no type errors.

- [ ] **Step 5: Commit**

```bash
git add src/canvas/geometry.ts src/canvas/geometry.test.ts
git commit -m "feat(canvas): pure edge and grid snapping for move and resize"
```

---

### Task 2: Hook snapping into WorkspaceCanvas gestures, with guide lines

**Files:**
- Modify: `src/canvas/WorkspaceCanvas.ts` (`startMove` ~611, `startResize` ~639, constructor, `dispose`)
- Modify: `src/style.css` (after `.canvas__overlay`)
- Test: `src/canvas/WorkspaceCanvas.test.ts`

**Interfaces:**
- Consumes: `snapMove`, `snapResize`, `SnapGuide` from Task 1; `worldToScreen`/`rectToScreen` already imported or importable from `./geometry`; `findPanel`, `panelList`, `setPanelRect` from `./panels`; `Frame.drawn`.
- Produces: private `othersWorld(excludeId: Uuid): Rect[]` and `drawGuides(guides: readonly SnapGuide[]): void` (empty array clears). No public API change.

- [ ] **Step 1: Write the failing tests** in `WorkspaceCanvas.test.ts`, mirroring the existing pan test (`pointerdown` on the target, then `window` `pointermove` with `buttons: 1`, then `pointerup`). Panels `a` at `{x:0,y:0,w:400,h:200}` and `b` at `{x:500,y:0,w:400,h:200}`, zoom 1, no fullscreen:
  - `move_snaps_to_neighbour_edge`: pointerdown on `a`'s `.canvas-panel__bar` (clientX/Y 10,10), move to (106,10): `findPanel(ws,"a")` has `x === 100` (raw 96, right edge 496 to 500). A `line.canvas-snap-guide` exists in `c.overlay` while the pointer is down and is gone after `pointerup`.
  - `alt_bypasses_snapping`: same drag with `altKey: true` on the move event gives `x === 96` and no guide line.
  - `resize_snaps_east_edge`: pointerdown on `a`'s `.canvas-panel__handle--e`, move +97: the right edge lands on `500` (`x + w === 500`; raw 497 is within 6 of `b`'s left edge).
  - `cancelled_gesture_clears_guides`: start the move drag with a snap showing, dispatch `window` `blur`, assert no `.canvas-snap-guide` remains.
  - `move_does_not_snap_to_itself`: with one panel starting at `{x:0,y:0}`, a drag of +13/+3 world px lands on the grid at `x:16, y:0`.

- [ ] **Step 2: Run to verify failure**

Run: `npx vitest run src/canvas/WorkspaceCanvas.test.ts`
Expected: FAIL (new tests).

- [ ] **Step 3: Wire it up.**
  - `private othersWorld(excludeId: Uuid): Rect[]`: every other panel as `{x: p.x, y: p.y, w: f.drawn.w / zoom, h: f.drawn.h / zoom}` using its frame's drawn size (the same convention `startResize` uses for its start rect, because a pinned terminal's drawn box differs from `rect * zoom`); skip panels without a frame and, when a panel is fullscreen, return `[]`.
  - `startMove`: in the move callback compute the raw rect as today, then `const s = m.altKey ? { rect: raw, guides: [] } : snapMove(raw, others, z)`; `setPanelRect(this.ws, id, s.rect)`; `this.drawGuides(s.guides)`. Compute `others` once at gesture start (panels do not move during a drag). The end callback calls `drawGuides([])`.
  - `startResize`: same with `snapResize(resizeRect(start, edge, ...), edge, others, v.zoom)`; clear guides in `finish`.
  - `drawGuides`: lazily create one `<g class="canvas-snap-guides">` in `this.overlay`; replace its children with one `<line class="canvas-snap-guide">` per guide, converted with `worldToScreen(this.view(), ...)`; `[]` removes the lines. `dispose()` and gesture cancellation go through the same `end` callbacks already registered via `this.follow`, so `follow`'s cancel path must also clear the guides (call `drawGuides([])` in both `end` callbacks, which `follow` invokes with `null` on cancel).
  - CSS: `.canvas-snap-guide { stroke: var(--status-attention, #f59e0b); stroke-width: 1; stroke-dasharray: 4 3; pointer-events: none; }`.

- [ ] **Step 4: Run to verify pass**

Run: `npx vitest run src/canvas` then `npx tsc --noEmit`
Expected: PASS (including the untouched existing canvas tests).

- [ ] **Step 5: Commit**

```bash
git add src/canvas/WorkspaceCanvas.ts src/canvas/WorkspaceCanvas.test.ts src/style.css
git commit -m "feat(canvas): snap panels while moving and resizing, Alt bypasses, guide lines"
```

---

### Task 3: The `canvas_minimap` setting (Rust, TS, manager, host)

**Files:**
- Modify: `src-tauri/src/config/model.rs` (field near `bottom_anchor` line ~72, `Default` ~344, `merge_layouts_from` ~454, tests near ~1193 and ~2992)
- Modify: `src/types.ts` (`Config`, after `bottom_anchor`)
- Modify: `src/workspace/WorkspaceManager.ts` (`canvasHost` ~578, near `setBottomAnchor` ~2352)
- Modify: `src/canvas/WorkspaceCanvas.ts` (`CanvasHost` interface only; the toggle itself is Task 5)
- Test: `src-tauri/src/config/model.rs` (unit tests), `src/canvas/WorkspaceCanvas.test.ts` (host stub)

**Interfaces:**
- Produces (Rust): `Config.canvas_minimap: bool` with `#[serde(default = "default_true")]` (`default_true` already exists, line ~562).
- Produces (TS): `Config.canvas_minimap?: boolean` (absent means true). `CanvasHost` gains `minimapEnabled(): boolean;` and `setMinimapEnabled(on: boolean): void;`. `WorkspaceManager.setCanvasMinimap(on: boolean): void` sets `config.canvas_minimap`, calls `this.persistDebounced()`, then `canvas.refreshMinimap()` on every entry of `this.canvases` (that method is added in Task 5; add it as an empty stub in `WorkspaceCanvas` now so this task compiles). `canvasHost` maps `minimapEnabled: () => this.config.canvas_minimap !== false` and `setMinimapEnabled: (on) => this.setCanvasMinimap(on)`.

- [ ] **Step 1: Write the failing Rust tests** in `model.rs`, in the style of `bottom_anchor_*`:
  - `canvas_minimap_defaults_true_when_absent`: `toml::from_str::<Config>("version = 7\n")` has `canvas_minimap == true`.
  - `canvas_minimap_roundtrips_false`: `Config { canvas_minimap: false, ..Config::default() }` round-trips through `toml::to_string_pretty` / `from_str` as `false`.
  - `merge_layouts_carries_canvas_minimap`: backend default (true) merged from an incoming config with `canvas_minimap: false` ends `false`, and the reverse ends `true`.

- [ ] **Step 2: Run to verify failure**

Run: `cargo test --no-default-features --lib -p ymux canvas_minimap`
Expected: FAIL to compile (no such field).

- [ ] **Step 3: Implement.** Add the field with a doc comment ("user setting, copied in `merge_layouts_from`; additive with a serde default, no `CONFIG_VERSION` bump"), set `canvas_minimap: true` in `Default`, add `self.canvas_minimap = incoming.canvas_minimap;` in `merge_layouts_from`. Do the TS type, the two host methods, `setCanvasMinimap`, and add `minimapEnabled: () => true, setMinimapEnabled: vi.fn()` to the test host stub in `WorkspaceCanvas.test.ts`. Grep `Config {` literals in Rust (`rg "Config \{" src-tauri/src`): any full literal without `..Default::default()` must gain the field.

- [ ] **Step 4: Run to verify pass**

Run: `cargo test --no-default-features --lib -p ymux canvas_minimap`, `cargo check --no-default-features --lib --tests -p ymux`, `cargo fmt --all`, `npx tsc --noEmit`, `npx vitest run src/canvas`
Expected: all PASS.

- [ ] **Step 5: Commit**

```bash
git add src-tauri/src/config/model.rs src/types.ts src/workspace/WorkspaceManager.ts src/canvas/WorkspaceCanvas.ts src/canvas/WorkspaceCanvas.test.ts
git commit -m "feat(config): canvas_minimap user setting, merged on save"
```

---

### Task 4: Minimap model (pure)

**Files:**
- Create: `src/canvas/minimapModel.ts`
- Test: `src/canvas/minimapModel.test.ts`

**Interfaces:**
- Consumes: `Rect`, `Point`, `Size`, `CanvasView`, `screenToWorld`, `normalizeView` from `./geometry` / `../types`.
- Produces:
  ```ts
  export const MINIMAP_W = 180;  // CSS px box
  export const MINIMAP_H = 120;
  export interface MinimapLayout { scale: number; ox: number; oy: number }   // minimap px = (world - bounds origin) * scale + offset
  export function viewportWorld(view: CanvasView, area: Size): Rect;          // the visible world rect
  export function minimapBounds(panels: readonly Rect[], viewport: Rect): Rect; // union of finite panels and viewport, padded by 5%
  export function minimapLayout(bounds: Rect, box: Size): MinimapLayout;      // uniform scale, content centred in box
  export function toMinimap(l: MinimapLayout, bounds: Rect, r: Rect): Rect;
  export function fromMinimap(l: MinimapLayout, bounds: Rect, p: Point): Point; // minimap px to world
  export function viewCenteredOn(view: CanvasView, area: Size, world: Point): CanvasView; // pan so `world` is the viewport centre, zoom unchanged
  ```
  Every function returns finite numbers for any finite input, including zero panels and zero-size bounds (scale falls back to 1).

- [ ] **Step 1: Write the failing tests:**
  - `viewport_world_inverts_the_view`: `viewportWorld({pan_x:100,pan_y:50,zoom:2},{w:800,h:600})` is `{x:-50,y:-25,w:400,h:300}`.
  - `bounds_cover_panels_and_viewport`: panels `[{x:0,y:0,w:100,h:100},{x:5000,y:0,w:100,h:100}]` plus a viewport at the origin: bounds contain both panels and the viewport; ignores a panel with `NaN`.
  - `layout_fits_box_and_centres`: for bounds `{x:0,y:0,w:1000,h:500}` and box `{w:180,h:120}`: `scale === 0.18`, content width 180 and vertically centred (`oy === (120 - 500*0.18)/2`).
  - `to_and_from_minimap_roundtrip`: `fromMinimap(l, b, {x: toMinimap(l,b,r).x, y: toMinimap(l,b,r).y})` equals `{x:r.x,y:r.y}` within `1e-9`.
  - `empty_panels_do_not_divide_by_zero`: `minimapBounds([], viewport)` equals the padded viewport; `minimapLayout({x:0,y:0,w:0,h:0}, box).scale` is finite and `> 0`.
  - `view_centered_on_keeps_zoom_and_centres`: `viewCenteredOn({pan_x:0,pan_y:0,zoom:2},{w:800,h:600},{x:1000,y:500})` gives `zoom 2` and `screenToWorld` of the area centre equals `{x:1000,y:500}`.
  - `click_far_outside_is_finite`: `viewCenteredOn(v, area, fromMinimap(l, b, {x:-9999,y:9999}))` has finite `pan_x` / `pan_y`.

- [ ] **Step 2: Run to verify failure**

Run: `npx vitest run src/canvas/minimapModel.test.ts`
Expected: FAIL (module missing).

- [ ] **Step 3: Implement** the functions above in `src/canvas/minimapModel.ts` (pure, no DOM).

- [ ] **Step 4: Run to verify pass**

Run: `npx vitest run src/canvas/minimapModel.test.ts` and `npx tsc --noEmit`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/canvas/minimapModel.ts src/canvas/minimapModel.test.ts
git commit -m "feat(canvas): pure minimap model"
```

---

### Task 5: Minimap DOM, toolbar toggle, i18n

**Files:**
- Create: `src/canvas/Minimap.ts`
- Modify: `src/canvas/WorkspaceCanvas.ts` (constructor, `refreshMinimap`, `centerOn`, `dispose`)
- Modify: `src/i18n/i18n.ts` (add `"canvas.minimap"` after `"canvas.zoomReset"`)
- Modify: `src/style.css`
- Test: `src/canvas/WorkspaceCanvas.test.ts`

**Interfaces:**
- Consumes: Task 3's `CanvasHost.minimapEnabled` / `setMinimapEnabled` and the `refreshMinimap` stub; Task 4's model; `panelList` from `./panels`; `host.cardInfo(id).status` (`"idle" | "running" | "done" | "attention"`); `followPointer`, `swallowNextClick` from `../ui/pointerDrag`.
- Produces: `WorkspaceCanvas.centerOn(world: Point): void` (`setView(viewCenteredOn(...))`), `WorkspaceCanvas.refreshMinimap(): void` (shows or hides per `host.minimapEnabled()` and redraws), `WorkspaceCanvas.minimapElement(): HTMLElement | null` for tests. `Minimap` class in `Minimap.ts`: `constructor(canvas: WorkspaceCanvas, host: CanvasHost)`, `update(): void`, `setVisible(on: boolean): void`, `dispose(): void`.

Behaviour:
- `Minimap` appends a `div.canvas-minimap` (180x120, `position:absolute; right:8px; bottom:40px`, above the toolbar, z-index 1900000 so it sits above the overlay and below the toolbar) to `canvas.element`; one child `div.canvas-minimap__panel` per panel (absolutely positioned from `toMinimap`, colour class `canvas-minimap__panel--<status>` using the existing `--status-running|done|attention` variables, neutral for idle/unknown) and one `div.canvas-minimap__view` for the viewport rect.
- It redraws on `canvas.onViewChange`, `canvas.onGeometryChange`, and a 2 s interval while visible (status colours have no event); the interval is cleared in `dispose` and the canvas calls `dispose` from its own `dispose()`.
- Hidden (`display:none`, no timer work) when `host.minimapEnabled()` is false or `canvas.fullscreenId() !== null`; becoming visible again redraws from current state.
- `pointerdown` (button 0) on the minimap: `stopPropagation`, `centerOn(fromMinimap(...))` at the pointer, then `followPointer` keeps centring on move and calls `swallowNextClick()` on release if it moved. It never starts a canvas pan (the canvas only pans from the background element, which a child is not) and never re-parents panels.
- Toolbar: `WorkspaceCanvas`'s constructor appends a `button.canvas__minimap-toggle` (text `"▣"`, title `t("canvas.minimap")`, `aria-pressed` mirroring the setting) before `zoomBtn`; click calls `host.setMinimapEnabled(!host.minimapEnabled())`.
- `"canvas.minimap"`: en "Toggle minimap", ko "미니맵 표시/숨기기", ja "ミニマップの表示/非表示", zh "显示/隐藏小地图", hi "मिनीमैप दिखाएँ/छिपाएँ", es "Mostrar u ocultar minimapa", fr "Afficher ou masquer la minicarte", ar "إظهار/إخفاء الخريطة المصغّرة", pt "Mostrar ou ocultar minimapa", ru "Показать или скрыть миникарту", tr "Mini haritayı göster/gizle", de "Minikarte ein-/ausblenden", vi "Bật/tắt bản đồ thu nhỏ".

- [ ] **Step 1: Write the failing tests** in `WorkspaceCanvas.test.ts` (host stub `minimapEnabled` returns a mutable flag, `setMinimapEnabled` flips it and calls `c.refreshMinimap()`):
  - `minimap_shows_one_rect_per_panel_and_the_viewport`: two panels, `c.minimapElement()` has 2 `.canvas-minimap__panel` and 1 `.canvas-minimap__view`.
  - `minimap_colours_by_agent_status`: host `cardInfo` returns status `"running"` for `a`: `a`'s minimap rect has class `canvas-minimap__panel--running`.
  - `minimap_click_pans_to_that_point`: pointerdown at the minimap's centre (use the model to compute the expected world point); `c.view()` changes so the viewport centre equals that world point; zoom unchanged.
  - `minimap_hidden_when_disabled_and_in_fullscreen`: flag false: element has `display: none`; flag true plus `c.setFullscreen("a")`: hidden; `c.setFullscreen(null)`: visible again.
  - `toolbar_toggle_flips_the_setting`: click `.canvas__minimap-toggle`: `host.setMinimapEnabled` called with `false` then `true`.
  - `minimap_with_no_panels_renders_only_the_viewport`: empty workspace, no throw.
  - `dispose_clears_the_minimap_timer`: `vi.useFakeTimers()`, `c.dispose()`, advance 10 s, no throw and the element is gone.

- [ ] **Step 2: Run to verify failure**

Run: `npx vitest run src/canvas/WorkspaceCanvas.test.ts`
Expected: FAIL (new tests).

- [ ] **Step 3: Implement** `Minimap.ts`, the `WorkspaceCanvas` additions, the i18n row, and CSS (`.canvas-minimap`, `__panel`, `__view`, the three status modifiers, `.canvas__minimap-toggle` styled like `.canvas__zoom`, and `.canvas__minimap-toggle[aria-pressed="true"]` with the hover background to show it is on).

- [ ] **Step 4: Run to verify pass**

Run: `npx vitest run src/canvas src/i18n` (the i18n test checks all 13 languages), `npx tsc --noEmit`, then the full gate `bash scripts/test.sh` (or `pnpm test`).
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/canvas/Minimap.ts src/canvas/WorkspaceCanvas.ts src/canvas/WorkspaceCanvas.test.ts src/i18n/i18n.ts src/style.css
git commit -m "feat(canvas): minimap overlay with toolbar toggle"
```

---

### Task 6: Whole-plan review and hand-check

- [ ] **Step 1:** Run `npx vitest run`, `npx tsc --noEmit`, `cargo fmt --all`, `cargo clippy --workspace -- -D warnings`, `cargo test --no-default-features --lib -p ymux`, `cargo check --no-default-features --lib --tests -p ymux`. All must pass.
- [ ] **Step 2:** Hand-check in `pnpm tauri dev` (GUI is not covered by tests; note the dev app shares the live profile): drag a panel near another (snap + dashed guide), hold Alt (free drag), resize an edge, zoom out to 25% and in to 200% (threshold feels constant on screen), click and drag in the minimap, toggle it off and restart (stays off), enter fullscreen (minimap hidden). Record anything that feels wrong as a constant tweak (`SNAP_PX`, `GRID_PX`), which the spec allows.
- [ ] **Step 3:** Whole-plan review is a Claude `code-review` pass (not Codex), over the commits of Tasks 1-5, including whether the tests are proportionate. Fix its real findings, then hand the branch back for the controller to commit and merge.
