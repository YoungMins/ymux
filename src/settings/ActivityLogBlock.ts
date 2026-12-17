// Settings -> Activity & notifications -> the activity log block.

import { getLang, t } from "../i18n/i18n";
import { activityApi, describeError } from "../ipc/bridge";
import { askConfirm } from "../ui/Dialog";
import type { WorkspaceManager } from "../workspace/WorkspaceManager";
import type { ActivityConfig } from "../types";
import { clampInt, isRelativeReportDir, recentTurns } from "./activityModel";
import { button, checkbox, el, field, note, numberInput, setNote, textInput } from "./activityDom";

const RECENT_TURNS = 20;

export function buildActivity(
  manager: WorkspaceManager,
  goToSecurity: () => void,
  isDisposed: () => boolean,
): HTMLElement {
  const block = el("div", "act-block");
  block.appendChild(el("h4", "", t("settings.activity.logHeading")));

  const act: ActivityConfig = { ...manager.activityConfig };
  const commit = (): void => {
    act.language = getLang();
    // `digest_hour` is edited in the destinations block: never overwrite it
    // with this block's older copy.
    manager.setActivityConfig({ ...act, digest_hour: manager.activityConfig.digest_hour });
  };

  const enable = checkbox(act.enabled, t("settings.activity.logEnable"));
  enable.box.addEventListener("change", () => {
    act.enabled = enable.box.checked;
    commit();
  });
  const trackingWarn = el("div", "act-note act-note--warn");
  if (!manager.agentTracking) {
    trackingWarn.append(el("span", "", `${t("settings.activity.needTracking")} `));
    const go = button(t("settings.activity.openGeneral"));
    go.addEventListener("click", goToSecurity);
    trackingWarn.appendChild(go);
  } else {
    trackingWarn.hidden = true;
  }
  block.appendChild(
    field(
      t("settings.activity.logEnableLabel"),
      enable.wrap,
      note(t("settings.activity.logEnableHint")),
      trackingWarn,
    ),
  );

  const retention = numberInput(act.retention_days, 1, 365);
  retention.addEventListener("change", () => {
    act.retention_days = clampInt(retention.value, 1, 365, act.retention_days);
    retention.value = String(act.retention_days);
    commit();
  });
  block.appendChild(field(t("settings.activity.retention"), retention));

  const prompts = checkbox(act.record_prompts, t("settings.activity.recordPrompts"));
  prompts.box.addEventListener("change", () => {
    act.record_prompts = prompts.box.checked;
    commit();
  });
  block.appendChild(
    field(
      t("settings.activity.recordPromptsLabel"),
      prompts.wrap,
      note(t("settings.activity.recordPromptsWarn"), "warn"),
    ),
  );

  const reportDir = textInput(act.report_dir, ".ymux/report");
  const reportErr = note("", "error");
  reportDir.addEventListener("change", () => {
    const v = reportDir.value.trim();
    if (!isRelativeReportDir(v)) {
      setNote(reportErr, t("settings.activity.reportDirInvalid"), "error");
      return;
    }
    setNote(reportErr, "");
    act.report_dir = v === "" ? ".ymux/report" : v;
    reportDir.value = act.report_dir;
    commit();
  });
  block.appendChild(
    field(
      t("settings.activity.reportDir"),
      reportDir,
      note(t("settings.activity.reportDirHint")),
      reportErr,
    ),
  );

  const actions = el("div", "act-actions");
  const openBtn = button(t("settings.activity.openDir"));
  const clearBtn = button(t("settings.activity.clearLog"));
  const actionMsg = note("");
  openBtn.addEventListener("click", () => {
    activityApi.openDir().catch((e) => setNote(actionMsg, describeError(e), "error"));
  });
  clearBtn.addEventListener("click", async () => {
    if (!(await askConfirm(t("settings.activity.clearConfirm"), t("settings.activity.clearLog")))) {
      return;
    }
    try {
      const { files } = await activityApi.clear();
      setNote(actionMsg, t("settings.activity.cleared").replace("{n}", String(files)), "ok");
      void loadRecent();
    } catch (e) {
      setNote(actionMsg, describeError(e), "error");
    }
  });
  actions.append(openBtn, clearBtn);
  block.append(actions, actionMsg);

  // Recent turns.
  const recentHead = el("div", "act-subhead");
  recentHead.appendChild(el("span", "", t("settings.activity.recentHeading")));
  const refresh = button(t("settings.activity.refresh"));
  recentHead.appendChild(refresh);
  const list = el("ul", "act-turns");
  block.append(recentHead, list);

  const paneName = (id: string): string => {
    const title = manager.getPaneSpec(id)?.title;
    return title && title.trim() !== "" ? title : id.slice(0, 6);
  };
  async function loadRecent(): Promise<void> {
    try {
      const records = await activityApi.read(1000);
      if (isDisposed()) return;
      const turns = recentTurns(records, RECENT_TURNS);
      list.replaceChildren();
      if (turns.length === 0) {
        list.appendChild(el("li", "act-turns__empty", t("settings.activity.recentEmpty")));
        return;
      }
      for (const turn of turns) {
        const li = el("li", "act-turns__item");
        li.appendChild(el("span", "act-turns__time", new Date(turn.ts).toLocaleString()));
        const ws = manager.workspaceName(turn.ws) || String(turn.ws);
        li.appendChild(el("span", "act-turns__where", `${ws} › ${paneName(turn.pane)}`));
        li.appendChild(el("span", "act-turns__agent", turn.agent));
        li.appendChild(
          el("span", "act-turns__headline", turn.headline || t("settings.activity.noHeadline")),
        );
        list.appendChild(li);
      }
    } catch (e) {
      list.replaceChildren(el("li", "act-turns__empty", describeError(e)));
    }
  }
  refresh.addEventListener("click", () => void loadRecent());
  void loadRecent();
  return block;
}

