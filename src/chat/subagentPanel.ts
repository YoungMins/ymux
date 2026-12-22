// The pane agent's subagents: a card beside the messages when there is room (the
// message column moves aside for it), else a button with a count in the strip
// above them that opens the same list as a popover. A row opens that
// subagent's conversation.

import type { ChatHost, ChatSubagent } from "./host";
import type { AgentPhase } from "../workspace/promptQueue";
import { duration } from "./chatModel";
import { layoutScale, Popover, Steady } from "./popover";
import { button, h, icon, iconButton, setLabel, tr } from "./dom";

export const SUBS_POLL_MS = 3000;
/// The card's width, in its font size (chat.css).
export const CARD_EM = 15;
/// The message column's (chat.css), and how much of it the card may take.
export const COLUMN_EM = 52;
const GIVE_EM = 1.5;
const GAP = 6;

/// Panels whose card was collapsed to the icon.
const collapsed = new Set<string>();

export function clearCollapsed(): void {
  collapsed.clear();
}

/// What the card needs of the width beside the column: its end padding is free.
export function cardRoom(padding: number, card: number): number {
  return Math.max(0, card + 2 * GAP - padding);
}

/// Whether the card fits beside the message column without covering text.
export function cardFits(width: number, column: number, padding: number, card: number): boolean {
  return width > 0 && width >= column + cardRoom(padding, card);
}

export function elapsed(s: ChatSubagent, now: number): string {
  if (s.started_ms === 0) return "";
  const end = s.status === "done" ? s.ended_ms : now;
  return end > 0 ? duration(end - s.started_ms) : "";
}

/// Antigravity names every subagent "subagent"; say that in the reader's words.
export function subName(name: string): string {
  return name === "subagent" ? tr("chat.subs.unnamed") : name;
}

/// Whether a subagent's second line only says its name again ("Explorer the
/// 2nd" / "explorer").
function repeatsName(name: string, task: string): boolean {
  const said = task.trim().toLowerCase();
  return !said || said === name.replace(/\s+the\s+\d+(?:st|nd|rd|th)$/i, "").trim().toLowerCase();
}

export function statusName(status: ChatSubagent["status"]): string {
  return tr(`chat.subs.status.${status}`);
}

interface RowView {
  el: HTMLButtonElement;
  sig: string;
  time: HTMLElement;
}

export interface SubagentPanelOptions {
  paneId: string;
  host: ChatHost;
  root: HTMLElement;
  scroller: HTMLElement;
  column: HTMLElement;
  /// A row was chosen; `via` says where focus belongs on the way back.
  open: (sub: ChatSubagent, via: "row" | "icon") => void;
  /// The list or a running time changed.
  changed: () => void;
  /// Card or button was decided; what is above the transcript may follow.
  placed: () => void;
}

export class SubagentPanel {
  readonly card = h("div", "chat-subs");
  readonly toggle = iconButton("agent", "", "chat-subs-btn");
  private name = h("span", "chat-subs-btn__name");
  private badge = h("span", "chat-subs-btn__badge");
  readonly popover: Popover;
  private body = h("div", "chat-subs__body");
  private title = h("span", "chat-subs__title");
  private count = h("span", "chat-subs__count");
  private pin = button("", "chat-iconbtn chat-subs__pin");
  private scroll = h("div", "chat-subs__scroll");
  private running = h("div", "chat-subs__list");
  private fold = button("", "chat-subs__fold");
  private finished = h("div", "chat-subs__list chat-subs__list--finished");
  /// Those that appeared while the popover is open: below everything.
  private late = h("div", "chat-subs__list");
  private steady = new Steady(() => this.body.querySelectorAll<HTMLElement>(".chat-subs__row"), this.scroll);
  list: ChatSubagent[] = [];
  private views = new Map<string, RowView>();
  private signature = "";
  /// The fold as the reader left it; null follows what runs.
  private unfolded: boolean | null = null;
  private current = "";
  private shown = false;
  private disposed = false;
  private suspended = false;
  private busy = false;
  private seq = 0;
  private applied = 0;
  private lastConv = "";
  private lastAgent = "";
  private timer: ReturnType<typeof setTimeout> | null = null;
  private fetched = 0;

  constructor(private opts: SubagentPanelOptions) {
    this.card.hidden = this.toggle.hidden = true;
    this.toggle.append(this.name, this.badge);
    const pop = h("div", "chat-subs-pop");
    this.popover = new Popover(this.toggle, this.toggle, pop, () => this.regroup());
    this.toggle.addEventListener("click", () => {
      if (this.popover.isOpen) return this.popover.close();
      this.steady.reset();
      this.popover.open();
      this.place();
      (this.rows()[0] ?? pop).focus({ preventScroll: true });
      void this.refresh();
    });
    // The pane hands a click on anything but a control to the composer.
    this.card.addEventListener("click", (e) => e.stopPropagation());
    this.pin.addEventListener("click", () => this.collapse(!collapsed.has(opts.paneId)));
    this.fold.addEventListener("click", () => {
      this.unfolded = this.finished.hidden;
      this.paintFold();
      this.steady.note(false);
    });
    const head = h("div", "chat-subs__head");
    head.append(this.title, this.count, this.pin);
    this.scroll.append(this.running, this.fold, this.finished, this.late);
    this.body.append(head, this.scroll);
    pop.appendChild(this.body);
    this.relabel();
  }

  // ── From the view ────────────────────────────────────────────────

  setShown(shown: boolean): void {
    this.shown = shown;
    if (shown) void this.refresh();
    else {
      this.popover.close();
      this.stop();
    }
  }

  /// The pane's agent, conversation and phase now.
  context(agent: string | null, conv: string, phase: AgentPhase): void {
    const busy = phase === "working" || phase === "waiting";
    const other =
      (conv !== "" && this.lastConv !== "" && conv !== this.lastConv) ||
      (agent !== null && this.lastAgent !== "" && agent !== this.lastAgent);
    const turned = busy !== this.busy;
    this.busy = busy;
    if (conv !== "") this.lastConv = conv;
    if (agent !== null) this.lastAgent = agent;
    if (other) this.clear();
    if ((other || turned) && this.shown) void this.refresh();
    else this.arm();
  }

  clear(): void {
    // Nothing asked before this counts any more.
    this.applied = this.seq;
    this.unfolded = null;
    this.take([]);
  }

  /// `/clear` was sent: show none until the new conversation is there.
  suspend(on: boolean): void {
    this.suspended = on;
    if (on) this.clear();
    else void this.refresh();
  }

  async refresh(): Promise<void> {
    if (this.disposed || !this.shown || this.suspended) return;
    const seq = ++this.seq;
    this.fetched = Date.now();
    this.arm();
    let list: ChatSubagent[];
    try {
      list = await this.opts.host.subagents();
    } catch {
      return;
    }
    if (this.disposed || seq <= this.applied) return;
    this.applied = seq;
    this.take(list);
  }

  /// The subagent whose conversation is open, "" none.
  setCurrent(id: string): void {
    this.current = id;
    for (const [key, view] of this.views) {
      if (key === id) view.el.setAttribute("aria-current", "true");
      else view.el.removeAttribute("aria-current");
    }
  }

  /// Focus back where the conversation was opened from; false if that is gone.
  focusBack(id: string, via: "row" | "icon"): boolean {
    const row = this.views.get(id)?.el;
    if (via === "row" && !this.card.hidden && row && !row.closest("[hidden]")) row.focus({ preventScroll: true });
    else if (!this.toggle.hidden) this.toggle.focus({ preventScroll: true });
    else return false;
    return true;
  }

  relabel(): void {
    this.popover.close();
    this.title.textContent = this.name.textContent = tr("chat.subs.title");
    this.popover.element.setAttribute("aria-label", tr("chat.subs.title"));
    this.card.setAttribute("aria-label", tr("chat.subs.title"));
    this.card.setAttribute("role", "region");
    this.signature = "";
    for (const view of this.views.values()) view.el.remove();
    this.views.clear();
    this.take(this.list);
  }

  /// Card or button, and where: the card below what is above the transcript,
  /// clear of its scrollbar, with the column making room.
  place(): void {
    const { root, scroller, column, paneId } = this.opts;
    const any = this.list.length > 0;
    const font = parseFloat(getComputedStyle(this.card.isConnected ? this.card : root).fontSize) || 13;
    const padding = parseFloat(getComputedStyle(column).paddingInlineEnd) || 0;
    const fits = cardFits(scroller.clientWidth, (COLUMN_EM - GIVE_EM) * font, padding, CARD_EM * font);
    const docked = any && fits && !collapsed.has(paneId);
    this.card.hidden = !docked;
    this.toggle.hidden = !any || docked;
    this.pin.hidden = !fits;
    const label = tr(docked ? "chat.subs.collapse" : "chat.subs.expand");
    if (this.pin.title !== label) {
      setLabel(this.pin, label);
      this.pin.replaceChildren(icon(docked ? "close" : "list"));
    }
    if (docked || !any) this.popover.close();
    const home = docked ? this.card : this.popover.element;
    if (this.body.parentElement !== home) this.keepingFocus(() => home.appendChild(this.body));
    const bar = Math.max(0, scroller.offsetWidth - scroller.clientWidth);
    root.style.setProperty("--chat-aside", docked ? `${cardRoom(padding, CARD_EM * font)}px` : "0px");
    root.style.setProperty("--chat-scrollbar", `${bar}px`);
    this.opts.placed();
    const edge = `${bar + GAP}px`;
    this.card.style.top = `${scroller.offsetTop + GAP}px`;
    this.card.style.insetInlineEnd = edge;
    this.card.style.maxHeight = scroller.clientHeight > 0 ? `${scroller.clientHeight - 2 * GAP}px` : "";
    if (!this.popover.isOpen) return;
    const pop = this.popover.element;
    const rect = root.getBoundingClientRect();
    if (rect.height === 0) return this.steady.note();
    const scale = layoutScale(root, rect);
    const below = (this.toggle.getBoundingClientRect().bottom - rect.top) / scale + 4;
    pop.style.top = `${below}px`;
    pop.style.insetInlineEnd = edge;
    pop.style.maxHeight = `${Math.max(0, rect.height / scale - below - 4)}px`;
    this.steady.note();
  }

  dispose(): void {
    this.popover.close();
    this.disposed = true;
    this.stop();
  }

  // ── Polling ──────────────────────────────────────────────────────

  private live(): boolean {
    return this.busy || this.list.some((s) => s.status !== "done");
  }

  private stop(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
  }

  /// A second's tick for the running times; every third one reads again.
  private arm(): void {
    if (this.timer !== null || this.disposed || !this.shown || !this.live()) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      if (document.visibilityState === "hidden") return;
      if (Date.now() - this.fetched >= SUBS_POLL_MS) void this.refresh();
      this.paintTimes();
      this.opts.changed();
      this.arm();
    }, 1000);
  }

  private collapse(to: boolean): void {
    if (to) collapsed.add(this.opts.paneId);
    else collapsed.delete(this.opts.paneId);
    const had = this.body.contains(document.activeElement);
    this.popover.close();
    this.place();
    if (had) (this.card.hidden ? this.toggle : this.pin).focus({ preventScroll: true });
  }

  // ── Painting ─────────────────────────────────────────────────────

  private rows(): HTMLButtonElement[] {
    return [...this.body.querySelectorAll<HTMLButtonElement>(".chat-subs__row")].filter((r) => !r.closest("[hidden]"));
  }

  /// Moving a node blurs what it holds.
  private keepingFocus(move: () => void): void {
    const active = document.activeElement as HTMLElement | null;
    const inside = active !== null && this.body.contains(active);
    const top = this.scroll.scrollTop;
    move();
    this.scroll.scrollTop = top;
    if (inside && active !== document.activeElement && active.isConnected) active.focus({ preventScroll: true });
  }

  private take(list: ChatSubagent[]): void {
    const signature = JSON.stringify(list);
    if (signature === this.signature) return;
    this.signature = signature;
    this.list = list;
    const focused = this.body.contains(document.activeElement) ? document.activeElement : null;
    const running = list.filter((s) => s.status !== "done");
    const done = list.filter((s) => s.status === "done");
    // While the popover is open nothing changes place: a row stays in its
    // group, a gone one stays, and a new one goes to the end.
    const held = this.popover.isOpen && list.length > 0;
    this.keepingFocus(() => {
      if (!held) {
        this.fill(this.running, running);
        this.fill(this.finished, done);
        this.fill(this.late, []);
        return;
      }
      for (const s of list) {
        const { el } = this.row(s);
        if (!el.parentElement) this.late.appendChild(el);
      }
    });
    for (const [id, view] of this.views) {
      if (held || list.some((s) => s.id === id)) continue;
      view.el.remove();
      this.views.delete(id);
    }
    this.count.textContent = running.length ? tr("chat.subs.running", { n: running.length }) : "";
    this.badge.textContent = String(running.length || list.length);
    this.badge.classList.toggle("chat-subs-btn__badge--idle", running.length === 0);
    const name = running.length
      ? tr("chat.subs.running", { n: running.length })
      : tr("chat.subs.finished", { n: list.length });
    setLabel(this.toggle, `${tr("chat.subs.title")}: ${name}`);
    this.fold.textContent = tr("chat.subs.finished", { n: done.length });
    if (!held) {
      this.fold.hidden = done.length === 0;
      this.paintFold();
    }
    this.paintTimes();
    this.place();
    // Its row went into the closed fold, or away: stay where Escape works.
    if (focused && (!focused.isConnected || focused.closest(".chat-subs__list[hidden]"))) {
      const next = !this.fold.hidden ? this.fold : this.popover.isOpen ? this.popover.element : this.toggle;
      next.focus({ preventScroll: true });
    }
    this.arm();
    this.opts.changed();
  }

  /// The popover closed: put every row where it belongs.
  private regroup(): void {
    this.signature = "";
    for (const view of this.views.values()) view.sig = "";
    if (!this.disposed) this.take(this.list);
  }

  private paintFold(): void {
    const open = this.unfolded ?? this.list.every((s) => s.status === "done");
    this.finished.hidden = !open || this.fold.hidden;
    this.fold.setAttribute("aria-expanded", String(!this.finished.hidden));
  }

  private paintTimes(): void {
    const now = Date.now();
    for (const s of this.list) {
      const time = this.views.get(s.id)?.time;
      const text = elapsed(s, now);
      if (time && time.textContent !== text) time.textContent = text;
    }
  }

  private fill(box: HTMLElement, subs: readonly ChatSubagent[]): void {
    let at: ChildNode | null = box.firstChild;
    for (const s of subs) {
      const view = this.row(s);
      if (view.el === at) at = at.nextSibling;
      else box.insertBefore(view.el, at);
    }
    // What is left moved to the other list or is gone.
    while (at) {
      const next: ChildNode | null = at.nextSibling;
      at.remove();
      at = next;
    }
  }

  private row(s: ChatSubagent): RowView {
    let view = this.views.get(s.id);
    if (!view) {
      const el = button("", "chat-subs__row");
      el.dataset.id = s.id;
      view = { el, sig: "", time: h("span", "chat-subs__time") };
      el.addEventListener("click", (e) => {
        const found = this.list.find((x) => x.id === s.id);
        if (!found || !this.steady.ok(e, el)) return;
        const via = this.popover.isOpen ? "icon" : "row";
        this.popover.close();
        this.opts.open(found, via);
      });
      if (s.id === this.current) el.setAttribute("aria-current", "true");
      this.views.set(s.id, view);
    }
    const sig = JSON.stringify([s.name, s.task, s.model, s.status]);
    if (sig === view.sig) return view;
    view.sig = sig;
    // Open popover: a row already drawn keeps its lines, so none below moves.
    if (this.popover.isOpen && view.el.hasChildNodes()) {
      const put = (selector: string, text: string): void => {
        const line = view.el.querySelector(selector);
        if (line && text) line.textContent = text;
      };
      view.el.querySelector(".chat-subs__dot")!.className = `chat-subs__dot chat-subs__dot--${s.status}`;
      put(".chat-sr", statusName(s.status));
      put(".chat-subs__name", subName(s.name));
      put(".chat-subs__task", s.task);
      put(".chat-subs__model", s.model);
      return view;
    }
    const dot = h("span", `chat-subs__dot chat-subs__dot--${s.status}`);
    dot.setAttribute("aria-hidden", "true");
    const name = h("span", "chat-subs__name", subName(s.name));
    const task = h("span", "chat-subs__task", s.task);
    task.title = s.task;
    task.dir = "auto";
    const parts = [dot, h("span", "chat-sr", statusName(s.status)), name, view.time];
    if (!repeatsName(s.name, s.task)) parts.push(task);
    if (s.model) parts.push(h("span", "chat-subs__model", s.model));
    view.el.replaceChildren(...parts);
    return view;
  }
}
