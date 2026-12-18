// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ArrangeMode, type ArrangeHost } from "./arrangeMode";
import type { Rect } from "./geometry";
import type { WorkspaceCanvas } from "./WorkspaceCanvas";
import { mountCommandPalette, openPalette } from "../palette/CommandPalette";

vi.mock("../a11y/announcer", () => ({ announce: vi.fn() }));

class FakeCanvas {
  element = document.createElement("div");
  frame = document.createElement("div");
  rect: Rect = { x: 0, y: 0, w: 400, h: 300 };
  /** What arrangeBegin normalises the rect to (drawn size), when set. */
  normalised: Rect | null = null;
  ids = ["a", "b"];
  split = false;
  fs: string | null = null;
  geo = new Set<() => void>();
  calls: string[] = [];
  panelIds() { return this.ids; }
  isSplit() { return this.split; }
  fullscreenId() { return this.fs; }
  panelFrame() { return this.frame; }
  onGeometryChange(cb: () => void) { this.geo.add(cb); return () => this.geo.delete(cb); }
  onDispose() { return () => {}; }
  storedRect() { return { ...this.rect }; }
  arrangeBegin() {
    this.calls.push("begin");
    if (this.normalised) this.rect = { ...this.normalised };
    return { ...this.rect };
  }
  arrangeSet(_id: string, r: Rect) { this.calls.push("set"); this.rect = r; }
  arrangeEnd(_id: string, resized: boolean) { this.calls.push(`end:${resized}`); }
}

function press(key: string, init: KeyboardEventInit = {}, type = "keydown"): KeyboardEvent {
  const ev = new KeyboardEvent(type, { key, bubbles: true, cancelable: true, ...init });
  document.body.dispatchEvent(ev);
  return ev;
}

describe("ArrangeMode", () => {
  let canvas: FakeCanvas;
  let ws: number;
  let persist: ReturnType<typeof vi.fn>;
  let createLink: ReturnType<typeof vi.fn>;
  let mode: ArrangeMode;
  let notices: string[];

  beforeEach(() => {
    canvas = new FakeCanvas();
    canvas.frame.className = "canvas-panel";
    canvas.element.appendChild(canvas.frame);
    document.body.appendChild(canvas.element);
    ws = 1;
    notices = [];
    persist = vi.fn();
    createLink = vi.fn(() => null);
    const host: ArrangeHost = {
      canvas: () => canvas as unknown as WorkspaceCanvas,
      activeWorkspaceId: () => ws,
      persist,
      linkTargets: () => [{ id: "b", title: "B" }],
      createLink,
      notice: (t) => notices.push(t),
    };
    mode = new ArrangeMode(host);
  });
  afterEach(() => {
    mode.end("restart");
    canvas.element.remove();
  });

  it("takes no key before it is entered or after it ended", () => {
    expect(press("ArrowLeft").defaultPrevented).toBe(false);
    mode.start("a");
    expect(press("ArrowLeft").defaultPrevented).toBe(true);
    mode.end("cancel");
    expect(press("ArrowLeft").defaultPrevented).toBe(false);
  });

  it("moves, saves once on Enter and refits only when the size changed", () => {
    mode.start("a");
    press("ArrowRight");
    press("ArrowDown");
    expect(canvas.rect).toMatchObject({ x: 8, y: 8, w: 400, h: 300 });
    expect(persist).not.toHaveBeenCalled();
    press("Enter");
    expect(persist).toHaveBeenCalledTimes(1);
    expect(canvas.calls.at(-1)).toBe("end:false");

    mode.start("a");
    press("ArrowRight", { shiftKey: true });
    press("Enter");
    expect(canvas.calls.at(-1)).toBe("end:true");
    expect(persist).toHaveBeenCalledTimes(2);
  });

  it("Escape restores the original rect and saves nothing", () => {
    mode.start("a");
    press("ArrowRight", { ctrlKey: true });
    press("ArrowLeft", { shiftKey: true });
    press("Escape");
    expect(canvas.rect).toEqual({ x: 0, y: 0, w: 400, h: 300 });
    expect(persist).not.toHaveBeenCalled();
    expect(mode.active()).toBe(false);
    expect(canvas.frame.classList.contains("canvas-panel--arranging")).toBe(false);
  });

  it("ends and restores on window blur, workspace switch and fullscreen; a closed panel just ends", () => {
    mode.start("a");
    press("ArrowRight");
    window.dispatchEvent(new Event("blur"));
    expect(mode.active()).toBe(false);
    expect(canvas.rect.x).toBe(0);

    mode.start("a");
    ws = 2;
    canvas.geo.forEach((cb) => cb());
    expect(mode.active()).toBe(false);

    ws = 1;
    mode.start("a");
    canvas.fs = "a";
    mode.check();
    expect(mode.active()).toBe(false);

    canvas.fs = null;
    mode.start("a");
    canvas.ids = ["b"];
    const before = canvas.calls.length;
    mode.check();
    expect(mode.active()).toBe(false);
    expect(canvas.calls.length).toBe(before);
  });

  it("is unavailable in split layout and fullscreen, with a notice", () => {
    canvas.split = true;
    expect(mode.start("a")).toBe(false);
    canvas.split = false;
    canvas.fs = "a";
    expect(mode.start("a")).toBe(false);
    expect(notices).toHaveLength(2);
    expect(mode.active()).toBe(false);
  });

  it("links through the list and reports a refusal without leaving it", () => {
    mode.start("a");
    press("l");
    createLink.mockReturnValueOnce("duplicate");
    press("Enter");
    expect(notices).toHaveLength(1);
    expect(mode.active()).toBe(true);
    press("Enter");
    expect(createLink).toHaveBeenLastCalledWith("a", "b");
    expect(mode.active()).toBe(true); // back to arranging, not out of the mode
    press("ArrowRight");
    expect(canvas.rect.x).toBe(8);
  });

  it("the link command ends the mode once the link exists", () => {
    mode.start("a", "link");
    press("Enter");
    expect(createLink).toHaveBeenCalledWith("a", "b");
    expect(mode.active()).toBe(false);
    expect(persist).not.toHaveBeenCalled();
  });

  it("swallows every plain key while arranging and while the link list is open, but not IME or Ctrl keys", () => {
    mode.start("a");
    for (const key of ["x", " ", "Tab", "Backspace", "Delete", "Home", "End", "PageUp", "F5"]) {
      expect(press(key).defaultPrevented, key).toBe(true);
    }
    expect(press("c", { ctrlKey: true }).defaultPrevented).toBe(false);
    expect(press("a", { isComposing: true }).defaultPrevented).toBe(false);
    press("l");
    for (const key of ["x", " ", "ArrowLeft", "ArrowRight", "Tab", "Backspace"]) {
      expect(press(key).defaultPrevented, key).toBe(true);
    }
    expect(press("c", { ctrlKey: true }).defaultPrevented).toBe(false);
    expect(press("a", { isComposing: true }).defaultPrevented).toBe(false);
  });

  it("an outside change ends the mode without restoring or overwriting it", () => {
    mode.start("a");
    press("ArrowRight");
    canvas.rect = { x: 500, y: 500, w: 400, h: 300 }; // e.g. the manager agent
    const ev = press("ArrowRight");
    expect(mode.active()).toBe(false);
    expect(canvas.rect).toEqual({ x: 500, y: 500, w: 400, h: 300 });
    expect(persist).not.toHaveBeenCalled();
    expect(ev.defaultPrevented).toBe(false);

    mode.start("a");
    press("ArrowRight");
    canvas.rect = { x: 1, y: 2, w: 400, h: 300 };
    window.dispatchEvent(new Event("blur"));
    expect(canvas.rect).toEqual({ x: 1, y: 2, w: 400, h: 300 });
  });

  it("a pointer press on a panel frame keeps the steps so far and steps aside", () => {
    mode.start("a");
    press("ArrowRight");
    canvas.frame.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    expect(mode.active()).toBe(false);
    expect(canvas.rect.x).toBe(8);
    expect(persist).toHaveBeenCalledTimes(1);
    expect(canvas.calls.at(-1)).toBe("end:false");
    expect(press("ArrowRight").defaultPrevented).toBe(false);
  });

  it("a press on the hint bar does not end the mode", () => {
    mode.start("a");
    canvas.element.querySelector(".canvas__arrange")!.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    expect(mode.active()).toBe(true);
  });

  it("swallows the key-repeat of the committing Enter until its keyup", () => {
    mode.start("a");
    press("Enter");
    expect(mode.active()).toBe(false);
    expect(press("Enter", { repeat: true }).defaultPrevented).toBe(true);
    expect(press("Enter", { repeat: true }).defaultPrevented).toBe(true);
    press("Enter", {}, "keyup");
    expect(press("Enter", { repeat: true }).defaultPrevented).toBe(false);
    // a repeat after a blur is not swallowed either
    mode.start("a");
    press("Enter");
    window.dispatchEvent(new Event("blur"));
    expect(press("Enter", { repeat: true }).defaultPrevented).toBe(false);
  });

  it("Escape restores the exact stored rect, not the normalised one", () => {
    canvas.normalised = { x: 0, y: 0, w: 380, h: 280 };
    mode.start("a");
    press("ArrowRight");
    press("Escape");
    expect(canvas.rect).toEqual({ x: 0, y: 0, w: 400, h: 300 });
  });

  describe("steps aside for what is not the canvas", () => {
    const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

    it("a palette, dialog or menu appearing ends the mode and restores the rect", async () => {
      for (const make of [
        () => { const e = document.createElement("div"); e.className = "dialog-backdrop"; document.body.appendChild(e); return e; },
        () => { const e = document.createElement("div"); e.className = "context-menu"; e.setAttribute("role", "menu"); document.body.appendChild(e); return e; },
      ]) {
        mode.start("a");
        press("ArrowRight");
        const el = make();
        await tick();
        expect(mode.active()).toBe(false);
        expect(canvas.rect.x).toBe(0);
        expect(persist).not.toHaveBeenCalled();
        el.remove();
      }
    });

    describe("with the real, always-mounted Command Palette", () => {
      const closePalette = (): void => {
        const input = document.querySelector<HTMLInputElement>(".palette__input");
        input?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
      };
      afterEach(() => {
        closePalette();
        document.querySelectorAll(".palette, .palette-backdrop").forEach((e) => e.remove());
      });

      it("a hidden palette does not trip the mode: arrows move, Enter commits, Escape restores", () => {
        mountCommandPalette(document.body, []);
        expect(document.querySelector(".palette")!.getAttribute("aria-modal")).toBe("true");
        mode.start("a");
        expect(press("ArrowRight").defaultPrevented).toBe(true);
        expect(press("ArrowDown").defaultPrevented).toBe(true);
        expect(mode.active()).toBe(true);
        expect(canvas.rect).toMatchObject({ x: 8, y: 8 });
        press("Enter");
        expect(persist).toHaveBeenCalledTimes(1);
        mode.start("a");
        press("ArrowRight");
        press("Escape");
        expect(canvas.rect).toMatchObject({ x: 8, y: 8 });
        expect(mode.active()).toBe(false);
      });

      it("opening the palette ends the mode with the original rect", async () => {
        mountCommandPalette(document.body, []);
        mode.start("a");
        press("ArrowRight");
        openPalette();
        await tick();
        expect(mode.active()).toBe(false);
        expect(canvas.rect.x).toBe(0);
        expect(persist).not.toHaveBeenCalled();
      });

      it("hiding the palette does not end a mode started from its own command", async () => {
        mountCommandPalette(document.body, [{ id: "arr", label: () => "Arrange", action: () => void mode.start("a") }]);
        openPalette();
        const input = document.querySelector<HTMLInputElement>(".palette__input")!;
        input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
        await tick();
        expect(mode.active()).toBe(true);
        expect(press("ArrowRight").defaultPrevented).toBe(true);
        expect(canvas.rect.x).toBe(8);
      });
    });
    it("a key typed in a field outside the canvas is not swallowed and ends the mode", () => {
      const input = document.createElement("input");
      document.body.appendChild(input);
      mode.start("a");
      const ev = new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true });
      input.dispatchEvent(ev);
      expect(ev.defaultPrevented).toBe(false);
      expect(mode.active()).toBe(false);
      expect(canvas.rect.x).toBe(0);
      input.remove();
    });

    it("focus moving into an outside field ends it; a field inside the canvas does not", () => {
      const outside = document.createElement("input");
      const inside = document.createElement("textarea");
      document.body.appendChild(outside);
      canvas.element.appendChild(inside);
      mode.start("a");
      inside.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
      expect(mode.active()).toBe(true);
      outside.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
      expect(mode.active()).toBe(false);
      outside.remove();
    });

    it("a pointer press outside the canvas ends it and restores; on a panel it keeps the steps", () => {
      mode.start("a");
      press("ArrowRight");
      document.body.dispatchEvent(new Event("pointerdown", { bubbles: true }));
      expect(mode.active()).toBe(false);
      expect(canvas.rect.x).toBe(0);
      expect(persist).not.toHaveBeenCalled();
    });

    it("marks the body while on, for the first-run card's CSS", () => {
      mode.start("a");
      expect(document.body.classList.contains("arrange-active")).toBe(true);
      mode.end("cancel");
      expect(document.body.classList.contains("arrange-active")).toBe(false);
    });
  });});
