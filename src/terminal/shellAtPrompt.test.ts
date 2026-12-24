// @vitest-environment jsdom
import { Terminal } from "@xterm/xterm";
import { describe, expect, it } from "vitest";
import { noteWrite, resetInput } from "./inputDraft";
import { TerminalPane } from "./TerminalPane";

/// A link message must not be typed into a shell, and must never be held from
/// an agent in the foreground.
describe("TerminalPane.atShellPrompt", () => {
  let n = 0;
  function rig() {
    const id = `shell${n++}`;
    resetInput(id);
    const term = new Terminal({ cols: 80, rows: 24, allowProposedApi: true });
    const pane = Object.assign(Object.create(TerminalPane.prototype) as object, { id, term, spawned: true, promptMark: null }) as unknown as TerminalPane;
    term.parser.registerOscHandler(7, (d) => (pane.noteShellReport(d), false));
    term.onWriteParsed(() => pane.watchPrompt());
    const out = (s: string) => new Promise<void>((done) => term.write(s, done));
    const prompt = () => out("\x1b]7;file://box/home\x07\r\n$ ");
    const agent = () => out("\r\n Claude Code\r\n\r\n----\r\n> \r\n----\r\n ? for shortcuts");
    return { id, term, pane, out, prompt, agent, type: (s: string) => noteWrite(id, s) };
  }

  it("is true for a shell at its prompt with an agent in the background", async () => {
    const r = rig();
    expect(r.pane.atShellPrompt()).toBe(false);
    await r.prompt();
    r.type("claude -p hi &\r");
    await r.out("claude -p hi &\r\n[1] 1234\r\n");
    await r.prompt();
    expect(r.pane.atShellPrompt()).toBe(true);
    // Half-typed at the shell is still the shell.
    r.type("gi");
    await r.out("gi");
    expect(r.pane.atShellPrompt()).toBe(true);
  });

  it("is true after Ctrl+Z, with the suspended agent's box still on screen", async () => {
    const r = rig();
    await r.prompt();
    r.type("claude\r");
    await r.out("claude");
    await r.agent();
    r.type("\x1a");
    await r.out("\r\nsuspended\r\n");
    await r.prompt();
    expect(r.pane.atShellPrompt()).toBe(true);
  });

  it("is false for an agent in the foreground, typed after the prompt", async () => {
    const r = rig();
    await r.prompt();
    // Also when it has drawn nothing yet.
    r.type("claude\r");
    expect(r.pane.atShellPrompt()).toBe(false);
    await r.out("claude");
    await r.agent();
    r.type("half a sentence");
    expect(r.pane.atShellPrompt()).toBe(false);
  });

  it("is false for an agent typed before the shell's first prompt (a slow profile)", async () => {
    const r = rig();
    await r.out("loading profile...\r\n");
    r.type("claude --resume x\r");
    await r.prompt();
    await r.out("claude --resume x");
    await r.agent();
    expect(r.pane.atShellPrompt()).toBe(false);
  });

  it.each([
    ["clears the screen and redraws from the top", "claude\r", "\x1b[2J\x1b[H"],
    ["was typed ahead behind another line", "cd x\rclaude\r", ""],
    ["ends in a backslash", "claude C:\\\r", ""],
  ])("is false for an agent reported after its command that %s", async (_what, typed, first) => {
    const r = rig();
    r.type(typed);
    await r.prompt();
    await r.out(`claude${first}`);
    await r.agent();
    expect(r.pane.atShellPrompt()).toBe(false);
  });

  // Launched before the first prompt; the pane then grows, scrollback
  // comes down and the UI ends higher, while the report's mark keeps its line. Nothing asked before.
  it.each([8, 10, 12])("stays false when a pane that grew by %i rows ends at the mark again", async (grow) => {
    const r = rig();
    await r.out("profile line\r\n".repeat(40));
    r.type("claude\r");
    await r.prompt();
    const ui = "claude" + "\r\n agent".repeat(11);
    await r.out(ui);
    r.term.resize(80, 24 + grow);
    // The repaint keeps the screen rows, while scrollback came down above.
    await r.out(`\x1b[13;1H\x1b[2K${ui.replaceAll("\r\n", "\r\n\x1b[2K")}\x1b[J`);
    expect(r.pane.atShellPrompt()).toBe(false);
    // The next prompt report starts over.
    await r.out("\r\n");
    await r.prompt();
    expect(r.pane.atShellPrompt()).toBe(true);
  });

  it("is false for a full-screen program and after a restart", async () => {
    const r = rig();
    await r.prompt();
    await r.out("\x1b[?1049h");
    expect(r.pane.atShellPrompt()).toBe(false);
    await r.out("\x1b[?1049l");
    expect(r.pane.atShellPrompt()).toBe(false);
    await r.prompt();
    expect(r.pane.atShellPrompt()).toBe(true);
    resetInput(r.id);
    expect(r.pane.atShellPrompt()).toBe(false);
  });
});
