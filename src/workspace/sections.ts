/// Pure ordering rules behind the workspace panel's sections.
///
/// INVARIANT: `config.workspaces` is always kept in display order:
///   1. favourites (favorite && !archived)
///   2. each category's plain (non-favourite) workspaces, categories in order
///      of first appearance
///   3. uncategorised
///   4. archived, last
/// stable within each part. The panel, the Ctrl+Alt+N numbering and the saved
/// TOML therefore all read the same array; nothing here needs a second list.
///
/// A favourite or an archived workspace keeps its `category`, so it returns to
/// it when unstarred / restored. Categories are only the names in use, so a
/// category held only by favourites/archived workspaces has no section of its
/// own but is still a "known category" for menus.

export interface SectionItem {
  id: number;
  category?: string;
  favorite?: boolean;
  archived?: boolean;
}

export type SectionKind = "favorites" | "category" | "none" | "archived";

/// Where a workspace sits (and what a drop can target: never "archived").
export interface SectionRef {
  kind: SectionKind;
  name?: string;
}

export type DropTarget =
  | { kind: "favorites" }
  | { kind: "category"; name: string }
  | { kind: "none" };

export interface Section<T> {
  kind: SectionKind;
  name?: string;
  items: T[];
}

const RANK: Record<SectionKind, number> = {
  favorites: 0,
  category: 1,
  none: 2,
  archived: 3,
};

export function sectionOf(ws: SectionItem): SectionRef {
  if (ws.archived) return { kind: "archived" };
  if (ws.favorite) return { kind: "favorites" };
  if (ws.category) return { kind: "category", name: ws.category };
  return { kind: "none" };
}

export function sameSection(a: SectionRef, b: SectionRef): boolean {
  return a.kind === b.kind && (a.name ?? "") === (b.name ?? "");
}

/// `list` with `id` moved to the end of its own section (after its last
/// sibling), so the display-order invariant still holds; null when it is
/// already there or unknown.
export function moveToSectionEnd<T extends SectionItem>(list: readonly T[], id: number): T[] | null {
  const i = list.findIndex((w) => w.id === id);
  if (i < 0) return null;
  const ref = sectionOf(list[i]);
  let last = i;
  list.forEach((w, j) => {
    if (sameSection(sectionOf(w), ref)) last = j;
  });
  if (last === i) return null;
  const out = [...list];
  const [moved] = out.splice(i, 1);
  out.splice(last, 0, moved);
  return out;
}

/// Stable key for a section (collapse state, DOM lookups).
export function sectionKey(s: SectionRef): string {
  return s.kind === "category" ? `category:${s.name ?? ""}` : s.kind;
}

/// Category names of the plain workspaces, in order of first appearance.
function plainCategories(list: readonly SectionItem[]): string[] {
  const out: string[] = [];
  for (const w of list) {
    if (w.archived || w.favorite || !w.category) continue;
    if (!out.includes(w.category)) out.push(w.category);
  }
  return out;
}

/// The list in display order (a new array; the items are the same objects).
export function normalize<T extends SectionItem>(list: readonly T[]): T[] {
  const favs: T[] = [];
  const cats = new Map<string, T[]>();
  const none: T[] = [];
  const archived: T[] = [];
  for (const w of list) {
    if (w.archived) archived.push(w);
    else if (w.favorite) favs.push(w);
    else if (w.category) {
      const g = cats.get(w.category);
      if (g) g.push(w);
      else cats.set(w.category, [w]);
    } else none.push(w);
  }
  // A Map iterates in insertion order = first appearance.
  return [...favs, ...[...cats.values()].flat(), ...none, ...archived];
}

/// The non-empty sections in display order.
export function sections<T extends SectionItem>(list: readonly T[]): Section<T>[] {
  const out: Section<T>[] = [];
  for (const w of normalize(list)) {
    const ref = sectionOf(w);
    const last = out[out.length - 1];
    if (last && sameSection(last, ref)) last.items.push(w);
    else out.push({ ...ref, items: [w] });
  }
  return out;
}

export function visible<T extends SectionItem>(list: readonly T[]): T[] {
  return list.filter((w) => !w.archived);
}

export function visibleCount(list: readonly SectionItem[]): number {
  let n = 0;
  for (const w of list) if (!w.archived) n += 1;
  return n;
}

/// Every category name in use: the plain ones in section order, then those
/// held only by favourites / archived workspaces in order of appearance.
export function knownCategories(list: readonly SectionItem[]): string[] {
  const out = plainCategories(list);
  for (const w of list) {
    if (w.category && !out.includes(w.category)) out.push(w.category);
  }
  return out;
}

const MAX_CATEGORY = 40;

/// A user-typed category name: control characters out (tabs/newlines count as
/// spaces), whitespace collapsed and trimmed, at most 40 characters,
/// case-sensitive. "" means "none".
export function cleanCategory(raw: string): string {
  const spaced = raw.replace(/\p{Cc}/gu, (c) => (/\s/.test(c) ? " " : ""));
  const collapsed = spaced.replace(/\s+/g, " ").trim();
  return Array.from(collapsed).slice(0, MAX_CATEGORY).join("").trim();
}

/// Index in `rest` (already in display order) at which an item of `target`
/// goes when appended to its section: after the section's last member, or
/// after the last member of any section ranked before it when it is empty.
function appendIndex(rest: readonly SectionItem[], target: SectionRef): number {
  let sameEnd = -1;
  let rankEnd = -1;
  rest.forEach((w, i) => {
    const s = sectionOf(w);
    if (sameSection(s, target)) sameEnd = i;
    if (RANK[s.kind] <= RANK[target.kind]) rankEnd = i;
  });
  return (sameEnd >= 0 ? sameEnd : rankEnd) + 1;
}

/// Apply `patch` to workspace `id` and put it at the END of the section it
/// then belongs to (a move that keeps the section keeps the place). Returns a
/// new list or null when the patch changes nothing.
export function put<T extends SectionItem>(
  list: readonly T[],
  id: number,
  patch: { category?: string; favorite?: boolean; archived?: boolean },
): T[] | null {
  const norm = normalize(list);
  const at = norm.findIndex((w) => w.id === id);
  if (at < 0) return null;
  const cur = norm[at];
  const next: T = {
    ...cur,
    category: patch.category ?? (cur.category ?? ""),
    favorite: patch.favorite ?? !!cur.favorite,
    archived: patch.archived ?? !!cur.archived,
  };
  if (
    next.category === (cur.category ?? "") &&
    next.favorite === !!cur.favorite &&
    next.archived === !!cur.archived
  ) {
    return null;
  }
  const from = sectionOf(cur);
  const to = sectionOf(next);
  if (sameSection(from, to)) {
    const out = [...norm];
    out[at] = next;
    return normalize(out);
  }
  const rest = norm.filter((w) => w.id !== id);
  rest.splice(appendIndex(rest, to), 0, next);
  return normalize(rest);
}

/// Drop workspace `id` into `target`, before workspace `beforeId` when that one
/// sits in the target section, else at its end. The workspace takes on the
/// target: favourites => favorite; a category => its name and not favourite;
/// none => no category and not favourite. Returns null when nothing changes.
/// The archive is not a target and an archived workspace cannot be dragged.
export function drop<T extends SectionItem>(
  list: readonly T[],
  id: number,
  target: DropTarget,
  beforeId: number | null,
): T[] | null {
  const norm = normalize(list);
  const cur = norm.find((w) => w.id === id);
  if (!cur || cur.archived) return null;
  const next: T =
    target.kind === "favorites"
      ? { ...cur, favorite: true }
      : target.kind === "category"
        ? { ...cur, favorite: false, category: target.name }
        : { ...cur, favorite: false, category: "" };
  const to = sectionOf(next);
  // Dropped just above itself: it is not in `rest`, so it would read as "no
  // such row" and go to the section's end.
  if (beforeId === id && sameSection(sectionOf(cur), to)) return null;
  const rest = norm.filter((w) => w.id !== id);
  let index = rest.findIndex(
    (w) => w.id === beforeId && sameSection(sectionOf(w), to),
  );
  if (index < 0) index = appendIndex(rest, to);
  rest.splice(index, 0, next);
  const out = normalize(rest);
  const unchanged =
    (cur.category ?? "") === (next.category ?? "") &&
    !!cur.favorite === !!next.favorite &&
    out.map((w) => w.id).join(",") === norm.map((w) => w.id).join(",");
  return unchanged ? null : out;
}

/// Move a category's section one place up (-1) or down (1) among the
/// categories. Null at the ends or for a name with no section of its own.
export function moveCategory<T extends SectionItem>(
  list: readonly T[],
  name: string,
  dir: -1 | 1,
): T[] | null {
  const order = plainCategories(list);
  const i = order.indexOf(name);
  const j = i + dir;
  if (i < 0 || j < 0 || j >= order.length) return null;
  [order[i], order[j]] = [order[j], order[i]];
  const norm = normalize(list);
  const favs = norm.filter((w) => sectionOf(w).kind === "favorites");
  const none = norm.filter((w) => sectionOf(w).kind === "none");
  const archived = norm.filter((w) => sectionOf(w).kind === "archived");
  const cats = order.flatMap((c) =>
    norm.filter((w) => sectionOf(w).kind === "category" && w.category === c),
  );
  return [...favs, ...cats, ...none, ...archived];
}

/// Rename `from` to `to` for EVERY workspace that has it (favourites and
/// archived too). Renaming onto an existing category merges into it, landing
/// at that category's place. Null for an empty / unchanged / unknown name.
export function renameCategory<T extends SectionItem>(
  list: readonly T[],
  from: string,
  to: string,
): T[] | null {
  const name = cleanCategory(to);
  if (!name || name === from || !list.some((w) => w.category === from)) return null;
  const merging = plainCategories(list).includes(name);
  const moved = new Set(list.filter((w) => w.category === from).map((w) => w.id));
  const renamed = normalize(list).map((w) =>
    moved.has(w.id) ? { ...w, category: name } : w,
  );
  if (!merging) return normalize(renamed);
  // The moved plain members join the end of the existing block; everything
  // else keeps its place.
  const movers = renamed.filter(
    (w) => moved.has(w.id) && sectionOf(w).kind === "category",
  );
  const rest = renamed.filter((w) => !movers.includes(w));
  const target = { kind: "category", name } as const;
  rest.splice(appendIndex(rest, target), 0, ...movers);
  return normalize(rest);
}

/// Remove a category: its workspaces become uncategorised, none is deleted.
/// Null when no workspace has it.
export function removeCategory<T extends SectionItem>(
  list: readonly T[],
  name: string,
): T[] | null {
  if (!list.some((w) => w.category === name)) return null;
  return normalize(list.map((w) => (w.category === name ? { ...w, category: "" } : w)));
}
