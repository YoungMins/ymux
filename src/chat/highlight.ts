// Colours for code fences: the editor's grammars and the user's syntax colours.
// Loaded on the first fence that comes into view (markdownView). One block at a
// time, parsed in short slices with a pause between them, so a long transcript
// never holds up typing or scrolling.

import { highlightTree, tagHighlighter, tags } from "@lezer/highlight";
import type { LanguageSupport } from "@codemirror/language";
import { loadLanguage } from "../editor/languages";
import { languageForPath, type LangId } from "../editor/editorModel";
import { DEFAULT_SYNTAX, safeHex, syntaxRules } from "../editor/theme";
import { onAppearanceChange, resolvedAppearance } from "../appearance/appearance";
import { syntaxFor } from "../appearance/palette";
import type { SyntaxColors } from "../settings/types";
import { api } from "../ipc/bridge";
import { chatColor, readableOn } from "./chatColors";

/// Longest stretch of parsing without giving the page a turn.
const SLICE_MS = 6;

const NAMES: Record<string, LangId> = {
  javascript: "javascript",
  typescript: "typescript",
  python: "python",
  rust: "rust",
  json5: "json",
  scss: "css",
  xml: "html",
};
const SHELLS = new Set(["sh", "bash", "zsh", "shell", "console", "fish", "powershell", "ps1", "pwsh", "cmd", "bat", "batch"]);

type Parser = LanguageSupport["language"]["parser"];
type Tree = Parameters<typeof highlightTree>[0];
type Span = [from: number, to: number, cls: string];

const cls = (field: string): string => `chat-syn--${field}`;

const highlighter = tagHighlighter([
  ...syntaxRules(null).map((r) => ({ tag: r.tag, class: cls(r.field) })),
  { tag: [tags.heading, tags.tagName, tags.self, tags.atom], class: cls("keyword") },
  { tag: [tags.link, tags.url], class: cls("function") },
  { tag: [tags.attributeName, tags.labelName], class: cls("type_name") },
  { tag: [tags.meta, tags.processingInstruction], class: cls("comment") },
  { tag: [tags.regexp, tags.escape], class: cls("number") },
]);

/// All but escapes and strings. The closing brace is optional: without it every
/// "${" would read on to the end of its line again.
const SHELL_REST = /\$\{[^}\n]*\}?|\$[\w@?*!]+|[|&;<>()]+|\n|[^\S\n]+|[^\s"'$|&;<>()\\]+|[\s\S]/.source;

/// No grammar ships for shells: comments, strings, variables, flags, operators
/// and the word in command position are enough to read a command by. In a recorded
/// `session` most lines are output: an apostrophe there must not reach the next line.
export function shellSpans(code: string, session = false): Span[] {
  const spans: Span[] = [];
  const string = session ? /"(?:\\.|[^"\\\n])*"?|'[^'\n]*'?/.source : /"(?:\\[\s\S]|[^"\\])*"?|'[^']*'?/.source;
  const token = new RegExp(`\\\\[\\s\\S]|${string}|${SHELL_REST}`, "g");
  let command = true;
  let fresh = true;
  let lineStart = true;
  for (let m = token.exec(code); m; m = token.exec(code)) {
    const text = m[0];
    const at = m.index;
    const put = (field: string, end = at + text.length): number => spans.push([at, end, cls(field)]);
    if (text === "\n") {
      command = fresh = lineStart = true;
      continue;
    }
    if (/^\s/.test(text)) {
      fresh = true;
      continue;
    }
    if (fresh && text[0] === "#") {
      const nl = code.indexOf("\n", at);
      const end = nl < 0 ? code.length : nl;
      put("comment", end);
      token.lastIndex = end;
      continue;
    }
    if (lineStart && text === "$" && code[at + 1] === " ") put("comment");
    else if (text[0] === '"' || text[0] === "'") {
      put("string");
      command = false;
    } else if (text[0] === "$" && text.length > 1) {
      put("variable");
      command = false;
    } else if (/^[|&;<>()]/.test(text)) {
      put("punctuation");
      command = !/[<>]/.test(text);
    } else if (fresh && text[0] === "-") {
      put("number");
    } else if (text[0] !== "\\" && command && !/^\w+=/.test(text)) {
      put("function");
      command = false;
    }
    fresh = /^[|&;()]/.test(text);
    lineStart = false;
  }
  return spans;
}

function diffSpans(code: string): Span[] {
  const spans: Span[] = [];
  let at = 0;
  for (const line of code.split("\n")) {
    const end = at + line.length;
    if (/^(?:@@|diff |index |---|\+\+\+)/.test(line)) spans.push([at, end, cls("comment")]);
    else if (line[0] === "+") spans.push([at, end, "chat-syn--add"]);
    else if (line[0] === "-") spans.push([at, end, "chat-syn--del"]);
    at = end + 1;
  }
  return spans;
}

function pause(): Promise<void> {
  return new Promise((done) => {
    if (typeof requestIdleCallback === "function") requestIdleCallback(() => done(), { timeout: 400 });
    else setTimeout(done, 0);
  });
}

async function parse(parser: Parser, code: string): Promise<Tree> {
  const run = parser.startParse(code);
  for (;;) {
    const until = performance.now() + SLICE_MS;
    do {
      const tree = run.advance();
      if (tree) return tree;
    } while (performance.now() < until);
    await pause();
  }
}

/// What to colour in `code`, or null for a language nobody knows.
export async function spansFor(lang: string, code: string): Promise<Span[] | null> {
  const name = lang.toLowerCase();
  if (SHELLS.has(name)) return shellSpans(code, name === "console");
  if (name === "diff" || name === "patch") return diffSpans(code);
  const id = NAMES[name] ?? languageForPath(`x.${name}`);
  if (!id) return null;
  const { language } = (await loadLanguage(id)) as LanguageSupport;
  const spans: Span[] = [];
  highlightTree(await parse(language.parser, code), highlighter, (from, to, c) => spans.push([from, to, c]));
  return spans;
}

function selecting(el: HTMLElement): boolean {
  const sel = window.getSelection();
  return sel !== null && !sel.isCollapsed && sel.rangeCount > 0 && sel.getRangeAt(0).intersectsNode(el);
}

async function draw(el: HTMLElement, lang: string): Promise<void> {
  await pause();
  const code = el.textContent ?? "";
  const spans = await spansFor(lang, code);
  // Swapping the nodes would drop a selection being made in them.
  if (!spans || !el.isConnected || el.textContent !== code || selecting(el)) return;
  const out = document.createDocumentFragment();
  let at = 0;
  for (const [from, to, c] of spans) {
    if (from > at) out.append(code.slice(at, from));
    const span = document.createElement("span");
    span.className = c;
    span.textContent = code.slice(from, to);
    out.append(span);
    at = to;
  }
  out.append(code.slice(at));
  el.replaceChildren(out);
}

let queue: Promise<void> = Promise.resolve();

export function highlight(el: HTMLElement, lang: string): Promise<void> {
  colours();
  queue = queue.then(() => draw(el, lang)).catch(() => undefined);
  return queue;
}

// ── Colours ────────────────────────────────────────────────────────

let user: Partial<SyntaxColors> | null = null;
let started = false;

/// Custom properties on <html>, like the user's own chat colours. Each is kept
/// readable on the code surface, which is not the editor's ground.
function apply(): void {
  const root = document.documentElement;
  const shown = syntaxFor(user, DEFAULT_SYNTAX, resolvedAppearance()) ?? {};
  const ground = chatColor(getComputedStyle(root).getPropertyValue("--chat-code-bg").trim());
  for (const field of Object.keys(DEFAULT_SYNTAX) as (keyof SyntaxColors)[]) {
    const colour = safeHex(shown[field], DEFAULT_SYNTAX[field]);
    root.style.setProperty(`--chat-syn-${field}`, ground ? readableOn(colour, ground) : colour);
  }
}

function colours(): void {
  if (started) return;
  started = true;
  apply();
  onAppearanceChange(apply);
  // The view goes through its host for all else; this is the app's palette,
  // which the editor reads the same way.
  api.loadSyntaxTheme().then(
    (theme) => {
      user = theme.syntax ?? null;
      apply();
    },
    () => undefined,
  );
}
