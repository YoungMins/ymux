// Conversation router decisions between linked agents (pure: no DOM, no IPC).
// A chain exists only after start(); every hop needs an explicit `yes`.
import type { AgentLink, LastAnswerReply, Uuid } from "../types";
import { componentLabels, cleanLabel, uniqueLabel } from "./linkLabels";
import { outgoing, UNLIMITED_ROUNDS } from "./linkModel";
import { parseReply, stripReplyLine, withRules, wrapDelivery } from "./linkProtocol";

export type LinkState = "idle" | "in-flight" | "capped" | "no-answer" | "waiting-session" | "stopped";
/** `took-over`: a stopped link whose chain a human left by driving a pane. */
export interface LinkView { rounds: number; state: LinkState; reason?: "took-over" | "unknown-recipient" }
export interface Delivery { linkId: string; to: Uuid; text: string; tag: string; chain: string; body: string; round: number; fromLabel: string; toLabel: string }
export type TurnPlan = { read: false } | { read: true; sinceMs: number };
export type StopReason = "no" | "missing" | "malformed" | "capped" | "no-answer" | "unbound" | "left" | "unknown-recipient";
export type ChainEndReason = "done" | "no" | "missing" | "malformed" | "capped" | "left" | "unknown-recipient" | "took-over" | "not-sent" | "replaced" | "stopped" | "queue-refused" | "no-answer" | "unbound";
export type AnswerOutcome = { kind: "deliver"; deliveries: Delivery[] } | { kind: "stop"; reason: StopReason };
/** A send an agent made outside any chain: `to` is the tag's recipient list. */
export interface Send { to: string | null; body: string }
/** `refused` has no chain: its id only groups the log entries. */
export type OpenOutcome =
  | { kind: "open"; chain: string; sender: Uuid; label: string; body: string; linkIds: string[]; deliveries: Delivery[] }
  | { kind: "refused"; reason: "capped" | "unknown-recipient"; chain: string; sender: Uuid; label: string; body: string; linkIds: string[] }
  | { kind: "none" };

/** `startNames`: what the owner's start prompt calls the peers. */
interface Chain { id: string; members: Set<Uuid>; left: Set<Uuid>; labels: Map<Uuid, string>; pair?: Set<Uuid>; opened?: boolean; startNames?: Map<string, Uuid> }
/** `names`: what the queued message calls the panes (lower-cased label -> pane). */
/** `count`: the queued messages sharing the tag. */
interface Pending { chain: string; linkId: string; to: Uuid; from: Uuid; body: string; names: Map<string, Uuid>; count: number }
interface Held { linkId: string; from: Uuid; to: Uuid; body: string }

export class LinkRouter {
  private chains = new Map<string, Chain>();
  private chainOf = new Map<Uuid, string>();
  private sentAt = new Map<Uuid, number>();
  private forwardedAt = new Map<Uuid, number>();
  private reading = new Map<Uuid, { chain: string; sentAt: number }>();
  private pending = new Map<string, Pending>();
  private views = new Map<string, LinkView>();
  /** Agent-opened sends waiting for both ends to be free, one per from->to. */
  private held = new Map<string, Held>();
  private ends = new Map<string, { from: Uuid; to: Uuid }>();
  private subs = new Set<() => void>();
  private endSubs = new Set<(e: { chain: string; reason: ChainEndReason }) => void>();
  /** Whether an agent leads the pane: an agent-opened chain queues nothing into a bare shell. */
  hasAgent: (paneId: Uuid) => boolean = () => true;

  constructor(private newId: () => string) {}

  static isLinkTag(tag: string): boolean {
    return tag.startsWith("link:");
  }

  /** The link a queued hop travels; null for a start prompt or another tag. */
  static linkIdOf(tag: string): string | null {
    const t = LinkRouter.parseTag(tag);
    return t && t.link !== "start" ? t.link : null;
  }

  onChange(cb: () => void): () => void {
    this.subs.add(cb);
    return () => this.subs.delete(cb);
  }
  /** Fires once per ended chain, with why it ended. */
  onChainEnded(cb: (e: { chain: string; reason: ChainEndReason }) => void): () => void {
    this.endSubs.add(cb);
    return () => this.endSubs.delete(cb);
  }
  chainIdOf(paneId: Uuid): string | undefined {
    return this.chainOf.get(paneId);
  }
  private emit(): void {
    for (const cb of [...this.subs]) cb();
  }

  private remember(links: readonly AgentLink[]): void {
    for (const l of links) this.ends.set(l.id, { from: l.from, to: l.to });
  }
  private setView(id: string, patch: Partial<LinkView>): void {
    this.views.set(id, { ...this.view(id), reason: undefined, ...patch });
  }

  private forgetPaneClocks(p: Uuid): void {
    this.chainOf.delete(p);
    this.reading.delete(p);
    this.sentAt.delete(p);
    this.forwardedAt.delete(p);
  }
  /** Ends a chain: every member leaves; rounds stay for the badge. Returns the tags of its undelivered hops. */
  private endChain(id: string, reason: ChainEndReason): string[] {
    const c = this.chains.get(id);
    if (!c) return [];
    this.chains.delete(id);
    const dropped: string[] = [];
    for (const [tag, p] of this.pending) {
      if (p.chain !== id) continue;
      dropped.push(tag);
      this.pending.delete(tag);
      if (this.view(p.linkId).state === "in-flight") this.setView(p.linkId, { state: "stopped" });
    }
    for (const [lid, e] of this.ends) {
      if ((c.members.has(e.from) || c.members.has(e.to)) && this.view(lid).state === "in-flight") {
        this.setView(lid, { state: "stopped" });
      }
    }
    for (const p of c.members) this.forgetPaneClocks(p);
    for (const cb of [...this.endSubs]) cb({ chain: id, reason });
    return dropped;
  }

  /** The pane is taken over (or gone): no chain may deliver to it again. Returns the hops to drop. */
  private markLeft(paneId: Uuid, reason: ChainEndReason): string[] {
    const dropped: string[] = [];
    // Decided before anything changes: leaving forgets what the pane owed.
    const kept = new Set([...this.chains.values()].filter((c) => this.survives(c, paneId, reason)).map((c) => c.id));
    for (const c of this.chains.values()) if (!kept.has(c.id)) c.left.add(paneId);
    for (const [tag, p] of [...this.pending]) {
      if (p.to !== paneId || kept.has(p.chain)) continue;
      this.pending.delete(tag);
      dropped.push(tag);
      if (this.view(p.linkId).state === "in-flight") this.setView(p.linkId, { state: "idle" });
    }
    const own = this.chains.get(this.chainOf.get(paneId) ?? "");
    if (!own || !kept.has(own.id)) dropped.push(...this.leave(paneId, false, reason));
    // An agent-opened chain with nothing queued and nobody owing must not hold its
    // members, also when the pane was only the target of a queued hop.
    for (const c of [...this.chains.values()]) {
      if (c.opened && this.finished(c.id)) dropped.push(...this.endChain(c.id, reason));
    }
    return dropped;
  }

  /** One branch is over. A user-started chain ends with it; an agent-opened one only when nothing else is coming. */
  private endBranch(cid: string, reason: ChainEndReason): string[] {
    const c = this.chains.get(cid);
    return !c || (c.opened && !this.finished(cid)) ? [] : this.endChain(cid, reason);
  }

  private owes(paneId: Uuid): boolean {
    return (this.sentAt.get(paneId) ?? -Infinity) > (this.forwardedAt.get(paneId) ?? -Infinity);
  }

  /**
   * Typing takes a pane out of an agent-opened chain only while it owes it an
   * answer, so the answer to the owner's own prompt is never forwarded, and a
   * peer's reply to a pane that owes nothing still arrives.
   */
  private survives(c: Chain, paneId: Uuid, reason: ChainEndReason): boolean {
    return reason === "took-over" && !!c.opened && !(c.members.has(paneId) && this.owes(paneId));
  }

  /** The link belongs to an agent-opened chain the pane has not left. */
  private kept(linkId: string, paneId: Uuid): boolean {
    const e = this.ends.get(linkId);
    return [...this.chains.values()].some(
      (c) =>
        !!c.opened &&
        !c.left.has(paneId) &&
        ([...this.pending.values()].some((p) => p.chain === c.id && p.linkId === linkId) ||
          (!!e && (c.members.has(e.from) || c.members.has(e.to)))),
    );
  }

  private queuedIn(chain: string): boolean {
    return [...this.pending.values()].some((p) => p.chain === chain);
  }

  /** `dropped`: undelivered hops of the chain this start replaced, for the caller to drop. */
  start(
    paneId: Uuid,
    prompt: string,
    links: readonly AgentLink[],
    titleOf?: (id: Uuid) => string,
    peer?: Uuid,
  ): { text: string; tag: string; dropped: string[]; chain: string; label: string } {
    const pair = peer === undefined ? undefined : new Set([paneId, peer]);
    // Numbered over every linked pane, as agents are taught, also for a pair.
    // Without a titleOf the labels are filled lazily from answer()'s titleOf.
    const labels = titleOf ? componentLabels(paneId, links, titleOf) : new Map<Uuid, string>();
    if (pair) links = links.filter((l) => pair.has(l.from) && pair.has(l.to));
    this.remember(links);
    const dropped: string[] = [];
    for (const p of [...this.pending.values()]) {
      if ((p.to === paneId || p.to === peer) && this.chains.get(p.chain)?.opened) {
        dropped.push(...this.endChain(p.chain, "replaced"));
      }
    }
    dropped.push(...this.leave(paneId, true, "replaced"));
    const id = this.newId();
    this.chains.set(id, { id, members: new Set([paneId]), left: new Set(), labels, pair });
    this.chainOf.set(paneId, id);
    // Fresh caps only for the links this chain can reach; a link touching a
    // pane of another running chain keeps its rounds.
    const seen = new Set<Uuid>([paneId]);
    const queue: Uuid[] = [paneId];
    while (queue.length > 0) {
      const from = queue.shift()!;
      for (const l of outgoing(links, from)) {
        const other = [l.from, l.to].some((p) => {
          const c = this.chainOf.get(p);
          return c !== undefined && c !== id;
        });
        if (!other) this.views.set(l.id, { rounds: 0, state: "idle" });
        if (!seen.has(l.to)) {
          seen.add(l.to);
          queue.push(l.to);
        }
      }
    }
    this.emit();
    const told = outgoing(links, paneId).flatMap((l) => {
      const label = labels.get(l.to);
      return label === undefined ? [] : [[label, l.to] as const];
    });
    const peers = told.map(([label]) => label);
    this.chains.get(id)!.startNames = new Map(told.map(([label, p]) => [label.toLowerCase(), p]));
    return {
      text: withRules(prompt, peers) + (pair ? "\nSend your first contribution to your peer. End it with [ymux-reply: yes] on its own line." : ""),
      tag: `link:${id}:start:${paneId}`,
      dropped,
      chain: id,
      label: labels.get(paneId) ?? "",
    };
  }

  /** The label frozen for the pane in this chain; a pane that joined later gets a deduped one, stored. */
  labelOf(chain: string, paneId: Uuid, titleOf: (id: Uuid) => string): string {
    const c = this.chains.get(chain);
    const known = c?.labels.get(paneId);
    if (known !== undefined) return known;
    const taken = new Set([...(c?.labels.values() ?? [])].map((l) => l.toLowerCase()));
    const label = uniqueLabel(cleanLabel(titleOf(paneId)), taken);
    c?.labels.set(paneId, label);
    return label;
  }

  /** Removes a pane's chain entirely (whole chain), or just the pane. */
  private leave(paneId: Uuid, wholeChain: boolean, reason: ChainEndReason): string[] {
    const cid = this.chainOf.get(paneId);
    if (cid === undefined) return [];
    if (wholeChain) return this.endChain(cid, reason);
    const c = this.chains.get(cid);
    c?.members.delete(paneId);
    this.forgetPaneClocks(paneId);
    // The sender of a queued send may type on without cancelling it.
    if (reason === "took-over" && c?.opened && this.queuedIn(cid)) return [];
    return c && c.members.size === 0 ? this.endChain(cid, reason) : [];
  }

  private static parseTag(tag: string): { chain: string; link: string; to: Uuid } | null {
    const p = tag.split(":");
    if (p.length !== 4 || p[0] !== "link") return null;
    return { chain: p[1], link: p[2], to: p[3] };
  }

  liveTag(tag: string): boolean {
    const t = LinkRouter.parseTag(tag);
    const c = t ? this.chains.get(t.chain) : undefined;
    return !!t && !!c && !c.left.has(t.to);
  }

  /** A queued hop was pasted (or not). Returns the hops of any chain this ended, to drop. */
  delivered(tag: string, sent: boolean, now: number): string[] {
    const t = LinkRouter.parseTag(tag);
    if (!t) return [];
    const chain = this.chains.get(t.chain);
    if (!chain) return [];
    // One of several under the tag went in: the others are still queued.
    const queued = this.pending.get(tag);
    const more = sent && !!queued && queued.count > 1 && !chain.left.has(t.to);
    if (more) queued.count--;
    else this.pending.delete(tag);
    if (chain.left.has(t.to)) {
      if (t.link !== "start" && this.view(t.link).state === "in-flight") this.setView(t.link, { state: "idle" });
      this.emit();
      return [];
    }
    if (!sent) {
      const dropped = this.endChain(t.chain, "not-sent");
      this.emit();
      return dropped;
    }
    const prior = this.chainOf.get(t.to);
    const dropped = prior !== undefined && prior !== t.chain ? this.leave(t.to, true, "replaced") : [];
    this.chains.get(t.chain)!.members.add(t.to);
    this.chainOf.set(t.to, t.chain);
    this.sentAt.set(t.to, now);
    if (!more && t.link !== "start" && this.view(t.link).state === "in-flight") this.setView(t.link, { state: "idle" });
    this.emit();
    return dropped;
  }

  private scopedLinks(paneId: Uuid, links: readonly AgentLink[]): readonly AgentLink[] {
    const pair = this.chains.get(this.chainOf.get(paneId) ?? "")?.pair;
    return pair ? links.filter((l) => pair.has(l.from) && pair.has(l.to)) : links;
  }

  /** No hop is queued and no member still owes an answer. */
  private finished(id: string): boolean {
    if ([...this.pending.values()].some((p) => p.chain === id)) return false;
    return [...(this.chains.get(id)?.members ?? [])].every(
      (p) => (this.sentAt.get(p) ?? -Infinity) <= (this.forwardedAt.get(p) ?? -Infinity),
    );
  }

  turnEnded(paneId: Uuid, links: readonly AgentLink[]): TurnPlan {
    links = this.scopedLinks(paneId, links);
    this.remember(links);
    if (!this.chainOf.has(paneId) || this.reading.has(paneId)) return { read: false };
    const sent = this.sentAt.get(paneId);
    if (sent === undefined || sent <= (this.forwardedAt.get(paneId) ?? -Infinity)) return { read: false };
    if (outgoing(links, paneId).length === 0) {
      // This branch finishes here; a broadcast may still have others.
      this.forwardedAt.set(paneId, sent);
      const id = this.chainOf.get(paneId)!;
      if (this.finished(id)) {
        this.endChain(id, "done");
        this.emit();
      }
      return { read: false };
    }
    this.reading.set(paneId, { chain: this.chainOf.get(paneId)!, sentAt: sent });
    return { read: true, sinceMs: sent };
  }

  answer(
    paneId: Uuid,
    reply: LastAnswerReply,
    links: readonly AgentLink[],
    titleOf: (id: Uuid) => string,
    taught?: ReadonlyMap<string, Uuid>,
  ): AnswerOutcome {
    links = this.scopedLinks(paneId, links);
    this.remember(links);
    const rec = this.reading.get(paneId);
    this.reading.delete(paneId);
    const cid = this.chainOf.get(paneId);
    if (!rec || cid === undefined || rec.chain !== cid) return { kind: "stop", reason: "left" };
    const out = outgoing(links, paneId);
    if (reply.kind === "stale" || reply.kind === "none" || reply.kind === "unbound") {
      const state: LinkState = reply.kind === "unbound" ? "waiting-session" : "no-answer";
      for (const l of out) this.setView(l.id, { state });
      this.emit();
      return { kind: "stop", reason: reply.kind === "unbound" ? "unbound" : "no-answer" };
    }
    this.forwardedAt.set(paneId, rec.sentAt);
    const verdict = parseReply(reply.text);
    if (verdict.verdict !== "yes") {
      this.endBranch(cid, verdict.verdict);
      this.emit();
      return { kind: "stop", reason: verdict.verdict };
    }
    const chain = this.chains.get(cid)!;
    const body = stripReplyLine(reply.text);
    // The chain's labels are what its messages named; what was taught is the fallback.
    const name = (p: Uuid): string =>
      out.some((l) => l.to === p) ? this.labelOf(cid, p, titleOf) : (chain.labels.get(p) ?? cleanLabel(titleOf(p)));
    const candidates = this.recipients(paneId, out, links, verdict.to, verdict.send === true, name, taught, false);
    if (candidates.length === 0 && /[^\s,]/.test(verdict.to ?? "")) {
      this.endBranch(cid, "unknown-recipient");
      for (const l of out) this.setView(l.id, { state: "stopped", reason: "unknown-recipient" });
      this.emit();
      return { kind: "stop", reason: "unknown-recipient" };
    }
    const deliveries: Delivery[] = [];
    let capped = false;
    let held = false;
    for (const l of candidates) {
      if (chain.left.has(l.to)) continue;
      // Nobody asked a busy bystander (or a bare shell): it gets this when it can.
      if (chain.opened && (this.busyElsewhere(l.to, cid) || !this.hasAgent(l.to))) {
        this.hold(l, body);
        held = true;
        continue;
      }
      const d = this.hop(cid, paneId, l, body, links, titleOf);
      if (d) deliveries.push(d);
      else capped = true;
    }
    if (deliveries.length === 0) {
      const reason = capped ? "capped" : "left";
      this.endBranch(cid, held && !capped ? "done" : reason);
      this.emit();
      return { kind: "stop", reason };
    }
    this.emit();
    return { kind: "deliver", deliveries };
  }

  /** The links a tag's `to` names; all of them when it names none. */
  private recipients(
    paneId: Uuid,
    out: AgentLink[],
    links: readonly AgentLink[],
    to: string | null,
    send: boolean,
    labelOf: (p: Uuid) => string,
    taught: ReadonlyMap<string, Uuid> | undefined,
    taughtFirst: boolean,
  ): AgentLink[] {
    const names = (to ?? "").split(",").map((n) => n.trim().toLowerCase()).filter((n) => n !== "");
    if (names.length === 0) return out;
    // Every pane a name could mean, linked from here or not; peers win a shared label.
    const near = [...links, ...[...this.ends.values()].filter((e) => e.from === paneId || e.to === paneId)];
    const known = new Set([...out.map((l) => l.to), ...near.flatMap((e) => [e.from, e.to])]);
    known.delete(paneId);
    const current = new Map<string, Uuid>();
    for (const p of known) {
      const label = labelOf(p).toLowerCase();
      if (!current.has(label)) current.set(label, p);
    }
    const picked = new Set<AgentLink>();
    let resolved = false;
    for (const n of names) {
      const old = taught?.get(n);
      const now = current.get(n);
      const pane = taughtFirst ? (old ?? now) : (now ?? old);
      if (pane === undefined) continue;
      resolved = true;
      const hit = out.find((l) => l.to === pane);
      if (hit) picked.add(hit);
    }
    // A name that means no pane at all: with one link a send cannot mean anyone else.
    if (!resolved && send && out.length === 1) return out;
    return out.filter((l) => picked.has(l));
  }

  /** One delivery of `body` along `l`, counted and queued in the chain; null at the link's cap. */
  private hop(
    cid: string,
    from: Uuid,
    l: AgentLink,
    body: string,
    links: readonly AgentLink[],
    titleOf: (id: Uuid) => string,
  ): Delivery | null {
    const chain = this.chains.get(cid)!;
    const v = this.view(l.id);
    if (l.max_rounds !== UNLIMITED_ROUNDS && v.rounds >= l.max_rounds) {
      this.setView(l.id, { state: "capped" });
      return null;
    }
    const round = v.rounds + 1;
    this.setView(l.id, { rounds: round, state: "in-flight" });
    const addressable = outgoing(links, l.to).filter((p) => !chain.left.has(p.to));
    const peers = addressable.map((p) => this.labelOf(cid, p.to, titleOf));
    const tag = `link:${cid}:${l.id}:${l.to}`;
    const fromLabel = this.labelOf(cid, from, titleOf);
    const toLabel = this.labelOf(cid, l.to, titleOf);
    const names = new Map(addressable.map((p, i) => [peers[i].toLowerCase(), p.to]));
    names.set(fromLabel.toLowerCase(), from);
    const count = (this.pending.get(tag)?.count ?? 0) + 1;
    this.pending.set(tag, { chain: cid, linkId: l.id, to: l.to, from, body, names, count });
    return {
      linkId: l.id,
      to: l.to,
      tag,
      chain: cid,
      body,
      round,
      fromLabel,
      toLabel,
      text: wrapDelivery({ sourceTitle: fromLabel, round, linkId: l.id, body, instruction: l.instruction, peers }),
    };
  }

  private busyElsewhere(paneId: Uuid, chain: string): boolean {
    const own = this.chainOf.get(paneId);
    if (own !== undefined && own !== chain) return true;
    return [...this.pending.values()].some((p) => p.to === paneId && p.chain !== chain);
  }

  private hold(l: AgentLink, body: string): void {
    this.held.set(`${l.from}>${l.to}`, { linkId: l.id, from: l.from, to: l.to, body });
  }

  /**
   * A pane that owes no answer sends on its own. The chain it opens has the sender
   * as a member that already answered, and the links keep their rounds, so the
   * cap also bounds repeated openings. While either end is busy the send waits.
   */
  open(
    paneId: Uuid,
    send: Send,
    links: readonly AgentLink[],
    titleOf: (id: Uuid) => string,
    taught?: ReadonlyMap<string, Uuid>,
  ): OpenOutcome {
    const out = outgoing(links, paneId);
    if (out.length === 0) return { kind: "none" };
    this.remember(links);
    const labels = componentLabels(paneId, links, titleOf);
    const name = (p: Uuid): string => labels.get(p) ?? cleanLabel(titleOf(p));
    const targets = this.recipients(paneId, out, links, send.to, true, name, taught, true);
    if (targets.length === 0) {
      for (const l of out) {
        if (this.view(l.id).state !== "in-flight") this.setView(l.id, { state: "stopped", reason: "unknown-recipient" });
      }
      this.emit();
      return this.refusal("unknown-recipient", paneId, labels, send.body, out);
    }
    const free = targets.filter((l) => {
      this.held.delete(`${l.from}>${l.to}`);
      if (!this.busy(paneId) && this.free(l.to)) return true;
      this.hold(l, send.body);
      return false;
    });
    return free.length === 0 ? { kind: "none" } : this.opening(paneId, free, send.body, links, labels, titleOf);
  }

  private refusal(
    reason: "capped" | "unknown-recipient",
    sender: Uuid,
    labels: ReadonlyMap<Uuid, string>,
    body: string,
    links: readonly AgentLink[],
  ): OpenOutcome {
    return { kind: "refused", reason, chain: this.newId(), sender, label: labels.get(sender) ?? "", body, linkIds: links.map((l) => l.id) };
  }

  private opening(
    paneId: Uuid,
    targets: readonly AgentLink[],
    body: string,
    links: readonly AgentLink[],
    labels: Map<Uuid, string>,
    titleOf: (id: Uuid) => string,
  ): OpenOutcome {
    const id = this.newId();
    this.chains.set(id, { id, members: new Set([paneId]), left: new Set(), labels, opened: true });
    const deliveries = targets.flatMap((l) => this.hop(id, paneId, l, body, links, titleOf) ?? []);
    if (deliveries.length === 0) {
      this.chains.delete(id);
      this.emit();
      return this.refusal("capped", paneId, labels, body, targets);
    }
    this.chainOf.set(paneId, id);
    this.emit();
    return { kind: "open", chain: id, sender: paneId, label: labels.get(paneId) ?? "", body, linkIds: deliveries.map((d) => d.linkId), deliveries };
  }

  private free(paneId: Uuid): boolean {
    return !this.busy(paneId) && this.hasAgent(paneId);
  }

  /** The agent-opened chain the pane owes an answer to, and since which delivery. */
  owed(paneId: Uuid): { chain: string; sentAt: number } | null {
    const chain = this.chainOf.get(paneId);
    if (chain === undefined || !this.chains.get(chain)?.opened || !this.owes(paneId)) return null;
    return { chain, sentAt: this.sentAt.get(paneId)! };
  }

  /** No answer is coming from the pane: its branch of an agent-opened chain is over. Returns the hops to drop. */
  giveUp(paneId: Uuid, reason: "no-answer" | "unbound"): string[] {
    const o = this.owed(paneId);
    if (!o) return [];
    this.forwardedAt.set(paneId, o.sentAt);
    const state = reason === "unbound" ? "waiting-session" : "no-answer";
    for (const [id, e] of this.ends) if (e.from === paneId && this.view(id).rounds > 0) this.setView(id, { state });
    const dropped = this.endBranch(o.chain, reason);
    this.emit();
    return dropped;
  }

  /** The names a queued message shows its reader. */
  namesOf(tag: string): ReadonlyMap<string, Uuid> | undefined {
    const t = LinkRouter.parseTag(tag);
    return t?.link === "start" ? this.chains.get(t.chain)?.startNames : this.pending.get(tag)?.names;
  }

  /** Panes a hop of an agent-opened chain is queued to. */
  queuedTargets(): Uuid[] {
    return [...new Set([...this.pending.values()].filter((p) => this.chains.get(p.chain)?.opened).map((p) => p.to))];
  }

  /**
   * The pane has no agent to paste into: its queued hops of agent-opened chains
   * wait as sends again, their rounds undone. Returns the hops to drop.
   */
  park(paneId: Uuid): string[] {
    const dropped: string[] = [];
    const chains = new Set<string>();
    for (const [tag, p] of [...this.pending]) {
      if (p.to !== paneId || !this.chains.get(p.chain)?.opened) continue;
      this.pending.delete(tag);
      dropped.push(tag);
      chains.add(p.chain);
      this.setView(p.linkId, { rounds: Math.max(0, this.view(p.linkId).rounds - p.count), state: "idle" });
      // A send made meanwhile is newer and stays.
      const key = `${p.from}>${p.to}`;
      if (!this.held.has(key)) this.held.set(key, { linkId: p.linkId, from: p.from, to: p.to, body: p.body });
    }
    for (const id of chains) if (this.finished(id)) dropped.push(...this.endChain(id, "left"));
    this.emit();
    return dropped;
  }

  /** Opens the held sends whose two ends are free now. Those of a gone or disabled link are forgotten. */
  flushHeld(linksOf: (paneId: Uuid) => readonly AgentLink[], titleOf: (id: Uuid) => string): OpenOutcome[] {
    const done: OpenOutcome[] = [];
    const taken = new Set<string>();
    for (const [key, h] of this.held) {
      if (taken.has(key)) continue;
      const links = linksOf(h.from);
      const out = outgoing(links, h.from);
      if (!out.some((l) => l.id === h.linkId)) {
        this.held.delete(key);
        continue;
      }
      if (this.busy(h.from) || !this.free(h.to)) continue;
      // The same answer for several free peers goes out as one chain.
      const group = [...this.held].filter(
        ([, g]) => g.from === h.from && g.body === h.body && this.free(g.to) && out.some((l) => l.id === g.linkId),
      );
      const targets = group.flatMap(([k, g]) => {
        taken.add(k);
        this.held.delete(k);
        return out.filter((l) => l.id === g.linkId);
      });
      done.push(this.opening(h.from, targets, h.body, links, componentLabels(h.from, links, titleOf), titleOf));
    }
    return done;
  }

  hasHeld(): boolean {
    return this.held.size > 0;
  }

  /**
   * The link was disabled or deleted: what waits on it is never sent. Its held
   * sends go, its queued hops are undone, and a chain left with nothing coming
   * ends. Returns the hops to drop.
   */
  dropLink(linkId: string): string[] {
    for (const [key, h] of this.held) if (h.linkId === linkId) this.held.delete(key);
    const dropped: string[] = [];
    const chains = new Set<string>();
    for (const [tag, p] of [...this.pending]) {
      if (p.linkId !== linkId) continue;
      this.pending.delete(tag);
      dropped.push(tag);
      chains.add(p.chain);
      this.setView(linkId, { rounds: Math.max(0, this.view(linkId).rounds - p.count), state: "stopped" });
    }
    for (const id of chains) if (this.finished(id)) dropped.push(...this.endChain(id, "stopped"));
    this.emit();
    return dropped;
  }

  private dropHeldOf(panes: ReadonlySet<Uuid>): void {
    for (const [key, h] of this.held) if (panes.has(h.from) || panes.has(h.to)) this.held.delete(key);
  }

  /** The panes that still owe their chain an answer. */
  owing(): Uuid[] {
    return [...this.chainOf.keys()].filter((p) => this.owes(p));
  }

  /** The human typed in the pane. Returns the undelivered hops to it, for the caller to drop. */
  humanInput(paneId: Uuid): string[] {
    if (!this.humanInputMatters(paneId)) return [];
    const dropped = this.markLeft(paneId, "took-over");
    for (const [id, e] of this.ends) {
      if (e.from !== paneId && e.to !== paneId) continue;
      const v = this.view(id);
      // A link that was doing something shows why it stopped; an idle one has nothing to show.
      const active = v.rounds !== 0 || (v.state !== "idle" && v.reason !== "took-over");
      this.views.set(
        id,
        this.kept(id, paneId)
          ? { rounds: 0, state: v.state === "in-flight" || this.queuedOn(id) ? "in-flight" : "idle" }
          : active
            ? { rounds: 0, state: "stopped", reason: "took-over" }
            : { rounds: 0, state: "idle" },
      );
    }
    this.emit();
    return dropped;
  }

  /** Typing runs per keystroke: false when it changes nothing. A live chain may still reach the pane later, so it must be marked left first. */
  private humanInputMatters(paneId: Uuid): boolean {
    const own = this.chains.get(this.chainOf.get(paneId) ?? "");
    if (own && !this.survives(own, paneId, "took-over")) return true;
    for (const p of this.pending.values()) {
      const c = this.chains.get(p.chain);
      if (p.to === paneId && c && !this.survives(c, paneId, "took-over")) return true;
    }
    let inLink = false;
    for (const [id, e] of this.ends) {
      if (e.from !== paneId && e.to !== paneId) continue;
      inLink = true;
      const v = this.view(id);
      if (v.rounds !== 0 || (v.state !== "idle" && v.reason !== "took-over" && !this.kept(id, paneId))) return true;
    }
    if (!inLink) return false;
    for (const c of this.chains.values()) if (!c.left.has(paneId) && !this.survives(c, paneId, "took-over")) return true;
    return false;
  }

  private queuedOn(linkId: string): boolean {
    return [...this.pending.values()].some((p) => p.linkId === linkId);
  }

  /** A link stopped/deleted or a panel removed: its chain ends; links in flight take `state`. Returns the hops to drop. */
  endChainOf(paneId: Uuid, state?: LinkState, reason: ChainEndReason = "stopped"): string[] {
    const cid = this.chainOf.get(paneId);
    return cid === undefined ? [] : this.endChainById(cid, state, reason);
  }

  private endChainById(cid: string, state: LinkState | undefined, reason: ChainEndReason): string[] {
    const members = new Set(this.chains.get(cid)?.members);
    const dropped = this.endChain(cid, reason);
    if (state) {
      for (const [id, e] of this.ends) {
        if (members.has(e.from) || members.has(e.to)) {
          const v = this.view(id).state;
          if (v === "in-flight" || v === "stopped") this.setView(id, { state });
        }
      }
    }
    this.emit();
    return dropped;
  }

  /** The pane is in a chain, or a hop of a live chain is queued to it. */
  busy(paneId: Uuid): boolean {
    if (this.chainOf.has(paneId)) return true;
    for (const p of this.pending.values()) if (p.to === paneId) return true;
    return false;
  }

  /** Ends the pane's chain and every chain with a hop queued to it, as `endChainOf(…, "stopped", reason)` does. Returns the hops to drop. */
  stopChainsOf(paneId: Uuid, reason: ChainEndReason): string[] {
    const cids = new Set<string>();
    const own = this.chainOf.get(paneId);
    if (own !== undefined) cids.add(own);
    for (const p of this.pending.values()) if (p.to === paneId) cids.add(p.chain);
    const stopped = new Set<Uuid>([paneId]);
    for (const cid of cids) for (const p of this.chains.get(cid)?.members ?? []) stopped.add(p);
    this.dropHeldOf(stopped);
    const dropped: string[] = [];
    for (const cid of cids) dropped.push(...this.endChainById(cid, "stopped", reason));
    return dropped;
  }

  /** Whether any chain is running. */
  hasChains(): boolean {
    return this.chains.size > 0;
  }

  /** Ends every chain. Returns the undelivered hops, for the caller to drop. */
  stopAll(): string[] {
    this.held.clear();
    const dropped: string[] = [];
    for (const id of [...this.chains.keys()]) dropped.push(...this.endChain(id, "stopped"));
    for (const [id, v] of this.views) if (v.state === "in-flight") this.views.set(id, { ...v, state: "stopped" });
    this.emit();
    return dropped;
  }

  resetRounds(linkId: string): void {
    this.views.set(linkId, { rounds: 0, state: "idle" });
    this.emit();
  }

  forgetPane(paneId: Uuid): string[] {
    this.dropHeldOf(new Set([paneId]));
    const dropped = this.markLeft(paneId, "left");
    this.emit();
    return dropped;
  }

  inChain(paneId: Uuid): boolean {
    return this.chainOf.has(paneId);
  }

  view(linkId: string): LinkView {
    return this.views.get(linkId) ?? { rounds: 0, state: "idle" };
  }
}
