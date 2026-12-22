// Assistant text as markdown, safe to put in the main webview: the editor's
// sanitiser, then everything that could fetch is taken out before the nodes
// are adopted into the document, code blocks get a bar (and colours once they
// are seen) and tables scroll.

import { codePath } from "./fileLink";
import { h, iconButton, setLabel, tr } from "./dom";

export type Markdown = typeof import("../editor/markdown");

let loading: Promise<Markdown> | null = null;

export function loadMarkdown(): Promise<Markdown> {
  loading ??= import("../editor/markdown").catch((e: unknown) => {
    loading = null;
    throw e;
  });
  return loading;
}

/// Nothing rendered from a transcript may cause a network request.
export function scrub(root: ParentNode): void {
  for (const img of root.querySelectorAll("img")) {
    if (/^data:image\//i.test(img.getAttribute("src") ?? "")) img.removeAttribute("srcset");
    else img.replaceWith(document.createTextNode(img.getAttribute("alt") ?? ""));
  }
  for (const el of root.querySelectorAll("picture, source, video, audio, track, input[type=image]")) el.remove();
  for (const el of root.querySelectorAll("[src]:not(img), [poster], [background], [ping], [srcset]")) {
    for (const attr of ["src", "poster", "background", "ping", "srcset"]) {
      if (!(el.tagName === "IMG" && attr === "src")) el.removeAttribute(attr);
    }
  }
}

/// A longer block stays plain.
const HIGHLIGHT_MAX = 20_000;
const waiting = new WeakMap<Element, string>();
let seen: IntersectionObserver | null = null;

function highlightWhenSeen(code: HTMLElement, lang: string): void {
  if (!lang || (code.textContent ?? "").length > HIGHLIGHT_MAX || typeof IntersectionObserver === "undefined") return;
  seen ??= new IntersectionObserver(
    (entries) => {
      for (const e of entries) {
        if (!e.isIntersecting) continue;
        seen!.unobserve(e.target);
        void import("./highlight").then((m) => m.highlight(e.target as HTMLElement, waiting.get(e.target) ?? ""), () => undefined);
      }
    },
    { rootMargin: "200px" },
  );
  waiting.set(code, lang);
  seen.observe(code);
}

function codeBlock(pre: HTMLPreElement, lang: string, copy: (text: string) => void): HTMLElement {
  const box = h("div", "chat-code");
  const bar = h("div", "chat-code__bar");
  bar.appendChild(h("span", "chat-code__lang", lang));
  const b = iconButton("copy", tr("chat.copy"), "chat-iconbtn chat-code__copy");
  b.addEventListener("click", () => copy(pre.textContent ?? ""));
  bar.appendChild(b);
  box.append(bar, pre);
  highlightWhenSeen(pre.querySelector("code") ?? pre, lang);
  return box;
}

// The sanitiser drops an href that looks like it has a scheme: `C:/x` and
// `a.ts:12`. A leading "./" keeps those (fileLink takes it off again). Code is
// left as written.
const CODE = /(```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$)|`[^`\n]*`)/;
const TARGET = /(\]\(\s*<?)(?=[A-Za-z]:[\\/]|[^\s()<>/\\:#]+\.[A-Za-z0-9]+:\d)/g;

function keepFileTargets(text: string): string {
  return text.replace(/\r\n?/g, "\n")
    .split(CODE)
    .map((part, i) => (i % 2 ? part : part.replace(TARGET, "$1./").replace(TAG_LINE, ownTag)))
    .join("");
}

/// Agents wrap sections in tags of their own (`<analysis>`, `<results>`) on
/// lines of their own. Markdown would take such a line as the start of an HTML
/// block and leave all that follows as raw text, so it is shown as written, in
/// a paragraph of its own.
const TAG_LINE = /^ {0,3}<\/?([A-Za-z][\w-]*)\s*>[ \t]*$/gm;

function ownTag(line: string, name: string): string {
  const known = !name.includes("-") && !(document.createElement(name) instanceof HTMLUnknownElement);
  return known ? line : `\n${line.trim().replace("<", "&lt;").replace(">", "&gt;")}\n`;
}

/// Inline code that is one file path opens it.
function linkCode(root: ParentNode): void {
  for (const code of root.querySelectorAll("code")) {
    if (code.closest("pre, a")) continue;
    const path = codePath(code.textContent ?? "");
    if (!path) continue;
    code.classList.add("chat-path");
    code.tabIndex = 0;
    code.setAttribute("role", "link");
    setLabel(code, tr("chat.openFile", { path }));
  }
}

/// The sanitised nodes of `text`, ready to adopt.
export function renderInto(md: Markdown, target: HTMLElement, text: string, copy: (text: string) => void): void {
  const frag = md.renderMarkdownFragment(keepFileTargets(text));
  scrub(frag);
  linkCode(frag);
  for (const table of frag.querySelectorAll("table")) {
    const wrap = h("div", "chat-tablewrap");
    table.replaceWith(wrap);
    wrap.appendChild(table);
  }
  for (const pre of [...frag.querySelectorAll("pre")]) {
    const lang = /language-([\w+-]+)/.exec(pre.querySelector("code")?.className ?? "")?.[1] ?? "";
    const place = document.createComment("");
    pre.replaceWith(place);
    place.replaceWith(codeBlock(pre, lang, copy));
  }
  target.replaceChildren(frag);
  target.classList.add("chat-md");
}
