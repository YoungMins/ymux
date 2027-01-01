// Which hotkeys a panel offers: its own and the shared (app-wide) ones.
import type { SendOutcome } from "../chat/host";
import type { HotKeyDef, LibraryItem, Uuid } from "../types";

/// What to say when a hotkey sent as a message did not simply go out.
export const HOTKEY_NOTE: Partial<Record<SendOutcome, string>> = {
  typed: "chat.send.typed",
  blocked: "hotkeyLib.blocked",
  "no-agent": "hotkeyLib.noAgent",
  failed: "hotkeyLib.failed",
};

/// A shared hotkey a phone wrote and no PC has accepted. It carries no command,
/// so nothing can run or send it; a click opens `askDialog`.
export interface AskHotKey {
  ask: Uuid;
  label: string;
}

export type SharedHotKey = (HotKeyDef & { ask?: undefined }) | AskHotKey;

export function sharedAsDef(item: LibraryItem): SharedHotKey {
  if (item.ask) return { ask: item.id, label: item.label || item.text.slice(0, 16) };
  return { label: item.label, command: item.text, batch: item.batch };
}

const key = (d: HotKeyDef): string => JSON.stringify([d.label.trim(), d.command.replace(/\r\n/g, "\n"), !!d.batch]);

export function sameHotkey(a: HotKeyDef, b: HotKeyDef): boolean {
  return key(a) === key(b);
}

/// An identical pair is drawn once, as the shared one; one waiting for an
/// answer never hides the panel's own.
export function visibleHotkeys(own: readonly HotKeyDef[], shared: readonly SharedHotKey[]): { own: HotKeyDef[]; shared: SharedHotKey[] } {
  const all = new Set(shared.flatMap((d) => (d.ask === undefined ? [key(d)] : [])));
  return { own: own.filter((d) => !all.has(key(d))), shared: [...shared] };
}

/// A multi-line command as one message: no trailing line break.
export function asMessage(def: HotKeyDef): string {
  return def.command.replace(/[\r\n]+$/, "");
}
