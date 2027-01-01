// What the hotkey dialog changed in the shared list, measured against the list
// it opened with, so a change made elsewhere meanwhile is not undone.
import type { HotKeyDef, LibraryItem, Uuid } from "../types";

/// A row of the dialog. A new or moved row already has its id, so saving twice
/// does not add it twice.
export interface SharedRow extends HotKeyDef {
  id: Uuid;
}

export interface HotkeyOps {
  remove: Uuid[];
  put: Omit<LibraryItem, "updated_ms">[];
  /// The new order of all ids, or null when the user did not change it.
  reorder: Uuid[] | null;
}

export function diffHotkeys(opened: readonly LibraryItem[], rows: readonly SharedRow[]): HotkeyOps {
  // A row without a command is no hotkey, as in the panel's own list.
  const kept = rows.filter((r) => r.command.trim() !== "");
  const ids = new Set(kept.map((r) => r.id));
  const was = new Map(opened.map((i) => [i.id, i]));
  const remove = opened.filter((i) => !ids.has(i.id)).map((i) => i.id);
  const put = kept.flatMap((r): HotkeyOps["put"] => {
    const old = was.get(r.id);
    if (old && old.label === r.label && old.text === r.command && old.batch === !!r.batch) return [];
    return [{ id: r.id, kind: "hotkey", label: r.label.trim(), text: r.command, batch: !!r.batch, color: "" }];
  });
  // Where removing and adding alone would leave the list.
  const natural = [...opened.filter((i) => ids.has(i.id)).map((i) => i.id), ...kept.filter((r) => !was.has(r.id)).map((r) => r.id)];
  const order = kept.map((r) => r.id);
  return { remove, put, reorder: order.some((id, i) => id !== natural[i]) ? order : null };
}
