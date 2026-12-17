// Settings -> Activity & notifications -> the per-destination status line and
// the payload preview dialog.

import { t } from "../i18n/i18n";
import { open as openDialog } from "../ui/Dialog";
import type { WebhookDestStatus } from "../types";
import { formatBytes } from "./activityModel";
import { el, note, when, type Tone } from "./activityDom";

export function paintStatus(box: HTMLElement, s: WebhookDestStatus | undefined): void {
  box.replaceChildren();
  const part = (label: string, value: string, tone: Tone = ""): void => {
    const span = el("span", `act-status__item${tone ? ` act-status__item--${tone}` : ""}`);
    span.append(el("b", "", `${label}: `), document.createTextNode(value));
    box.appendChild(span);
  };
  part(t("settings.activity.statusQueued"), String(s?.queued ?? 0));
  part(t("settings.activity.statusLastOk"), when(s?.last_ok_at ?? null));
  part(t("settings.activity.statusDropped"), String(s?.dropped ?? 0), (s?.dropped ?? 0) > 0 ? "warn" : "");
  if (s?.last_error) part(t("settings.activity.statusLastError"), s.last_error, "error");
}

/// Pretty JSON body plus what would be attached / only listed.
export function showPreview(p: {
  format: string;
  payload: unknown;
  attachments: { name: string; size: number; mime: string }[];
  listed: { name: string; size: number; reason: string }[];
}): Promise<string | null> {
  return openDialog((card, done) => {
    card.classList.add("act-preview");
    card.appendChild(el("div", "dialog__message", t("settings.activity.previewTitle")));
    const pre = el("pre", "act-pre act-pre--tall", JSON.stringify(p.payload, null, 2));
    card.appendChild(pre);

    const section = (title: string, rows: string[], empty: string): void => {
      card.appendChild(el("div", "act-subhead", title));
      if (rows.length === 0) card.appendChild(note(empty));
      const ul = el("ul", "act-files");
      for (const r of rows) ul.appendChild(el("li", "", r));
      card.appendChild(ul);
    };
    section(
      t("settings.activity.previewAttachments"),
      p.attachments.map((a) => `${a.name} (${formatBytes(a.size)}, ${a.mime})`),
      t("settings.activity.previewNoAttach"),
    );
    if (p.listed.length > 0) {
      section(
        t("settings.activity.previewListed"),
        p.listed.map((a) => `${a.name} (${formatBytes(a.size)}) - ${a.reason}`),
        "",
      );
    }

    const row = el("div", "dialog__buttons");
    const close = el("button", "dialog__btn dialog__btn--primary", t("settings.activity.close"));
    close.addEventListener("click", () => done(null));
    row.appendChild(close);
    card.appendChild(row);
    return close;
  });
}

