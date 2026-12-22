//! The local chat view's reading, over made-up transcripts only.

use super::rich::{detail, page, picture};
use super::*;
use base64::Engine as _;
use serde_json::json;
use tempfile::TempDir;

const SID: &str = "0a1b2c3d-0000-4000-8000-0000000000bb";
const T0: &str = "2026-11-12T13:43:44.123Z";
const PNG: &str = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB";

struct Chat {
    dir: TempDir,
    agent: AgentKind,
    path: PathBuf,
}

impl Chat {
    fn new(agent: AgentKind, lines: &[Value]) -> Chat {
        let dir = TempDir::new().unwrap();
        let path = match agent {
            AgentKind::Claude => dir.path().join(format!("{SID}.jsonl")),
            AgentKind::Codex => dir.path().join(format!("rollout-{SID}.jsonl")),
            AgentKind::Agy => {
                let logs = dir
                    .path()
                    .join(SID)
                    .join(AGY_LOG_DIR[0])
                    .join(AGY_LOG_DIR[1]);
                std::fs::create_dir_all(&logs).unwrap();
                logs.join(AGY_TRANSCRIPT_FILE)
            }
        };
        let text: String = lines.iter().map(|l| format!("{l}\n")).collect();
        std::fs::write(&path, text).unwrap();
        Chat { dir, agent, path }
    }

    fn binding(&self) -> Binding<'_> {
        Binding {
            agent: self.agent,
            session_id: SID,
            record_cwd: "",
            source: IdSource::Hook,
        }
    }

    fn read(&self, cwd: &str, conv: &str, pos: Option<ChatPos>) -> Value {
        let mut cached = Some(self.path.clone());
        let v = page(
            &self.binding(),
            self.dir.path(),
            cwd,
            conv,
            pos,
            None,
            &mut cached,
        );
        assert_eq!(v["state"], "ok", "{v}");
        v["page"].clone()
    }

    fn items(&self) -> Vec<Value> {
        self.read("", "", None)["items"].as_array().unwrap().clone()
    }

    fn detail(&self, conv: &str, id: &str) -> Value {
        let mut cached = Some(self.path.clone());
        detail(
            &self.binding(),
            self.dir.path(),
            "",
            conv,
            id,
            None,
            &mut cached,
        )
    }

    fn picture(&self, cwd: &str, conv: &str, id: &str) -> Value {
        let mut cached = Some(self.path.clone());
        picture(
            &self.binding(),
            self.dir.path(),
            cwd,
            conv,
            id,
            None,
            &mut cached,
        )
    }
}

fn line(ty: &str, content: Value) -> Value {
    json!({"type": ty, "timestamp": T0, "cwd": "/w",
           "message": {"role": ty, "content": content}})
}

fn call(id: &str, name: &str, input: Value) -> Value {
    json!({"type": "tool_use", "id": id, "name": name, "input": input})
}

fn output(id: &str, content: Value) -> Value {
    json!({"type": "tool_result", "tool_use_id": id, "content": content})
}

fn item(p: Value) -> Value {
    json!({"type": "response_item", "timestamp": T0, "payload": p})
}

#[test]
fn claude_calls_and_results() {
    let mut edited = line("user", json!([output("t1", json!("updated"))]));
    edited["toolUseResult"] = json!({"structuredPatch": [{"oldStart": 7, "oldLines": 2,
        "newStart": 9, "newLines": 2, "lines": [" a", "-b", "+c", "\\ No newline"]}]});
    let mut failed = output("t2", json!([{"type": "text", "text": "boom\n".repeat(50)}]));
    failed["is_error"] = json!(true);
    let mut plain = line(
        "user",
        json!([
            failed,
            output(
                "t3",
                json!("ok\n<system-reminder>\nhidden\n</system-reminder>")
            )
        ]),
    );
    plain["toolUseResult"] = json!("Error: a plain string");
    let c = Chat::new(
        AgentKind::Claude,
        &[
            line(
                "user",
                json!("token: ghp_abcdefghijklmnopqrstuvwxyz0123456789"),
            ),
            line(
                "assistant",
                json!([
                    {"type": "thinking", "thinking": "private"},
                    call("t1", "Edit", json!({"file_path": "/w/a.rs",
                         "old_string": "k\na\nb\nz", "new_string": "k\na\nc\nz"})),
                    call("t2", "Bash", json!({"command": "one\ntwo"})),
                    call("t3", "Read", json!({"file_path": "/w/b.rs"})),
                    call("t4", "TodoWrite", json!({"todos": [
                        {"content": "x", "status": "in_progress"}, {"nope": 1}]})),
                    call("t5", "Write", json!({"file_path": "/w/n", "content": "l1\nl2"})),
                    call("t6", "mcp__x__y", json!({"n": 3})),
                ]),
            ),
            edited,
            plain,
        ],
    );
    let items = c.items();
    let text = serde_json::to_string(&items).unwrap();
    assert!(
        text.contains("ghp_abcdefghij"),
        "local text is not redacted"
    );
    assert!(!text.contains("private") && !text.contains("hidden"));
    let roles: Vec<&str> = items.iter().map(|i| i["role"].as_str().unwrap()).collect();
    let mut want = vec!["user"];
    want.extend(["tool"; 6]);
    want.extend(["result"; 3]);
    assert_eq!(roles, want);

    let edit = &items[1]["tool"];
    assert_eq!(
        (&edit["call"], &edit["kind"], &edit["path"]),
        (&json!("t1"), &json!("edit"), &json!("/w/a.rs"))
    );
    assert_eq!(
        edit["diff"],
        json!({"hunks": [{"old_start": 0, "new_start": 0,
                   "lines": [" k", " a", "-b", "+c", " z"]}],
               "added": 1, "removed": 1, "truncated": false})
    );
    assert_eq!(items[2]["tool"]["kind"], "shell");
    assert_eq!(items[2]["tool"]["more"], true, "a two-line command");
    assert_eq!(items[3]["tool"]["more"], false);
    assert_eq!(
        items[4]["tool"]["todos"],
        json!([{"text": "x", "status": "in_progress"}])
    );
    assert_eq!(items[5]["tool"]["diff"]["added"], 2);
    assert_eq!(items[5]["tool"]["diff"]["hunks"][0]["new_start"], 1);
    assert_eq!(items[6]["tool"]["kind"], "other");

    let r = &items[7]["result"];
    assert_eq!((&r["call"], &r["ok"]), (&json!("t1"), &json!(true)));
    assert_eq!(r["diff"]["hunks"][0]["old_start"], 7);
    assert_eq!(r["diff"]["hunks"][0]["new_start"], 9);
    assert_eq!(r["diff"]["hunks"][0]["lines"], json!([" a", "-b", "+c"]));
    let r = &items[8]["result"];
    assert_eq!((&r["ok"], &r["more"]), (&json!(false), &json!(true)));
    assert_eq!(r["lines"], 50);
    assert_eq!(r["preview"].as_str().unwrap().lines().count(), 20);
    assert!(r.get("diff").is_none());
    assert_eq!(items[9]["result"]["preview"], "ok");
    assert!(items[7]["id"].as_str().unwrap().ends_with(".40"));
    assert!(items[9]["id"].as_str().unwrap().ends_with(".41"));
}

#[test]
fn codex_calls_patches_and_results() {
    let patch = "*** Begin Patch\n*** Update File: src/a.rs\n@@ fn main\n a\n-b\n+c\n\
                 *** Add File: new.txt\n+n\n*** End Patch";
    let script = format!("const p = `{patch}`;\ntools.apply_patch(p)");
    let c = Chat::new(
        AgentKind::Codex,
        &[
            item(json!({"type": "custom_tool_call", "name": "apply_patch",
                        "call_id": "c1", "input": patch})),
            item(json!({"type": "custom_tool_call", "name": "exec",
                        "call_id": "c2", "input": script})),
            item(
                json!({"type": "custom_tool_call", "name": "exec", "call_id": "c3",
                        "input": "*** Begin Patch\\n broken"}),
            ),
            item(
                json!({"type": "function_call", "name": "update_plan", "call_id": "c4",
                        "arguments": "{\"plan\":[{\"step\":\"s\",\"status\":\"completed\"}]}"}),
            ),
            item(json!({"type": "function_call_output", "call_id": "c4",
                        "output": "Exit code: 2\nno"})),
            item(json!({"type": "custom_tool_call_output", "call_id": "c1",
                        "output": [{"type": "input_text", "text": "Script completed"}]})),
            item(json!({"type": "function_call_output", "call_id": "c5",
                        "output": "{\"output\":\"bad\",\"metadata\":{\"exit_code\":1}}"})),
        ],
    );
    let items = c.items();
    for i in [0, 1] {
        let t = &items[i]["tool"];
        assert_eq!(
            (&t["kind"], &t["path"]),
            (&json!("edit"), &json!("src/a.rs")),
            "{t}"
        );
        assert_eq!(t["diff"]["added"], 2);
        assert_eq!(t["diff"]["removed"], 1);
        assert_eq!(t["diff"]["hunks"][0]["lines"], json!([" a", "-b", "+c"]));
        assert_eq!(
            t["diff"]["files"],
            json!([{"path": "src/a.rs", "added": 1, "removed": 1},
                   {"path": "new.txt", "added": 1, "removed": 0}])
        );
        let of: Vec<&Value> = t["diff"]["hunks"]
            .as_array()
            .unwrap()
            .iter()
            .map(|h| &h["path"])
            .collect();
        assert_eq!(of, [&json!("src/a.rs"), &json!("new.txt")]);
    }
    assert_eq!(items[2]["tool"]["kind"], "shell");
    assert!(items[2]["tool"].get("diff").is_none());
    assert_eq!(items[3]["tool"]["todos"][0]["status"], "completed");
    assert_eq!(items[4]["result"]["ok"], false);
    assert_eq!(items[5]["result"]["ok"], true);
    assert_eq!(items[6]["result"]["ok"], false);
    assert_eq!(items[6]["result"]["preview"], "bad");
}

#[test]
fn agy_calls_have_no_id_and_no_results() {
    let c = Chat::new(
        AgentKind::Agy,
        &[
            json!({"type": "PLANNER_RESPONSE", "status": "DONE", "created_at": T0,
                    "tool_calls": [
            {"name": "run_command", "args": {"CommandLine": "make"}},
            {"name": "edit_file", "args": {"Path": "/w/a", "Target": "x", "Replacement": "y"}},
            {"name": "write_file", "args": {"Path": "/w/b", "Content": "z"}},
            {"name": "update_steps",
             "args": {"steps": [{"title": "s", "status": "running"}]}},
            {"name": "read_file", "args": 5}]}),
        ],
    );
    let items = c.items();
    assert!(items.iter().all(|i| i["tool"]["call"] == ""));
    assert_eq!(items[0]["tool"]["kind"], "shell");
    assert_eq!(items[1]["tool"]["diff"]["removed"], 1);
    assert_eq!(items[2]["tool"]["diff"]["added"], 1);
    assert_eq!(items[3]["tool"]["todos"][0]["status"], "in_progress");
    assert_eq!(items[4]["tool"]["kind"], "read");
}

#[test]
fn ids_are_the_ones_the_plain_reader_gives() {
    let lines = [
        line("user", json!("word ".repeat(4000))),
        line(
            "assistant",
            json!([{"type": "text", "text": "hi"}, call("t", "Bash", json!({"command": "ls"}))]),
        ),
        line("user", json!([output("t", json!("a"))])),
    ];
    let c = Chat::new(AgentKind::Claude, &lines);
    let plain = read(AgentKind::Claude, SID, &c.path, "", None);
    let id = |v: &Value| v["id"].as_str().unwrap().to_string();
    let rich = c.items();
    let mut shared: Vec<String> = rich.iter().map(id).collect();
    shared.retain(|i| !i.ends_with(".40"));
    assert_eq!(
        shared,
        plain["items"]
            .as_array()
            .unwrap()
            .iter()
            .map(id)
            .collect::<Vec<_>>()
    );
    // The rich text is whole, past the plain reader's 8000 characters.
    assert_eq!(rich[0]["text"].as_str().unwrap().len(), 20_000);
}

#[test]
fn every_page_direction_ends_and_misses_nothing() {
    let big = "\"\\\t<>\n".repeat(60_000);
    let mut lines: Vec<Value> = (0..100)
        .map(|i| line("user", json!(format!("m{i}"))))
        .collect();
    // One line with every result it may hold, each with much to show, plus
    // pictures: more items and bytes than a page's limits.
    let results: Vec<Value> = (0..30)
        .map(|i| {
            output(
                &format!("t{i}"),
                json!([{"type": "text", "text": big}, {"type": "image", "source":
                    {"type": "base64", "media_type": "image/png", "data": PNG}}]),
            )
        })
        .collect();
    lines.push(line("user", json!(results)));
    let edits: Vec<Value> = (0..25)
        .map(|i| {
            call(
                &format!("e{i}"),
                "Write",
                json!({"file_path": "/w/x", "content": big}),
            )
        })
        .collect();
    lines.push(line("assistant", json!(edits)));
    lines.extend((0..20).map(|_| line("assistant", json!([{"type": "text", "text": big}]))));
    let c = Chat::new(AgentKind::Claude, &lines);

    let newest = c.read("", "", None);
    let conv = newest["conv"].as_str().unwrap().to_string();
    let ids = |p: &Value| -> Vec<String> {
        p["items"]
            .as_array()
            .unwrap()
            .iter()
            .map(|i| i["id"].as_str().unwrap().to_string())
            .collect()
    };
    let mut back = ids(&newest);
    let mut p = newest;
    for _ in 0..500 {
        if p["older"] != true {
            break;
        }
        let from = p["start"].as_u64().unwrap();
        p = c.read("", &conv, Some(ChatPos::Before(from)));
        assert!(p["start"].as_u64().unwrap() < from);
        let mut older = ids(&p);
        older.extend(back);
        back = older;
    }
    assert_eq!(p["older"], false);
    let mut fwd = Vec::new();
    let mut at = 0;
    for _ in 0..500 {
        let p = c.read("", &conv, Some(ChatPos::After(at)));
        fwd.extend(ids(&p));
        assert!(p["end"].as_u64().unwrap() > at);
        at = p["end"].as_u64().unwrap();
        if p["newer"] != true {
            break;
        }
    }
    assert_eq!(fwd, back);
    // 100 messages, 20 pictures-only + 20 results, 20 writes, 20 texts.
    assert_eq!(fwd.len(), 180);
    let unique: std::collections::HashSet<&String> = fwd.iter().collect();
    assert_eq!(unique.len(), fwd.len());
}

#[test]
fn whatever_says_more_has_it_in_detail() {
    let long: String = (0..400).map(|i| format!("line {i}\n")).collect();
    let c = Chat::new(
        AgentKind::Claude,
        &[
            line("user", json!("x".repeat(200_000))),
            line(
                "assistant",
                json!([
                    call("t1", "Write", json!({"file_path": "/w/x", "content": long})),
                    call("t2", "Bash", json!({"command": long})),
                ]),
            ),
            line("user", json!([output("t2", json!(long))])),
        ],
    );
    let p = c.read("", "", None);
    let conv = p["conv"].as_str().unwrap();
    let items = p["items"].as_array().unwrap();
    let id = |i: usize| items[i]["id"].as_str().unwrap();
    assert_eq!(items[0]["more"], true);
    assert_eq!(items[0]["text"].as_str().unwrap().len(), 128 * 1024);
    let d = c.detail(conv, id(0));
    assert_eq!(d["text"].as_str().unwrap().len(), 200_000);
    assert_eq!(d["truncated"], false);

    let diff = &items[1]["tool"]["diff"];
    assert_eq!(
        (&diff["added"], &diff["truncated"]),
        (&json!(400), &json!(true))
    );
    assert_eq!(diff["hunks"][0]["lines"].as_array().unwrap().len(), 120);
    assert_eq!(items[1]["tool"]["more"], true);
    let d = c.detail(conv, id(1));
    assert_eq!(
        d["diff"]["hunks"][0]["lines"].as_array().unwrap().len(),
        400
    );

    assert_eq!(items[2]["tool"]["more"], true);
    assert_eq!(c.detail(conv, id(2))["text"], long);
    assert_eq!(items[3]["result"]["more"], true);
    assert_eq!(c.detail(conv, id(3))["text"], long.trim_end());

    for (conv, id) in [("other", id(0)), (conv, "0.39"), (conv, "7.0"), (conv, "x")] {
        assert_eq!(c.detail(conv, id), json!({"result": "gone"}), "{id}");
    }
}

#[test]
fn cut_todos_and_blank_diffs_are_bounded_and_numbers_are_kept() {
    let many: Vec<Value> = (0..60)
        .map(|i| json!({"content": format!("todo {i}"), "status": "pending"}))
        .collect();
    let long = "y".repeat(500);
    let c = Chat::new(
        AgentKind::Claude,
        &[line(
            "assistant",
            json!([
                call("t1", "TodoWrite", json!({"todos": many})),
                call(
                    "t2",
                    "TodoWrite",
                    json!({"todos": [{"content": long, "status": "done"}]})
                ),
                call("t3", "mcp__x__y", json!({"threshold": 0.5})),
                call(
                    "t4",
                    "Write",
                    json!({"file_path": "/w/x",
                     "content": "\n".repeat(2 * 1024 * 1024)})
                ),
            ]),
        )],
    );
    let p = c.read("", "", None);
    let conv = p["conv"].as_str().unwrap();
    let items = p["items"].as_array().unwrap();
    let detail = |i: usize| c.detail(conv, items[i]["id"].as_str().unwrap());
    assert_eq!(items[0]["tool"]["todos"].as_array().unwrap().len(), 50);
    assert_eq!(items[0]["tool"]["more"], true);
    assert!(detail(0)["text"]
        .as_str()
        .unwrap()
        .ends_with("[pending] todo 59"));
    assert_eq!(items[1]["tool"]["more"], true);
    assert_eq!(detail(1)["text"], format!("[completed] {long}"));
    assert!(detail(2)["text"].as_str().unwrap().contains("0.5"));
    let d = detail(3);
    assert_eq!(d["truncated"], true);
    assert!(d.to_string().len() < 2 * 1024 * 1024);
}

#[test]
fn pictures_are_listed_and_fetched_whole() {
    let cwd = TempDir::new().unwrap();
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(PNG)
        .unwrap();
    std::fs::write(cwd.path().join("late.png"), &bytes).unwrap();
    let cwd_s = cwd.path().to_string_lossy().into_owned();
    // The file is named past the plain reader's 8000 characters.
    let c = Chat::new(
        AgentKind::Claude,
        &[line(
            "user",
            json!([
                {"type": "text", "text": format!("{} late.png", "w ".repeat(6000))},
                {"type": "image", "source": {"type": "base64",
                 "media_type": "image/png", "data": PNG}}]),
        )],
    );
    let p = c.read(&cwd_s, "", None);
    let conv = p["conv"].as_str().unwrap();
    let images = p["items"][0]["images"].as_array().unwrap();
    assert_eq!(images.len(), 2);
    for i in images {
        assert_eq!(i["type"], "png");
        let got = c.picture(&cwd_s, conv, i["id"].as_str().unwrap());
        assert_eq!(got, json!({"result": "ok", "type": "png", "data": PNG}));
    }
    assert_eq!(c.picture(&cwd_s, "other", "0.100")["result"], "gone");
    assert_eq!(c.picture(&cwd_s, conv, "0.101")["result"], "gone");
}

#[test]
fn unknown_shapes_never_fail() {
    let odd = [
        json!(null),
        json!(5),
        json!("s"),
        json!([1]),
        json!({"a": 1}),
    ];
    let mut lines = vec![line("user", json!("start"))];
    for v in &odd {
        for name in [
            "Edit",
            "MultiEdit",
            "Write",
            "TodoWrite",
            "AskUserQuestion",
            "Bash",
        ] {
            lines.push(line("assistant", json!([call("t", name, v.clone())])));
        }
        let mut r = line("user", json!([output("t", v.clone())]));
        r["toolUseResult"] = json!({"structuredPatch": v});
        lines.push(r);
    }
    let c = Chat::new(AgentKind::Claude, &lines);
    assert!(!c.items().is_empty());
    let mut lines = Vec::new();
    for v in &odd {
        for ty in [
            "function_call",
            "custom_tool_call",
            "local_shell_call",
            "function_call_output",
        ] {
            lines.push(item(
                json!({"type": ty, "name": v, "arguments": v, "input": v,
                                   "output": v, "action": v, "call_id": v}),
            ));
        }
    }
    lines.push(item(
        json!({"type": "custom_tool_call", "name": "apply_patch",
                           "input": "*** Begin Patch\n*** Update File: a\n+x"}),
    ));
    let c = Chat::new(AgentKind::Codex, &lines);
    let items = c.items();
    assert!(items.iter().all(|i| i["tool"].get("diff").is_none()));
}

#[test]
fn nothing_to_show_is_unbound() {
    let dir = TempDir::new().unwrap();
    let b = Binding {
        agent: AgentKind::Claude,
        session_id: SID,
        record_cwd: "",
        source: IdSource::Hook,
    };
    let v = page(&b, dir.path(), "", "", None, None, &mut None);
    assert_eq!(v, json!({"state": "unbound"}));
}

#[test]
fn a_plan_to_approve_comes_with_its_call() {
    let long = "step\n".repeat(3000);
    let c = Chat::new(
        AgentKind::Claude,
        &[line(
            "assistant",
            json!([
                call(
                    "p1",
                    "ExitPlanMode",
                    json!({"plan": "# Plan\n\u{1b}[1mdo\u{202e} it", "planFilePath": "/p.md"})
                ),
                call("p2", "ExitPlanMode", json!({"plan": long}))
            ]),
        )],
    );
    let items = c.items();
    let tool = &items[0]["tool"];
    assert_eq!(tool["name"], "ExitPlanMode");
    assert_eq!(tool["more"], false);
    let plan = tool["plan"].as_str().unwrap();
    assert!(plan.starts_with("# Plan\n"), "{plan}");
    assert!(!plan.contains('\u{1b}') && !plan.contains('\u{202e}'));
    let cut = &items[1]["tool"];
    assert_eq!(cut["plan"].as_str().unwrap().chars().count(), 8000);
    assert_eq!(cut["more"], true);
    let conv = c.read("", "", None)["conv"].as_str().unwrap().to_string();
    let whole = c.detail(&conv, items[1]["id"].as_str().unwrap());
    assert_eq!(whole["text"].as_str().unwrap(), long);
}
