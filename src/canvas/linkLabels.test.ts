import { describe, expect, it } from "vitest";
import { componentLabels, cleanLabel, uniqueLabel } from "./linkLabels";
import { patchLink, withLink } from "./linkModel";

describe("link labels", () => {
  it("clean_label", () => {
    expect(cleanLabel(' Rev"iew[er],\n (x)​ ')).toBe("Reviewer x");
    expect(cleanLabel(" \u0007 ")).toBe("Agent");
    expect([...cleanLabel("é".repeat(60))].length).toBe(40);
  });
  it("unique_label_is_case_insensitive_and_skips_taken_suffixes", () => {
    expect(uniqueLabel("Rev", new Set())).toBe("Rev");
    expect(uniqueLabel("rev", new Set(["rev"]))).toBe("rev #2");
    expect(uniqueLabel("Rev", new Set(["rev", "rev #2"]))).toBe("Rev #3");
  });
  it("component_labels_number_in_id_order_whoever_asks", () => {
    const links = withLink(withLink(withLink([], "A", "C", "L1"), "A", "B", "L2"), "D", "B", "L3");
    const titles: Record<string, string> = { A: "Lead", B: "Reviewer", C: "reviewer", D: "Lead" };
    for (const from of ["A", "C", "D"]) {
      expect([...componentLabels(from, links, (id) => titles[id])]).toEqual([
        ["A", "Lead"],
        ["B", "Reviewer"],
        ["C", "reviewer #2"],
        ["D", "Lead #2"],
      ]);
    }
  });
  it("component_labels_skip_disabled_links_and_unconnected_panes", () => {
    const links = patchLink(withLink(withLink(withLink([], "A", "B", "L1"), "A", "C", "L2"), "X", "Y", "L3"), "L2", { enabled: false });
    expect([...componentLabels("A", links, (id) => id)].map(([p]) => p)).toEqual(["A", "B"]);
  });
});
