# Split layout mode (the pre-canvas tiled view, back as an option)

## Why
Before v0.22 every workspace showed all its panes tiled in one window, split
horizontally and vertically, with draggable dividers. The canvas replaced that
with free-floating panels. Some users miss the tiled view; the owner wants it
back as an option, without giving up the canvas.

## Decisions (owner, 2026-12-11)
- Tiled like before: Ctrl+Shift+H / Ctrl+Shift+V split the focused pane, and
  dividers can be dragged to resize.
- Chosen per workspace. Toggle from the canvas toolbar and the command
  palette.
- Settings pick the default mode (owner, 2026-12-11): a global
  `default_layout_mode` (`"canvas"` default, or `"split"`), shown in
  Settings → Canvas, copied in `merge_layouts_from`. A workspace whose
  `layout_mode` is empty follows the default; toggling a workspace stores an
  explicit `"canvas"`/`"split"` that overrides it.

## Goals
- A workspace in split mode fills its area with its panes, tiled by a split
  tree, no pan/zoom, no gaps.
- Switching back to canvas restores the free layout exactly as it was.
- Everything that works on panels keeps working: agents, links (routing),
  memos, fullscreen (Ctrl+Shift+Z), close, reopen, fan-out, remote.

## Non-goals
- No pane tabs (the old tab groups stay gone).
- No drag-to-rearrange tiles in the first version.
- No link arrows in split mode (links still route; the Conversations panel
  still shows them).

## Approach (chosen)
Keep the canvas panel list as the only model of a workspace's panes, and add
a small split tree that only says how those panels are tiled in split mode.
The free rects in `panels` are never touched by split mode.

Rejected: restoring the old SplitContainer/PaneGroup renderer from git (it
predates panels, links and memos, and would mean two pane models kept in
sync); auto-grid without a tree (no dividers, which the owner wants).

## Design
- **Config.** Workspace gets `layout_mode: String` (`""`/`"canvas"` or
  `"split"`) and `split_layout: String` (the tree as JSON), both
  `#[serde(default)]`, plain strings (rule 3), round-tripped by Rust, copied
  wherever workspaces are merged. No `CONFIG_VERSION` bump.
- **Tree.** `{ "pane": <id> }` or `{ "dir": "h"|"v", "ratio": 0.1..0.9,
  "a": node, "b": node }`. Pure module `src/canvas/splitTree.ts`: parse
  (invalid → rebuild), reconcile with the panel list (drop ids that are gone,
  sibling takes the space; add new panels by splitting the focused or last
  tile), split a leaf, remove a leaf, set a ratio by path, compute rects for
  an area, and build a first tree from the panels' canvas rects (rows by
  vertical overlap, columns inside a row) so switching keeps the rough
  arrangement.
- **Rendering.** `WorkspaceCanvas` gets a split mode: panel frames are placed
  at the tree's rects in screen space (zoom 1), dividers (4 px) are drawn
  between them and drag the ratio (min tile 120x80 px), pan/zoom/band
  select/move/resize/minimap/align bar/link arrows/cards are off, and the
  toolbar shows only the mode toggle, memo and Conversations. Panes refit on
  tree or window change (rule 14: `scheduleFit()`).
- **Commands.** Split shortcuts, "+ Memo", browser/files/git/editor splits
  insert the new panel into the tree next to the focused tile (H = right,
  V = below) instead of `placeBeside`. Close removes the leaf. The last pane
  rule (a fresh terminal replaces the last one) is unchanged.
- **Toggle.** Toolbar button + palette entry "Toggle split layout"
  (i18n in 13 languages). Switching to split builds a tree if none is stored;
  switching back leaves the tree stored for next time.

## Left to the builder
Divider look (reuse the old gutter CSS from commit 67547a7 if it helps), how
a memo looks as a tile, exact toolbar layout in split mode, keyboard focus
movement between tiles (not required).

## Tests
splitTree unit tests (reconcile, split, remove, ratios, rects, build from
rects, invalid JSON); config round-trip of the two fields (Rust + TS);
a WorkspaceManager-level test that switching modes leaves `panels` rects
unchanged.
