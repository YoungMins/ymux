import { describe, expect, it } from "vitest";
import { linkRefusal, outgoing, patchLink, withLink, withoutLink } from "./linkModel";

describe("linkModel", () => {
  it("refuses_self_duplicate_and_non_terminal", () => {
    const links = withLink([], "a", "b", "L1");
    const term = (id: string) => id !== "f";
    expect(linkRefusal(links, "a", "a", term)).toBe("self");
    expect(linkRefusal(links, "a", "b", term)).toBe("duplicate");
    expect(linkRefusal(links, "b", "a", term)).toBeNull();
    expect(linkRefusal(links, "a", "f", term)).toBe("not-terminal");
  });
  it("defaults_and_patch", () => {
    let l = withLink(withLink([], "a", "b", "L1"), "b", "a", "L2");
    expect(l[0]).toEqual({ id: "L1", from: "a", to: "b", max_rounds: 10, enabled: true });
    l = patchLink(l, "L1", { max_rounds: 0, enabled: false });
    expect(l[0]).toMatchObject({ max_rounds: 1, enabled: false });
    expect(patchLink(l, "L1", { max_rounds: 500 })[0].max_rounds).toBe(99);
    expect(patchLink(l, "L1", { max_rounds: 2.6 })[0].max_rounds).toBe(3);
    expect(outgoing(l, "a")).toEqual([]);
    expect(outgoing(l, "b").map((x) => x.id)).toEqual(["L2"]);
  });
  it("without_link_removes_by_id", () => {
    const l = withLink(withLink([], "a", "b", "L1"), "b", "a", "L2");
    expect(withoutLink(l, "L1").map((x) => x.id)).toEqual(["L2"]);
  });
});
