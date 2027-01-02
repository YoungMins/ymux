// The side panel's Usage | Storage: what the agent CLIs keep on disk, and the
// one place to delete some of it. Nothing is deleted without the Delete
// button and its confirm dialog. Every string of the scan (labels, workspace
// names) is set as text.

import { listen } from "@tauri-apps/api/event";
import { storageApi } from "../ipc/bridge";
import { getLang, onLangChange, t } from "../i18n/i18n";
import { askConfirm } from "../ui/Dialog";
import { fill } from "../git/worktreeFlow";
import {
  failureCounts,
  formatBytes,
  idsToDelete,
  selectable,
  selectedBytes,
  visibleEntries,
  type StorageEntry,
  type StorageReport,
  type StorageScan,
  type StorageViewData,
} from "./storageModel";
import "./storage.css";

/// Rows painted at once; the rest show up as these are filtered or deleted.
const MAX_ROWS = 300;
const UNUSED_DAYS = [0, 7, 14, 30];

function el<K extends keyof HTMLElementTagNameMap>(tag: K, text = "", cls = ""): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  node.textContent = text;
  node.className = cls;
  return node;
}

export class StorageView {
  readonly element = el("section", "", "storage-view");
  private data: StorageViewData = { scanning: false, can_delete: false, scan: null };
  private readonly selected = new Set<string>();
  /// Deleted ids. The backend's scan lists them until the next one lands.
  private readonly gone = new Set<string>();
  private kind = "";
  private unused = 0;
  private deleting = false;
  private result = "";
  private progress = "";
  private started = false;

  /// `workspaceLabel`: a workspace id as the sidebar names it.
  constructor(private readonly workspaceLabel: (id: string) => string) {
    onLangChange(() => {
      if (this.started) this.render();
    });
  }

  /// The view is on screen: listen once, then rescan if the last scan is old.
  show(): void {
    if (!this.started) {
      this.started = true;
      void listen("storage://changed", () => void this.load()).catch((e) => console.warn("storage listen failed:", e));
      void listen<[number, number]>("storage://progress", ({ payload }) => {
        if (!this.deleting) return;
        this.progress = fill(t("storage.progress"), { done: String(payload[0]), total: String(payload[1]) });
        this.render();
      }).catch((e) => console.warn("storage listen failed:", e));
      this.render();
    }
    void storageApi
      .refresh(false)
      .then(() => this.load())
      .catch((e) => this.fail(e));
  }

  private async load(): Promise<void> {
    try {
      this.data = await storageApi.get();
    } catch (e) {
      this.fail(e);
      return;
    }
    const { scan } = this.data;
    if (scan) scan.entries = scan.entries.filter((e) => !this.gone.has(e.id) && !(e.parent !== null && this.gone.has(e.parent)));
    const ids = new Set(scan?.entries.filter(selectable).map((e) => e.id));
    for (const id of this.selected) if (!ids.has(id)) this.selected.delete(id);
    this.render();
  }

  private fail(error: unknown): void {
    console.warn("storage:", error);
    const text = String(error);
    const code = ["busy", "disabled", "stale"].find((c) => text.includes(c)) ?? "failed";
    this.result = t(`storage.reason.${code}`);
    this.render();
  }

  private async remove(ids: string[], bytes: number, entries: StorageEntry[], confirmWork: boolean): Promise<void> {
    if (ids.length === 0 || this.deleting) return;
    const size = formatBytes(bytes, getLang());
    const resume = entries.some((e) => e.kind === "claude_conversations");
    const counts = new Map<string, number>();
    for (const e of entries) counts.set(e.kind, (counts.get(e.kind) ?? 0) + 1);
    const what = [...counts].map(([kind, n]) => `${n} × ${t(`storage.kind.${kind}`)}`).join(", ");
    const message = [fill(t("storage.confirm"), { size }), what, resume ? t("storage.confirmResume") : ""].filter(Boolean).join("\n\n");
    if (!(await askConfirm(message, t("storage.delete"), true))) return;
    const folders = entries.map((e) => [e.label, this.origin(e)].filter(Boolean).join(" · ")).join("\n");
    if (confirmWork && !(await askConfirm(`${t("storage.confirmWork")}\n\n${folders}`, t("storage.deleteAnyway"), true))) return;
    this.deleting = true;
    this.result = "";
    this.progress = "";
    this.render();
    try {
      const report = await storageApi.delete(ids, confirmWork);
      this.showReport(report);
      for (const id of report.deleted) this.gone.add(id);
      this.selected.clear();
    } catch (e) {
      this.fail(e);
    } finally {
      this.deleting = false;
      this.progress = "";
      await this.load();
    }
  }

  /// "from <project folder>" of a temp row: it is not the project itself.
  private origin(entry: StorageEntry): string {
    return entry.from ? fill(t("storage.fromProject"), { folder: entry.from }) : "";
  }

  private showReport(report: StorageReport): void {
    const parts = [fill(t("storage.freed"), { size: formatBytes(report.freed, getLang()) })];
    for (const [code, count] of failureCounts(report)) {
      parts.push(fill(t("storage.left"), { count: String(count), reason: t(`storage.reason.${code}`) }));
    }
    this.result = parts.join(" · ");
  }

  private render(): void {
    // Rebuilt whole; the list keeps its place.
    const top = this.element.scrollTop;
    const focused = (document.activeElement as HTMLElement | null)?.dataset.key;
    this.element.replaceChildren();
    this.element.setAttribute("aria-label", t("storage.title"));
    const { scan, scanning } = this.data;

    const head = el("div", "", "storage-head");
    head.append(el("strong", scan ? formatBytes(scan.total, getLang()) : "—", "storage-total"));
    const refresh = el("button", t("storage.refresh"), "storage-btn");
    refresh.type = "button";
    refresh.dataset.key = "refresh";
    refresh.disabled = scanning || this.deleting;
    refresh.onclick = () => {
      void storageApi
        .refresh(true)
        .then(() => this.load())
        .catch((e) => this.fail(e));
    };
    head.append(refresh);
    this.element.append(head);

    const status = el("div", "", "storage-status");
    status.setAttribute("role", "status");
    const lines = [this.progress || this.result, scanning ? t("storage.scanning") : ""];
    status.append(...lines.filter(Boolean).map((line) => el("div", line)));
    this.element.append(status);
    if (scan) this.renderScan(scan);
    this.element.scrollTop = top;
    if (focused) this.element.querySelector<HTMLElement>(`[data-key="${CSS.escape(focused)}"]`)?.focus();
  }

  private table(title: string, rows: [string, number][]): HTMLElement {
    const box = el("section", "", "storage-totals");
    box.append(el("h3", title));
    for (const [name, bytes] of rows) {
      const row = el("div", "", "storage-total-row");
      const label = el("span", name);
      label.title = name;
      row.append(label, el("span", formatBytes(bytes, getLang())));
      box.append(row);
    }
    return box;
  }

  private renderScan(scan: StorageScan): void {
    const toolName = { claude: "Claude", codex: "Codex", agy: "Antigravity" } as const;
    const tools = new Map<string, number>();
    const kinds = new Map<string, number>();
    for (const k of scan.kinds) {
      tools.set(toolName[k.tool], (tools.get(toolName[k.tool]) ?? 0) + k.bytes);
      kinds.set(k.kind, (kinds.get(k.kind) ?? 0) + k.bytes);
    }
    const bySize = (rows: [string, number][]): [string, number][] => rows.sort((a, b) => b[1] - a[1]);
    this.element.append(
      this.table(t("storage.byTool"), bySize([...tools])),
      this.table(t("storage.byKind"), bySize([...kinds].map(([k, b]) => [t(`storage.kind.${k}`), b]))),
    );
    if (scan.partial) {
      // No list and no Delete button until the items are there.
      this.element.append(el("p", t("storage.checking"), "storage-note"));
      return;
    }
    this.element.append(
      this.table(
        t("storage.byWorkspace"),
        scan.workspaces.map((w) => [w.names.map(this.workspaceLabel).join(", ") || t("storage.otherFolders"), w.bytes]),
      ),
    );
    if (scan.unreadable > 0) {
      this.element.append(el("p", fill(t("storage.unreadable"), { count: String(scan.unreadable) }), "storage-note"));
    }
    this.renderList(scan);
  }

  private select(label: string, key: string, value: string, options: [string, string][], change: (v: string) => void): HTMLSelectElement {
    const node = el("select");
    node.setAttribute("aria-label", label);
    node.dataset.key = key;
    for (const [v, text] of options) {
      const option = el("option", text);
      option.value = v;
      node.append(option);
    }
    node.value = value;
    node.onchange = () => {
      change(node.value);
      // Nothing that is no longer on screen stays ticked.
      this.selected.clear();
      this.render();
    };
    return node;
  }

  private renderList(scan: StorageScan): void {
    const box = el("section", "", "storage-list");
    box.append(el("h3", t("storage.cleanable")));
    const filters = el("div", "", "storage-filters");
    const kinds = [...new Set(scan.entries.map((e) => e.kind))];
    filters.append(
      this.select(t("storage.byKind"), "kind", this.kind, [["", t("storage.allKinds")], ...kinds.map((k): [string, string] => [k, t(`storage.kind.${k}`)])], (v) => (this.kind = v)),
      this.select(
        t("storage.unused"),
        "unused",
        String(this.unused),
        UNUSED_DAYS.map((d): [string, string] => [String(d), d === 0 ? t("storage.anyAge") : fill(t("storage.unusedDays"), { days: String(d) })]),
        (v) => (this.unused = Number(v)),
      ),
    );
    box.append(filters);

    const rows = visibleEntries(scan.entries, this.kind, this.unused, Date.now());
    if (rows.length === 0) box.append(el("p", t("storage.nothing"), "storage-note"));
    for (const entry of rows.slice(0, MAX_ROWS)) box.append(this.row(entry));
    if (rows.length > MAX_ROWS) {
      box.append(el("p", fill(t("storage.more"), { count: String(rows.length - MAX_ROWS) }), "storage-note"));
    }

    const ids = idsToDelete(scan.entries, this.selected);
    const bytes = selectedBytes(scan.entries, this.selected);
    const button = el("button", `${t("storage.delete")} (${formatBytes(bytes, getLang())})`, "storage-btn storage-delete");
    button.type = "button";
    button.dataset.key = "delete";
    button.disabled = ids.length === 0 || this.blocked();
    button.onclick = () => void this.remove(ids, bytes, scan.entries.filter((e) => ids.includes(e.id)), false);
    const foot = el("div", "", "storage-foot");
    foot.append(button);
    if (!this.data.can_delete) foot.append(el("p", t("storage.reason.disabled"), "storage-note"));
    this.element.append(box, foot);
  }

  private blocked(): boolean {
    return this.deleting || this.data.scanning || !this.data.can_delete;
  }

  private row(entry: StorageEntry): HTMLElement {
    const row = el("div", "", "storage-row");
    const covered = entry.parent !== null && this.selected.has(entry.parent);
    const check = el("input");
    check.type = "checkbox";
    check.dataset.key = `row:${entry.id}`;
    check.checked = covered || this.selected.has(entry.id);
    check.disabled = !selectable(entry) || covered || this.deleting;
    check.onchange = () => {
      if (check.checked) this.selected.add(entry.id);
      else this.selected.delete(entry.id);
      this.render();
    };
    const text = el("div", "", "storage-row-text");
    // A temp row is named by its own folder, never by the project's.
    const temp = entry.kind === "claude_temp";
    const workspaces = entry.workspaces.map(this.workspaceLabel).join(", ");
    const place = [workspaces, entry.label].filter(Boolean).join(" · ");
    // A conversation's title is the user's text: textContent only (`el`).
    const title = el("div", entry.title || (temp ? entry.label : place), "storage-row-title");
    title.title = entry.title || entry.label;
    const date = entry.newest_ms ? new Intl.DateTimeFormat(getLang(), { dateStyle: "medium" }).format(entry.newest_ms) : "";
    const detail = [entry.title ? place : "", this.origin(entry), temp ? workspaces : "", t(`storage.kind.${entry.kind}`), temp ? "" : entry.session, date].filter(Boolean).join(" · ");
    text.append(title, el("div", detail, "storage-row-detail"));
    if (entry.protected) text.append(el("div", t(`storage.reason.${entry.protected}`), "storage-row-reason"));
    check.setAttribute("aria-label", `${title.textContent} ${detail}`);
    row.append(check, text, el("span", formatBytes(entry.size, getLang()), "storage-row-size"));
    if (entry.has_work && entry.protected === null) {
      text.append(el("div", t("storage.reason.has_work"), "storage-row-reason"));
      const alone = el("button", t("storage.delete"), "storage-btn");
      alone.type = "button";
      alone.dataset.key = `work:${entry.id}`;
      alone.disabled = this.blocked();
      alone.onclick = () => void this.remove([entry.id], entry.size, [entry], true);
      text.append(alone);
    }
    return row;
  }
}
