import { describe, expect, it } from "vitest";
import { linkRefusal, linkTargets, outgoing, patchLink, startBlocker, withLink, withoutLink, withReturnLink } from "./linkModel";

describe("linkModel", () => {
  it("adds the return path once and preserves an existing reverse instruction", () => {
    const one = patchLink(withLink([], "a", "b", "L1"), "L1", { instruction: "review", max_rounds: 3 });
    const pair = withReturnLink(one, one[0], "L2");
    expect(pair[1]).toMatchObject({ from: "b", to: "a", enabled: true, max_rounds: 3, instruction: "review" });
    const off = patchLink(pair, "L2", { enabled: false, instruction: "test" });
    expect(withReturnLink(off, off[0], "L3")).toEqual([one[0], { ...pair[1], instruction: "test" }]);
  });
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
    // 0 = unlimited; negatives and fractions still clamp / round.
    expect(l[0]).toMatchObject({ max_rounds: 0, enabled: false });
    expect(patchLink(l, "L1", { max_rounds: -4 })[0].max_rounds).toBe(1);
    expect(patchLink(l, "L1", { max_rounds: 0.4 })[0].max_rounds).toBe(0);
    expect(patchLink(l, "L1", { max_rounds: 500 })[0].max_rounds).toBe(500);
    expect(patchLink(l, "L1", { max_rounds: 5_000_000 })[0].max_rounds).toBe(1_000_000);
    expect(patchLink(l, "L1", { max_rounds: Number.NaN })[0].max_rounds).toBe(0);
    expect(patchLink(l, "L1", { max_rounds: 2.6 })[0].max_rounds).toBe(3);
    expect(outgoing(l, "a")).toEqual([]);
    expect(outgoing(l, "b").map((x) => x.id)).toEqual(["L2"]);
  });
  it("without_link_removes_by_id", () => {
    const l = withLink(withLink([], "a", "b", "L1"), "b", "a", "L2");
    expect(withoutLink(l, "L1").map((x) => x.id)).toEqual(["L2"]);
  });

  it("start_blocker_names_the_missing_piece", () => {
    const links = withLink([], "a", "b", "L1");
    expect(startBlocker(true, links, "a")).toBeNull();
    // Only an incoming arrow (b <- a): b has nothing to start along.
    expect(startBlocker(true, links, "b")).toBe("no-link");
    expect(startBlocker(false, links, "b")).toBe("no-link");
    expect(startBlocker(false, links, "a")).toBe("no-agent");
    const off = patchLink(links, "L1", { enabled: false });
    expect(startBlocker(true, off, "a")).toBe("no-link");
  });

  it("instruction_is_trimmed_and_clipped_by_code_point", () => {
    let l = withLink([], "a", "b", "L1");
    expect(l[0]).not.toHaveProperty("instruction");
    l = patchLink(l, "L1", { instruction: "  review only  " });
    expect(l[0].instruction).toBe("review only");
    const long = "😀".repeat(600);
    expect([...patchLink(l, "L1", { instruction: long })[0].instruction!].length).toBe(500);
    expect(patchLink(l, "L1", { enabled: false })[0].instruction).toBe("review only");
  });
  it("link_targets_lists_other_terminals_and_keeps_existing_links_greyed", () => {
    const links = withLink([], "a", "b", "L1");
    const term = (id: string) => id !== "f";
    const panels = [
      { id: "a", title: "A" },
      { id: "b", title: "B" },
      { id: "c", title: "C" },
      { id: "f", title: "Files" },
    ];
    expect(linkTargets(links, "a", panels, term)).toEqual([
      { id: "b", title: "B", refusal: "duplicate" },
      { id: "c", title: "C", refusal: null },
    ]);
    // The reverse direction of an existing link is allowed, as for a drag.
    expect(linkTargets(links, "b", panels, term).find((t) => t.id === "a")?.refusal).toBeNull();
    expect(linkTargets([], "a", [{ id: "a", title: "A" }], term)).toEqual([]);
  });});
