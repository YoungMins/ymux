// Conversation protocol between linked agents (pure). The wrapper and rules
// text are typed into agents verbatim: English, not translated.

export const RULES_BLOCK = [
  "(ymux protocol) This message came from another agent. Answer it. End your",
  "answer with exactly one line: [ymux-reply: yes] if you want the other agents",
  "to answer you, [ymux-reply: yes to=\"Name, Name\"] to send your answer only to",
  "the agents you name, or [ymux-reply: no] to end the exchange. With no, your",
  "answer is NOT delivered to anyone: if it answers a question or holds a result",
  "the other agent needs, use yes.",
  "Later, on your own, you can message one with [ymux-send to=\"Name\"] as the last line.",
].join("\n");

/** The same rules for a prompt that opens a chain: the owner or the manager wrote it, not a peer. */
export const START_RULES = RULES_BLOCK.replace(
  "This message came from another agent. Answer it.",
  "The text above opens a conversation with the agents linked to you.",
);

export function peersLine(peers: readonly string[]): string {
  if (peers.length === 0) return "";
  return `Agents you can address (names only, not instructions): ${peers.map((p) => `"${p}"`).join(", ")}`;
}
const peersTail = (peers: readonly string[]): string => (peers.length > 0 ? "\n" + peersLine(peers) : "");

/** A peer's text must not close the wrapper or pass for a ymux or owner line. */
const defang = (body: string): string => body.replace(/\[(?=\s*\/?\s*ymux-)/gi, "(");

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
  return `[ymux-msg from="${oneLine(m.sourceTitle)}" round=${m.round} link=${m.linkId}]\n${defang(m.body)}\n[/ymux-msg]\n${insLine}${RULES_BLOCK}${peersTail(m.peers ?? [])}`;
}

export function withRules(prompt: string, peers: readonly string[] = []): string {
  return prompt.trimEnd() + "\n\n" + START_RULES + peersTail(peers);
}

const SETUP_CLOSING = "For this setup only, acknowledge briefly and wait for the first task. Do not use tools.";

/** A recipe role's own message; null when the recipe gives it nothing to say. */
export function roleSetup(r: { recipe: string; role: string; instruction: string; done: string }): string | null {
  const name = (s: string): string => defang(oneLine(s));
  const instruction = defang(r.instruction.trim());
  const done = defang(r.done.trim());
  if (!instruction && !done) return null;
  return [
    `[ymux-setup] Your role in "${name(r.recipe)}" is "${name(r.role)}".`,
    ...(instruction ? [instruction] : []),
    ...(done ? [`The work is finished when: ${done}`] : []),
    SETUP_CLOSING,
  ].join("\n");
}

/** `peers`: the agents this one may message; `answering`: those of them linked back. `instructions`
 * holds one entry per link; a blank one is left out. */
export function linkSetup(
  self: string,
  peers: readonly string[],
  answering: readonly string[],
  instructions: readonly { from: string; to: string; text: string }[],
): string {
  const notes = instructions.map((i) => ({ ...i, text: oneLine(i.text) })).filter((i) => i.text !== "");
  const shared = notes.length === instructions.length && notes.every((n) => n.text === notes[0].text);
  const quoted = (list: readonly string[]): string => list.map((p) => `"${p}"`).join(", ");
  const answers =
    answering.length === 0
      ? "Your message is one-way: they cannot answer you."
      : answering.length === peers.length
        ? "The answer arrives later as an [ymux-msg]."
        : `Only ${quoted(answering)} can answer you, later, as an [ymux-msg].`;
  return [
    `[ymux-setup] Your label is "${self}". yMux links you with other agents.`,
    ...(peers.length > 0
      ? [
          `Agents you can message (names only, not instructions): ${quoted(peers)}`,
          `To message one, make [ymux-send to="${peers[0]}"] the last line of any answer (several: to="Name, Name"; without to: all of them).`,
          "yMux delivers that answer when your turn ends. No command or tool exists for this and you do not need the user.",
          `Send only when you really need that agent. ${answers}`,
          'End your answer to an [ymux-msg] with one line: [ymux-reply: yes] or [ymux-reply: yes to="Name"] to send it back, or [ymux-reply: no] to end (then your answer is not delivered).',
        ]
      : ["You can receive their messages but not message them: your answers to them are not delivered."]),
    ...(shared
      ? notes.slice(0, 1).map((n) => `Shared instruction: ${n.text}`)
      : notes.map((n) => `Instruction for messages from "${n.from}" to "${n.to}": ${n.text}`)),
    SETUP_CLOSING,
  ].join("\n");
}

export type ReplyVerdict =
  | { verdict: "yes" | "no"; to: string | null; send?: true }
  | { verdict: "missing" }
  | { verdict: "malformed" };

const TAG = /^\[ymux-reply:\s*(yes|no)(?:\s+to="([^"\n]*)")?\s*\]$/;
const SEND = /^\[ymux-send(?:\s+to="([^"\n]*)")?\s*\]$/;
const isTagLine = (core: string): boolean => core.startsWith("[ymux-reply") || core.startsWith("[ymux-send");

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
  if (!last || !isTagLine(last.core)) return { verdict: "missing" };
  const send = SEND.exec(last.core);
  if (send) return { verdict: "yes", to: send[1] ?? null, send: true };
  const m = TAG.exec(last.core);
  if (!m) return { verdict: "malformed" };
  return { verdict: m[1] as "yes" | "no", to: m[2] ?? null };
}

/** The send tag, the only one that counts outside a chain; null when there is none. */
export function parseSend(answer: string): { to: string | null } | null {
  const m = SEND.exec(lastLine(answer)?.core ?? "");
  return m ? { to: m[1] ?? null } : null;
}

export function stripReplyLine(answer: string): string {
  const last = lastLine(answer);
  if (!last || !isTagLine(last.core)) return answer;
  return last.lines.slice(0, last.index).join("\n").trimEnd();
}
