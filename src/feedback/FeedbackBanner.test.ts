// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  localDayNumber,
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
    expect(d.openStore).toHaveBeenCalledTimes(1);
    expect(d.done).toHaveBeenCalledTimes(1);
    expect(rate.textContent).toContain("opened");
    expect(document.body.contains(b)).toBe(true);
    star.click();
    expect(d.openStar).toHaveBeenCalledTimes(1);
    expect(d.done).toHaveBeenCalledTimes(1);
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

  it("an open failure does not throw", async () => {
    const d = deps({ openStore: vi.fn().mockRejectedValue(new Error("x")) });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const b = renderFeedbackBanner(document.body, "store", d);
    buttons(b)[0].click();
    await Promise.resolve();
    await Promise.resolve();
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });
});

describe("mountFeedbackBanner", () => {
  it("checks at boot and again after the delay, showing what the backend says", async () => {
    vi.useFakeTimers();
    const check = vi
      .fn()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce("github");
    mountFeedbackBanner(document.body, deps({ check }), 1000);
    await vi.advanceTimersByTimeAsync(0);
    expect(document.querySelector(".feedback-banner")).toBeNull();
    await vi.advanceTimersByTimeAsync(1000);
    expect(check).toHaveBeenCalledTimes(2);
    expect(document.querySelector(".feedback-banner")).not.toBeNull();
    vi.useRealTimers();
  });

  it("ignores an unknown answer", async () => {
    const check = vi.fn().mockResolvedValue("weird");
    mountFeedbackBanner(document.body, deps({ check }), 10_000_000);
    await Promise.resolve();
    await Promise.resolve();
    expect(document.querySelector(".feedback-banner")).toBeNull();
  });
});

describe("helpers", () => {
  it("localDayNumber follows the local calendar, not UTC", () => {
    const a = new Date(2026, 11, 18, 0, 5);
    const b = new Date(2026, 11, 18, 23, 55);
    const c = new Date(2026, 11, 19, 0, 5);
    expect(localDayNumber(a)).toBe(localDayNumber(b));
    expect(localDayNumber(c)).toBe(localDayNumber(a) + 1);
  });

  it("has every feedback string in all 13 languages", () => {
    expect(translationGaps("feedback.")).toEqual([]);
    expect(translationGaps("settings.general.rateStore")).toEqual([]);
  });
});
