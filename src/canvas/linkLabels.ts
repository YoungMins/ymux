// Peer labels for agent links (pure): the names an agent can put in `to="..."`.
import type { AgentLink, Uuid } from "../types";

export const LABEL_MAX = 40;

/** A pane title made safe to quote in the protocol text: no control/format chars, quotes, commas or brackets. */
export function cleanLabel(title: string): string {
  const s = title
    .replace(/\s/g, " ")
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}"'`“”‘’,[\](){}<>]/gu, "")
    .replace(/ +/g, " ")
    .trim();
  const clipped = [...s].slice(0, LABEL_MAX).join("").trim();
  return clipped === "" ? "Agent" : clipped;
}

/** `taken` holds lower-cased labels. */
export function uniqueLabel(base: string, taken: ReadonlySet<string>): string {
  if (!taken.has(base.toLowerCase())) return base;
  for (let n = 2; ; n++) {
    const candidate = `${base} #${n}`;
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
}

/**
 * Labels of every pane linked to `pane`, directly or not. Numbered in id order,
 * so a pane is called the same whoever sends or starts.
 */
export function componentLabels(
  pane: Uuid,
  links: readonly AgentLink[],
  titleOf: (id: Uuid) => string,
): Map<Uuid, string> {
  const reach = new Set<Uuid>([pane]);
  // A Set visits what is added while it is walked.
  for (const p of reach) {
    for (const l of links) {
      if (!l.enabled) continue;
      if (l.from === p) reach.add(l.to);
      if (l.to === p) reach.add(l.from);
    }
  }
  const labels = new Map<Uuid, string>();
  const taken = new Set<string>();
  for (const p of [...reach].sort()) {
    const label = uniqueLabel(cleanLabel(titleOf(p)), taken);
    taken.add(label.toLowerCase());
    labels.set(p, label);
  }
  return labels;
}
