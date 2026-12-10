// Conversation timeline of agent links: a body-level overlay over the in-memory
// LinkLog. DOM only, checked by hand like LinkLayer.ts. Every agent-supplied
// string is set via textContent, never as HTML.
import { t } from "../i18n/i18n";
import { entryHead, type LinkLog } from "./linkLog";

let current: (() => void) | null = null;

export function openLinkTimeline(log: LinkLog, wsId: number, chain: string | null): () => void {
  current?.();

  const overlay = document.createElement("div");
  overlay.className = "link-timeline";
  const panel = document.createElement("div");
  panel.className = "link-timeline__panel";
  const head = document.createElement("div");
  head.className = "link-timeline__head";
  const title = document.createElement("span");
  title.className = "link-timeline__title";
  title.textContent = t(chain !== null ? "links.log.titleChain" : "links.log.titleAll");
  const closeBtn = document.createElement("button");
  closeBtn.type = "button";
  closeBtn.textContent = t("links.log.close");
  head.append(title, closeBtn);
  const list = document.createElement("div");
  list.className = "link-timeline__list";
  panel.append(head, list);
  overlay.appendChild(panel);

  const render = (): void => {
    // entries() is the live array: copy before use.
    const entries = [...(chain !== null ? log.entries(wsId, chain) : log.entries(wsId))].sort((a, b) => a.at - b.at);
    list.replaceChildren();
    if (entries.length === 0) {
      const empty = document.createElement("div");
      empty.className = "link-timeline__empty";
      empty.textContent = t("links.log.empty");
      list.appendChild(empty);
      return;
    }
    for (const e of entries) {
      const row = document.createElement("div");
      row.className = `link-timeline__row link-timeline__row--${e.kind}`;
      const h = document.createElement("div");
      h.className = "link-timeline__row-head";
      h.textContent = entryHead(e, t);
      row.appendChild(h);
      if (e.text !== "") {
        const d = document.createElement("details");
        const s = document.createElement("summary");
        s.textContent = t("links.conversation");
        const pre = document.createElement("pre");
        pre.textContent = e.text;
        d.append(s, pre);
        row.appendChild(d);
      }
      list.appendChild(row);
    }
    list.scrollTop = list.scrollHeight;
  };

  let closed = false;
  const off = log.onChange(render);
  const onKey = (ev: KeyboardEvent): void => {
    if (ev.key === "Escape") {
      ev.stopPropagation();
      close();
    }
  };
  const close = (): void => {
    if (closed) return;
    closed = true;
    off();
    window.removeEventListener("keydown", onKey, true);
    overlay.remove();
    if (current === close) current = null;
  };
  closeBtn.addEventListener("click", close);
  overlay.addEventListener("pointerdown", (ev) => {
    if (ev.target === overlay) close();
  });
  window.addEventListener("keydown", onKey, true);
  current = close;
  document.body.appendChild(overlay);
  render();
  return close;
}
