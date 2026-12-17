import { describe, expect, it } from "vitest";
import type { AccountProfile, Workspace } from "../types";
import { newPane, paneNode } from "../layout/LayoutTree";
import { findPanelSpec, mutatePanelSpec } from "../canvas/panels";
import {
  ACCOUNT_NONE,
  clearAccountRefs,
  effectiveAccount,
  isAccountPending,
  panesNeedingAccountRestart,
  newAccountId,
  nextAccountColor,
  nextAccountName,
  normalizeColor,
  agentUsesAccounts,
  isManagedAccount,
  managedAccountRoot,
  countLiveOnAccount,
  ACCOUNT_COLORS,
  paneAccountChoices,
} from "./accountModel";

const acct = (id: string): AccountProfile => ({
  id,
  name: `n-${id}`,
  claude_config_dir: "",
  codex_home: "",
  color: "",
});

describe("effectiveAccount", () => {
  const accounts = [acct("a"), acct("b")];
  it("pane choice wins over the workspace default", () => {
    expect(effectiveAccount(accounts, "b", "a")?.id).toBe("b");
  });
  it("empty pane account inherits the workspace", () => {
    expect(effectiveAccount(accounts, "", "a")?.id).toBe("a");
    expect(effectiveAccount(accounts, undefined, "a")?.id).toBe("a");
  });
  it("none opts out of the workspace default", () => {
    expect(effectiveAccount(accounts, ACCOUNT_NONE, "a")).toBeNull();
  });
  it("nothing selected, or an unknown id, is no account", () => {
    expect(effectiveAccount(accounts, "", "")).toBeNull();
    expect(effectiveAccount(accounts, "gone", "a")).toBeNull();
    expect(effectiveAccount(accounts, "", "gone")).toBeNull();
  });
});

describe("account ids and colours", () => {
  it("ids are 8 hex chars and never collide with the none sentinel", () => {
    const id = newAccountId();
    expect(id).toMatch(/^[0-9a-f]{8}$/);
    expect(id).not.toBe(ACCOUNT_NONE);
  });
  it("normalizeColor keeps valid #rrggbb only", () => {
    expect(normalizeColor(" #FF8800 ")).toBe("#ff8800");
    expect(normalizeColor("red")).toBe("");
    expect(normalizeColor("#fff")).toBe("");
  });
});

describe("clearAccountRefs", () => {
  it("resets panels and workspaces that referenced the account, leaving others", () => {
    const p1 = newPane("bash");
    p1.account = "a";
    const p2 = newPane("bash");
    p2.account = "b";
    const p3 = newPane("bash");
    p3.account = ACCOUNT_NONE;
    const panel = (spec: typeof p1, i: number) => ({ x: i * 100, y: 0, w: 400, h: 300, z: i + 1, spec });
    const ws: Workspace[] = [
      { id: 1, name: "one", root: paneNode(p1), panels: [p1, p2, p3].map(panel), account: "a" },
      { id: 2, name: "two", root: paneNode(newPane("bash")), account: "b" },
    ];
    expect(clearAccountRefs(ws, "a")).toBe(true);
    const got = Object.fromEntries(ws[0].panels!.map((p) => [p.spec.id, p.spec.account]));
    expect(got[p1.id]).toBe("");
    expect(got[p2.id]).toBe("b");
    expect(got[p3.id]).toBe(ACCOUNT_NONE);
    expect(ws[0].account).toBe("");
    expect(ws[1].account).toBe("b");
    expect(clearAccountRefs(ws, "a")).toBe(false);
  });
});

describe("isAccountPending", () => {
  it("is false while no PTY runs, whatever is configured", () => {
    expect(isAccountPending("a", null)).toBe(false);
    expect(isAccountPending(null, null)).toBe(false);
  });
  it("is true when the configured account differs from the one it ran under", () => {
    expect(isAccountPending("a", "a")).toBe(false);
    expect(isAccountPending("b", "a")).toBe(true);
    expect(isAccountPending("a", "")).toBe(true);
  });
  it("counts switching away from an account to no account, and none to none", () => {
    expect(isAccountPending(null, "a")).toBe(true);
    expect(isAccountPending(null, "")).toBe(false);
  });
});

describe("panesNeedingAccountRestart", () => {
  it("picks running panes whose effective account changed, either direction", () => {
    const rows = [
      { id: "same", badgeId: "a", liveId: "a" },
      { id: "to-b", badgeId: "b", liveId: "a" },
      { id: "to-none", badgeId: null, liveId: "a" },
      { id: "from-none", badgeId: "a", liveId: "" },
      { id: "none-stays", badgeId: null, liveId: "" },
      { id: "not-running", badgeId: "b", liveId: null },
    ];
    expect(panesNeedingAccountRestart(rows)).toEqual(["to-b", "to-none", "from-none"]);
  });
});

describe("adding an account", () => {
  const colored = (id: string, color: string): AccountProfile => ({ ...acct(id), color });

  it("hands out the first unused palette colour", () => {
    expect(nextAccountColor([])).toBe(ACCOUNT_COLORS[0]);
    expect(nextAccountColor([colored("a", ACCOUNT_COLORS[0].toUpperCase())])).toBe(ACCOUNT_COLORS[1]);
    expect(nextAccountColor([colored("a", ACCOUNT_COLORS[1])])).toBe(ACCOUNT_COLORS[0]);
  });

  it("cycles once every colour is taken", () => {
    const all = ACCOUNT_COLORS.map((c, i) => colored(String(i), c));
    expect(nextAccountColor(all)).toBe(ACCOUNT_COLORS[all.length % ACCOUNT_COLORS.length]);
  });

  it("names the next account after the count, skipping names in use", () => {
    expect(nextAccountName([], "Account")).toBe("Account 1");
    const a = { ...acct("a"), name: "Account 2" };
    expect(nextAccountName([a], "Account")).toBe("Account 3");
    expect(nextAccountName([{ ...acct("b"), name: "Work" }], "Account")).toBe("Account 2");
  });

  it("asks for an account only for agents that read one", () => {
    expect(agentUsesAccounts("claude")).toBe(true);
    expect(agentUsesAccounts("codex")).toBe(true);
    expect(agentUsesAccounts("gemini")).toBe(false);
  });
});

describe("isManagedAccount", () => {
  const prof = (id: string, claude: string, codex: string): AccountProfile => ({
    id,
    name: "x",
    claude_config_dir: claude,
    codex_home: codex,
    color: "",
  });
  it("accepts the folders ymux made for this id (POSIX)", () => {
    expect(
      isManagedAccount(
        prof("ab12cd34", "/home/u/.config/ymux/accounts/ab12cd34/claude", "/home/u/.config/ymux/accounts/ab12cd34/codex"),
      ),
    ).toBe(true);
  });
  it("accepts Windows backslash paths", () => {
    expect(
      isManagedAccount(
        prof(
          "ab12cd34",
          "C:\\Users\\u\\AppData\\Roaming\\ymux\\accounts\\ab12cd34\\claude",
          "C:\\Users\\u\\AppData\\Roaming\\ymux\\accounts\\ab12cd34\\codex",
        ),
      ),
    ).toBe(true);
  });
  it("tolerates a trailing separator", () => {
    expect(isManagedAccount(prof("ab12cd34", "/c/accounts/ab12cd34/claude/", "/c/accounts/ab12cd34/codex\\"))).toBe(true);
  });
  it("rejects when either folder is hand-entered or empty", () => {
    expect(isManagedAccount(prof("ab12cd34", "/home/u/.claude", "/c/accounts/ab12cd34/codex"))).toBe(false);
    expect(isManagedAccount(prof("ab12cd34", "/c/accounts/ab12cd34/claude", ""))).toBe(false);
    expect(isManagedAccount(prof("ab12cd34", "", ""))).toBe(false);
  });
  it("rejects folders belonging to another id", () => {
    expect(isManagedAccount(prof("ab12cd34", "/c/accounts/ffff0000/claude", "/c/accounts/ffff0000/codex"))).toBe(false);
  });
  it("rejects swapped leaves", () => {
    expect(isManagedAccount(prof("ab12cd34", "/c/accounts/ab12cd34/codex", "/c/accounts/ab12cd34/claude"))).toBe(false);
  });
  it("rejects an id that is not a plain token", () => {
    expect(isManagedAccount(prof("", "/c/accounts//claude", "/c/accounts//codex"))).toBe(false);
    expect(isManagedAccount(prof("../x", "/c/accounts/../x/claude", "/c/accounts/../x/codex"))).toBe(false);
  });
  it("requires a whole path segment before accounts/", () => {
    expect(isManagedAccount(prof("ab12cd34", "/c/myaccounts/ab12cd34/claude", "/c/myaccounts/ab12cd34/codex"))).toBe(false);
  });
});

describe("managed account helpers", () => {
  const prof = (claude: string, codex: string): AccountProfile => ({
    id: "ab12cd34",
    name: "x",
    claude_config_dir: claude,
    codex_home: codex,
    color: "",
  });

  it("managedAccountRoot gives the account folder for either base", () => {
    expect(
      managedAccountRoot(
        prof("C:\\Users\\a\\.ymux\\accounts\\ab12cd34\\claude", "C:\\Users\\a\\.ymux\\accounts\\ab12cd34\\codex"),
      ),
    ).toBe("C:\\Users\\a\\.ymux\\accounts\\ab12cd34");
    expect(
      managedAccountRoot(
        prof("/home/a/.config/ymux/accounts/ab12cd34/claude/", "/home/a/.config/ymux/accounts/ab12cd34/codex"),
      ),
    ).toBe("/home/a/.config/ymux/accounts/ab12cd34");
    expect(managedAccountRoot(prof("~/.claude", "~/.codex"))).toBe("");
  });

  it("countLiveOnAccount counts running panes of that account only", () => {
    expect(countLiveOnAccount(["a", null, "b", "a"], "a")).toBe(2);
    expect(countLiveOnAccount([null, "b"], "a")).toBe(0);
  });
});

describe("paneAccountChoices", () => {
  const accounts = [acct("a"), { ...acct("b"), name: "" }];
  it("lists inherit, every account, then none", () => {
    expect(paneAccountChoices(accounts, "").map((c) => c.id)).toEqual(["", "a", "b", ACCOUNT_NONE]);
    expect(paneAccountChoices(accounts, "")[2].name).toBe("b");
  });
  it("marks exactly the pane's own choice", () => {
    const current = (p: string | undefined) => paneAccountChoices(accounts, p).filter((c) => c.current).map((c) => c.id);
    expect(current("a")).toEqual(["a"]);
    expect(current(ACCOUNT_NONE)).toEqual([ACCOUNT_NONE]);
    expect(current("")).toEqual([""]);
    expect(current(undefined)).toEqual([""]);
  });
  it("treats a deleted account as inherit", () => {
    expect(paneAccountChoices(accounts, "gone").find((c) => c.current)?.id).toBe("");
  });
  it("a choice written through the canvas path lands in the panel's spec", () => {
    const p = newPane("bash");
    const w: Workspace = {
      id: 1, name: "w", root: paneNode(newPane("bash")),
      panels: [{ x: 0, y: 0, w: 400, h: 300, z: 1, spec: p }],
    };
    expect(mutatePanelSpec(w, p.id, (s) => { s.account = "a"; })).toBe(true);
    expect(findPanelSpec(w, p.id)?.account).toBe("a");
    expect(paneAccountChoices(accounts, findPanelSpec(w, p.id)?.account).find((c) => c.current)?.id).toBe("a");
  });
});
