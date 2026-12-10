# Canvas colour settings and memo panels

Owner request (2026-12-10): let the user adjust canvas colours, and split the workspace notes out into memos that sit on the canvas.

## 1. Canvas colour settings
- Settings panel gets a **Canvas** section (src/settings/SettingsOverlay.ts):
  - Background colour: **Auto** (the theme-derived `--canvas-bg` from the canvas-polish work) or a custom colour (colour input + hex field + "Reset to auto").
  - Dot grid: on/off, and its colour (Auto = contrast colour derived from the background, or custom).
  - Panel shadow: on/off.
- Stored in `config.toml` as user settings with `#[serde(default)]`: `canvas_bg: String` (empty = auto), `canvas_grid: bool` (default true), `canvas_grid_color: String` (empty = auto), `canvas_shadow: bool` (default true). Strings, not `Option` (rule 3). Copied in `Config::merge_layouts_from` (rule 11 memory note: otherwise they revert on restart). TS mirror in src/types.ts. No CONFIG_VERSION bump (additive).
- Applied live on change and on load, through the same place `--canvas-bg` is applied; a custom value is validated as `#rrggbb` (anything else = auto). The minimap uses the same surface colour.
- Strings in 13 languages.

## 2. Memo panels (replace the workspace notes overlay)
- A workspace can hold **any number of memos** (each is its own panel).
- New pane kind **note**: a canvas panel that is a sticky memo. Plain-text editor (textarea), monospace-free UI font, word wrap, no PTY. A small title row with a colour dot menu (yellow, orange, green, blue, purple, pink, grey; default yellow) and the usual close button; movable, resizable, selectable and alignable like any panel; not linkable (link handles hidden, linkModel refuses it as today for non-terminals); shows as a card when zoomed out (first line as the title).
- Content lives in the panel's `PaneSpec`, so it is saved with the canvas in `config.toml`: new fields `note_text: String` (clipped to 20 000 chars) and `note_color: String` (empty = yellow). **Rule 2: update all three places** (Rust `PaneSpec` + constructors, `src/types.ts`, `paneNode()`/`nodeToSpec()` in src/layout/LayoutTree.ts) and extend `panespec_all_fields_roundtrip`, `editor_file_path_survives_save_load`-style test and migrate.test.ts's "every PaneSpec field survives migration". Saving is debounced (about 500 ms after the last keystroke, and on blur).
- Creating memos: canvas toolbar button "+ Memo", the canvas right-click menu on empty space ("New memo here"), the command palette ("New memo"), and `Ctrl+Alt+N` (same key as before; it now always adds a NEW memo at the view centre of the active workspace, offset a little from the previous one so they don't stack exactly). The workspace panel's per-workspace notes button does the same for its workspace.
- **Migration, once:** on load, for each workspace that has non-empty old notes in `localStorage` (`NotesOverlay`'s key) and no memo carrying them yet, create one memo panel with that text near the top-left of the existing panels, then remove the localStorage entry only after the config save succeeded. The old notes overlay (src/notes/NotesOverlay.ts) and its CSS/strings are removed afterwards; shortcut row, palette command and README tables updated (rule 6). Note: the isolated dev build uses a different WebView2 profile, so it has no old notes to migrate; test migration with a unit test.
- Remote/phone: memo panels are not agent panes and do not appear in the phone's list.

## Out of scope
Rich text / Markdown rendering, images in memos, per-memo font size, syncing memos to the phone.
