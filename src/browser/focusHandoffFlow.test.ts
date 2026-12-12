// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from "vitest";

let release: () => void = () => {};
vi.mock("../ipc/bridge", () => ({
  api: {
    focusMainWebview: vi.fn(
      () => new Promise<void>((resolve) => { release = resolve; }),
    ),
  },
}));

import {
  afterHandBack,
  hideAfterHandBack,
  noteChildFocused,
  noteMainFocused,
  setRefocus,
} from "./focusHandoff";

const flush = () => new Promise((r) => setTimeout(r, 0));

beforeEach(() => {
  noteMainFocused();
  document.body.innerHTML = "";
});

describe("hand-back flow", () => {
  it("refocuses the terminal when nothing else took focus", async () => {
    const refocus = vi.fn();
    setRefocus(refocus);
    noteChildFocused("p");
    const action = vi.fn();
    afterHandBack("p", action);
    expect(action).not.toHaveBeenCalled();
    release();
    await flush();
    expect(refocus).toHaveBeenCalledTimes(1);
    expect(action).toHaveBeenCalledTimes(1);
  });

  it("does not steal focus an input took during the await", async () => {
    const refocus = vi.fn();
    setRefocus(refocus);
    noteChildFocused("p");
    afterHandBack("p", () => {});
    const input = document.createElement("input");
    document.body.appendChild(input);
    input.focus();
    release();
    await flush();
    expect(refocus).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(input);
  });

  it("runs the action at once when the child does not hold focus", () => {
    const action = vi.fn();
    afterHandBack("p", action);
    expect(action).toHaveBeenCalledTimes(1);
  });

  it("a show arriving mid-handoff is not overridden by the late hide", async () => {
    setRefocus(null);
    noteChildFocused("p");
    let wantsHidden = true;
    const hide = vi.fn();
    hideAfterHandBack("p", () => wantsHidden, hide);
    wantsHidden = false; // shown again while the IPC is pending
    release();
    await flush();
    expect(hide).not.toHaveBeenCalled();
  });

  it("still hides when nothing changed", async () => {
    setRefocus(null);
    noteChildFocused("p");
    const hide = vi.fn();
    hideAfterHandBack("p", () => true, hide);
    release();
    await flush();
    expect(hide).toHaveBeenCalledTimes(1);
  });
});
