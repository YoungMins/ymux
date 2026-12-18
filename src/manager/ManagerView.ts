// The Manager chat view in the side panel: the manager agent's conversation
// (owner text, replies, one-line tool cards), an input box, and the controls
// to start, stop and reset it. The transcript is the agent's own and is NOT
// redacted, so every piece of it is rendered with textContent only.

import "./manager.css";
import { describeError, errorKind, managerApi } from "../ipc/bridge";
import { onLangChange, t } from "../i18n/i18n";
import type { WorkspaceManager } from "../workspace/WorkspaceManager";
import { announce, clipForSpeech } from "../a11y/announcer";
import { appendPage, emptyChat, newAssistantReplies, parseReply, type ChatReply, type ChatState, type Entry } from "./chatModel";
import { managerRunState, onManagerRunChange, startManager, stopManager } from "./managerWiring";

/// Never poll faster than this while visible and running.
const POLL_MS = 1500;
const AGENTS = ["claude", "codex"] as const;

const ROOT_ERRORS: Record<string, string> = {
  invalid: "manager.root.invalid",
  not_local: "manager.root.notLocal",
  missing: "manager.root.missing",
  too_broad: "manager.root.tooBroad",
};

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  cls: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

function fill(template: string, vars: Record<string, string>): string {
  return template.replace(/\{(\w+)\}/g, (m, k: string) => vars[k] ?? m);
}

export class ManagerView {
  readonly element = el("div", "manager-view");
  private readonly dot = el("span", "manager-view__dot");
  private readonly agentLabel = el("label", "manager-view__agent");
  private readonly agentText = el("span", "");
  private readonly agentSel = document.createElement("select");
  private readonly startBtn = el("button", "manager-view__btn");
  private readonly stopBtn = el("button", "manager-view__btn");
  private readonly newBtn = el("button", "manager-view__btn");
  private readonly stopAllBtn = el("button", "manager-view__btn manager-view__btn--danger");
  private readonly termBtn = el("button", "manager-view__btn");
  private readonly banner = el("div", "manager-view__banner");
  private readonly bannerText = el("span", "");
  private readonly trackingBtn = el("button", "manager-view__btn");
  private readonly note = el("div", "manager-view__note");
  private readonly rootLabel = el("label", "manager-view__rootlabel");
  private readonly rootInput = document.createElement("input");
  private readonly rootBtn = el("button", "manager-view__btn");
  private readonly rootMsg = el("div", "manager-view__note");
  private readonly list = el("div", "manager-view__list");
  private readonly olderBtn = el("button", "manager-view__btn manager-view__older");
  private readonly entriesEl = el("div", "manager-view__entries");
  private readonly empty = el("div", "manager-view__empty");
  private readonly input = document.createElement("textarea");
  private readonly sendMsg = el("div", "manager-view__note");
  private readonly sendBtn = el("button", "manager-view__btn manager-view__send");

  private state: ChatState = emptyChat();
  private root = "";
  private timer: ReturnType<typeof setTimeout> | null = null;
  private polling = false;
  private loadingOlder = false;
  private lastRun = managerRunState().state;
  private startError = "";
  private disposed = false;
  private readonly offs: (() => void)[] = [];

  constructor(private readonly manager: WorkspaceManager) {
    const header = el("div", "manager-view__header");
    this.agentSel.className = "manager-view__select";
    for (const a of AGENTS) {
      const o = document.createElement("option");
      o.value = a;
      o.textContent = a;
      this.agentSel.appendChild(o);
    }
    this.agentSel.value = manager.managerAgentId();
    this.agentSel.addEventListener("change", () => manager.setManagerAgent(this.agentSel.value));
    this.agentLabel.append(this.agentText, this.agentSel);
    header.append(this.dot, this.agentLabel);

    const buttons = el("div", "manager-view__buttons");
    buttons.append(this.startBtn, this.stopBtn, this.newBtn, this.stopAllBtn, this.termBtn);
    this.startBtn.addEventListener("click", () => void this.start(true));
    this.newBtn.addEventListener("click", () => void this.restartFresh());
    this.stopBtn.addEventListener("click", () => void this.stop());
    this.stopAllBtn.addEventListener("click", () => manager.interruptManager());
    this.termBtn.addEventListener("click", () => {
      const pane = manager.managerPaneId();
      if (pane) void manager.focusPane(pane);
    });

    this.banner.append(this.bannerText, this.trackingBtn);
    this.banner.hidden = true;
    this.trackingBtn.addEventListener("click", () => {
      this.startError = "";
      void manager
        .setAgentTracking(true)
        .catch((e) => {
          this.startError = `${t("settings.general.agentTrackingFailed")} ${describeError(e)}`;
        })
        .finally(() => this.render());
    });

    const rootRow = el("div", "manager-view__root");
    this.rootInput.type = "text";
    this.rootInput.className = "manager-view__rootinput";
    this.rootInput.spellcheck = false;
    this.rootInput.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter") void this.setRoot();
    });
    this.rootBtn.addEventListener("click", () => void this.setRoot());
    rootRow.append(this.rootInput, this.rootBtn);

    this.olderBtn.hidden = true;
    this.olderBtn.addEventListener("click", () => void this.loadOlder());
    this.list.append(this.olderBtn, this.entriesEl, this.empty);
    this.list.addEventListener("scroll", () => {
      if (this.list.scrollTop <= 8 && this.state.older) void this.loadOlder();
      const atBottom = this.list.scrollHeight - this.list.scrollTop - this.list.clientHeight < 8;
      if (this.state.detached && atBottom) {
        // Back at the bottom after paging past the cap: follow the tail again.
        this.state = { ...emptyChat(), rev: this.state.rev + 1 };
        this.renderEntries();
        void this.poll();
      }
    });

    const composer = el("div", "manager-view__composer");
    this.input.className = "manager-view__input";
    this.input.rows = 2;
    this.input.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter" && !ev.shiftKey && !ev.isComposing) {
        ev.preventDefault();
        void this.send();
      }
    });
    this.sendBtn.addEventListener("click", () => void this.send());
    composer.append(this.input, this.sendBtn);

    this.element.append(
      header,
      buttons,
      this.banner,
      this.note,
      this.rootLabel,
      rootRow,
      this.rootMsg,
      this.list,
      this.sendMsg,
      composer,
    );
    this.offs.push(manager.onTreeChange(() => this.render()));
    // A start or stop made elsewhere (a paired phone) shows here too.
    this.offs.push(onManagerRunChange(() => this.onRunChange()));
    this.offs.push(onLangChange(() => this.translate()));
    this.translate();
  }

  // ---- side-panel pane contract ----------------------------------------

  async spawn(): Promise<void> {
    if (this.disposed) return;
    this.root = await managerApi.getRoot().catch(() => "");
    this.rootInput.value = this.root;
    this.render();
  }

  /// Called when the view is shown again: poll now and re-arm the timer.
  scheduleFit(): void {
    this.agentSel.value = this.manager.managerAgentId();
    void this.poll();
    this.render();
  }

  focus(): void {
    this.input.focus();
  }

  dispose(): void {
    this.disposed = true;
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    for (const off of this.offs.splice(0)) off();
    this.element.remove();
  }

  // ---- polling ----------------------------------------------------------

  private visible(): boolean {
    return !document.hidden && this.element.isConnected && this.element.getClientRects().length > 0;
  }

  private running(): boolean {
    return this.manager.managerPaneId() !== null;
  }

  /// The timer runs only while the view is visible and a manager runs; it
  /// ends itself otherwise and is re-armed by show / start / a tree change.
  private arm(): void {
    if (this.disposed || this.timer !== null || !this.visible() || !this.running()) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.poll().finally(() => this.arm());
    }, POLL_MS);
  }

  private async poll(): Promise<void> {
    this.arm();
    if (this.disposed || this.polling || this.state.detached || !this.visible() || !this.running()) return;
    this.polling = true;
    try {
      const after = this.state.conv === "" ? null : this.state.end;
      const reply = await managerApi.chat(this.state.conv, after, null, this.state.logSeq) ;
      if (this.disposed) return;
      this.apply(parseReply(reply), "tail");
    } catch (e) {
      console.warn("manager_chat failed:", e);
    } finally {
      this.polling = false;
    }
  }

  private async loadOlder(): Promise<void> {
    if (this.loadingOlder || this.disposed || !this.state.older || this.state.conv === "") return;
    this.loadingOlder = true;
    try {
      const reply = parseReply(await managerApi.chat(this.state.conv, null, this.state.start, this.state.logSeq));
      if (this.disposed) return;
      const before = this.list.scrollHeight;
      this.apply(reply, "before");
      this.list.scrollTop += this.list.scrollHeight - before;
    } catch (e) {
      console.warn("manager_chat (older) failed:", e);
    } finally {
      this.loadingOlder = false;
    }
  }

  private apply(reply: ChatReply, dir: "tail" | "before"): void {
    const nearBottom = this.list.scrollHeight - this.list.scrollTop - this.list.clientHeight < 40;
    const next = appendPage(this.state, reply, dir);
    const changed = next.rev !== this.state.rev;
    if (dir === "tail") {
      for (const text of newAssistantReplies(this.state.entries, next.entries)) {
        announce(fill(t("a11y.live.managerReply"), { text: clipForSpeech(text) }));
      }
    }
    this.state = next;
    if (changed) {
      this.renderEntries();
      if (dir === "tail" && nearBottom) this.list.scrollTop = this.list.scrollHeight;
    }
    this.render();
  }

  // ---- actions ----------------------------------------------------------

  private async start(resume: boolean): Promise<void> {
    if (managerRunState().state === "starting" || this.running() || this.root === "") return;
    this.startError = "";
    this.render();
    try {
      // The outcome (up, or failed with a reason) comes back through
      // `onRunChange`, the same way a start made from a phone does.
      await startManager(this.manager, { resume });
    } finally {
      this.render();
      void this.poll();
    }
  }

  /// The one run state changed (this view, or a paired phone, started or
  /// stopped the manager).
  private onRunChange(): void {
    const now = managerRunState().state;
    const was = this.lastRun;
    this.lastRun = now;
    if (now === "on" && was !== "on") {
      // A new run: its conversation is not the one shown.
      this.state = emptyChat();
      this.renderEntries();
    }
    this.render();
    if (now === "on") void this.poll();
  }

  private async restartFresh(): Promise<void> {
    if (managerRunState().state === "starting") return;
    await this.stop();
    await this.start(false);
  }

  private async stop(): Promise<void> {
    await stopManager(this.manager);
    this.render();
  }

  private async send(): Promise<void> {
    const text = this.input.value.trim();
    const pane = this.manager.managerPaneId();
    if (!text || !pane) return;
    const result = await this.manager.sendToPane(pane, text, true, undefined, undefined, false);
    if (result === "sent" || result === "pasted") {
      this.input.value = "";
      this.sendMsg.textContent = "";
      void this.poll();
    } else {
      // Not delivered (agent busy on a prompt, pane gone, write rejected): keep the text.
      this.sendMsg.textContent = t("manager.sendFailed");
    }
    this.render();
  }

  private async setRoot(): Promise<void> {
    const path = this.rootInput.value.trim();
    this.rootMsg.textContent = "";
    try {
      this.root = await managerApi.setRoot(path);
      this.rootInput.value = this.root;
    } catch (e) {
      this.rootMsg.textContent = t(ROOT_ERRORS[errorKind(e)] ?? "manager.root.invalid");
    }
    this.render();
  }

  // ---- rendering --------------------------------------------------------

  private translate(): void {
    this.agentText.textContent = `${t("manager.agent")} `;
    this.startBtn.textContent = t("manager.start");
    this.stopBtn.textContent = t("manager.stop");
    this.newBtn.textContent = t("manager.newConversation");
    this.stopAllBtn.textContent = t("manager.stopAll");
    this.termBtn.textContent = t("manager.showTerminal");
    this.bannerText.textContent = t("manager.trackingOff");
    this.trackingBtn.textContent = t("manager.turnOnTrackingHooks");
    this.trackingBtn.title = t("manager.trackingTip");
    this.rootLabel.textContent = t("manager.root.label");
    this.rootBtn.textContent = t("manager.root.set");
    this.olderBtn.textContent = t("manager.older");
    this.input.placeholder = t("manager.placeholder");
    this.sendBtn.textContent = t("manager.send");
    this.empty.textContent = t("manager.notRunning");
    this.renderEntries();
    this.render();
  }

  private render(): void {
    const running = this.running();
    const status = this.manager.managerPaneStatus();
    this.dot.className = `manager-view__dot${running ? ` manager-view__dot--${status ?? "idle"}` : ""}`;
    this.dot.title = running ? (status ?? "") : t("manager.notRunning");
    this.agentSel.disabled = running;
    this.startBtn.hidden = running;
    this.stopBtn.hidden = !running;
    this.newBtn.hidden = !running;
    this.stopAllBtn.hidden = !running;
    this.termBtn.hidden = !running;
    const run = managerRunState();
    this.startBtn.disabled = run.state === "starting" || this.root === "";
    this.banner.hidden = this.manager.agentTrackingOn();
    const failedMsg =
      run.state !== "failed"
        ? ""
        : run.error === "agent_missing"
          ? t("manager.agentMissing")
          : run.error === "workspace_limit"
            ? t("manager.workspaceFull")
            : t("manager.startFailed");
    this.note.textContent = this.root === "" ? t("manager.root.needed") : this.startError || failedMsg;
    this.note.hidden = this.note.textContent === "";
    this.rootMsg.hidden = this.rootMsg.textContent === "";
    this.sendMsg.hidden = this.sendMsg.textContent === "";
    this.arm();
    this.olderBtn.hidden = !this.state.older;
    this.empty.hidden = running || this.state.entries.length > 0;
    this.input.disabled = !running;
    this.sendBtn.disabled = !running;
  }

  private renderEntries(): void {
    const frag = document.createDocumentFragment();
    for (const e of this.state.entries) frag.appendChild(this.entryEl(e));
    this.entriesEl.replaceChildren(frag);
  }

  private entryEl(e: Entry): HTMLElement {
    if (e.kind === "action") {
      const card = el("div", "manager-view__card manager-view__card--action");
      const label = fill(t("manager.actionCard"), { tool: e.tool, result: e.result });
      card.textContent = e.target ? `${label} · ${e.target}` : label;
      return card;
    }
    if (e.kind === "tool") return el("div", "manager-view__card", e.text);
    return el("div", `manager-view__msg manager-view__msg--${e.kind}`, e.text);
  }
}
