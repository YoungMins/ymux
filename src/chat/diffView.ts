// One change as a diff card body: old and new line numbers, added and removed
// lines washed with the theme's status colours.

import type { ChatDiff } from "./host";
import { h } from "./dom";

export function diffStat(added: number, removed: number): HTMLElement {
  const s = h("span", "chat-stat");
  if (added > 0) s.appendChild(h("span", "chat-stat__add", `+${added}`));
  if (removed > 0) s.appendChild(h("span", "chat-stat__del", `-${removed}`));
  return s;
}

export function diffView(diff: ChatDiff): HTMLElement {
  const box = h("div", "chat-diff");
  const table = h("div", "chat-diff__lines");
  diff.hunks.forEach((hunk, i) => {
    if (hunk.path && hunk.path !== diff.hunks[i - 1]?.path) table.appendChild(h("div", "chat-diff__file", hunk.path));
    else if (i > 0) table.appendChild(h("div", "chat-diff__gap", "⋯"));
    // A start of 0 is an unknown one: no number rather than a wrong one.
    const num = (known: number, n: number): string => (known > 0 ? String(n) : "");
    let a = hunk.old_start;
    let b = hunk.new_start;
    for (const line of hunk.lines) {
      const sign = line[0];
      const row = h("div", `chat-diff__row${sign === "+" ? " chat-diff__row--add" : sign === "-" ? " chat-diff__row--del" : ""}`);
      const old = h("span", "chat-diff__num", sign === "+" ? "" : num(hunk.old_start, a++));
      const neu = h("span", "chat-diff__num", sign === "-" ? "" : num(hunk.new_start, b++));
      row.append(old, neu, h("span", "chat-diff__sign", sign === " " ? "" : (sign ?? "")), h("span", "chat-diff__text", line.slice(1)));
      table.appendChild(row);
    }
  });
  box.appendChild(table);
  return box;
}
