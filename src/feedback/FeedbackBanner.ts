// The feedback banner: a small, non-modal invitation to rate yMux in the
// Microsoft Store (Store build) and/or star it on GitHub (every build). The
// backend decides when (`feedback_prompt_check`) and records the ask; this
// file only draws it. We only open a page: nothing here says a review or a
// star was given.

import { api } from "../ipc/bridge";
import { t, onLangChange } from "../i18n/i18n";
import { STAR_URL } from "../workspace/starLink";

export type FeedbackVariant = "store" | "github";

/** The calls the banner makes; the real ones are on `api`. */
export interface FeedbackDeps {
  check(visible: boolean): Promise<string | null>;
  done(): Promise<void>;
  openStore(): Promise<void>;
  openStar(): Promise<void>;
}

export const realFeedbackDeps: FeedbackDeps = {
  check: (v) => api.feedbackPromptCheck(v),
  done: () => api.feedbackPromptDone(),
  openStore: () => api.openStoreReview(),
  openStar: () => api.openUrl(STAR_URL),
};

/** Not in the first minutes after launch: the second check, after this. */
export const FIRST_ASK_DELAY_MS = 5 * 60 * 1000 + 2000;

export function renderFeedbackBanner(
  host: HTMLElement,
  variant: FeedbackVariant,
  deps: FeedbackDeps,
): HTMLElement {
  host.querySelectorAll(".feedback-banner").forEach((n) => n.remove());

  const banner = document.createElement("div");
  banner.className = "feedback-banner";
  banner.setAttribute("role", "status");
  // A click on the banner must not take focus from a terminal.
  banner.addEventListener("mousedown", (e) => e.preventDefault());

  const text = document.createElement("div");
  text.className = "feedback-banner__text";
  banner.appendChild(text);

  const actions = document.createElement("div");
  actions.className = "feedback-banner__actions";
  banner.appendChild(actions);

  const refreshers: Array<() => void> = [];
  const button = (cls: string, key: string, onClick: () => void): HTMLButtonElement => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = cls;
    b.addEventListener("click", onClick);
    refreshers.push(() => {
      const opened = b.dataset.opened === "1";
      b.textContent = opened ? `${t(key)} (${t("feedback.opened")})` : t(key);
    });
    return b;
  };

  const remove = () => banner.remove();
  // Rate or star counts as done once its page really opened; a failure
  // leaves the button usable. The banner stays up so the other one can be
  // opened too.
  let finished = false;
  const open = async (b: HTMLButtonElement, opener: () => Promise<void>) => {
    if (b.disabled) return;
    b.disabled = true;
    try {
      await opener();
    } catch (e) {
      console.warn("feedback open failed:", e);
      b.disabled = false;
      return;
    }
    b.disabled = false;
    b.dataset.opened = "1";
    b.setAttribute("aria-pressed", "true");
    b.classList.add("feedback-banner__btn--opened");
    refreshers.forEach((r) => r());
    if (!finished) {
      try {
        await deps.done();
        finished = true;
      } catch (e) {
        console.warn("feedback done failed:", e);
      }
    }
  };
  if (variant === "store") {
    const rate = button("feedback-banner__btn", "feedback.rate", () =>
      void open(rate, () => deps.openStore()),
    );
    actions.appendChild(rate);
  }
  const star = button("feedback-banner__btn", "feedback.star", () =>
    void open(star, () => deps.openStar()),
  );
  actions.appendChild(star);
  actions.appendChild(button("feedback-banner__link", "feedback.later", remove));
  actions.appendChild(
    button("feedback-banner__link", "feedback.never", () => {
      void deps.done().catch((e) => console.warn("feedback done failed:", e));
      remove();
    }),
  );

  const close = document.createElement("button");
  close.type = "button";
  close.className = "feedback-banner__close";
  close.textContent = "×";
  close.addEventListener("click", remove);
  banner.appendChild(close);

  const refreshAll = () => {
    text.textContent = t(variant === "store" ? "feedback.textStore" : "feedback.textGithub");
    close.title = t("feedback.close");
    close.setAttribute("aria-label", t("feedback.close"));
    refreshers.forEach((r) => r());
  };
  refreshAll();
  const cleanup = onLangChange(refreshAll);
  const origRemove = banner.remove.bind(banner);
  banner.remove = () => {
    cleanup();
    origRemove();
  };

  host.appendChild(banner);
  return banner;
}

/** At most one check per this long, whatever triggers it. */
export const MIN_CHECK_GAP_MS = 30 * 1000;
/** ymux often runs for days in the tray: look again about hourly. */
export const RECHECK_MS = 60 * 60 * 1000;

/**
 * Boot wiring. The backend decides and counts days; the page only asks: at
 * boot, once after the first minutes, hourly, and when the window comes back
 * (focus / visibility). A hidden window is reported as such, so it counts no
 * day and gets no banner. Returns a dispose function. Never throws.
 */
export function mountFeedbackBanner(
  host: HTMLElement,
  deps: FeedbackDeps = realFeedbackDeps,
  delayMs: number = FIRST_ASK_DELAY_MS,
  recheckMs: number = RECHECK_MS,
): () => void {
  let busy = false;
  let last = Number.NEGATIVE_INFINITY;
  const run = async (force = false) => {
    if (busy || host.querySelector(".feedback-banner")) return;
    const now = Date.now();
    if (!force && now - last < MIN_CHECK_GAP_MS) return;
    busy = true;
    last = now;
    try {
      const v = await deps.check(document.visibilityState === "visible");
      if (v === "store" || v === "github") renderFeedbackBanner(host, v, deps);
    } catch (e) {
      console.warn("feedback check failed:", e);
    } finally {
      busy = false;
    }
  };
  const onVisible = () => {
    if (document.visibilityState === "visible") void run();
  };
  const onFocus = () => void run();
  void run(true);
  const first = setTimeout(() => void run(true), delayMs);
  const every = setInterval(() => void run(true), recheckMs);
  document.addEventListener("visibilitychange", onVisible);
  window.addEventListener("focus", onFocus);
  return () => {
    clearTimeout(first);
    clearInterval(every);
    document.removeEventListener("visibilitychange", onVisible);
    window.removeEventListener("focus", onFocus);
  };
}