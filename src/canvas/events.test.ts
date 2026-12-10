import { describe, expect, it, vi } from "vitest";
import { PaneEventBus } from "./events";

describe("PaneEventBus", () => {
  it("delivers_by_kind_and_unsubscribes", () => {
    const bus = new PaneEventBus();
    const got: string[] = [];
    const off = bus.subscribe("agent-turn-ended", (e) => got.push(e.paneId));
    bus.subscribe("user-input", () => got.push("input"));
    bus.emit({ kind: "agent-turn-ended", paneId: "p", agent: "claude", at: 1 });
    off();
    bus.emit({ kind: "agent-turn-ended", paneId: "q", agent: "claude", at: 2 });
    expect(got).toEqual(["p"]);
  });
  it("a_throwing_handler_does_not_stop_others", () => {
    const bus = new PaneEventBus();
    let ran = false;
    bus.subscribe("user-input", () => {
      throw new Error("x");
    });
    bus.subscribe("user-input", () => {
      ran = true;
    });
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    bus.emit({ kind: "user-input", paneId: "p", at: 1 });
    spy.mockRestore();
    expect(ran).toBe(true);
  });
});
