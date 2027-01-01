// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { TerminalPane } from "../terminal/TerminalPane";
import { WorkspaceManager } from "./WorkspaceManager";

function make(chatOn: boolean, outcome: string, agent: string | null = "claude") {
  const pane = Object.create(TerminalPane.prototype);
  Object.assign(pane, { chatMode: chatOn });
  const m = Object.create(WorkspaceManager.prototype);
  const chatUnsent = new Set<string>();
  const modelUnsent = new Map<string, number>();
  Object.assign(m, {
    chatUnsent,
    modelUnsent,
    findPaneById: () => pane,
    chatHostFor: () => ({
      agent: () => agent,
      send: async () => {
        if (outcome === "typed") chatUnsent.add("p");
        return outcome;
      },
    }),
  });
  return { send: () => m.sendHotKeyPrompt("p", "hi") as Promise<string> | null, chatUnsent, modelUnsent };
}

describe("shared hotkey send", () => {
  it("is null without an agent", () => {
    expect(make(false, "sent", null).send()).toBeNull();
  });

  it("does not leave a terminal-view pane blocked after a withheld Enter", async () => {
    const terminal = make(false, "typed");
    await terminal.send();
    expect(terminal.chatUnsent.has("p")).toBe(false);
    expect(terminal.modelUnsent.has("p")).toBe(true);

    // The chat view clears its own.
    const chat = make(true, "typed");
    await chat.send();
    expect(chat.chatUnsent.has("p")).toBe(true);
  });
});
