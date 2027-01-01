// The page's copy of the app-wide library (shared hotkeys and memos). The
// backend owns it (`library.rs`) and announces every change, whoever made it,
// so nothing here is ever saved from the page's copy as a whole.
import { libraryApi, onLibraryChanged } from "../ipc/bridge";
import type { HotKeyText, LibraryItem, LibraryPut, LibrarySnapshot, Uuid } from "../types";

let snap: LibrarySnapshot = { rev: -1, items: [], read_only: false };
const listeners = new Set<() => void>();

/** Takes a snapshot unless a newer one is already here (replies and events race). */
export function applySnapshot(next: LibrarySnapshot): void {
  if (next.rev <= snap.rev) return;
  snap = next;
  for (const cb of [...listeners]) cb();
}

/** Call once at start-up. */
export async function startLibrary(): Promise<void> {
  await onLibraryChanged(applySnapshot);
  applySnapshot(await libraryApi.list());
}

export function sharedHotkeys(): LibraryItem[] {
  return snap.items.filter((i) => i.kind === "hotkey");
}

export function sharedMemos(): LibraryItem[] {
  return snap.items.filter((i) => i.kind === "memo");
}

export function libraryReadOnly(): boolean {
  return snap.read_only;
}

export function onLibraryChange(cb: () => void): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

/** These reject when the backend could not save; the copy here is then unchanged. */
export async function putItem(item: LibraryPut): Promise<void> {
  applySnapshot(await libraryApi.put(item));
}

export async function removeItem(id: Uuid): Promise<void> {
  applySnapshot(await libraryApi.remove(id));
}

export async function acceptItem(id: Uuid, seen: HotKeyText): Promise<void> {
  applySnapshot(await libraryApi.accept(id, seen));
}

export async function rejectItem(id: Uuid, seen: HotKeyText): Promise<void> {
  applySnapshot(await libraryApi.reject(id, seen));
}

export async function reorderHotkeys(ids: Uuid[]): Promise<void> {
  applySnapshot(await libraryApi.reorder("hotkey", ids));
}
