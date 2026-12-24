import { describe, expect, it } from "vitest";
import { afterStop, hasDraft, noSubmitSinceReport, noteShellPrompt, noteWrite, promptReports, resetInput, shellPrompt } from "./inputDraft";

let n = 0;
/// A fresh pane at its first prompt.
function pane(host = "box"): string {
  const id = `p${n++}`;
  resetInput(id);
  noteShellPrompt(id, `file://${host}/home`);
  return id;
}

describe("the shell prompt", () => {
  it("is free only while nothing was written since its report", () => {
    const id = pane();
    expect(shellPrompt(id)).toBe("free");
    // The terminal's own replies are not input.
    for (const reply of ["\x1b[I", "\x1b[O", "\x1b[3;1R", "\x1b[?1;2c"]) noteWrite(id, reply);
    expect(shellPrompt(id)).toBe("free");
    // A line recalled with Up.
    noteWrite(id, "\x1b[A");
    expect(shellPrompt(id)).toBe("taken");
    // Enter: the command runs; its end brings the next report.
    noteWrite(id, "\r");
    expect(shellPrompt(id)).toBe("taken");
    noteShellPrompt(id, "file://box/home");
    expect(shellPrompt(id)).toBe("free");
  });

  it("stays taken for typed-ahead text, a remote shell, and is unknown with no report", () => {
    const id = pane();
    noteWrite(id, "make\r");
    noteWrite(id, "git push");
    noteShellPrompt(id, "file://box/home");
    expect(shellPrompt(id)).toBe("taken");
    noteWrite(id, "\x03");
    noteShellPrompt(id, "file://box/home");
    expect(shellPrompt(id)).toBe("free");
    noteWrite(id, "ssh far\r");
    noteShellPrompt(id, "file://far/root");
    expect(shellPrompt(id)).toBe("taken");
    noteWrite(id, "exit\r");
    noteShellPrompt(id, "file://box/home");
    expect(shellPrompt(id)).toBe("free");
    resetInput(id);
    expect(shellPrompt(id)).toBe("unknown");
  });
});

describe("the draft", () => {
  it("is anything written since the last submit", () => {
    const id = pane();
    const writes: [string, boolean][] = [
      ["hello", true],
      ["\r", false],
      // A paste, its newlines and a chunk without markers included.
      ["\x1b[200~one\rtwo", true],
      ["three\r", true],
      ["\x1b[201~", true],
      ["\r", false],
      // Newlines that are no submit.
      ["a\\", true],
      ["\r", true],
      ["\x1b\r", true],
      ["\n", true],
      // Only Ctrl+C is sure to empty the box.
      ["\x15", true],
      ["\x1b", true],
      ["\r", false],
      ["x", true],
      ["\x03", false],
      ["\x1b[A", true],
      ["npm test\r", false],
      ["ls\rmore", true],
    ];
    for (const [data, draft] of writes) {
      noteWrite(id, data);
      expect([data, hasDraft(id)]).toEqual([data, draft]);
    }
  });
});

describe("keys that type nothing", () => {
  it("start no draft, and Escape marks a possible restored prompt", () => {
    const id = pane();
    for (const key of ["\x1b", "\x1b[Z", "\x1b[C", "\x1b[1;5D", "\x1bOH", "\x1b[F", "\x1b[5~", "\x1b[6~"]) {
      noteWrite(id, key);
      expect([key, hasDraft(id)]).toEqual([key, false]);
    }
    expect(afterStop(id)).toBe(true);
    noteWrite(id, "next\r");
    expect(afterStop(id)).toBe(false);
    noteWrite(id, "\x1b[B");
    expect(hasDraft(id)).toBe(true);
  });
});

describe("one report per submitted line", () => {
  it("keeps the count of typed-ahead lines through Ctrl+C", () => {
    const id = pane();
    for (const w of ["sleep 5\r", "python\r", "\x03"]) noteWrite(id, w);
    noteShellPrompt(id, "file://box/home");
    expect(shellPrompt(id)).toBe("taken");
    noteWrite(id, "\r");
    noteShellPrompt(id, "file://box/home");
    expect(shellPrompt(id)).toBe("free");
  });

  it("stays taken until the program typed ahead has had its turn", () => {
    for (const writes of [["cd foo\rpython\r"], ["cd foo\r", "python", "\r"]]) {
      const id = pane();
      for (const w of writes) noteWrite(id, w);
      noteShellPrompt(id, "file://box/foo");
      expect(shellPrompt(id)).toBe("taken");
      // Inside python: its Enters bring no report.
      noteWrite(id, "1\r");
      noteWrite(id, "\r");
      expect(shellPrompt(id)).toBe("taken");
      // It exits, and a bare Enter at the prompt settles the count.
      noteWrite(id, "exit()\r");
      noteShellPrompt(id, "file://box/foo");
      expect(shellPrompt(id)).toBe("taken");
      noteWrite(id, "\r");
      noteShellPrompt(id, "file://box/foo");
      expect(shellPrompt(id)).toBe("free");
    }
  });
});

describe("nothing submitted since the report", () => {
  it("holds through typing without Enter, and counts every report", () => {
    const id = `s${n++}`;
    resetInput(id);
    expect([noSubmitSinceReport(id), promptReports(id)]).toEqual([false, 0]);
    noteShellPrompt(id, "file://box/home");
    for (const data of ["cla", "\x1a", "\x03", "\x1b[200~a\rb\x1b[201~", "x\\", "\r"]) noteWrite(id, data);
    expect(noSubmitSinceReport(id)).toBe(true);
    for (const submit of ["claude\r", "a\nb"]) {
      noteWrite(id, "\x03");
      noteWrite(id, submit);
      expect([submit, noSubmitSinceReport(id)]).toEqual([submit, false]);
      noteShellPrompt(id, "file://far/home");
      expect(noSubmitSinceReport(id)).toBe(true);
    }
    expect(promptReports(id)).toBe(3);
  });
});
