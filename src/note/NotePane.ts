// A sticky memo: a plain-text textarea on coloured paper, no PTY. Text and
// colour live in the panel's PaneSpec (`note_text` / `note_color`), saved with
// the canvas; edits are reported 500 ms after the last keystroke and on blur.
import { t } from "../i18n/i18n";
import type { Pane } from "../layout/Pane";
import type { Uuid } from "../types";
import { NOTE_COLORS, NOTE_PAPER, clipNoteText, noteColor, type NoteColor, NOTE_MAX_CHARS } from "./noteModel";

export interface NotePaneOptions {
  id: Uuid;
  text: string;
  color: string;
  onFocus?: () => void;
  /** The text and colour to store; called debounced and on blur. */
  onChange: (text: string, color: NoteColor) => void;
}

const SAVE_DELAY_MS = 500;
const BASE_FONT_PX = 14;

export class NotePane implements Pane {
  readonly id: Uuid;
  readonly element: HTMLElement;
  private readonly area: HTMLTextAreaElement;
  private readonly dot: HTMLButtonElement;
  private readonly swatches: HTMLElement;
  private color: NoteColor;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private saved: string;
  private savedColor: NoteColor;
  private disposed = false;
  private readonly onDocDown: (ev: PointerEvent) => void;

  constructor(private readonly opts: NotePaneOptions) {
    this.id = opts.id;
    this.color = noteColor(opts.color);
    this.savedColor = this.color;
    this.saved = clipNoteText(opts.text);

    this.element = document.createElement("div");
    this.element.className = "pane note-pane";
    this.element.dataset.paneId = this.id;
    this.element.tabIndex = -1;

    const tools = document.createElement("div");
    tools.className = "note-pane__tools";
    this.dot = document.createElement("button");
    this.dot.type = "button";
    this.dot.className = "note-pane__dot";
    this.dot.addEventListener("click", () => this.swatches.toggleAttribute("hidden"));
    this.swatches = document.createElement("div");
    this.swatches.className = "note-pane__swatches";
    this.swatches.hidden = true;
    for (const c of NOTE_COLORS) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "note-pane__swatch";
      b.dataset.color = c;
      b.style.background = NOTE_PAPER[c];
      b.addEventListener("click", () => {
        this.setColor(c);
        this.swatches.hidden = true;
        this.flush();
        this.area.focus();
      });
      this.swatches.appendChild(b);
    }
    tools.append(this.dot, this.swatches);

    this.area = document.createElement("textarea");
    this.area.className = "note-pane__text";
    this.area.value = this.saved;
    this.area.maxLength = NOTE_MAX_CHARS;
    this.area.spellcheck = false;
    this.area.addEventListener("input", () => this.schedule());
    this.area.addEventListener("blur", () => this.flush());
    this.element.addEventListener("focusin", () => this.opts.onFocus?.());
    this.element.addEventListener("pointerdown", () => this.opts.onFocus?.());
    this.onDocDown = (ev) => {
      if (!this.swatches.hidden && !tools.contains(ev.target as Node)) this.swatches.hidden = true;
    };
    document.addEventListener("pointerdown", this.onDocDown, true);

    this.element.append(tools, this.area);
    this.paint();
  }

  private paint(): void {
    this.element.style.setProperty("--note-paper", NOTE_PAPER[this.color]);
    this.element.dataset.noteColor = this.color;
    const label = `${t("memo.color")}: ${t(`memo.color.${this.color}`)}`;
    this.dot.title = label;
    this.dot.setAttribute("aria-label", label);
    this.area.placeholder = t("memo.placeholder");
    for (const b of this.swatches.querySelectorAll<HTMLButtonElement>("button")) {
      b.title = t(`memo.color.${b.dataset.color}`);
      b.setAttribute("aria-label", t(`memo.color.${b.dataset.color}`));
    }
  }

  private setColor(c: NoteColor): void {
    this.color = c;
    this.paint();
  }

  private schedule(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = setTimeout(() => this.flush(), SAVE_DELAY_MS);
  }

  /** Report pending edits now. */
  flush(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.disposed) return;
    const text = clipNoteText(this.area.value);
    if (text === this.saved && this.color === this.savedColor) return;
    this.saved = text;
    this.savedColor = this.color;
    this.opts.onChange(text, this.color);
  }

  text(): string {
    return this.area.value;
  }

  focus(): void {
    this.area.focus({ preventScroll: true });
  }

  scheduleFit(): void {}

  async spawn(): Promise<void> {}

  /** The text scales with the canvas zoom; the panel is world * zoom. */
  setCanvasZoom(zoom: number): null {
    this.element.style.setProperty("--note-font", `${BASE_FONT_PX * zoom}px`);
    return null;
  }

  dispose(): void {
    if (this.disposed) return;
    this.flush();
    this.disposed = true;
    document.removeEventListener("pointerdown", this.onDocDown, true);
    this.element.remove();
  }
}
