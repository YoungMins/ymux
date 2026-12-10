# Canvas Workspaces Implementation Plan (plan 2 of 3)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace every workspace's split/tab tree with a Figma-like canvas of freely placed panels (pan, zoom, move, resize, fullscreen), keeping existing layouts, remote features and the file dock working.

**Architecture:** Rust `Workspace` gains `panels` / `links` / `view` beside the untouched `root`; the frontend migrates `root` into panels once (it alone knows the workspace-area size) and from then on only `panels` drive rendering. A pure geometry/panel-list layer (`src/canvas/geometry.ts`, `panels.ts`, `migrate.ts`) carries every decision; `src/canvas/WorkspaceCanvas.ts` is the DOM half (absolutely positioned frames at `world * zoom + pan`, no CSS transforms, font-based terminal zoom that pins cols/rows). `WorkspaceManager` is cut over in one task, the old layout code deleted in the next.

**Tech Stack:** Rust (serde, toml 0.8), TypeScript (vanilla DOM, xterm.js 5 + `@xterm/addon-fit`), vitest (+ jsdom per file via `// @vitest-environment jsdom`).

**Spec:** `docs/superpowers/specs/2026-12-09-canvas-agent-links-design.md` (its "Calls settled after the builder check" section overrides earlier text). Binding: `CLAUDE.md` rules 2, 3, 6, 7, 8, 11, 14, 16.

**Precondition:** plan 1 (`2026-12-09-1-remove-office-view.md`) is merged: `src/office/` is gone, `followPointer` / `swallowNextClick` live in `src/ui/pointerDrag.ts`, menu detection in `src/terminal/menuDetect.ts`, `isOfficeFull()` / `officeLog` no longer exist in `main.ts` / `WorkspaceManager.ts`. Line numbers below are from before plan 1 and will have shifted; locate by function name.

**Out of scope (plan 3):** link UI, link router, event bus, `canvas_last_answer`. `AgentLink` is only stored and kept consistent here (a removed panel drops its links).

## Global Constraints

- World units are CSS px at zoom 1. Screen (canvas-local) = `world * zoom + pan` (`pan_x`/`pan_y` are screen px).
- Zoom range 25%–200% (`ZOOM_MIN = 0.25`, `ZOOM_MAX = 2`); Ctrl+wheel zooms around the cursor.
- Minimum panel size 240×120 world (`MIN_W = 240`, `MIN_H = 120`), enforced on user resize only — never by migration.
- Card threshold: a panel renders as a card when `baseFontPx * zoom < 6` (`CARD_FONT_PX = 6`). The live xterm stays mounted (hidden) under the card.
- Terminal zoom never resizes the PTY: cols/rows are pinned while zooming; a PTY resize happens only on resize-drag end or a base font change.
- No CSS `transform: scale` on any pane content.
- Native / embedded browser panes are live only at zoom exactly 1, not while panning, and only when their frame lies fully inside the workspace area; otherwise a placeholder card, and the OS child window is hidden.
- Migration: tree laid into the workspace host's size at migration time (fallback 1600×900 when the host measures 0); split ratios honoured; a `tabs` node's children side by side, split evenly along the node rect's longer side; `root` is never rewritten afterwards. No `CONFIG_VERSION` bump.
- Default `AgentLink.max_rounds` = 10, `enabled` = true.
- Fullscreen is runtime only (not persisted). Shown-again panes use `scheduleFit` per rule 14 (pinned-grid variant at zoom ≠ 1, Task 5).
- New placement: Ctrl+Shift+H = right of active panel, Ctrl+Shift+V = below, same size, `GAP = 16` world px, shifted past overlaps; everything without an anchor (Ctrl+Shift+T, launcher, remote, reopen) at the viewport centre, shifted to avoid overlap; fan-out grid starts at the viewport centre.
- No new dependency. All new user-visible strings through `t()` in 13 languages (rule 7).
- Every task leaves `npx tsc --noEmit`, `npx vitest run`, `cargo check --no-default-features --lib --tests -p ymux` and `cargo test --no-default-features --lib -p ymux` green.

## Review Focus

1. **Upgrade with an unmigrated config** — `main.rs` calls `sessions.retain_panes(...)` from `Workspace::panes()` at startup, before the frontend migrates anything; an upgrade must keep every agent session record (Task 1 test `panes_fall_back_to_root_until_panels_exist`).
2. **Non-finite geometry** — a NaN/Infinity zoom, pan or rect (bad math, hand-edited TOML) must never reach `save_config` (`JSON.stringify(NaN)` is `null`, serde rejects the whole save) and must load as defaults (Task 1 `canvas_view_sanitized_on_migrate`, Task 2 `normalizeView`/`sanitizePanel` tests).
3. **Zoom out and back in leaves cols/rows unchanged** — card → live or 50% → 100% must not drop a column via FitAddon's floor/scrollbar arithmetic (Task 5 `pinnedHostSize` round-trip test).
4. **A panel off-screen or under a card finishing its turn** — counts as not visible, so it raises `attention`, not `done` (Task 7 `isPanelShown` cases in Task 2).
5. **New panel lands off-screen** — Ctrl+Shift+H next to a full-viewport panel must pan the view so the new panel is visible (Task 2 `ensureVisible`, wired in Task 7).

---

## File Structure

| File | Responsibility |
|------|----------------|
| `src-tauri/src/config/model.rs` | `CanvasPanel`, `AgentLink`, `CanvasView`; `Workspace.{panels,links,view}`; pane enumeration over panels-or-root |
| `src/types.ts` | TS mirror of the three types + optional `Workspace` fields |
| `src/canvas/geometry.ts` | Pure: transforms, zoom-at, clamps, placement, card threshold, visibility, ensure-visible |
| `src/canvas/panels.ts` | Pure: panel list ops on a `Workspace` (lookup, mutate spec, add, remove + links, reading order) |
| `src/canvas/migrate.ts` | Pure: `LayoutNode` tree → panels |
| `src/canvas/panelMenu.ts` | Context-menu extension registry (plan 3 hook) |
| `src/canvas/WorkspaceCanvas.ts` | DOM: frames, header, drag/resize, pan, zoom, cards, fullscreen, toolbar, SVG overlay, public API |
| `src/terminal/pinnedGrid.ts` | Pure: invert FitAddon's formula (host size that keeps cols/rows) |
| `src/layout/Pane.ts` | + optional canvas hooks on the `Pane` interface |
| `src/workspace/WorkspaceManager.ts` | Cut over from tree to panels |
| deleted | `src/layout/{SplitContainer,PaneGroup,gutterSnap,tabs}.ts`, `src/workspace/zoom.ts`, their tests, most of `LayoutTree.ts` |

## Tasks

### Task 1: Rust canvas data model

**Files:**
- Modify: `src-tauri/src/config/model.rs` — `Workspace` (≈511-566), `Config::pin_pane_shells` (≈422-436), `Config::patch_cwds` (≈487-495), `Config::migrate` (≈499-508), tests module (≈924+), every `Workspace { … }` literal in tests (≈1033, 1653, 1986, 2360)
- Modify: `src-tauri/src/config/mod.rs:4` (re-export the three new types)
- Modify: `src-tauri/src/config/store.rs:309` (test literal)
- Unchanged but covered: `src-tauri/src/main.rs:195` and `src-tauri/src/activity/runtime.rs:125` keep calling `ws.panes()`

**Interfaces:**
- Produces (Rust):
  ```rust
  pub struct CanvasPanel { pub x: f64, pub y: f64, pub w: f64, pub h: f64, pub z: u32, pub spec: PaneSpec }
  pub struct AgentLink { pub id: Uuid, pub from: Uuid, pub to: Uuid,
                         #[serde(default = "default_max_rounds")] pub max_rounds: u32, // 10
                         #[serde(default = "default_true")] pub enabled: bool }
  #[serde(default)] pub struct CanvasView { pub pan_x: f64, pub pan_y: f64, pub zoom: f64 } // Default: 0, 0, 1.0
  // Workspace gains, all #[serde(default)]:
  pub panels: Vec<CanvasPanel>, pub links: Vec<AgentLink>, pub view: CanvasView,
  impl Workspace {
      pub fn panes(&self) -> Vec<&PaneSpec>;                       // panels' specs if non-empty, else root walk
      pub fn for_each_pane_mut(&mut self, visit: &mut dyn FnMut(&mut PaneSpec)); // same rule; never touches root once panels exist
  }
  impl CanvasView { pub fn sanitized(self) -> Self; }            // non-finite -> default, zoom clamped to [0.25, 2.0]
  ```
  `spec` is the last field of `CanvasPanel` so TOML writes the scalars before the `[workspaces.panels.spec]` sub-table. `CanvasPanel` is not inside a tagged enum, so `PaneSpec`'s `Option` fields round-trip (rule 3 does not apply). `root` stays a required field with its current type and is never written by Rust code paths that touch panels. `Workspace::empty` keeps `panels` empty (the frontend migrates its single root pane into a panel that fills the area).

- [ ] **Step 1: Write the failing tests** (in `model.rs` tests module)

```rust
#[test] fn canvas_fields_toml_roundtrip() {
    // one workspace, 2 panels (one editor with file_path + a terminal with cwd Some(..)),
    // one AgentLink { max_rounds: 3, enabled: false }, view { pan_x: -120.5, pan_y: 40.0, zoom: 0.5 }
    // toml::to_string_pretty -> from_str
    assert_eq!(back.workspaces[0].panels.len(), 2);
    assert_eq!(back.workspaces[0].panels[1].spec.file_path, "C:\\a\\b.md");
    assert_eq!(back.workspaces[0].panels[0].spec.cwd.as_deref(), Some("/srv/x"));
    assert_eq!((p.x, p.y, p.w, p.h, p.z), (10.0, 20.0, 800.0, 500.0, 2));
    assert_eq!(back.workspaces[0].links[0].max_rounds, 3);
    assert!(!back.workspaces[0].links[0].enabled);
    assert_eq!(back.workspaces[0].view.zoom, 0.5);
}
#[test] fn legacy_workspace_without_canvas_fields_loads() {
    // the existing "version = 11 … [workspaces.root] kind = \"pane\"" fixture string
    assert!(cfg.workspaces[0].panels.is_empty() && cfg.workspaces[0].links.is_empty());
    assert_eq!(cfg.workspaces[0].view.zoom, 1.0);
}
#[test] fn agent_link_defaults() {
    // [[workspaces.links]] with only id/from/to
    assert_eq!(l.max_rounds, 10); assert!(l.enabled);
}
#[test] fn panes_fall_back_to_root_until_panels_exist() {
    // root = Split(a, b), panels empty -> ids [a, b]; then panels = [c] -> ids [c] only
}
#[test] fn patch_cwds_and_pin_shells_touch_panels_not_root() {
    // panels non-empty: patch_cwds writes panel spec cwd; root pane's cwd unchanged;
    // pin_pane_shells pins panel spec shell "" -> first shell; root pane shell stays ""
}
#[test] fn merge_layouts_carries_canvas_fields() {
    // incoming has panels/links/view; after merge_layouts_from they equal incoming's
}
#[test] fn canvas_view_sanitized_on_migrate() {
    // view { pan_x: f64::NAN, pan_y: f64::INFINITY, zoom: 9.0 } -> migrate() -> (0.0, 0.0, 2.0)
    // view.zoom 0.0 -> 0.25; panel w NaN is NOT Rust's job (frontend sanitizes), assert unchanged
}
```

- [ ] **Step 2: Run to verify they fail**

Run: `cargo test --no-default-features --lib -p ymux config::model::tests::canvas`
Expected: FAIL to compile (`CanvasPanel` not found).

- [ ] **Step 3: Implement** the types and `Workspace` fields above; route `panes()`, `pin_pane_shells`, `patch_cwds` through the panels-or-root rule; in `Config::migrate` apply `ws.view = ws.view.sanitized()` for every workspace on every load (outside the version check). Update all `Workspace { … }` literals with `panels: vec![], links: vec![], view: CanvasView::default()`. No change to `merge_layouts_from` (it already replaces `workspaces` wholesale; the test pins it).

- [ ] **Step 4: Run tests**

Run: `cargo test --no-default-features --lib -p ymux config::` then `cargo check --no-default-features --lib --tests -p ymux` and `cargo clippy --workspace -- -D warnings`
Expected: PASS, no warnings.

- [ ] **Step 5: Commit**

```bash
git add src-tauri/src/config
git commit -m "config: canvas panels, agent links and view per workspace"
```

---

### Task 2: TS mirror + pure canvas model

**Files:**
- Modify: `src/types.ts` (`Workspace` ≈87-100; add the three interfaces next to it)
- Create: `src/canvas/geometry.ts`, `src/canvas/geometry.test.ts`
- Create: `src/canvas/panels.ts`, `src/canvas/panels.test.ts`

**Interfaces:**
- Consumes: Task 1's serde shape.
- Produces (`src/types.ts`):
  ```ts
  export interface CanvasPanel { x: number; y: number; w: number; h: number; z: number; spec: PaneSpec }
  export interface AgentLink { id: Uuid; from: Uuid; to: Uuid; max_rounds: number; enabled: boolean }
  export interface CanvasView { pan_x: number; pan_y: number; zoom: number }
  // Workspace: + panels?: CanvasPanel[]; links?: AgentLink[]; view?: CanvasView  (root stays required)
  ```
- Produces (`src/canvas/geometry.ts`):
  ```ts
  export const ZOOM_MIN = 0.25, ZOOM_MAX = 2, MIN_W = 240, MIN_H = 120, CARD_FONT_PX = 6, GAP = 16;
  export const FALLBACK_AREA: Size = { w: 1600, h: 900 };
  export const DEFAULT_PANEL: Size = { w: 800, h: 500 };
  export interface Point { x: number; y: number }  export interface Size { w: number; h: number }
  export interface Rect { x: number; y: number; w: number; h: number }
  export type Edge = "n" | "s" | "e" | "w" | "ne" | "nw" | "se" | "sw";
  export function normalizeView(v: Partial<CanvasView> | undefined | null): CanvasView;
  export function sanitizeRect(r: Rect, fallback: Rect): Rect;          // any non-finite field -> fallback's
  export function worldToScreen(v: CanvasView, p: Point): Point;
  export function screenToWorld(v: CanvasView, p: Point): Point;
  export function rectToScreen(v: CanvasView, r: Rect): Rect;
  export function zoomAt(v: CanvasView, anchor: Point, nextZoom: number): CanvasView; // anchor is screen px; world point under it stays put
  export function panBy(v: CanvasView, dx: number, dy: number): CanvasView;
  export function resizeRect(r: Rect, edge: Edge, dx: number, dy: number): Rect;      // world deltas; clamps to MIN_W/MIN_H, opposite edge fixed
  export function overlaps(a: Rect, b: Rect): boolean;                                // open intervals: touching is not overlapping
  export function placeBeside(anchor: Rect, side: "right" | "below", others: readonly Rect[]): Rect;
  export function placeAtCenter(center: Point, size: Size, others: readonly Rect[]): Rect;
  export function viewportCenterWorld(v: CanvasView, area: Size): Point;
  export function isCard(baseFontPx: number, zoom: number): boolean;                  // baseFontPx * zoom < CARD_FONT_PX
  export function intersectsArea(v: CanvasView, r: Rect, area: Size): boolean;
  export function insideArea(v: CanvasView, r: Rect, area: Size): boolean;            // fully inside (native browser rule)
  export function isPanelShown(o: { v: CanvasView; r: Rect; area: Size; baseFontPx: number; fullscreenId: Uuid | null; id: Uuid }): boolean;
  export function ensureVisible(v: CanvasView, r: Rect, area: Size): CanvasView;     // minimal pan so r is inside area (top-left wins if larger)
  export function gridRects(n: number, center: Point, cell: Size): Rect[];           // fan-out grid
  ```
  Placement algorithm (not determined by the signatures): `placeBeside` starts at `anchor.x + anchor.w + GAP` (right) or `anchor.y + anchor.h + GAP` (below) with the anchor's size and the other coordinate equal to the anchor's; while the candidate overlaps any of `others`, move it past that rect's far edge + `GAP` along the same axis (at most 64 steps). `placeAtCenter` centres the rect on `center`, then while overlapping steps by (+32, +32) (at most 64 steps). `gridRects`: `cols = n <= 2 ? n : ceil(sqrt(n))`, `rows = ceil(n / cols)`, cells separated by `GAP`, the whole grid centred on `center`, filled row by row.
  `isPanelShown` = (`fullscreenId === null || fullscreenId === id`) && (fullscreen || `intersectsArea`) && !`isCard(baseFontPx, v.zoom)`. A fullscreen panel is shown regardless of pan.
- Produces (`src/canvas/panels.ts`):
  ```ts
  export function panelList(ws: Workspace): CanvasPanel[];               // ws.panels ?? []
  export function panelSpecs(ws: Workspace): PaneSpec[];                 // panels' specs in array order; root walk (LayoutTree.panes) when panels empty
  export function findPanel(ws: Workspace, id: Uuid): CanvasPanel | null;
  export function findPanelSpec(ws: Workspace, id: Uuid): PaneSpec | null;   // same fallback as panelSpecs
  export function mutatePanelSpec(ws: Workspace, id: Uuid, patch: (s: PaneSpec) => void): boolean; // patches panel.spec in place (no field copy)
  export function addPanel(ws: Workspace, spec: PaneSpec, rect: Rect): CanvasPanel;    // z = max + 1
  export function removePanel(ws: Workspace, id: Uuid): boolean;          // also drops links with from === id || to === id
  export function raisePanel(ws: Workspace, id: Uuid): boolean;           // z = max + 1 unless already top
  export function setPanelRect(ws: Workspace, id: Uuid, r: Rect): boolean;  // sanitizeRect against current
  export function swapPanelRects(ws: Workspace, a: Uuid, b: Uuid): boolean;
  export function readingOrder(ws: Workspace): PaneSpec[];               // sort by y, then x, then array index
  export function worktreePathsOf(ws: Workspace): string[];
  export function sanitizePanels(ws: Workspace): boolean;                 // non-finite rect fields -> DEFAULT_PANEL at 0,0; z non-integer -> index+1; returns changed
  ```

- [ ] **Step 1: Write the failing tests**

`src/canvas/geometry.test.ts`:
```ts
it("worldToScreen/screenToWorld are inverse", () => { const v = { pan_x: 30, pan_y: -10, zoom: 0.5 };
  expect(screenToWorld(v, worldToScreen(v, { x: 100, y: 40 }))).toEqual({ x: 100, y: 40 });
  expect(worldToScreen(v, { x: 100, y: 40 })).toEqual({ x: 80, y: 10 }); });
it("zoomAt keeps the world point under the anchor", () => { const v0 = { pan_x: 0, pan_y: 0, zoom: 1 };
  const v1 = zoomAt(v0, { x: 200, y: 100 }, 2);
  expect(screenToWorld(v1, { x: 200, y: 100 })).toEqual(screenToWorld(v0, { x: 200, y: 100 })); });
it("zoomAt clamps to 0.25..2", () => { expect(zoomAt(v0, p, 9).zoom).toBe(2); expect(zoomAt(v0, p, 0.01).zoom).toBe(0.25); });
it("normalizeView replaces non-finite and clamps", () => {
  expect(normalizeView({ pan_x: NaN, pan_y: Infinity, zoom: 0 })).toEqual({ pan_x: 0, pan_y: 0, zoom: 0.25 });
  expect(normalizeView(undefined)).toEqual({ pan_x: 0, pan_y: 0, zoom: 1 }); });
it("resizeRect enforces 240x120 and keeps the opposite edge", () => {
  expect(resizeRect({ x: 0, y: 0, w: 300, h: 200 }, "w", 200, 0)).toEqual({ x: 60, y: 0, w: 240, h: 200 });
  expect(resizeRect({ x: 0, y: 0, w: 300, h: 200 }, "se", -500, -500)).toEqual({ x: 0, y: 0, w: 240, h: 120 }); });
it("placeBeside right of anchor, past an overlapping panel", () => {
  const a = { x: 0, y: 0, w: 400, h: 300 };
  expect(placeBeside(a, "right", [a])).toEqual({ x: 416, y: 0, w: 400, h: 300 });
  expect(placeBeside(a, "right", [a, { x: 500, y: 0, w: 200, h: 200 }])).toEqual({ x: 716, y: 0, w: 400, h: 300 });
  expect(placeBeside(a, "below", [a]).y).toBe(316); });
it("placeAtCenter centres, then cascades past overlaps", () => {
  expect(placeAtCenter({ x: 500, y: 400 }, { w: 200, h: 100 }, [])).toEqual({ x: 400, y: 350, w: 200, h: 100 });
  expect(placeAtCenter({ x: 500, y: 400 }, { w: 200, h: 100 }, [{ x: 400, y: 350, w: 200, h: 100 }])).not.toEqual({ x: 400, y: 350, w: 200, h: 100 }); });
it("isCard below 6px effective font", () => { expect(isCard(14, 0.42)).toBe(true); expect(isCard(14, 0.43)).toBe(false); });
it("isPanelShown: off-screen, carded and non-fullscreen panels are not shown", () => { /* 4 cases: on-screen true; pan far away false; zoom 0.25 false; other panel fullscreen false */ });
it("ensureVisible pans the minimum to show a rect right of the area", () => {
  const v = ensureVisible({ pan_x: 0, pan_y: 0, zoom: 1 }, { x: 1616, y: 0, w: 800, h: 500 }, { w: 1600, h: 900 });
  expect(v.pan_x).toBe(-816); expect(v.pan_y).toBe(0); });
it("gridRects: 4 -> 2x2 centred", () => { const r = gridRects(4, { x: 0, y: 0 }, { w: 100, h: 50 });
  expect(r[0]).toEqual({ x: -108, y: -58, w: 100, h: 50 }); expect(r[3]).toEqual({ x: 8, y: 8, w: 100, h: 50 }); });
```

`src/canvas/panels.test.ts`:
```ts
it("panelSpecs falls back to the root tree only while panels is empty", ...);   // split(a,b) root, no panels -> [a,b]; panels [c] -> [c]
it("mutatePanelSpec keeps every PaneSpec field", ...);                          // spec with all 13 fields; patch title; deep-equal except title
it("removePanel drops links touching it", ...);                                 // links a->b, b->c, c->a; remove b -> [c->a]
it("addPanel and raisePanel put the panel on top", ...);                        // z max+1; raise of top is a no-op returning false
it("readingOrder is rows then columns", ...);                                   // panels at (500,0),(0,0),(0,400) -> ids [(0,0),(500,0),(0,400)]
it("sanitizePanels repairs NaN geometry", ...);                                 // { x: NaN, w: Infinity } -> finite, changed === true
it("JSON round-trip of a workspace keeps panels, links, view and root", ...);   // the save_config payload
```

- [ ] **Step 2: Run to verify they fail**

Run: `npx vitest run src/canvas`
Expected: FAIL (modules not found).

- [ ] **Step 3: Implement** `src/types.ts` additions, `geometry.ts`, `panels.ts` per the Interfaces block. `panelSpecs`' fallback imports `panes` from `../layout/LayoutTree` (kept by Task 8).

- [ ] **Step 4: Run tests**

Run: `npx vitest run src/canvas && npx tsc --noEmit`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/types.ts src/canvas
git commit -m "canvas: pure geometry and panel-list model"
```

---

### Task 3: Tree → panels migration

**Files:**
- Create: `src/canvas/migrate.ts`, `src/canvas/migrate.test.ts`

**Interfaces:**
- Consumes: `nodeToSpec`, `panes` from `src/layout/LayoutTree.ts`; `normalizeView`, `FALLBACK_AREA`, `Size`, `Rect` from Task 2.
- Produces:
  ```ts
  export function treeToPanels(root: LayoutNode, area: Size): CanvasPanel[];
  export function migrateWorkspace(ws: Workspace, area: Size): boolean; // panels empty && root has panes -> panels = treeToPanels(root, area), view = { 0, 0, 1 }; root untouched; true when migrated
  export function measureArea(el: HTMLElement | null): Size;           // el.clientWidth/Height, FALLBACK_AREA when either is 0 or el is null
  ```
  Layout rule: start with rect `{0, 0, area.w, area.h}`. `split` with `direction: "horizontal"` = side by side (`a` gets `w * ratio`), `"vertical"` = stacked (`a` gets `h * ratio`); ratio clamped to [0.05, 0.95]. `tabs`: children laid side by side along the rect's longer side, evenly. `z` = 1, 2, … in depth-first order; array order = depth-first order. Every spec is built with `nodeToSpec` (all PaneSpec fields, rule 2). No minimum-size clamp.

- [ ] **Step 1: Write the failing tests** (`src/canvas/migrate.test.ts`)

```ts
it("split ratios become rects in the area", () => {
  // split(horizontal, 0.25, a, split(vertical, 0.5, b, c)) in {w:1600,h:900}
  expect(rects).toEqual([{x:0,y:0,w:400,h:900},{x:400,y:0,w:1200,h:450},{x:400,y:450,w:1200,h:450}]);
  expect(panels.map(p => p.z)).toEqual([1, 2, 3]);
});
it("tab children sit side by side along the longer side", () => {
  // tabs [a,b,c] in {w:1200,h:900} -> widths 400 each; in {w:600,h:1500} -> heights 500 each
});
it("every PaneSpec field survives migration", () => {
  // pane node with title, cwd, startup_cmd, env, pane_kind "editor", url, hotkeys, bg_color,
  // worktree_path, file_path, account set -> panels[0].spec deep-equals nodeToSpec(node)
});
it("migrateWorkspace runs once and never rewrites root", () => {
  const before = JSON.stringify(ws.root);
  expect(migrateWorkspace(ws, area)).toBe(true);
  expect(migrateWorkspace(ws, area)).toBe(false);
  expect(JSON.stringify(ws.root)).toBe(before);
});
it("measureArea falls back to 1600x900 for a hidden (0x0) element", () => {
  expect(measureArea(null)).toEqual({ w: 1600, h: 900 });
});
it("ratio outside 0.05..0.95 is clamped", () => { /* ratio 0 -> a gets 5% */ });
```

- [ ] **Step 2: Run to verify it fails**

Run: `npx vitest run src/canvas/migrate.test.ts`
Expected: FAIL (module not found).

- [ ] **Step 3: Implement** `src/canvas/migrate.ts` per the Interfaces block (recursive layout; no DOM except `measureArea`).

- [ ] **Step 4: Run tests**

Run: `npx vitest run src/canvas && npx tsc --noEmit`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/canvas/migrate.ts src/canvas/migrate.test.ts
git commit -m "canvas: migrate split/tab trees into panels"
```

---

### Task 4: Pure consumers read the panel list

**Files:**
- Modify: `src/workspace/agentTree.ts` (`TabRow` ≈40-46, `PaneRow.tabs` ≈48-59, `buildAgentTree` ≈156-200, `workspaceIdOfPane` ≈203-209; drop `paneGroups`/`findPane`/`tabLabel` imports)
- Modify: `src/workspace/agentTree.test.ts` (fixtures at ≈27, 179, 206 → `panels`)
- Modify: `src/workspace/WorkspacePanel.ts` (`TabRow` import ≈40, `tabRow()` ≈916, the `for (const tab of pane.tabs)` loop ≈1055: delete)
- Modify: `src/remote/remoteModel.ts` (`RemoteListInput.workspaces` ≈24, `buildPaneList` loop ≈116; drop `LayoutTree`/`LayoutNode` imports)
- Modify: `src/remote/remote.test.ts` (≈40-42 fixture)
- Modify: `src/accounts/accountModel.ts` (`clearAccountRefs` ≈128-143), `src/accounts/accountModel.test.ts` (≈69-77)
- Modify: `src/workspace/WorkspaceManager.ts` `remoteHost()` `inputOf` (≈2951-2953): `root: ws.root` → `panes: panelSpecs(ws)`
- No change (verified: they never walk the layout): `src/workspace/inbox.ts`, `src/workspace/sections.ts`, `src/diff/targetPick.ts`

**Interfaces:**
- Consumes: `panelSpecs`, `findPanelSpec`, `mutatePanelSpec` (Task 2). While `panels` is empty these fall back to the root tree, so this task works before the manager is cut over. `mutatePanelSpec` gains that fallback here (`findAndMutatePane(ws.root, …)` when `panels` is empty); Task 9 removes it.
- Produces:
  ```ts
  // agentTree.ts: TabRow deleted
  export interface PaneRow { paneId: Uuid; label: string; status: PaneStatus; agents: AgentRow[] }
  // remoteModel.ts
  export interface RemoteListInput { workspaces: readonly { label: string; panes: readonly PaneSpec[] }[]; /* rest unchanged */ }
  ```

- [ ] **Step 1: Update the tests first**

```ts
// agentTree.test.ts
it("one row per panel, in panel order, agents attached", () => {
  // ws.panels = [p(a), p(b)] -> tree[0].panes.map(r => r.paneId) toEqual [a, b]; no `tabs` key on rows
});
it("workspaceIdOfPane finds a pane in panels", () => { expect(workspaceIdOfPane(wss, b)).toBe(2); });
// remote.test.ts: workspaces: [{ label: "1: build", panes: [specA, specB, browserSpec] }]
//   -> existing assertions unchanged (browser pane still skipped)
// accountModel.test.ts: clearAccountRefs on panels: account "a" cleared on the matching panel spec only
```

- [ ] **Step 2: Run to verify they fail**

Run: `npx vitest run src/workspace/agentTree.test.ts src/remote/remote.test.ts src/accounts/accountModel.test.ts`
Expected: FAIL (type errors / old shape).

- [ ] **Step 3: Implement** the three model changes, the `WorkspacePanel` tab-row deletion and the `inputOf` one-liner.

- [ ] **Step 4: Run tests**

Run: `npx vitest run && npx tsc --noEmit`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/workspace/agentTree.ts src/workspace/agentTree.test.ts src/workspace/WorkspacePanel.ts src/remote src/accounts src/canvas/panels.ts src/workspace/WorkspaceManager.ts
git commit -m "agent tree, remote list and accounts read the panel list"
```

---

### Task 5: Pane hooks for canvas zoom

**Files:**
- Create: `src/terminal/pinnedGrid.ts`, `src/terminal/pinnedGrid.test.ts`
- Modify: `src/layout/Pane.ts` (`Pane` interface)
- Modify: `src/terminal/TerminalPane.ts` (`setFontSize` ≈1457, `scheduleFit` ≈1627; new methods beside them)
- Modify: `src/editor/EditorPane.ts` (`setFontSize` ≈467)
- Modify: `src/browser/NativeBrowserPane.ts` (`onPopupBlur` ≈232, `reposition` ≈374), `src/browser/EmbeddedBrowserPane.ts` (`syncBounds` ≈172, `onPopupBlur` ≈181)

**Interfaces:**
- Produces (`src/terminal/pinnedGrid.ts`):
  ```ts
  export interface CellMetrics { cellW: number; cellH: number; padH: number; padV: number; scrollbar: number }
  export function proposeGrid(hostW: number, hostH: number, m: CellMetrics): { cols: number; rows: number };
  // exact mirror of @xterm/addon-fit FitAddon.proposeDimensions: parseInt-truncated host size,
  // cols = max(2, floor((hostW - padH - scrollbar) / cellW)), rows = max(1, floor((hostH - padV) / cellH))
  export function pinnedHostSize(cols: number, rows: number, m: CellMetrics): { w: number; h: number };
  // smallest integer host size whose proposeGrid is exactly {cols, rows}:
  // w = ceil(cols * cellW) + padH + scrollbar, h = ceil(rows * cellH) + padV
  ```
- Produces (`Pane` interface, all optional except the widened `scheduleFit`):
  ```ts
  scheduleFit(opts?: { pinGrid?: boolean }): void;   // pinGrid: skip fit.fit(), still resync the viewport scroll + settle deferred restore (rule 14 without a PTY resize)
  setCanvasZoom?(zoom: number): { width: number; height: number } | null;
  // TerminalPane: font = base * zoom, NO refit; returns the pane element's box that shows the current cols/rows
  //   = pinnedHostSize(cols, rows, metrics) + the pane's own chrome (element box minus termHost box), CSS px.
  // EditorPane: editor font = base * zoom; returns null (canvas uses world * zoom).
  setCanvasLive?(live: boolean): void;
  // Native/Embedded browser: false hides the OS child window (same IPC as the popup blur), true shows it
  // and forces one bounds sync. Hidden while EITHER the popup blur OR the canvas says so.
  ```
  `TerminalPane.setFontSize(px)` now sets the base font and applies `px * canvasZoom`, then a real `scheduleFit()` (PTY resize, as today). Cell metrics come from the same private fields FitAddon reads (`_core._renderService.dimensions.css.cell`, `_core.viewport.scrollBarWidth`, the xterm element's computed padding), wrapped in one private `readCellMetrics(): CellMetrics | null`; when it returns null, `setCanvasZoom` returns null too.

- [ ] **Step 1: Write the failing test** (`src/terminal/pinnedGrid.test.ts`)

```ts
it("pinnedHostSize round-trips through proposeGrid", () => {
  for (const cellW of [5.4, 6.02, 7.8, 9.63, 13.2]) for (const cellH of [11.5, 14.04, 17, 19.25])
  for (const scrollbar of [0, 14]) for (const cols of [2, 80, 133, 300]) for (const rows of [1, 24, 61]) {
    const m = { cellW, cellH, padH: 2, padV: 0, scrollbar };
    const s = pinnedHostSize(cols, rows, m);
    expect(proposeGrid(s.w, s.h, m)).toEqual({ cols, rows });
    expect(proposeGrid(s.w - 1, s.h - 1, m)).not.toEqual({ cols, rows }); // smallest
  }
});
it("proposeGrid honours the FitAddon minimums", () => {
  expect(proposeGrid(0, 0, { cellW: 8, cellH: 16, padH: 0, padV: 0, scrollbar: 14 })).toEqual({ cols: 2, rows: 1 });
});
```

(The "smallest" assertion is skipped when `cols === 2 && rows === 1`, where the minimums clamp both.)

- [ ] **Step 2: Run to verify it fails**

Run: `npx vitest run src/terminal/pinnedGrid.test.ts`
Expected: FAIL (module not found).

- [ ] **Step 3: Implement** `pinnedGrid.ts`, the `Pane` interface additions, `TerminalPane.setCanvasZoom` / `scheduleFit(opts)` / `setFontSize` change, `EditorPane.setCanvasZoom`, and `setCanvasLive` on both browser panes. No caller passes these yet.

- [ ] **Step 4: Run tests**

Run: `npx vitest run && npx tsc --noEmit`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/terminal/pinnedGrid.ts src/terminal/pinnedGrid.test.ts src/layout/Pane.ts src/terminal/TerminalPane.ts src/editor/EditorPane.ts src/browser
git commit -m "panes: font-based canvas zoom hooks with pinned terminal grid"
```

---

### Task 6: `WorkspaceCanvas` DOM renderer + panel menu registry

**Files:**
- Create: `src/canvas/WorkspaceCanvas.ts`, `src/canvas/WorkspaceCanvas.test.ts` (`// @vitest-environment jsdom`)
- Create: `src/canvas/panelMenu.ts`, `src/canvas/panelMenu.test.ts`
- Modify: `src/style.css` (new `.canvas*` block next to the old `.split` rules ≈130; theme vars only)

**Interfaces:**
- Consumes: Task 2 geometry/panels, Task 5 `Pane` hooks, `followPointer` / `swallowNextClick` from `src/ui/pointerDrag.ts` (plan 1), `ContextMenuEntry` from `src/menu/ContextMenu.ts`.
- Produces (`src/canvas/panelMenu.ts`) — **plan 3 hook**:
  ```ts
  export type PanelMenuProvider = (paneId: Uuid) => ContextMenuEntry[];
  export function registerPanelMenu(provider: PanelMenuProvider): () => void;   // returns unregister
  export function panelMenuEntries(paneId: Uuid): ContextMenuEntry[];           // providers in registration order; each non-empty group preceded by "separator"
  ```
- Produces (`src/canvas/WorkspaceCanvas.ts`) — the canvas API **plan 3 builds on**:
  ```ts
  export interface CanvasHost {
    paneOf(id: Uuid): Pane | undefined;
    titleOf(id: Uuid): string;
    cardInfo(id: Uuid): { kind: string; status: string; cwd: string };
    baseFontPx(): number;
    persist(): void;                                   // debounced save by the manager
    onFocusPanel(id: Uuid): void;
    onClosePanel(id: Uuid): void;
    onToggleFullscreen(id: Uuid): void;
    onPanelContextMenu(id: Uuid, ev: MouseEvent): void;
  }
  export class WorkspaceCanvas {
    constructor(container: HTMLElement, ws: Workspace, host: CanvasHost);
    readonly element: HTMLElement;          // .canvas (fills the workspace container, overflow hidden)
    readonly overlay: SVGSVGElement;        // .canvas__overlay: canvas-local screen coords, above the background, below frames; pointer-events none (children may opt in)
    readonly toolbar: HTMLElement;          // .canvas__toolbar: zoom % button (click = resetZoom); plan 3 appends its controls
    sync(): void;                           // reconcile frames with ws.panels; creates/removes frames; never re-parents an existing pane element
    refreshTitles(): void;
    view(): CanvasView;
    setView(v: CanvasView): void;           // normalizeView, relayout, emit view change, host.persist()
    zoomTo(zoom: number, anchor?: Point): void;   // anchor default = area centre
    resetZoom(): void;
    areaSize(): Size;                       // element box; FALLBACK_AREA while hidden
    worldToScreen(p: Point): Point;
    screenToWorld(p: Point): Point;
    panelFrame(id: Uuid): HTMLElement | null;      // .canvas-panel (NOT pane.element); plan 3 attaches its connector handle here
    panelRect(id: Uuid): Rect | null;              // canvas-local screen rect as drawn (pinned terminal boxes included)
    hitTestPanel(clientX: number, clientY: number): Uuid | null;  // topmost (z) frame under the point, by rect math (works in jsdom)
    viewportCenterWorld(): Point;
    ensureVisible(id: Uuid): void;
    fullscreenId(): Uuid | null;
    setFullscreen(id: Uuid | null): void;
    isPanning(): boolean;
    onViewChange(cb: (v: CanvasView) => void): () => void;     // pan/zoom, every frame of a gesture
    onGeometryChange(cb: () => void): () => void;             // move, resize, add, remove, raise, fullscreen, panel box change
    dispose(): void;
  }
  ```
  Behaviour the signatures do not determine:
  - Frame DOM: `.canvas-panel[data-panel-id]` = `.canvas-panel__bar` (title text, `⤢` button `.canvas-panel__full` → `host.onToggleFullscreen`, `×` → `host.onClosePanel`; right-click → `host.onPanelContextMenu`) + `.canvas-panel__body` (holds `pane.element`, which keeps its own chrome) + `.canvas-panel__card` + 8 `.canvas-panel__handle--{n,s,e,w,ne,nw,se,sw}`. Frame `z-index` = panel `z`.
  - Pointerdown anywhere in a frame (capture) → `raisePanel` + `host.onFocusPanel`. Bar drag (not on its buttons) moves the panel (world delta = screen delta / zoom); handle drag resizes via `resizeRect`. On drag end: `setPanelRect`, `host.persist()`, and after a resize `pane.scheduleFit()` (real fit; box = rect × zoom). `swallowNextClick()` after a drag that moved.
  - Pan: pointerdown on the background (target is `element` or `overlay`), middle button anywhere (capture), or left button while Space is held — Space arms only when focus is not inside a `.pane`, an `input`, a `textarea` or a `[contenteditable]` (a focused terminal must keep typing spaces). `isPanning()` true for the gesture.
  - Zoom: `wheel` listener on `element`, `{ capture: true, passive: false }`; when `ctrlKey || metaKey`: `preventDefault()` + `stopPropagation()` (else WebView2 zooms the page / xterm scrolls), `zoomAt(view, pointer, zoom * Math.exp(-deltaY * 0.0015))`.
  - Relayout per panel: frame position = `rectToScreen`. Terminal with `setCanvasZoom`: frame size = returned box + bar height (no fit). Other panes: frame size = rect × zoom, `setCanvasZoom?.(zoom)` for its font. When the zoom is exactly 1 and a terminal box was returned, refresh the panel's world `w`/`h` from it (settled call "w/h refreshed from the box at zoom 1").
  - Card: `isCard(host.baseFontPx(), zoom)` → frame class `canvas-panel--card`, body `visibility: hidden` (pane stays mounted and sized), card shows `titleOf` + `cardInfo`. Card → live: `pane.scheduleFit({ pinGrid: zoom !== 1 })`.
  - Native/embedded browser (`setCanvasLive` present): live iff `zoom === 1 && !isPanning() && !card && (fullscreen === id || (fullscreen === null && insideArea(...)))`; otherwise frame class `canvas-panel--paused` with a placeholder text `t("canvas.browserPaused")`. Re-evaluated on gesture end (150 ms after the last wheel event) and on every geometry change.
  - Fullscreen: frame class `canvas-panel--fullscreen` (inset 0 of the canvas, above all), other frames `visibility: hidden`; the fullscreen terminal gets base font (`setCanvasZoom(1)`) and a real `scheduleFit()`. Leaving: frames visible again, the panel's terminal back to `setCanvasZoom(view.zoom)` and a real `scheduleFit()` of box = rect × zoom; every other shown terminal `scheduleFit({ pinGrid: zoom !== 1 })` (rule 14). Not persisted.

- [ ] **Step 1: Write the failing tests**

`src/canvas/panelMenu.test.ts`:
```ts
it("entries come from providers in order, separated, empty groups skipped", () => {
  const off1 = registerPanelMenu(() => [{ label: "A", onSelect() {} }]);
  registerPanelMenu(() => []);
  registerPanelMenu((id) => [{ label: id, onSelect() {} }]);
  expect(panelMenuEntries("p1").map(e => typeof e === "string" ? e : (e as any).label)).toEqual(["separator", "A", "separator", "p1"]);
  off1(); expect(panelMenuEntries("p1")).toHaveLength(2);
});
```

`src/canvas/WorkspaceCanvas.test.ts` (fake panes: a `div` element, `scheduleFit` spy, terminal fake `setCanvasZoom` → `{ width: 500, height: 300 }`, browser fake `setCanvasLive` spy; fake host with `baseFontPx: () => 14`):
```ts
it("sync creates one frame per panel at world*zoom+pan", ...);          // panel {x:100,y:50,w:400,h:200}, view {pan_x:10,pan_y:0,zoom:0.5} -> left 60px, top 25px
it("sync after removePanel drops the frame and keeps the others' pane elements in place", ...); // same parentElement object before/after
it("zoom 0.5 pins the terminal box and never fits", ...);              // setCanvasZoom(0.5) called; frame height = 300 + bar; scheduleFit not called
it("zoom 0.25 shows a card while the pane element stays mounted", ...); // class canvas-panel--card; pane.element.isConnected
it("ctrl+wheel zooms around the pointer and prevents default", ...);    // dispatch WheelEvent ctrlKey deltaY -100 -> zoom > 1, defaultPrevented
it("plain wheel does nothing to the view", ...);
it("fullscreen hides the others and refits on exit", ...);              // setFullscreen(a): b frame visibility hidden; setFullscreen(null): a.scheduleFit called with no pinGrid
it("native browser is live only at 100% and fully inside the area", ...); // zoom 0.5 -> setCanvasLive(false); zoom 1 -> true; panel moved half outside -> false
it("hitTestPanel picks the highest z", ...);
it("onViewChange / onGeometryChange fire and unsubscribe", ...);
it("NaN from a view change never reaches the workspace", ...);         // setView({pan_x: NaN, ...}) -> ws.view finite
```

- [ ] **Step 2: Run to verify they fail**

Run: `npx vitest run src/canvas`
Expected: FAIL (modules not found).

- [ ] **Step 3: Implement** `panelMenu.ts`, `WorkspaceCanvas.ts` and the `.canvas*` CSS (frame border/shadow, bar 22 px, handles 8 px hit area, card, paused placeholder, dotted background via a CSS `radial-gradient` whose `background-size`/`background-position` follow zoom/pan through CSS variables `--canvas-zoom`, `--canvas-pan-x`, `--canvas-pan-y`). Not mounted by anything yet.

- [ ] **Step 4: Run tests**

Run: `npx vitest run src/canvas && npx tsc --noEmit`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/canvas src/style.css
git commit -m "canvas: WorkspaceCanvas renderer and panel menu registry"
```

---

### Task 7: Cut `WorkspaceManager` over to the canvas

One reviewable unit: after it, nothing renders through `SplitContainer` / `PaneGroup` and no code mutates `ws.root`. The old modules stay on disk (unused) until Task 9.

**Files:**
- Modify: `src/workspace/WorkspaceManager.ts` (every `ws.root` / `LayoutTree` / `tabs` / `PaneGroup` / `SplitContainer` / `zoom` use; ≈80 sites, list below)
- Modify: `src/fanout/layout.ts`, `src/fanout/layout.test.ts` (rewrite)
- Modify: `src/workspace/broadcast.ts` (doc comments only: "group"/"tab" → "fullscreen panel")
- Modify: `src/main.ts` (Ctrl+Shift+T call ≈220, delete the Ctrl+Shift+`[`/`]` blocks ≈227-236, Ctrl+Shift+Z call ≈268)
- Modify: `src/palette/commands.ts` (`pane.newTab` ≈105-109 action, delete `pane.prevTab`/`pane.nextTab`/`tab.rename`/`tab.closeOthers` ≈111-137, `pane.zoom` action ≈142)
- Modify: `src/settings/shortcutList.ts` (delete the `Ctrl+Shift+[` / `Ctrl+Shift+]` rows ≈25-26 so `shortcutList.test.ts` stays in step with main.ts)
- Modify: `src/workspace/WorkspaceBar.ts` (`newTabInFocused` calls ≈76, 91, 128)
- Delete: `src/workspace/zoom.ts`, `src/workspace/zoom.test.ts`
- Test: `src/fanout/layout.test.ts`, `src/canvas/*.test.ts`, full `npx vitest run`

**Interfaces:**
- Consumes: Tasks 2, 3, 5, 6.
- Produces (public `WorkspaceManager` surface; bodies are the implementer's):
  ```ts
  export interface PanelLaunch { shell: string; startupCmd: string | null; account?: string }   // renamed from TabLaunch
  canvasFor(wsId: number): WorkspaceCanvas | undefined;                                // plan 3
  onCanvasCreated(cb: (wsId: number, canvas: WorkspaceCanvas) => void): () => void;   // plan 3; fires for canvases already created on subscribe
  activate(id: number, seedPanels?: CanvasPanel[]): Promise<void>;                    // was seedRoot?: LayoutNode
  splitFocused(direction: SplitDir, cwd?: string): Promise<Uuid | null>;              // "horizontal" -> right, "vertical" -> below
  newPanel(launch?: PanelLaunch): Promise<void>;                                      // was newTabInFocused; viewport centre
  toggleFullscreenFocused(): void;                                                    // was toggleZoomFocused
  openFileInViewerTab(path: string, anchorId?: Uuid): Promise<void>;                  // name kept (SidePanel, FilesPane, Markdown click); now a reused viewer PANEL
  // fanout/layout.ts
  export function fanoutPanels(specs: PaneSpec[], center: Point, cell: Size): CanvasPanel[]; // gridRects, z 1..n, throws on []
  export function fanoutCell(n: number, area: Size): Size;  // grid cell that fills `area`: Math.floor((area.w - GAP*(cols-1))/cols), same for rows; at least MIN_W/MIN_H; cols/rows as in gridRects
  ```
  Private replacements (signatures fixed so Task 8 and plan 3 can rely on behaviour):
  ```ts
  private canvases = new Map<number, WorkspaceCanvas>();      // replaces groupCaches; zoomedPanes deleted (canvas owns fullscreen)
  private viewerTabs = new Map<Uuid, Uuid>();                 // now anchor pane id -> viewer editor pane id
  private insertPanel(ws: Workspace, anchorId: Uuid | null, place: "right" | "below" | "center", spec: PaneSpec, failure: string): Promise<boolean>;
  //   replaces insertSplit: rect = placeBeside(anchor rect, place, others) | placeAtCenter(canvas.viewportCenterWorld(), anchor size ?? DEFAULT_PANEL, others);
  //   addPanel, createPane, canvas.sync(), canvas.ensureVisible(id), spawn, focus, persistDebounced
  private showPanelFrameMenu(id: Uuid, ev: MouseEvent): void; // bar right-click: fullscreen, rename, close, ...panelMenuEntries(id)
  private promptRenamePane(id: Uuid): Promise<void>;          // body of the old promptRenameTab
  ```
- Site-by-site mapping (pre-plan-1 line numbers):
  - `start()` ≈452: first `const area = measureArea(this.host)`; for every workspace `migrateWorkspace(ws, area)` then `sanitizePanels(ws)`; persist once if either changed. Each workspace container gets its `WorkspaceCanvas` when created (here and in `activate`), registered in `canvases`, `onCanvasCreated` listeners told.
  - `activate()` ≈547: new workspace = `{ id, name, root: paneNode(seed[0]?.spec ?? newPane(defaultShell)), panels: seedPanels ?? [] }`, then `migrateWorkspace(ws, measureArea(this.host))` when `panels` is empty (one panel filling the area).
  - `renderWorkspace()` ≈1193 → `canvasFor(ws.id)!.sync(); this.paintAllFlags(ws.id)`. `applyZoom` / `zoomElementFor` ≈1272-1319 deleted. `createPane` ≈863-975: `ownChrome: groupOfPane(…) === null` → `true`.
  - `hydrateWorkspace` ≈835, `deleteWorkspace` ≈759/786-787, `sweepClosedLeftovers` ≈337, `coldDrafts` ≈2335, `sweepOrphanDrafts` ≈2348, `livePanes` ≈2405, `offerAccountRestart` caller ≈3458, `buildInboxItem` ≈3326, quota ≈3413, `readHistory` ≈3661: `panes(ws.root)` / `findPane(ws.root, id)` / `worktreePaths(ws.root)` → `panelSpecs(ws)` / `findPanelSpec(ws, id)` / `worktreePathsOf(ws)`.
  - `updatePaneSpec` ≈1162 → `mutatePanelSpec`; `getPaneSpec` ≈1173 → `findPanelSpec`.
  - `splitFocused` ≈1370, `openWorktreePane` ≈1666 (the probe split becomes "anchor panel still exists"), `splitFocusedBrowser` ≈1970, `splitFocusedFiles/TokenUsage/Git/Editor` ≈2005-2049, `splitTerminalAt` ≈2051, `reopenClosedPane` ≈2088 (anchor = active panel, place "center"), launcher fallback in `newPanel` → `insertPanel`.
  - `newTabInFocused` / `newTabInGroup` / `addTabFrom` ≈1426-1500 → one `newPanel(launch?)`: source = active panel if it is a terminal, else the first terminal in `readingOrder`; shell = `launch?.shell ?? source.shell`, cwd = source's live OSC 7 cwd ?? `source.cwd`, account = `launch?.account ?? source.account`, `startup_cmd = launch?.startupCmd`; hotkeys/bg colour are no longer copied (they only made tabs look shared); place "center" with the active panel's size.
  - `selectTab`, `stepTabInFocused`, `closeOtherTabs`, `pruneGroups`, `groupsFor` ≈1504-1541, 4021-4047: deleted with their callers (main.ts `[`/`]`, palette entries, shortcutList rows). `promptRenameTab` → `promptRenamePane`. `refreshTabChrome` ≈1659 → `canvasFor(activeId)?.refreshTitles()`.
  - `openFileInViewerTab` ≈1573: target = `anchorId` if it is a panel of the active workspace, else `activePaneId()`; `viewerTabAction(this.viewerTabs.get(target), panelSpecs(ws).map(s => s.id))`; reuse → `focusPane(viewer)` then `viewer.openFile(path)`; create → editor spec, `insertPanel(ws, target, "right", …)`, register. `closePane` forgets registry entries whose key or value is the closed id.
  - `placeFanout` ≈1843: attempts `[inNewWorkspace, here]` (or `[here, inNewWorkspace]` when not asked for a new one). New workspace: `activate(id, fanoutPanels(specs, {x: area.w/2, y: area.h/2}, fanoutCell(n, area)))`. Here: `fanoutPanels(specs, canvas.viewportCenterWorld(), DEFAULT_PANEL)` shifted as a block by `placeAtCenter` of its bounding box against the existing panels, then `ensureVisible(first)`. `attachNode`, `fanoutLayout`, `tabsBesideRoot` deleted.
  - `closePane` ≈2148: `removePanel(ws, id)` (drops its links); `group`/`siblings` logic deleted; when `panels` becomes empty add a replacement terminal panel filling the area (`placeAtCenter(viewportCenterWorld, areaSize)`); next focus = `readingOrder(ws)[0]`.
  - `toggleZoomFocused` ≈2421 → `toggleFullscreenFocused`: `canvas.setFullscreen(canvas.fullscreenId() === id ? null : id)`; the canvas `⤢` button routes to the same through `CanvasHost.onToggleFullscreen`.
  - `swapFocused` ≈2509 → `swapPanelRects` with the previous/next panel in `readingOrder`.
  - `broadcastPanes` ≈3182 → every panel `shown: true`, `applyZoom(list, fs ? new Set([fs]) : null)` with `fs = canvas.fullscreenId()`.
  - `focusPane` ≈3733: activate the workspace, `raisePanel`, `canvas.ensureVisible(id)`, focus. `activateTabFor` calls ≈3740 deleted.
  - `isPaneVisible` ≈3986 → `isPanelShown({ v: canvas.view(), r: panel rect, area: canvas.areaSize(), baseFontPx: this.fontSize, fullscreenId, id })`.
  - `cycleFocus` ≈4113 → `readingOrder`; `activePaneId` ≈4149 → `pickActivePaneId(fs ? [fs] : readingOrder(ws).map(s => s.id), this._focusedPaneId)`.
  - `showPaneContextMenu` ≈1329: append `...panelMenuEntries(paneId)` (plan 3's entries reach the terminal menu too).
  - `setFontSize` ≈4341: unchanged call (`TerminalPane.setFontSize` now applies `base * zoom` itself); then `canvasFor(id)?.sync()` for every canvas so frames re-measure.
  - `CanvasHost` given to each canvas: `paneOf` = cache lookup, `titleOf` = `tabLabelFor`, `cardInfo` = lead agent kind/status from `this._agents` + `paneStatus` + spec cwd, `baseFontPx` = `this.fontSize`, `persist` = `persistDebounced`, `onClosePanel` = `closePane`, `onToggleFullscreen` = focus then `toggleFullscreenFocused`, `onPanelContextMenu` = `showPanelFrameMenu`.

- [ ] **Step 1: Rewrite the fan-out test first** (`src/fanout/layout.test.ts`)

```ts
it("throws on empty", () => { expect(() => fanoutPanels([], c, cell)).toThrow(); });
it("n panels in spec order, no two overlapping, centred on `center`", () => {
  for (const n of [1, 2, 3, 4, 5, 7]) {
    const p = fanoutPanels(specs(n), { x: 0, y: 0 }, { w: 100, h: 50 });
    expect(p.map(x => x.spec.id)).toEqual(ids);
    expect(pairs(p).some(([a, b]) => overlaps(a, b))).toBe(false);
    expect(bboxCentre(p)).toEqual({ x: 0, y: 0 });
  }
});
it("2 lanes sit side by side, 4 in a 2x2", () => { /* y equal for n=2; distinct x/y pairs for n=4 */ });
it("fanoutCell fills the area and respects the minimum", () => {
  expect(fanoutCell(4, { w: 1600, h: 900 })).toEqual({ w: 792, h: 442 });
  expect(fanoutCell(9, { w: 300, h: 200 })).toEqual({ w: 240, h: 120 });
});
```

- [ ] **Step 2: Run to verify it fails**

Run: `npx vitest run src/fanout/layout.test.ts`
Expected: FAIL (`fanoutPanels` not exported).

- [ ] **Step 3: Implement** `fanoutPanels` / `fanoutCell`, then the manager cut-over per the mapping above, the caller renames (`newPanel`, `toggleFullscreenFocused`, `PanelLaunch`), and the tab-shortcut deletions in `main.ts` / `commands.ts` / `shortcutList.ts`. Delete `src/workspace/zoom.ts` and its test.

- [ ] **Step 4: Verify no tree mutation is left**

Run: `rg -n "ws\.root|\.root =|splitPane|removePane|groupOfPane|visiblePanes|PaneGroup|SplitContainer|activateTabFor|zoomAction" src/workspace src/main.ts src/palette src/fanout`
Expected: only `paneNode(...)` in `activate` (the new workspace's `root`) and `migrateWorkspace` callers.

- [ ] **Step 5: Run the suites**

Run: `npx tsc --noEmit && npx vitest run`
Expected: PASS (including `shortcutList.test.ts`).

- [ ] **Step 6: Manual smoke** (`pnpm tauri dev` with `YMUX_DEV_AGENT_HOOKS` unset; back up `%APPDATA%\ymux\config.toml` first — the dev app shares the live config)

Expected: an existing split + tabs config comes up as panels in the same places; Ctrl+Shift+H/V/T create panels; closing the last panel leaves one; Ctrl+Shift+Z fills the area and back; the file dock's Enter on a text file opens one reused editor panel to the right; fan-out of 3 lanes makes a 3-panel grid.

- [ ] **Step 7: Commit**

```bash
git add -A src/workspace src/fanout src/main.ts src/palette src/settings/shortcutList.ts
git commit -m "workspaces: render and edit layouts as canvas panels"
```

---

### Task 8: Shortcuts, labels and docs for the canvas (rules 6, 7)

**Files:**
- Modify: `src/main.ts` keydown handler — Ctrl/Cmd+`0` block (≈322-326)
- Modify: `src/workspace/WorkspaceManager.ts` — add `resetZoomOrFont(): void`
- Modify: `src/settings/shortcutList.ts` (rows ≈20-41)
- Modify: `src/palette/commands.ts` (new `canvas.zoomReset` command)
- Modify: `src/i18n/i18n.ts` (keys below, 13 languages each)
- Modify: `README.md`, `README.ko.md`, `README.ja.md` (keyboard shortcut tables)
- Test: `src/settings/shortcutList.test.ts` (existing), `src/i18n` tests if any (`npx vitest run src/i18n`)

**Interfaces:**
- Consumes: `WorkspaceCanvas.view()/resetZoom()` (Task 6), `canvasFor` (Task 7).
- Produces: `resetZoomOrFont()` — active canvas zoom ≠ 1 → `resetZoom()`; else `resetFontSize()` (Ctrl+0 keeps resetting the font at 100%, see owner decision D1).

Label changes (English shown; all 13 languages per rule 7):
| key | new English |
|-----|-------------|
| `shortcut.splitH` | "New panel to the right" |
| `shortcut.splitV` | "New panel below" |
| `shortcut.newTab` | "New panel" |
| `shortcut.zoom` | "Fullscreen panel / back" |
| `shortcut.swapPane` | "Swap panel position with previous / next" |
| `shortcut.fontReset` | "Reset canvas zoom (font size when already at 100%)" |
| new `shortcut.canvasZoom` | "Zoom the canvas" |
| new `shortcut.canvasPan` | "Pan the canvas" |
| new `canvas.zoomReset` | "Reset canvas zoom to 100%" |
| new `canvas.fullscreen` | "Fullscreen" |
| new `canvas.close` | "Close panel" |
| new `canvas.browserPaused` | "Browser shown at 100% zoom" |
| delete | `shortcut.prevTab`, `shortcut.nextTab`, `tab.new`, `tab.close`, `tab.closeOthers` (keep `tab.rename` only if `promptRenamePane` reuses it; else rename to `pane.rename`) |

shortcutList rows: add `{ keys: "Ctrl+Wheel", tKey: "shortcut.canvasZoom" }` and `{ keys: "Space+Drag / Middle-drag", tKey: "shortcut.canvasPan" }`; Ctrl+0 row keeps `shortcut.fontReset`. No new Ctrl+Shift letter is added, so TerminalPane's block list (`k === "z"` already present) is unchanged.

- [ ] **Step 1: Run the shortcut list test** after adding the rows and before touching main.ts

Run: `npx vitest run src/settings/shortcutList.test.ts`
Expected: PASS (it only requires main.ts literals to have rows; new rows for mouse gestures are allowed — if the test also rejects rows without a main.ts literal, mark the two gesture rows the way its header comment prescribes for non-key rows).

- [ ] **Step 2: Implement** `resetZoomOrFont`, route Ctrl+0 to it, add the palette command, the i18n keys and the README rows (remove the `Ctrl+Shift+[`/`]` and Office rows if still present; relabel H/V/T/Z).

- [ ] **Step 3: Run the suites**

Run: `npx tsc --noEmit && npx vitest run`
Expected: PASS.

- [ ] **Step 4: Commit**

```bash
git add src/main.ts src/workspace/WorkspaceManager.ts src/settings/shortcutList.ts src/palette/commands.ts src/i18n/i18n.ts README.md README.ko.md README.ja.md
git commit -m "canvas: zoom/pan shortcuts, panel labels in 13 languages, README tables"
```

---

### Task 9: Delete the split layout, update CLAUDE.md, full verification

**Files:**
- Delete: `src/layout/SplitContainer.ts`, `src/layout/PaneGroup.ts`, `src/layout/gutterSnap.ts`, `src/layout/gutterSnap.test.ts`, `src/layout/tabs.ts`, `src/layout/tabs.test.ts`
- Modify: `src/layout/LayoutTree.ts` — keep only `newPane`, `newBrowserPane`, `paneNode`, `nodeToSpec`, `panes` (migration + new-workspace `root`); delete `splitPane`, `removePane`, `setSplitRatioContaining`, `setRatioByPath`, `swapPanes`, `findPane`, `worktreePaths`, `findAndMutatePane`
- Modify: `src/layout/LayoutTree.test.ts` — keep the `paneNode`/`nodeToSpec` field-survival cases (`editor_file_path_survives_save_load`, `account_survives_save_load`, token usage), drop the split/tab/`findAndMutatePane` cases
- Modify: `src/canvas/panels.ts` — remove `mutatePanelSpec`'s root fallback (Task 4); reads keep their fallback
- Modify: `src/terminal/TerminalPane.ts`, `src/files/FilesPane.ts`, `src/editor/EditorPane.ts`, `src/git/GitPane.ts`, `src/tokenmonitor/TokenMonitor.ts` (+ `model.test.ts` ≈158) — delete `setOwnChrome` and the `ownChrome: false` / `.pane--tab` path (every pane owns its chrome now)
- Modify: comments naming `SplitContainer`/`PaneGroup`: `src/browser/BrowserPane.ts:2`, `src/editor/EditorPane.ts:3`, `src/editor/cmSetup.ts:156`, `src/files/FilesPane.ts:3-18,381`, `src/git/GitPane.ts:4`, `src/terminal/viewportSync.ts:11`, `src/terminal/HotKeyBar.ts:60`, `src/terminal/tabLabel.ts:6`, `src/accounts/badge.ts:3`
- Modify: `src/style.css` — delete `.split*` (≈130-150), `.gutter*` (≈152-170), `.pane-group*` (≈275-299, ≈2658), `.pane--tab*` (≈300-312), `.workspace--zoomed*` / `.pane-group--zoomed` / `.pane--zoomed` (≈789-805)
- Modify: `CLAUDE.md`

**Interfaces:** none new.

CLAUDE.md edits (exact intent):
- Structure tree: `layout/` → "LayoutTree (legacy `root` tree: read by canvas migration and written once for a new workspace's `root`) + Pane interface"; new `canvas/` line: "Canvas workspaces: geometry (pure: transforms, zoom, placement, card threshold, visibility), panels (pure: panel list ops, links dropped with their panel), migrate (root tree → panels, once, area size), panelMenu (context-menu extension registry), WorkspaceCanvas (DOM: frames, pan/zoom, cards, fullscreen, SVG overlay)"; `workspace/` drop `zoom`, "viewerTab (reused viewer panel per anchor pane)"; `terminal/` add `pinnedGrid` (FitAddon inverse).
- Rule 2: the places become (1) Rust `PaneSpec` + constructors, (2) `src/types.ts`, (3) `paneNode()`/`nodeToSpec()` in `LayoutTree.ts` (migration reads old trees through them); panels store `PaneSpec` objects whole, so `mutatePanelSpec` needs no field list; extend `migrate.test.ts`'s field-survival case for a new field.
- Rule 14: "A panel shown after being hidden (card → live, fullscreen exit, workspace switch) needs `scheduleFit()`; at canvas zoom ≠ 1 use `scheduleFit({ pinGrid: true })`, which resyncs the viewport without a PTY resize." Drop the `PaneGroup` sentences.
- Rule 6 step list unchanged; mention Ctrl+0 is shared by canvas zoom reset and font reset (`resetZoomOrFont`).

- [ ] **Step 1: Delete and trim** as listed.

- [ ] **Step 2: Confirm nothing references the deleted modules**

Run: `rg -n "SplitContainer|PaneGroup|gutterSnap|layout/tabs|setOwnChrome|pane--tab|workspace--zoomed|findAndMutatePane" src CLAUDE.md`
Expected: no matches.

- [ ] **Step 3: Full suite**

Run: `bash scripts/test.sh` (fmt + tsc + vitest + clippy + Rust tests), plus `cargo test -p ytheme -p ypath`
Expected: all PASS.

- [ ] **Step 4: Manual GUI checklist** (spec "Testing → Manual GUI"; dev app on a copy of the live config)

- drag / resize (8 handles, min 240×120) / raise on click
- Ctrl+wheel 25%–200% around the cursor; xterm crisp at 50% and 150%; cols/rows unchanged after zooming out to a card and back (`tput cols` before/after)
- Space+drag with no pane focused, middle-drag anywhere, background drag
- fullscreen via `⤢` and Ctrl+Shift+Z, back, terminal scrollback position kept
- native and embedded browser: placeholder at 50% and while panning, live again at 100%; no OS window drawn over the side panel when the panel is half outside
- upgrade of an existing split + tabs config: same places; downgrade check — the old build still opens the old layout (root untouched)
- remote phone list/peek/answer/prompt still work with a panel off-screen and with one carded

- [ ] **Step 5: Commit**

```bash
git add -A src CLAUDE.md
git commit -m "layout: remove split tree renderer, tabs and gutter snapping; CLAUDE.md for canvas"
```

---

## Owner decisions this plan assumes (raise before execution)

- **D1 — Ctrl+0.** Today it resets the font (`resetFontSize`, main.ts ≈322). The spec gives it to canvas zoom. Plan: `resetZoomOrFont` (zoom ≠ 100% → reset zoom, else reset font). Alternative: Ctrl+0 = zoom only, font reset palette-only.
- **D2 — Fullscreen key.** Ctrl+Shift+Z already "zooms" a pane to fill the workspace; the plan makes it the fullscreen toggle (no new key). Alternative: Ctrl+Shift+F (free in main.ts; would need adding to TerminalPane's block list and the rule 6 places).
- **D3 — Space+drag** arms only when no terminal/input has focus, because a focused terminal must receive spaces; with a terminal focused (the usual case) pan is background drag or middle drag.
- **D4 — Removed features.** Tabs go entirely: Ctrl+Shift+`[`/`]`, "close other tabs", the tab strip `+`; fan-out of 5+ lanes becomes a grid instead of a tab group; Ctrl+Shift+←/→ swaps two panels' positions (reading order); Ctrl+Tab cycles in reading order (top-to-bottom, left-to-right).
- **D5 — "Visible" means on screen.** A panel panned out of view, carded, or hidden behind another's fullscreen is "not seen": an agent finishing there raises `attention`, not `done`.
- **D6 — Files / Git / Usage panes** have no font API: they render live with box = rect × zoom (layout reflows, text keeps its size) and become cards only below the 6 px threshold, rather than being cards at every zoom ≠ 100%.
