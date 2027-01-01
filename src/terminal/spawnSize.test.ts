// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";

const calls = vi.hoisted(() => ({ spawn: vi.fn(), resize: vi.fn(async () => undefined) }));
vi.mock("../ipc/bridge", async (original) => {
  const real = await original<typeof import("../ipc/bridge")>();
  const off = async () => () => undefined;
  return {
    ...real,
    api: { ...real.api, spawnPane: calls.spawn, resizePane: calls.resize, getPaneCwd: async () => null },
    onPaneData: off,
    onPaneExit: off,
    onPaneCwd: off,
  };
});

import { TerminalPane } from "./TerminalPane";

describe("a pane whose grid changes while it spawns", () => {
  it("gives the PTY the new size once it exists", async () => {
    const term = { cols: 80, rows: 24, write: vi.fn(), writeln: vi.fn() };
    calls.spawn.mockImplementation(async () => {
      term.rows = 22;
    });
    const pane = Object.create(TerminalPane.prototype);
    Object.assign(pane, {
      id: "p",
      spec: { id: "p", env: [] },
      opts: {},
      term,
      fit: { fit: vi.fn() },
      unlisteners: [],
      spawnGen: 0,
      disposed: false,
    });
    await pane.doSpawn(true);
    expect(calls.spawn).toHaveBeenCalledWith(expect.objectContaining({ rows: 24 }));
    expect(calls.resize).toHaveBeenCalledWith(expect.objectContaining({ id: "p", rows: 22, cols: 80 }));
  });
});
