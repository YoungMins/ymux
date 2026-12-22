import { describe, expect, it } from "vitest";
import { modelCommand } from "./modelCommand";

const model = (id: string, effort = "") => ({ what: "model" as const, id, effort });
const eff = (id: string, effort: string) => ({ what: "effort" as const, id, effort });

describe("modelCommand", () => {
  it("spells each CLI's own command", () => {
    expect(modelCommand("claude", model("claude-opus-4-8[1m]", "high"))).toBe("/model claude-opus-4-8[1m]");
    expect(modelCommand("claude", model("claude-opus-5-5"))).toBe("/model claude-opus-5-5");
    expect(modelCommand("claude", eff("", "high"))).toBe("/effort high");
    expect(modelCommand("claude", eff("x", ""))).toBeNull();
    expect(modelCommand("codex", model("gpt-5.4", "low"))).toBe("/model gpt-5.4 --reasoning=low");
    expect(modelCommand("codex", eff("gpt-5.4", ""))).toBe("/model gpt-5.4");
    expect(modelCommand("agy", eff("gemini-4-neon", "high"))).toBe("/model gemini-4-neon-high");
    expect(modelCommand("agy", model("gemini-4-neon"))).toBe("/model gemini-4-neon");
    expect(modelCommand("gemini", model("a"))).toBeNull();
  });

  it("types nothing it has not checked", () => {
    for (const id of ["", "-x", "a b", "a\r", "a;rm", "$(x)", "a".repeat(81)]) {
      expect(modelCommand("claude", model(id))).toBeNull();
    }
    for (const e of ["High", "a b", "x\r", "a".repeat(17)]) {
      expect(modelCommand("claude", eff("m", e))).toBeNull();
      expect(modelCommand("codex", model("m", e))).toBeNull();
    }
  });
});
