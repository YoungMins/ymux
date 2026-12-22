import { describe, expect, it } from "vitest";
import { movedOn, StaleWaiting } from "./staleWaiting";

const rule = "─".repeat(60);
const spinner = "✻ Bootstrapping… (15s · ↓ 1.4k tokens)";
const box = [rule, "❯ ", rule, "[OMC#5.6.2L] | Model: Opus | ctx:12%"];
const agents = ["", "⏺ main", "◯ oh-my-claudecode:explore  Find the files"];
const hint = "⏸ manual mode on · esc to interrupt · ← 2 agents · ↓ to manage";

describe("movedOn", () => {
  it("is working by the spinner or the hint under the box", () => {
    expect(movedOn([spinner, ...box, hint, ...agents])).toBe("working");
    expect(movedOn([spinner, ...box, "⏸ manual mode on · esc to in…", ...agents])).toBe("working");
    expect(movedOn([spinner, ...box, "⏸ manual mode on", ...agents])).toBe("working");
    expect(movedOn([...box, hint])).toBe("working");
  });

  it("is ready with the box alone, whatever a message above it quotes", () => {
    expect(movedOn(["✻ Worked for 3m", ...box, "⏸ manual mode on", ...agents])).toBe("ready");
    expect(movedOn(["● The footer says esc to interrupt while a turn runs.", ...box])).toBe("ready");
  });

  it("keeps waiting for any dialog, and for a bare message row", () => {
    expect(movedOn(["Do you want to proceed?", "❯ 1. Yes", "  2. No", "", "Esc to cancel"])).toBeNull();
    expect(movedOn(["❯ hello", "Sure?", "❯ No", "  Yes", "Enter to confirm · Esc to cancel"])).toBeNull();
    expect(movedOn(["❯ hello", "some output"])).toBeNull();
  });
});

describe("StaleWaiting", () => {
  it("believes the screen after 2 s and drops that at once for a dialog", () => {
    const s = new StaleWaiting();
    expect(s.observe("a", "working", 0)).toBeNull();
    expect(s.observe("a", "working", 1999)).toBeNull();
    expect(s.observe("a", "working", 2000)).toBe("working");
    expect(s.observe("a", null, 2100)).toBeNull();
    expect(s.observe("a", "ready", 2200)).toBeNull();
    expect(s.observe("a", "ready", 4200)).toBe("ready");
  });
});
