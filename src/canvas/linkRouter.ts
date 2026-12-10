// Conversation router decisions between linked agents (pure: no DOM, no IPC).
// A chain exists only after start(); every hop needs an explicit `yes`.
import type { AgentLink, LastAnswerReply, Uuid } from "../types";
import { outgoing } from "./linkModel";
import { parseReply, stripReplyLine, withRules, wrapDelivery } from "./linkProtocol";

export type LinkState = "idle" | "in-flight" | "capped" | "no-answer" | "waiting-session" | "stopped";
export interface LinkView { rounds: number; state: LinkState }
export interface Delivery { linkId: string; to: Uuid; text: string; tag: string }
export type TurnPlan = { read: false } | { read: true; sinceMs: number };
export type StopReason = "no" | "missing" | "malformed" | "capped" | "no-answer" | "unbound" | "left";
export type AnswerOutcome = { kind: "deliver"; deliveries: Delivery[] } | { kind: "stop"; reason: StopReason };

interface Chain { id: string; members: Set<Uuid> }

export class LinkRouter {
  private chains = new Map<string, Chain>();
  private chainOf = new Map<Uuid, string>();
  private sentAt = new Map<Uuid, number>();
  private forwardedAt = new Map<Uuid, number>();
  private reading = new Set<Uuid>();
  private views = new Map<string, LinkView>();
  private ends = new Map<string, { from: Uuid; to: Uuid }>();
  private subs = new Set<() => void>();

  constructor(private newId: () => string) {}

  static isLinkTag(tag: string): boolean {
    return tag.startsWith("link:");
  }

  onChange(cb: () => void): () => void {
    this.subs.add(cb);
    return () => this.subs.delete(cb);
  }
  private emit(): void {
    for (const cb of [...this.subs]) cb();
  }

  private remember(links: readonly AgentLink[]): void {
    for (const l of links) this.ends.set(l.id, { from: l.from, to: l.to });
  }
  private setView(id: string, patch: Partial<LinkView>): void {
    this.views.set(id, { ...this.view(id), ...patch });
  }

  private forgetPaneClocks(p: Uuid): void {
    this.chainOf.delete(p);
    this.reading.delete(p);
    this.sentAt.delete(p);
    this.forwardedAt.delete(p);
  }
  /** Ends a chain: every member leaves; rounds stay for the badge. */
  private endChain(id: string): void {
    const c = this.chains.get(id);
    if (!c) return;
    this.chains.delete(id);
    for (const p of c.members) this.forgetPaneClocks(p);
  }

  start(paneId: Uuid, prompt: string, links: readonly AgentLink[]): { text: string; tag: string } {
    this.remember(links);
    this.leave(paneId, true);
    const id = this.newId();
    this.chains.set(id, { id, members: new Set([paneId]) });
    this.chainOf.set(paneId, id);
    for (const l of links) this.views.set(l.id, { rounds: 0, state: "idle" });
    this.emit();
    return { text: withRules(prompt), tag: `link:${id}:start:${paneId}` };
  }

  /** Removes a pane's chain entirely (whole chain), or just the pane. */
  private leave(paneId: Uuid, wholeChain: boolean): void {
    const cid = this.chainOf.get(paneId);
    if (cid === undefined) return;
    if (wholeChain) this.endChain(cid);
    else {
      this.chains.get(cid)?.members.delete(paneId);
      this.forgetPaneClocks(paneId);
    }
  }

  private parseTag(tag: string): { chain: string; link: string; to: Uuid } | null {
    const p = tag.split(":");
    if (p.length !== 4 || p[0] !== "link") return null;
    return { chain: p[1], link: p[2], to: p[3] };
  }

  liveTag(tag: string): boolean {
    const t = this.parseTag(tag);
    return !!t && this.chains.has(t.chain);
  }

  delivered(tag: string, sent: boolean, now: number): void {
    const t = this.parseTag(tag);
    if (!t || !this.chains.has(t.chain)) return;
    if (!sent) {
      this.endChain(t.chain);
      this.emit();
      return;
    }
    const prior = this.chainOf.get(t.to);
    if (prior !== undefined && prior !== t.chain) this.leave(t.to, true);
    this.chains.get(t.chain)!.members.add(t.to);
    this.chainOf.set(t.to, t.chain);
    this.sentAt.set(t.to, now);
    if (t.link !== "start" && this.view(t.link).state === "in-flight") this.setView(t.link, { state: "idle" });
    this.emit();
  }

  turnEnded(paneId: Uuid, links: readonly AgentLink[]): TurnPlan {
    this.remember(links);
    if (!this.chainOf.has(paneId) || this.reading.has(paneId)) return { read: false };
    if (outgoing(links, paneId).length === 0) return { read: false };
    const sent = this.sentAt.get(paneId);
    if (sent === undefined || sent <= (this.forwardedAt.get(paneId) ?? -Infinity)) return { read: false };
    this.reading.add(paneId);
    return { read: true, sinceMs: sent };
  }

  answer(
    paneId: Uuid,
    reply: LastAnswerReply,
    links: readonly AgentLink[],
    titleOf: (id: Uuid) => string,
  ): AnswerOutcome {
    this.remember(links);
    this.reading.delete(paneId);
    const cid = this.chainOf.get(paneId);
    if (cid === undefined) return { kind: "stop", reason: "left" };
    const out = outgoing(links, paneId);
    if (reply.kind === "stale" || reply.kind === "none" || reply.kind === "unbound") {
      const state: LinkState = reply.kind === "unbound" ? "waiting-session" : "no-answer";
      for (const l of out) this.setView(l.id, { state });
      this.emit();
      return { kind: "stop", reason: reply.kind === "unbound" ? "unbound" : "no-answer" };
    }
    this.forwardedAt.set(paneId, this.sentAt.get(paneId) ?? -Infinity);
    const verdict = parseReply(reply.text);
    if (verdict.verdict !== "yes") {
      this.endChain(cid);
      this.emit();
      return { kind: "stop", reason: verdict.verdict };
    }
    const body = stripReplyLine(reply.text);
    const deliveries: Delivery[] = [];
    for (const l of out) {
      const v = this.view(l.id);
      if (v.rounds >= l.max_rounds) {
        this.setView(l.id, { state: "capped" });
        continue;
      }
      const round = v.rounds + 1;
      this.setView(l.id, { rounds: round, state: "in-flight" });
      deliveries.push({
        linkId: l.id,
        to: l.to,
        tag: `link:${cid}:${l.id}:${l.to}`,
        text: wrapDelivery({ sourceTitle: titleOf(paneId), round, linkId: l.id, body }),
      });
    }
    if (deliveries.length === 0) {
      this.endChain(cid);
      this.emit();
      return { kind: "stop", reason: "capped" };
    }
    this.emit();
    return { kind: "deliver", deliveries };
  }

  humanInput(paneId: Uuid): void {
    if (this.chainOf.has(paneId)) this.leave(paneId, false);
    for (const [id, e] of this.ends) {
      if (e.from === paneId || e.to === paneId) this.views.set(id, { rounds: 0, state: "idle" });
    }
    this.emit();
  }

  /** A link stopped/deleted or a panel removed: its chain ends; links in flight take `state`. */
  endChainOf(paneId: Uuid, state?: LinkState): void {
    const cid = this.chainOf.get(paneId);
    if (cid === undefined) return;
    const members = this.chains.get(cid)?.members ?? new Set<Uuid>();
    this.endChain(cid);
    if (state) {
      for (const [id, e] of this.ends) {
        if ((members.has(e.from) || members.has(e.to)) && this.view(id).state === "in-flight") this.setView(id, { state });
      }
    }
    this.emit();
  }

  stopAll(): void {
    for (const id of [...this.chains.keys()]) this.endChain(id);
    for (const [id, v] of this.views) if (v.state === "in-flight") this.views.set(id, { ...v, state: "stopped" });
    this.emit();
  }

  resetRounds(linkId: string): void {
    this.views.set(linkId, { rounds: 0, state: "idle" });
    this.emit();
  }

  forgetPane(paneId: Uuid): void {
    this.leave(paneId, false);
    this.emit();
  }

  inChain(paneId: Uuid): boolean {
    return this.chainOf.has(paneId);
  }

  view(linkId: string): LinkView {
    return this.views.get(linkId) ?? { rounds: 0, state: "idle" };
  }
}
