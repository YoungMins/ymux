// Settings -> Activity & notifications -> the turn-summary provider block.

import { t } from "../i18n/i18n";
import { describeError, summarizerApi } from "../ipc/bridge";
import type { WorkspaceManager } from "../workspace/WorkspaceManager";
import type { SummarizerConfig } from "../types";
import { clampInt, endpointOnProviderChange } from "./activityModel";
import { button, checkbox, el, field, note, numberInput, secretInput, select, setNote, textInput } from "./activityDom";

export function buildSummarizer(manager: WorkspaceManager): HTMLElement {
  const block = el("div", "act-block");
  block.appendChild(el("h4", "", t("settings.activity.sumHeading")));
  block.appendChild(note(t("settings.activity.sumHint")));

  const sum: SummarizerConfig = { ...manager.summarizerConfig };
  const commit = (): void => manager.setSummarizerConfig({ ...sum });

  const providerSel = select(
    [
      { value: "rule", label: t("settings.activity.providerRule") },
      { value: "ollama", label: t("settings.activity.providerOllama") },
      { value: "openai", label: t("settings.activity.providerOpenai") },
    ],
    sum.provider,
  );
  block.appendChild(field(t("settings.activity.provider"), providerSel));

  const body = el("div");
  block.appendChild(body);

  const buildBody = (): void => {
    body.replaceChildren();
    if (sum.provider === "rule") return;

    const endpoint = textInput(sum.endpoint);
    endpoint.addEventListener("change", () => {
      sum.endpoint = endpoint.value.trim();
      commit();
    });
    body.appendChild(field(t("settings.activity.endpoint"), endpoint));

    const remote = checkbox(sum.allow_remote, t("settings.activity.allowRemote"));
    const remoteWarn = note(t("settings.activity.allowRemoteWarn"), "warn");
    remoteWarn.hidden = !sum.allow_remote;
    remote.box.addEventListener("change", () => {
      sum.allow_remote = remote.box.checked;
      remoteWarn.hidden = !sum.allow_remote;
      commit();
    });
    body.appendChild(field("", remote.wrap, remoteWarn));

    // Model: free text with the loaded list as suggestions.
    const model = textInput(sum.model, t("settings.activity.modelPlaceholder"));
    const listId = `act-models-${Math.random().toString(36).slice(2, 8)}`;
    const datalist = el("datalist");
    datalist.id = listId;
    model.setAttribute("list", listId);
    model.addEventListener("change", () => {
      sum.model = model.value.trim();
      commit();
    });
    const load = button(t("settings.activity.loadModels"));
    const modelMsg = note("");
    load.addEventListener("click", async () => {
      load.disabled = true;
      setNote(modelMsg, "");
      try {
        await manager.flushPendingSave();
        const names = await summarizerApi.listModels();
        datalist.replaceChildren(
          ...names.map((n) => {
            const o = el("option");
            o.value = n;
            return o;
          }),
        );
        setNote(
          modelMsg,
          t("settings.activity.modelsLoaded").replace("{n}", String(names.length)),
          names.length > 0 ? "ok" : "warn",
        );
      } catch (e) {
        setNote(modelMsg, `${t("settings.activity.modelsFailed")} ${describeError(e)}`, "error");
      } finally {
        load.disabled = false;
      }
    });
    const modelRow = el("div", "act-inline");
    modelRow.append(model, load, datalist);
    body.appendChild(field(t("settings.activity.model"), modelRow, modelMsg));

    if (sum.provider === "openai") {
      const key = secretInput(t("settings.activity.apiKeyPlaceholder"));
      const keySave = button(t("settings.activity.save"));
      const keyState = note("");
      keySave.addEventListener("click", async () => {
        keySave.disabled = true;
        try {
          const value = key.value;
          await summarizerApi.setApiKey(value);
          key.value = "";
          setNote(
            keyState,
            value === "" ? t("settings.activity.cleared1") : t("settings.activity.isSet"),
            value === "" ? "" : "ok",
          );
        } catch (e) {
          setNote(keyState, describeError(e), "error");
        } finally {
          keySave.disabled = false;
        }
      });
      const keyRow = el("div", "act-inline");
      keyRow.append(key, keySave);
      body.appendChild(
        field(
          t("settings.activity.apiKey"),
          keyRow,
          keyState,
          note(t("settings.activity.apiKeyHint")),
        ),
      );
    }

    const timeout = numberInput(sum.timeout_secs, 1, 300);
    timeout.addEventListener("change", () => {
      sum.timeout_secs = clampInt(timeout.value, 1, 300, sum.timeout_secs);
      timeout.value = String(sum.timeout_secs);
      commit();
    });
    body.appendChild(field(t("settings.activity.timeout"), timeout));

    const testBtn = button(t("settings.activity.sumTest"));
    const testMsg = note("");
    const testOut = el("pre", "act-pre");
    testOut.hidden = true;
    testBtn.addEventListener("click", async () => {
      testBtn.disabled = true;
      testOut.hidden = true;
      setNote(testMsg, t("settings.activity.testing"));
      try {
        await manager.flushPendingSave();
        const r = await summarizerApi.test();
        setNote(
          testMsg,
          r.used_llm ? t("settings.activity.testOk") : t("settings.activity.testFallback"),
          r.used_llm ? "ok" : "warn",
        );
        testOut.textContent = r.text;
        testOut.hidden = false;
      } catch (e) {
        setNote(testMsg, describeError(e), "error");
      } finally {
        testBtn.disabled = false;
      }
    });
    body.appendChild(field("", testBtn, testMsg, testOut));
  };

  providerSel.addEventListener("change", () => {
    const next = providerSel.value;
    sum.endpoint = endpointOnProviderChange(sum.provider, sum.endpoint, next);
    sum.provider = next;
    commit();
    buildBody();
  });
  buildBody();
  return block;
}

