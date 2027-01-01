// Settings -> Remote server -> "Sync between PCs" (CLAUDE.md rule 23). The
// backend owns the key and every decision; this is DOM and IPC only.
//
//  - Server and PC names are other people's text: textContent only.
//  - The sync code is fetched only on an explicit click (or right after the
//    owner pressed Start) and is gone when the section closes.

import { t } from "../i18n/i18n";
import { fill } from "../git/worktreeFlow";
import { onSyncStatus, syncApi } from "../ipc/bridge";
import type { SyncStatus } from "../types";
import { askConfirm } from "../ui/Dialog";

const POLL_MS = 5000;
const s = (key: string): string => t(`settings.remote.sync.${key}`);

const ERRORS = [
  "secret_store", "read_only", "denied", "limit", "full", "too_big",
  "offline", "bad_code", "too_many", "backup", "storage", "library", "not_ready",
  "conflict", "bad_answer", "unread", "crashed",
];
/// Codes that share a sentence.
const SAME: Record<string, string> = { library_write: "library", state: "library", exists: "not_ready" };

/// The sentence for a backend code, or "" for none.
function errorText(code: string | null): string {
  if (!code) return "";
  if (code === "server_too_old") return s("state.server_too_old");
  const key = SAME[code] ?? code;
  return s(`err.${ERRORS.includes(key) ? key : "other"}`);
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

function button(label: string, primary = false): HTMLButtonElement {
  const b = el("button", `hotkey-modal__btn${primary ? " hotkey-modal__btn--primary" : ""}`, label);
  b.type = "button";
  return b;
}

/// Renders into `host`; the returned function forgets the code and stops.
export function renderSyncBlock(host: HTMLElement): () => void {
  let disposed = false;
  let status: SyncStatus | null = null;
  /// Show the code as soon as the start (or the new space) the owner asked
  /// for is there, with this sentence above it; `null` when none is wanted.
  let showWhenReady: string | null = null;
  /// Why the last click was refused. Stays until the next click.
  let actionError = "";
  /// An owner's action is out: nothing else may be pressed.
  let busy = false;

  const block = el("div", "act-block");
  const line = el("div", "act-note");
  const detail = el("div", "act-note");
  const error = el("div", "act-note act-note--error");
  // Said before any click that starts or joins.
  const phonesShare = el("div", "act-note", s("phonesShare"));
  block.append(el("h4", "", s("heading")), el("div", "act-note", s("intro")), phonesShare, line, detail, error);

  // Not set up.
  const start = button(s("start"), true);
  const codeInput = el("input", "settings-hex-input settings-mono remote-wide");
  codeInput.type = "text";
  codeInput.spellcheck = false;
  codeInput.autocomplete = "off";
  codeInput.setAttribute("aria-label", s("codeField"));
  codeInput.placeholder = s("codeField");
  const join = button(s("next"));
  const startRow = el("div", "act-actions");
  startRow.append(start);
  const joinRow = el("div", "act-inline");
  joinRow.append(codeInput, join);
  const offBox = el("div");
  offBox.append(startRow, el("div", "act-note", s("joinLabel")), joinRow);

  // Waiting for a start or a join.
  const preview = el("div", "act-note");
  const connect = button(s("connect"), true);
  const cancel = button(s("cancel"));
  const pendingBox = el("div");
  const pendingRow = el("div", "act-actions");
  pendingRow.append(connect, cancel);
  pendingBox.append(preview, pendingRow);

  // On.
  const pcHeading = el("div", "act-note", s("pcs"));
  const pcList = el("ul", "sync-pcs");
  const phoneLine = el("div", "act-note");
  const show = button(s("showCode"));
  const codeHint = el("div", "act-note");
  const code = el("code", "sync-code settings-mono");
  const copy = button(s("copy"));
  const copyRow = el("div", "act-inline");
  copyRow.append(code, copy);
  const codeBox = el("div");
  codeBox.append(codeHint, copyRow, el("div", "act-note act-note--warn", s("codeWarning")));
  codeBox.hidden = true;
  const also = el("input");
  also.type = "checkbox";
  const alsoLabel = el("label", "act-inline");
  alsoLabel.append(also, el("span", "", s("settings")));
  const stop = button(s("stop"));
  const replace = button(s("replace"));
  const onRow = el("div", "act-actions");
  onRow.append(show, stop, replace);
  const onBox = el("div");
  onBox.append(pcHeading, pcList, phoneLine, alsoLabel, el("div", "act-note", s("settingsHint")), onRow, codeBox);

  block.append(offBox, pendingBox, onBox);
  host.appendChild(block);
  offBox.hidden = pendingBox.hidden = onBox.hidden = true;

  const hideCode = (): void => {
    code.textContent = "";
    codeBox.hidden = true;
    show.hidden = false;
  };

  const reveal = async (hint: string): Promise<void> => {
    try {
      const text = await syncApi.showCode();
      if (disposed) return;
      code.textContent = text;
      codeHint.textContent = hint;
      copy.textContent = s("copy");
      codeBox.hidden = false;
      show.hidden = true;
    } catch (e) {
      fail(e);
    }
  };

  const fail = (e: unknown): void => {
    actionError = errorText(e instanceof Error ? e.message : String(e));
    if (!disposed) error.textContent = actionError;
  };

  function paint(next: SyncStatus): void {
    if (disposed) return;
    status = next;
    const { phase, state } = next;
    offBox.hidden = phase !== "off";
    pendingBox.hidden = phase !== "starting" && phase !== "joining";
    onBox.hidden = phase !== "on";
    if (phase !== "on" || next.replacing) hideCode();

    const previewNow = phase === "joining" ? next.preview : null;
    // Nothing is said about a PC that has not set sync up.
    let text = state === "off" || state === "confirm" ? "" : s(`state.${state}`);
    if (phase === "joining" && (state === "syncing" || state === "connecting")) text = s("reading");
    if (next.replacing) text = s("replacing");
    // Nothing reassuring beside a problem.
    if (state === "on" && (next.code !== null || next.unverifiable > 0)) text = "";
    line.textContent = text;

    const facts: string[] = [];
    if (phase === "on") {
      if (next.last_sync_ms !== null) {
        facts.push(fill(s("lastSync"), { time: new Date(next.last_sync_ms).toLocaleString() }));
      }
      if (next.waiting > 0) facts.push(fill(s("waiting"), { n: String(next.waiting) }));
      if (next.unverifiable > 0) facts.push(fill(s("unverified"), { n: String(next.unverifiable) }));
    }
    detail.textContent = facts.join(" · ");
    error.textContent = actionError || errorText(next.code);

    start.disabled = join.disabled = busy || state === "no_server";
    cancel.disabled = stop.disabled = busy;
    connect.hidden = !previewNow;
    connect.disabled = busy || !previewNow || previewNow.over_limit;
    const lines: string[] = [];
    if (previewNow) {
      lines.push(
        fill(s("preview"), {
          hotkeys: String(previewNow.hotkeys),
          memos: String(previewNow.memos),
          merged: String(previewNow.merged),
        }),
      );
      if (previewNow.fresh) lines.push(s("emptyCode"));
      if (previewNow.unreadable > 0) {
        lines.push(fill(s("previewUnreadable"), { n: String(previewNow.unreadable) }));
      }
      if (previewNow.over_limit) lines.push(s("err.too_many"));
    }
    preview.textContent = lines.join(" ");

    pcHeading.hidden = next.pcs.length === 0;
    pcList.replaceChildren(
      ...next.pcs.map((pc) => {
        const when = pc.online ? s("online") : fill(s("seen"), { time: new Date(pc.seen * 1000).toLocaleString() });
        const name = pc.me ? `${pc.name} (${s("thisPc")})` : pc.name;
        return el("li", "act-note", `${name} · ${when}`);
      }),
    );
    phoneLine.hidden = next.phones.length === 0;
    phoneLine.textContent = fill(s("phonesSee"), { names: next.phones.join(", ") });
    also.checked = next.settings_sync === true;
    also.disabled = busy || next.settings_sync === null;
    show.disabled = next.replacing;
    replace.disabled = busy || next.replacing || state !== "on";

    if (showWhenReady !== null && phase === "on" && !next.replacing) {
      const hint = showWhenReady;
      showWhenReady = null;
      void reveal(hint);
    }
  }

  async function refresh(): Promise<void> {
    try {
      paint(await syncApi.status());
    } catch (e) {
      console.warn("sync_status failed:", e);
    }
  }

  const act = async (call: () => Promise<SyncStatus>): Promise<boolean> => {
    if (busy) return false;
    actionError = "";
    busy = true;
    for (const b of [start, join, connect, cancel, stop, replace, also]) b.disabled = true;
    try {
      const next = await call();
      busy = false;
      paint(next);
      return true;
    } catch (e) {
      busy = false;
      if (status) paint(status);
      fail(e);
      return false;
    }
  };

  start.addEventListener("click", () => {
    showWhenReady = s("writeDown");
    void act(syncApi.start).then((ok) => {
      if (!ok) showWhenReady = null;
    });
  });
  join.addEventListener("click", () => {
    void act(() => syncApi.join(codeInput.value)).then((ok) => {
      if (ok) codeInput.value = "";
    });
  });
  connect.addEventListener("click", () => void act(syncApi.joinConfirm));
  cancel.addEventListener("click", () => {
    showWhenReady = null;
    void act(status?.phase === "joining" ? syncApi.joinCancel : syncApi.stop);
  });
  show.addEventListener("click", () => void reveal(""));
  copy.addEventListener("click", () => {
    void navigator.clipboard
      .writeText(code.textContent ?? "")
      .then(() => (copy.textContent = s("copied")))
      .catch(fail);
  });
  also.addEventListener("change", () => void act(() => syncApi.settingsEnable(also.checked)));
  stop.addEventListener("click", () => {
    void (async () => {
      // The only PC: the code is then the only way back.
      const last = (status?.pcs.length ?? 0) <= 1;
      // Offline, this PC cannot take its phones' access away.
      const kept = !!status?.phones.length && status.state !== "on" && status.state !== "syncing";
      const ask = [last ? s("stopConfirm") : "", kept ? s("stopPhones") : ""].filter(Boolean).join(" ");
      if (ask && !(await askConfirm(ask, s("stop")))) return;
      if (!disposed) await act(syncApi.stop);
    })();
  });
  replace.addEventListener("click", () => {
    void (async () => {
      if (!(await askConfirm(s("replaceConfirm"), s("replace"))) || disposed) return;
      hideCode();
      // The code written down before is now worthless: show the new one.
      if (await act(syncApi.replace)) {
        // Set only now: a status from before the click must not reveal the old
        // code.
        showWhenReady = "";
        if (status) paint(status);
      }
    })();
  });

  const timer = window.setInterval(() => void refresh(), POLL_MS);
  let unlisten: (() => void) | null = null;
  onSyncStatus(paint)
    .then((off) => {
      if (disposed) off();
      else unlisten = off;
    })
    .catch((e) => console.warn("sync://changed listen failed:", e));
  void refresh();

  return () => {
    disposed = true;
    hideCode();
    codeInput.value = "";
    window.clearInterval(timer);
    unlisten?.();
  };
}
