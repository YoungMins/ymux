// Slash command suggestions, the pure half: which word of the message is being
// typed, how commands rank against it, what a key or a send does with it.

import type { ChatCommand } from "./host";
import type { BuiltinCommand } from "./commandTable";

export type CommandSource = "builtin" | ChatCommand["source"];

export interface Command {
  /// As typed, with its leading character.
  name: string;
  aliases: readonly string[];
  args: string;
  /// A built-in's i18n key; the author's own words otherwise.
  descKey: string;
  desc: string;
  screen: boolean | "bare";
  card?: "resume" | "autocompact";
  source: CommandSource;
}

export interface Match {
  command: Command;
  /// 0 name prefix, 1 prefix of a part after `:`, `-`, `_`, 2 letters in order.
  tier: number;
  /// The typed word is the whole name or an alias.
  exact: boolean;
  /// Matched letters of `name`; none when an alias matched.
  marks: number[];
}

const slashed = (name: string): string => (name.startsWith("/") || name.startsWith("$") ? name : `/${name}`);

/// What is offered first for a bare "/".
const EVERYDAY = ["clear", "compact", "model", "effort", "context", "usage", "resume", "review", "init", "config", "help"];
/// Never the first choice for a few letters: they end the session.
const LEAVING = ["/exit", "/quit", "/logout"];
const SHORT = 3;

function everyday(b: BuiltinCommand): number {
  const at = [b.name, ...(b.aliases ?? [])].map((n) => EVERYDAY.indexOf(n.replace(/^\//, ""))).find((i) => i >= 0);
  return at ?? EVERYDAY.length;
}

/// The everyday built-ins, the other built-ins, then the user's own.
export function commandList(builtins: readonly BuiltinCommand[], own: readonly ChatCommand[]): Command[] {
  return [
    ...[...builtins]
      .sort((a, b) => everyday(a) - everyday(b) || a.name.localeCompare(b.name))
      .map((b): Command => ({
      name: slashed(b.name),
      aliases: (b.aliases ?? []).map(slashed),
      args: b.args,
      descKey: b.desc,
      desc: "",
      screen: b.screen ?? false,
      card: b.card,
      source: "builtin",
    })),
    ...[...own]
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((c): Command => ({
        name: slashed(c.name),
        aliases: [],
        args: c.args,
        descKey: "",
        desc: c.description,
        screen: false,
        source: c.source,
      })),
  ];
}

const range = (from: number, length: number): number[] => Array.from({ length }, (_, i) => from + i);

/// How `query` sits in `word` (both without the leading character, lower
/// case), null when it does not.
function fit(word: string, query: string): { tier: number; at: number[] } | null {
  if (word.startsWith(query)) return { tier: 0, at: range(0, query.length) };
  for (let i = 1; i < word.length; i++) {
    if (":-_".includes(word[i - 1]) && word.startsWith(query, i)) return { tier: 1, at: range(i, query.length) };
  }
  const at: number[] = [];
  let from = 0;
  for (const c of query) {
    const found = word.indexOf(c, from);
    if (found < 0) return null;
    at.push(found);
    from = found + 1;
  }
  return { tier: 2, at };
}

/// The commands `word` ("/mo") can mean, best first; the list's order within a
/// rank, so built-ins come before the user's own.
export function rank(commands: readonly Command[], word: string): Match[] {
  const lead = word.charAt(0);
  const query = word.slice(1).toLowerCase();
  const out: Match[] = [];
  for (const command of commands) {
    let best: { tier: number; exact: boolean; marks: number[] } | null = null;
    for (const [i, name] of [command.name, ...command.aliases].entries()) {
      if (name.charAt(0) !== lead) continue;
      const bare = name.slice(1).toLowerCase();
      const found = fit(bare, query);
      if (!found) continue;
      const exact = bare === query;
      if (best && (best.tier < found.tier || (best.tier === found.tier && (best.exact || !exact)))) continue;
      best = { tier: found.tier, exact, marks: i === 0 ? found.at.map((n) => n + 1) : [] };
    }
    if (best) out.push({ command, ...best });
  }
  const own = (m: Match): number => (m.command.source === "builtin" ? 0 : 1);
  const leaving = (m: Match): number =>
    !m.exact && query.length <= SHORT && LEAVING.includes(m.command.name) ? 1 : 0;
  return out.sort(
    (a, b) => leaving(a) - leaving(b) || a.tier - b.tier || Number(b.exact) - Number(a.exact) || own(a) - own(b),
  );
}

export function find(commands: readonly Command[], word: string): Command | undefined {
  const w = word.toLowerCase();
  return commands.find((c) => c.name.toLowerCase() === w || c.aliases.some((a) => a.toLowerCase() === w));
}

/// "low|medium|high", also in brackets: the values to offer; else none.
export function choicesOf(args: string): string[] {
  const inner = args.trim().replace(/^[[<(](.*)[\]>)]$/, "$1");
  const parts = inner.split("|").map((p) => p.trim());
  return parts.length > 1 && parts.every((p) => /^[\w.:-]+$/.test(p)) ? parts : [];
}

export interface Typing {
  /// "word": the command itself; "value": its first argument.
  kind: "word" | "value";
  /// What is being completed, and where it sits in the text.
  word: string;
  from: number;
  to: number;
  /// The command word of the message.
  command: string;
}

/// What the caret is in, null when nothing is to be completed. Only a message
/// that starts with the leading character counts.
export function typing(text: string, caret: number, leads: string): Typing | null {
  if (!text || !leads.includes(text[0])) return null;
  const head = /^(\S*)([ \t]*)(\S*)/.exec(text)!;
  const [, command, gap, value] = head;
  if (caret >= 1 && caret <= command.length) return { kind: "word", word: command, from: 0, to: command.length, command };
  const from = command.length + gap.length;
  if (gap === "" || caret < from || caret > from + value.length) return null;
  return { kind: "value", word: value, from, to: from + value.length, command };
}

/// The text with `name` in place of the typed part, and where the caret goes.
export function complete(text: string, at: Typing, name: string, more: boolean): { text: string; caret: number } {
  const before = text.slice(0, at.from);
  const after = text.slice(at.to);
  if (!more) return { text: before + name + after, caret: before.length + name.length };
  return { text: `${before}${name} ${after.replace(/^[ \t]+/, "")}`, caret: before.length + name.length + 1 };
}

export type Route = "send" | "models" | "screen" | "resume" | "autocompact";

/// What sending `text` does. `models`: our model popover instead of the CLI's
/// picker. `resume`, `autocompact`: our card. `screen`: sent, then the
/// terminal, since only it shows that view.
export function route(commands: readonly Command[], text: string): Route {
  const [word, ...rest] = text.trim().split(/\s+/);
  const command = find(commands, word ?? "");
  if (!command) return "send";
  if (command.source === "builtin" && (command.name === "/model" || command.name === "/effort")) {
    // With a value the CLI sets it and shows nothing.
    return rest.length === 0 ? "models" : "send";
  }
  if (command.card && rest.length === 0) return command.card;
  if (command.screen === "bare") return rest.length === 0 ? "screen" : "send";
  return command.screen ? "screen" : "send";
}
