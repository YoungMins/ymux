// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatViewHandle, ModelChange, ModelOutcome, ModelState } from "./host";
import { createChatView, POLL_IDLE_MS } from "./ChatView";
import { clearDrafts } from "./composer";
import { FakeHost, page } from "./fakeHost";
import { chipText, effortFor, effortName, EFFORT_DEBOUNCE_MS, holdAfter } from "./modelBar";

const OPUS = { id: "opus", label: "Opus", efforts: ["low", "medium", "high"], default_effort: "medium" };
const HAIKU = { id: "haiku", label: "Haiku", efforts: [], default_effort: "" };
const SOL = { id: "sol", label: "Sol", efforts: ["low", "high", "ultra"], default_effort: "low" };

const state = (over: Partial<ModelState> = {}, effort = "high"): ModelState => ({
  agent: "claude",
  models: [OPUS, SOL, HAIKU],
  current: { id: "opus", label: "Opus", effort, source: "conversation" },
  turn: "t1",
  ...over,
});

let host: FakeHost;
let view: ChatViewHandle;
let pane: HTMLElement;
let paneClicks: number;

const $ = <T extends HTMLElement = HTMLElement>(sel: string): T => view.element.querySelector<T>(sel)!;
const flush = async (ms = 0): Promise<void> => {
  await vi.advanceTimersByTimeAsync(ms);
};
const chip = (): HTMLButtonElement => $(".chat-model__chip");
const pop = (): HTMLElement => $(".chat-model-pop");
const slider = (): HTMLInputElement => $(".chat-model-pop__slider");
const radios = (): HTMLButtonElement[] => [...view.element.querySelectorAll<HTMLButtonElement>('[role="radio"]')];
const radio = (id: string): HTMLButtonElement => radios().find((r) => r.dataset.id === id)!;
const status = (): string => $(".chat-model-pop__status").textContent ?? "";
const changes = (): ModelChange[] => host.calls.filter((c) => c[0] === "setModel").map((c) => c[1] as ModelChange);
const text = (): string => $(".chat-model__text").textContent ?? "";
const fire = (el: HTMLElement, type: string): void => void el.dispatchEvent(new Event(type, { bubbles: true }));
const press = (el: Element, key: string): KeyboardEvent => {
  const e = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
  el.dispatchEvent(e);
  return e;
};
const slide = (value: number): void => {
  slider().value = String(value);
  fire(slider(), "input");
};
const point = (type: "pointerdown" | "pointerup", button = 0): void =>
  void slider().dispatchEvent(new MouseEvent(type, { bubbles: true, button }));
/// In a browser's order: the release comes before `change`.
const drag = (...values: number[]): void => {
  point("pointerdown");
  values.forEach(slide);
  point("pointerup");
  fire(slider(), "change");
};

async function start(models: ModelState | null = state(), open = true): Promise<void> {
  host.modelState = models;
  host.replies.push({ state: "ok", page: page([]) });
  view = createChatView("p1", host);
  pane.appendChild(view.element);
  view.setShown(true);
  await flush();
  if (open) {
    chip().click();
    await flush();
  }
}

beforeEach(() => {
  vi.useFakeTimers();
  host = new FakeHost();
  clearDrafts();
  // Stands in for the terminal pane, which takes stray clicks.
  pane = document.createElement("div");
  paneClicks = 0;
  pane.addEventListener("click", (e) => {
    if (!(e.target as Element).closest("button, input")) paneClicks++;
  });
  document.body.appendChild(pane);
});
afterEach(() => {
  view?.dispose();
  document.body.replaceChildren();
  vi.useRealTimers();
});

describe("model bar logic", () => {
  it("picks the effort that goes with a new model", () => {
    expect(effortFor("codex", SOL, "high")).toBe("high");
    expect(effortFor("codex", SOL, "medium")).toBe("low");
    expect(effortFor("agy", HAIKU, "high")).toBe("");
    expect(effortFor("claude", OPUS, "high")).toBe("");
  });
  it("names levels and the chip", () => {
    expect(effortName("xhigh")).toBe("Extra high");
    expect(effortName("persistent")).toBe("Persistent");
    expect(chipText({ id: "opus", label: "Opus 5.6", effort: "high" })).toBe("Opus 5.6 · High");
    expect(chipText({ id: "opus", label: "Opus 5.6", effort: "" })).toBe("Opus 5.6");
    expect(chipText(null)).toBe("Model");
  });
  it("holds a choice until a later request sees a newer turn", () => {
    const hold = { id: "sol", label: "Sol", effort: "low", turn: "t1", seq: 3 };
    // Asked before the send resolved: it moves the turn on.
    expect(holdAfter(hold, "t2", 3)).toEqual({ ...hold, turn: "t2" });
    expect(holdAfter(hold, "t1", 4)).toEqual(hold);
    expect(holdAfter(hold, "t2", 4)).toBeNull();
  });
});

describe("model bar", () => {
  it("is hidden when the model cannot be read", async () => {
    await start(null, false);
    expect($(".chat-model").hidden).toBe(true);
    expect(pop().hidden).toBe(true);
  });

  it("lists the models and the selected model's levels", async () => {
    await start();
    expect(text()).toBe("Opus · High");
    expect(radios().map((r) => r.textContent)).toEqual(["Opus", "Sol", "Haiku"]);
    expect(radios().map((r) => r.getAttribute("aria-checked"))).toEqual(["true", "false", "false"]);
    expect([slider().max, slider().value, slider().getAttribute("aria-valuetext")]).toEqual(["2", "2", "High"]);
    expect($(".chat-model-pop__ticks").textContent).toBe("LowMediumHigh");
    expect($(".chat-model-pop__note").textContent).toContain("default");
  });

  it("says when the list could not be read, and marks a saved default", async () => {
    await start(state({ models: [], current: { id: "x", label: "X-1", effort: "", source: "config" } }));
    expect(text()).toBe("X-1");
    expect(chip().title).toContain("(default)");
    expect($(".chat-model-pop__unread").hidden).toBe(false);
    expect($(".chat-model-pop__effort").hidden).toBe(true);
  });

  it("disables the slider when nothing is known about the model", async () => {
    await start(state({ current: null }));
    expect(text()).toBe("Model");
    expect(slider().disabled).toBe(true);
    expect(radios().some((r) => r.getAttribute("aria-checked") === "true")).toBe(false);
  });

  it("does not ask again on idle polls", async () => {
    await start(state(), false);
    const reads = host.modelReads;
    await flush(POLL_IDLE_MS * 3);
    expect(host.modelReads).toBe(reads);
    host.phaseNow = "working";
    host.change();
    await flush(200);
    expect(host.modelReads).toBe(reads + 1);
  });

  it("sends a drag once, on release, and nothing for the present level", async () => {
    await start();
    drag(1, 0, 1);
    await flush();
    expect(changes()).toEqual([{ what: "effort", id: "opus", effort: "medium" }]);
    expect(text()).toBe("Opus · Medium");
    drag(0, 1);
    await flush();
    expect(changes()).toHaveLength(1);
  });

  it("debounces keyboard steps and flushes one on close", async () => {
    await start();
    for (const v of [1, 0]) {
      press(slider(), "ArrowLeft");
      slide(v);
      fire(slider(), "change");
      await flush(EFFORT_DEBOUNCE_MS - 100);
    }
    expect(changes()).toEqual([]);
    await flush(100);
    expect(changes()).toEqual([{ what: "effort", id: "opus", effort: "low" }]);
    press(slider(), "ArrowRight");
    slide(2);
    chip().click();
    await flush();
    expect(changes()).toHaveLength(2);
    expect(changes()[1].effort).toBe("high");
  });

  it("drops a pending step when the agent becomes busy", async () => {
    await start();
    press(slider(), "ArrowLeft");
    slide(0);
    host.phaseNow = "working";
    host.change();
    await flush(EFFORT_DEBOUNCE_MS * 2);
    expect(changes()).toEqual([]);
    expect(slider().value).toBe("2");
  });

  it.each<[ModelOutcome, string]>([
    ["busy", "busy"],
    ["linked", "conversation between agents"],
    ["blocked", "terminal"],
    ["no-agent", "No agent"],
    ["failed", "could not be sent"],
  ])("puts the control back on %s and says why", async (outcome, reason) => {
    await start();
    host.modelOutcome = outcome;
    drag(0);
    await flush();
    expect(text()).toBe("Opus · High");
    expect(slider().value).toBe("2");
    expect(status()).toContain(reason);
  });

  it("holds the choice until the turn changes", async () => {
    await start(state({ agent: "codex" }));
    host.agentName = "codex";
    host.change();
    await flush(200);
    radio("sol").click();
    await flush();
    expect(changes()).toEqual([{ what: "model", id: "sol", effort: "high" }]);
    expect(text()).toBe("Sol · High");
    // The transcript still says what ran before.
    chip().click();
    chip().click();
    await flush();
    expect(text()).toBe("Sol · High");
    host.modelState = state({ agent: "codex", turn: "t2" });
    chip().click();
    chip().click();
    await flush();
    expect(text()).toBe("Opus · High");
  });

  it("keeps the choice when a read asked before it answers late", async () => {
    await start();
    let answer!: (s: ModelState) => void;
    host.modelReplies.push(new Promise((r) => (answer = r)));
    chip().click();
    chip().click();
    await flush();
    radio("sol").click();
    await flush();
    answer(state({ turn: "t2" }));
    await flush();
    expect(text()).toBe("Sol · High");
  });

  it("ignores replies out of order", async () => {
    await start(state(), false);
    let early!: (s: ModelState) => void;
    host.modelReplies.push(new Promise((r) => (early = r)));
    chip().click();
    chip().click();
    chip().click();
    await flush();
    early(state({ current: { id: "sol", label: "Sol", effort: "", source: "conversation" } }));
    await flush();
    expect(text()).toBe("Opus · High");
  });

  it("shows the kept level after a model change, the default where there is none", async () => {
    await start();
    radio("sol").click();
    await flush();
    // Claude's command carries no level; the chip still says one.
    expect(changes()).toEqual([{ what: "model", id: "sol", effort: "" }]);
    expect(text()).toBe("Sol · High");
    expect(slider().getAttribute("aria-valuetext")).toBe("High");
    radio("opus").click();
    await flush();
    expect(text()).toBe("Opus · High");
  });

  it("takes the new model's default when it lacks the level", async () => {
    await start(state({ agent: "codex" }, "medium"));
    radio("sol").click();
    await flush();
    expect(changes()).toEqual([{ what: "model", id: "sol", effort: "low" }]);
    expect(text()).toBe("Sol · Low");
  });

  it("shows the model's default as a level, and can still set it", async () => {
    await start(state({}, ""));
    expect(text()).toBe("Opus · Medium");
    expect([slider().value, slider().getAttribute("aria-valuetext")]).toEqual(["1", "Medium"]);
    // A right press is no choice.
    point("pointerdown", 2);
    point("pointerup", 2);
    await flush();
    expect(changes()).toEqual([]);
    point("pointerdown");
    point("pointerup");
    await flush();
    expect(changes()).toEqual([{ what: "effort", id: "opus", effort: "medium" }]);
  });

  describe("older versions", () => {
    const OLD = { ...OPUS, id: "old", label: "Opus 5", older: true };
    const older = (): HTMLButtonElement => $(".chat-model-pop__older");
    const shown = (): string[] => radios().filter((r) => !r.hidden).map((r) => r.textContent!);
    const list = (id = "opus"): ModelState =>
      state({ models: [OLD, OPUS, SOL], current: { id, label: id, effort: "high", source: "conversation" } });

    it("keeps them behind one row, last, that opens in place", async () => {
      await start(list());
      expect(older().textContent).toBe("Older versions (1)");
      expect([older().getAttribute("aria-expanded"), shown()]).toEqual(["false", ["Opus", "Sol"]]);
      // Arrows pass over what is folded.
      press(radio("sol"), "ArrowDown");
      expect(document.activeElement).toBe(radio("opus"));
      older().click();
      expect([older().getAttribute("aria-expanded"), shown()]).toEqual(["true", ["Opus", "Sol", "Opus 5"]]);
      expect(pop().hidden).toBe(false);
      press(radio("sol"), "ArrowDown");
      expect(document.activeElement).toBe(radio("old"));
      expect(changes()).toEqual([]);
    });

    it("starts open when the current model is one of them", async () => {
      await start(list("old"));
      expect(older().getAttribute("aria-expanded")).toBe("true");
      expect(document.activeElement).toBe(radio("old"));
      // And stays shut once shut.
      older().click();
      await flush(200);
      expect(older().getAttribute("aria-expanded")).toBe("false");
      expect(radios().filter((r) => r.tabIndex === 0 && !r.hidden)).toHaveLength(1);
    });

    it("has no row without them", async () => {
      await start();
      expect(view.element.querySelector(".chat-model-pop__older")).toBeNull();
    });
  });

  it("sends an unset-state drag once", async () => {
    await start(state({}, ""));
    drag(1, 2);
    await flush();
    expect(changes()).toEqual([{ what: "effort", id: "opus", effort: "high" }]);
  });

  it("puts the thumb back when the agent turns busy mid-drag", async () => {
    await start();
    point("pointerdown");
    slide(0);
    host.phaseNow = "working";
    host.change();
    await flush(200);
    expect(slider().value).toBe("2");
    point("pointerup");
    expect(changes()).toEqual([]);
  });

  it("sends a pending step when disposed, and forgets the reason once ready", async () => {
    await start();
    host.modelOutcome = "busy";
    drag(0);
    await flush();
    host.phaseNow = "working";
    host.change();
    await flush(200);
    host.phaseNow = "ready";
    host.change();
    await flush(200);
    expect(status()).toBe("");
    press(slider(), "ArrowLeft");
    slide(1);
    view.dispose();
    expect(changes().at(-1)?.effort).toBe("medium");
  });

  it("drops the hold for another conversation, not for a blink of the agent", async () => {
    await start();
    radio("sol").click();
    await flush();
    host.agentName = null;
    host.change();
    await flush(200);
    host.agentName = "claude";
    host.change();
    await flush(200);
    expect(text()).toBe("Sol · High");
    host.replies.push({ state: "ok", page: page([], { conv: "c2" }) });
    await flush(POLL_IDLE_MS);
    expect(text()).toBe("Opus · High");
  });

  it("disables the controls while the agent works, and says so", async () => {
    await start(state(), false);
    host.phaseNow = "working";
    host.change();
    await flush(200);
    chip().click();
    await flush();
    expect(pop().hidden).toBe(false);
    expect(radios().every((r) => r.disabled)).toBe(true);
    expect(slider().disabled).toBe(true);
    expect(status()).toContain("busy");
    expect(document.activeElement).toBe(pop());
  });

  it("keeps focus in the popover while a change is sent", async () => {
    await start();
    let done!: (o: ModelOutcome) => void;
    host.modelOutcome = new Promise((r) => (done = r));
    radio("sol").focus();
    radio("sol").click();
    await flush();
    expect(document.activeElement).toBe(pop());
    radio("haiku").click();
    expect(changes()).toHaveLength(1);
    done("sent");
    await flush();
    expect(document.activeElement).toBe(radio("sol"));
  });

  it("moves through the list with arrows without sending", async () => {
    await start();
    expect(document.activeElement).toBe(radio("opus"));
    press(radio("opus"), "ArrowDown");
    expect(document.activeElement).toBe(radio("sol"));
    press(radio("sol"), "End");
    expect(document.activeElement).toBe(radio("haiku"));
    expect(changes()).toEqual([]);
  });

  it("closes on Escape and gives the chip focus, keeping the key to itself", async () => {
    await start();
    const outside = vi.fn();
    window.addEventListener("keydown", outside);
    const e = press(radio("opus"), "Escape");
    window.removeEventListener("keydown", outside);
    expect(e.defaultPrevented).toBe(true);
    expect(outside).not.toHaveBeenCalled();
    expect(pop().hidden).toBe(true);
    expect(document.activeElement).toBe(chip());
  });

  it("stays open for a press or click inside, closes for one outside or on hide", async () => {
    await start();
    $(".chat-model-pop__note").click();
    fire($(".chat-model-pop__note"), "pointerdown");
    expect(paneClicks).toBe(0);
    expect(pop().hidden).toBe(false);
    fire($("textarea"), "pointerdown");
    expect(pop().hidden).toBe(true);
    chip().click();
    $("textarea").focus();
    expect(pop().hidden).toBe(true);
    chip().click();
    view.setShown(false);
    expect(pop().hidden).toBe(true);
  });
});

describe("model popover under the pointer", () => {
  const rect = (top: number, height: number): DOMRect => ({ top, height, bottom: top + height, left: 0, right: 300, width: 300, x: 0, y: top, toJSON: () => ({}) });
  afterEach(() => vi.restoreAllMocks());

  it("keeps the place it opened at when its height changes", async () => {
    let height = 322;
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this.classList.contains("chat")) return rect(0, 800);
      if (this.classList.contains("chat-model__chip")) return rect(760, 20);
      if (this.classList.contains("chat-model-pop")) return rect(this.style.top === "auto" ? 756 - height : parseFloat(this.style.top), height);
      return rect(0, 0);
    });
    await start();
    const at = pop().style.top;
    expect(at).toBe("434px");
    height = 278;
    view.setFontSize(13);
    expect(pop().style.top).not.toBe("");
    const pinned = pop().style.top;
    height = 400;
    host.change();
    await flush(POLL_IDLE_MS);
    expect(pop().style.top).toBe(pinned);
    expect(pop().style.bottom).toBe("auto");
  });

  it("refuses a click on a row that has just moved, not a later one", async () => {
    let y = 100;
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      return rect(this.dataset.id ? y : 0, 800);
    });
    await start();
    const click = (): void => void radio("sol").dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
    y = 144;
    view.setFontSize(13);
    click();
    expect(changes()).toEqual([]);
    await flush(300);
    click();
    await flush();
    expect(changes()).toHaveLength(1);
  });
});
