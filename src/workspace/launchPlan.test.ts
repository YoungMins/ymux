import { describe, expect, it } from "vitest";
import { launchPlan } from "./autoResume";

describe("launchPlan", () => {
  it("a normal open resumes and runs the saved startup command", () => {
    expect(launchPlan({ autoResume: true, hiddenHydrate: false })).toEqual({ lookup: true, runStartup: true });
  });
  it("auto-resume off still runs the startup command, without the session lookup", () => {
    expect(launchPlan({ autoResume: false, hiddenHydrate: false })).toEqual({ lookup: false, runStartup: true });
  });
  it("a hidden hydrate neither resumes nor runs anything saved", () => {
    expect(launchPlan({ autoResume: true, hiddenHydrate: true })).toEqual({ lookup: false, runStartup: false });
    expect(launchPlan({ autoResume: false, hiddenHydrate: true })).toEqual({ lookup: false, runStartup: false });
  });
});
