// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../ipc/bridge", () => ({ api: { loadSyntaxTheme: () => Promise.reject(new Error("none")) } }));
const { highlight, shellSpans, spansFor } = await import("./highlight");

const read = (code: string, spans: [number, number, string][] | null): string[] =>
  (spans ?? []).map(([a, b, c]) => `${c.replace("chat-syn--", "")}:${code.slice(a, b)}`);

afterEach(() => document.body.replaceChildren());

describe("code fence colours", () => {
  it("reads a command: program, flags, strings, variables, comments", () => {
    const code = '# run it\nA=1 npm test --watch "a b" $HOME | tee out#1';
    expect(read(code, shellSpans(code))).toEqual([
      "comment:# run it", "function:npm", "number:--watch", 'string:"a b"', "variable:$HOME", "punctuation:|", "function:tee",
    ]);
  });

  it("gives ordered, separate spans, also for unfinished quotes", () => {
    for (const code of ['echo "never closed', "a && b; c > d < e", "$ npm i\n\\", "'", "${x", ""]) {
      let at = 0;
      for (const [from, to] of shellSpans(code)) {
        expect(from).toBeGreaterThanOrEqual(at);
        expect(to).toBeGreaterThan(from);
        at = to;
      }
      expect(at).toBeLessThanOrEqual(code.length);
    }
  });

  it("stops a session's apostrophe at its line; a script's string may span lines", async () => {
    const session = "$ make\nit's done\n$ ls";
    expect(read(session, await spansFor("console", session))).toEqual([
      "comment:$", "function:make", "function:it", "string:'s done", "comment:$", "function:ls",
    ]);
    const script = "echo 'a\nb'";
    expect(read(script, await spansFor("bash", script))).toEqual(["function:echo", "string:'a\nb'"]);
  });

  it("reads an unclosed ${ once, to the end of its line", () => {
    const code = "echo ${A} ${B ${C\nls";
    expect(read(code, shellSpans(code))).toEqual(["function:echo", "variable:${A}", "variable:${B ${C", "function:ls"]);
    const many = "${".repeat(10_000);
    expect(shellSpans(many)).toEqual([[0, many.length, "chat-syn--variable"]]);
  });

  it("uses the editor's grammars, and leaves an unknown language plain", async () => {
    const code = "const a = 'x'; // y";
    expect(read(code, await spansFor("ts", code))).toEqual(expect.arrayContaining(["keyword:const", "string:'x'", "comment:// y"]));
    expect(await spansFor("brainfuck", code)).toBeNull();
  });

  it("never changes the text of a block", async () => {
    const el = document.createElement("code");
    const code = "def f(x):\n    return \"<b>\" + x\n";
    el.textContent = code;
    document.body.append(el);
    await highlight(el, "python");
    expect(el.textContent).toBe(code);
    expect(el.querySelector("b")).toBeNull();
    expect(el.querySelector(".chat-syn--keyword")?.textContent).toBe("def");
  });
});
