import { describe, expect, it } from "vitest";
import { moveToSectionEnd, normalize, type SectionItem } from "./sections";

const w = (id: number, o: Partial<SectionItem> = {}): SectionItem => ({ id, ...o });
const ids = (l: readonly SectionItem[] | null) => (l ? l.map((x) => x.id) : null);

describe("moveToSectionEnd (the Manager workspace stays last)", () => {
  it("moves an uncategorised workspace behind its siblings but before the archive", () => {
    const list = normalize([w(1), w(2), w(3), w(4, { archived: true })]);
    expect(ids(moveToSectionEnd(list, 1))).toEqual([2, 3, 1, 4]);
  });

  it("stays inside its own section", () => {
    const list = normalize([w(1, { favorite: true }), w(2, { favorite: true }), w(3), w(4, { category: "A" })]);
    expect(ids(list)).toEqual([1, 2, 4, 3]);
    expect(ids(moveToSectionEnd(list, 1))).toEqual([2, 1, 4, 3]);
    expect(moveToSectionEnd(list, 4)).toBeNull();
  });

  it("is null when already last or unknown; a new sibling lands behind it until moved again", () => {
    const list = normalize([w(1), w(2)]);
    expect(moveToSectionEnd(list, 2)).toBeNull();
    expect(moveToSectionEnd(list, 9)).toBeNull();
    const grown = normalize([...list, w(3)]);
    expect(ids(moveToSectionEnd(grown, 2))).toEqual([1, 3, 2]);
  });
});
