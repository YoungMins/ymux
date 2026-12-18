import { describe, expect, it } from "vitest";
import {
  BIG_STEP, STEP, endReason, keyToAction, moveCursor, pickKey, sameRect, startBlocker, stepRect, type KeyLike,
} from "./arrange";
import { MIN_H, MIN_W } from "./geometry";

const k = (key: string, o: Partial<KeyLike> = {}): KeyLike => ({
  key, shiftKey: false, ctrlKey: false, metaKey: false, altKey: false, ...o,
});

describe("keyToAction", () => {
  it("arrows move, Shift+arrows resize, Ctrl/Cmd makes the step larger", () => {
    expect(keyToAction(k("ArrowLeft"))).toEqual({ kind: "move", dx: -STEP, dy: 0 });
    expect(keyToAction(k("ArrowDown"))).toEqual({ kind: "move", dx: 0, dy: STEP });
    expect(keyToAction(k("ArrowRight", { shiftKey: true }))).toEqual({ kind: "resize", dw: STEP, dh: 0 });
    expect(keyToAction(k("ArrowUp", { ctrlKey: true }))).toEqual({ kind: "move", dx: 0, dy: -BIG_STEP });
    expect(keyToAction(k("ArrowUp", { metaKey: true, shiftKey: true }))).toEqual({ kind: "resize", dw: 0, dh: -BIG_STEP });
  });

  it("Enter commits, Escape cancels, L opens the link list", () => {
    expect(keyToAction(k("Enter"))).toEqual({ kind: "commit" });
    expect(keyToAction(k("Escape"))).toEqual({ kind: "cancel" });
    expect(keyToAction(k("l"))).toEqual({ kind: "link" });
  });

  it("leaves IME, Alt chords and Ctrl combos alone; swallows plain printable keys", () => {
    expect(keyToAction(k("ArrowLeft", { isComposing: true }))).toBeNull();
    expect(keyToAction(k("Enter", { isComposing: true }))).toBeNull();
    expect(keyToAction(k("Process"))).toBeNull();
    expect(keyToAction(k("ArrowLeft", { altKey: true }))).toBeNull();
    expect(keyToAction(k("c", { ctrlKey: true }))).toBeNull();
    expect(keyToAction(k("Enter", { ctrlKey: true }))).toBeNull();
    expect(keyToAction(k("x"))).toEqual({ kind: "swallow" });
    expect(keyToAction(k("Tab"))).toEqual({ kind: "swallow" });
    expect(keyToAction(k("Backspace"))).toEqual({ kind: "swallow" });
    expect(keyToAction(k("F5"))).toEqual({ kind: "swallow" });
    expect(keyToAction(k("Home"))).toEqual({ kind: "swallow" });
  });
});

describe("stepRect", () => {
  const r = { x: 100, y: 100, w: 400, h: 300 };

  it("moves without limit", () => {
    expect(stepRect(r, { kind: "move", dx: -200, dy: 8 })).toEqual({ x: -100, y: 108, w: 400, h: 300 });
  });

  it("resizes from the south-east corner", () => {
    expect(stepRect(r, { kind: "resize", dw: 8, dh: -8 })).toEqual({ x: 100, y: 100, w: 408, h: 292 });
  });

  it("stops at the minimum size, keeping the origin", () => {
    const small = { x: 0, y: 0, w: MIN_W, h: MIN_H };
    const next = stepRect(small, { kind: "resize", dw: -STEP, dh: -STEP });
    expect(next).toEqual(small);
    expect(sameRect(next, small)).toBe(true);
    const near = stepRect({ x: 0, y: 0, w: MIN_W + 4, h: MIN_H + 4 }, { kind: "resize", dw: -STEP, dh: -STEP });
    expect(near).toEqual({ x: 0, y: 0, w: MIN_W, h: MIN_H });
  });

  it("other actions leave the rect alone", () => {
    expect(stepRect(r, { kind: "commit" })).toBe(r);
  });
});

describe("mode end conditions", () => {
  const ok = { panelExists: true, activeWorkspace: 1, split: false, fullscreen: false };

  it("keeps going while nothing changed", () => {
    expect(endReason(1, ok)).toBeNull();
  });

  it("ends when the panel closes, the workspace switches, split or fullscreen starts", () => {
    expect(endReason(1, { ...ok, panelExists: false })).toBe("closed");
    expect(endReason(1, { ...ok, activeWorkspace: 2 })).toBe("workspace");
    expect(endReason(1, { ...ok, split: true })).toBe("split");
    expect(endReason(1, { ...ok, fullscreen: true })).toBe("fullscreen");
  });

  it("cannot start in split layout or fullscreen", () => {
    expect(startBlocker({ split: true, fullscreen: false })).toBe("split");
    expect(startBlocker({ split: false, fullscreen: true })).toBe("fullscreen");
    expect(startBlocker({ split: false, fullscreen: false })).toBeNull();
  });
});

describe("link list", () => {
  it("wraps the cursor", () => {
    expect(moveCursor(0, 3, -1)).toBe(2);
    expect(moveCursor(2, 3, 1)).toBe(0);
    expect(moveCursor(0, 0, 1)).toBe(0);
  });

  it("maps its keys", () => {
    expect(pickKey(k("ArrowUp"))).toBe("up");
    expect(pickKey(k("ArrowDown"))).toBe("down");
    expect(pickKey(k("Enter"))).toBe("pick");
    expect(pickKey(k("Escape"))).toBe("back");
    expect(pickKey(k("a"))).toBeNull();
    expect(pickKey(k("Enter", { isComposing: true }))).toBeNull();
  });
});
