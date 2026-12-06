import { describe, it, expect } from "vitest";
import {
  cleanCategory,
  drop,
  knownCategories,
  moveCategory,
  normalize,
  put,
  removeCategory,
  renameCategory,
  sectionOf,
  sections,
  visible,
  visibleCount,
  type SectionItem,
} from "./sections";

function w(id: number, o: Partial<SectionItem> = {}): SectionItem {
  return { id, ...o };
}
const ids = (l: readonly SectionItem[] | null) => (l ? l.map((x) => x.id) : null);

describe("normalize / sections", () => {
  it("orders favourites, categories by first appearance, none, archived", () => {
    const list = [
      w(1, { archived: true, category: "A" }),
      w(2),
      w(3, { category: "B" }),
      w(4, { favorite: true, category: "A" }),
      w(5, { category: "A" }),
      w(6, { category: "B" }),
    ];
    expect(ids(normalize(list))).toEqual([4, 3, 6, 5, 2, 1]);
    expect(sections(list).map((s) => [s.kind, s.name, ids(s.items)])).toEqual([
      ["favorites", undefined, [4]],
      ["category", "B", [3, 6]],
      ["category", "A", [5]],
      ["none", undefined, [2]],
      ["archived", undefined, [1]],
    ]);
  });

  it("an archived favourite is archived, not a favourite", () => {
    expect(sectionOf(w(1, { favorite: true, archived: true })).kind).toBe("archived");
  });

  it("is a no-op on a list already in order", () => {
    const list = [w(1, { favorite: true }), w(2, { category: "A" }), w(3)];
    expect(ids(normalize(list))).toEqual([1, 2, 3]);
  });

  it("counts visible", () => {
    const list = [w(1), w(2, { archived: true })];
    expect(visibleCount(list)).toBe(1);
    expect(ids(visible(list))).toEqual([1]);
  });
});

describe("knownCategories", () => {
  it("lists plain categories in order, then favourite/archived-only ones", () => {
    const list = [
      w(1, { favorite: true, category: "F" }),
      w(2, { category: "B" }),
      w(3, { category: "A" }),
      w(4, { archived: true, category: "Z" }),
    ];
    expect(knownCategories(list)).toEqual(["B", "A", "F", "Z"]);
  });
});

describe("cleanCategory", () => {
  it("trims, collapses whitespace, strips controls, clips to 40", () => {
    expect(cleanCategory("  a \t b\u0007c\n d  ")).toBe("a bc d");
    expect(cleanCategory("\u0000\u0001")).toBe("");
    expect(cleanCategory("x".repeat(60))).toHaveLength(40);
    expect(cleanCategory("Work")).not.toBe(cleanCategory("work"));
  });
});

describe("put", () => {
  it("unstarring returns to its category, at the end of it", () => {
    const list = [
      w(1, { favorite: true, category: "A" }),
      w(2, { category: "A" }),
      w(3, { category: "B" }),
    ];
    const out = put(list, 1, { favorite: false });
    expect(ids(out)).toEqual([2, 1, 3]);
    expect(out![1].category).toBe("A");
  });

  it("a category held only by a favourite lands after the other categories", () => {
    const list = [w(1, { favorite: true, category: "A" }), w(2, { category: "B" }), w(3)];
    expect(ids(put(list, 1, { favorite: false }))).toEqual([2, 1, 3]);
  });

  it("archive goes last, restore returns to its category", () => {
    const list = [w(1, { category: "A" }), w(2, { category: "A" }), w(3)];
    const arch = put(list, 1, { archived: true })!;
    expect(ids(arch)).toEqual([2, 3, 1]);
    expect(ids(put(arch, 1, { archived: false }))).toEqual([2, 1, 3]);
  });

  it("changing the category of a favourite keeps its place", () => {
    const list = [w(1, { favorite: true }), w(2, { favorite: true })];
    expect(ids(put(list, 1, { category: "A" }))).toEqual([1, 2]);
  });

  it("returns null when nothing changes or the id is unknown", () => {
    const list = [w(1, { category: "A" })];
    expect(put(list, 1, { category: "A" })).toBeNull();
    expect(put(list, 9, { favorite: true })).toBeNull();
  });
});

describe("drop", () => {
  const list = [
    w(1, { favorite: true }),
    w(2, { category: "A" }),
    w(3, { category: "A" }),
    w(4, { category: "B" }),
    w(5),
    w(6, { archived: true }),
  ];

  it("is a no-op just above or just below itself", () => {
    expect(drop(list, 2, { kind: "category", name: "A" }, 2)).toBeNull();
    expect(drop(list, 2, { kind: "category", name: "A" }, 3)).toBeNull();
  });

  it("takes on the target category and lands before the given one", () => {
    const out = drop(list, 5, { kind: "category", name: "A" }, 3)!;
    expect(ids(out)).toEqual([1, 2, 5, 3, 4, 6]);
    expect(out.find((x) => x.id === 5)!.category).toBe("A");
  });

  it("appends to the section when beforeId is null or in another section", () => {
    expect(ids(drop(list, 5, { kind: "category", name: "A" }, null))).toEqual([1, 2, 3, 5, 4, 6]);
    expect(ids(drop(list, 5, { kind: "category", name: "A" }, 4))).toEqual([1, 2, 3, 5, 4, 6]);
  });

  it("favourites keep the category, none clears it, leaving favourites clears the flag", () => {
    const fav = drop(list, 2, { kind: "favorites" }, null)!;
    expect(ids(fav)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(fav.find((x) => x.id === 2)).toMatchObject({ favorite: true, category: "A" });
    const none = drop(list, 2, { kind: "none" }, null)!;
    expect(none.find((x) => x.id === 2)).toMatchObject({ favorite: false, category: "" });
    const out = drop(list, 1, { kind: "category", name: "B" }, null)!;
    expect(ids(out)).toEqual([2, 3, 4, 1, 5, 6]);
    expect(out.find((x) => x.id === 1)).toMatchObject({ favorite: false, category: "B" });
  });

  it("a new category target works", () => {
    const out = drop(list, 5, { kind: "category", name: "C" }, null)!;
    expect(ids(out)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(out[4].category).toBe("C");
  });

  it("is null for a no-op, an archived row and an unknown id", () => {
    expect(drop(list, 2, { kind: "category", name: "A" }, 3)).toBeNull();
    expect(drop(list, 3, { kind: "category", name: "A" }, null)).toBeNull();
    expect(drop(list, 6, { kind: "none" }, null)).toBeNull();
    expect(drop(list, 99, { kind: "none" }, null)).toBeNull();
  });
});

describe("moveCategory", () => {
  const list = [
    w(1, { favorite: true, category: "A" }),
    w(2, { category: "A" }),
    w(3, { category: "B" }),
    w(4, { category: "B" }),
    w(5, { category: "C" }),
    w(6),
  ];

  it("swaps with the neighbour and leaves the rest alone", () => {
    expect(ids(moveCategory(list, "B", -1))).toEqual([1, 3, 4, 2, 5, 6]);
    expect(ids(moveCategory(list, "B", 1))).toEqual([1, 2, 5, 3, 4, 6]);
  });

  it("is null at the ends and for a category without a section", () => {
    expect(moveCategory(list, "A", -1)).toBeNull();
    expect(moveCategory(list, "C", 1)).toBeNull();
    expect(moveCategory(list, "Nope", 1)).toBeNull();
  });
});

describe("renameCategory", () => {
  const list = [
    w(1, { favorite: true, category: "A" }),
    w(2, { category: "A" }),
    w(3, { category: "B" }),
    w(4, { archived: true, category: "A" }),
    w(5, { category: "C" }),
  ];

  it("renames everywhere, keeping order", () => {
    const out = renameCategory(list, "A", " Z ")!;
    expect(ids(out)).toEqual([1, 2, 3, 5, 4]);
    expect(out.filter((x) => x.category === "Z").map((x) => x.id)).toEqual([1, 2, 4]);
  });

  it("merging lands at the existing category's place", () => {
    const out = renameCategory(list, "A", "C")!;
    expect(ids(out)).toEqual([1, 3, 5, 2, 4]);
    expect(out.find((x) => x.id === 2)!.category).toBe("C");
    const back = renameCategory(list, "C", "A")!;
    expect(ids(back)).toEqual([1, 2, 5, 3, 4]);
  });

  it("is null for empty, unchanged or unknown", () => {
    expect(renameCategory(list, "A", "  ")).toBeNull();
    expect(renameCategory(list, "A", "A")).toBeNull();
    expect(renameCategory(list, "Q", "R")).toBeNull();
  });
});

describe("removeCategory", () => {
  it("makes its workspaces uncategorised and deletes none", () => {
    const list = [
      w(1, { favorite: true, category: "A" }),
      w(2, { category: "A" }),
      w(3, { category: "B" }),
      w(4),
    ];
    const out = removeCategory(list, "A")!;
    expect(out).toHaveLength(4);
    expect(out.every((x) => x.category !== "A")).toBe(true);
    expect(out.find((x) => x.id === 1)!.favorite).toBe(true);
    expect(ids(out)).toEqual([1, 3, 2, 4]);
    expect(removeCategory(list, "Q")).toBeNull();
  });
});
