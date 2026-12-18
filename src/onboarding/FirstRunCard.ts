// The first-run card: a small, non-modal card with three optional steps. It is
// offered once, to a profile that is still new (backend flag + `firstRunDue`),
// and can be reopened from the palette and Settings -> About. Steps tick off
// from real state. Nothing here starts an agent, installs hooks or changes a
// setting except through the click on that step's own button.

import { panelList } from "../canvas/panels";
import { fill } from "../git/worktreeFlow";
import { describeError } from "../ipc/bridge";
import { onLangChange, t } from "../i18n/i18n";
import { iconSvg } from "../ui/icons";
import {
  newPanelItemLabel,
  newPanelItemsFor,
  newPanelItemTitle,
  runNewPanelItem,
  scanAgents,
} from "../workspace/newPanel";
import type { NewPanelItem } from "../workspace/newPanelModel";
import type { WorkspaceManager } from "../workspace/WorkspaceManager";
import { firstRunDue, firstRunSteps, type FirstRunStepId } from "./onboardModel";
import "./onboarding.css";

let reopen: (() => void) | null = null;

/// Show the card again (palette, Settings -> About). A no-op before mount.
export function showFirstRun(): void {
  reopen?.();
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, parent?: HTMLElement): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  parent?.appendChild(e);
  return e;
}

export function mountFirstRunCard(manager: WorkspaceManager): void {
  const nonManager = (): { workspaceCount: number; panelCount: number } => {
    const mgr = manager.managerWorkspaceId();
    const list = manager.workspaces.filter((w) => w.id !== mgr);
    return { workspaceCount: list.length, panelCount: list.reduce((n, w) => n + panelList(w).length, 0) };
  };

  let card: HTMLElement | null = null;
  let lastKey = "";
  let trackingError = "";
  let trackingNote = "";
  let trackingBusy = false;
  let startItem: NewPanelItem | null = null;
  let token = 0;

  const state = (): { agentRunning: boolean; trackingOn: boolean; linkCount: number } => ({
    agentRunning: Object.values(manager.agents).some((p) => p.lead !== null),
    trackingOn: manager.agentTracking,
    linkCount: manager.workspaces.reduce((n, w) => n + (w.links?.length ?? 0), 0),
  });

  function close(): void {
    token++;
    card?.remove();
    card = null;
    lastKey = "";
  }

  function dismiss(): void {
    manager.setFirstRunDismissed(true);
    close();
  }

  function open(): void {
    if (card) return;
    card = el("div", "first-run");
    card.setAttribute("role", "region");
    document.body.appendChild(card);
    // Find what step 1 starts: the first detected agent, else a plain terminal.
    const mine = ++token;
    void Promise.all([scanAgents(), manager.refreshShells()]).then(([agents]) => {
      if (mine !== token) return;
      const items = newPanelItemsFor(manager, agents);
      startItem = items.find((i) => i.type === "agent") ?? items.find((i) => i.type === "terminal") ?? null;
      lastKey = "";
      render();
    });
    render();
  }

  function stepRow(list: HTMLElement, id: FirstRunStepId, done: boolean): HTMLElement {
    const li = el("li", done ? "first-run__step first-run__step--done" : "first-run__step", list);
    const mark = el("span", "first-run__mark", li);
    if (done) mark.innerHTML = iconSvg("check", 12);
    mark.setAttribute("aria-hidden", "true");
    const body = el("div", "first-run__body", li);
    const title = el("div", "first-run__step-title", body);
    title.textContent = t(`onboard.${id}`);
    el("span", "sr-only", title).textContent = ` (${done ? t("onboard.done") : t("onboard.todo")})`;
    return body;
  }

  function render(): void {
    if (!card) return;
    const steps = firstRunSteps(state());
    // Everything done: remember it now, the card stays until the user closes it.
    if (steps.every((s) => s.done) && !manager.firstRunDismissed) manager.setFirstRunDismissed(true);
    const key = JSON.stringify([steps, startItem?.id ?? "", trackingError, trackingNote, trackingBusy]);
    if (key === lastKey) return;
    lastKey = key;
    card.setAttribute("aria-label", t("onboard.title"));
    card.replaceChildren();

    const head = el("div", "first-run__head", card);
    el("div", "first-run__title", head).textContent = t("onboard.title");
    const x = el("button", "btn btn--icon", head);
    x.type = "button";
    x.innerHTML = iconSvg("close", 12);
    x.title = t("onboard.dismiss");
    x.setAttribute("aria-label", t("onboard.dismiss"));
    x.addEventListener("click", dismiss);
    el("div", "first-run__intro", card).textContent = t("onboard.intro");

    const list = el("ol", "first-run__steps", card);
    for (const s of steps) {
      const body = stepRow(list, s.id, s.done);
      if (s.done) continue;
      if (s.id === "agent") {
        el("div", "first-run__hint", body).textContent = t("onboard.agentHint");
        if (startItem) {
          const item = startItem;
          const b = el("button", "btn btn--sm btn--ghost", body);
          b.type = "button";
          b.textContent =
            item.type === "agent"
              ? fill(t("onboard.startAgent"), { name: newPanelItemLabel(item) })
              : t("onboard.openTerminal");
          const tip = newPanelItemTitle(item);
          if (tip) b.title = tip;
          b.addEventListener("click", () => {
            const r = b.getBoundingClientRect();
            runNewPanelItem(manager, item, { x: r.left, y: r.top });
          });
        }
      } else if (s.id === "tracking") {
        el("div", "first-run__hint", body).textContent = t("settings.security.trackingRisk");
        el("div", "first-run__hint", body).textContent = t("onboard.trackingHint");
        const b = el("button", "btn btn--sm btn--ghost", body);
        b.type = "button";
        b.textContent = t("onboard.turnOn");
        b.disabled = trackingBusy;
        b.addEventListener("click", () => {
          trackingBusy = true;
          trackingError = "";
          trackingNote = "";
          render();
          // The same call as the Settings toggle: hooks are written first, the
          // setting flips only when that worked.
          manager
            .setAgentTracking(true)
            .then((issues) => {
              // Non-fatal, as in Settings: tracking is on, but some account folder could not be updated.
              if (issues.length > 0) {
                trackingNote = `${t("settings.general.agentTrackingPartial")} ${issues.map((i) => i.dir).join(", ")}`;
              }
            })
            .catch((e) => {
              trackingError = `${t("settings.general.agentTrackingFailed")} ${describeError(e)}`;
            })
            .finally(() => {
              trackingBusy = false;
              render();
            });
        });
        if (trackingError) el("div", "first-run__error", body).textContent = trackingError;
        if (trackingNote) el("div", "first-run__hint", body).textContent = trackingNote;
      } else {
        el("div", "first-run__hint", body).textContent = fill(t("onboard.linkHint"), {
          linkTo: t("links.linkTo"),
        });
      }
    }
  }

  manager.onTreeChange(render);
  manager.onLinksChange(render);
  onLangChange(() => {
    lastKey = "";
    render();
  });
  reopen = open;

  if (firstRunDue({ dismissed: manager.firstRunDismissed, ...nonManager() })) open();
  // Past the starting point: never offer it again, even after a later trim.
  else if (!manager.firstRunDismissed) manager.setFirstRunDismissed(true);
}
