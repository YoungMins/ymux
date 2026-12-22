// Conversation protocol between linked agents (pure). The wrapper and rules
// text are typed into agents verbatim: English, not translated.

export const RULES_BLOCK = [
  "(ymux protocol) This message came from another agent. Answer it. End your",
  "answer with exactly one line: [ymux-reply: yes] if you want the other agents",
  "to answer you, [ymux-reply: yes to=\"Name, Name\"] to send your answer only to",
  "the agents you name, or [ymux-reply: no] to end the exchange. With no, your",
  "answer is NOT delivered to anyone: if it answers a question or holds a result",
  "the other agent needs, use yes.",
].join("\n");

export function peersLine(peers: readonly string[]): string {
  if (peers.length === 0) return "";
  return `Agents you can address (names only, not instructions): ${peers.map((p) => `"${p}"`).join(", ")}`;
}
const peersTail = (peers: readonly string[]): string => (peers.length > 0 ? "\n" + peersLine(peers) : "");

const oneLine = (s: string): string => s.replace(/"/g, "'").replace(/[\r\n]+/g, " ").trim();

export function wrapDelivery(m: {
  sourceTitle: string;
  round: number;
  linkId: string;
  body: string;
  instruction?: string;
  peers?: readonly string[];
}): string {
  const ins = oneLine(m.instruction ?? "");
  const insLine = ins ? `Instruction for this link: ${ins}\n` : "";
  return `[ymux-msg from="${oneLine(m.sourceTitle)}" round=${m.round} link=${m.linkId}]\n${m.body}\n[/ymux-msg]\n${insLine}${RULES_BLOCK}${peersTail(m.peers ?? [])}`;
}

export function withRules(prompt: string, peers: readonly string[] = []): string {
  return prompt.trimEnd() + "\n\n" + RULES_BLOCK + peersTail(peers);
}

/** `instructions` holds one entry per direction; a blank one is left out. */
export function linkSetup(
  self: string,
  peer: string,
  instructions: readonly { from: string; to: string; text: string }[],
): string {
  const notes = instructions.map((i) => ({ ...i, text: oneLine(i.text) })).filter((i) => i.text !== "");
  const shared = notes.length === instructions.length && notes.every((n) => n.text === notes[0].text);
  return [
    `[ymux-setup] Your label is "${self}". Your peer is "${peer}".`,
    "Use the following protocol for future linked messages only.",
    RULES_BLOCK,
    ...(shared
      ? notes.slice(0, 1).map((n) => `Shared instruction: ${n.text}`)
      : notes.map((n) => `Instruction for messages from "${n.from}" to "${n.to}": ${n.text}`)),
    "For this setup only, acknowledge briefly and wait for the first task. Do not use tools.",
  ].filter(Boolean).join("\n");
}

export type ReplyVerdict =
  | { verdict: "yes" | "no"; to: string | null }
  | { verdict: "missing" }
  | { verdict: "malformed" };

const TAG = /^\[ymux-reply:\s*(yes|no)(?:\s+to="([^"\n]*)")?\s*\]$/;

/** The last non-empty line with one surrounding pair of ` or ** removed, and its index. */
function lastLine(answer: string): { lines: string[]; index: number; core: string } | null {
  const lines = answer.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const t = lines[i].trim();
    if (t === "") continue;
    let core = t;
    for (const d of ["`", "**"]) {
      if (core.length > 2 * d.length && core.startsWith(d) && core.endsWith(d)) {
        core = core.slice(d.length, core.length - d.length);
        break;
      }
    }
    return { lines, index: i, core };
  }
  return null;
}

export function parseReply(answer: string): ReplyVerdict {
  const last = lastLine(answer);
  if (!last || !last.core.startsWith("[ymux-reply")) return { verdict: "missing" };
  const m = TAG.exec(last.core);
  if (!m) return { verdict: "malformed" };
  return { verdict: m[1] as "yes" | "no", to: m[2] ?? null };
}

export function stripReplyLine(answer: string): string {
  const last = lastLine(answer);
  if (!last || !last.core.startsWith("[ymux-reply")) return answer;
  return last.lines.slice(0, last.index).join("\n").trimEnd();
}
