import { describe, expect, it } from "vitest";
import { quoteArgv } from "./managerWiring";

describe("quoteArgv for cmd", () => {
  it("refuses percent signs as well as double quotes", () => {
    expect(quoteArgv(["C:\\a\\x.exe", "100%"], "cmd")).toBeNull();
    expect(quoteArgv(["C:\\a\\x.exe", 'k="v"'], "cmd")).toBeNull();
    expect(quoteArgv(["C:\\a\\x.exe", "--b"], "cmd")).toBe('"C:\\a\\x.exe" "--b"');
  });
});
