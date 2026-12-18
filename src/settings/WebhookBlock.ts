// Settings -> Activity & notifications -> the webhook destination list.
//
//  - URL / HMAC secret / API key inputs are write-only. Nothing here ever
//    reads a secret back; the backend only reports "set" and a scheme+host hint.
//  - `webhook_set_secret`, `webhook_test` and `webhook_preview` look the
//    destination up in the SAVED config, so every one of them first commits the
//    local copy and awaits `flushPendingSave()`.

import { getLang, t } from "../i18n/i18n";
import { describeError, webhookApi } from "../ipc/bridge";
import { askConfirm } from "../ui/Dialog";
import type { WorkspaceManager } from "../workspace/WorkspaceManager";
import type { WebhookDestination } from "../types";
import {
  ATTACH_LIMITS,
  ATTACH_GROUPS,
  DEFAULT_DIGEST_HOUR,
  WEBHOOK_EVENTS,
  WEBHOOK_FORMATS,
  clampInt,
  groupEnabled,
  newDestination,
  setGroup,
} from "./activityModel";
import { button, checkbox, el, field, note, numberInput, secretInput, select, setNote, textInput } from "./activityDom";
import { paintStatus, showPreview } from "./webhookView";

export function buildDestinations(
  manager: WorkspaceManager,
  statusEls: Map<string, HTMLElement>,
  poll: () => Promise<void>,
  isDisposed: () => boolean,
): HTMLElement {
  const block = el("div", "act-block");
  block.appendChild(el("h4", "", t("settings.activity.destHeading")));
  block.appendChild(note(t("settings.activity.destHint")));

  const dests: WebhookDestination[] = manager.webhookDestinations.map((d) => ({
    ...d,
    events: [...d.events],
    attach_types: [...d.attach_types],
  }));
  const commit = (): void =>
    manager.setWebhookDestinations(
      dests.map((d) => ({ ...d, events: [...d.events], attach_types: [...d.attach_types] })),
    );
  // Secrets, tests and previews act on the saved config: save first.
  const saved = async (): Promise<void> => {
    commit();
    await manager.flushPendingSave();
  };

  const cards = el("div");
  block.appendChild(cards);

  // Daily digest: one hour for every destination that has it on, and a
  // clearly labelled test send.
  const digestBox = el("div", "act-card");
  const hourSel = select(
    Array.from({ length: 24 }, (_, h) => ({
      value: String(h),
      label: `${String(h).padStart(2, "0")}:00`,
    })),
    String(manager.activityConfig.digest_hour ?? DEFAULT_DIGEST_HOUR),
  );
  hourSel.addEventListener("change", () => {
    manager.setActivityConfig({
      ...manager.activityConfig,
      digest_hour: clampInt(hourSel.value, 0, 23, DEFAULT_DIGEST_HOUR),
      language: getLang(),
    });
  });
  digestBox.appendChild(field(t("settings.activity.digestHour"), hourSel));
  const digestBtn = button(t("settings.activity.digestSendNow"));
  const digestMsg = note("");
  digestBtn.addEventListener("click", async () => {
    digestBtn.disabled = true;
    setNote(digestMsg, t("settings.activity.testing"));
    try {
      await saved();
      const r = await webhookApi.sendDigestTest();
      if (r.destinations === 0) {
        setNote(digestMsg, t("settings.activity.digestNoDest"), "warn");
      } else {
        const queued = t("settings.activity.digestQueued").replace("{n}", String(r.destinations));
        setNote(
          digestMsg,
          r.empty ? `${queued} ${t("settings.activity.digestEmptyToday")}` : queued,
          r.empty ? "warn" : "ok",
        );
      }
    } catch (e) {
      setNote(digestMsg, describeError(e), "error");
    } finally {
      digestBtn.disabled = false;
    }
  });
  digestBox.append(
    field("", digestBtn, note(t("settings.activity.digestSendNowHint")), digestMsg),
  );

  const rebuild = (): void => {
    statusEls.clear();
    cards.replaceChildren();
    if (dests.length === 0) cards.appendChild(note(t("settings.activity.destEmpty")));
    for (const d of dests) cards.appendChild(renderCard(d));
    void poll();
  };

  const renderCard = (d: WebhookDestination): HTMLElement => {
    const card = el("div", "act-card");
    const repaint = (): void => card.replaceWith(renderCard(d));

    // Head: enabled, name, delete.
    const head = el("div", "act-card__head");
    const enabled = el("input");
    enabled.type = "checkbox";
    enabled.checked = d.enabled;
    enabled.title = t("settings.activity.enabled");
    enabled.setAttribute("aria-label", t("settings.activity.enabled"));
    enabled.addEventListener("change", () => {
      d.enabled = enabled.checked;
      commit();
    });
    const name = textInput(d.name, t("settings.activity.destDefaultName"));
    name.setAttribute("aria-label", t("settings.activity.name"));
    name.addEventListener("change", () => {
      d.name = name.value.trim();
      commit();
    });
    const del = button(t("settings.activity.destDelete"));
    del.addEventListener("click", async () => {
      if (!(await askConfirm(t("settings.activity.destDeleteConfirm"), t("settings.activity.destDelete")))) {
        return;
      }
      dests.splice(dests.indexOf(d), 1);
      commit();
      rebuild();
    });
    head.append(enabled, name, del);
    card.appendChild(head);

    // Format.
    const formatSel = select(
      WEBHOOK_FORMATS.map((f) => ({ value: f, label: t(`settings.activity.format.${f}`) })),
      d.format,
    );
    formatSel.addEventListener("change", () => {
      d.format = formatSel.value;
      commit();
      repaint();
    });
    card.appendChild(field(t("settings.activity.format"), formatSel));

    // URL (write-only).
    card.appendChild(urlField(d));

    // HMAC secret (generic JSON only).
    if (d.format === "json") card.appendChild(secretField(d));

    // Events.
    const eventsBox = el("div", "act-checks");
    for (const ev of WEBHOOK_EVENTS) {
      const c = checkbox(d.events.includes(ev), t(`settings.activity.event.${ev}`));
      c.box.addEventListener("change", () => {
        d.events = d.events.filter((x) => x !== ev);
        if (c.box.checked) d.events.push(ev);
        commit();
      });
      eventsBox.appendChild(c.wrap);
    }
    card.appendChild(field(t("settings.activity.events"), eventsBox));

    // Daily digest (its hour is shared; see the block below the cards).
    const digest = checkbox(d.daily_digest ?? false, t("settings.activity.digestCheck"));
    digest.box.addEventListener("change", () => {
      d.daily_digest = digest.box.checked;
      commit();
    });
    card.appendChild(
      field(t("settings.activity.digestLabel"), digest.wrap, note(t("settings.activity.digestHint"))),
    );

    // Detail + prompts.
    const detailSel = select(
      [
        { value: "summary", label: t("settings.activity.detailSummary") },
        { value: "full", label: t("settings.activity.detailFull") },
      ],
      d.detail,
    );
    detailSel.addEventListener("change", () => {
      d.detail = detailSel.value;
      if (d.detail !== "full") d.include_prompts = false;
      commit();
      repaint();
    });
    card.appendChild(field(t("settings.activity.detail"), detailSel));
    if (d.detail === "full") {
      const ip = checkbox(d.include_prompts, t("settings.activity.includePrompts"));
      ip.box.addEventListener("change", () => {
        d.include_prompts = ip.box.checked;
        commit();
        repaint();
      });
      card.appendChild(
        field(
          "",
          ip.wrap,
          ...(d.include_prompts ? [note(t("settings.activity.includePromptsWarn"), "warn")] : []),
        ),
      );
    }

    const debounce = numberInput(d.debounce_secs, 0, 3600);
    debounce.addEventListener("change", () => {
      d.debounce_secs = clampInt(debounce.value, 0, 3600, d.debounce_secs);
      debounce.value = String(d.debounce_secs);
      commit();
    });
    card.appendChild(field(t("settings.activity.debounce"), debounce));

    // Attachments.
    const attach = checkbox(d.attach, t("settings.activity.attach"));
    attach.box.addEventListener("change", () => {
      d.attach = attach.box.checked;
      commit();
      repaint();
    });
    card.appendChild(field(t("settings.activity.attachLabel"), attach.wrap));
    if (d.attach) {
      const groups = el("div", "act-checks");
      for (const g of ATTACH_GROUPS) {
        const c = checkbox(groupEnabled(d.attach_types, g), t(`settings.activity.group.${g.id}`));
        c.box.addEventListener("change", () => {
          d.attach_types = setGroup(d.attach_types, g, c.box.checked);
          commit();
        });
        groups.appendChild(c.wrap);
      }
      card.appendChild(field(t("settings.activity.attachTypes"), groups));
      const caps = (
        label: string,
        key: "max_file_mb" | "max_total_mb" | "max_files",
        max: number,
      ): void => {
        const n = numberInput(d[key], 1, max);
        n.addEventListener("change", () => {
          d[key] = clampInt(n.value, 1, max, d[key]);
          n.value = String(d[key]);
          commit();
        });
        card.appendChild(field(label, n));
      };
      caps(t("settings.activity.maxFileMb"), "max_file_mb", ATTACH_LIMITS.maxFileMb);
      caps(t("settings.activity.maxTotalMb"), "max_total_mb", ATTACH_LIMITS.maxTotalMb);
      caps(t("settings.activity.maxFiles"), "max_files", ATTACH_LIMITS.maxFiles);
    }
    card.appendChild(note(t(`settings.activity.formatNote.${d.format}`)));

    // Test / preview / status.
    const actions = el("div", "act-actions");
    const testBtn = button(t("settings.activity.sendTest"));
    const previewBtn = button(t("settings.activity.preview"));
    const msg = note("");
    testBtn.addEventListener("click", async () => {
      testBtn.disabled = true;
      setNote(msg, t("settings.activity.testing"));
      try {
        await saved();
        const r = await webhookApi.test(d.id);
        if (r.ok) {
          const code = r.status !== null ? ` (HTTP ${r.status})` : "";
          setNote(msg, `${t("settings.activity.testDelivered")}${code}`, "ok");
        } else {
          const why = r.error ?? (r.status !== null ? `HTTP ${r.status}` : "");
          setNote(msg, `${t("settings.activity.testFailed")} ${why}`.trim(), "error");
        }
      } catch (e) {
        setNote(msg, describeError(e), "error");
      } finally {
        testBtn.disabled = false;
      }
    });
    previewBtn.addEventListener("click", async () => {
      previewBtn.disabled = true;
      setNote(msg, "");
      try {
        await saved();
        const p = await webhookApi.preview(d.id);
        if (!p) {
          setNote(msg, t("settings.activity.previewNone"), "warn");
        } else {
          await showPreview(p);
        }
      } catch (e) {
        setNote(msg, describeError(e), "error");
      } finally {
        previewBtn.disabled = false;
      }
    });
    actions.append(testBtn, previewBtn);
    card.append(actions, msg);

    const status = el("div", "act-status");
    statusEls.set(d.id, status);
    paintStatus(status, undefined);
    card.appendChild(status);
    return card;
  };

  /// Write-only URL field. Shows only the backend's scheme+host hint.
  const urlField = (d: WebhookDestination): HTMLElement => {
    const input = secretInput(t("settings.activity.urlPlaceholder"));
    const save = button(t("settings.activity.save"));
    const clear = button(t("settings.activity.remove"));
    const state = note("");
    const insecure = note(t("settings.activity.urlInsecure"), "warn");
    insecure.hidden = true;

    const paint = (isSet: boolean, isInsecure: boolean): void => {
      setNote(
        state,
        isSet
          ? `${d.url_hint ? `${d.url_hint} ` : ""}${t("settings.activity.isSet")}`
          : t("settings.activity.notSet"),
        isSet ? "ok" : "",
      );
      insecure.hidden = !(isSet && isInsecure);
    };
    const refreshStatus = async (): Promise<void> => {
      try {
        const s = await webhookApi.secretStatus(d.id);
        if (!isDisposed()) paint(s.url, s.insecure);
      } catch {
        // Not saved yet (a brand-new destination): nothing is set.
        if (!isDisposed()) paint(false, false);
      }
    };
    const apply = async (value: string): Promise<void> => {
      save.disabled = true;
      clear.disabled = true;
      try {
        await saved();
        d.url_hint = await webhookApi.setSecret(d.id, "url", value);
        input.value = "";
        commit();
        await refreshStatus();
      } catch (e) {
        setNote(state, describeError(e), "error");
      } finally {
        save.disabled = false;
        clear.disabled = false;
      }
    };
    save.addEventListener("click", () => {
      const v = input.value.trim();
      if (v !== "") void apply(v);
    });
    clear.addEventListener("click", () => void apply(""));
    paint(d.url_hint !== "", false);
    void refreshStatus();

    const row = el("div", "act-inline");
    row.append(input, save, clear);
    return field(t("settings.activity.url"), row, state, insecure);
  };

  /// Write-only HMAC secret (generic JSON destinations).
  const secretField = (d: WebhookDestination): HTMLElement => {
    const input = secretInput(t("settings.activity.secretPlaceholder"));
    const save = button(t("settings.activity.save"));
    const clear = button(t("settings.activity.remove"));
    const state = note("");
    const paint = (isSet: boolean): void =>
      setNote(state, isSet ? t("settings.activity.isSet") : t("settings.activity.notSet"), isSet ? "ok" : "");
    const refreshStatus = async (): Promise<void> => {
      try {
        const s = await webhookApi.secretStatus(d.id);
        if (!isDisposed()) paint(s.secret);
      } catch {
        if (!isDisposed()) paint(false);
      }
    };
    const apply = async (value: string): Promise<void> => {
      save.disabled = true;
      clear.disabled = true;
      try {
        await saved();
        await webhookApi.setSecret(d.id, "secret", value);
        input.value = "";
        await refreshStatus();
      } catch (e) {
        setNote(state, describeError(e), "error");
      } finally {
        save.disabled = false;
        clear.disabled = false;
      }
    };
    save.addEventListener("click", () => {
      if (input.value !== "") void apply(input.value);
    });
    clear.addEventListener("click", () => void apply(""));
    paint(false);
    void refreshStatus();

    const row = el("div", "act-inline");
    row.append(input, save, clear);
    return field(t("settings.activity.secret"), row, state, note(t("settings.activity.secretHint")));
  };

  const add = button(t("settings.activity.destAdd"), true);
  add.addEventListener("click", () => {
    dests.push(newDestination(`${t("settings.activity.destDefaultName")} ${dests.length + 1}`));
    commit();
    rebuild();
  });
  block.appendChild(add);
  block.appendChild(digestBox);
  rebuild();
  return block;
}
