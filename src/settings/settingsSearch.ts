// The Settings search box: pure decisions about which sections and rows match
// a query, in the language the user reads. The DOM half is in
// SettingsOverlay.ts (it hides sidebar buttons and rows).

import type { SettingsSection } from "./types";

/// Where each section's searchable text comes from: every translation key
/// under one of the `prefixes`, plus the listed single `keys` (rows that moved
/// between sections keep their old key), minus `exclude`.
export interface SectionSource {
  prefixes: readonly string[];
  keys?: readonly string[];
  exclude?: readonly string[];
}

export const SECTION_SOURCES: Record<SettingsSection, SectionSource> = {
  general: {
    prefixes: ["settings.general.", "settings.appearance."],
    exclude: [
      "settings.general.agentTracking",
      "settings.general.agentTrackingPartial",
      "settings.general.agentTrackingFailed",
      "settings.general.about",
      "settings.general.aboutText",
      "settings.general.version",
      "settings.general.rateStore",
    ],
  },
  accounts: { prefixes: ["settings.accounts."] },
  security: {
    prefixes: ["settings.security."],
    keys: [
      "settings.general.agentTracking",
      "settings.activity.selfTest",
      "settings.activity.selfTestHint",
      "autoContinue.command",
    ],
  },
  canvas: { prefixes: ["settings.canvas."] },
  chat: {
    prefixes: ["settings.chat."],
    // The preview's sample text is no setting.
    exclude: ["settings.chat.color.sampleUser", "settings.chat.color.sampleReply"],
  },
  activity: { prefixes: ["settings.activity."], exclude: ["settings.activity.selfTest", "settings.activity.selfTestHint"] },
  remote: { prefixes: ["settings.remote."] },
  syntax: { prefixes: ["settings.syntax."] },
  shortcuts: { prefixes: ["settings.shortcuts."] },
  config: { prefixes: ["settings.config."] },
  about: {
    prefixes: ["settings.about."],
    keys: ["settings.general.about", "settings.general.aboutText", "settings.general.version", "settings.general.rateStore", "onboard.title", "onboard.show"],
  },
};

/// Lower-cased, trimmed, NFC.
export function normalizeQuery(q: string): string {
  return q.normalize("NFC").trim().toLocaleLowerCase();
}

/// Every whitespace-separated word of `query` occurs in `text`.
export function textMatches(text: string, query: string): boolean {
  const words = normalizeQuery(query).split(/\s+/).filter((w) => w !== "");
  if (words.length === 0) return true;
  const hay = text.normalize("NFC").toLocaleLowerCase();
  return words.every((w) => hay.includes(w));
}

export interface SectionIndexEntry {
  id: SettingsSection;
  title: string;
  /// The visible strings of the section's rows, in the current language.
  texts: readonly string[];
}

/// Build the index for `sections` from the translation table: `keysWithPrefix`
/// lists keys, `translate` resolves one in the current language.
export function buildIndex(
  sections: readonly { id: SettingsSection; titleKey: string }[],
  keysWithPrefix: (prefix: string) => string[],
  translate: (key: string) => string,
  extra: Partial<Record<SettingsSection, readonly string[]>> = {},
): SectionIndexEntry[] {
  return sections.map(({ id, titleKey }) => {
    const src = SECTION_SOURCES[id];
    const keys = new Set<string>();
    for (const p of src.prefixes) for (const k of keysWithPrefix(p)) keys.add(k);
    for (const k of src.keys ?? []) keys.add(k);
    for (const k of src.exclude ?? []) keys.delete(k);
    return {
      id,
      title: translate(titleKey),
      texts: [...[...keys].map(translate), ...(extra[id] ?? [])],
    };
  });
}

/// The sections to keep in the sidebar for `query`: all of them for an empty
/// query, else those whose title or any row text matches.
export function matchingSections(index: readonly SectionIndexEntry[], query: string): SettingsSection[] {
  if (normalizeQuery(query) === "") return index.map((e) => e.id);
  return index.filter((e) => textMatches(e.title, query) || e.texts.some((x) => textMatches(x, query))).map((e) => e.id);
}

/// Whether one rendered row stays visible: everything shows when the query is
/// empty or the section's own title matches, else the row's text must match.
export function rowVisible(rowText: string, sectionTitle: string, query: string): boolean {
  return normalizeQuery(query) === "" || textMatches(sectionTitle, query) || textMatches(rowText, query);
}
