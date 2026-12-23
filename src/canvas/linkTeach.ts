// Sends linked agents the setup message on its own: after the owner draws or
// widens a link, and when a new agent starts in a linked pane (pure: no DOM,
// no IPC). Memory only, so nothing is re-sent because the app restarted.
import type { AgentLink, Uuid } from "../types";
import { LEAD_GRACE_MS } from "../workspace/chatMode";
import { componentLabels } from "./linkLabels";
import { outgoing } from "./linkModel";
import { linkSetup } from "./linkProtocol";

export const SETUP_TAG = "setup:";
export const isSetupTag = (tag: string): boolean => tag.startsWith(SETUP_TAG);

/** Long enough to draw a link, open its popover and make it two-way. */
export const TEACH_DEBOUNCE_MS = 6_000;
export interface TeachHost {
  linksOfPane(paneId: Uuid): readonly AgentLink[];
  titleOf(paneId: Uuid): string;
  hasAgent(paneId: Uuid): boolean;
  /** In a link chain: the setup waits. */
  busy(paneId: Uuid): boolean;
  /** Queue the setup, replacing one still waiting. False when the queue refused. */
  send(paneId: Uuid, text: string, tag: string): boolean;
}

interface Run {
  kind: string;
  n: number;
  goneAt: number | null;
}

export class LinkTeacher {
  private runs = new Map<Uuid, Run>();
  private due = new Set<Uuid>();
  private told = new Map<Uuid, string>();
  private labels = new Map<Uuid, Map<string, Uuid>>();
  /** Links the manager or a recipe made: they teach nobody by themselves. */
  private quiet = new Set<string>();
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private host: TeachHost,
    private now: () => number = Date.now,
  ) {}

  /** Lower-cased label -> pane, as this pane's agent was last told. */
  taughtBy(paneId: Uuid): ReadonlyMap<string, Uuid> | undefined {
    return this.labels.get(paneId);
  }

  /** A delivered message showed these names; the newest meaning of a name wins. */
  learn(paneId: Uuid, names: ReadonlyMap<string, Uuid>): void {
    this.labels.set(paneId, new Map([...(this.labels.get(paneId) ?? []), ...names]));
  }

  markQuiet(linkId: string): void {
    this.quiet.add(linkId);
  }

  /** The owner drew or widened a link. */
  linked(link: AgentLink): void {
    this.quiet.delete(link.id);
    this.due.add(link.from);
    this.due.add(link.to);
    this.arm();
  }

  /** The owner deleted or disabled a link: whoever was told that peer is told anew. */
  unlinked(link: AgentLink): void {
    for (const [pane, peer] of [[link.from, link.to], [link.to, link.from]]) {
      const told = this.told.get(pane)?.split(" ") ?? [];
      if (told.includes(`>${peer}`) || told.includes(`<${peer}`)) this.due.add(pane);
    }
    if (this.due.size > 0) this.arm();
  }

  /**
   * The pane's lead agent as of this snapshot (null: none). `restored`: the
   * pane itself started or resumed the agent when it opened, so its first run
   * is not a new one.
   */
  observe(paneId: Uuid, kind: string | null, restored: () => boolean): void {
    const run = this.runs.get(paneId);
    if (kind === null) {
      if (run && run.goneAt === null) run.goneAt = this.now();
      return;
    }
    if (run && run.kind === kind && (run.goneAt === null || this.now() - run.goneAt < LEAD_GRACE_MS)) {
      run.goneAt = null;
      return;
    }
    this.runs.set(paneId, { kind, n: (run?.n ?? 0) + 1, goneAt: null });
    // A new agent was told no names yet.
    if (run) this.labels.delete(paneId);
    const linked = this.host.linksOfPane(paneId).some((l) => l.enabled && !this.quiet.has(l.id) && (l.from === paneId || l.to === paneId));
    if (linked && (run || !restored())) this.due.add(paneId);
    if (this.due.has(paneId)) this.arm();
  }

  /** The pane got a fresh shell: whatever agent shows up next is a new run. */
  restarted(paneId: Uuid): void {
    const run = this.runs.get(paneId);
    if (run) run.goneAt = -Infinity;
  }

  private arm(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      this.flush();
    }, TEACH_DEBOUNCE_MS);
  }

  private flush(): void {
    let again = false;
    for (const pane of [...this.due]) {
      // No agent yet: still owed, and `observe` arms the timer when one shows.
      if (!this.host.hasAgent(pane)) continue;
      if (this.host.busy(pane)) {
        again = true;
        continue;
      }
      this.due.delete(pane);
      this.teach(pane, false);
    }
    if (again) this.arm();
  }

  /** `force` is the share button: send even what this run was already told. */
  teach(paneId: Uuid, force = true): void {
    const links = this.host.linksOfPane(paneId).filter((l) => l.enabled && (l.from === paneId || l.to === paneId));
    if (links.length === 0) return;
    const signature = [this.runs.get(paneId)?.n ?? 0, ...links.map((l) => (l.from === paneId ? `>${l.to}` : `<${l.from}`)).sort()].join(" ");
    if (!force && this.told.get(paneId) === signature) return;
    const all = componentLabels(paneId, this.host.linksOfPane(paneId), (id) => this.host.titleOf(id));
    const name = (id: Uuid): string => all.get(id) ?? "";
    const peers = outgoing(links, paneId).map((l) => l.to);
    const answering = peers.filter((p) => links.some((l) => l.from === p && l.to === paneId));
    const text = linkSetup(
      name(paneId),
      peers.map(name),
      answering.map(name),
      links.map((l) => ({ from: name(l.from), to: name(l.to), text: l.instruction ?? "" })),
    );
    this.due.delete(paneId);
    if (!this.host.send(paneId, text, SETUP_TAG + paneId)) {
      // The queue is full: still owed.
      this.due.add(paneId);
      this.told.delete(paneId);
      this.arm();
      return;
    }
    this.told.set(paneId, signature);
    // Names told earlier stay known: the agent may still use a removed peer's.
    this.labels.set(paneId, new Map([...(this.labels.get(paneId) ?? []), ...peers.map((p) => [name(p).toLowerCase(), p] as const)]));
  }

  /** The queued setup was removed or could not be pasted. */
  notSent(paneId: Uuid): void {
    this.told.delete(paneId);
  }

  forget(paneId: Uuid): void {
    // Closing a panel removes its links: whoever was told about it is told anew.
    for (const [pane, told] of this.told) {
      if (told.split(" ").some((s) => s.slice(1) === paneId)) this.due.add(pane);
    }
    if (this.due.size > 0) this.arm();
    this.runs.delete(paneId);
    this.due.delete(paneId);
    this.told.delete(paneId);
    this.labels.delete(paneId);
  }

  dispose(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
  }
}
