// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  mountFeedbackBanner,
  renderFeedbackBanner,
  type FeedbackDeps,
} from "./FeedbackBanner";
import { translationGaps } from "../i18n/i18n";

function deps(over: Partial<FeedbackDeps> = {}): FeedbackDeps {
  return {
    check: vi.fn().mockResolvedValue(null),
    done: vi.fn().mockResolvedValue(undefined),
    openStore: vi.fn().mockResolvedValue(undefined),
    openStar: vi.fn().mockResolvedValue(undefined),
    ...over,
  };
}

const flush = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
};
const buttons = (b: HTMLElement) => Array.from(b.querySelectorAll("button"));

beforeEach(() => {
  document.body.innerHTML = "";
});

describe("feedback banner", () => {
  it("github variant has Star only, no Store button or wording", () => {
    const b = renderFeedbackBanner(document.body, "github", deps());
    const labels = buttons(b).map((x) => x.textContent);
    expect(labels).toContain("Star on GitHub");
    expect(labels.some((l) => /Store/.test(l ?? ""))).toBe(false);
    expect(b.textContent).not.toMatch(/Store/);
  });

  it("store variant has Rate and Star, Later, Don't ask again, close", () => {
    const b = renderFeedbackBanner(document.body, "store", deps());
    const labels = buttons(b).map((x) => x.textContent);
    expect(labels).toEqual([
      "Rate in the Store",
      "Star on GitHub",
      "Later",
      "Don't ask again",
      "×",
    ]);
  });

  it("Rate opens the store, marks opened, keeps the banner, counts as done once", async () => {
    const d = deps();
    const b = renderFeedbackBanner(document.body, "store", d);
    const [rate, star] = buttons(b);
    rate.click();
    await flush();
    expect(d.openStore).toHaveBeenCalledTimes(1);
    expect(d.done).toHaveBeenCalledTimes(1);
    expect(rate.textContent).toContain("opened");
    expect(document.body.contains(b)).toBe(true);
    star.click();
    await flush();
    expect(d.openStar).toHaveBeenCalledTimes(1);
    expect(d.done).toHaveBeenCalledTimes(1);
  });

  it("a failed open is not done and the button stays usable", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const open = vi
      .fn()
      .mockRejectedValueOnce(new Error("x"))
      .mockResolvedValueOnce(undefined);
    const d = deps({ openStore: open });
    const b = renderFeedbackBanner(document.body, "store", d);
    const rate = buttons(b)[0];
    rate.click();
    await flush();
    expect(d.done).not.toHaveBeenCalled();
    expect(rate.disabled).toBe(false);
    expect(rate.textContent).not.toContain("opened");
    rate.click();
    await flush();
    expect(d.done).toHaveBeenCalledTimes(1);
    expect(rate.textContent).toContain("opened");
    warn.mockRestore();
  });
  it("Later and close remove the banner without recording done", () => {
    const d = deps();
    let b = renderFeedbackBanner(document.body, "github", d);
    buttons(b).find((x) => x.textContent === "Later")!.click();
    expect(document.body.contains(b)).toBe(false);
    b = renderFeedbackBanner(document.body, "github", d);
    b.querySelector<HTMLButtonElement>(".feedback-banner__close")!.click();
    expect(document.body.contains(b)).toBe(false);
    expect(d.done).not.toHaveBeenCalled();
  });

  it("Don't ask again records done and removes the banner", () => {
    const d = deps();
    const b = renderFeedbackBanner(document.body, "store", d);
    buttons(b).find((x) => x.textContent === "Don't ask again")!.click();
    expect(d.done).toHaveBeenCalledTimes(1);
    expect(document.body.contains(b)).toBe(false);
  });

  it("a mouse press does not take focus", () => {
    const b = renderFeedbackBanner(document.body, "github", deps());
    const ev = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
    buttons(b)[0].dispatchEvent(ev);
    expect(ev.defaultPrevented).toBe(true);
  });


});

describe("mountFeedbackBanner", () => {
  const setVisibility = (v: "visible" | "hidden") =>
    Object.defineProperty(document, "visibilityState", { value: v, configurable: true });

  beforeEach(() => {
    vi.useFakeTimers();
    setVisibility("visible");
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("checks at boot and after the delay, reporting visibility, and shows the answer", async () => {
    const check = vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce("github");
    const dispose = mountFeedbackBanner(document.body, deps({ check }), 1000, 10_000_000);
    await vi.advanceTimersByTimeAsync(0);
    expect(check).toHaveBeenCalledWith(true);
    expect(document.querySelector(".feedback-banner")).toBeNull();
    await vi.advanceTimersByTimeAsync(1000);
    expect(check).toHaveBeenCalledTimes(2);
    expect(document.querySelector(".feedback-banner")).not.toBeNull();
    dispose();
  });

  it("re-checks hourly while running, and stops after dispose", async () => {
    const check = vi.fn().mockResolvedValue(null);
    const dispose = mountFeedbackBanner(document.body, deps({ check }), 10_000_000, 3_600_000);
    await vi.advanceTimersByTimeAsync(0);
    expect(check).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(check).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(check).toHaveBeenCalledTimes(3);
    dispose();
    await vi.advanceTimersByTimeAsync(10_000_000);
    expect(check).toHaveBeenCalledTimes(3);
  });

  it("checks when the window comes back, at most every 30 s, and says when hidden", async () => {
    const check = vi.fn().mockResolvedValue(null);
    const dispose = mountFeedbackBanner(document.body, deps({ check }), 10_000_000, 10_000_000);
    await vi.advanceTimersByTimeAsync(0);
    window.dispatchEvent(new Event("focus"));
    await vi.advanceTimersByTimeAsync(0);
    expect(check).toHaveBeenCalledTimes(1); // inside the gap
    await vi.advanceTimersByTimeAsync(31_000);
    window.dispatchEvent(new Event("focus"));
    await vi.advanceTimersByTimeAsync(0);
    expect(check).toHaveBeenCalledTimes(2);
    // Going hidden triggers nothing; a forced check while hidden says so.
    setVisibility("hidden");
    await vi.advanceTimersByTimeAsync(31_000);
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(0);
    expect(check).toHaveBeenCalledTimes(2);
    dispose();
  });

  it("ignores an unknown answer", async () => {
    const check = vi.fn().mockResolvedValue("weird");
    const dispose = mountFeedbackBanner(document.body, deps({ check }), 10_000_000, 10_000_000);
    await vi.advanceTimersByTimeAsync(0);
    expect(document.querySelector(".feedback-banner")).toBeNull();
    dispose();
  });
});
describe("helpers", () => {
  it("has every feedback string in all 13 languages", () => {
    expect(translationGaps("feedback.")).toEqual([]);
    expect(translationGaps("settings.general.rateStore")).toEqual([]);
  });
});
