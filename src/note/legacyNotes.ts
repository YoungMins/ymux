// One-time import of the old per-workspace notes overlay (localStorage key
// `ymux-notes-<workspace id>`) into memo panels. The pure part: it edits the
// workspaces in memory and says which keys may be removed once the config
// holding the memos has been saved.
import { addPanel, panelList } from "../canvas/panels";
import { MEMO_PANEL, type Rect } from "../canvas/geometry";
import { newPane } from "../layout/LayoutTree";
import type { Workspace } from "../types";
import { NOTE_MAX_CHARS, clipNoteText } from "./noteModel";

export const LEGACY_NOTES_PREFIX = "ymux-notes-";
/** Where the full text of a note too long for a memo is kept (never imported). */
export const LEGACY_OVERFLOW_PREFIX = "ymux-notes-overflow-";
const GAP = 24;

export interface LegacyStore {
  getItem(key: string): string | null;
  setItem?(key: string, value: string): void;
  removeItem(key: string): void;
}

/** localStorage, or null where it is unavailable. */
export function browserLegacyStore(): LegacyStore | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

/** Above the top-left corner of the existing panels, so nothing is covered. */
export function legacyMemoRect(panels: readonly Rect[]): Rect {
  const x = panels.length > 0 ? Math.min(...panels.map((p) => p.x)) : 0;
  const y = panels.length > 0 ? Math.min(...panels.map((p) => p.y)) : 0;
  return { x, y: y - MEMO_PANEL.h - GAP, w: MEMO_PANEL.w, h: MEMO_PANEL.h };
}

/**
 * For each workspace with non-blank old notes and no memo carrying that text
 * yet, adds one memo panel with it. Returns the localStorage keys that are now
 * safely carried by a memo (remove them only after the save succeeded). A note
 * longer than a memo can hold is imported clipped; its full text is copied to
 * an overflow key first, and only if that copy fails is the old key kept.
 */
export function importLegacyNotes(workspaces: readonly Workspace[], store: LegacyStore): string[] {
  const removable: string[] = [];
  for (const ws of workspaces) {
    const key = `${LEGACY_NOTES_PREFIX}${ws.id}`;
    let text: string | null;
    try {
      text = store.getItem(key);
    } catch {
      continue;
    }
    if (text === null || text.trim() === "") continue;
    const clipped = clipNoteText(text);
    const carried = panelList(ws).some((p) => p.spec.pane_kind === "note" && p.spec.note_text === clipped);
    if (!carried) {
      // A workspace with no panels yet has nothing to anchor to (and a lone
      // memo would stop the root layout from migrating): try again next start.
      if (panelList(ws).length === 0) continue;
      const spec = newPane("", null);
      spec.pane_kind = "note";
      spec.note_text = clipped;
      spec.note_color = "";
      addPanel(ws, spec, legacyMemoRect(panelList(ws)));
    }
    if (text.length <= NOTE_MAX_CHARS) {
      removable.push(key);
    } else if (keepOverflow(store, ws.id, text)) {
      // The memo holds the clipped text; the whole text lives on under its own
      // key, so the old key can go and the note is never imported again.
      removable.push(key);
    }
  }
  return removable;
}

/** Copies the full text of an over-long note to a separate key; false if it cannot. */
function keepOverflow(store: LegacyStore, id: number, text: string): boolean {
  if (!store.setItem) return false;
  try {
    store.setItem(`${LEGACY_OVERFLOW_PREFIX}${id}`, text);
    return true;
  } catch {
    return false;
  }
}

/** Removes `keys`; never throws. */
export function removeLegacyKeys(store: LegacyStore, keys: readonly string[]): void {
  for (const k of keys) {
    try {
      store.removeItem(k);
    } catch {
      /* storage unavailable: the memo exists, the old key is just left over */
    }
  }
}
