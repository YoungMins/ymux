// Settings -> "Security & automation": the switches that let ymux or an agent
// act for the user or send data off this computer, gathered in one place with
// a line on what each one does. Nothing here changes a default, a stored value
// or what a switch means: agent tracking is the same checkbox it was in
// General, the other cards describe a feature and open the section that owns it.

import { t } from "../i18n/i18n";
import { describeError, remoteApi } from "../ipc/bridge";
import { statusLine } from "../remote/remoteModel";
import { fill } from "../git/worktreeFlow";
import type { WorkspaceManager } from "../workspace/WorkspaceManager";
import type { SettingsSection } from "./types";
import { renderSelfTest } from "./selfTestView";

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

/// A card: title, one-line risk statement, then whatever the caller adds.
function card(title: string, risk: string): HTMLElement {
  const c = el("div", "settings-risk");
  c.append(el("h4", "", title), el("p", "", risk));
  return c;
}

function openButton(label: string, go: () => void): HTMLButtonElement {
  const b = el("button", "settings-btn", label);
  b.type = "button";
  b.addEventListener("click", go);
  return b;
}

export function renderSecuritySection(
  host: HTMLElement,
  manager: WorkspaceManager,
  goTo: (section: SettingsSection) => void,
): void {
  host.appendChild(el("h3", "", t("settings.section.security")));
  host.appendChild(el("p", "", t("settings.security.intro")));

  // Agent tracking: installs / removes ymux's Claude Code hooks. That writes
  // another tool's settings file, so the checkbox only settles once the write
  // succeeded; a failure (e.g. unparseable settings.json) reverts it and says why.
  const tracking = card(t("settings.security.trackingTitle"), t("settings.security.trackingRisk"));
  const row = el("div", "settings-row");
  row.appendChild(el("div", "settings-row__label", t("settings.general.agentTracking")));
  const toggle = el("input");
  toggle.type = "checkbox";
  toggle.checked = manager.agentTracking;
  const error = el("div", "settings-row__hint settings-row__hint--error");
  const note = el("div", "settings-row__hint");
  toggle.addEventListener("change", () => {
    const want = toggle.checked;
    toggle.disabled = true;
    error.textContent = "";
    note.textContent = "";
    manager
      .setAgentTracking(want)
      .then((issues) => {
        // Non-fatal: the setting flipped, but some other account's folder
        // could not be updated.
        if (issues.length > 0) {
          const dirs = issues.map((i) => i.dir).join(", ");
          note.textContent = `${t("settings.general.agentTrackingPartial")} ${dirs}`;
        }
      })
      .catch((e) => {
        toggle.checked = !want;
        error.textContent = `${t("settings.general.agentTrackingFailed")} ${describeError(e)}`;
      })
      .finally(() => {
        toggle.disabled = false;
      });
  });
  row.append(toggle, error, note);
  tracking.append(row, renderSelfTest());
  host.appendChild(tracking);

  // Remote server: the link state is the page's own `remote_status`.
  const remote = card(t("settings.section.remote"), t("settings.security.remoteRisk"));
  const remoteState = el("p", "settings-risk__state", "…");
  void remoteApi
    .status()
    .then((s) => {
      const line = statusLine(s);
      remoteState.textContent = `${t(`settings.remote.${line.key}`)}${line.detail ? ` ${line.detail}` : ""}`;
    })
    .catch(() => {
      remoteState.textContent = t("settings.remote.state.unavailable");
    });
  remote.append(remoteState, openButton(t("settings.security.open"), () => goTo("remote")));
  host.appendChild(remote);

  const activity = card(t("settings.section.activity"), t("settings.security.activityRisk"));
  activity.appendChild(
    el(
      "p",
      "settings-risk__state",
      `${t(manager.activityConfig.enabled ? "settings.security.stateOn" : "settings.security.stateOff")} · ${fill(
        t("settings.security.webhooks"),
        { count: String(manager.webhookDestinations.length) },
      )}`,
    ),
  );
  activity.appendChild(openButton(t("settings.security.open"), () => goTo("activity")));
  host.appendChild(activity);

  host.appendChild(card(t("settings.security.bypassTitle"), t("settings.security.bypassRisk")));
  host.appendChild(card(t("settings.security.autoTitle"), t("settings.security.autoRisk")));
}
