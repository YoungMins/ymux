import { describe, expect, it, vi } from "vitest";
import {
  ChatReadyLatch,
  startChatRow,
  LEAD_GRACE_MS,
  LeadGrace,
  chatAvailable,
  chatOpenTarget,
  chatSendOutcome,
  effectiveMode,
  splitAttachments,
  toggledViewMode,
  type ChatModeInput,
} from "./chatMode";

const base: ChatModeInput = {
  switchOn: true,
  viewMode: "chat",
  defaultAgents: [],
  lead: "claude",
  isManager: false,
  ready: true,
};

describe("effectiveMode", () => {
  it("is inert with the switch off, whatever is saved", () => {
    expect(effectiveMode({ ...base, switchOn: false, defaultAgents: ["claude"] })).toBe("terminal");
    expect(chatAvailable({ ...base, switchOn: false })).toBe(false);
  });

  it("falls back to the terminal when the agent exits, keeps the manager a terminal", () => {
    expect(effectiveMode(base)).toBe("chat");
    expect(effectiveMode({ ...base, lead: null })).toBe("terminal");
    expect(effectiveMode({ ...base, lead: "gemini" })).toBe("terminal");
    expect(effectiveMode({ ...base, isManager: true })).toBe("terminal");
  });

  it("opens a default agent as chat unless the panel chose the terminal", () => {
    const d = { ...base, viewMode: "", defaultAgents: ["codex"], lead: "codex" };
    expect(effectiveMode(d)).toBe("chat");
    expect(effectiveMode({ ...d, viewMode: "terminal" })).toBe("terminal");
    expect(effectiveMode({ ...d, lead: "agy" })).toBe("terminal");
  });

  it("waits for a clear screen", () => {
    expect(effectiveMode({ ...base, ready: false })).toBe("terminal");
  });

  it("toggles away from what is shown", () => {
    expect(toggledViewMode("chat")).toBe("terminal");
    expect(toggledViewMode("terminal")).toBe("chat");
  });
});

describe("ChatReadyLatch", () => {
  it("opens once the screen is clear and stays open through later menus", () => {
    const l = new ChatReadyLatch();
    expect(l.observe("p", "claude", () => true)).toBe(false);
    expect(l.observe("p", "claude", () => false)).toBe(true);
    const blocked = vi.fn(() => true);
    expect(l.observe("p", "claude", blocked)).toBe(true);
    expect(blocked).not.toHaveBeenCalled();
  });

  it("closes again when the agent exits or changes", () => {
    const l = new ChatReadyLatch();
    l.open("p", "claude");
    expect(l.observe("p", "codex", () => true)).toBe(false);
    l.open("p", "claude");
    expect(l.observe("p", null, () => false)).toBe(false);
    expect(l.observe("p", "claude", () => true)).toBe(false);
  });
});

describe("LeadGrace", () => {
  it("bridges the gap /clear leaves, only for a shown chat and only so long", () => {
    const g = new LeadGrace();
    expect(g.observe("p", null, true, 0)).toBeNull();
    expect(g.observe("p", "claude", true, 0)).toBe("claude");
    expect(g.observe("p", null, true, 1000)).toBe("claude");
    expect(g.observe("p", null, true, 999 + LEAD_GRACE_MS)).toBe("claude");
    expect(g.observe("p", null, true, 1000 + LEAD_GRACE_MS)).toBeNull();
    g.observe("p", "claude", false, 0);
    expect(g.observe("p", null, false, 1)).toBeNull();
  });
});

describe("chatSendOutcome", () => {
  it("maps the prompt's results", () => {
    expect(chatSendOutcome("sent", "sent")).toBe("sent");
    expect(chatSendOutcome("queued", null)).toBe("queued");
    expect(chatSendOutcome("failed", "pasted")).toBe("typed");
    expect(chatSendOutcome("waiting", null)).toBe("blocked");
    expect(chatSendOutcome("blocked", null)).toBe("blocked");
    expect(chatSendOutcome("gone", null)).toBe("no-agent");
    expect(chatSendOutcome("failed", "no-paste")).toBe("failed");
  });

  it("splits attachments four and four", () => {
    const p = ["1", "2", "3", "4", "5"];
    expect(splitAttachments(p)).toEqual([["1", "2", "3", "4"], ["5"]]);
    expect(splitAttachments(Array(9).fill("x"))).toBeNull();
  });
});

describe("chatOpenTarget", () => {
  const at = (absolute: string, is_dir = false) => async () => ({ absolute, is_dir });

  it("keeps a file in ymux whatever its type, never the OS default", async () => {
    expect(await chatOpenTarget("a.bat", at("C:\\r\\a.bat"))).toEqual({ kind: "editor", path: "C:\\r\\a.bat" });
    expect((await chatOpenTarget("p.html", at("/r/p.html"))).kind).toBe("editor");
    expect((await chatOpenTarget("p.PNG", at("/r/p.PNG"))).kind).toBe("image");
    expect((await chatOpenTarget("src", at("/r/src", true))).kind).toBe("reveal");
  });

  it("is missing when the probe refuses, fails or must not be asked", async () => {
    expect(await chatOpenTarget("\\\\host\\share\\x", async () => null)).toEqual({ kind: "missing" });
    const reject = async () => Promise.reject(new Error("busy"));
    expect((await chatOpenTarget("x", reject)).kind).toBe("missing");
    const probe = vi.fn(at("/x"));
    expect((await chatOpenTarget("a\u0007b", probe)).kind).toBe("missing");
    expect(probe).not.toHaveBeenCalled();
  });
});

describe("startChatRow", () => {
  const agent = (id: string) => ({ id, name: id, program: id, path: "", bypass_args: [`--${id}`], powershell_only: false, note: "" });
  const base = {
    switchOn: true,
    isTerminal: true,
    isManager: false,
    lead: null,
    running: true,
    busy: false,
    prompt: "free" as const,
    detected: [agent("gemini"), agent("codex"), agent("claude")],
    family: "posix" as const,
  };

  it("offers the installed chat agents with the launcher's command", () => {
    expect(startChatRow(base)).toEqual({
      kind: "agents",
      agents: [
        { id: "claude", label: "Claude", command: "claude --claude" },
        { id: "codex", label: "GPT (Codex)", command: "codex --codex" },
      ],
    });
  });

  it("hides or greys the row", () => {
    for (const o of [{ switchOn: false }, { isTerminal: false }, { isManager: true }, { lead: "claude" }]) {
      expect(startChatRow({ ...base, ...o })).toEqual({ kind: "hidden" });
    }
    const cases = [
      [{ lead: "gemini" }, "otherAgent"],
      [{ running: false }, "notRunning"],
      [{ busy: true }, "busy"],
      [{ prompt: "taken" }, "notAtPrompt"],
      [{ prompt: "unknown" }, "noPrompt"],
      [{ detected: null }, "wait"],
      [{ detected: [agent("gemini")] }, "noAgent"],
    ] as const;
    for (const [o, reason] of cases) expect(startChatRow({ ...base, ...o })).toEqual({ kind: "disabled", reason });
  });
});
