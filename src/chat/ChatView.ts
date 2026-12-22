// The chat view of an agent panel: the conversation from the agent's
// transcript, what it is doing now (from the screen), and a composer. The CLI
// keeps running in the panel's terminal; every action goes through `ChatHost`.
//
// Updates are incremental: rows are keyed and a node is only touched when what
// it shows changed, so selection, open cards and scroll survive.

import "./chat.css";
import type { ChatHost, ChatItem, ChatViewHandle, CreateChatView } from "./host";
import type { PeekReply } from "../remote/remoteOps";
import type { AgentPhase } from "../workspace/promptQueue";
import { onLangChange } from "../i18n/i18n";
import { announce, clipForSpeech } from "../a11y/announcer";
import {
  HARD_MAX_ITEMS,
  applyPage,
  buildRows,
  duration,
  emptyConversation,
  latestTodos,
  lastAnswer,
  reconcile,
  trimOldest,
  type Conversation,
  type PageRequest,
  type Pending,
  type Row,
} from "./chatModel";
import { Composer } from "./composer";
import { codePath, fileLink } from "./fileLink";
import { MenuBar } from "./menuBar";
import { Pictures } from "./pictures";
import { ToolGroup, todoList, type CardContext } from "./toolCard";
import { loadMarkdown, renderInto, type Markdown } from "./markdownView";
import { diffStat } from "./diffView";
import { baseName, button, h, icon, iconButton, setLabel, tr } from "./dom";

export const POLL_BUSY_MS = 700;
export const POLL_IDLE_MS = 4000;
const CHANGE_DEBOUNCE_MS = 120;
const SCREEN_LINES = 12;
/// Reads in a row while a page says there is more; the next poll goes on.
const DRAIN_MAX = 40;
/// Unbound replies in a row before the loaded conversation is dropped.
const UNBOUND_DROP = 3;
/// An agent gone for less is on its way back (`LeadGrace`).
const GONE_BANNER_MS = 7000;

const AGENT_NAMES: Record<string, string> = { claude: "Claude Code", codex: "Codex", agy: "Antigravity" };

interface RowView {
  el: HTMLElement;
  sig: string;
  group?: ToolGroup;
}

class ChatView implements ChatViewHandle {
  readonly element = h("div", "chat");
  private searchBar = h("div", "chat-search");
  private searchInput = h("input", "chat-search__input");
  private searchCount = h("span", "chat-search__count");
  private searchPrev = iconButton("up", "");
  private searchNext = iconButton("down", "");
  private searchClose = iconButton("close", "");
  private scroller = h("div", "chat-scroll");
  private column = h("div", "chat-col");
  private olderButton = button("", "chat-btn chat-older");
  private olderNote = h("div", "chat-note");
  private list = h("div", "chat-list");
  private empty = h("div", "chat-empty");
  private pill = button("", "chat-pill");
  private dock = h("div", "chat-dock");
  private todos = h("div", "chat-plan");
  private todoHead = h("button", "chat-plan__head");
  private todoBody = h("div", "chat-plan__body");
  private status = h("div", "chat-status");
  private statusText = h("span", "chat-status__text");
  private statusTime = h("span", "chat-status__time");
  private screenToggle = button("", "chat-btn chat-btn--quiet");
  private screen = h("pre", "chat-status__screen");
  private menu: MenuBar;
  private banner = h("div", "chat-banner");
  private composer: Composer;
  private pictures: Pictures;

  private conv: Conversation = emptyConversation();
  private rows: Row[] = [];
  private views = new Map<string, RowView>();
  private pending: Pending[] = [];
  private pendingSeq = 0;
  /// Whole texts fetched by "show all", by item id.
  private full = new Map<string, string>();
  /// The text a body waits for the renderer to draw.
  private plain = new WeakMap<HTMLElement, string>();
  private md: Markdown | null = null;
  private phase: AgentPhase = "none";
  private agentName: string | null = null;
  private state: "ok" | "unbound" | "error" | "loading" = "loading";
  private unboundCount = 0;
  private goneSince = 0;
  private lastSent = "";
  /// The conversation `/clear` was sent in, and when: the pane stays bound
  /// to it until the next message, and it must not come back meanwhile.
  private cleared: { conv: string; at: number } | null = null;
  private workingSince = 0;
  private lived = false;
  /// Opened in the middle of a turn: the transcript says when it began.
  private adoptStart = false;
  private announcePending = false;
  private announced = "";
  private todoKey = "";
  private shown = false;
  private disposed = false;
  private stick = true;
  private savedTop = 0;
  private reading = false;
  private again = false;
  private wantOlder = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private soon: ReturnType<typeof setTimeout> | null = null;
  private unsubscribe: Array<() => void> = [];
  private observer: ResizeObserver | null = null;
  private hits: HTMLElement[] = [];
  private hit = -1;
  private cardContext: CardContext;

  constructor(
    paneId: string,
    private host: ChatHost,
  ) {
    this.pictures = new Pictures(host, this.element);
    this.cardContext = {
      host,
      pictures: this.pictures,
      conv: () => this.conv.conv,
      copy: (text) => this.copy(text),
      resized: () => this.opened(),
    };
    this.menu = new MenuBar(host, () => this.refreshSoon());
    this.composer = new Composer({
      paneId,
      host,
      send: (text, attachments) => this.send(text, attachments),
      lastMessage: () => this.lastMessage(),
      resized: () => this.follow(),
    });

    this.buildSearch();
    this.scroller.setAttribute("role", "log");
    // Only finished answers are announced (src/a11y/announcer).
    this.scroller.setAttribute("aria-live", "off");
    this.scroller.tabIndex = 0;
    this.olderButton.addEventListener("click", () => this.requestOlder());
    this.olderButton.hidden = true;
    this.olderNote.hidden = true;
    this.column.append(this.olderButton, this.olderNote, this.list, this.empty);
    this.scroller.appendChild(this.column);
    this.scroller.addEventListener("scroll", () => this.scrolled());

    this.pill.hidden = true;
    this.pill.addEventListener("click", () => {
      this.stick = true;
      this.follow();
    });

    this.buildDock();
    this.element.append(this.searchBar, this.scroller, this.dock);
    this.element.addEventListener("click", (e) => this.linkClick(e));
    this.element.addEventListener("auxclick", (e) => this.linkClick(e));
    this.element.addEventListener("keydown", (e) => {
      const code = e.key === "Enter" || e.key === " " ? (e.target as Element).closest?.("code.chat-path") : null;
      if (!code) return;
      e.preventDefault();
      this.openCode(code);
    });

    const visible = (): void => {
      if (document.visibilityState === "visible") this.tick();
    };
    document.addEventListener("visibilitychange", visible);
    this.unsubscribe.push(
      () => document.removeEventListener("visibilitychange", visible),
      host.onChange(() => this.refreshSoon()),
      onLangChange(() => this.relabel()),
    );
    if (typeof ResizeObserver !== "undefined") {
      this.observer = new ResizeObserver(() => this.follow());
      this.observer.observe(this.list);
      this.observer.observe(this.scroller);
    }
    this.relabel();
  }

  // ── Handle ───────────────────────────────────────────────────────

  focus(): void {
    // Focusing must not throw away a selection being made in the transcript.
    if (this.selection() === "") this.composer.focus();
  }

  setShown(shown: boolean): void {
    if (this.disposed || shown === this.shown) return;
    this.shown = shown;
    if (shown) {
      this.composer.grow();
      this.scroller.scrollTop = this.stick ? this.scroller.scrollHeight : this.savedTop;
      this.tick();
    } else this.stopTimers();
  }

  setFontSize(px: number): void {
    this.element.style.setProperty("--chat-font", `${px}px`);
    this.composer.grow();
    this.follow();
  }

  attach(paths: readonly string[]): void {
    this.composer.attach(paths);
  }

  openSearch(): void {
    this.searchBar.hidden = false;
    this.searchInput.focus();
    this.searchInput.select();
    this.search(false);
  }

  selection(): string {
    const active = document.activeElement;
    if (active === this.composer.input) {
      const { selectionStart, selectionEnd, value } = this.composer.input;
      return value.slice(selectionStart, selectionEnd);
    }
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || !sel.anchorNode || !this.element.contains(sel.anchorNode)) return "";
    return sel.toString();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.stopTimers();
    for (const off of this.unsubscribe) off();
    this.unsubscribe = [];
    this.observer?.disconnect();
    this.pictures.clear();
    this.element.remove();
  }

  // ── Building ─────────────────────────────────────────────────────

  private buildSearch(): void {
    this.searchBar.hidden = true;
    this.searchInput.type = "text";
    this.searchInput.addEventListener("input", () => this.search(true));
    this.searchInput.addEventListener("keydown", (e) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === "Enter") {
        e.preventDefault();
        this.step(e.shiftKey ? -1 : 1);
      } else if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        this.closeSearch();
      }
    });
    this.searchCount.setAttribute("role", "status");
    this.searchPrev.addEventListener("click", () => this.step(-1));
    this.searchNext.addEventListener("click", () => this.step(1));
    this.searchClose.addEventListener("click", () => this.closeSearch());
    this.searchBar.append(this.searchInput, this.searchCount, this.searchPrev, this.searchNext, this.searchClose);
  }

  private buildDock(): void {
    this.todos.hidden = true;
    this.todoHead.type = "button";
    this.todoHead.setAttribute("aria-expanded", "false");
    this.todoBody.hidden = true;
    this.todoHead.addEventListener("click", () => {
      this.todoBody.hidden = !this.todoBody.hidden;
      this.todoHead.setAttribute("aria-expanded", String(!this.todoBody.hidden));
      this.follow();
    });
    this.todos.append(this.todoHead, this.todoBody);

    this.status.hidden = true;
    this.screen.hidden = true;
    this.screenToggle.setAttribute("aria-expanded", "false");
    this.screenToggle.addEventListener("click", () => {
      this.screen.hidden = !this.screen.hidden;
      this.screenToggle.setAttribute("aria-expanded", String(!this.screen.hidden));
      this.relabelScreenToggle();
      this.live();
      this.follow();
    });
    const line = h("div", "chat-status__line");
    const spinner = h("span", "chat-status__spinner");
    spinner.setAttribute("aria-hidden", "true");
    line.append(spinner, this.statusText, this.statusTime, this.screenToggle);
    this.status.append(line, this.screen);

    this.banner.hidden = true;
    this.banner.setAttribute("role", "status");

    const col = h("div", "chat-col chat-dock__col");
    col.append(this.todos, this.status, this.menu.element, this.banner, this.composer.element);
    this.dock.append(this.pill, col);
  }

  private relabel(): void {
    this.scroller.setAttribute("aria-label", tr("chat.log"));
    this.olderButton.textContent = tr("chat.older");
    this.olderNote.textContent = tr("chat.olderLimit");
    this.pill.replaceChildren(icon("down"), h("span", undefined, tr("chat.newMessages")));
    this.statusText.textContent = tr("chat.working");
    this.relabelScreenToggle();
    this.searchInput.placeholder = tr("chat.search");
    this.searchInput.setAttribute("aria-label", tr("chat.search"));
    setLabel(this.searchPrev, tr("chat.search.prev"));
    setLabel(this.searchNext, tr("chat.search.next"));
    setLabel(this.searchClose, tr("chat.close"));
    this.composer.relabel();
    this.todoKey = "";
    this.banner.dataset.key = "";
    for (const view of this.views.values()) view.el.remove();
    this.views.clear();
    this.render();
  }

  private relabelScreenToggle(): void {
    this.screenToggle.textContent = tr(this.screen.hidden ? "chat.showScreen" : "chat.hideScreen");
  }

  // ── Polling ──────────────────────────────────────────────────────

  private stopTimers(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    if (this.soon !== null) clearTimeout(this.soon);
    this.timer = this.soon = null;
  }

  private active(): boolean {
    return !this.disposed && this.shown && document.visibilityState !== "hidden";
  }

  private refreshSoon(): void {
    if (!this.active() || this.soon !== null) return;
    this.soon = setTimeout(() => {
      this.soon = null;
      this.tick();
    }, CHANGE_DEBOUNCE_MS);
  }

  private tick(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    if (!this.active()) return;
    this.live();
    void this.pull();
    const busy = this.phase === "working" || this.phase === "waiting";
    this.timer = setTimeout(() => this.tick(), busy ? POLL_BUSY_MS : POLL_IDLE_MS);
  }

  /// What the screen says now: phase, menu, preview, queue.
  private live(): void {
    const agent = this.host.agent();
    // `/clear` drops the agent for a moment: that is no news worth a banner.
    this.goneSince = agent !== null ? 0 : this.goneSince || (this.agentName === null ? 1 : Date.now());
    const phase = this.host.phase();
    const changed = phase !== this.phase;
    const wasBusy = this.phase === "working" || this.phase === "waiting";
    const busy = phase === "working" || phase === "waiting";
    this.phase = phase;
    const name = agent === null ? null : (AGENT_NAMES[agent] ?? agent);
    const renamed = name !== this.agentName;
    this.agentName = name;
    if (changed && phase === "working" && !wasBusy) this.workingSince = this.turnStart();
    if (!this.lived) this.adoptStart = phase === "working";
    this.lived = true;
    if (changed && wasBusy && !busy) {
      this.announcePending = true;
      // A slash command never reaches the transcript: don't wait for long.
      this.pending = this.pending.map((p) => ({ ...p, at: Math.min(p.at, Date.now() - 55_000) }));
    }

    const peek: PeekReply = this.host.peek(SCREEN_LINES);
    this.menu.update(agent === null ? { ...peek, menu: [] } : peek);

    this.status.hidden = phase !== "working";
    if (phase === "working") {
      this.statusTime.textContent = duration(Date.now() - this.workingSince);
      if (!this.screen.hidden) {
        const text = peek.lines.slice(-SCREEN_LINES).join("\n");
        if (this.screen.textContent !== text) this.screen.textContent = text;
      }
    }
    this.paintBanner(agent, peek);
    this.composer.setState(name ?? "", agent !== null, phase === "working");
    if (changed || renamed) this.render();
  }

  private turnStart(): number {
    const now = Date.now();
    for (let i = this.conv.items.length - 1; i >= 0; i--) {
      const it = this.conv.items[i];
      // A user message from just now; an older one belongs to another turn.
      if (it.role === "user") return it.ts_ms > now - 60_000 && it.ts_ms <= now ? it.ts_ms : now;
    }
    return now;
  }

  private paintBanner(agent: string | null, peek: PeekReply): void {
    const key =
      agent === null
        ? Date.now() - this.goneSince < GONE_BANNER_MS
          ? ""
          : "chat.noAgent"
        : peek.menu.length === 0 && (peek.blocked !== null || this.phase === "waiting")
          ? "chat.needsTerminal"
          : "";
    this.banner.hidden = key === "";
    if (this.banner.dataset.key === key) return;
    this.banner.dataset.key = key;
    if (!key) return;
    const open = button("", "chat-btn chat-btn--primary");
    open.dataset.action = "terminal";
    open.append(icon("terminal"), h("span", undefined, tr("chat.openTerminal")));
    open.addEventListener("click", () => this.host.showTerminal());
    this.banner.replaceChildren(h("span", "chat-banner__text", tr(key)), open);
  }

  private requestOlder(): void {
    if (this.wantOlder || !this.conv.older || this.conv.items.length >= HARD_MAX_ITEMS) return;
    this.wantOlder = true;
    this.olderButton.disabled = true;
    void this.pull();
  }

  /// One read at a time; asked while one runs, it goes again afterwards.
  private async pull(): Promise<void> {
    if (this.reading) {
      this.again = true;
      return;
    }
    this.reading = true;
    try {
      for (let n = 0; n < DRAIN_MAX; n++) {
        const conv = this.conv.conv;
        const older = this.wantOlder && conv !== "";
        this.wantOlder = false;
        const req: PageRequest = older ? { before: this.conv.start } : conv === "" ? {} : { after: this.conv.end };
        const was = older ? this.conv.start : this.conv.end;
        const reply = await this.host.read({ conv, ...req });
        if (this.disposed) return;
        if (older) this.olderButton.disabled = false;
        if (reply.state !== "ok") {
          this.failedRead(reply.state);
          return;
        }
        // Claude still appends bookkeeping lines to the file it left, so only
        // something the user said since then, not a longer file (or an answer read late), brings it back.
        const mark = this.cleared;
        if (mark?.conv === reply.page.conv && !reply.page.items.some((i) => i.role === "user" && i.ts_ms >= mark.at)) {
          this.state = "unbound";
          this.render();
          return;
        }
        this.cleared = null;
        this.unboundCount = 0;
        const recovered = this.state !== "ok";
        this.state = "ok";
        this.take(reply.page, req, recovered);
        const moved = older || req.after === undefined || this.conv.end !== was;
        if (!(this.wantOlder || (this.conv.newer && moved))) break;
      }
      this.announceAnswer();
    } catch {
      if (!this.disposed) this.failedRead("error");
    } finally {
      this.reading = false;
      if (this.again && !this.disposed) {
        this.again = false;
        void this.pull();
      }
    }
  }

  private failedRead(state: "unbound" | "error"): void {
    this.wantOlder = false;
    this.olderButton.disabled = false;
    this.state = state;
    if (state === "unbound" && ++this.unboundCount >= UNBOUND_DROP && this.conv.conv !== "") this.reset();
    this.render();
  }

  private reset(): void {
    this.conv = emptyConversation();
    this.pending = [];
    this.full.clear();
    this.announced = "";
    this.announcePending = false;
    this.stick = true;
    for (const view of this.views.values()) view.el.remove();
    this.views.clear();
    this.pictures.keep("", new Set());
  }

  private take(page: Parameters<typeof applyPage>[1], req: PageRequest, recovered: boolean): void {
    const first = this.conv.conv === "";
    const { next, effect } = applyPage(this.conv, page, req);
    if (effect === "reset") this.reset();
    const before = this.conv.items.length;
    const { older } = this.conv;
    const waiting = this.pending.length;
    this.conv = effect === "append" && this.stick ? trimOldest(next) : next;
    // What was there on the first read is old news.
    if (first || effect === "reset") this.announced = lastAnswer(this.conv.items)?.id ?? "";
    this.pending = reconcile(this.pending, this.conv.items, Date.now());
    if (this.adoptStart && this.conv.items.length) {
      this.adoptStart = false;
      const at = [...this.conv.items].reverse().find((it) => it.role === "user")?.ts_ms ?? 0;
      if (at > 0 && at < this.workingSince) this.workingSince = at;
    }
    // An idle poll changes nothing: leave the layout alone.
    const nothing = effect === "append" && page.items.length === 0;
    if (nothing && !recovered && waiting === this.pending.length && older === this.conv.older) return;
    const grew = effect === "append" && (page.items.length > 0 || this.conv.items.length !== before);
    this.render(effect === "prepend", grew);
  }

  private announceAnswer(): void {
    if (!this.announcePending) return;
    const answer = lastAnswer(this.conv.items);
    if (!answer || answer.id === this.announced) return;
    this.announced = answer.id;
    this.announcePending = false;
    announce(clipForSpeech(answer.text));
  }

  // ── Sending ──────────────────────────────────────────────────────

  private async send(text: string, attachments: readonly string[]): ReturnType<ChatHost["send"]> {
    const bubble: Pending = {
      id: ++this.pendingSeq,
      text,
      attachments: attachments.length,
      at: Date.now(),
      after: this.conv.items[this.conv.items.length - 1]?.id ?? "",
      idle: this.phase !== "working" && this.phase !== "waiting",
    };
    // Before the await: the transcript can get there first. A slash command
    // is never written to it.
    if (!text.startsWith("/")) this.pending.push(bubble);
    this.stick = true;
    this.render();
    let outcome: Awaited<ReturnType<ChatHost["send"]>> = "failed";
    try {
      outcome = await this.host.send(text, attachments);
    } finally {
      if (outcome !== "sent") this.pending = this.pending.filter((p) => p.id !== bubble.id);
      if (outcome === "sent" || outcome === "queued") this.lastSent = text;
      if (outcome === "sent" && /^\/(clear|new|reset)$/i.test(text.trim()) && this.conv.conv !== "") {
        this.cleared = { conv: this.conv.conv, at: Date.now() };
        this.reset();
        this.state = "unbound";
      }
      if (!this.disposed) {
        this.render();
        this.tick();
      }
    }
    return outcome;
  }

  private lastMessage(): string {
    if (this.lastSent) return this.lastSent;
    for (let i = this.conv.items.length - 1; i >= 0; i--) {
      if (this.conv.items[i].role === "user") return this.conv.items[i].text;
    }
    return "";
  }

  // ── Rendering ────────────────────────────────────────────────────

  private render(prepended = false, grew = false): void {
    if (this.disposed) return;
    const height = this.scroller.scrollHeight;
    const top = this.scroller.scrollTop;
    this.rows = buildRows(this.conv.items, this.phase, this.pending);
    this.reconcileRows();
    this.olderButton.hidden = !this.conv.older || this.conv.items.length >= HARD_MAX_ITEMS;
    this.olderNote.hidden = !this.conv.older || this.conv.items.length < HARD_MAX_ITEMS;
    this.paintEmpty();
    this.paintTodos();
    this.pictures.keep(
      this.conv.conv,
      new Set(this.conv.items.flatMap((it) => it.images?.map((i) => i.id) ?? [])),
    );
    if (this.stick) this.follow();
    else if (prepended) this.scroller.scrollTop = top + (this.scroller.scrollHeight - height);
    else if (grew) this.pill.hidden = false;
    if (!this.searchBar.hidden) this.search(false);
  }

  /// The reader opened something: stay where they are unless still at the end.
  private opened(): void {
    const s = this.scroller;
    this.stick = s.scrollHeight - s.scrollTop - s.clientHeight < 32;
  }

  private follow(): void {
    if (!this.stick || this.disposed) return;
    this.scroller.scrollTop = this.scroller.scrollHeight;
    this.pill.hidden = true;
  }

  private scrolled(): void {
    // A hidden view reports 0; that is not the reader's doing.
    if (!this.shown) return;
    const s = this.scroller;
    this.savedTop = s.scrollTop;
    this.stick = s.scrollHeight - s.scrollTop - s.clientHeight < 32;
    if (this.stick) this.pill.hidden = true;
    else if (s.scrollTop < 80) this.requestOlder();
  }

  private reconcileRows(): void {
    // A group keeps its node when paging moves its first call.
    const groups = new Map<string, RowView>();
    for (const [key, view] of this.views) if (view.group) groups.set(key, view);
    const next = new Map<string, RowView>();
    const taken = new Set<RowView>();
    let at: ChildNode | null = this.list.firstChild;
    for (const row of this.rows) {
      let view = this.views.get(row.key);
      if (row.type === "tools" && !view) {
        for (const [key, g] of groups) {
          if (row.tools.some((t) => g.group!.has(t.item.id))) {
            view = g;
            groups.delete(key);
            break;
          }
        }
      }
      if (view && taken.has(view)) view = undefined;
      view = this.paintRow(row, view);
      next.set(row.key, view);
      taken.add(view);
      if (view.el === at) at = at.nextSibling;
      else this.list.insertBefore(view.el, at);
    }
    const used = new Set([...next.values()].map((v) => v.el));
    for (const view of this.views.values()) if (!used.has(view.el)) view.el.remove();
    this.views = next;
  }

  private paintRow(row: Row, view: RowView | undefined): RowView {
    if (row.type === "tools") {
      if (!view?.group) {
        const group = new ToolGroup(this.cardContext);
        view = { el: group.element, sig: "", group };
      }
      view.group!.update(row.tools);
      return view;
    }
    const sig = this.signature(row);
    if (view && view.sig === sig) return view;
    const el = view?.el ?? h("div");
    this.fill(el, row);
    return { el, sig };
  }

  private signature(row: Exclude<Row, { type: "tools" }>): string {
    switch (row.type) {
      case "user":
      case "assistant":
      case "pictures":
        return `${this.conv.conv}|${row.item.id}|${row.item.more === true}|${row.item.images?.length ?? 0}|${row.item.text}`;
      case "footer":
        return JSON.stringify([row.ms, row.files]);
      case "pending":
        return row.pending.text;
    }
  }

  private fill(el: HTMLElement, row: Exclude<Row, { type: "tools" }>): void {
    delete el.dataset.item;
    switch (row.type) {
      case "user":
      case "assistant":
        this.fillMessage(el, row.type, row.item);
        return;
      case "pictures":
        el.className = "chat-msg chat-msg--pictures";
        el.replaceChildren(this.pictures.strip(this.conv.conv, row.item.images ?? []));
        return;
      case "pending": {
        el.className = "chat-msg chat-msg--user chat-msg--pending";
        const bubble = h("div", "chat-bubble", row.pending.text);
        bubble.dir = "auto";
        if (row.pending.attachments) bubble.append(h("span", "chat-bubble__files", ` +${row.pending.attachments}`));
        el.replaceChildren(bubble, h("div", "chat-msg__meta", tr("chat.sending")));
        return;
      }
      case "footer": {
        el.className = "chat-turn";
        const parts: Node[] = [];
        if (row.ms >= 1000) parts.push(h("span", undefined, tr("chat.turn.time", { time: duration(row.ms) })));
        if (row.files.length) {
          const added = row.files.reduce((n, f) => n + f.added, 0);
          const removed = row.files.reduce((n, f) => n + f.removed, 0);
          parts.push(h("span", undefined, tr("chat.turn.files", { n: row.files.length })), diffStat(added, removed));
          for (const file of row.files) {
            const b = button(baseName(file.path), "chat-turn__file");
            setLabel(b, tr("chat.openFile", { path: file.path }));
            b.addEventListener("click", () => this.host.openFile(file.path));
            parts.push(b);
          }
        }
        el.replaceChildren(...parts);
      }
    }
  }

  private fillMessage(el: HTMLElement, role: "user" | "assistant", item: ChatItem): void {
    el.className = `chat-msg chat-msg--${role}`;
    el.dataset.item = item.id;
    const body = h("div", role === "user" ? "chat-bubble" : "chat-body");
    // Each text takes its own direction, whatever the app's language.
    body.dir = "auto";
    this.paintText(body, role, this.full.get(item.id) ?? item.text);
    const actions = h("div", "chat-msg__actions");
    const copy = iconButton("copy", tr("chat.copyMessage"));
    copy.addEventListener("click", () => void this.copyMessage(item));
    actions.appendChild(copy);
    if (item.more && !this.full.has(item.id)) {
      const more = button(tr("chat.showAll"), "chat-btn chat-btn--quiet");
      more.dataset.action = "more";
      more.addEventListener("click", () => {
        more.disabled = true;
        void this.wholeText(item).then((text) => {
          if (this.disposed) return;
          if (text === null) {
            more.textContent = tr("chat.gone");
            return;
          }
          this.paintText(body, role, text);
          more.remove();
          this.follow();
        });
      });
      actions.appendChild(more);
    }
    const parts: HTMLElement[] = [];
    if (item.images?.length) parts.push(this.pictures.strip(this.conv.conv, item.images));
    if (item.text) parts.push(body);
    parts.push(actions);
    el.replaceChildren(...parts);
  }

  private paintText(body: HTMLElement, role: "user" | "assistant", text: string): void {
    if (role === "user") {
      body.textContent = text;
      return;
    }
    const copy = (t: string): void => this.copy(t);
    if (this.md) {
      renderInto(this.md, body, text, copy);
      return;
    }
    // Plain until the renderer is here, swapped once.
    body.textContent = text;
    body.classList.add("chat-body--plain");
    this.plain.set(body, text);
    void loadMarkdown().then(
      (md) => {
        this.md = md;
        if (this.disposed || this.plain.get(body) !== text) return;
        this.plain.delete(body);
        body.classList.remove("chat-body--plain");
        renderInto(md, body, text, copy);
        this.follow();
      },
      () => undefined,
    );
  }

  private async wholeText(item: ChatItem): Promise<string | null> {
    const known = this.full.get(item.id);
    if (known !== undefined) return known;
    try {
      const reply = await this.host.detail(this.conv.conv, item.id);
      if (reply.result !== "ok") return null;
      this.full.set(item.id, reply.text);
      return reply.text;
    } catch {
      return null;
    }
  }

  private copy(text: string): void {
    void this.host.copy(text).then(() => announce(tr("chat.copied")), () => undefined);
  }

  private async copyMessage(item: ChatItem): Promise<void> {
    const text = item.more ? await this.wholeText(item) : item.text;
    this.copy(text ?? item.text);
  }

  private paintEmpty(): void {
    let text = "";
    if (this.rows.length === 0) {
      if (this.state === "unbound") text = tr("chat.unbound");
      else if (this.state === "error") text = tr("chat.readError");
    }
    this.empty.hidden = text === "";
    const key = `${text}|${this.agentName ?? ""}`;
    if (this.empty.dataset.key === key) return;
    this.empty.dataset.key = key;
    const parts: HTMLElement[] = [];
    if (this.agentName) parts.push(h("div", "chat-empty__title", this.agentName));
    parts.push(h("div", undefined, text));
    this.empty.replaceChildren(...parts);
  }

  private paintTodos(): void {
    const todos = latestTodos(this.conv.items);
    const done = todos?.filter((t) => t.status === "completed").length ?? 0;
    const busy = this.phase === "working" || this.phase === "waiting";
    this.todos.hidden = !todos || (done === todos.length && !busy);
    const key = JSON.stringify(todos);
    if (!todos || key === this.todoKey) return;
    this.todoKey = key;
    const current = todos.find((t) => t.status === "in_progress");
    const bar = h("span", "chat-plan__bar");
    const fill = h("span");
    fill.style.width = `${Math.round((done / todos.length) * 100)}%`;
    bar.appendChild(fill);
    const chevron = icon("chevron");
    chevron.classList.add("chat-plan__chevron");
    this.todoHead.replaceChildren(
      chevron,
      h("span", "chat-plan__count", tr("chat.plan", { done, total: todos.length })),
      h("span", "chat-plan__current", current?.text ?? ""),
      bar,
    );
    this.todoBody.replaceChildren(todoList(todos));
  }

  // ── Links ────────────────────────────────────────────────────────

  private linkClick(e: MouseEvent): void {
    const code = (e.target as Element | null)?.closest?.("code.chat-path");
    if (code) {
      // Selecting the name is not asking to open it.
      if (e.type === "click" && this.selection() === "") this.openCode(code);
      return;
    }
    const a = (e.target as Element | null)?.closest?.("a");
    if (!a) return;
    // Nothing in here may navigate the app's own webview.
    e.preventDefault();
    if (e.button > 1 || !this.md) return;
    const href = a.getAttribute("href") ?? "";
    const file = fileLink(href);
    if (file !== null) {
      this.host.openFile(file);
      return;
    }
    const link = this.md.classifyLink(href);
    if (link.kind === "external") this.host.openUrl(link.url);
    else if (link.kind === "anchor") {
      const inside = a.closest(".chat-md");
      const target = [...(inside?.querySelectorAll("[id]") ?? [])].find(
        (n) => n.id === this.md!.ID_PREFIX + link.id || n.id === link.id,
      );
      target?.scrollIntoView?.({ block: "nearest" });
    }
  }

  /// Read from the text again: nothing an author wrote is trusted.
  private openCode(code: Element): void {
    const path = codePath(code.textContent ?? "");
    if (path) this.host.openFile(path);
  }

  // ── Search ───────────────────────────────────────────────────────

  private search(typed: boolean): void {
    const query = this.searchInput.value.trim().toLowerCase();
    const current = this.hits[this.hit];
    for (const el of this.hits) el.classList.remove("chat-hit", "chat-hit--current");
    this.hits = [];
    if (query) {
      for (const row of this.rows) {
        const view = this.views.get(row.key);
        if (!view) continue;
        if (view.group) {
          for (const c of view.group.searchable()) if (c.text.includes(query)) this.hits.push(c.element);
        } else if (row.type === "user" || row.type === "assistant") {
          const text = view.el.querySelector(".chat-bubble, .chat-body")?.textContent ?? "";
          if (text.toLowerCase().includes(query)) this.hits.push(view.el);
        }
      }
    }
    for (const el of this.hits) el.classList.add("chat-hit");
    const kept = this.hits.indexOf(current);
    // A new query starts at the newest match.
    this.hit = !typed && kept >= 0 ? kept : this.hits.length - 1;
    this.showHit(typed);
  }

  private step(by: number): void {
    if (this.hits.length === 0) return;
    this.hits[this.hit]?.classList.remove("chat-hit--current");
    this.hit = (this.hit + by + this.hits.length) % this.hits.length;
    this.showHit(true);
  }

  private showHit(scroll: boolean): void {
    const el = this.hits[this.hit];
    this.searchCount.textContent = !this.searchInput.value.trim()
      ? ""
      : el
        ? `${this.hit + 1}/${this.hits.length}`
        : tr("chat.search.none");
    if (!el) return;
    el.classList.add("chat-hit--current");
    if (!scroll) return;
    for (const view of this.views.values()) if (view.group && view.el.contains(el)) view.group.reveal(el);
    this.stick = false;
    el.scrollIntoView?.({ block: "nearest" });
  }

  private closeSearch(): void {
    this.searchBar.hidden = true;
    this.searchInput.value = "";
    this.search(false);
    this.composer.focus();
  }
}

export const createChatView: CreateChatView = (paneId, host) => new ChatView(paneId, host);

