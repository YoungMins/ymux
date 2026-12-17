import { describe, expect, it } from "vitest";
import type { DetectedAgent } from "../types";
import { newPanelItems, PANEL_KINDS } from "./newPanelModel";

const agent = (over: Partial<DetectedAgent> = {}): DetectedAgent => ({
  id: "claude",
  name: "Claude Code",
  program: "claude",
  path: null,
  bypass_args: ["--dangerously-skip-permissions"],
  note: null,
  powershell_only: false,
  ...over,
});

describe("newPanelItems", () => {
  const items = newPanelItems(
    [agent(), agent({ id: "codex", name: "Codex", program: "codex" })],
    "powershell",
    ["cmd", "pwsh", "bash"],
    "pwsh",
  );

  it("lists agents, then terminals (default shell first), then the panel kinds", () => {
    expect(items.map((i) => i.type)).toEqual([
      "agent", "agent", "terminal", "terminal", "terminal", ...PANEL_KINDS.map(() => "panel"),
    ]);
    expect(items.filter((i) => i.type === "terminal").map((i) => (i.type === "terminal" ? i.shell : ""))).toEqual([
      "pwsh", "cmd", "bash",
    ]);
  });

  it("offers every panel kind in the one order the menus and the palette share", () => {
    const kinds = items.flatMap((i) => (i.type === "panel" ? [i.kind] : []));
    expect(kinds).toEqual(["files", "editor", "git", "browser", "memo"]);
  });

  it("gives every item a distinct id and the shortcuts only to the terminal and the memo", () => {
    expect(new Set(items.map((i) => i.id)).size).toBe(items.length);
    const withKeys = items.flatMap((i) => (i.type !== "agent" && i.keybinding ? [`${i.id}:${i.keybinding}`] : []));
    expect(withKeys).toEqual(["new.terminal.pwsh:Ctrl+Shift+T", "new.memo:Ctrl+Alt+N"]);
  });

  it("leaves out an agent this shell cannot start and an empty shell name", () => {
    const only = newPanelItems([agent({ powershell_only: true })], "cmd", ["", "cmd"], "");
    expect(only.filter((i) => i.type === "agent")).toEqual([]);
    expect(only.filter((i) => i.type === "terminal").map((i) => (i.type === "terminal" ? i.shell : ""))).toEqual(["cmd"]);
  });
});
