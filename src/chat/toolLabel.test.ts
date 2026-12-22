// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { fileLabel, shortFolder, toolArgument, toolKind, toolLabel } from "./toolLabel";

const text = (els: HTMLElement[]): string[] => els.filter((e) => !e.classList.contains("chat-icon")).map((e) => e.textContent!);

describe("tool rows", () => {
  it("takes the tool's name off its one line", () => {
    expect(toolArgument("Bash", "Bash: npm test")).toBe("npm test");
    expect(toolArgument("Bash", "Bash")).toBe("");
    expect(toolArgument("Bash", "echo Bash: x")).toBe("echo Bash: x");
  });

  it("keeps name and argument apart and lifts the program of a command", () => {
    const label = toolLabel("shell", "Bash", "CI=1 npm test");
    expect(text(label)).toEqual(["Bash", "CI=1 npm test"]);
    expect(label[2].querySelector(".chat-tool__program")!.textContent).toBe("npm");
    expect(toolLabel("search", "Grep", "npm test")[2].querySelector(".chat-tool__program")).toBeNull();
    expect(text(toolLabel("shell", "Bash", '"C:/a b/x.exe" -v'))).toEqual(["Bash", '"C:/a b/x.exe" -v']);
  });

  it("draws Codex's and agy's subagent tools like Claude's Agent", () => {
    for (const name of ["spawn_agent", "wait_agent", "send_input", "close_agent", "multi_agent_v1__spawn_agent", "multi_agent.wait_agent", "invoke_subagent", "define_subagent", "manage_subagents", "send_message"]) {
      expect(toolKind("other", name)).toBe("agent");
    }
    expect(toolKind("other", "mcp__mail__send_message")).toBe("other");
    expect(toolKind("other", "spawn_agents_on_csv")).toBe("other");
    expect(toolKind("shell", "send_input")).toBe("shell");
  });

  it("names a file by its last folders", () => {
    expect(shortFolder("D:\\Git\\app\\src\\x.ts")).toBe("app/src");
    expect(shortFolder("C:\\x.ts")).toBe("");
    expect(text(fileLabel("/repo/src/a.ts", 2))).toEqual(["repo/src/", "a.ts +2"]);
  });
});
