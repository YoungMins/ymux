// What the view's popovers share: open and close, Escape back to the trigger,
// a press outside, focus leaving, and keeping a click inside from the pane
// (which would focus the composer). The owner places it and closes it when the
// view is hidden or disposed. Wheel: the canvas only takes Ctrl/Cmd+wheel, so
// a scrolling popover needs nothing but `overscroll-behavior: contain`.

export class Popover {
  /// `holder` is, or contains, the trigger.
  constructor(
    private trigger: HTMLElement,
    private holder: HTMLElement,
    readonly element: HTMLElement,
    private closed: () => void = () => undefined,
  ) {
    element.hidden = true;
    element.tabIndex = -1;
    element.setAttribute("role", "dialog");
    trigger.setAttribute("aria-haspopup", "dialog");
    trigger.setAttribute("aria-expanded", "false");
    for (const el of [holder, element]) {
      el.addEventListener("keydown", (e) => this.escape(e));
      el.addEventListener("focusout", (e) => {
        const to = e.relatedTarget as Node | null;
        if (to && !this.inside(to)) this.close();
      });
    }
    element.addEventListener("click", (e) => e.stopPropagation());
  }

  get isOpen(): boolean {
    return !this.element.hidden;
  }

  open(): void {
    this.element.hidden = false;
    this.trigger.setAttribute("aria-expanded", "true");
    document.addEventListener("pointerdown", this.outside, true);
  }

  close(): void {
    if (!this.isOpen) return;
    // Hidden first: `closed` may move focus, which fires `focusout`.
    this.element.hidden = true;
    this.trigger.setAttribute("aria-expanded", "false");
    document.removeEventListener("pointerdown", this.outside, true);
    this.closed();
  }

  private inside(node: Node): boolean {
    return this.holder.contains(node) || this.element.contains(node);
  }

  private readonly outside = (e: Event): void => {
    if (!this.inside(e.target as Node)) this.close();
  };

  private escape(e: KeyboardEvent): void {
    if (e.key !== "Escape" || !this.isOpen || e.isComposing || e.keyCode === 229) return;
    e.preventDefault();
    e.stopPropagation();
    this.close();
    this.trigger.focus({ preventScroll: true });
  }
}

export const STEADY_MS = 300;

/// A list may change under the pointer. Its owner calls `note` after anything
/// that can move rows, and `ok` refuses a click on a row that just arrived
/// where it is. Keyboard activation (`detail` 0) is always taken.
export class Steady {
  private tops = new Map<HTMLElement, number>();
  private moved = new WeakMap<HTMLElement, number>();
  private primed = false;

  constructor(
    private rows: () => Iterable<HTMLElement>,
    scroller: HTMLElement,
  ) {
    // The reader's own scrolling is not the list moving.
    scroller.addEventListener("scroll", () => queueMicrotask(() => this.note(false)), true);
  }

  note(stamp = true): void {
    const next = new Map<HTMLElement, number>();
    for (const row of this.rows()) {
      const top = Math.round(row.getBoundingClientRect().top);
      next.set(row, top);
      if (stamp && this.primed && this.tops.get(row) !== top) this.moved.set(row, Date.now());
    }
    this.tops = next;
    this.primed = true;
  }

  reset(): void {
    this.tops.clear();
    this.moved = new WeakMap();
    this.primed = false;
  }

  ok(e: MouseEvent, row: HTMLElement): boolean {
    return e.detail === 0 || Date.now() - (this.moved.get(row) ?? -Infinity) >= STEADY_MS;
  }
}

/// The canvas may be scaling the panel: rects are divided by this to get
/// layout px.
export function layoutScale(root: HTMLElement, rect: DOMRect): number {
  return root.offsetHeight > 0 && rect.height > 0 ? rect.height / root.offsetHeight : 1;
}
