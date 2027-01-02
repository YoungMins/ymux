// In-app settings panel modeled on WinUI 3 — left sidebar with section
// names, right pane for content. Replaces the old `?` Help button. Holds
// the language picker, keyboard reference, the editor pane's syntax color
// editor, and quick-open links for the underlying config files.

import { t, getLang, setLang, onLangChange, keysWithPrefix, ALL_LANGS, type Lang } from "../i18n/i18n";
import { api, describeError } from "../ipc/bridge";
import { pushPopup, popPopup } from "../browser/popupBlur";
import { shortcutLabel } from "../platform";
import type { YTheme, SettingsSection } from "./types";
import type { WorkspaceManager } from "../workspace/WorkspaceManager";
import { MIN_FONT_SIZE, MAX_FONT_SIZE } from "../workspace/fontSize";
import { SHORTCUTS, splitShortcutKeys } from "./shortcutList";
import { fill } from "../git/worktreeFlow";
import { nextAccountName, normalizeColor } from "../accounts/accountModel";
import { managedAccount } from "../accounts/createAccount";
import type { AccountProfile } from "../types";
import { renderActivitySection } from "./ActivitySection";
import { renderRemoteSection } from "./RemoteSection";
import { renderSecuritySection } from "./SecuritySection";
import { renderAboutSection } from "./AboutSection";
import { showFirstRun } from "../onboarding/FirstRunCard";
import { buildIndex, matchingSections, rowVisible, textMatches, type SectionIndexEntry } from "./settingsSearch";
import { trapTab } from "../ui/trapTab";
import { iconSvg, type IconName } from "../ui/icons";
import { appearanceRow } from "./appearanceRow";
import { renderChatColors } from "./chatColorRows";
import { parseColourInput, resolveCanvasLook, validColour, type CanvasLook } from "../canvas/surface";

interface SyntaxField {
  key: keyof YTheme["syntax"];
  tKey: string;
}

const SYNTAX_FIELDS: SyntaxField[] = [
  { key: "keyword", tKey: "settings.syntax.keyword" },
  { key: "string", tKey: "settings.syntax.string" },
  { key: "comment", tKey: "settings.syntax.comment" },
  { key: "number", tKey: "settings.syntax.number" },
  { key: "function", tKey: "settings.syntax.function" },
  { key: "type_name", tKey: "settings.syntax.type_name" },
  { key: "variable", tKey: "settings.syntax.variable" },
  { key: "punctuation", tKey: "settings.syntax.punctuation" },
];

const SECTIONS: { id: SettingsSection; tKey: string; icon: IconName }[] = [
  { id: "general", tKey: "settings.section.general", icon: "gear" },
  { id: "accounts", tKey: "settings.section.accounts", icon: "user" },
  { id: "security", tKey: "settings.section.security", icon: "shield" },
  { id: "canvas", tKey: "settings.section.canvas", icon: "grid" },
  { id: "chat", tKey: "settings.section.chat", icon: "chat" },
  { id: "activity", tKey: "settings.section.activity", icon: "bell" },
  { id: "remote", tKey: "settings.section.remote", icon: "phone" },
  { id: "syntax", tKey: "settings.section.syntax", icon: "sparkle" },
  { id: "shortcuts", tKey: "settings.section.shortcuts", icon: "keyboard" },
  { id: "config", tKey: "settings.section.config", icon: "folder" },
  { id: "about", tKey: "settings.section.about", icon: "info" },
];

/// Opens the panel at a section; set by `mountSettings`. The status bar's
/// health indicator uses it.
let opener: ((section: SettingsSection) => void) | null = null;
export function openSettingsSection(section: SettingsSection): void {
  opener?.(section);
}

/// Redraw a section whose controls show settings that sync just changed.
let refresher: (() => void) | null = null;
export function refreshOpenSettings(): void {
  refresher?.();
}

/// Icon span plus the label as a text node (never markup).
function paintSectionBtn(b: HTMLElement, sec: { tKey: string; icon: IconName }): void {
  const ic = document.createElement("span");
  ic.setAttribute("aria-hidden", "true");
  ic.innerHTML = iconSvg(sec.icon, 16);
  const label = document.createElement("span");
  label.textContent = t(sec.tKey);
  b.replaceChildren(ic, label);
}

export function mountSettings(parent: HTMLElement, manager: WorkspaceManager): () => void {
  const btn = document.createElement("button");
  btn.type = "button";
  // Match the Ko-fi / GitHub buttons' class + SVG style so the hover
  // border-color animation and sizing line up across the toolbar.
  btn.className = "workspace-bar__icon-btn";
  btn.innerHTML = iconSvg("gear", 15);
  btn.title = t("settings.buttonTitle");
  btn.setAttribute("aria-label", t("settings.buttonTitle"));
  parent.appendChild(btn);

  const backdrop = document.createElement("div");
  backdrop.className = "settings-backdrop";
  document.body.appendChild(backdrop);

  const modal = document.createElement("div");
  modal.className = "settings-modal";
  modal.setAttribute("role", "dialog");
  modal.setAttribute("aria-modal", "true");
  modal.setAttribute("aria-labelledby", "settings-modal-title");
  document.body.appendChild(modal);

  let isOpen = false;
  let currentSection: SettingsSection = "general";
  let themeDraft: YTheme | null = null;
  let themeDirty = false;

  // Header
  const header = document.createElement("div");
  header.className = "settings-modal__header";
  const title = document.createElement("h2");
  title.id = "settings-modal-title";
  title.className = "settings-modal__title";
  header.appendChild(title);
  const closeBtn = document.createElement("button");
  closeBtn.className = "settings-modal__close";
  closeBtn.innerHTML = iconSvg("close", 16);
  closeBtn.title = t("settings.close");
  closeBtn.setAttribute("aria-label", t("settings.close"));
  closeBtn.addEventListener("click", hide);
  header.appendChild(closeBtn);
  modal.appendChild(header);

  // Body: sidebar + content
  const body = document.createElement("div");
  body.className = "settings-modal__body";
  modal.appendChild(body);

  const sidebar = document.createElement("nav");
  sidebar.className = "settings-modal__sidebar";
  body.appendChild(sidebar);

  // Search: hides the sections (and, in the open one, the rows) whose text in
  // the current language does not match. The decisions are in settingsSearch.ts.
  const search = document.createElement("input");
  search.type = "search";
  search.className = "settings-modal__search";
  search.spellcheck = false;
  sidebar.appendChild(search);
  let query = "";
  let index: SectionIndexEntry[] = [];

  const content = document.createElement("div");
  content.className = "settings-modal__content";
  body.appendChild(content);

  const sectionButtons = new Map<SettingsSection, HTMLButtonElement>();
  for (const sec of SECTIONS) {
    const sbtn = document.createElement("button");
    sbtn.className = "settings-modal__section-btn";
    sbtn.dataset.section = sec.id;
    paintSectionBtn(sbtn, sec);
    sbtn.addEventListener("click", () => switchSection(sec.id));
    sidebar.appendChild(sbtn);
    sectionButtons.set(sec.id, sbtn);
  }

  function rebuildIndex(): void {
    index = buildIndex(
      SECTIONS.map((s) => ({ id: s.id, titleKey: s.tKey })),
      keysWithPrefix,
      t,
      { shortcuts: SHORTCUTS.map((s) => t(s.tKey)) },
    );
  }

  /// Sidebar buttons that match the query. The open section's button stays
  /// (dimmed when it does not match): typing never changes the open section.
  function applySearchToSidebar(): void {
    const keep = new Set(matchingSections(index, query));
    for (const sec of SECTIONS) {
      const b = sectionButtons.get(sec.id);
      if (!b) continue;
      b.hidden = !keep.has(sec.id) && sec.id !== currentSection;
      b.classList.toggle("settings-modal__section-btn--nomatch", !keep.has(sec.id));
    }
  }
  /// Hide the rows of the live section that do not match. Idempotent: it only
  /// touches rows it hid itself (`data-search-hidden`), so it can run again after
  /// any async fill without disturbing the section's own `hidden` use.
  function applySearchToRows(section: HTMLElement): void {
    const active = query.trim() !== "";
    const entry = index.find((e) => e.id === currentSection);
    const sectionTitle = entry?.title ?? "";
    const setHidden = (el: HTMLElement, hide: boolean): void => {
      if (hide) {
        el.hidden = true;
        el.dataset.searchHidden = "1";
      } else if (el.dataset.searchHidden === "1") {
        el.hidden = false;
        delete el.dataset.searchHidden;
      }
    };
    const rows = section.querySelectorAll<HTMLElement>(".settings-row, .act-row, .settings-table tr");
    for (const row of rows) setHidden(row, active && !rowVisible(row.textContent ?? "", sectionTitle, query));
    for (const group of section.querySelectorAll<HTMLElement>(".settings-risk, .act-block")) {
      const own = group.querySelectorAll<HTMLElement>(".settings-row, .act-row");
      const heading = group.querySelector("h4")?.textContent ?? "";
      const intro = group.querySelector(":scope > p")?.textContent ?? "";
      setHidden(
        group,
        active &&
          own.length > 0 &&
          !textMatches(sectionTitle, query) &&
          !textMatches(heading, query) &&
          !textMatches(intro, query) &&
          [...own].every((r) => r.hidden),
      );
    }
    const none = section.querySelector(".settings-noresults");
    const wantNone = active && !matchingSections(index, query).includes(currentSection);
    if (wantNone && !none) {
      const p = document.createElement("p");
      p.className = "settings-noresults";
      p.textContent = t("settings.search.none");
      section.appendChild(p);
    } else if (!wantNone && none) {
      none.remove();
    }
  }

  // The live section is never rebuilt by typing in the search box: only `hidden`
  // flips, so unsaved input, notes and polling survive. A section's async fills
  // (rows added later) are filtered by this observer.
  let searchObserver: MutationObserver | null = null;
  let searchQueued = false;
  function watchSection(section: HTMLElement): void {
    searchObserver?.disconnect();
    searchObserver = new MutationObserver(() => {
      if (searchQueued) return;
      searchQueued = true;
      queueMicrotask(() => {
        searchQueued = false;
        if (section.isConnected) applySearchToRows(section);
      });
    });
    searchObserver.observe(section, { childList: true, subtree: true });
  }

  search.addEventListener("input", () => {
    query = search.value;
    applySearchToSidebar();
    const live = content.querySelector<HTMLElement>(".settings-section");
    if (live) applySearchToRows(live);
  });
  // Enter goes to the first matching section; typing alone never does.
  search.addEventListener("keydown", (ev) => {
    if (ev.key !== "Enter") return;
    // Enter that commits an IME composition is not a search request.
    if (ev.isComposing || ev.keyCode === 229) return;
    const keep = new Set(matchingSections(index, query));
    const first = SECTIONS.find((s) => keep.has(s.id));
    if (first && !keep.has(currentSection)) {
      ev.preventDefault();
      switchSection(first.id);
    }
  });

  function refreshChrome(): void {
    search.placeholder = t("settings.search.placeholder");
    search.setAttribute("aria-label", t("settings.search.placeholder"));
    rebuildIndex();
    title.textContent = t("settings.title");
    closeBtn.title = t("settings.close");
    closeBtn.setAttribute("aria-label", t("settings.close"));
    btn.title = t("settings.buttonTitle");
    btn.setAttribute("aria-label", t("settings.buttonTitle"));
    for (const sec of SECTIONS) {
      const b = sectionButtons.get(sec.id);
      if (!b) continue;
      paintSectionBtn(b, sec);
      b.classList.toggle(
        "settings-modal__section-btn--active",
        sec.id === currentSection,
      );
    }
  }

  function switchSection(id: SettingsSection): void {
    currentSection = id;
    refreshChrome();
    renderCurrentSection();
  }

  // Stops the Activity section's status polling when it is left or closed.
  let disposeSection: (() => void) | null = null;

  function renderCurrentSection(): void {
    disposeSection?.();
    disposeSection = null;
    searchObserver?.disconnect();
    content.innerHTML = "";
    const section = document.createElement("section");
    section.className = "settings-section";
    switch (currentSection) {
      case "general":
        renderGeneral(section);
        break;
      case "accounts":
        renderAccounts(section);
        break;
      case "canvas":
        renderCanvas(section);
        break;
      case "chat":
        renderChat(section);
        break;
      case "security":
        renderSecuritySection(section, manager, switchSection);
        break;
      case "activity":
        disposeSection = renderActivitySection(section, manager, {
          goToSecurity: () => switchSection("security"),
        });
        break;
      case "about":
        renderAboutSection(section, () => {
          hide();
          showFirstRun();
        });
        break;
      case "remote":
        disposeSection = renderRemoteSection(section);
        break;
      case "syntax":
        renderSyntax(section);
        break;
      case "shortcuts":
        renderShortcuts(section);
        break;
      case "config":
        renderConfig(section);
        break;
    }
    content.appendChild(section);
    applySearchToRows(section);
    watchSection(section);
  }

  // ── Section: Accounts ───────────────────────────────────────────────
  // Profiles pointing Claude Code (CLAUDE_CONFIG_DIR) and Codex (CODEX_HOME)
  // at separate login folders. A new account gets folders ymux picks
  // (`createAccount.ts`), so the user only names it and signs in when the
  // agent first starts; typing folders by hand is tucked under "advanced"
  // for existing logins. Edits commit on `change` (not every keystroke)
  // through `manager.setAccounts`, which persists and repaints the badges; the
  // list only re-renders on add/delete so typing never loses focus.

  function renderAccounts(host: HTMLElement): void {
    const h = document.createElement("h3");
    h.textContent = t("settings.accounts.heading");
    host.appendChild(h);
    const intro = document.createElement("p");
    intro.className = "settings-row__hint";
    intro.textContent = t("settings.accounts.hint");
    host.appendChild(intro);

    const list = manager.accounts.map((a) => ({ ...a }));
    const commit = (): void => manager.setAccounts(list.map((a) => ({ ...a })));

    const textRow = (
      label: string,
      value: string,
      placeholder: string,
      onChange: (v: string) => void,
    ): HTMLElement => {
      const row = document.createElement("div");
      row.className = "settings-row";
      const l = document.createElement("div");
      l.className = "settings-row__label";
      l.textContent = label;
      row.appendChild(l);
      const input = document.createElement("input");
      input.type = "text";
      input.className = "settings-hex-input";
      input.style.width = "100%";
      input.spellcheck = false;
      input.value = value;
      input.placeholder = placeholder;
      input.addEventListener("change", () => onChange(input.value.trim()));
      row.appendChild(input);
      return row;
    };

    const cards = document.createElement("div");
    host.appendChild(cards);

    const rebuild = (): void => {
      cards.replaceChildren();
      if (list.length === 0) {
        const empty = document.createElement("p");
        empty.className = "settings-row__hint";
        empty.textContent = t("settings.accounts.empty");
        cards.appendChild(empty);
      }
      for (const acct of list) cards.appendChild(renderCard(acct));
    };

    const renderCard = (acct: AccountProfile): HTMLElement => {
      const card = document.createElement("div");
      card.className = "account-card";

      const head = document.createElement("div");
      head.className = "settings-row account-card__head";
      const color = document.createElement("input");
      color.type = "color";
      color.className = "account-card__color";
      color.value = normalizeColor(acct.color) || "#8892a0";
      color.title = t("settings.accounts.color");
      color.addEventListener("change", () => {
        acct.color = normalizeColor(color.value);
        commit();
      });
      head.appendChild(color);
      const name = document.createElement("input");
      name.type = "text";
      name.className = "settings-hex-input";
      name.style.width = "100%";
      name.value = acct.name;
      name.placeholder = t("settings.accounts.namePlaceholder");
      name.setAttribute("aria-label", t("settings.accounts.name"));
      name.addEventListener("change", () => {
        acct.name = name.value.trim();
        commit();
      });
      head.appendChild(name);
      const del = document.createElement("button");
      del.type = "button";
      del.className = "hotkey-modal__btn";
      del.textContent = t("settings.accounts.delete");
      del.addEventListener("click", () => {
        // Asks first; resolves false when the user said no.
        void manager.deleteAccount(acct.id).then((deleted) => {
          if (!deleted) return;
          const i = list.indexOf(acct);
          if (i >= 0) list.splice(i, 1);
          rebuild();
        });
      });
      head.appendChild(del);
      card.appendChild(head);

      const advanced = document.createElement("details");
      advanced.className = "account-card__advanced";
      const summary = document.createElement("summary");
      summary.textContent = t("settings.accounts.advanced");
      advanced.appendChild(summary);
      advanced.appendChild(
        textRow(t("settings.accounts.claudeDir"), acct.claude_config_dir, "~/.claude", (v) => {
          acct.claude_config_dir = v;
          commit();
        }),
      );
      advanced.appendChild(
        textRow(t("settings.accounts.codexDir"), acct.codex_home, "~/.codex", (v) => {
          acct.codex_home = v;
          commit();
        }),
      );
      card.appendChild(advanced);
      return card;
    };

    const add = document.createElement("button");
    add.type = "button";
    add.className = "hotkey-modal__btn hotkey-modal__btn--primary";
    add.textContent = t("settings.accounts.add");
    add.addEventListener("click", () => {
      add.disabled = true;
      const name = nextAccountName(list, t("settings.accounts.defaultName"));
      void managedAccount(list, name)
        .then((profile) => {
          list.push(profile);
          commit();
          rebuild();
        })
        .catch((e) => {
          console.error("create account failed:", e);
          manager.notify(fill(t("account.createFailed"), { error: describeError(e) }));
        })
        .finally(() => {
          add.disabled = false;
        });
    });
    host.appendChild(add);
    rebuild();
  }

  // ── Section: Canvas ─────────────────────────────────────────────────
  // Surface colour, dot grid and panel shadow. Empty colour = automatic
  // (derived from the theme, `src/canvas/surface.ts`); every change is saved
  // and applied to all canvases at once.

  function renderChat(host: HTMLElement): void {
    host.classList.add("settings-chat");
    const h = document.createElement("h3");
    h.textContent = t("settings.section.chat");
    host.appendChild(h);
    const toggle = (label: string, on: boolean, set: (v: boolean) => void): HTMLInputElement => {
      const row = document.createElement("label");
      row.className = "settings-row";
      const text = document.createElement("span");
      text.className = "settings-row__label";
      text.textContent = label;
      const box = document.createElement("input");
      box.type = "checkbox";
      box.checked = on;
      box.addEventListener("change", () => set(box.checked));
      row.append(text, box);
      host.appendChild(row);
      return box;
    };
    const agents: HTMLInputElement[] = [];
    let enableColors: (on: boolean) => void = () => {};
    toggle(t("settings.chat.enable"), manager.chatEnabled, (on) => {
      manager.setChatSettings({ chat_ui: on });
      for (const box of agents) box.disabled = !on;
      enableColors(on);
    });
    const hint = document.createElement("p");
    hint.className = "settings-row__hint";
    hint.textContent = t("settings.chat.hint");
    host.appendChild(hint);
    // Product names are not translated.
    for (const [kind, name] of [["claude", "Claude Code"], ["codex", "Codex"], ["agy", "Antigravity"]]) {
      const box = toggle(`${t("settings.chat.openAs")}: ${name}`, manager.chatDefaultAgents.includes(kind), (on) => {
        const rest = manager.chatDefaultAgents.filter((a) => a !== kind);
        manager.setChatSettings({ chat_default_agents: on ? [...rest, kind] : rest });
      });
      box.disabled = !manager.chatEnabled;
      agents.push(box);
    }
    enableColors = renderChatColors(
      host,
      () => manager.chatColors,
      (patch) => manager.setChatSettings(patch),
      manager.chatEnabled,
    );
  }

  function renderCanvas(host: HTMLElement): void {
    const h = document.createElement("h3");
    h.textContent = t("settings.canvas.heading");
    host.appendChild(h);
    const cfg = manager.canvasSettings;
    const themeBg = getComputedStyle(document.documentElement).getPropertyValue("--bg").trim();
    const look = (): CanvasLook => resolveCanvasLook(themeBg, manager.canvasSettings);

    const row = (label: string): HTMLElement => {
      const r = document.createElement("div");
      r.className = "settings-row";
      const l = document.createElement("div");
      l.className = "settings-row__label";
      l.textContent = label;
      r.appendChild(l);
      host.appendChild(r);
      return r;
    };
    const toggle = (label: string, on: boolean, set: (v: boolean) => void): void => {
      const r = row(label);
      const box = document.createElement("input");
      box.type = "checkbox";
      box.checked = on;
      box.addEventListener("change", () => set(box.checked));
      r.appendChild(box);
    };
    // A colour input + hex field + "Reset to auto"; `get` is the stored value ("" = auto).
    const colourRow = (
      label: string,
      get: () => string,
      effective: () => string,
      set: (v: string) => void,
    ): (() => void) => {
      const r = row(label);
      const wrap = document.createElement("div");
      wrap.className = "settings-canvas-colour";
      const picker = document.createElement("input");
      picker.type = "color";
      picker.className = "account-card__color";
      const hex = document.createElement("input");
      hex.type = "text";
      hex.className = "settings-hex-input settings-mono";
      hex.style.width = "7em";
      hex.spellcheck = false;
      const reset = document.createElement("button");
      reset.type = "button";
      reset.className = "hotkey-modal__btn";
      reset.textContent = t("settings.canvas.reset");
      const paint = (): void => {
        const stored = validColour(get());
        picker.value = stored || effective();
        hex.value = stored;
        hex.placeholder = t("settings.canvas.auto");
        reset.disabled = stored === "";
      };
      const commit = (v: string): void => {
        set(validColour(v));
        paint();
      };
      picker.addEventListener("input", () => commit(picker.value));
      hex.addEventListener("change", () => {
        const parsed = parseColourInput(hex.value);
        if (parsed === null) {
          // Not a colour: keep the stored one, show the typed text as invalid.
          hex.setAttribute("aria-invalid", "true");
          return;
        }
        hex.removeAttribute("aria-invalid");
        commit(parsed);
      });
      reset.addEventListener("click", () => commit(""));
      wrap.append(picker, hex, reset);
      r.appendChild(wrap);
      paint();
      return paint;
    };

    let paintDots: () => void = () => {};
    colourRow(
      t("settings.canvas.bg"),
      () => manager.canvasSettings.canvas_bg ?? "",
      () => look().bg,
      (v) => {
        manager.setCanvasSettings({ canvas_bg: v });
        // The automatic dot colour follows the surface.
        paintDots();
      },
    );
    toggle(t("settings.canvas.grid"), cfg.canvas_grid !== false, (v) => manager.setCanvasSettings({ canvas_grid: v }));
    paintDots = colourRow(
      t("settings.canvas.gridColor"),
      () => manager.canvasSettings.canvas_grid_color ?? "",
      () => look().dots ?? "#808080",
      (v) => manager.setCanvasSettings({ canvas_grid_color: v }),
    );
    toggle(t("settings.canvas.shadow"), cfg.canvas_shadow !== false, (v) => manager.setCanvasSettings({ canvas_shadow: v }));
    const modeRow = row(t("settings.canvas.layoutMode"));
    const modeSel = document.createElement("select");
    modeSel.className = "settings-hex-input";
    modeSel.style.width = "auto";
    for (const [value, key] of [["canvas", "settings.canvas.layoutCanvas"], ["split", "settings.canvas.layoutSplit"]] as const) {
      const opt = document.createElement("option");
      opt.value = value;
      opt.textContent = t(key);
      opt.selected = (cfg.default_layout_mode === "split" ? "split" : "canvas") === value;
      modeSel.appendChild(opt);
    }
    modeSel.addEventListener("change", () => manager.setDefaultLayoutMode(modeSel.value === "split" ? "split" : "canvas"));
    modeRow.appendChild(modeSel);
  }

  // ── Section: General ────────────────────────────────────────────────
  function renderGeneral(host: HTMLElement): void {
    const h = document.createElement("h3");
    h.textContent = t("settings.general.heading");
    host.appendChild(h);

    const langRow = document.createElement("div");
    langRow.className = "settings-row";
    const label = document.createElement("div");
    label.className = "settings-row__label";
    label.textContent = t("settings.general.language");
    langRow.appendChild(label);
    const sel = document.createElement("select");
    sel.className = "settings-hex-input";
    sel.style.width = "auto";
    const cur = getLang();
    for (const { code, label: ll } of ALL_LANGS) {
      const opt = document.createElement("option");
      opt.value = code;
      opt.textContent = ll;
      if (code === cur) opt.selected = true;
      sel.appendChild(opt);
    }
    sel.addEventListener("change", () => setLang(sel.value as Lang));
    langRow.appendChild(sel);
    const spacer = document.createElement("div");
    langRow.appendChild(spacer);
    host.appendChild(langRow);
    host.appendChild(appearanceRow(manager.appearance, (v) => manager.setAppearance(v)));

    // Default shell for new panes / workspaces. Same value as the toolbar
    // picker; `setDefaultShell` persists it and notifies the other control.
    const shellRow = document.createElement("div");
    shellRow.className = "settings-row";
    const shellLabel = document.createElement("div");
    shellLabel.className = "settings-row__label";
    shellLabel.textContent = t("settings.general.defaultShell");
    shellRow.appendChild(shellLabel);
    const shellSel = document.createElement("select");
    shellSel.className = "settings-hex-input";
    shellSel.style.width = "auto";
    const fillShells = (): void => {
      shellSel.replaceChildren();
      for (const s of manager.allShells) {
        const opt = document.createElement("option");
        opt.value = s.name;
        opt.textContent = s.name;
        shellSel.appendChild(opt);
      }
      shellSel.value = manager.defaultShell;
    };
    fillShells();
    // Opening Settings picks up shells installed since startup.
    void manager.refreshShells().then((grew) => {
      if (grew) fillShells();
    });
    shellSel.addEventListener("change", () => {
      manager.setDefaultShell(shellSel.value);
    });
    shellRow.appendChild(shellSel);
    const shellSpacer = document.createElement("div");
    shellRow.appendChild(shellSpacer);
    host.appendChild(shellRow);

    // Terminal font size. Number input rather than a dropdown so the range
    // stays open-ended within the clamp; `setFontSize` applies it to every
    // live pane across every workspace and persists.
    const fontRow = document.createElement("div");
    fontRow.className = "settings-row";
    const fontLabel = document.createElement("div");
    fontLabel.className = "settings-row__label";
    fontLabel.textContent = t("settings.general.fontSize");
    fontRow.appendChild(fontLabel);
    const fontInput = document.createElement("input");
    fontInput.type = "number";
    fontInput.className = "settings-hex-input settings-mono";
    fontInput.style.width = "auto";
    fontInput.min = String(MIN_FONT_SIZE);
    fontInput.max = String(MAX_FONT_SIZE);
    fontInput.step = "1";
    fontInput.value = String(manager.fontSize);
    const applyFont = () => {
      manager.setFontSize(Number(fontInput.value));
      // Reflect the clamp back, so typing 200 visibly settles at the max
      // rather than leaving the field disagreeing with the terminal.
      fontInput.value = String(manager.fontSize);
    };
    fontInput.addEventListener("change", applyFont);
    fontRow.appendChild(fontInput);
    // Keep in sync when the zoom shortcuts change the size behind this panel.
    manager.onFontSizeChange = (px) => {
      fontInput.value = String(px);
    };
    const fontSpacer = document.createElement("div");
    fontRow.appendChild(fontSpacer);
    host.appendChild(fontRow);

    const storageRow = document.createElement("div");
    storageRow.className = "settings-row";
    const storageLabel = document.createElement("div");
    storageLabel.className = "settings-row__label";
    storageLabel.textContent = t("settings.general.storageAlert");
    storageRow.appendChild(storageLabel);
    const storageInput = document.createElement("input");
    storageInput.type = "number";
    storageInput.className = "settings-hex-input settings-mono";
    storageInput.style.width = "auto";
    storageInput.min = "0";
    storageInput.step = "1";
    storageInput.value = String(manager.storageAlertGb);
    storageInput.setAttribute("aria-label", t("settings.general.storageAlert"));
    storageInput.addEventListener("change", () => {
      // A cleared field is not "0 = off".
      if (storageInput.value.trim() !== "") manager.setStorageAlertGb(Number(storageInput.value));
      storageInput.value = String(manager.storageAlertGb);
    });
    storageRow.appendChild(storageInput);
    storageRow.appendChild(document.createElement("div"));
    host.appendChild(storageRow);

    const notifyRow = document.createElement("div");
    notifyRow.className = "settings-row";
    const notifyLabel = document.createElement("div");
    notifyLabel.className = "settings-row__label";
    notifyLabel.textContent = t("settings.general.notifyOnBell");
    notifyRow.appendChild(notifyLabel);
    const notifyToggle = document.createElement("input");
    notifyToggle.type = "checkbox";
    notifyToggle.checked = manager.notifyOnBell;
    notifyToggle.addEventListener("change", () => {
      manager.setNotifyOnBell(notifyToggle.checked);
    });
    notifyRow.appendChild(notifyToggle);
    const notifySpacer = document.createElement("div");
    notifyRow.appendChild(notifySpacer);
    host.appendChild(notifyRow);

    const scrollbackRow = document.createElement("div");
    scrollbackRow.className = "settings-row";
    const scrollbackLabel = document.createElement("div");
    scrollbackLabel.className = "settings-row__label";
    scrollbackLabel.textContent = t("settings.general.persistScrollback");
    scrollbackRow.appendChild(scrollbackLabel);
    const scrollbackToggle = document.createElement("input");
    scrollbackToggle.type = "checkbox";
    scrollbackToggle.checked = manager.persistScrollback;
    scrollbackToggle.addEventListener("change", () => {
      manager.setPersistScrollback(scrollbackToggle.checked);
    });
    scrollbackRow.appendChild(scrollbackToggle);
    const scrollbackSpacer = document.createElement("div");
    scrollbackRow.appendChild(scrollbackSpacer);
    host.appendChild(scrollbackRow);

    const anchorRow = document.createElement("div");
    anchorRow.className = "settings-row";
    const anchorLabel = document.createElement("div");
    anchorLabel.className = "settings-row__label";
    anchorLabel.textContent = t("settings.general.bottomAnchor");
    anchorRow.appendChild(anchorLabel);
    const anchorToggle = document.createElement("input");
    anchorToggle.type = "checkbox";
    anchorToggle.checked = manager.bottomAnchor;
    anchorToggle.addEventListener("change", () => {
      manager.setBottomAnchor(anchorToggle.checked);
    });
    anchorRow.appendChild(anchorToggle);
    const anchorSpacer = document.createElement("div");
    anchorRow.appendChild(anchorSpacer);
    host.appendChild(anchorRow);

  }

  // ── Section: Syntax Colors ──────────────────────────────────────────
  function renderSyntax(host: HTMLElement): void {
    const h = document.createElement("h3");
    h.textContent = t("settings.syntax.heading");
    host.appendChild(h);
    const desc = document.createElement("p");
    desc.textContent = t("settings.syntax.hint");
    host.appendChild(desc);

    if (!themeDraft) {
      const loading = document.createElement("p");
      loading.textContent = t("settings.syntax.loading");
      host.appendChild(loading);
      return;
    }

    for (const f of SYNTAX_FIELDS) {
      host.appendChild(buildColorRow(f.tKey, f.key));
    }

    const actions = document.createElement("div");
    actions.className = "settings-actions";

    const resetBtn = document.createElement("button");
    resetBtn.className = "settings-btn";
    resetBtn.textContent = t("settings.syntax.reset");
    resetBtn.addEventListener("click", async () => {
      try {
        themeDraft = await api.loadSyntaxTheme();
        themeDirty = false;
      } catch (e) {
        // Keep the current draft; re-render so the panel reflects it.
        console.error("loadSyntaxTheme failed:", e);
      }
      renderCurrentSection();
    });
    actions.appendChild(resetBtn);

    const saveBtn = document.createElement("button");
    saveBtn.className = "settings-btn settings-btn--primary";
    saveBtn.textContent = themeDirty
      ? t("settings.syntax.save")
      : t("settings.syntax.saved");
    saveBtn.disabled = !themeDirty;
    saveBtn.addEventListener("click", async () => {
      if (!themeDraft) return;
      try {
        await api.saveSyntaxTheme(themeDraft);
        themeDirty = false;
        renderCurrentSection();
      } catch (e) {
        console.error("saveSyntaxTheme failed:", e);
        manager.notify(fill(t("settings.syntax.saveFailed"), { error: describeError(e) }));
      }
    });
    actions.appendChild(saveBtn);
    host.appendChild(actions);
  }

  function buildColorRow(labelTKey: string, key: keyof YTheme["syntax"]): HTMLElement {
    const row = document.createElement("div");
    row.className = "settings-row";
    const label = document.createElement("div");
    label.className = "settings-row__label";
    label.textContent = t(labelTKey);
    row.appendChild(label);

    const picker = document.createElement("input");
    picker.type = "color";
    picker.className = "settings-color-picker";
    picker.value = themeDraft!.syntax[key];
    row.appendChild(picker);

    const hex = document.createElement("input");
    hex.type = "text";
    hex.className = "settings-hex-input settings-mono";
    hex.value = themeDraft!.syntax[key];
    hex.placeholder = "#rrggbb";
    row.appendChild(hex);

    picker.addEventListener("input", () => {
      hex.value = picker.value;
      if (!themeDraft) return;
      themeDraft.syntax[key] = picker.value;
      themeDirty = true;
      // Re-render only the save button enablement; cheap enough to re-render
      // the section to refresh its label.
      const saveBtn = host.parentElement?.querySelector<HTMLButtonElement>(
        ".settings-btn--primary",
      );
      if (saveBtn) {
        saveBtn.disabled = false;
        saveBtn.textContent = t("settings.syntax.save");
      }
    });
    hex.addEventListener("change", () => {
      const v = hex.value.trim();
      if (!/^#[0-9a-fA-F]{6}$/.test(v)) {
        hex.value = themeDraft!.syntax[key];
        return;
      }
      picker.value = v;
      if (!themeDraft) return;
      themeDraft.syntax[key] = v;
      themeDirty = true;
      const saveBtn = host.parentElement?.querySelector<HTMLButtonElement>(
        ".settings-btn--primary",
      );
      if (saveBtn) {
        saveBtn.disabled = false;
        saveBtn.textContent = t("settings.syntax.save");
      }
    });

    // Trick: this row's `host` reference is needed in the listeners above for
    // the saveBtn lookup; we put it on a closure via the wrapper variable.
    const host: HTMLElement = row;

    return row;
  }

  // ── Section: Shortcuts ──────────────────────────────────────────────
  function renderShortcuts(host: HTMLElement): void {
    const h = document.createElement("h3");
    h.textContent = t("settings.shortcuts.heading");
    host.appendChild(h);
    const table = document.createElement("table");
    table.className = "settings-table";
    for (const s of SHORTCUTS) {
      const tr = document.createElement("tr");
      const tdK = document.createElement("td");
      tdK.className = "keys";
      // Render for the host platform (Cmd on macOS) — SHORTCUTS stores the
      // canonical Windows form (CLAUDE.md rule 10).
      const segs = splitShortcutKeys(shortcutLabel(s.keys));
      segs.forEach((seg, i) => {
        if (i > 0) tdK.appendChild(document.createTextNode(" + "));
        const kbd = document.createElement("kbd");
        kbd.textContent = seg;
        tdK.appendChild(kbd);
      });
      tr.appendChild(tdK);
      const tdD = document.createElement("td");
      tdD.className = "desc";
      tdD.textContent = t(s.tKey);
      tr.appendChild(tdD);
      table.appendChild(tr);
    }
    host.appendChild(table);
  }

  // ── Section: Config Files ───────────────────────────────────────────
  function renderConfig(host: HTMLElement): void {
    const h = document.createElement("h3");
    h.textContent = t("settings.config.heading");
    host.appendChild(h);
    const desc = document.createElement("p");
    desc.textContent = t("settings.config.hint");
    host.appendChild(desc);

    const themeRow = document.createElement("div");
    themeRow.className = "settings-row";
    const themeLabel = document.createElement("div");
    themeLabel.className = "settings-row__label";
    themeLabel.textContent = "theme.toml";
    themeRow.appendChild(themeLabel);
    const themeBtn = document.createElement("button");
    themeBtn.className = "settings-btn";
    themeBtn.textContent = t("settings.config.open");
    themeBtn.addEventListener("click", () =>
      void api.openConfigPath("theme").catch((e) => console.error(e)),
    );
    themeRow.appendChild(themeBtn);
    const themeSpacer = document.createElement("div");
    themeRow.appendChild(themeSpacer);
    host.appendChild(themeRow);

    const dirRow = document.createElement("div");
    dirRow.className = "settings-row";
    const dirLabel = document.createElement("div");
    dirLabel.className = "settings-row__label";
    dirLabel.textContent = t("settings.config.folder");
    dirRow.appendChild(dirLabel);
    const dirBtn = document.createElement("button");
    dirBtn.className = "settings-btn";
    dirBtn.textContent = t("settings.config.openFolder");
    dirBtn.addEventListener("click", () =>
      void api.openConfigPath("folder").catch((e) => console.error(e)),
    );
    dirRow.appendChild(dirBtn);
    const dirSpacer = document.createElement("div");
    dirRow.appendChild(dirSpacer);
    host.appendChild(dirRow);
  }

  // ── show / hide ─────────────────────────────────────────────────────
  refresher = () => {
    if (isOpen && ["general", "canvas", "chat"].includes(currentSection)) renderCurrentSection();
  };

  opener = (id) => {
    search.value = "";
    query = "";
    currentSection = id;
    if (isOpen) {
      refreshChrome();
      applySearchToSidebar();
      renderCurrentSection();
    } else {
      void show();
    }
  };

  async function show(): Promise<void> {
    if (isOpen) return;
    isOpen = true;
    pushPopup();
    backdrop.classList.add("settings-backdrop--visible");
    modal.classList.add("settings-modal--visible");
    backdrop.setAttribute("aria-hidden", "false");
    search.value = "";
    query = "";
    refreshChrome();
    applySearchToSidebar();
    renderCurrentSection();
    // Lazy-load the syntax theme so the editor is populated when the
    // user clicks the Syntax Colors tab.
    if (!themeDraft) {
      try {
        themeDraft = await api.loadSyntaxTheme();
        themeDirty = false;
        if (currentSection === "syntax") renderCurrentSection();
      } catch (e) {
        console.error("loadSyntaxTheme failed:", e);
      }
    }
  }

  function hide(): void {
    if (!isOpen) return;
    isOpen = false;
    disposeSection?.();
    disposeSection = null;
    popPopup();
    backdrop.classList.remove("settings-backdrop--visible");
    modal.classList.remove("settings-modal--visible");
    backdrop.setAttribute("aria-hidden", "true");
    btn.focus();
  }

  btn.addEventListener("click", () => void show());
  backdrop.addEventListener("click", hide);
  document.addEventListener("keydown", onKey);
  function onKey(ev: KeyboardEvent): void {
    if (ev.key === "Escape" && isOpen) {
      ev.preventDefault();
      hide();
    } else if (ev.key === "Tab" && isOpen) {
      trapTab(modal, ev);
    }
  }

  const cleanupLang = onLangChange(() => {
    if (isOpen) {
      refreshChrome();
      renderCurrentSection();
    }
  });

  return () => {
    cleanupLang();
    opener = null;
    refresher = null;
    searchObserver?.disconnect();
    disposeSection?.();
    document.removeEventListener("keydown", onKey);
    btn.remove();
    backdrop.remove();
    modal.remove();
  };
}
