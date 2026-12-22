import { describe, expect, it } from "vitest";
import { buildIndex, matchingSections, normalizeQuery, rowVisible, SECTION_SOURCES, textMatches } from "./settingsSearch";
import { keysWithPrefix, setLang, t } from "../i18n/i18n";

const SECTIONS = Object.keys(SECTION_SOURCES).map((id) => ({
  id: id as keyof typeof SECTION_SOURCES,
  titleKey: `settings.section.${id}`,
}));

describe("settings search", () => {
  it("matches every word, ignoring case and surrounding space", () => {
    expect(normalizeQuery("  Remote ")).toBe("remote");
    expect(textMatches("Track Claude Code agents", "claude AGENTS")).toBe(true);
    expect(textMatches("Track Claude Code agents", "claude webhook")).toBe(false);
    expect(textMatches("anything", "   ")).toBe(true);
  });

  it("keeps all sections for an empty query and filters by title or row text", () => {
    const index = [
      { id: "general" as const, title: "General", texts: ["Language", "Font size"] },
      { id: "remote" as const, title: "Remote server", texts: ["Pair a phone"] },
    ];
    expect(matchingSections(index, "")).toEqual(["general", "remote"]);
    expect(matchingSections(index, "font")).toEqual(["general"]);
    expect(matchingSections(index, "remote")).toEqual(["remote"]);
    expect(matchingSections(index, "zzz")).toEqual([]);
  });

  it("shows every row when the section title matches, else only matching rows", () => {
    expect(rowVisible("Font size", "General", "general")).toBe(true);
    expect(rowVisible("Font size", "General", "font")).toBe(true);
    expect(rowVisible("Language", "General", "font")).toBe(false);
  });

  it("indexes the real strings by section, in the current language", () => {
    setLang("en");
    const index = buildIndex(SECTIONS, keysWithPrefix, t);
    const sections = (q: string) => matchingSections(index, q);
    // Agent tracking moved to Security & automation, not General.
    expect(sections("track claude code agents")).toContain("security");
    expect(sections("track claude code agents")).not.toContain("general");
    expect(sections("language")).toContain("general");
    expect(sections("version")).toContain("about");
    expect(sections("webhook")).toContain("activity");
    expect(sections("code in text")).toContain("chat");
    expect(sections("greeting")).not.toContain("chat");
    setLang("ko");
    const ko = buildIndex(SECTIONS, keysWithPrefix, t);
    expect(matchingSections(ko, "언어")).toContain("general");
    setLang("en");
  });

  it("has a section source for every section the panel lists", () => {
    for (const s of SECTIONS) expect(t(s.titleKey)).not.toBe(s.titleKey);
  });

  it("finds the Appearance row in General", () => {
    setLang("en");
    const idx = buildIndex(SECTIONS, keysWithPrefix, t);
    expect(matchingSections(idx, t("settings.appearance.label"))).toContain("general");
  });});
