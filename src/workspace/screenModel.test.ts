import { describe, expect, it } from "vitest";
import type { ModelState } from "../chat/host";
import { withScreenModel } from "./screenModel";

const model = (id: string, label: string) => ({ id, label, efforts: ["low", "medium", "high"], default_effort: "medium" });
const config = (id: string, effort = ""): ModelState["current"] => ({ id, label: id, effort, source: "config" });

const claude = (current: ModelState["current"] = null): ModelState => ({
  agent: "claude",
  models: [model("opus", "Opus 5.6"), model("claude-opus-5-5", "Opus 5.5")],
  current,
  turn: "",
});
const agy: ModelState = {
  agent: "agy",
  models: [model("gemini-4-neon", "Gemini Neon"), model("gemini-4-hydrogen", "Gemini Hydrogen")],
  current: null,
  turn: "",
};
const status = "esc to cancel                         auto · Gemini Neon · high";

describe("withScreenModel", () => {
  it("reads Claude's start header", () => {
    expect(withScreenModel(claude(), [" ▐▛███▜▌   Claude Code v2.1.400", "▝▜█████▛▘  Opus 5.6 · Claude Ultra"]).current).toEqual({
      id: "opus", label: "Opus 5.6", effort: "", source: "conversation",
    });
    expect(withScreenModel(claude(config("opus")), ["  Opus 5.5 with high effort · Claude Max"]).current).toMatchObject({
      id: "claude-opus-5-5", effort: "high",
    });
    expect(withScreenModel(claude(config("opus", "low")), ["Opus 5.6 · Claude Ultra"]).current?.effort).toBe("low");
  });

  it("reads agy's status row and header, the lowest winning", () => {
    expect(withScreenModel(agy, ["   Gemini Hydrogen (High)", "> hi", status]).current).toMatchObject({
      id: "gemini-4-neon", effort: "high",
    });
    expect(withScreenModel(agy, ["   Gemini Hydrogen (High)", "> "]).current?.id).toBe("gemini-4-hydrogen");
  });

  it("takes nothing from the user's rows, lists or unlisted names", () => {
    expect(withScreenModel(claude(), ["❯ Opus 5.6 · Claude Ultra", "Try Opus 5.6 · Claude Ultra"]).current).toBeNull();
    expect(withScreenModel(claude(), ["Opus 9 · Claude Ultra"]).current).toBeNull();
    expect(
      withScreenModel(agy, ["> Gemini Hydrogen (High)  gemini-4-hydrogen-high", "  Gemini Neon (High)  gemini-4-neon-high"]).current,
    ).toBeNull();
    expect(withScreenModel(agy, ["> say  Gemini Neon · high"]).current).toBeNull();
  });

  it("keeps a turn's record, and drops a header Claude has since changed", () => {
    const turn: ModelState["current"] = { id: "opus", label: "Opus 5.6", effort: "max", source: "conversation" };
    expect(withScreenModel(claude(turn), ["Opus 5.5 · Claude Max"]).current).toBe(turn);
    const rows = ["Opus 5.6 · Claude Max", "❯ /model claude-opus-5-5", "  ⎿  Set model to Opus 5.5"];
    expect(withScreenModel(claude(config("claude-opus-5-5")), rows).current?.source).toBe("config");
  });
});
