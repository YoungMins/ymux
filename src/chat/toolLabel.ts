// How a tool call reads: icon, the tool's name in its kind's colour, then what
// it works on, dimmer. Shared by the cards and the colour preview in Settings.

import type { ToolKind } from "./host";
import { baseName, h, icon, type ChatIcon } from "./dom";

const KIND_ICON: Record<ToolKind, ChatIcon> = {
  shell: "terminal",
  edit: "pencil",
  write: "filePlus",
  read: "file",
  search: "search",
  todo: "list",
  agent: "agent",
  question: "question",
  other: "dot",
};

/// Codex's and agy's subagent tools, which the reader sends as "other".
const SUBAGENT_TOOL = /^(?:(?:multi_agent\w*?(?:__|\.))?(?:spawn_agent|wait_agent|send_input|close_agent)|invoke_subagent|define_subagent|manage_subagents|send_message)$/;

/// The kind a row is drawn as: a subagent tool looks like Claude's "Agent".
export function toolKind(kind: ToolKind, name: string): ToolKind {
  return kind === "other" && SUBAGENT_TOOL.test(name) ? "agent" : kind;
}

/// What the call's one line ("Bash: npm test") says beside the tool's name.
export function toolArgument(name: string, text: string): string {
  if (text === name) return "";
  return text.startsWith(`${name}: `) ? text.slice(name.length + 2) : text;
}

/// A command's program, one step brighter than its arguments. Variables set in
/// front of it stay with the arguments.
function shellArgument(line: string): Node[] {
  const m = /^((?:\w+=\S*\s+)*)([^\s"'|&;<>()]+)([\s\S]*)$/.exec(line);
  return m ? [document.createTextNode(m[1]), h("span", "chat-tool__program", m[2]), document.createTextNode(m[3])] : [document.createTextNode(line)];
}

/// Icon, name and argument; no argument element for "" (a file follows).
export function toolLabel(kind: ToolKind, name: string, argument: string): HTMLElement[] {
  const parts: HTMLElement[] = [icon(KIND_ICON[kind] ?? "dot"), h("span", "chat-tool__name", name)];
  if (argument) {
    const summary = h("span", "chat-tool__summary");
    summary.append(...(kind === "shell" ? shellArgument(argument) : [document.createTextNode(argument)]));
    summary.dir = "auto";
    parts.push(summary);
  }
  return parts;
}

/// The last folders of a path, enough to tell two files of one name apart.
export function shortFolder(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean).slice(0, -1);
  if (/^[A-Za-z]:$/.test(parts[0] ?? "")) parts.shift();
  return parts.slice(-2).join("/");
}

/// "folder/" dim, then the name; the folder gives way first when it is narrow.
export function fileLabel(path: string, more = 0): HTMLElement[] {
  const folder = shortFolder(path);
  const name = h("span", "chat-file__name", baseName(path) + (more > 0 ? ` +${more}` : ""));
  return folder ? [h("span", "chat-file__folder", `${folder}/`), name] : [name];
}
