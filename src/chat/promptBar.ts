// The bar over the transcript while the reader is away from the end: the prompt
// that governs the first visible row, buttons to the one before and after it,
// and a list of those loaded. A prompt that is not loaded yet is paged in
// (`advance`, continued by the view's own read loop).

import { compareIds, HARD_MAX_ITEMS } from "./chatModel";
import type { ChatItem } from "./host";
import { dayLabel, firstLine, fullLabel, governing, neighbour, ownPrompts, rowItemId, timeLabel, whenLabel } from "./promptNav";
import { layoutScale, Popover } from "./popover";
import type { Transcript } from "./transcript";
import { getLang } from "../i18n/i18n";
import { button, h, iconButton, setLabel, tr } from "./dom";
import { announce } from "../a11y/announcer";

export interface PromptBarOptions {
  root: HTMLElement;
  scroller: HTMLElement;
  current: () => Transcript;
  shown: () => boolean;
  /// Asks for the page before the loaded ones.
  older: () => void;
}

interface State {
  t: Transcript;
  prompts: ChatItem[];
  prompt: ChatItem | null;
  /// Where Next goes.
  below: ChatItem | null;
  /// There is more to load, and room for it.
  more: boolean;
}

/// Loaded, or there is room to load it.
const reachable = ({ t, more }: State, prompt: ChatItem): boolean => more || t.views.has(prompt.id);

/// Not `disabled`: that would drop the focus a keyboard user has on it.
function enable(b: HTMLButtonElement, on: boolean): void {
  if (on) b.removeAttribute("aria-disabled");
  else b.setAttribute("aria-disabled", "true");
}

export class PromptBar {
  /// Zero height, so the bar lies over the transcript without moving it.
  readonly element = h("div", "chat-prompt");
  private bar = h("div", "chat-prompt__bar chat-col");
  private go = button("", "chat-prompt__go");
  private text = h("span", "chat-prompt__text");
  private time = h("time", "chat-prompt__time");
  private prev = iconButton("up", "");
  private next = iconButton("down", "");
  private listButton = iconButton("list", "");
  private list = h("div", "chat-prompt-pop");
  private popover: Popover;
  private listKey = "";
  private frame = 0;
  /// The reader scrolled: a missing prompt may be looked for.
  private seeking = false;
  private height = 0;
  /// The status last read out.
  private said = "";

  constructor(private opts: PromptBarOptions) {
    this.element.hidden = true;
    this.go.append(this.text, this.time);
    this.bar.append(this.go, this.prev, this.next, this.listButton);
    this.element.appendChild(this.bar);
    this.popover = new Popover(this.listButton, this.element, this.list);
    this.go.addEventListener("click", () => {
      const s = this.state();
      if (!s?.prompt || !reachable(s, s.prompt)) return;
      // One that a trim dropped is paged in first.
      if (s.t.views.has(s.prompt.id)) this.jump(s.prompt.id);
      else this.seek(s.t, s.prompt.id, true, true);
    });
    this.prev.addEventListener("click", () => {
      if (!this.prev.hasAttribute("aria-disabled")) this.previous();
    });
    this.next.addEventListener("click", () => {
      const to = this.state()?.below;
      if (to && !this.next.hasAttribute("aria-disabled")) this.jump(to.id);
    });
    this.listButton.addEventListener("click", () => this.toggleList());
    // The pane hands a click on anything but a control to the composer.
    this.element.addEventListener("click", (e) => e.stopPropagation());
    // Reading on by hand: a prompt still being looked for must not pull the
    // reader away when it arrives.
    const stay = (): void => {
      const { seek } = this.opts.current();
      if (seek) seek.jump = false;
    };
    for (const type of ["wheel", "pointerdown", "keydown"]) opts.scroller.addEventListener(type, stay);
    // The bar lies over the transcript: the wheel must still move it.
    this.element.addEventListener(
      "wheel",
      (e) => {
        // Ctrl/Cmd+wheel zooms the canvas.
        if (e.ctrlKey || e.metaKey) return;
        e.preventDefault();
        stay();
        const s = opts.scroller;
        s.scrollTop += e.deltaY * (e.deltaMode === 1 ? 20 : e.deltaMode === 2 ? s.clientHeight : 1);
      },
      { passive: false },
    );
  }

  relabel(): void {
    setLabel(this.prev, tr("chat.nav.prev"));
    setLabel(this.next, tr("chat.nav.next"));
    setLabel(this.listButton, tr("chat.nav.list"));
    this.list.setAttribute("aria-label", tr("chat.nav.list"));
    this.listKey = "";
  }

  /// Painted at most once a frame. `seek`: the reader moved.
  schedule(seek = false): void {
    this.seeking ||= seek;
    this.frame ||= requestAnimationFrame(() => {
      this.frame = 0;
      const seeking = this.seeking;
      this.seeking = false;
      this.paint(seeking);
      this.position();
    });
  }

  /// The conversation leaves the screen: nothing of it goes on.
  leave(): void {
    this.opts.current().seek = null;
    this.popover.close();
    this.element.hidden = true;
    this.listKey = "";
    this.said = "";
  }

  dispose(): void {
    if (this.frame) cancelAnimationFrame(this.frame);
    this.popover.close();
    this.list.remove();
  }

  /// Goes on looking for what `t.seek` wants. `was`: where the window started
  /// before the older page that has just been taken.
  advance(t: Transcript, was?: number): void {
    const { seek } = t;
    if (!seek || t !== this.opts.current()) return;
    const prompts = ownPrompts(t.conv.items);
    const found = seek.inclusive ? governing(prompts, seek.anchor) : neighbour(prompts, seek.anchor, -1);
    // A page that moved nothing would be asked for again and again.
    const stuck = was !== undefined && t.conv.start >= was;
    if (t.stick || found || stuck || !t.conv.older || t.conv.items.length >= HARD_MAX_ITEMS) {
      t.seek = null;
      // Remembered, so a scroll after a trim does not page all this again.
      if (!found && !stuck && !t.stick && seek.inclusive) {
        t.barren = t.conv.items.length >= HARD_MAX_ITEMS ? "cap" : "start";
      }
      // A click or Previous that hit the item limit: say why nothing happened.
      if (!found && !stuck && !t.stick && seek.jump && t.conv.items.length >= HARD_MAX_ITEMS) {
        announce(tr("chat.nav.tooFar"));
      }
      if (found && seek.jump && !t.stick) this.jump(found.id);
      this.schedule();
      return;
    }
    this.opts.older();
  }

  private seek(t: Transcript, anchor: string, inclusive: boolean, jump: boolean): void {
    t.seek = { anchor, inclusive, jump };
    this.advance(t);
    this.paint(false);
  }

  /// Where a row starts in the scroller's content, in layout px (the canvas
  /// may be scaling the panel).
  private top(el: HTMLElement): number {
    return el.offsetTop - this.opts.scroller.offsetTop;
  }

  private barHeight(): number {
    return (this.height = this.bar.offsetHeight || this.height);
  }

  /// The row just under the bar.
  private topId(t: Transcript): string | null {
    const line = this.opts.scroller.scrollTop + this.barHeight() + 2;
    let lo = 0;
    let hi = t.rows.length - 1;
    let found = 0;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const view = t.views.get(t.rows[mid].key);
      if (view && this.top(view.el) <= line) {
        found = mid;
        lo = mid + 1;
      } else hi = mid - 1;
    }
    return t.rows.length ? rowItemId(t.rows[found].key) : null;
  }

  /// What the bar is about, or null when it has no business here.
  private state(): State | null {
    const t = this.opts.current();
    if (!this.opts.shown() || t.sub !== undefined || t.stick || t.conv.items.length === 0) return null;
    const prompts = ownPrompts(t.conv.items);
    const id = this.topId(t);
    const more = t.conv.older && t.conv.items.length < HARD_MAX_ITEMS;
    const dropped = id !== null && t.dropped && compareIds(t.dropped.id, id) <= 0 ? t.dropped : null;
    const prompt = (id === null ? null : governing(prompts, id)) ?? dropped;
    const from = prompt?.id ?? id;
    return { t, prompts, prompt, below: from === null ? null : neighbour(prompts, from, 1), more };
  }

  private paint(seeking: boolean): void {
    let s = this.state();
    if (s && seeking && !s.prompt && s.more && !s.t.seek && !s.t.barren) {
      const id = this.topId(s.t);
      if (id !== null) {
        s.t.seek = { anchor: id, inclusive: true, jump: false };
        this.advance(s.t);
        s = this.state();
      }
    }
    const tooFar = s !== null && !s.prompt && s.t.conv.older && (!s.more || s.t.barren === "cap");
    if (!s || (!s.prompt && !s.t.seek && !tooFar)) {
      this.hide();
      return;
    }
    const { t, prompts, prompt, below, more } = s;
    // Hidden it has no height to measure from: look again once it has one.
    if (this.element.hidden) this.schedule();
    this.element.hidden = false;

    const looking = t.seek !== null && (!prompt || t.seek.jump);
    const status = looking ? tr("chat.nav.looking") : tooFar ? tr("chat.nav.tooFar") : "";
    // Read out when the reader caused it, not on every redraw.
    const asked = seeking || t.seek !== null || this.said === tr("chat.nav.looking");
    if (status !== this.said && (asked || !status)) {
      this.said = status;
      if (status) announce(status);
    }
    const line = status || this.label(prompt!);
    if (this.text.textContent !== line) this.text.textContent = line;
    this.text.dir = "auto";
    const go = prompt !== null && reachable(s, prompt);
    enable(this.go, go);
    this.go.title = go ? tr("chat.nav.goto") : prompt ? tr("chat.nav.tooFar") : "";
    const ts = status ? 0 : prompt!.ts_ms;
    this.time.hidden = ts <= 0;
    if (ts > 0) {
      this.time.textContent = whenLabel(ts, getLang());
      this.time.title = fullLabel(ts, getLang());
      this.time.dateTime = new Date(ts).toISOString();
    }
    enable(this.prev, prompt !== null && (more || neighbour(prompts, prompt.id, -1) !== null));
    enable(this.next, below !== null);
    if (this.popover.isOpen) this.paintList(s);
  }

  private hide(): void {
    if (this.element.hidden) return;
    const had = this.element.contains(document.activeElement) || this.list.contains(document.activeElement);
    this.popover.close();
    this.element.hidden = true;
    this.said = "";
    if (had) this.opts.scroller.focus({ preventScroll: true });
  }

  private label(prompt: ChatItem): string {
    return firstLine(prompt.text) || tr("chat.nav.picture");
  }

  private previous(): void {
    const s = this.state();
    if (!s?.prompt) return;
    const to = neighbour(s.prompts, s.prompt.id, -1);
    if (to) this.jump(to.id);
    else if (s.more) this.seek(s.t, s.prompt.id, false, true);
  }

  /// Puts the prompt right under the bar.
  private jump(id: string): void {
    const t = this.opts.current();
    const view = t.views.get(id);
    if (!view) return;
    t.seek = null;
    // Before the scroll: a render in between must not take the reader back.
    t.stick = false;
    this.opts.scroller.scrollTop = t.savedTop = Math.max(0, this.top(view.el) - this.barHeight());
    this.schedule();
  }

  // ── The list ─────────────────────────────────────────────────────

  private toggleList(): void {
    if (this.popover.isOpen) return this.popover.close();
    const s = this.state();
    if (!s) return;
    if (!this.list.isConnected) this.opts.root.appendChild(this.list);
    this.popover.open();
    this.listKey = "";
    this.paintList(s);
    this.position();
    (this.list.querySelector<HTMLElement>("button") ?? this.list).focus({ preventScroll: true });
  }

  /// Under its button, inside the view: the bar's column is centred in a wide
  /// panel.
  position(): void {
    if (!this.popover.isOpen) return;
    const { root } = this.opts;
    const top = this.element.offsetTop + this.barHeight();
    this.list.style.top = `${top}px`;
    this.list.style.maxHeight = root.clientHeight > 0 ? `${Math.max(0, root.clientHeight - top - 8)}px` : "";
    const rect = root.getBoundingClientRect();
    if (rect.height === 0) return;
    const button = this.listButton.getBoundingClientRect();
    // The canvas may be scaling the panel for the moment.
    const scale = layoutScale(root, rect);
    const width = this.list.offsetWidth;
    const at =
      getComputedStyle(root).direction === "rtl"
        ? (button.left - rect.left) / scale
        : (button.right - rect.left) / scale - width;
    this.list.style.left = `${Math.max(4, Math.min(at, rect.width / scale - width - 4))}px`;
  }

  /// Newest first; rebuilt only when what it lists changed.
  private paintList({ t, prompts, more }: State): void {
    const key = JSON.stringify([prompts.map((p) => p.id), t.conv.older, more, t.seek !== null, new Date().toDateString()]);
    if (key === this.listKey) return;
    this.listKey = key;
    const active = document.activeElement as HTMLElement | null;
    const had = this.list.contains(active) ? (active!.dataset.id ?? "") : null;
    const rows: HTMLElement[] = [...prompts].reverse().map((p) => {
      const row = button("", "chat-prompt-pop__row");
      row.dataset.id = p.id;
      const text = h("span", "chat-prompt-pop__text", this.label(p));
      text.dir = "auto";
      row.appendChild(text);
      if (p.ts_ms > 0) {
        const when = `${dayLabel(p.ts_ms, getLang())} ${timeLabel(p.ts_ms, getLang())}`;
        const time = h("time", "chat-prompt-pop__time", when);
        time.title = fullLabel(p.ts_ms, getLang());
        row.appendChild(time);
      }
      row.addEventListener("click", () => {
        this.popover.close();
        this.jump(p.id);
        this.opts.scroller.focus({ preventScroll: true });
      });
      return row;
    });
    if (more) {
      const load = button(tr(t.seek ? "chat.nav.looking" : "chat.nav.loadOlder"), "chat-prompt-pop__row chat-prompt-pop__more");
      load.dataset.id = "older";
      load.addEventListener("click", () => {
        if (t.seek) return;
        const oldest = prompts[0];
        announce(tr("chat.nav.looking"));
        this.seek(t, oldest?.id ?? t.conv.items[0].id, !oldest, false);
      });
      rows.push(load);
    } else if (t.conv.older) {
      rows.push(h("div", "chat-prompt-pop__note", tr("chat.nav.tooFar")));
    }
    this.list.replaceChildren(...rows);
    if (had === null) return;
    const back = rows.find((r) => r.dataset.id === had) ?? this.list.querySelector<HTMLElement>("button:last-of-type");
    (back ?? this.list).focus({ preventScroll: true });
  }
}
