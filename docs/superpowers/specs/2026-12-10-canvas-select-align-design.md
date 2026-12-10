# Canvas: distinct background, multi-select and align

Owner request (2026-12-10): the canvas background is black like the terminals, so panels don't stand out; add multi-select and alignment.

## 1. Background that differs from the panels
- The canvas surface gets its own colour derived from the theme: `--canvas-bg`, computed in the frontend from the theme's background — lighter by about 8% on a dark theme, darker by about 6% on a light theme (one pure function, tested on both). The dot grid stays but uses a colour with visible contrast against `--canvas-bg`.
- Panels get a 1px border (`--border`) and a soft shadow so their edge reads at any zoom; the focused panel keeps its accent outline.
- No new setting. It follows theme changes live (recompute when the theme is applied).

## 2. Multi-select
- `Ctrl`+click (`Cmd` on macOS, via `hasMod`) or `Shift`+click on a panel's title bar toggles it in the selection. A plain click selects only that panel (as focus does today).
- `Shift`+drag on empty canvas draws a selection rectangle; panels it touches join the selection. Plain drag on empty canvas still pans (unchanged), `Space`+drag and the middle button too.
- `Esc` (when no panel input has focus) or a plain click on empty canvas clears the selection. `Ctrl+A` is NOT taken (terminals need it).
- Selected panels show an accent outline distinct from the focus outline. The selection is runtime-only (not saved), per workspace, and drops panels that are closed.
- Dragging the title bar of a selected panel moves the whole selection by the same delta. Snapping applies to the selection's bounding box against the other panels; `Alt` bypasses as today.

## 3. Align and arrange (2+ selected)
A small floating bar appears above the selection's bounding box (screen-space, like the toolbar), plus the same actions in the panel context menu and the command palette:
- Align left / horizontal centres / right; align top / vertical middles / bottom (to the selection's bounding box edge or centre).
- Distribute horizontally / vertically (3+ panels): equal gaps between neighbours, outer panels stay.
- Same width / same height: to the largest in the selection.
- Arrange in a grid: rows of about sqrt(n) columns in reading order (top-left first), gap 16 world px, starting at the selection's top-left, keeping each panel's size.
- All results are snapped to the 8 px grid; overlapping is allowed (no collision solving). One action = one `onChange` save.
- Pure functions in `src/canvas/align.ts` (rects in, rects out), fully unit-tested; the DOM part only applies them.

## Strings
New labels in all 13 languages (CLAUDE.md rule 7). README canvas bullet (en/ko/ja) gains one line each for selection and align.

## Out of scope
Undo, keyboard nudging, saving the selection, rubber-band without Shift.
