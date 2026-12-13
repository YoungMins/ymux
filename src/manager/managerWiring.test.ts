import { describe, expect, it } from "vitest";
import { planStart, quoteArgv } from "./managerWiring";

describe("planStart", () => {
  it("asks for agent tracking first", () => {
    expect(planStart({ workspaceId: 3, workspaceExists: true, existingPanes: [], trackingOn: false })).toEqual({
      action: "need-tracking",
    });
  });

  it("closes the Manager workspace's stale panes before spawning", () => {
    expect(planStart({ workspaceId: 3, workspaceExists: true, existingPanes: ["p1"], trackingOn: true })).toEqual({
      action: "start",
      reuseWorkspace: true,
      closePanes: ["p1"],
    });
  });

  it("creates the workspace when it is missing", () => {
    expect(planStart({ workspaceId: 3, workspaceExists: false, existingPanes: ["x"], trackingOn: true })).toEqual({
      action: "start",
      reuseWorkspace: false,
      closePanes: [],
    });
  });
});

describe("quoteArgv", () => {
  it("single-quotes for posix and prefixes & for powershell", () => {
    expect(quoteArgv(["/bin/claude", "--a", "it's"], "posix")).toBe(`'/bin/claude' '--a' 'it'\\''s'`);
    expect(quoteArgv(["C:\\x\\claude.exe", "--a"], "powershell")).toBe(`& 'C:\\x\\claude.exe' '--a'`);
  });

  it("refuses what the shell cannot be given safely", () => {
    expect(quoteArgv(["a", 'x="y"'], "cmd")).toBeNull();
    expect(quoteArgv(["a\nb"], "posix")).toBeNull();
  });
});
