// The model and effort control of the composer: a quiet chip under the text box
// and a popover above it. The popover is mounted on the view's root (the dock
// scrolls, which would clip it). What the agent runs comes from
// `host.models()`; a choice made here is shown until the transcript records a
// newer turn. Changes are the CLI's own command, one at a time, never queued.

import type { ChatHost, ChatModel, ModelChange, ModelOutcome, ModelState } from "./host";
import type { AgentPhase } from "../workspace/promptQueue";
import { layoutScale, Popover, Steady } from "./popover";
import { button, h, icon, setLabel, tr } from "./dom";

/// Keyboard steps of the slider are sent once they pause.
export const EFFORT_DEBOUNCE_MS = 600;

/// What is shown as running: `effort` "" = not known.
export interface ModelChoice {
  id: string;
  label: string;
  effort: string;
}

/// A sent choice. `turn` is the one known then; replies to requests up to `seq`
/// were asked before and only move it on.
export interface Hold extends ModelChoice {
  turn: string;
  seq: number;
}

/// The hold after a `models()` reply, null once a newer turn says what runs.
export function holdAfter(hold: Hold, turn: string, seq: number): Hold | null {
  if (seq <= hold.seq) return { ...hold, turn };
  return turn === hold.turn ? hold : null;
}

/// The effort to send with a model change. Claude keeps one per model itself.
export function effortFor(agent: string, model: ChatModel, present: string): string {
  if (agent === "claude") return "";
  return model.efforts.includes(present) ? present : model.default_effort;
}

const NAMED = new Set(["none", "low", "medium", "high", "xhigh", "max"]);

export function effortName(level: string): string {
  if (NAMED.has(level)) return tr(`chat.model.effort.${level}`);
  return level.charAt(0).toUpperCase() + level.slice(1);
}

/// The level a model runs at when `kept` is what was set before: that one if
/// the model has it, else its own default.
export function levelOf(model: ChatModel, kept: string): string {
  return model.efforts.includes(kept) ? kept : model.default_effort;
}

/// Older versions sit behind a row of their own.
const isOlder = (model: ChatModel): boolean => model.older === true;

export function chipText(choice: ModelChoice | null): string {
  if (!choice) return tr("chat.model.chip");
  return choice.effort ? `${choice.label} · ${effortName(choice.effort)}` : choice.label;
}

const REASON: Record<Exclude<ModelOutcome, "sent">, string> = {
  busy: "chat.model.busy",
  linked: "chat.model.linked",
  blocked: "chat.model.blocked",
  "no-agent": "chat.model.noAgent",
  failed: "chat.model.failed",
};

const NOTE: Record<string, string> = {
  claude: "chat.model.note.claude",
  codex: "chat.model.note.codex",
  agy: "chat.model.note.agy",
};

const STEP_KEYS = new Set(["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End", "PageUp", "PageDown"]);

export class ModelBar {
  /// The chip's row, for the composer box.
  readonly element = h("div", "chat-model");
  readonly popover = h("div", "chat-model-pop");
  private chip = button("", "chat-model__chip");
  private chipLabel = h("span", "chat-model__text");
  private chipName = h("span", "chat-model__name");
  private chipLevel = h("span", "chat-model__level");
  private olderToggle = button("", "chat-model-pop__older");
  private olderName = h("span");
  /// What the reader did with that row since the popover opened.
  private expanded: boolean | null = null;
  private list = h("div", "chat-model-pop__list");
  private unread = h("div", "chat-model-pop__unread");
  private effort = h("div", "chat-model-pop__effort");
  private effortTitle = h("span", "chat-model-pop__label");
  private effortValue = h("span", "chat-model-pop__value");
  private slider = h("input", "chat-model-pop__slider");
  private ticks = h("div", "chat-model-pop__ticks");
  private status = h("div", "chat-model-pop__status");
  private note = h("div", "chat-model-pop__note");
  private pop: Popover;
  private steady = new Steady(() => this.radios, this.popover);
  /// Where the popover was put on opening (layout px in the root): its rows
  /// stay there, and what comes and goes is below them.
  private pinned: { room: string; top: number; left: number } | null = null;

  private state: ModelState | null = null;
  private hold: Hold | null = null;
  private pending: ModelChoice | null = null;
  private inFlight = false;
  private notice = "";
  private seq = 0;
  private applied = 0;
  /// Moves when the agent or the conversation changes: an older send is moot.
  private epoch = 0;
  private agent: string | null = null;
  private lastAgent = "";
  private lastConv = "";
  private seenConv = "";
  private phase: AgentPhase = "none";
  private shown = false;
  private stale = true;
  private disposed = false;
  private listKey = "";
  private radios: HTMLButtonElement[] = [];
  private ticksKey = "";
  private dragging = false;
  private keyboard = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  /// The control that had focus when it was disabled.
  private held: HTMLElement | null = null;

  constructor(
    private host: ChatHost,
    private root: HTMLElement,
    private resized: () => void,
  ) {
    this.element.hidden = true;
    this.chipLabel.append(this.chipName, this.chipLevel);
    this.chip.append(this.chipLabel, icon("chevron"));
    this.olderToggle.append(this.olderName, icon("chevron"));
    this.olderToggle.addEventListener("click", () => {
      this.expanded = this.olderToggle.getAttribute("aria-expanded") !== "true";
      this.paint();
    });
    this.chip.addEventListener("click", () => (this.pop.isOpen ? this.close() : this.open()));
    this.element.appendChild(this.chip);

    this.pop = new Popover(this.chip, this.element, this.popover, () => this.closed());
    this.list.setAttribute("role", "radiogroup");
    this.list.addEventListener("keydown", (e) => this.listKeys(e));
    this.status.setAttribute("role", "status");
    const head = h("div", "chat-model-pop__head");
    head.append(this.effortTitle, this.effortValue);
    this.slider.type = "range";
    this.slider.min = "0";
    this.slider.step = "1";
    this.ticks.setAttribute("aria-hidden", "true");
    this.effort.append(head, this.slider, this.ticks);
    this.popover.append(this.list, this.unread, this.effort, this.status, this.note);
    this.wireSlider();

    this.relabel();
  }

  // ── From the view ────────────────────────────────────────────────

  setShown(shown: boolean): void {
    this.shown = shown;
    if (shown) this.stale = true;
    else this.close();
  }

  /// Read again on the next `context` (the page became visible).
  invalidate(): void {
    this.stale = true;
  }

  /// The pane's agent, conversation and phase now; reads when one of them says so.
  context(agent: string | null, conv: string, phase: AgentPhase): void {
    if (this.disposed) return;
    const busy = (p: AgentPhase): boolean => p === "working" || p === "waiting";
    const read = this.stale || agent !== this.agent || conv !== this.seenConv || busy(phase) !== busy(this.phase);
    const changed = read || phase !== this.phase;
    const otherAgent = agent !== null && this.lastAgent !== "" && agent !== this.lastAgent;
    const otherConv = conv !== "" && this.lastConv !== "" && conv !== this.lastConv;
    this.agent = agent;
    this.seenConv = conv;
    this.phase = phase;
    if (changed && phase === "ready") this.notice = "";
    if (agent !== null) this.lastAgent = agent;
    if (conv !== "") this.lastConv = conv;
    if (otherAgent || otherConv) {
      this.epoch++;
      this.hold = null;
      this.pending = null;
      this.notice = "";
      this.cancelStep();
      // Nothing asked before this counts any more.
      this.applied = this.seq;
      if (otherAgent) this.state = null;
    }
    // A step waiting to be sent must not go to a busy agent.
    if ((this.timer !== null || this.dragging) && !this.ready()) {
      this.cancelStep();
      this.notice = agent === null ? REASON["no-agent"] : REASON.busy;
    }
    if (read && this.shown) {
      this.stale = false;
      void this.refresh();
    }
    if (changed) this.paint();
  }

  relabel(): void {
    this.popover.setAttribute("aria-label", tr("chat.model.title"));
    this.list.setAttribute("aria-label", tr("chat.model.chip"));
    this.unread.textContent = tr("chat.model.unread");
    this.effortTitle.textContent = tr("chat.model.effort");
    this.slider.setAttribute("aria-label", tr("chat.model.effort"));
    this.listKey = this.ticksKey = "";
    this.paint();
  }

  /// Keeps the popover above the chip and inside the view.
  position(): void {
    if (this.popover.hidden) return;
    const root = this.root.getBoundingClientRect();
    if (root.height === 0) return;
    const chip = this.chip.getBoundingClientRect();
    // The canvas may be scaling the panel for the moment.
    const scale = layoutScale(this.root, root);
    const width = root.width / scale;
    const room = `${Math.round(width)}x${Math.round(root.height / scale)} ${this.root.style.getPropertyValue("--chat-font")}`;
    if (this.pinned?.room === room) {
      this.place(this.pinned.top, this.pinned.left, root.height / scale);
      this.fitTicks();
      this.steady.note();
      return;
    }
    this.popover.style.top = "auto";
    this.popover.style.maxHeight = `${Math.max(0, (chip.top - root.top) / scale - 8)}px`;
    this.popover.style.bottom = `${(root.bottom - chip.top) / scale + 4}px`;
    const own = this.popover.offsetWidth;
    const rtl = getComputedStyle(this.root).direction === "rtl";
    const at = ((rtl ? chip.right : chip.left) - root.left) / scale - (rtl ? own : 0);
    this.popover.style.left = `${Math.max(4, Math.min(at, width - own - 4))}px`;
    this.fitTicks();
    const top = (this.popover.getBoundingClientRect().top - root.top) / scale;
    this.pinned = { room, top, left: parseFloat(this.popover.style.left) };
    this.place(top, this.pinned.left, root.height / scale);
    this.steady.note();
  }

  private place(top: number, left: number, height: number): void {
    this.popover.style.top = `${top}px`;
    this.popover.style.bottom = "auto";
    this.popover.style.left = `${left}px`;
    this.popover.style.maxHeight = `${Math.max(0, height - top - 4)}px`;
  }

  private fitTicks(): void {
    // Where the names do not fit, the two ends are enough.
    this.ticks.classList.remove("chat-model-pop__ticks--ends");
    if (this.ticks.scrollWidth > this.ticks.clientWidth) this.ticks.classList.add("chat-model-pop__ticks--ends");
  }

  dispose(): void {
    // Closing sends a pending step.
    this.close();
    this.cancelStep();
    this.disposed = true;
    this.popover.remove();
  }

  // ── Reading and sending ──────────────────────────────────────────

  private async refresh(): Promise<void> {
    const seq = ++this.seq;
    let reply: ModelState | null;
    try {
      reply = await this.host.models();
    } catch {
      return;
    }
    if (this.disposed || seq <= this.applied) return;
    this.applied = seq;
    this.state = reply;
    if (this.hold && reply) this.hold = holdAfter(this.hold, reply.turn, seq);
    this.paint();
  }

  /// As chosen or recorded; `effort` "" = none was.
  private raw(): ModelChoice | null {
    return this.pending ?? this.hold ?? this.state?.current ?? null;
  }

  /// As shown: without a level set, the model's default is what runs.
  private current(): ModelChoice | null {
    const raw = this.raw();
    if (!raw || raw.effort) return raw;
    const model = this.state?.models.find((m) => m.id === raw.id);
    const levels = model?.efforts ?? [];
    if (levels.length === 0) return raw;
    const middle = levels.includes("medium") ? "medium" : levels[Math.floor((levels.length - 1) / 2)];
    return { ...raw, effort: model!.default_effort || middle };
  }

  private selected(): ChatModel | undefined {
    const id = this.current()?.id;
    return this.state?.models.find((m) => m.id === id);
  }

  private ready(): boolean {
    return this.agent !== null && this.phase === "ready" && !this.inFlight;
  }

  private choose(model: ChatModel): void {
    const now = this.current();
    if (!this.ready() || !this.state || model.id === now?.id) return;
    this.cancelStep();
    const kept = this.raw()?.effort ?? "";
    const effort = effortFor(this.state.agent, model, kept);
    void this.send({ what: "model", id: model.id, effort }, { id: model.id, label: model.label, effort: levelOf(model, kept) });
  }

  private async send(change: ModelChange, choice: ModelChoice): Promise<void> {
    const epoch = this.epoch;
    const turn = this.state?.turn ?? "";
    this.inFlight = true;
    this.pending = choice;
    this.notice = "";
    this.paint();
    let outcome: ModelOutcome;
    try {
      outcome = await this.host.setModel(change);
    } catch {
      outcome = "failed";
    }
    this.inFlight = false;
    if (this.disposed) return;
    if (epoch === this.epoch) {
      this.pending = null;
      if (outcome === "sent") this.hold = { ...choice, turn: this.state?.turn ?? turn, seq: this.seq };
      else this.notice = REASON[outcome];
    }
    this.paint();
  }

  // ── The slider ───────────────────────────────────────────────────

  private wireSlider(): void {
    const s = this.slider;
    // Only the primary button: a right click or a canvas pan is not a choice.
    s.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      this.dragging = true;
      this.keyboard = false;
      this.stopTimer();
    });
    const release = (): void => {
      this.dragging = false;
    };
    s.addEventListener("pointercancel", () => {
      release();
      this.paint();
    });
    s.addEventListener("pointerup", () => {
      if (!this.dragging) return;
      release();
      // With no level set, pressing the stop the thumb is on changes nothing.
      if (!this.raw()?.effort) this.commit();
    });
    s.addEventListener("keydown", (e) => {
      if (!STEP_KEYS.has(e.key)) return;
      this.keyboard = true;
      if (!this.raw()?.effort) this.schedule();
    });
    s.addEventListener("input", () => {
      this.preview();
      if (this.keyboard) this.schedule();
    });
    s.addEventListener("change", () => {
      if (!this.keyboard) this.commit();
    });
  }

  private level(): string {
    return this.selected()?.efforts[Number(this.slider.value)] ?? "";
  }

  private preview(): void {
    const name = effortName(this.level());
    this.effortValue.textContent = name;
    this.slider.setAttribute("aria-valuetext", name);
  }

  private stopTimer(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
  }

  private schedule(): void {
    this.stopTimer();
    this.timer = setTimeout(() => this.commit(), EFFORT_DEBOUNCE_MS);
  }

  private cancelStep(): void {
    this.stopTimer();
    this.dragging = this.keyboard = false;
  }

  private commit(): void {
    this.stopTimer();
    this.keyboard = this.dragging = false;
    const now = this.raw();
    const effort = this.level();
    if (!now || !effort || effort === now.effort || !this.ready()) {
      this.paint();
      return;
    }
    void this.send({ what: "effort", id: now.id, effort }, { id: now.id, label: now.label, effort });
  }

  // ── The popover ──────────────────────────────────────────────────

  private open(): void {
    if (this.disposed) return;
    this.expanded = null;
    this.pinned = null;
    this.steady.reset();
    this.pop.open();
    this.paint();
    const radio = this.radios.find((r) => r.tabIndex === 0 && !r.disabled);
    (radio ?? this.popover).focus({ preventScroll: true });
    radio?.scrollIntoView?.({ block: "nearest" });
    void this.refresh();
  }

  /// Opens the popover for `/model`; false when the chip is not there.
  reveal(): boolean {
    if (this.disposed || this.element.hidden) return false;
    this.open();
    return true;
  }

  close(): void {
    this.pop.close();
  }

  private closed(): void {
    this.held = null;
    if (!this.disposed && this.timer !== null) this.commit();
    this.cancelStep();
    this.notice = "";
  }

  private listKeys(e: KeyboardEvent): void {
    const radios = this.radios.filter((r) => !r.hidden);
    const at = radios.indexOf(e.target as HTMLButtonElement);
    if (at < 0) return;
    const n = radios.length;
    const to: Record<string, number> = {
      ArrowDown: (at + 1) % n,
      ArrowRight: (at + 1) % n,
      ArrowUp: (at + n - 1) % n,
      ArrowLeft: (at + n - 1) % n,
      Home: 0,
      End: n - 1,
    };
    const next = to[e.key];
    if (next === undefined) return;
    // Moving only: choosing types a command into the agent.
    e.preventDefault();
    radios.forEach((r, i) => (r.tabIndex = i === next ? 0 : -1));
    radios[next].focus();
  }

  // ── Painting ─────────────────────────────────────────────────────

  private paint(): void {
    if (this.disposed) return;
    const state = this.state;
    const hidden = state === null;
    if (hidden !== this.element.hidden) {
      this.element.hidden = hidden;
      this.resized();
    }
    if (!state) {
      this.close();
      return;
    }
    const now = this.current();
    // Two parts, so that a narrow panel wraps them rather than cutting either.
    this.chipName.textContent = now ? now.label : tr("chat.model.chip");
    this.chipLevel.textContent = now?.effort ? ` · ${effortName(now.effort)}` : "";
    const saved = !this.pending && !this.hold && state.current?.source === "config";
    const title = `${tr("chat.model.title")}: ${chipText(now)}${saved ? ` ${tr("chat.model.default")}` : ""}`;
    setLabel(this.chip, title);
    if (this.popover.hidden) return;

    const enabled = this.ready();
    this.keepFocus(!enabled);
    this.paintList(state, now, enabled);
    this.paintEffort(now, enabled && now !== null);
    const reason =
      this.notice ||
      (this.agent === null ? REASON["no-agent"] : this.phase !== "ready" ? REASON.busy : "");
    const text = reason ? tr(reason) : "";
    if (this.status.textContent !== text) this.status.textContent = text;
    const note = NOTE[state.agent];
    this.note.textContent = note ? tr(note) : "";
    this.restoreFocus(enabled);
    this.position();
  }

  /// A disabled control drops focus to the page, where Escape is someone else's.
  private keepFocus(disabling: boolean): void {
    const active = document.activeElement as HTMLElement | null;
    if (!disabling || !active || active === this.popover || active === this.olderToggle) return;
    if (!this.popover.contains(active)) return;
    this.held = active;
    this.popover.focus({ preventScroll: true });
  }

  private restoreFocus(enabled: boolean): void {
    if (!enabled || !this.held) return;
    if (document.activeElement === this.popover && this.held.isConnected) this.held.focus({ preventScroll: true });
    this.held = null;
  }

  private paintList(state: ModelState, now: ModelChoice | null, enabled: boolean): void {
    const key = JSON.stringify(state.models.map((m) => [m.id, m.label, isOlder(m)]));
    if (key !== this.listKey) {
      this.listKey = key;
      const focused = this.radios.find((r) => r === document.activeElement)?.dataset.id;
      // The backend's order, older ones last.
      const models = [...state.models].sort((a, b) => Number(isOlder(a)) - Number(isOlder(b)));
      this.radios = models.map((model) => {
        const radio = button("", "chat-model-pop__option");
        radio.dataset.id = model.id;
        radio.setAttribute("role", "radio");
        radio.tabIndex = -1;
        const label = h("span", "chat-model-pop__name", model.label);
        radio.append(icon("check"), label);
        radio.addEventListener("click", (e) => {
          if (!this.steady.ok(e, radio)) return;
          const found = this.state?.models.find((m) => m.id === model.id);
          if (found) this.choose(found);
        });
        return radio;
      });
      const first = models.findIndex(isOlder);
      this.radios.forEach((r, i) => r.classList.toggle("chat-model-pop__option--older", isOlder(models[i])));
      this.list.replaceChildren(...this.radios);
      if (first >= 0) this.radios[first].before(this.olderToggle);
      else this.olderToggle.remove();
      this.radios.find((r) => r.dataset.id === focused)?.focus({ preventScroll: true });
    }
    const checked = this.radios.find((r) => r.dataset.id === now?.id);
    const older = this.radios.filter((r) => r.classList.contains("chat-model-pop__option--older"));
    const open = this.expanded ?? older.includes(checked!);
    this.olderName.textContent = tr("chat.model.older", { n: String(older.length) });
    this.olderToggle.setAttribute("aria-expanded", String(open));
    for (const radio of older) radio.hidden = !open;
    const shown = this.radios.filter((r) => !r.hidden);
    const tabbed = shown.find((r) => r === document.activeElement) ?? shown.find((r) => r === checked) ?? shown[0];
    for (const radio of this.radios) {
      radio.setAttribute("aria-checked", String(radio === checked));
      radio.tabIndex = radio === tabbed ? 0 : -1;
      radio.disabled = !enabled;
    }
    this.list.hidden = this.radios.length === 0;
    this.unread.hidden = this.radios.length > 0;
  }

  private paintEffort(now: ModelChoice | null, enabled: boolean): void {
    const levels = this.selected()?.efforts ?? [];
    this.effort.hidden = levels.length === 0;
    this.slider.disabled = !enabled || levels.length === 0;
    const key = JSON.stringify(levels);
    if (key !== this.ticksKey) {
      this.ticksKey = key;
      this.ticks.replaceChildren(...levels.map((l) => h("span", undefined, effortName(l))));
    }
    // The thumb belongs to the user while a drag or a step is under way.
    if (this.dragging || this.timer !== null) return;
    this.slider.max = String(Math.max(0, levels.length - 1));
    const at = levels.indexOf(now?.effort ?? "");
    this.slider.value = String(Math.max(0, at));
    const name = at >= 0 ? effortName(levels[at]) : "";
    this.effortValue.textContent = name;
    this.slider.setAttribute("aria-valuetext", name);
  }
}
