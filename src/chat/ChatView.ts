// The chat view of an agent panel: the conversation from the agent's
// transcript, what it is doing now (from the screen), and a composer. The CLI
// keeps running in the panel's terminal; every action goes through `ChatHost`.
//
// Updates are incremental: rows are keyed and a node is only touched when what
// it shows changed, so selection, open cards and scroll survive.

import "./chat.css";
import type { ChatHost, ChatItem, ChatPeek, ChatSubagent, ChatViewHandle, CreateChatView } from "./host";
import type { AgentPhase } from "../workspace/promptQueue";
import { announce, clipForSpeech } from "../a11y/announcer";
import {
  HARD_MAX_ITEMS,
  applyPage,
  buildRows,
  duration,
  isCommand,
  isCompact,
  tokenCount,
  latestTodos,
  lastAnswer,
  reconcile,
  trimOldest,
  compareIds,
  type ChangedFile,
  type PageRequest,
  type Pending,
  type Row,
  isUserTurn,
} from "./chatModel";
import { commandList, find } from "./commandMatch";
import { COMMANDS } from "./commandTable";
import { CommandCard } from "./commandCard";
import { Composer } from "./composer";
import { codePath, fileLink } from "./fileLink";
import { MenuBar } from "./menuBar";
import { ModelBar } from "./modelBar";
import { elapsed, statusName, subName, SubagentPanel } from "./subagentPanel";
import { Transcript, type RowView } from "./transcript";
import { Pictures } from "./pictures";
import { ToolGroup, todoList, type CardContext } from "./toolCard";
import { loadMarkdown, renderInto, type Markdown } from "./markdownView";
import { PromptBar } from "./promptBar";
import { dayLabel, fullLabel, ownPrompts, stampLabel, withDays } from "./promptNav";
import { getLang, onLangChange } from "../i18n/i18n";
import { diffStat } from "./diffView";
import { fileLabel } from "./toolLabel";
import { button, h, icon, iconButton, markLang, setLabel, tr } from "./dom";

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
/// Changed files of a turn listed before "show all".
const FILES_SHOWN = 6;
/// What of a command's output shows before "show all".
const OUTPUT_SHOWN = 8;
const OUTPUT_CHARS = 1200;

const AGENT_NAMES: Record<string, string> = { claude: "Claude Code", codex: "Codex", agy: "Antigravity" };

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
  private models: ModelBar;
  private card: CommandCard;
  private subs: SubagentPanel;
  private prompts: PromptBar;
  /// Above the transcript: an open subagent's header, the subagents' button.
  private strip = h("div", "chat-strip");
  private subHead = h("div", "chat-subhead");
  private subBack = button("", "chat-btn chat-subhead__back");
  private subName = h("span", "chat-subhead__name");
  private subTask = h("span", "chat-subhead__task");
  private subStatus = h("span", "chat-subhead__status");
  private subTime = h("span", "chat-subhead__time");
  private readonlyBar = h("div", "chat-readonly");
  private readonlyText = h("span", "chat-readonly__text");
  private readonlyBack = button("", "chat-btn");

  /// The pane's own conversation, and the one on screen.
  private main: Transcript;
  private cur: Transcript;
  /// The open subagent, and where it was opened from.
  private opened_: { info: ChatSubagent; via: "row" | "icon" } | null = null;
  private watching = false;
  /// The main agent answered while a subagent is open.
  private mainNews = false;
  /// How far `watchMain` has looked.
  private watched = 0;
  private mainGone = 0;
  private pending: Pending[] = [];
  /// When the agent was last seen working or waiting.
  private busyAt = 0;
  private notSent = false;
  /// The last delivery from the queue seen (null before the first look), and
  /// the last item at that look.
  private deliveredN: number | null = null;
  private queueAfter = "";
  /// The newest user message's time.
  private userAt = 0;
  private pendingSeq = 0;
  /// The text a body waits for the renderer to draw.
  private plain = new WeakMap<HTMLElement, string>();
  private md: Markdown | null = null;
  private phase: AgentPhase = "none";
  private agentName: string | null = null;
  private unboundCount = 0;
  private goneSince = 0;
  private lastSent = "";
  /// The conversation `/clear` was sent in, and when: the pane stays bound
  /// to it until the next message, and it must not come back meanwhile.
  private cleared: { conv: string; at: number } | null = null;
  private workingSince = 0;
  private lived = false;
  /// Opened in the middle of a turn: the transcript says when it began.
  private announcePending = false;
  private announced = "";
  /// The local day the labels were drawn on.
  private day = new Date().toDateString();
  private todoKey = "";
  private shown = false;
  private disposed = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private soon: ReturnType<typeof setTimeout> | null = null;
  private unsubscribe: Array<() => void> = [];
  private observer: ResizeObserver | null = null;

  constructor(
    paneId: string,
    private host: ChatHost,
  ) {
    this.main = this.cur = this.transcript();
    this.menu = new MenuBar(host, () => this.refreshSoon());
    this.models = new ModelBar(host, this.element, () => this.follow());
    this.composer = new Composer({
      footer: this.models.element,
      paneId,
      host,
      // A subagent's conversation takes no messages.
      send: (text, attachments) => (this.opened_ ? Promise.resolve("failed") : this.send(text, attachments)),
      lastMessage: () => this.lastMessage(),
      resized: () => this.follow(),
      stop: () => void this.stop(),
      root: this.element,
      openModels: () => this.opened_ === null && this.models.reveal(),
      openCard: (which) => this.opened_ === null && this.openCard(which),
      dialogPending: () => this.dialogPending(),
    });
    this.card = new CommandCard({
      host,
      root: this.element,
      anchor: this.composer.element,
      send: (text, screen) => void this.composer.command(text, screen),
      focus: () => this.composer.focus(),
    });

    this.buildSearch();
    this.scroller.setAttribute("role", "log");
    // Only finished answers are announced (src/a11y/announcer).
    this.scroller.setAttribute("aria-live", "off");
    this.scroller.tabIndex = 0;
    this.olderButton.addEventListener("click", () => this.requestOlder());
    this.olderButton.hidden = true;
    this.olderNote.hidden = true;
    this.column.append(this.olderButton, this.olderNote, this.cur.list, this.empty);
    this.scroller.appendChild(this.column);
    this.scroller.addEventListener("scroll", () => this.scrolled());

    this.pill.hidden = true;
    this.pill.addEventListener("click", () => {
      this.cur.stick = true;
      this.follow();
      this.prompts.schedule();
    });
    this.prompts = new PromptBar({
      root: this.element,
      scroller: this.scroller,
      current: () => this.cur,
      shown: () => this.shown,
      older: () => this.requestOlder(),
    });

    this.buildDock();
    this.subs = new SubagentPanel({
      paneId,
      host,
      root: this.element,
      scroller: this.scroller,
      column: this.column,
      open: (sub, via) => this.openSub(sub, via),
      changed: () => this.paintSubHead(),
      placed: () => {
        this.strip.hidden = this.subHead.hidden && (this.subs?.toggle.hidden ?? true);
        this.strip.classList.toggle("chat-strip--sub", !this.subHead.hidden);
      },
    });
    this.buildSubHead();
    this.strip.hidden = true;
    this.strip.append(this.subHead, this.subs.toggle);
    this.element.append(
      this.searchBar,
      this.strip,
      this.prompts.element,
      this.scroller,
      h("div", "chat-fade"),
      this.dock,
      this.subs.card,
      this.subs.popover.element,
      this.models.popover,
      this.composer.commands.popup,
      this.composer.hotkeys.element,
      this.card.element,
    );
    this.dock.addEventListener("scroll", () => this.placePopups());
    this.element.addEventListener("click", (e) => this.linkClick(e));
    this.element.addEventListener("auxclick", (e) => this.linkClick(e));
    this.element.addEventListener("keydown", (e) => {
      const code = e.key === "Enter" || e.key === " " ? (e.target as Element).closest?.("code.chat-path") : null;
      if (!code) return;
      e.preventDefault();
      this.openCode(code);
    });

    const visible = (): void => {
      if (document.visibilityState !== "visible") return;
      this.models.invalidate();
      void this.subs.refresh();
      this.tick();
    };
    document.addEventListener("visibilitychange", visible);
    this.unsubscribe.push(
      () => document.removeEventListener("visibilitychange", visible),
      host.onChange(() => this.refreshSoon()),
      onLangChange(() => this.relabel()),
    );
    if (typeof ResizeObserver !== "undefined") {
      this.observer = new ResizeObserver(() => {
        this.element.style.setProperty("--chat-half", `${this.element.clientHeight / 2}px`);
        this.follow();
        this.placePopups();
        this.subs.place();
        this.prompts.schedule();
      });
      this.observer.observe(this.element);
      this.observer.observe(this.cur.list);
      this.observer.observe(this.scroller);
    }
    this.relabel();
  }

  // ── Handle ───────────────────────────────────────────────────────

  focus(): void {
    // Focusing must not throw away a selection being made in the transcript.
    if (this.selection() !== "") return;
    if (this.opened_) this.subBack.focus({ preventScroll: true });
    else this.composer.focus();
  }

  setShown(shown: boolean): void {
    if (this.disposed || shown === this.shown) return;
    this.shown = shown;
    this.models.setShown(shown);
    this.subs.setShown(shown);
    if (shown) {
      this.composer.grow();
      this.restoreScroll();
      // No scroll event brings the bar back when the place did not change.
      this.prompts.schedule(true);
      this.tick();
    } else {
      this.prompts.leave();
      this.composer.commands.close();
      this.composer.hotkeys.close();
      this.card.close();
      this.stopTimers();
    }
  }

  setFontSize(px: number): void {
    this.element.style.setProperty("--chat-font", `${px}px`);
    this.composer.grow();
    this.follow();
    this.placePopups();
    this.subs.place();
  }

  private placePopups(): void {
    this.models.position();
    this.composer.commands.position();
    this.composer.hotkeys.position();
    this.card.position();
    this.prompts.position();
  }

  /// The menu, or the banner that sends the reader to the terminal for one.
  private dialogPending(): boolean {
    return !this.menu.element.hidden || (!this.banner.hidden && this.banner.dataset.key === "chat.needsTerminal");
  }

  private openCard(which: "resume" | "autocompact"): boolean {
    this.models.close();
    this.composer.commands.close();
    this.card.open(which);
    return true;
  }

  attach(paths: readonly string[]): void {
    // The message box is not there while a subagent's conversation is open.
    if (paths.length && this.opened_) {
      const had = this.element.contains(document.activeElement);
      this.closeSub(false);
      if (had) this.composer.focus();
    }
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
    if (this.cur !== this.main) this.cur.pictures.clear();
    this.main.pictures.clear();
    this.composer.commands.dispose();
    this.composer.hotkeys.close();
    this.card.dispose();
    this.models.dispose();
    this.subs.dispose();
    this.prompts.dispose();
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
    this.readonlyBar.hidden = true;
    this.readonlyBar.append(this.readonlyText, this.readonlyBack);
    col.append(this.todos, this.status, this.menu.element, this.banner, this.composer.element, this.readonlyBar);
    this.dock.append(this.pill, col);
  }

  private buildSubHead(): void {
    this.subHead.hidden = true;
    for (const b of [this.subBack, this.readonlyBack]) b.addEventListener("click", () => this.closeSub());
    this.subTask.dir = "auto";
    this.subHead.append(this.subBack, this.subName, this.subTask, this.subStatus, this.subTime);
    this.element.addEventListener("keydown", (e) => {
      if (e.key !== "Escape" || !this.opened_ || e.defaultPrevented) return;
      // An IME's Escape ends the composition and nothing else.
      if (e.isComposing || e.keyCode === 229) return e.stopPropagation();
      // Never past the view: the terminal would take it as "stop the agent".
      e.preventDefault();
      e.stopPropagation();
      if (!this.searchBar.hidden) this.closeSearch();
      else this.closeSub();
    });
  }

  private relabel(): void {
    this.scroller.setAttribute("aria-label", tr("chat.log"));
    this.olderButton.textContent = tr("chat.older");
    this.olderNote.textContent = tr("chat.olderLimit");
    this.pill.replaceChildren(icon("down"), h("span", undefined, tr("chat.newMessages")));
    this.paintStatusText();
    this.relabelScreenToggle();
    this.searchInput.placeholder = tr("chat.search");
    this.searchInput.setAttribute("aria-label", tr("chat.search"));
    setLabel(this.searchPrev, tr("chat.search.prev"));
    setLabel(this.searchNext, tr("chat.search.next"));
    setLabel(this.searchClose, tr("chat.close"));
    this.composer.relabel();
    this.card.relabel();
    this.prompts.relabel();
    this.models.relabel();
    this.subs.relabel();
    this.paintBack();
    this.readonlyBack.textContent = tr("chat.subs.back");
    this.readonlyText.textContent = tr("chat.subs.readonly");
    this.paintSubHead();
    this.todoKey = "";
    this.banner.dataset.key = "";
    for (const t of new Set([this.main, this.cur])) {
      for (const view of t.views.values()) view.el.remove();
      t.views.clear();
    }
    this.render();
  }

  private paintStatusText(): void {
    const items = this.main.conv.items;
    const last = items[items.length - 1];
    // Sent and not yet recorded, or recorded before it is done (no divider). A
    // message sent since means a stopped one.
    const recorded = last?.role === "command" && isCompact(last.text) && items[items.length - 2]?.role !== "compact" &&
      !this.pending.some((p) => p.idle && !isCommand(p.text));
    const compacting = this.phase === "working" && (recorded || this.pending.some((p) => isCompact(p.text)));
    const text = tr(compacting ? "chat.compact.running" : "chat.working");
    if (this.statusText.textContent !== text) this.statusText.textContent = text;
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
      void this.subs.refresh();
      this.tick();
    }, CHANGE_DEBOUNCE_MS);
  }

  private tick(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    if (!this.active()) return;
    this.live();
    // "Today" is another day now.
    const day = new Date().toDateString();
    if (day !== this.day) {
      this.day = day;
      this.render();
    }
    this.cur.poll = true;
    let busy = this.phase === "working" || this.phase === "waiting";
    const sub = this.opened_;
    if (!sub) void this.pull();
    else {
      const runs = sub.info.status !== "done";
      busy ||= runs;
      if (runs || !this.cur.settled) void this.pull();
      void this.watchMain();
    }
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
    // The turn's age is what this view saw of it: a resumed CLI reports
    // working long after the last message in the transcript.
    if (changed && phase === "working" && !wasBusy) this.workingSince = Date.now();
    this.lived = true;
    if (changed && wasBusy && !busy) {
      this.announcePending = true;
    }
    if (busy || wasBusy) this.busyAt = Date.now();

    this.delivered(agent);
    // Also without a read that succeeds, a bubble nothing answers goes away.
    const waiting = this.pending.length;
    // `/compact` stays as long as the turn that runs it, and ends with it.
    if (busy) this.pending = this.pending.map((p) => (p.idle && isCompact(p.text) ? { ...p, running: true } : p));
    else this.pending = this.pending.filter((p) => !p.running);
    this.pending = reconcile(this.pending, this.main.conv.items, Date.now(), this.busyAt);
    if (this.pending.length !== waiting) this.render();

    const peek = this.host.peek(SCREEN_LINES);
    this.menu.update(agent === null ? { ...peek, menu: [] } : peek);

    this.paintBanner(agent, peek);
    if (this.dialogPending()) this.card.close();
    // A card or the banner waits for the user: nothing says it is working.
    this.status.hidden = phase !== "working" || this.opened_ !== null || !this.menu.element.hidden || !this.banner.hidden;
    if (phase === "working") {
      this.paintStatusText();
      this.statusTime.textContent = duration(Date.now() - Math.max(this.host.workingSince?.() ?? this.workingSince, this.userAt));
      if (!this.screen.hidden) {
        const text = peek.lines.slice(-SCREEN_LINES).join("\n");
        if (this.screen.textContent !== text) this.screen.textContent = text;
      }
    }
    // A message held behind a dialog can still be stopped.
    const stoppable = phase === "working" || (phase === "waiting" && this.composer.busy);
    this.composer.setState(name ?? "", agent !== null, stoppable);
    this.models.context(agent, this.main.conv.conv, phase);
    this.card.context(agent, this.main.conv.conv);
    this.subs.context(agent, this.main.conv.conv, phase);
    if (changed || renamed) this.render();
  }

  private paintBanner(agent: string | null, peek: ChatPeek): void {
    const asked = agent !== null && peek.menu.length === 0 ? (peek.dialog ?? []).join("\n") : "";
    const key =
      agent === null
        ? Date.now() - this.goneSince < GONE_BANNER_MS
          ? ""
          : "chat.noAgent"
        : peek.menu.length === 0 && (asked !== "" || peek.blocked !== null || this.phase === "waiting")
          ? "chat.needsTerminal"
          : "";
    this.banner.hidden = key === "";
    if (this.banner.dataset.key !== key) {
      this.banner.dataset.key = key;
      if (!key) return;
      const open = button("", "chat-btn chat-btn--primary");
      open.dataset.action = "terminal";
      open.append(icon("terminal"), h("span", undefined, tr("chat.openTerminal")));
      open.addEventListener("click", () => this.host.showTerminal());
      this.banner.replaceChildren(h("span", "chat-banner__text", tr(key)), open);
    }
    // Updated in place, so its scroll position stays while the screen moves.
    let rows = this.banner.querySelector<HTMLElement>(".chat-banner__dialog");
    if (!asked) return rows?.remove();
    if (!rows) {
      rows = h("pre", "chat-banner__dialog");
      rows.dir = "auto";
      rows.tabIndex = 0;
      this.banner.querySelector("button")!.before(rows);
    }
    if (rows.textContent !== asked) rows.textContent = asked;
  }

  private requestOlder(): void {
    const t = this.cur;
    if (t.wantOlder || !t.conv.older || t.conv.items.length >= HARD_MAX_ITEMS) return;
    t.wantOlder = true;
    this.olderButton.disabled = true;
    void this.pull();
  }

  /// One read at a time per conversation; asked while one runs, it goes again
  /// afterwards. A reply for a conversation no longer on screen is dropped.
  private async pull(): Promise<void> {
    const t = this.cur;
    if (t.reading) {
      t.again = true;
      return;
    }
    t.reading = true;
    const finished = t !== this.main && this.opened_?.info.status === "done";
    try {
      for (let n = 0; n < DRAIN_MAX; n++) {
        const conv = t.conv.conv;
        // New output goes first, so paging back never starves it.
        const older = t.wantOlder && conv !== "" && !t.poll;
        if (!t.poll) t.wantOlder = false;
        t.poll = false;
        const req: PageRequest = older ? { before: t.conv.start } : conv === "" ? {} : { after: t.conv.end };
        const was = older ? t.conv.start : t.conv.end;
        const reply = await this.host.read({ conv, ...req }, t.sub);
        if (this.disposed || this.cur !== t) return;
        if (older) this.olderButton.disabled = false;
        // A hidden view has no layout to keep the reader's place by.
        if (older && !this.shown) return;
        if (reply.state !== "ok") {
          this.failedRead(t, reply.state);
          return;
        }
        // Claude still appends bookkeeping lines to the file it left, so only
        // something the user said since then, not a longer file (or an answer read late), brings it back.
        const mark = t === this.main ? this.cleared : null;
        if (mark?.conv === reply.page.conv && !reply.page.items.some((i) => isUserTurn(i) && i.ts_ms >= mark.at)) {
          t.state = "unbound";
          this.render();
          return;
        }
        if (t === this.main) {
          if (this.cleared) this.subs.suspend(false);
          this.cleared = null;
          this.unboundCount = 0;
        }
        const recovered = t.state !== "ok";
        t.state = "ok";
        this.take(t, reply.page, req, recovered);
        if (older) this.prompts.advance(t, was);
        const moved = older || req.after === undefined || t.conv.end !== was;
        if (!(t.wantOlder || (t.conv.newer && moved))) break;
      }
      if (finished) t.settled = true;
      if (t === this.main) this.announceAnswer();
    } catch {
      if (!this.disposed && this.cur === t) this.failedRead(t, "error");
    } finally {
      t.reading = false;
      if (t.again && !this.disposed && this.cur === t) {
        t.again = false;
        void this.pull();
      }
    }
  }

  /// While a subagent is open: has the pane's conversation become another one?
  /// Its own window is left as it is.
  private async watchMain(): Promise<void> {
    const { conv } = this.main.conv;
    if (this.watching || conv === "") return;
    this.watching = true;
    try {
      const reply = await this.host.read({ conv, after: this.watched });
      if (this.disposed || !this.opened_) return;
      if (reply.state === "ok") {
        this.watched = reply.page.end;
        const news = reply.page.conv === conv && reply.page.items.some((i) => i.role === "assistant" && i.text !== "");
        if (news && !this.mainNews) {
          this.mainNews = true;
          this.paintBack();
        }
      }
      this.mainGone = reply.state === "unbound" ? this.mainGone + 1 : 0;
      if ((reply.state === "ok" && reply.page.conv !== conv) || this.mainGone >= UNBOUND_DROP) this.closeSub(false);
    } catch {
      // Read again on the next tick.
    } finally {
      this.watching = false;
    }
  }

  private failedRead(t: Transcript, state: "unbound" | "error"): void {
    t.wantOlder = false;
    t.seek = null;
    this.olderButton.disabled = false;
    t.state = state;
    if (t === this.main && state === "unbound" && ++this.unboundCount >= UNBOUND_DROP && t.conv.conv !== "") this.reset();
    this.render();
  }

  /// The pane's conversation is gone.
  private reset(): void {
    this.main.clear();
    this.pending = [];
    this.notSent = false;
    this.userAt = 0;
    this.announced = "";
    this.announcePending = false;
  }

  private take(t: Transcript, page: Parameters<typeof applyPage>[1], req: PageRequest, recovered: boolean): void {
    const main = t === this.main;
    const first = t.conv.conv === "";
    const { next, effect } = applyPage(t.conv, page, req);
    if (effect === "reset") {
      if (main) this.reset();
      else t.clear();
    }
    const before = t.conv.items.length;
    const { older } = t.conv;
    const waiting = this.pending.length;
    t.conv = effect === "append" && t.stick ? trimOldest(next) : next;
    // A replaced window may have skipped over prompts.
    if (effect === "replace") {
      t.dropped = null;
      t.barren = null;
    }
    if (t.conv !== next) {
      const first = t.conv.items[0].id;
      t.dropped = ownPrompts(next.items).filter((p) => compareIds(p.id, first) < 0).pop() ?? t.dropped;
    }
    if (main) {
      // What was there on the first read is old news.
      if (first || effect === "reset") this.announced = lastAnswer(t.conv.items)?.id ?? "";
      this.pending = reconcile(this.pending, t.conv.items, Date.now(), this.busyAt);
      // A later message's turn counts from that message.
      const at = [...t.conv.items].reverse().find(isUserTurn)?.ts_ms ?? 0;
      this.userAt = at <= Date.now() ? at : 0;
    }
    // An idle poll changes nothing: leave the layout alone.
    const nothing = effect === "append" && page.items.length === 0;
    if (nothing && !recovered && waiting === this.pending.length && older === t.conv.older) return;
    const grew = effect === "append" && (page.items.length > 0 || t.conv.items.length !== before);
    this.render(effect === "prepend", grew);
  }

  private announceAnswer(): void {
    if (!this.announcePending) return;
    const answer = lastAnswer(this.main.conv.items);
    if (!answer || answer.id === this.announced) return;
    this.announced = answer.id;
    this.announcePending = false;
    announce(clipForSpeech(answer.text));
  }

  // ── Subagents ────────────────────────────────────────────────────

  private transcript(sub?: string): Transcript {
    const pictures = new Pictures(this.host, this.element, sub);
    const t: Transcript = new Transcript(sub, pictures, {
      host: this.host,
      sub,
      pictures,
      conv: () => t.conv.conv,
      markdown: (target, text) => this.paintText(target, "assistant", text),
      copy: (text) => this.copy(text),
      resized: () => this.opened(),
    } satisfies CardContext);
    return t;
  }

  private openSub(info: ChatSubagent, via: "row" | "icon"): void {
    if (this.cur.sub === info.id) {
      this.subBack.focus({ preventScroll: true });
      return;
    }
    // One opened from another goes back to the conversation, not to it.
    this.opened_ = { info, via };
    this.mainGone = 0;
    this.mainNews = false;
    this.paintBack();
    this.watched = this.main.conv.end;
    this.models.close();
    this.composer.commands.close();
    this.composer.hotkeys.close();
    this.card.close();
    this.show(this.transcript(info.id));
    this.subBack.focus({ preventScroll: true });
    this.tick();
  }

  /// `asked`: the user went back, so focus is theirs to place.
  private closeSub(asked = true): void {
    const was = this.opened_;
    if (!was) return;
    const active = document.activeElement;
    const had = this.element.contains(active) || (asked && active === document.body);
    this.opened_ = null;
    this.show(this.main);
    if (had && !this.subs.focusBack(was.info.id, was.via)) this.composer.focus();
    this.tick();
  }

  /// Puts another conversation on screen, each with its own scroll and search.
  private show(next: Transcript): void {
    const was = this.cur;
    this.prompts.leave();
    if (this.shown) was.savedTop = this.scroller.scrollTop;
    was.unseen = !this.pill.hidden;
    was.search = { open: !this.searchBar.hidden, query: this.searchInput.value };
    this.observer?.unobserve(was.list);
    was.list.replaceWith(next.list);
    this.observer?.observe(next.list);
    if (was !== this.main) was.pictures.clear();
    this.cur = next;

    const sub = next !== this.main;
    this.subHead.hidden = this.readonlyBar.hidden = !sub;
    this.composer.element.hidden = sub;
    if (sub) this.status.hidden = true;
    this.subs.setCurrent(next.sub ?? "");
    this.searchBar.hidden = !next.search.open;
    this.searchInput.value = next.search.query;
    if (!next.search.open) this.searchCount.textContent = "";
    this.olderButton.disabled = next.wantOlder;
    this.pill.hidden = !next.unseen;
    this.todoKey = "";
    this.paintSubHead();
    this.render();
    this.restoreScroll();
    this.subs.place();
  }

  private restoreScroll(): void {
    const t = this.cur;
    this.scroller.scrollTop = t.stick ? this.scroller.scrollHeight : t.savedTop;
  }

  /// Narrow panels show the arrow alone; the dot says the main agent answered.
  private paintBack(): void {
    const back = tr("chat.subs.back");
    const parts = [icon("chevron"), h("span", "chat-subhead__label", back)];
    if (this.mainNews) parts.push(h("span", "chat-subhead__news"));
    this.subBack.replaceChildren(...parts);
    setLabel(this.subBack, this.mainNews ? `${back} (${tr("chat.newMessages")})` : back);
  }

  private paintSubHead(): void {
    const sub = this.opened_;
    if (!sub) return;
    const found = this.subs?.list.find((s) => s.id === sub.info.id);
    const ran = sub.info.status !== "done";
    if (found) sub.info = found;
    const runs = sub.info.status !== "done";
    // Resumed: it needs a last read again when it finishes.
    if (runs) this.cur.settled = false;
    const { name, task, status } = sub.info;
    const set = (el: HTMLElement, text: string): void => {
      if (el.textContent !== text) el.textContent = text;
    };
    set(this.subName, subName(name));
    set(this.subTask, task);
    this.subTask.title = task;
    set(this.subStatus, statusName(status));
    this.subStatus.dataset.status = status;
    set(this.subTime, elapsed(sub.info, Date.now()));
    // Running tools and the turn's footer depend on it, with nothing new read.
    if (ran !== runs) this.render();
  }

  // ── Sending ──────────────────────────────────────────────────────

  private async send(text: string, attachments: readonly string[]): ReturnType<ChatHost["send"]> {
    const bubble: Pending = {
      id: ++this.pendingSeq,
      text,
      attachments: attachments.length,
      at: Date.now(),
      after: this.main.conv.items[this.main.conv.items.length - 1]?.id ?? "",
      idle: this.phase !== "working" && this.phase !== "waiting",
    };
    // Before the await: the transcript can get there first.
    if (this.recorded(text)) this.pending.push(bubble);
    this.notSent = false;
    this.main.stick = true;
    this.render();
    let outcome: Awaited<ReturnType<ChatHost["send"]>> = "failed";
    try {
      outcome = await this.host.send(text, attachments);
    } finally {
      if (outcome !== "sent") this.pending = this.pending.filter((p) => p.id !== bubble.id);
      if (outcome === "sent" || outcome === "queued") this.lastSent = text;
      if (outcome === "sent" && this.clears(text)) this.clearChat();
      if (!this.disposed) {
        this.render();
        this.tick();
      }
    }
    return outcome;
  }

  /// A queued prompt given to the agent shows as sent until the transcript has
  /// it; one taken off the queue never appears here.
  private delivered(agent: string | null): void {
    const last = this.host.queueDelivered?.() ?? null;
    const after = this.queueAfter;
    this.queueAfter = this.main.conv.items[this.main.conv.items.length - 1]?.id ?? "";
    const before = this.deliveredN;
    this.deliveredN = last?.n ?? 0;
    if (before === null || !last || last.n <= before || agent === null) return;
    if (this.clears(last.text)) return this.clearChat();
    if (!this.recorded(last.text)) return;
    const bubble: Pending = { id: ++this.pendingSeq, text: last.text, attachments: 0, at: Date.now(), after, idle: true };
    this.pending = reconcile([...this.pending, bubble], this.main.conv.items, Date.now(), this.busyAt);
    this.render();
  }

  /// Escape. A prompt the agent took back was never recorded: it returns to
  /// the message box, or is marked as not sent when something else is there.
  private async stop(): Promise<void> {
    const conv = this.main.conv.conv;
    const compacts = new Set(this.pending.filter((p) => isCompact(p.text)).map((p) => p.id));
    const reply = await this.host.interrupt();
    // Stopped before it was done: it will never be recorded.
    if (compacts.size && !this.disposed) {
      this.pending = this.pending.filter((p) => !compacts.has(p.id));
      this.render();
    }
    const restored = reply?.restored;
    if (!restored || this.disposed || (conv !== "" && this.main.conv.conv !== conv)) return;
    const norm = (s: string): string => s.replace(/\s+/g, " ").trim();
    const back = [...this.pending].reverse().find((p) => norm(p.text) === norm(restored));
    if (back) this.pending = this.pending.filter((p) => p !== back);
    this.notSent = !this.composer.restore(restored);
    this.render();
  }

  /// Whether the transcript will show `text` once sent: a message, a command
  /// Claude records, a compaction.
  private recorded(text: string): boolean {
    if (text.startsWith("!")) return false;
    if (!text.startsWith("/")) return true;
    const agent = this.host.agent();
    if (isCompact(text)) return agent === "claude" || agent === "codex";
    if (agent !== "claude" || this.clears(text)) return false;
    const [word, ...args] = text.trim().split(/\s+/);
    const known = find(commandList(COMMANDS.claude, []), word);
    if (known?.name === "/resume") return false;
    return !known || !known.screen || (known.screen === "bare" && args.length > 0);
  }

  /// The command that starts a new conversation, with or without a name.
  private clears(text: string): boolean {
    const agent = this.host.agent();
    if (agent !== "claude" && agent !== "codex" && agent !== "agy") return false;
    const [word, ...args] = text.trim().split(/\s+/);
    const found = find(commandList(COMMANDS[agent], []), word);
    // Codex names the conversation it resumed only after the next message.
    if (agent === "codex" && found?.name === "/resume") return args.length > 0;
    return found?.name === "/clear" || found?.name === "/new";
  }

  private clearChat(): void {
    this.card.close();
    if (this.main.conv.conv === "") return;
    this.cleared = { conv: this.main.conv.conv, at: Date.now() };
    this.reset();
    this.main.state = "unbound";
    this.closeSub(false);
    // Until the next message the pane still lists the old conversation's.
    this.subs.suspend(true);
    this.render();
  }

  private lastMessage(): string {
    if (this.lastSent) return this.lastSent;
    for (let i = this.main.conv.items.length - 1; i >= 0; i--) {
      if (isUserTurn(this.main.conv.items[i])) return this.main.conv.items[i].text;
    }
    return "";
  }

  // ── Rendering ────────────────────────────────────────────────────

  private render(prepended = false, grew = false): void {
    if (this.disposed) return;
    // The conversation may be another one now.
    if (this.lived) {
      this.models.context(this.host.agent(), this.main.conv.conv, this.phase);
      this.subs.context(this.host.agent(), this.main.conv.conv, this.phase);
    }
    const t = this.cur;
    // A subagent's tools run while it does, whatever the pane's agent is at.
    const phase = t === this.main ? this.phase : this.opened_?.info.status === "done" ? "ready" : "working";
    const height = this.scroller.scrollHeight;
    const top = this.scroller.scrollTop;
    t.rows = withDays(buildRows(t.conv.items, phase, t === this.main ? this.pending : []));
    if (t === this.main && this.notSent) t.rows.push({ type: "notSent", key: "notSent" });
    this.reconcileRows();
    this.olderButton.hidden = !t.conv.older || t.conv.items.length >= HARD_MAX_ITEMS;
    this.olderNote.hidden = !t.conv.older || t.conv.items.length < HARD_MAX_ITEMS;
    this.paintEmpty();
    this.paintTodos();
    t.pictures.keep(
      t.conv.conv,
      new Set(t.conv.items.flatMap((it) => it.images?.map((i) => i.id) ?? [])),
    );
    if (t.stick) this.follow();
    else if (prepended) this.scroller.scrollTop = top + (this.scroller.scrollHeight - height);
    else if (grew) this.pill.hidden = false;
    if (!this.searchBar.hidden) this.search(false);
    this.prompts.schedule();
  }

  /// The reader opened something: stay where they are unless still at the end.
  private opened(): void {
    const s = this.scroller;
    this.cur.stick = s.scrollHeight - s.scrollTop - s.clientHeight < 32;
  }

  private follow(): void {
    if (!this.cur.stick || this.disposed) return;
    this.scroller.scrollTop = this.scroller.scrollHeight;
    this.pill.hidden = true;
  }

  private scrolled(): void {
    // A hidden view reports 0; that is not the reader's doing.
    if (!this.shown) return;
    const s = this.scroller;
    this.cur.savedTop = s.scrollTop;
    this.cur.stick = s.scrollHeight - s.scrollTop - s.clientHeight < 32;
    if (this.cur.stick) this.pill.hidden = true;
    else if (s.scrollTop < 80) this.requestOlder();
    this.prompts.schedule(true);
  }

  private reconcileRows(): void {
    // A group keeps its node when paging moves its first call.
    const groups = new Map<string, RowView>();
    for (const [key, view] of this.cur.views) if (view.group) groups.set(key, view);
    const next = new Map<string, RowView>();
    const taken = new Set<RowView>();
    // Gone rows first (a day separator moves up on a prepend): one left in the
    // way would have every row after it moved, and selection lost.
    const keys = new Set(this.cur.rows.map((row) => row.key));
    for (const [key, view] of this.cur.views) if (!view.group && !keys.has(key)) view.el.remove();
    let at: ChildNode | null = this.cur.list.firstChild;
    for (const row of this.cur.rows) {
      let view = this.cur.views.get(row.key);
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
      else this.cur.list.insertBefore(view.el, at);
    }
    const used = new Set([...next.values()].map((v) => v.el));
    for (const view of this.cur.views.values()) if (!used.has(view.el)) view.el.remove();
    this.cur.views = next;
  }

  private paintRow(row: Row, view: RowView | undefined): RowView {
    if (row.type === "tools") {
      if (!view?.group) {
        const group = new ToolGroup(this.cur.cards);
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
        return `${this.cur.conv.conv}|${row.item.id}|${row.item.more === true}|${row.item.images?.length ?? 0}|${row.item.text}`;
      case "stopped":
        return tr("chat.stopped");
      case "footer":
        return JSON.stringify([row.ms, row.files]);
      case "pending":
        return `${row.stale}|${row.pending.text}`;
      case "notSent":
        return tr("chat.notSent");
      case "command":
        return JSON.stringify([this.cur.conv.conv, row.item.id, row.item.text, row.outputs.map((o) => [o.id, o.text, o.more])]);
      case "output":
        return JSON.stringify([this.cur.conv.conv, row.item.id, row.item.text, row.item.more]);
      case "compact":
        return JSON.stringify([row.item.id, row.item.compact, tr("chat.compact.done")]);
      case "day":
        return dayLabel(row.ts, getLang());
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
        el.replaceChildren(this.cur.pictures.strip(this.cur.conv.conv, row.item.images ?? []));
        return;
      case "pending": {
        el.className = "chat-msg chat-msg--user chat-msg--pending";
        const bubble = h("div", "chat-bubble", row.pending.text);
        markLang(bubble, row.pending.text);
        bubble.dir = "auto";
        if (row.pending.attachments) bubble.append(h("span", "chat-bubble__files", ` +${row.pending.attachments}`));
        el.replaceChildren(bubble, ...(row.stale ? [] : [h("div", "chat-msg__meta", tr("chat.sending"))]));
        return;
      }
      case "command": {
        el.className = "chat-command";
        el.dataset.item = row.item.id;
        const line = h("div", "chat-command__line", row.item.text);
        line.dir = "auto";
        el.replaceChildren(line, ...this.stamp(row.item.ts_ms), ...row.outputs.map((o) => this.outputBlock(o)));
        return;
      }
      case "output":
        el.className = "chat-command";
        el.dataset.item = row.item.id;
        el.replaceChildren(this.outputBlock(row.item));
        return;
      case "compact":
        this.fillDivider(el, row.item);
        return;
      case "day":
        el.className = "chat-day";
        el.setAttribute("role", "separator");
        el.textContent = dayLabel(row.ts, getLang());
        el.setAttribute("aria-label", el.textContent);
        return;
      case "notSent":
        el.className = "chat-stopped";
        el.textContent = tr("chat.notSent");
        return;
      case "stopped":
        el.className = "chat-stopped";
        el.dataset.item = row.item.id;
        el.textContent = tr("chat.stopped");
        return;
      case "footer": {
        el.className = "chat-turn";
        const parts: Node[] = [];
        if (row.files.length) parts.push(this.fileList(row.files, el.querySelector(".chat-files--all") !== null));
        if (row.ms >= 1000) parts.push(h("div", "chat-turn__time", tr("chat.turn.time", { time: duration(row.ms) })));
        el.replaceChildren(...parts);
      }
    }
  }

  private fillDivider(el: HTMLElement, item: ChatItem): void {
    el.className = "chat-compact";
    el.dataset.item = item.id;
    el.setAttribute("role", "separator");
    const label = h("span", "chat-compact__text", tr("chat.compact.done"));
    const { before = 0, after = 0 } = item.compact ?? {};
    if (before > 0 && after > 0) {
      const figures = h("bdi", undefined, `${tokenCount(before)} → ${tokenCount(after)}`);
      figures.dir = "ltr";
      label.append(" · ", figures);
    }
    // A separator's children are not read out.
    el.setAttribute("aria-label", label.textContent!);
    el.replaceChildren(label);
  }

  /// What a command printed: plain text, long output folded.
  private outputBlock(item: ChatItem): HTMLElement {
    const t = this.cur;
    const box = h("div", "chat-command__result");
    const pre = h("pre", "chat-command__out");
    pre.dir = "auto";
    pre.tabIndex = 0;
    pre.setAttribute("role", "group");
    pre.setAttribute("aria-label", tr("chat.command.output"));
    const whole = t.full.get(item.id) ?? item.text;
    const short = whole.split("\n").slice(0, OUTPUT_SHOWN).join("\n").slice(0, OUTPUT_CHARS);
    const open = t.unfolded.has(item.id);
    pre.textContent = open ? whole : short;
    box.appendChild(pre);
    if (open || (short === whole && !item.more)) return box;
    const more = button(tr("chat.showAll"), "chat-btn chat-btn--quiet");
    more.dataset.action = "more";
    more.addEventListener("click", () => {
      more.disabled = true;
      void (item.more ? this.wholeText(item) : Promise.resolve(whole)).then((text) => {
        if (this.disposed) return;
        if (text === null) {
          more.textContent = tr("chat.gone");
          return;
        }
        t.unfolded.add(item.id);
        pre.textContent = text;
        more.remove();
        this.opened();
      });
    });
    box.appendChild(more);
    return box;
  }

  private fileList(files: readonly ChangedFile[], all: boolean): HTMLElement {
    const box = h("div", "chat-files");
    box.setAttribute("role", "group");
    const title = tr("chat.turn.files", { n: files.length });
    box.setAttribute("aria-label", title);
    if (files.length > 1) {
      const head = h("div", "chat-files__head", title);
      const sum = (key: "added" | "removed"): number => files.reduce((n, f) => n + f[key], 0);
      head.appendChild(diffStat(sum("added"), sum("removed")));
      box.appendChild(head);
    }
    const rows = files.map((file) => {
      const b = button("", "chat-files__row");
      // What it is called comes first here; the folder only tells twins apart.
      b.append(icon("file"), ...fileLabel(file.path).reverse(), diffStat(file.added, file.removed));
      setLabel(b, tr("chat.openFile", { path: file.path }));
      b.addEventListener("click", () => this.host.openFile(file.path));
      return b;
    });
    box.append(...rows);
    const folded = rows.slice(FILES_SHOWN);
    // One more row costs no more than the button would.
    if (folded.length < 2) return box;
    const more = button(`${tr("chat.showAll")} (${files.length})`, "chat-files__more");
    const unfold = (): void => {
      for (const r of folded) r.hidden = false;
      more.remove();
      box.classList.add("chat-files--all");
    };
    for (const r of folded) r.hidden = true;
    more.addEventListener("click", () => {
      unfold();
      folded[0].focus({ preventScroll: true });
      this.opened();
    });
    box.appendChild(more);
    if (all) unfold();
    return box;
  }

  private fillMessage(el: HTMLElement, role: "user" | "assistant", item: ChatItem): void {
    el.className = `chat-msg chat-msg--${role}`;
    el.dataset.item = item.id;
    const body = h("div", role === "user" ? "chat-bubble" : "chat-body");
    // Each text takes its own direction, whatever the app's language.
    body.dir = "auto";
    this.paintText(body, role, this.cur.full.get(item.id) ?? item.text);
    const actions = h("div", "chat-msg__actions");
    const copy = iconButton("copy", tr("chat.copyMessage"));
    copy.addEventListener("click", () => void this.copyMessage(item));
    actions.appendChild(copy);
    if (item.more && !this.cur.full.has(item.id)) {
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
    if (item.images?.length) parts.push(this.cur.pictures.strip(this.cur.conv.conv, item.images));
    if (item.text) parts.push(body);
    if (role === "user") parts.push(...this.stamp(item.ts_ms));
    parts.push(actions);
    el.replaceChildren(...parts);
  }

  /// The time under what the reader sent; none for an unknown one.
  private stamp(ts: number): HTMLElement[] {
    if (ts <= 0) return [];
    const time = h("time", "chat-msg__time", stampLabel(ts, getLang()));
    time.dateTime = new Date(ts).toISOString();
    time.title = fullLabel(ts, getLang());
    return [time];
  }

  private paintText(body: HTMLElement, role: "user" | "assistant", text: string): void {
    markLang(body, text);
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
    // Ids are line offsets: another conversation on screen has the same ones.
    const t = this.cur;
    const known = t.full.get(item.id);
    if (known !== undefined) return known;
    try {
      const reply = await this.host.detail(t.conv.conv, item.id, t.sub);
      if (reply.result !== "ok") return null;
      t.full.set(item.id, reply.text);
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
    if (this.cur.rows.length === 0) {
      const { state } = this.cur;
      if (state === "unbound") text = tr(this.opened_ ? "chat.subs.unavailable" : "chat.unbound");
      else if (state === "error") text = tr("chat.readError");
    }
    this.empty.hidden = text === "";
    const title = this.opened_ ? "" : (this.agentName ?? "");
    const key = `${text}|${title}`;
    if (this.empty.dataset.key === key) return;
    this.empty.dataset.key = key;
    const parts: HTMLElement[] = [];
    if (title) parts.push(h("div", "chat-empty__title", title));
    parts.push(h("div", undefined, text));
    this.empty.replaceChildren(...parts);
  }

  private paintTodos(): void {
    const todos = latestTodos(this.cur.conv.items);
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
    const current = this.cur.hits[this.cur.hit];
    for (const el of this.cur.hits) el.classList.remove("chat-hit", "chat-hit--current");
    this.cur.hits = [];
    if (query) {
      for (const row of this.cur.rows) {
        const view = this.cur.views.get(row.key);
        if (!view) continue;
        if (view.group) {
          for (const c of view.group.searchable()) if (c.text.includes(query)) this.cur.hits.push(c.element);
        } else if (row.type === "user" || row.type === "assistant") {
          const text = view.el.querySelector(".chat-bubble, .chat-body")?.textContent ?? "";
          if (text.toLowerCase().includes(query)) this.cur.hits.push(view.el);
        } else if (row.type === "command" || row.type === "output") {
          // The items' own text: what is folded away too, no button labels.
          const line = view.el.querySelector(".chat-command__line")?.textContent ?? "";
          const out = row.type === "command" ? row.outputs : [row.item];
          const text = [line, ...out.map((o) => this.cur.full.get(o.id) ?? o.text)].join("\n");
          if (text.toLowerCase().includes(query)) this.cur.hits.push(view.el);
        }
      }
    }
    for (const el of this.cur.hits) el.classList.add("chat-hit");
    const kept = this.cur.hits.indexOf(current);
    // A new query starts at the newest match.
    this.cur.hit = !typed && kept >= 0 ? kept : this.cur.hits.length - 1;
    this.showHit(typed);
  }

  private step(by: number): void {
    if (this.cur.hits.length === 0) return;
    this.cur.hits[this.cur.hit]?.classList.remove("chat-hit--current");
    this.cur.hit = (this.cur.hit + by + this.cur.hits.length) % this.cur.hits.length;
    this.showHit(true);
  }

  private showHit(scroll: boolean): void {
    const el = this.cur.hits[this.cur.hit];
    this.searchCount.textContent = !this.searchInput.value.trim()
      ? ""
      : el
        ? `${this.cur.hit + 1}/${this.cur.hits.length}`
        : tr("chat.search.none");
    if (!el) return;
    el.classList.add("chat-hit--current");
    if (!scroll) return;
    for (const view of this.cur.views.values()) if (view.group && view.el.contains(el)) view.group.reveal(el);
    this.cur.stick = false;
    // The reader chose a place: a prompt still on its way must not take them.
    if (this.cur.seek) this.cur.seek.jump = false;
    el.scrollIntoView?.({ block: "nearest" });
  }

  private closeSearch(): void {
    this.searchBar.hidden = true;
    this.searchInput.value = "";
    this.search(false);
    if (this.opened_) this.subBack.focus({ preventScroll: true });
    else this.composer.focus();
  }
}

export const createChatView: CreateChatView = (paneId, host) => new ChatView(paneId, host);

