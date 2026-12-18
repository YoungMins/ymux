// Keyboard "arrange panel" mode, DOM half (pure half: arrange.ts). One panel
// is moved, resized and linked with the keyboard alone. The mode is entered
// explicitly (palette, panel menu); only while it is on does a capturing
// keydown listener take keys, so terminals, IME and CodeMirror keep every key
// the rest of the time. One save on commit, one terminal refit at the end.
import { announce } from "../a11y/announcer";
import { t } from "../i18n/i18n";
import type { Uuid } from "../types";
import type { LinkRefusal } from "./linkModel";
import type { Rect } from "./geometry";
import type { WorkspaceCanvas } from "./WorkspaceCanvas";
import {
  editableOutside, endReason, keyToAction, moveCursor, OVERLAY_SELECTOR, pickKey, sameRect, startBlocker, stepRect, swallowsKey,
  type EndReason, type LinkTarget,
} from "./arrange";

export interface ArrangeHost {
  /** The visible workspace's canvas. */
  canvas(): WorkspaceCanvas | undefined;
  activeWorkspaceId(): number;
  persist(): void;
  /** Terminal panels other than `from` in the same workspace. */
  linkTargets(from: Uuid): LinkTarget[];
  createLink(from: Uuid, to: Uuid): LinkRefusal | null;
  /** A short visible + spoken notice (a mode that cannot start). */
  notice(text: string): void;
}

const REFUSAL_KEY: Record<LinkRefusal, string> = {
  self: "links.refused.self",
  duplicate: "links.refused.duplicate",
  "not-terminal": "links.refused.notTerminal",
};

const fmt = (key: string, vars: Record<string, string | number>): string =>
  Object.entries(vars).reduce((s, [k, v]) => s.split(`{${k}}`).join(String(v)), t(key));

type EndWhy = EndReason | "restart" | "cancel" | "external";

interface Session {
  id: Uuid;
  canvas: WorkspaceCanvas;
  wsId: number;
  original: Rect;
  current: Rect;
  /** Started from the "link" command: ends after a link is made. */
  linkOnly: boolean;
  pick: { targets: LinkTarget[]; index: number } | null;
  bar: HTMLElement;
  frame: HTMLElement | null;
  offGeometry: () => void;
  offDispose: () => void;
}

export class ArrangeMode {
  private s: Session | null = null;
  private readonly onKeyDown = (ev: KeyboardEvent): void => this.key(ev);
  /** A pointer drag/resize on a panel frame would take its own hold: keep the steps so far and step aside first. */
  private readonly onPointerDown = (ev: PointerEvent): void => {
    const s = this.s;
    const tg = ev.target;
    if (!s || !(tg instanceof Element)) return;
    if (!s.canvas.element.contains(tg)) this.end("cancel");
    else if (tg.closest(".canvas-panel")) this.commit();
  };
  /** Focus moving into a text field outside the canvas (side panel, a dialog) hands the keys back. */
  private readonly onFocusIn = (ev: FocusEvent): void => {
    const s = this.s;
    if (s && ev.target instanceof Element && editableOutside(ev.target, s.canvas.element)) this.end("cancel");
  };
  /** An overlay, palette or menu appearing ends the mode at once, restoring the original rect. */
  private overlayWatch: MutationObserver | null = null;
  private watchOverlays(): void {
    this.overlayWatch = new MutationObserver((records) => {
      for (const r of records) {
        // The palette stays mounted and is shown by a class.
        if (r.type === "attributes" && r.target instanceof Element && r.target.matches(OVERLAY_SELECTOR)) {
          this.end("cancel");
          return;
        }
        for (const n of r.addedNodes) {
          if (n instanceof Element && (n.matches(OVERLAY_SELECTOR) || n.querySelector(OVERLAY_SELECTOR))) {
            this.end("cancel");
            return;
          }
        }
      }
    });
    this.overlayWatch.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["class"] });
  }
  private readonly onBlur = (): void => this.end("blur");

  constructor(private readonly host: ArrangeHost) {}

  active(): boolean {
    return this.s !== null;
  }

  activeId(): Uuid | null {
    return this.s?.id ?? null;
  }

  /** Enter the mode for `id` ("link" opens the target list straight away). False when unavailable (a notice was shown). */
  start(id: Uuid, kind: "arrange" | "link" = "arrange"): boolean {
    this.end("restart");
    const canvas = this.host.canvas();
    if (!canvas || !canvas.panelIds().includes(id)) return false;
    const blocked = startBlocker({ split: canvas.isSplit(), fullscreen: canvas.fullscreenId() !== null });
    if (blocked) {
      this.host.notice(t(blocked === "split" ? "arrange.noSplit" : "arrange.noFullscreen"));
      return false;
    }
    if (kind === "link" && this.host.linkTargets(id).length === 0) {
      this.host.notice(t("arrange.noTargets"));
      return false;
    }
    const original = canvas.storedRect(id);
    const rect = canvas.arrangeBegin(id);
    if (!original || !rect) return false;
    const bar = document.createElement("div");
    bar.className = "canvas__arrange";
    canvas.element.appendChild(bar);
    const frame = canvas.panelFrame(id);
    frame?.classList.add("canvas-panel--arranging");
    this.s = {
      id,
      canvas,
      wsId: this.host.activeWorkspaceId(),
      original,
      current: rect,
      linkOnly: kind === "link",
      pick: null,
      bar,
      frame,
      offGeometry: canvas.onGeometryChange(() => this.check()),
      offDispose: canvas.onDispose(() => this.end("disposed")),
    };
    window.addEventListener("keydown", this.onKeyDown, true);
    window.addEventListener("pointerdown", this.onPointerDown, true);
    window.addEventListener("blur", this.onBlur);
    window.addEventListener("focusin", this.onFocusIn, true);
    this.watchOverlays();
    document.body.classList.add("arrange-active");
    announce(t("arrange.entered"));
    if (kind === "link") this.openPick();
    else this.render();
    return true;
  }

  /** Re-check the end conditions (panel closed, workspace switched, split or fullscreen). */
  check(): void {
    const s = this.s;
    if (!s) return;
    const why = endReason(s.wsId, {
      panelExists: s.canvas.panelIds().includes(s.id),
      activeWorkspace: this.host.activeWorkspaceId(),
      split: s.canvas.isSplit(),
      fullscreen: s.canvas.fullscreenId() !== null,
    });
    if (why) this.end(why);
  }

  /** Leave the mode without committing (what Escape does) because of `why`; the original rect comes back. */
  end(reason: EndWhy): void {
    let why = reason;
    if (this.s && why !== "closed" && why !== "disposed" && why !== "restart" && this.changedOutside(this.s)) why = "external";
    const s = this.detach();
    if (!s) return;
    // A vanished panel has nothing to restore or release; after an outside change the
    // panel keeps what the other party wrote.
    if (why !== "closed" && why !== "disposed" && s.canvas.panelIds().includes(s.id)) {
      if (why !== "external" && !sameRect(s.current, s.original)) s.canvas.arrangeSet(s.id, s.original);
      s.canvas.arrangeEnd(s.id, false);
    }
    if (why === "restart") return;
    announce(t(why === "cancel" ? "arrange.cancelled" : why === "external" ? "arrange.external" : "arrange.ended"));
  }

  /** Keep the steps so far: one save, one refit when the size changed. `key` is the key that asked (its repeats are swallowed). */
  private commit(key?: string): void {
    const s0 = this.s;
    if (s0 && this.changedOutside(s0)) {
      this.end("external");
      return;
    }
    const s = this.detach();
    if (!s) return;
    const changed = !sameRect(s.current, s.original);
    s.canvas.arrangeEnd(s.id, changed && !sameSize(s.current, s.original));
    if (changed) this.host.persist();
    announce(t("arrange.done"));
    if (key) this.guardRepeat(key);
  }

  /** Something else wrote the panel's rect during the mode (manager agent, align, ...). */
  private changedOutside(s: Session): boolean {
    const stored = s.canvas.storedRect(s.id);
    return stored !== null && !sameRect(stored, s.current);
  }

  private detach(): Session | null {
    const s = this.s;
    if (!s) return null;
    this.s = null;
    window.removeEventListener("keydown", this.onKeyDown, true);
    window.removeEventListener("pointerdown", this.onPointerDown, true);
    window.removeEventListener("blur", this.onBlur);
    window.removeEventListener("focusin", this.onFocusIn, true);
    this.overlayWatch?.disconnect();
    this.overlayWatch = null;
    document.body.classList.remove("arrange-active");
    s.offGeometry();
    s.offDispose();
    s.bar.remove();
    s.frame?.classList.remove("canvas-panel--arranging");
    return s;
  }

  /** A held Enter keeps repeating after the mode ended: swallow those repeats until its keyup (or blur). */
  private guardRepeat(key: string): void {
    const stop = (): void => {
      window.removeEventListener("keydown", down, true);
      window.removeEventListener("keyup", up, true);
      window.removeEventListener("blur", stop);
    };
    const down = (ev: KeyboardEvent): void => {
      if (ev.key === key && ev.repeat) this.swallow(ev);
    };
    const up = (ev: KeyboardEvent): void => {
      if (ev.key === key) stop();
    };
    window.addEventListener("keydown", down, true);
    window.addEventListener("keyup", up, true);
    window.addEventListener("blur", stop);
  }

  private key(ev: KeyboardEvent): void {
    const s = this.s;
    if (!s) return;
    if (document.querySelector(OVERLAY_SELECTOR) || editableOutside(ev.target instanceof Element ? ev.target : null, s.canvas.element)) {
      this.end("cancel");
      return;
    }
    if (this.changedOutside(s)) {
      this.end("external");
      return;
    }
    if (s.pick) {
      const k = pickKey(ev);
      if (k === null) {
        if (swallowsKey(ev)) this.swallow(ev);
        return;
      }
      this.swallow(ev);
      this.pickKeyDown(s, k, ev.key);
      return;
    }
    const a = keyToAction(ev);
    if (a === null) return;
    this.swallow(ev);
    switch (a.kind) {
      case "move":
      case "resize": {
        const next = stepRect(s.current, a);
        if (sameRect(next, s.current)) {
          announce(t("arrange.limit"));
          return;
        }
        s.current = next;
        s.canvas.arrangeSet(s.id, next);
        announce(
          a.kind === "move"
            ? fmt("arrange.moved", { x: Math.round(next.x), y: Math.round(next.y) })
            : fmt("arrange.resized", { w: Math.round(next.w), h: Math.round(next.h) }),
        );
        break;
      }
      case "commit":
        this.commit(ev.key);
        break;
      case "cancel":
        this.end("cancel");
        this.guardRepeat(ev.key);
        break;
      case "link":
        this.openPick();
        break;
      case "swallow":
        break;
    }
  }
  private swallow(ev: KeyboardEvent): void {
    ev.preventDefault();
    ev.stopImmediatePropagation();
  }

  private openPick(): void {
    const s = this.s;
    if (!s) return;
    const targets = this.host.linkTargets(s.id);
    if (targets.length === 0) {
      this.host.notice(t("arrange.noTargets"));
      announce(t("arrange.noTargets"));
      return;
    }
    s.pick = { targets, index: 0 };
    this.render();
    announce(fmt("arrange.pickFirst", { name: targets[0].title, n: 1, total: targets.length }));
  }

  private pickKeyDown(s: Session, k: "up" | "down" | "pick" | "back", key: string): void {
    const p = s.pick;
    if (!p) return;
    if (k === "up" || k === "down") {
      p.index = moveCursor(p.index, p.targets.length, k === "up" ? -1 : 1);
      this.render();
      announce(fmt("arrange.pickItem", { name: p.targets[p.index].title, n: p.index + 1, total: p.targets.length }));
      return;
    }
    if (k === "back") {
      if (s.linkOnly) {
        this.end("cancel");
        this.guardRepeat(key);
      } else {
        s.pick = null;
        this.render();
      }
      return;
    }
    const target = p.targets[p.index];
    const refusal = this.host.createLink(s.id, target.id);
    if (refusal) {
      const msg = t(REFUSAL_KEY[refusal]);
      this.host.notice(msg);
      announce(msg);
      return;
    }
    announce(fmt("arrange.linked", { name: target.title }));
    if (s.linkOnly) this.commit(key);
    else {
      s.pick = null;
      this.render();
    }
  }

  private render(): void {
    const s = this.s;
    if (!s) return;
    const bar = s.bar;
    bar.textContent = "";
    const head = document.createElement("div");
    head.className = "canvas__arrange-title";
    head.textContent = t(s.pick ? "arrange.linkTitle" : "arrange.title");
    bar.appendChild(head);
    if (s.pick) {
      const list = document.createElement("ul");
      list.className = "canvas__arrange-list";
      list.setAttribute("role", "listbox");
      s.pick.targets.forEach((tg, i) => {
        const li = document.createElement("li");
        li.setAttribute("role", "option");
        li.setAttribute("aria-selected", String(i === s.pick!.index));
        li.className = i === s.pick!.index ? "is-selected" : "";
        li.textContent = tg.title;
        list.appendChild(li);
      });
      bar.appendChild(list);
    }
    const hint = document.createElement("div");
    hint.className = "canvas__arrange-hint";
    hint.textContent = t(s.pick ? "arrange.hintPick" : "arrange.hint");
    bar.appendChild(hint);
  }
}

function sameSize(a: Rect, b: Rect): boolean {
  return a.w === b.w && a.h === b.h;
}
