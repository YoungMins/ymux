import { describe, it, expect } from "vitest";
import { viewerTabAction } from "./viewerTab";

describe("viewerTabAction", () => {
  it("creates a viewer tab the first time", () => {
    expect(viewerTabAction(undefined, ["a", "b"])).toEqual({ kind: "create" });
  });

  it("reuses the registered tab while it is still a member of the group", () => {
    expect(viewerTabAction("v", ["a", "v", "b"])).toEqual({
      kind: "reuse",
      paneId: "v",
    });
  });

  it("creates again once the registered tab has been closed", () => {
    expect(viewerTabAction("v", ["a", "b"])).toEqual({ kind: "create" });
  });

  it("creates for an empty group", () => {
    expect(viewerTabAction("v", [])).toEqual({ kind: "create" });
  });
});

import { viewerAction, viewerKey, viewerKeyIsOf } from "./viewerTab";

describe("viewer reuse by kind", () => {
  const kinds: Record<string, string> = { e: "editor", i: "image", b: "embedded_browser" };
  const kindOf = (id: string) => kinds[id];

  it("reuses a live viewer of the wanted kind", () => {
    expect(viewerAction("i", ["a", "i"], kindOf, "image")).toEqual({ kind: "reuse", paneId: "i" });
    expect(viewerAction("e", ["a", "e"], kindOf, "editor")).toEqual({ kind: "reuse", paneId: "e" });
  });

  it("creates when the registered panel is another kind or gone", () => {
    expect(viewerAction("e", ["a", "e"], kindOf, "image")).toEqual({ kind: "create" });
    expect(viewerAction("i", ["a"], kindOf, "image")).toEqual({ kind: "create" });
    expect(viewerAction(undefined, ["a"], kindOf, "image")).toEqual({ kind: "create" });
  });

  it("keys one anchor's viewers apart by kind", () => {
    expect(viewerKey("a", "editor")).not.toBe(viewerKey("a", "image"));
    expect(viewerKeyIsOf(viewerKey("a", "image"), "a")).toBe(true);
    expect(viewerKeyIsOf(viewerKey("ab", "image"), "a")).toBe(false);
  });
});
