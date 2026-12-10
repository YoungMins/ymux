# Phone start/stop of link conversations (Plan C) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A paired phone can start a link conversation from a pane (with an opening prompt) and stop every chain a pane is in, through a new sealed op `link`. The `list`/`panes` pane entries gain `links: {out, active}` so the PWA knows when to show the buttons.

**Architecture:** The desktop stays the only authoriser (rule 19). The Rust side covers the new op: shape, `clean_prompt`, a capability that depends on the action (checked inside `Sessions::authorise`), the `!` refusal and the reply allow-list. The page then carries the op out through two new `RemoteHost` members. `WorkspaceManager.remoteHost()` adapts those members onto the start/stop methods from Plan A (see its Interfaces). The relay is unchanged: it forwards sealed bodies and never reads op names. In `D:\Git\yMux-Server`, only PROTOCOL.md and the PWA change.

**Tech Stack:** Rust (serde_json), TypeScript + vitest (ymux page and yMux-Server PWA).

**Spec:** `docs/superpowers/specs/2026-12-10-link-followups-design.md`, item 5 plus "Calls made after the builder check". CLAUDE.md rule 19 is binding.

**Runs after Plan A.** Plan A adds and names the `WorkspaceManager` methods that (a) start a chain for a pane with a prompt, returning started/none/busy, and (b) stop every chain a pane is in. Today only `wireLinks().start(paneId, prompt): boolean` (`src/canvas/linkWiring.ts`) and `LinkRouter.inChain(paneId)` / `endChainOf(paneId, state)` exist. Only Task 4 touches Plan A's names.

## Global Constraints

- Rule 19: every path goes through `authorise`. No plaintext command. The relay never reads a body. The page can never answer `refused`. Rust answers it, the same way as for `prompt`.
- Op `link` fields are `{pane, action: "start"|"stop", text?}`. `start` needs capability `prompt`. `stop` needs `respond`.
- `start.text` goes through `clip::clean_prompt` and the `!` refusal (`clip::starts_with_bang`, in the engine). The length limit is that of `prompt`: `PROMPT_MAX_CHARS` = 16000 chars. Text that is blank after cleaning is `bad_request`.
- Results:
  - `started`: the opening prompt is queued.
  - `stopped`
  - `none`: start found no enabled outgoing links; stop found the pane in no chain.
  - `busy`: the pane is already in any running chain, whatever its position.
  - `gone`
  - `failed`: the prompt queue refused, or the page failed. This is a plan decision: the spec gives no result for a full queue or a page exception.
  - `refused`: Rust only.
- Phone start is the same as the desktop's start. A busy agent is queued, not refused. The page applies no fit or dialog pre-check: the binding "Calls made after the builder check" overrides the Design section's "follows `sendToPane`'s pre-checks". The page does keep two checks: the `deadline_ms` check, and "the pane has an agent", otherwise `gone` (never queue into a plain shell, as for `prompt`).
- `stop_all` is NOT added. The router's `stopAll` is global, not per workspace, so it is not trivial.
- `list`/`panes`:
  - Shape: `links: {out: <int 0..999>, active: <bool>}`, rebuilt field by field in Rust (`clip::panes`), numbers and booleans only.
  - When the field is sent: only when the page supplied a well-formed object, so the sealed `panes` fixture (`src-tauri/src/remote/fixtures/sealed_panes.json`, copied verbatim from yMux-Server) stays byte-identical.
  - `out` counts enabled outgoing links (`l.enabled && l.from === pane`).
  - `active` is `LinkRouter.inChain(pane)`.
- Audit: each accepted `link` is a write and gets its own audit line, never the per-minute read aggregate.
- Link text is never logged and never in `Debug` (rule 19 `chat::last` note).
- yMux-Server: new branch `feat/link-op` from `main` in `D:\Git\yMux-Server`, committed, NOT pushed or deployed. The server's Rust code is unchanged: a grep of `src/` for op names (`"op"`, `"prompt"`, `"interrupt"`) finds nothing.
- PWA:
  - It shows the link buttons only when the pane entry has `links`.
  - An `unknown_op` reply to `link` shows a short "desktop too old" note.
  - Every new string goes into all 13 languages (`en, ko, ja, zh, hi, es, fr, ar, pt, ru, tr, de, vi`).
- ymux commits end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`. Never stage `.omc/`, `.superpowers/`, `.omo/` or `.github/release-notes/`.
- CLAUDE.md and README are not touched here: Plan D documents op `link` and `list.links`.

## Review Focus

1. **Start on a pane with no agent, or one whose workspace was never opened.** Expected: `gone`, and nothing queued into a shell. Pinned in Task 3 (`link start on a pane without an agent is gone and queues nothing`).
2. **Start from a `respond`-capability device, including one whose text starts with `!`.** Expected: `forbidden` (counted), never `refused` and never reaching the page. Pinned in Task 2 (`link_capability_depends_on_the_action`, `a_respond_device_sending_a_bang_start_is_forbidden_not_refused`).
3. **Old peers.**
   - Old PWA with a new desktop: `links` is extra and ignored.
   - New PWA with an old desktop: no `links`, so the buttons are hidden; `unknown_op` shows the note.
   - The `panes` vector must stay byte-identical.
   - Pinned in Task 1 (`fixture_tests` unchanged, `panes_without_links_serialize_as_before`) and Task 6 (`linkButtons` hidden without `links`).
4. **A chain that starts or stops on the desktop must reach the phone's list.** Otherwise the Stop button goes stale. Pinned in Task 4 (`remoteWiring.test.ts`: a link change pushes the new `links`).
5. **Double-tapped Start, or Start while a reply is unconfirmed.** Expected: the second start is `busy`, and the PWA never re-sends a write on its own. Pinned in Task 3 (`busy` mapping) and Task 5 (`link` is not in `isRead`).

---

### Task 1: Rust protocol shapes: `Op::Link`, `Request::Link`, `Pane.links`, reply allow-list

**Files:**
- Modify: `src-tauri/src/remote/proto.rs`: `Op` (l.116-170), `Request` (l.320-425), `parse_request` (l.444-647), `Pane` (l.651-669); tests module (l.~840+).
- Modify: `src-tauri/src/remote/clip.rs`: `panes()` (l.310-343), `reply_data()` (l.587-603); tests (l.~1350-1410).

**Interfaces:**
- Produces:
  - `proto::Op::Link`, with `as_str() == "link"`, `Op::parse("link")`, and `Op::Link.needs() == Cap::Respond` (the floor; Task 2 adds the per-action check).
  - `pub enum LinkAction { Start { text: String }, Stop }`:
    - derive `Clone, PartialEq`;
    - a hand-written `Debug` that prints `Start { text: <n chars> }` / `Stop` and never the text (rule 19; the same pattern as `upload::Blob`).
  - `Request::Link { pane: String, action: LinkAction }`.
  - `Request::needs(&self) -> Cap`: `Prompt` for `Link { action: Start{..} }`, otherwise `self.op().needs()`.
  - `Request::event` for link:
    - start: `{"id","op":"link","pane","action":"start","text"}`
    - stop: `{"id","op":"link","pane","action":"stop"}`
  - `pub struct PaneLinks { pub out: u32, pub active: bool }` (Serialize).
  - `Pane.links: Option<PaneLinks>` with `#[serde(skip_serializing_if = "Option::is_none")]`.
  - `clip::reply_data(Op::Link, _)` allows exactly `["started","stopped","none","busy","gone","failed"]`.

- [ ] **Step 1: Write the failing tests** in `proto.rs` tests:

```rust
#[test]
fn link_parses_start_and_stop() {
    assert_eq!(Op::parse("link"), Some(Op::Link));
    assert_eq!(Op::Link.as_str(), "link");
    assert_eq!(Op::Link.needs(), Cap::Respond);
    let s = parse_request(&json!({"op":"link","pane":P,"action":"start","text":"a\u{1b}[2Jb\r\nc"})).unwrap();
    assert_eq!(s, Request::Link { pane: P.into(), action: LinkAction::Start { text: "a[2Jb\nc".into() } });
    assert_eq!(s.needs(), Cap::Prompt);
    assert_eq!(s.pane(), P);
    assert_eq!(s.event(7), json!({"id":7,"op":"link","pane":P,"action":"start","text":"a[2Jb\nc"}));
    let t = parse_request(&json!({"op":"link","pane":P,"action":"stop"})).unwrap();
    assert_eq!(t.needs(), Cap::Respond);
    assert_eq!(t.event(8), json!({"id":8,"op":"link","pane":P,"action":"stop"}));
}

#[test]
fn bad_link_requests_are_bad_request() {
    for bad in [
        json!({"op":"link","pane":P}),
        json!({"op":"link","pane":P,"action":"stop_all"}),
        json!({"op":"link","pane":"nope","action":"stop"}),
        json!({"op":"link","pane":P,"action":"start"}),
        json!({"op":"link","pane":P,"action":"start","text":""}),
        json!({"op":"link","pane":P,"action":"start","text":" \u{1b}\r\n "}),
        json!({"op":"link","pane":P,"action":"start","text":"x".repeat(PROMPT_MAX_CHARS + 1)}),
        json!({"op":"link","pane":P,"action":"start","text":7}),
        json!({"op":"link","pane":P,"action":"stop","text":"hi"}),
    ] {
        assert_eq!(parse_request(&bad), Err(Code::BadRequest), "{bad}");
    }
    assert!(parse_request(&json!({"op":"link","pane":P,"action":"start","text":"x".repeat(PROMPT_MAX_CHARS)})).is_ok());
}

#[test]
fn link_text_never_reaches_debug() {
    let r = parse_request(&json!({"op":"link","pane":P,"action":"start","text":"secret plan"})).unwrap();
    let d = format!("{r:?}");
    assert!(!d.contains("secret"), "{d}");
    assert!(d.contains("11 chars"), "{d}");
}
```

(`P` is the module's existing pane-uuid test constant. If it is named differently, use that name.)

In `clip.rs` tests:

```rust
#[test]
fn link_replies_allow_only_the_link_results() {
    for r in ["started","stopped","none","busy","gone","failed"] {
        assert_eq!(reply_data(Op::Link, &json!({"result": r})), Some(json!({"result": r})));
    }
    for r in ["refused","sent","queued","missing"] {
        assert_eq!(reply_data(Op::Link, &json!({"result": r})), None, "{r}");
    }
}

#[test]
fn pane_links_are_rebuilt_field_by_field() {
    let base = json!({"pane":P,"ws":"w","title":"t","kind":"claude","status":"idle","since_ms":0,"queued":0});
    let with = |l: Value| { let mut p = base.clone(); p["links"] = l; panes(&json!([p])).unwrap().remove(0).links };
    assert_eq!(with(json!({"out":2,"active":true,"x":"leak"})), Some(PaneLinks { out: 2, active: true }));
    assert_eq!(with(json!({"out":100000,"active":false})), Some(PaneLinks { out: 999, active: false }));
    assert_eq!(with(json!({"out":"2","active":true})), None);
    assert_eq!(with(json!({"out":1,"active":"yes"})), None);
    assert_eq!(with(json!([1, true])), None);
    assert_eq!(panes(&json!([base.clone()])).unwrap()[0].links, None);
}

#[test]
fn panes_without_links_serialize_as_before() {
    let p = panes(&json!([{"pane":P,"ws":"w","title":"t","kind":"","status":"none","since_ms":0,"queued":0}])).unwrap();
    assert!(serde_json::to_value(&p[0]).unwrap().get("links").is_none());
}
```

- [ ] **Step 2: Run them and see them fail to compile**

Run: `cargo test --no-default-features --lib -p ymux remote::`
Expected: compile errors (`Op::Link`, `LinkAction` and `PaneLinks` are not defined).

- [ ] **Step 3: Implement.**
  - **`Op`:**
    - Add `Op::Link` to `parse`, `as_str` and `needs` (`Op::Answer | Op::Interrupt | Op::Link => Cap::Respond`).
    - Replace the stale "The seven ops there are" doc comment with a count-free "The ops there are." (there are already eight).
    - Doc-comment `Link`: starts or stops agent-link conversations, carried out by the page.
  - **`Request`:**
    - Add `Request::Link`, with `op()` and `pane()` arms.
    - Add `needs()`.
    - In `event()`, include `text` only for `Start`.
  - **`parse_request`, `Op::Link`:**
    - `action` must be the string `"start"` or `"stop"`, else `BadRequest`.
    - For start, `text` must be a string. Check its raw `chars().count()` against `PROMPT_MAX_CHARS` before cleaning (as `Prompt` does), then run `super::clip::clean_prompt`. Text that is blank after `trim()` is `BadRequest`.
    - For stop, a present `text` key (any value, `null` included) is `BadRequest`.
    - `pane` comes from `pane_field`.
  - **`clip::panes`:** set `links` only when `p.get("links")` is an object whose `out` is a JSON integer (`as_u64`, then `.min(999)`) and whose `active` is a JSON bool. Otherwise `None`.
  - **`clip::reply_data`:** add the `Op::Link` arm. Comment that `refused` is Rust's own answer, as for `Prompt`.

- [ ] **Step 4: Run tests and see them pass, fixture included**

Run: `cargo test --no-default-features --lib -p ymux remote::`
Expected: PASS, including `remote::fixture_tests` (the sealed `panes` vector is unchanged because `links` is `None` there).

- [ ] **Step 5: Commit**

```bash
git add src-tauri/src/remote/proto.rs src-tauri/src/remote/clip.rs
git commit -m "Remote: op link (start/stop) and pane links in the protocol shapes"
```

---

### Task 2: Authorisation, `!` refusal and audit for `link`

**Files:**
- Modify: `src-tauri/src/remote/session.rs`: step 6 of `authorise` (l.296-304); the cap×op table test (l.~545-575).
- Modify: `src-tauri/src/remote/audit.rs`: `Entry.op` doc comment (l.20-21), which gains `link`.
- Modify: `src-tauri/src/remote/engine.rs`: the bang check in `on_command` (l.942-951); tests near `a_bang_prompt_is_refused_in_rust_without_asking_the_page` (l.3336) and `accepted_reads_are_one_counted_line_but_every_write_has_its_own` (l.2730).

**Interfaces:**
- Consumes: Task 1's `Request::needs()`, `Request::Link`, `LinkAction`.
- Produces:
  - `authorise` returns `Decision::Reject { code: Forbidden }` when `cap < request.needs()` after a successful parse.
  - The engine answers `{"result":"refused"}` for a `Link { action: Start { text } }` with `clip::starts_with_bang(&text)`, before any page request.

- [ ] **Step 1: Write the failing tests**

In `session.rs`, extend the `all(pane)` list of the cap×op table test with:

```rust
json!({"op":"link","pane":pane,"action":"stop"}),
json!({"op":"link","pane":pane,"action":"start","text":"go"}),
```

and the allowed rows with:

```rust
("view",    [true, true, false, false, false, false, false]),
("respond", [true, true, true,  true,  false, true,  false]),
("prompt",  [true, true, true,  true,  true,  true,  true ]),
```

Add as `link_capability_depends_on_the_action`:
- a `respond` device sending a malformed start (`"text":""`) gets `BadRequest` (the floor passes, then the fields fail);
- a `view` device sending the same gets `Forbidden`.

In `engine.rs`:

```rust
#[test]
fn a_bang_link_start_is_refused_in_rust_without_asking_the_page() {
    let mut r = Rig::new("prompt");
    for text in ["!rm -rf /", "  \n\t!ls", "\u{200B}!x"] {
        let out = r.cmd(json!({"op":"link","pane":PANE,"action":"start","text":text}), NOW);
        assert!(!has_request(&out), "{text:?}");
        assert_eq!(r.reply(&out)["data"], json!({"result":"refused"}), "{text:?}");
    }
    let out = r.cmd(json!({"op":"link","pane":PANE,"action":"start","text":"say hi!"}), NOW);
    assert!(has_request(&out));
}

#[test]
fn a_respond_device_sending_a_bang_start_is_forbidden_not_refused() {
    let mut r = Rig::new("respond");
    let out = r.cmd(json!({"op":"link","pane":PANE,"action":"start","text":"!ls"}), NOW);
    assert!(!has_request(&out));
    assert_eq!(r.opened(&out)[0]["code"], "forbidden");
}

#[test]
fn the_page_cannot_make_the_desktop_say_refused_for_link() {
    let mut r = Rig::new("prompt");
    let out = r.cmd(json!({"op":"link","pane":PANE,"action":"start","text":"hi"}), NOW);
    let id = request_id(&out);
    r.e.frontend_reply(id, &json!({"result":"refused"}), NOW);
    let out = r.e.drain();
    assert_eq!(r.reply(&out)["code"], "internal");
}

#[test]
fn an_accepted_link_write_has_its_own_audit_line() {
    let mut r = Rig::new("respond");
    let out = r.cmd(json!({"op":"link","pane":PANE,"action":"stop"}), NOW);
    r.e.frontend_reply(request_id(&out), &json!({"result":"stopped"}), NOW + 1);
    let a = audits(&r.e.drain());
    assert_eq!((a[0].op, a[0].code, a[0].count), ("link", "ok", 1));
}
```

`audit::Entry.op` is `&'static str`, and its doc comment lists the fixed op words. Add `link` to that comment.

- [ ] **Step 2: Run them and see them fail**

Run: `cargo test --no-default-features --lib -p ymux remote::`
Expected: FAIL. The table row for respond+start allows it (no per-action check yet), and the bang start reaches the page.

- [ ] **Step 3: Implement.**
  - In `session.rs`, step 6, after `Ok(request)`: if the device's parsed `Cap` is below `request.needs()`, return `fail(Code::Forbidden)`. Add a comment that `link` is the one op whose capability depends on its fields.
  - In `engine.rs`, extend the existing bang check to `Request::Link { action: LinkAction::Start { text }, .. }`, using the same `reject_note(now, device_id, "refused")` and reply.
  - Nothing else in the engine changes. An accepted `link` takes an in-flight slot, goes to the page as `Out::Request` with `deadline_ms`, and gets an individual audit line from `answer()`'s write branch.

- [ ] **Step 4: Run the remote tests and see them pass**

Run: `cargo test --no-default-features --lib -p ymux remote::`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src-tauri/src/remote/session.rs src-tauri/src/remote/engine.rs
git commit -m "Remote: link start needs prompt, stop needs respond; ! start refused in Rust"
```

---

### Task 3: Page side: `link` op in `remoteOps`, `links` in the pane list, types

**Files:**
- Modify: `src/types.ts`: `RemoteOp` (l.419), `RemoteRequest` (l.423), `RemotePane` (l.443).
- Modify: `src/remote/remoteModel.ts`: `RemoteListInput` (l.22-39), `buildPaneList` (l.112-141), plus a new `LinkResult` type.
- Modify: `src/remote/remoteOps.ts`: `RemoteHost`, a new `link()` function, `FAILURE`, `handleRequest`.
- Test: `src/remote/remote.test.ts`: `fakeHost` (l.425) and new `describe("link")`; `buildPaneList` cases.

**Interfaces:**
- Consumes: the Rust event payload from Task 1, `{id, op:"link", pane, action, text?, deadline_ms}`.
- Produces:
  - In `types.ts`:
    - `RemoteOp` gains `"link"`.
    - `RemoteRequest.action?: "start" | "stop"`.
    - `RemotePane.links?: { out: number; active: boolean }`.
  - In `remoteModel.ts`:
    - `export type LinkResult = "started" | "stopped" | "none" | "busy" | "gone" | "failed"`.
    - `RemoteListInput.links?: (id: Uuid) => { out: number; active: boolean } | null`. It is optional like `account?`: absent means no `links` field.
  - `RemoteHost` gains:
    - `linkStart(id: Uuid, text: string): "started" | "none" | "busy" | "failed"`
    - `linkStop(id: Uuid): "stopped" | "none"`
  - In `remoteOps.ts`: `export function link(host: RemoteHost, id: Uuid, action: unknown, text: unknown, deadlineMs?: number, now: () => number = Date.now): LinkResult`.

- [ ] **Step 1: Write the failing tests** in `remote.test.ts`.

Give `fakeHost` new options `linkStart?: "started" | "none" | "busy" | "failed"` and `linkStop?: "stopped" | "none"`. It records calls in `linkCalls: string[]` (`"start:<id>:<text>"`, `"stop:<id>"`).

```ts
describe("link", () => {
  const T = () => ({ a: fakeTerm([]) });
  const L = (host: RemoteHost, r: Record<string, unknown>) => handleRequest(host, req({ op: "link", pane: "a", ...r }));

  it("starts through the host and passes its answer on", async () => {
    for (const ans of ["started", "none", "busy", "failed"] as const) {
      const host = fakeHost({ terminals: T(), linkStart: ans });
      expect(await L(host, { action: "start", text: "plan it" })).toEqual({ result: ans });
      expect(host.linkCalls).toEqual(["start:a:plan it"]);
    }
  });

  it("starts even while the agent works or shows a dialog: started means queued", async () => {
    const host = fakeHost({ terminals: T(), phase: "working", linkStart: "started" });
    expect(await L(host, { action: "start", text: "go" })).toEqual({ result: "started" });
    const blocked = fakeHost({ terminals: T(), phase: "waiting", linkStart: "started" });
    expect(await L(blocked, { action: "start", text: "go" })).toEqual({ result: "started" });
  });

  it("link start on a pane without an agent is gone and queues nothing", async () => {
    const noAgent = fakeHost({ terminals: T(), phase: "none", linkStart: "started" });
    expect(await L(noAgent, { action: "start", text: "go" })).toEqual({ result: "gone" });
    const noTerm = fakeHost({ linkStart: "started" });
    expect(await L(noTerm, { action: "start", text: "go" })).toEqual({ result: "gone" });
    expect([...noAgent.linkCalls, ...noTerm.linkCalls]).toEqual([]);
  });

  it("refuses blank, oversize or late starts without calling the host", async () => {
    const host = fakeHost({ terminals: T(), linkStart: "started" });
    expect(await L(host, { action: "start", text: "  " })).toEqual({ result: "failed" });
    expect(await L(host, { action: "start", text: "x".repeat(16001) })).toEqual({ result: "failed" });
    expect(await L(host, { action: "start", text: "go", deadline_ms: Date.now() - 1 })).toEqual({ result: "failed" });
    expect(await L(host, { action: "nope" })).toEqual({ result: "failed" });
    expect(host.linkCalls).toEqual([]);
  });

  it("stops through the host; a pane with no terminal is gone", async () => {
    expect(await L(fakeHost({ terminals: T(), linkStop: "stopped" }), { action: "stop" })).toEqual({ result: "stopped" });
    expect(await L(fakeHost({ terminals: T(), linkStop: "none" }), { action: "stop" })).toEqual({ result: "none" });
    expect(await L(fakeHost({ linkStop: "stopped" }), { action: "stop" })).toEqual({ result: "gone" });
  });

  it("answers failed when the host throws", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const host = { ...fakeHost({ terminals: T() }), linkStart: () => { throw new Error("boom"); } };
    expect(await L(host, { action: "start", text: "go" })).toEqual({ result: "failed" });
  });
});
```

In `describe("buildPaneList")`:

```ts
it("adds links only when the input supplies them", () => {
  const plain = buildPaneList(input({ specs: [term("a")], agents: { a: claude("idle") } }));
  expect("links" in plain[0]).toBe(false);
  const withLinks = buildPaneList({
    ...input({ specs: [term("a"), term("b")], agents: { a: claude("idle"), b: claude("idle") } }),
    links: (id) => (id === "a" ? { out: 2, active: true } : null),
  });
  expect(withLinks[0].links).toEqual({ out: 2, active: true });
  expect("links" in withLinks[1]).toBe(false);
});
```

- [ ] **Step 2: Run them and see them fail**

Run: `npx vitest run src/remote/remote.test.ts`
Expected: FAIL. The `link` op falls to `default` and returns `failed`, and `links` is never set.

- [ ] **Step 3: Implement.**
  - **`link()`:**
    - `action === "start"`, checked in this order:
      1. `text` must be a string, non-blank and at most `MAX_PROMPT_CHARS`, else `"failed"`.
      2. `deadlineMs` passed: `"failed"`.
      3. `host.terminal(id)` null: `"gone"`.
      4. `host.phase(id) === "none"`: `"gone"`.
      5. Otherwise return `host.linkStart(id, text)`.
    - `action === "stop"`: `host.terminal(id)` null is `"gone"`, else return `host.linkStop(id)`.
    - Any other action: `"failed"`.
    - The doc comment states that no fit or dialog pre-check is made, because a start is queued like the desktop's.
  - **`handleRequest`:** add `case "link"`, which passes `req.action`, `req.text` and `req.deadline_ms`.
  - **`FAILURE`:** add `link: { result: "failed" }`.
  - **`buildPaneList`:** `const l = input.links?.(spec.id); if (l) entry.links = { out: l.out, active: l.active };`.

- [ ] **Step 4: Run tests and the type check**

Run: `npx vitest run src/remote/remote.test.ts`, then `npx tsc --noEmit`.
Expected: the tests PASS. tsc reports only that `WorkspaceManager.remoteHost()` lacks `linkStart`/`linkStop`; Task 4 fixes that.

- [ ] **Step 5: Commit.** Tasks 3 and 4 commit together, at the end of Task 4, so that every commit type-checks. Stage these files now and commit in Task 4 Step 5:

```bash
git add src/types.ts src/remote/remoteModel.ts src/remote/remoteOps.ts src/remote/remote.test.ts
```

---

### Task 4: Wire the host to Plan A's link control and push list changes

**Files:**
- Modify: `src/workspace/WorkspaceManager.ts`: `remoteHost()` (l.2399+), its `inputOf` (list input) and returned object.
- Modify: `src/remote/remoteWiring.ts`: the `offs` array (l.66-73).
- Create: `src/remote/remoteWiring.test.ts`.

**Interfaces:**
- Consumes:
  - The start/stop methods from Plan A (see its Interfaces): start a chain for a pane with a prompt (started/none/busy), and stop every chain a pane is in.
  - `this.linkCtl.router.inChain(paneId)`.
  - `this.linksOfPane(paneId)`.
  - `manager.onLinksChange(cb): () => void` (exists, l.2567).
  - `startRemote(manager)` (`remoteWiring.ts`).
- Produces:
  - `RemoteHost.linkStart` / `linkStop` implemented.
  - `RemoteListInput.links` supplied for every pane.
  - A list push on every link or chain change.

- [ ] **Step 1: Write the failing test** `src/remote/remoteWiring.test.ts`. It proves that a link change on the desktop pushes the list.
  - Mock `../ipc/bridge`, following the `vi.mock` in `src/settings/RemoteSection.test.ts`:
    - `remoteApi.status` resolves `{ state: "online", ... }`.
    - `remoteApi.publishPanes` is a `vi.fn()` resolving `undefined`.
    - Every `on*` listener resolves a no-op unlisten.
  - Build a fake manager. Its `remoteHost()` returns a host whose `listInput()` yields one pane with `links` read from a mutable variable. `onTreeChange`, `onInboxChange` and `onRemoteWake` return no-op unsubscribes. `onLinksChange(cb)` stores `cb`.
  - Run `startRemote(fake as never)` and flush promises, so the `refresh()` status call settles.
  - Set the variable to `{ out: 1, active: true }`, call the stored callback, then flush timers (`vi.useFakeTimers()` + `vi.advanceTimersByTime(PUBLISH_DEBOUNCE_MS)` if needed).
  - Expect the last `publishPanes` call's first pane to have `links` equal to `{ out: 1, active: true }`.
  - Also assert the stored callback is not `undefined`. This fails today: nothing subscribes to `onLinksChange`.

- [ ] **Step 2: Run it and see it fail**

Run: `npx vitest run src/remote/remoteWiring.test.ts`
Expected: FAIL, because the callback was never registered.

- [ ] **Step 3: Implement in `WorkspaceManager.remoteHost()`:**
  - In `inputOf`, add `links: (id) => ({ out: this.linksOfPane(id).filter((l) => l.enabled && l.from === id).length, active: this.linkCtl.router.inChain(id) })`.
  - Add `linkStart: (id, text) => ...`. It calls Plan A's start method and returns its `started`/`none`/`busy` as is. Any other outcome becomes `"failed"`: a refused queue (today `linkCtl.start` returning `false`), or a thrown error.
    - Do not re-check `canStartLinkConversation` here. Plan A's method owns the `none`/`busy` rules (none = no enabled outgoing links; busy = `inChain`, whatever the position).
    - If Plan A's Interfaces do not expose a `none`/`busy` result after all, compute them here in that order before calling `linkCtl.start`.
  - Add `linkStop: (id) => ...`. It calls Plan A's stop-every-chain-of-pane method and returns `"stopped"` if the pane was in a chain, else `"none"`.
    - If Plan A's method returns nothing, read `this.linkCtl.router.inChain(id)` before calling it.
  - In `remoteWiring.ts`, add `manager.onLinksChange(onChange)` to `offs`. Comment: a chain started or stopped on the desktop, or a link added, removed or toggled, changes `links`.

- [ ] **Step 4: Run the full frontend gates**

Run: `npx tsc --noEmit`, then `npx vitest run`.
Expected: no tsc errors, all tests PASS.

- [ ] **Step 5: Commit**

```bash
git add src/workspace/WorkspaceManager.ts src/remote/remoteWiring.ts src/remote/remoteWiring.test.ts
git commit -m "Remote: op link on the page (start/stop via link control), pane links in the list"
```

---

### Task 5: yMux-Server: PROTOCOL.md and the PWA protocol layer

Work in `D:\Git\yMux-Server`. First: `git checkout main && git checkout -b feat/link-op`.

**Files:**
- Modify: `PROTOCOL.md`, section 5.2: the capability table, the `Pane` bullet, and a new `link` bullet. Also the sentence "There is no op for raw keys, creating or closing panes, or reading files" stays true; leave it.
- Modify: `web/src/protocol/messages.ts`: `Pane` (l.26), `Cmd` (l.84-92), `parsePane` (l.239-255), `validateCmd` (l.481+).
- Test: `web/src/protocol/protocol.test.ts`.
- Check only: `web/src/protocol/router.ts` `isRead` (l.36). `link` must NOT be added (it is a write).

**Interfaces:**
- Produces:
  - `Pane.links?: { out: number; active: boolean }`.
  - `Cmd` gains `| { op: "link"; pane: string; action: "start"; text: string } | { op: "link"; pane: string; action: "stop" }`.
  - `export const LINK_RESULTS = ["started", "stopped", "none", "busy", "gone", "failed", "refused"] as const`.

- [ ] **Step 1: Write the failing tests** in `protocol.test.ts`:

```ts
it("validates link commands", () => {
  expect(validateCmd({ op: "link", pane: PANE, action: "start", text: "plan" })).toBeNull();
  expect(validateCmd({ op: "link", pane: PANE, action: "stop" })).toBeNull();
  expect(validateCmd({ op: "link", pane: PANE, action: "start", text: "  " })).toBe("bad_request");
  expect(validateCmd({ op: "link", pane: PANE, action: "start", text: "x".repeat(16001) })).toBe("bad_request");
  expect(validateCmd({ op: "link", pane: "x", action: "stop" })).toBe("bad_request");
  expect(validateCmd({ op: "link", pane: PANE, action: "stop", text: "hi" } as never)).toBe("bad_request");
  expect(validateCmd({ op: "link", pane: PANE, action: "stop_all" } as never)).toBe("bad_request");
});

it("keeps pane links only when well-formed", () => {
  const p = { pane: PANE, ws: "w", title: "t", kind: "claude", status: "idle", since_ms: 0, queued: 0 };
  expect(parsePane({ ...p, links: { out: 2, active: true } })?.links).toEqual({ out: 2, active: true });
  expect(parsePane({ ...p, links: { out: "2", active: true } })?.links).toBeUndefined();
  expect(parsePane({ ...p, links: { out: 1 } })?.links).toBeUndefined();
  expect(parsePane(p)).not.toHaveProperty("links");
});
```

In `web/src/protocol/router.test.ts`, add `{ op: "link", pane: PANE, action: "stop" }` to the existing `it.each(["answer","interrupt","prompt"])` write cases, so that it is never re-sent after an unknown outcome. If the table is keyed by op name, add a `LINK` constant beside `PROMPT`/`INTERRUPT`.

- [ ] **Step 2: Run them and see them fail**

Run (in `web/`): `npx vitest run src/protocol`
Expected: FAIL. `validateCmd` hits `default` and returns `bad_request`, and `links` is dropped.

- [ ] **Step 3: Implement.**
  - **`validateCmd`, `case "link"`:**
    - `pane` must be a uuid.
    - start: `text` is a string with `trim().length >= 1` and `length <= MAX_PROMPT_CHARS`.
    - stop: the `text` key must be absent (`!("text" in cmd)`).
    - Anything else is `bad_request`.
  - **`parsePane`:** keep `links` when `out` is a non-negative safe integer (clamped to 999) and `active` is a boolean.
  - **`PROTOCOL.md`:**
    - Table row: `link` | respond (start: prompt) | `pane`, `action` (`start` with `text`, 1–16000 chars, or `stop`) | `{"result":"started"|"stopped"|"none"|"busy"|"gone"|"failed"|"refused"}`.
    - Bullet: start queues `text` as the opening prompt of a conversation along the pane's enabled outgoing links. A busy agent still queues it: `started` means queued, not typed.
    - Bullet: `none` means no enabled outgoing link (start) or no running conversation (stop). `busy` means the pane is already in a running conversation. Stop ends every conversation the pane is in.
    - Bullet: `text` is cleaned, and a leading `!` is `refused`, exactly as for `prompt`. The capability is checked per action, so a `respond` device's start is `forbidden`.
    - Bullet: it is additive. An older desktop answers `unknown_op`.
    - `Pane` bullet: optional `links: {"out":<int 0–999>,"active":<bool>}`. `out` counts enabled outgoing links and `active` says the pane is in a running conversation. It is absent from an older desktop, and a device then shows no link controls.
  - **Server Rust:** re-run `grep -rn "\"op\"\|interrupt" src tests` and confirm no Rust match. If one appears, add `link` there with a test.

- [ ] **Step 4: Run the tests and see them pass**

Run (in `web/`): `npx vitest run src/protocol`, then `npx tsc --noEmit`.
Expected: PASS, no type errors.

- [ ] **Step 5: Commit** (in `D:\Git\yMux-Server`, on `feat/link-op`; do not push)

```bash
git add PROTOCOL.md web/src/protocol/messages.ts web/src/protocol/protocol.test.ts web/src/protocol/router.test.ts
git commit -m "Protocol: op link (start/stop link conversations) and pane links"
```

---

### Task 6: PWA: Start / Stop conversation buttons, strings, version

Still in `D:\Git\yMux-Server` on `feat/link-op`.

**Files:**
- Create: `web/src/model/links.ts`, the pure button state.
- Test: `web/src/model/links.test.ts`.
- Modify: `web/src/ui/detailView.ts`: a link bar in `foot` above `form`, painted from `paint()`; handlers using `act()` like `stop()` (l.~873).
- Modify: `web/src/ui/common.ts`: `RESULT_KEY` (l.102).
- Modify: `web/src/i18n/en.ts`, `l1.ts` (ko, ja, zh, hi), `l2.ts` (es, fr, ar, pt), `l3.ts` (ru, tr, de, vi).
- Modify: `web/src/style.css`: `.linkbar`, reusing existing button styles.
- Modify: version `0.20.0 → 0.21.0` in `Cargo.toml`, `web/package.json` and `Cargo.lock` (run `cargo check`). Also the README version mention, if the previous release commit touched one there.

**Interfaces:**
- Consumes:
  - Task 5's `Pane.links`, `Cmd` link, `LINK_RESULTS`.
  - `capAllows`, `startsWithBang`, `parseResultData`, `resultText`.
  - `markNoChat` / `noChatNow` (`model/chatSupport.ts`), reused as a `noLink: NoChat` map for `unknown_op` per desktop and session.
- Produces: `export type BtnState = "hidden" | "disabled" | "enabled"` and `export function linkButtons(a: { pane: Pane | undefined; cap: Cap | null; ready: boolean; busy: boolean; text: string; unsupported: boolean }): { start: BtnState; stop: BtnState }`.

- [ ] **Step 1: Write the failing tests** in `web/src/model/links.test.ts`:

```ts
const P = { pane: "p", ws: "w", title: "t", kind: "claude", status: "idle", since_ms: 0, queued: 0 } as Pane;
const base = { pane: { ...P, links: { out: 1, active: false } }, cap: "prompt" as const, ready: true, busy: false, text: "go", unsupported: false };

it("hides both without links, for an old desktop or after unknown_op", () => {
  expect(linkButtons({ ...base, pane: P })).toEqual({ start: "hidden", stop: "hidden" });
  expect(linkButtons({ ...base, pane: undefined })).toEqual({ start: "hidden", stop: "hidden" });
  expect(linkButtons({ ...base, unsupported: true })).toEqual({ start: "hidden", stop: "hidden" });
});
it("start needs outgoing links, an agent, no running chain and the prompt capability", () => {
  expect(linkButtons(base).start).toBe("enabled");
  expect(linkButtons({ ...base, pane: { ...P, links: { out: 0, active: false } } }).start).toBe("hidden");
  expect(linkButtons({ ...base, pane: { ...P, status: "none", links: { out: 1, active: false } } }).start).toBe("hidden");
  expect(linkButtons({ ...base, pane: { ...P, links: { out: 1, active: true } } }).start).toBe("hidden");
  expect(linkButtons({ ...base, cap: "respond" }).start).toBe("hidden");
});
it("start is disabled with no text, a ! text, offline or busy", () => {
  for (const o of [{ text: " " }, { text: "!ls" }, { ready: false }, { busy: true }]) expect(linkButtons({ ...base, ...o }).start).toBe("disabled");
});
it("stop shows for a running chain with respond, disabled while busy or offline", () => {
  const on = { ...base, pane: { ...P, links: { out: 0, active: true } } };
  expect(linkButtons({ ...on, cap: "respond" }).stop).toBe("enabled");
  expect(linkButtons({ ...on, cap: "view" }).stop).toBe("hidden");
  expect(linkButtons({ ...on, busy: true }).stop).toBe("disabled");
  expect(linkButtons(base).stop).toBe("hidden");
});
```

- [ ] **Step 2: Run them and see them fail**

Run (in `web/`): `npx vitest run src/model/links.test.ts`
Expected: FAIL (the module is missing).

- [ ] **Step 3: Implement.**
  - **`model/links.ts`:** encode exactly the rules the tests pin.
  - **`detailView.ts`:**
    - Add `startLinkBtn` / `stopLinkBtn` in a `.linkbar` row inside `foot`, before `form`.
    - Paint them in `paint()` from `linkButtons({ pane: pane(), cap: cap(), ready: ready(), busy, text: textarea.value, unsupported: noChatNow(noLink, ref.desktopId, remote?.sessionId ?? null) })`. Hidden sets `.hidden`; disabled sets `.disabled`. Also repaint on textarea `input`.
    - **Start:** it uses the composer's text as the opening prompt, so the bang warning and `maxlength` already apply. Send `{ op: "link", pane: paneId, action: "start", text }` through `act()` with `onUnconfirmed` / `onLate`, like `stop()`. On `started`, clear the textarea and call `grow()`.
    - **Stop:** send `{ op: "link", pane: paneId, action: "stop" }` the same way. It is a single tap, with no confirm arm: stopping is not destructive.
    - **Unknown op:** on `r.code === "unknown_op"`, call `markNoChat(noLink, …)` and `say(t("detail.linkTooOld"))`.
    - **Results:** run them through `resultText(r, parseResultData(r.data, LINK_RESULTS))`.
  - **`common.ts` `RESULT_KEY`:** add `started: "res.linkStarted"`, `stopped: "res.linkStopped"`, `none: "res.linkNone"`, `busy: "res.linkBusy"`.
  - **`en.ts`:** add these keys, then translate each into the 12 other languages in `l1`/`l2`/`l3`:
    - `"detail.linkStart": "Start conversation"`
    - `"detail.linkStop": "Stop conversation"`
    - `"detail.linkTooOld": "This computer's yMux is too old to start or stop link conversations. Update yMux."`
    - `"res.linkStarted": "Conversation started. The opening message is queued."`
    - `"res.linkStopped": "Conversation stopped."`
    - `"res.linkNone": "Nothing to do: no enabled links, or no conversation running."`
    - `"res.linkBusy": "This pane is already in a conversation."`
  - **Version:** bump it as listed under Files.

- [ ] **Step 4: Run the PWA gates**

Run (in `web/`): `npx vitest run` (the i18n test enforces all 13 languages, translated), then `npm run build`. Then, in the repo root: `cargo test` and `cargo clippy --all-targets -- -D warnings` (the server Rust is unchanged; this confirms the lock bump).
Expected: all PASS, and the build succeeds.

- [ ] **Step 5: Commit** (do not push)

```bash
git add web/src/model/links.ts web/src/model/links.test.ts web/src/ui/detailView.ts web/src/ui/common.ts web/src/i18n web/src/style.css web/package.json Cargo.toml Cargo.lock
git commit -m "PWA: start and stop link conversations from a pane (0.21.0)"
```

---

### Task 7: Whole-plan gates and review

- [ ] **Step 1: ymux gates**

Run: `cargo fmt --all`, `cargo clippy --workspace -- -D warnings`, `cargo check --no-default-features --lib --tests -p ymux`, `cargo test --no-default-features --lib -p ymux`, `npx tsc --noEmit`, `npx vitest run`.
Expected: all clean. `remote::fixture_tests` passes with the vectors unchanged, and `git diff --stat src-tauri/src/remote/fixtures` is empty.

- [ ] **Step 2: Cross-repo check**

Confirm by reading that the result lists agree exactly, `refused` aside, across these four places:
- Rust `clip::reply_data(Op::Link)`
- TS `LinkResult`
- PWA `LINK_RESULTS`
- PROTOCOL.md

Rust's allow-list excludes `refused`; the other three include it as a device-visible result.

- [ ] **Step 3: Optional live check (owner)**

`yMux-Server/scripts/e2e.ps1` with `YMUX_DEV_REMOTE=1`:
1. Start from the phone on a pane with an outgoing link: expect `started`, and a `start` entry in the timeline (Plan A).
2. Start again: expect `busy`.
3. Stop: expect `stopped`, and the phone's Stop button disappears within about a second.

- [ ] **Step 4: Review.** The whole-plan review is a Claude `code-review` pass (not Codex). It covers the ymux diff and the `feat/link-op` diff in `D:\Git\yMux-Server`. Fix what it finds, then re-run Step 1.
