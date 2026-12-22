// Peer labels for agent links (pure): the names an agent can put in `to="..."`.
import type { AgentLink, Uuid } from "../types";
import { outgoing } from "./linkModel";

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

/** Labels of two linked panes, the same whichever of them starts. */
export function pairLabels(a: Uuid, b: Uuid, titleOf: (id: Uuid) => string): Map<Uuid, string> {
  const [first, second] = a < b ? [a, b] : [b, a];
  const label = cleanLabel(titleOf(first));
  return new Map([
    [first, label],
    [second, uniqueLabel(cleanLabel(titleOf(second)), new Set([label.toLowerCase()]))],
  ]);
}

/** Labels for the panes a chain started at `start` can reach, in link-creation order. */
export function chainLabels(
  start: Uuid,
  links: readonly AgentLink[],
  titleOf: (id: Uuid) => string,
): Map<Uuid, string> {
  const reach = new Set<Uuid>([start]);
  const queue: Uuid[] = [start];
  while (queue.length > 0) {
    for (const l of outgoing(links, queue.shift()!)) {
      if (!reach.has(l.to)) {
        reach.add(l.to);
        queue.push(l.to);
      }
    }
  }
  const order: Uuid[] = [start];
  for (const l of links) if (l.enabled && reach.has(l.from) && !order.includes(l.to)) order.push(l.to);
  const labels = new Map<Uuid, string>();
  const taken = new Set<string>();
  for (const p of order) {
    const label = uniqueLabel(cleanLabel(titleOf(p)), taken);
    taken.add(label.toLowerCase());
    labels.set(p, label);
  }
  return labels;
}
