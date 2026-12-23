// In-memory conversation log of agent links (pure: no DOM, no IPC).
// Holds the text agents sent each other: never persisted, logged or sent to the
// phone or a webhook. The local manager agent can read it through `link_log`.
import type { ChainEndReason } from "./linkRouter";

export const LOG_MAX = 300;
export const LOG_TEXT_MAX = 4000;

export type LogStatus = "queued" | "sent" | "not-sent" | "refused";
export type LogReason = ChainEndReason;

export interface LinkLogEntry {
  at: number;
  chain: string;
  kind: "start" | "hop" | "stop";
  linkId?: string;
  /** Start entries without a peer: every link the opening answer may go out on. */
  linkIds?: readonly string[];
  fromTitle: string;
  toTitle?: string;
  round?: number;
  text: string;
  /** Set on start/hop entries. */
  status?: LogStatus;
  /** Set on stop entries. */
  reason?: LogReason;
  /** A stop entry: whether the chain ended with it; unset = its reason tells. */
  ended?: boolean;
  /** Internal: matches an entry to its prompt delivery. */
  tag?: string;
}

/** Stop entries of these reasons leave the chain running (stalled). */
const STALLED: readonly LogReason[] = ["no-answer", "unbound"];
const CONVERSATION_MAX = 20;

export interface LinkConversation {
  active: boolean;
  end: LogReason | null;
  entries: { kind: "start" | "hop"; from: string; to: string | null; round: number | null; status: LogStatus; text: string }[];
}

const camel = (s: string): string => s.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase());

export class LinkLog {
  private byWs = new Map<number, LinkLogEntry[]>();
  private subs = new Set<() => void>();

  constructor(private now: () => number = Date.now) {}

  onChange(cb: () => void): () => void {
    this.subs.add(cb);
    return () => this.subs.delete(cb);
  }
  private emit(): void {
    for (const cb of [...this.subs]) cb();
  }

  add(ws: number, e: Omit<LinkLogEntry, "at">): void {
    const list = this.byWs.get(ws) ?? [];
    const cps = Array.from(e.text);
    const text = cps.length > LOG_TEXT_MAX ? cps.slice(0, LOG_TEXT_MAX).join("") : e.text;
    list.push({ ...e, text, at: this.now() });
    if (list.length > LOG_MAX) list.splice(0, list.length - LOG_MAX);
    this.byWs.set(ws, list);
    this.emit();
  }

  private newestByTag(tag: string): LinkLogEntry | undefined {
    let found: LinkLogEntry | undefined;
    for (const list of this.byWs.values()) {
      for (let i = list.length - 1; i >= 0; i--) {
        if (list[i].tag !== tag) continue;
        if (!found || list[i].at >= found.at) found = list[i];
        break;
      }
    }
    return found;
  }

  /** A late real delivery overrides a `not-sent` set by settleChain; `refused` stays. */
  markDelivered(tag: string, sent: boolean): void {
    const e = this.newestByTag(tag);
    if (!e || e.status === "refused") return;
    e.status = sent ? "sent" : "not-sent";
    this.emit();
  }

  setStatus(tag: string, status: LogStatus): void {
    const e = this.newestByTag(tag);
    if (!e) return;
    e.status = status;
    this.emit();
  }

  /** The chain is over: its entries still queued will not be delivered. */
  settleChain(chain: string): void {
    let changed = false;
    for (const list of this.byWs.values()) {
      for (const e of list) {
        if (e.chain === chain && e.status === "queued") {
          e.status = "not-sent";
          changed = true;
        }
      }
    }
    if (changed) this.emit();
  }

  /** Oldest first. */
  entries(ws: number, chain?: string): readonly LinkLogEntry[] {
    const list = this.byWs.get(ws) ?? [];
    return chain === undefined ? list : list.filter((e) => e.chain === chain);
  }

  lastChainOfLink(ws: number, linkId: string): string | null {
    const list = this.byWs.get(ws) ?? [];
    for (let i = list.length - 1; i >= 0; i--) if (list[i].linkId === linkId || list[i].linkIds?.includes(linkId)) return list[i].chain;
    return null;
  }

  /** The newest chain seen on the link: its newest start and hop entries, and why it ended or stalled. */
  conversation(ws: number, linkId: string): LinkConversation {
    const chain = this.lastChainOfLink(ws, linkId);
    const all = chain === null ? [] : this.entries(ws, chain);
    let end: LogReason | null = null;
    let ended = false;
    for (const e of all) {
      if (e.kind === "stop") {
        end = e.reason ?? "stopped";
        ended ||= e.ended ?? !STALLED.includes(end);
      } else if (!ended) end = null;
    }
    const entries: LinkConversation["entries"] = [];
    for (const e of all) {
      if (e.kind === "stop") continue;
      entries.push({
        kind: e.kind,
        from: e.fromTitle,
        to: e.toTitle ?? null,
        round: e.round ?? null,
        status: e.status ?? "queued",
        text: e.text,
      });
    }
    return { active: chain !== null && !ended, end, entries: entries.slice(-CONVERSATION_MAX) };
  }
}

export function entryHead(e: LinkLogEntry, tr: (key: string) => string): string {
  const status = e.status !== undefined ? tr(`links.log.${camel(e.status)}`) : "";
  if (e.kind === "start") return `${e.fromTitle} · ${tr("links.log.start")} · ${status}`;
  if (e.kind === "hop") {
    const round = tr("links.log.round").replace("{n}", String(e.round ?? 0));
    return `${e.fromTitle} → ${e.toTitle ?? ""} · ${round} · ${status}`;
  }
  return `${tr("links.log.stop")} · ${tr(`links.reason.${camel(e.reason ?? "stopped")}`)}`;
}
