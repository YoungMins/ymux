// The side panel's "memos" view: one sticky per app-wide memo (library.rs).
// Cards are patched in place, never rebuilt or moved, so the caret and an IME
// composition survive a change made elsewhere. No `data-pane-id` and no `.pane`
// class anywhere here: see the files pane's comment in SidePanel.ts.

import "./memos.css";
import { onLangChange, t } from "../i18n/i18n";
import { NOTE_COLORS, NOTE_MAX_CHARS, NOTE_PAPER, noteColor, cleanMemoText, type NoteColor } from "../note/noteModel";
import { iconSvg } from "../ui/icons";
import { showToast } from "../ui/Toast";
import { libraryReadOnly, onLibraryChange, putItem, removeItem, sharedMemos } from "./store";
import type { Uuid } from "../types";

const SAVE_DELAY_MS = 500;
const UNDO_MS = 8000;

interface Card {
  id: Uuid;
  el: HTMLElement;
  area: HTMLTextAreaElement;
  dot: HTMLButtonElement;
  swatches: HTMLElement;
  del: HTMLButtonElement;
  error: HTMLElement;
  color: NoteColor;
  /// What the library holds, as far as this card knows.
  savedText: string;
  savedColor: NoteColor;
  /// Not in the library yet: a new memo is stored once it has text.
  isNew: boolean;
  /// Being deleted: nothing more is saved or patched.
  removing: boolean;
  timer: ReturnType<typeof setTimeout> | null;
  /// The save on its way, if any.
  busy: Promise<void> | null;
}

export class MemosView {
  readonly element = document.createElement("div");
  private readonly addBtn = document.createElement("button");
  private readonly readOnlyNote = document.createElement("p");
  private readonly empty = document.createElement("p");
  private readonly list = document.createElement("div");
  private readonly cards = new Map<Uuid, Card>();
  private readonly unsubscribe: (() => void)[];
  /// A press outside a card's colour tools closes its swatches. Not focus:
  /// WKWebView does not focus a clicked button.
  private readonly onDocDown = (ev: Event): void => {
    for (const c of this.cards.values()) {
      if (!c.swatches.parentElement?.contains(ev.target as Node)) c.swatches.hidden = true;
    }
  };

  constructor() {
    this.element.className = "memos";
    this.addBtn.type = "button";
    this.addBtn.className = "memos__new";
    this.addBtn.addEventListener("click", () => this.addNew());
    this.readOnlyNote.className = "memos__readonly";
    this.empty.className = "memos__empty";
    this.list.className = "memos__list";
    this.element.append(this.addBtn, this.readOnlyNote, this.list, this.empty);
    this.unsubscribe = [onLibraryChange(() => this.sync()), onLangChange(() => this.relabel())];
    document.addEventListener("pointerdown", this.onDocDown, true);
    this.relabel();
    this.sync();
  }

  /// Save every pending edit now. Never rejects: a failed save stays on its card.
  async flush(): Promise<void> {
    await Promise.all([...this.cards.values()].map((c) => this.save(c)));
  }

  /// The view is shown again or resized: heights depend on the width.
  scheduleFit(): void {
    for (const c of this.cards.values()) this.grow(c);
  }

  /// Not a textarea: a focused memo holds back changes from elsewhere.
  focus(): void {
    this.addBtn.focus({ preventScroll: true });
  }

  dispose(): void {
    for (const off of this.unsubscribe) off();
    document.removeEventListener("pointerdown", this.onDocDown, true);
    for (const c of [...this.cards.values()]) this.drop(c);
    this.element.remove();
  }

  private addNew(): void {
    const card = this.makeCard(crypto.randomUUID(), "", noteColor(""), true);
    this.list.prepend(card.el);
    this.showEmpty();
    card.area.focus();
  }

  private makeCard(id: Uuid, text: string, color: NoteColor, isNew: boolean): Card {
    const el = document.createElement("div");
    el.className = "memo-card";
    const tools = document.createElement("div");
    tools.className = "memo-card__tools";
    const dot = document.createElement("button");
    dot.type = "button";
    dot.className = "memo-card__dot";
    const swatches = document.createElement("div");
    swatches.className = "memo-card__swatches";
    swatches.hidden = true;
    const del = document.createElement("button");
    del.type = "button";
    del.className = "memo-card__delete";
    del.innerHTML = iconSvg("close", 12);
    const area = document.createElement("textarea");
    area.className = "memo-card__text";
    area.rows = 3;
    area.maxLength = NOTE_MAX_CHARS;
    area.spellcheck = false;
    area.value = text;
    const error = document.createElement("p");
    error.className = "memo-card__error";
    error.setAttribute("role", "alert");
    error.hidden = true;

    const card: Card = {
      id, el, area, dot, swatches, del, error, color,
      savedText: text, savedColor: color, isNew, removing: false, timer: null, busy: null,
    };
    for (const c of NOTE_COLORS) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "memo-card__swatch";
      b.dataset.color = c;
      b.style.background = NOTE_PAPER[c];
      b.addEventListener("click", () => {
        card.color = c;
        swatches.hidden = true;
        this.paint(card);
        void this.save(card);
        area.focus();
      });
      swatches.appendChild(b);
    }
    dot.addEventListener("click", () => swatches.toggleAttribute("hidden"));
    del.addEventListener("click", () => void this.delete(card));
    area.addEventListener("input", () => {
      this.grow(card);
      this.clearTimer(card);
      card.timer = setTimeout(() => void this.save(card), SAVE_DELAY_MS);
    });
    area.addEventListener("blur", () => {
      if (card.removing) return;
      void this.save(card);
      // Takes what was held back while the user was in the memo.
      this.sync();
    });
    tools.append(swatches, dot, del);
    el.append(tools, area, error);
    this.cards.set(id, card);
    this.paint(card);
    return card;
  }

  private paint(card: Card): void {
    card.el.style.setProperty("--memo-paper", NOTE_PAPER[card.color]);
    card.el.dataset.noteColor = card.color;
    const colour = `${t("memo.color")}: ${t(`memo.color.${card.color}`)}`;
    card.dot.title = colour;
    card.dot.setAttribute("aria-label", colour);
    card.del.title = t("memoLib.delete");
    card.del.setAttribute("aria-label", t("memoLib.delete"));
    card.area.placeholder = t("memo.placeholder");
    card.area.setAttribute("aria-label", t("memo.title"));
    if (card.error.dataset.key) card.error.textContent = t(card.error.dataset.key);
    for (const b of card.swatches.querySelectorAll<HTMLButtonElement>("button")) {
      b.title = t(`memo.color.${b.dataset.color}`);
      b.setAttribute("aria-label", b.title);
    }
  }

  private relabel(): void {
    this.addBtn.textContent = t("memoLib.new");
    this.readOnlyNote.textContent = t("memoLib.readOnly");
    this.empty.textContent = t("memoLib.empty");
    for (const c of this.cards.values()) this.paint(c);
  }

  private fail(card: Card, key: "memoLib.saveFailed" | "memoLib.deleteFailed"): void {
    card.error.dataset.key = key;
    card.error.textContent = t(key);
    card.error.hidden = false;
  }

  private showEmpty(): void {
    this.empty.hidden = this.cards.size > 0;
  }

  private grow(card: Card): void {
    const scroll = this.element.scrollTop;
    card.area.style.height = "auto";
    // Zero while hidden: keep the `rows` height until shown.
    const h = card.area.scrollHeight;
    if (h > 0) card.area.style.height = `${h}px`;
    this.element.scrollTop = scroll;
  }

  private clearTimer(card: Card): void {
    if (card.timer !== null) clearTimeout(card.timer);
    card.timer = null;
  }

  private save(card: Card): Promise<void> {
    this.clearTimer(card);
    if (card.busy) return card.busy.then(() => this.save(card));
    if (card.removing || libraryReadOnly()) return Promise.resolve();
    const text = cleanMemoText(card.area.value);
    const color = card.color;
    if (card.isNew ? text.trim() === "" : text === card.savedText && color === card.savedColor) {
      card.error.hidden = true;
      return Promise.resolve();
    }
    const send = async (): Promise<void> => {
      try {
        const base = card.isNew ? undefined : card.savedText;
        await putItem({ id: card.id, kind: "memo", label: "", text, batch: false, color, base });
        card.savedText = text;
        card.savedColor = color;
        card.isNew = false;
        card.error.hidden = true;
      } catch {
        this.fail(card, "memoLib.saveFailed");
      } finally {
        card.busy = null;
        this.sync();
      }
    };
    card.busy = send();
    return card.busy;
  }

  private async delete(card: Card): Promise<void> {
    if (card.removing) return;
    card.removing = true;
    card.area.readOnly = true;
    this.clearTimer(card);
    const text = cleanMemoText(card.area.value);
    const color = card.color;
    // A save still on its way would bring the memo back.
    await card.busy;
    // Changed elsewhere since this card last showed it: that text was never
    // seen here, so it stays and only the card's own text goes.
    const stored = sharedMemos().find((i) => i.id === card.id);
    const unseen = !card.isNew && stored !== undefined && stored.text !== card.savedText;
    // A memo never stored has nothing to remove, but its text still gets Undo.
    if (!card.isNew && !unseen) {
      try {
        await removeItem(card.id);
      } catch {
        card.removing = false;
        card.area.readOnly = libraryReadOnly();
        this.fail(card, "memoLib.deleteFailed");
        return;
      }
    }
    this.drop(card);
    if (unseen) this.sync();
    const id = unseen ? crypto.randomUUID() : card.id;
    if (text.trim() !== "") showToast(t("memoLib.deleted"), () => void this.restore(id, text, color), UNDO_MS);
  }

  private async restore(id: Uuid, text: string, color: NoteColor): Promise<void> {
    try {
      await putItem({ id, kind: "memo", label: "", text, batch: false, color });
    } catch {
      // Back on screen as an unsaved memo, so the text is not lost.
      const card = this.makeCard(id, text, color, true);
      this.fail(card, "memoLib.saveFailed");
      this.list.prepend(card.el);
      this.showEmpty();
      this.grow(card);
    }
  }

  private drop(card: Card): void {
    card.removing = true;
    this.clearTimer(card);
    this.cards.delete(card.id);
    card.el.remove();
    this.showEmpty();
  }

  /// Bring the cards up to the library, leaving unsaved and focused text alone.
  private sync(): void {
    const items = sharedMemos();
    const byId = new Map(items.map((i) => [i.id, i]));
    for (const card of [...this.cards.values()]) {
      // While a save is out, the card does not yet know what it holds.
      if (card.removing || card.busy) continue;
      const item = byId.get(card.id);
      const typing = document.activeElement === card.area;
      const clean = cleanMemoText(card.area.value) === card.savedText && card.color === card.savedColor;
      if (!item) {
        if (!card.isNew && clean && !typing) this.drop(card);
        continue;
      }
      card.isNew = false;
      if (!typing && cleanMemoText(card.area.value) === card.savedText && item.text !== card.savedText) {
        card.area.value = card.savedText = item.text;
        this.grow(card);
      }
      const color = noteColor(item.color);
      if (card.color === card.savedColor && color !== card.savedColor) {
        card.color = card.savedColor = color;
        this.paint(card);
      }
    }
    // New ones go in front of the next memo already on screen.
    let next: HTMLElement | null = null;
    for (let i = items.length - 1; i >= 0; i--) {
      const item = items[i];
      let card = this.cards.get(item.id);
      if (!card) {
        card = this.makeCard(item.id, item.text, noteColor(item.color), false);
        this.list.insertBefore(card.el, next);
        this.grow(card);
      }
      next = card.el;
    }
    const readOnly = libraryReadOnly();
    this.addBtn.disabled = readOnly;
    this.readOnlyNote.hidden = !readOnly;
    for (const c of this.cards.values()) {
      c.area.readOnly = readOnly || c.removing;
      c.dot.disabled = c.del.disabled = readOnly;
    }
    this.showEmpty();
  }
}
