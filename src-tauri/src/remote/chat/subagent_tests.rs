use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

use serde_json::{json, Value};

use super::*;
use crate::remote::chat::{self, rich};

const PARENT: &str = "11111111-1111-1111-1111-111111111111";
const OTHER: &str = "22222222-2222-2222-2222-222222222222";

struct Claude {
    dir: tempfile::TempDir,
}

fn jsonl(lines: &[Value]) -> String {
    lines.iter().map(|l| format!("{l}\n")).collect()
}

/// Make `path` look last written `secs` ago.
fn age(path: &Path, secs: u64) {
    fs::File::options()
        .write(true)
        .open(path)
        .unwrap()
        .set_modified(SystemTime::now() - Duration::from_secs(secs))
        .unwrap();
}

fn side(ty: &str, content: Value, stop: Option<&str>) -> Value {
    json!({"type": ty, "isSidechain": true, "timestamp": "2026-12-22T01:00:00.000Z",
           "message": {"role": ty, "content": content, "model": "claude-x", "stop_reason": stop}})
}

impl Claude {
    fn new() -> Self {
        let c = Claude {
            dir: tempfile::tempdir().unwrap(),
        };
        for id in [PARENT, OTHER] {
            c.write(
                &format!("p/{id}.jsonl"),
                &jsonl(&[
                    json!({"type": "user", "message": {"content": "main"}}),
                    side("assistant", json!("hidden from main"), None),
                ]),
            );
        }
        c
    }

    fn write(&self, rel: &str, text: &str) -> PathBuf {
        let p = self.dir.path().join(rel);
        fs::create_dir_all(p.parent().unwrap()).unwrap();
        fs::write(&p, text).unwrap();
        p
    }

    fn agent(&self, parent: &str, id: &str, meta: Value, lines: &[Value]) {
        let base = format!("p/{parent}/subagents/agent-{id}");
        self.write(&format!("{base}.meta.json"), &meta.to_string());
        self.write(&format!("{base}.jsonl"), &jsonl(lines));
    }

    fn binding(&self) -> Binding<'static> {
        Binding {
            agent: AgentKind::Claude,
            session_id: PARENT,
            record_cwd: "",
            source: IdSource::Hook,
        }
    }

    fn list(&self) -> Vec<Subagent> {
        list(&self.binding(), self.dir.path(), "", &mut None)
    }

    fn page(&self, sub: Option<&str>) -> Value {
        rich::page(
            &self.binding(),
            self.dir.path(),
            "",
            "",
            None,
            sub,
            &mut None,
        )
    }
}

fn texts(page: &Value) -> Vec<(String, String)> {
    page["page"]["items"]
        .as_array()
        .expect("items")
        .iter()
        .map(|i| {
            (
                i["role"].as_str().unwrap().to_string(),
                i["text"].as_str().unwrap().to_string(),
            )
        })
        .collect()
}

#[test]
fn claude_list_names_states_and_order() {
    let c = Claude::new();
    assert!(c.list().is_empty());
    c.agent(
        PARENT,
        "a1",
        json!({"agentType": "Explore", "description": "look\n\u{202e}around", "name": "scout",
               "model": "opus"}),
        &[side("user", json!("go"), None)],
    );
    c.agent(
        PARENT,
        "a2",
        json!({"agentType": "Explore", "description": "d".repeat(300)}),
        &[
            side("assistant", json!("ok"), Some("end_turn")),
            json!({"type": "attachment"}),
        ],
    );
    let l = c.list();
    assert_eq!(l.len(), 2);
    assert_eq!(
        (l[0].id.as_str(), l[0].name.as_str(), l[0].task.as_str()),
        ("a1", "scout", "look around")
    );
    assert_eq!(
        (l[0].status, l[0].ended_ms, l[0].model.as_str()),
        ("working", 0, "opus")
    );
    assert_eq!(
        l[0].started_ms,
        rfc3339_ms("2026-12-22T01:00:00.000Z").unwrap()
    );
    assert_eq!((l[1].status, l[1].name.as_str()), ("done", "Explore"));
    assert!(l[1].ended_ms > 0);
    assert_eq!((l[1].task.len(), l[1].model.as_str()), (200, "claude-x"));
}

#[test]
fn a_full_cache_loses_only_what_the_listing_did_not_see() {
    let mut cache = Cache::default();
    for p in ["a", "b", "c"] {
        cache.heads.insert(p.into(), (0, None));
        cache.tails.insert(p.into(), ((0, 0), Tail::default()));
    }
    cache.seen.extend(["a".into(), "b".into()]);
    evict(&mut cache, 3);
    assert_eq!((cache.heads.len(), cache.tails.len()), (3, 3));
    // Over the cap, even when the listing's own entries are over it.
    evict(&mut cache, 1);
    assert_eq!((cache.heads.len(), cache.tails.len()), (2, 2));
    assert!(!cache.heads.contains_key(Path::new("c")));
}

/// The cache list is global and small: a test that fills it evicts the entry
/// of one that counts on it.
static CACHE_TESTS: Mutex<()> = Mutex::new(());

#[test]
fn each_conversation_has_a_cache_and_a_lock_of_its_own() {
    let _caches = CACHE_TESTS.lock();
    let root = Path::new("/nowhere-locks");
    let one = cache_for(AgentKind::Codex, root, "one");
    let held = one.lock();
    // Would never return if the lock were shared.
    let other = cache_for(AgentKind::Codex, root, "two");
    with_ctx(&other, |_| ());
    drop(held);
    assert!(Arc::ptr_eq(&one, &cache_for(AgentKind::Codex, root, "one")));
    for i in 0..CACHES_MAX * 2 {
        cache_for(AgentKind::Codex, root, &format!("many-{i}"));
    }
    assert!(CACHES.lock().len() <= CACHES_MAX);
}

#[test]
fn a_codex_turn_longer_than_the_window_is_still_running() {
    let dir = tempfile::tempdir().unwrap();
    let day = dir.path().join("2026/12/15");
    fs::create_dir_all(&day).unwrap();
    fs::write(
        day.join(format!("rollout-x-{PARENT}.jsonl")),
        jsonl(&[json!({"type": "session_meta", "payload": {"id": PARENT, "cwd": "/w"}})]),
    )
    .unwrap();
    let mut lines = vec![
        json!({"type": "session_meta", "payload": {"id": "long", "cwd": "/w",
            "timestamp": "2026-12-15T09:00:00Z", "source": {"subagent": {"thread_spawn":
            {"parent_thread_id": PARENT}}}}}),
        json!({"type": "event_msg", "payload": {"type": "task_started"}}),
        json!({"type": "turn_context", "payload": {"model": "gpt-a"}}),
    ];
    let output = json!({"type": "response_item", "payload": {"type": "function_call_output",
        "output": "x".repeat(100_000)}});
    lines.extend(std::iter::repeat(output).take(12));
    let child = day.join("rollout-x-long.jsonl");
    fs::write(&child, jsonl(&lines)).unwrap();
    age(&child, 5 * 60);
    let b = Binding {
        agent: AgentKind::Codex,
        session_id: PARENT,
        record_cwd: "",
        source: IdSource::Hook,
    };
    let l = list(&b, dir.path(), "", &mut None);
    assert_eq!((l[0].status, l[0].model.as_str()), ("working", "gpt-a"));
}

#[test]
fn a_cold_list_of_many_codex_children_knows_every_model() {
    let dir = tempfile::tempdir().unwrap();
    let day = dir.path().join("2026/12/15");
    fs::create_dir_all(&day).unwrap();
    fs::write(
        day.join(format!("rollout-x-{PARENT}.jsonl")),
        jsonl(&[json!({"type": "session_meta", "payload": {"id": PARENT, "cwd": "/w"}})]),
    )
    .unwrap();
    let event = |t: &str| json!({"type": "event_msg", "payload": {"type": t}});
    let output = json!({"type": "response_item", "payload": {"type": "function_call_output",
        "output": "x".repeat(100_000)}});
    // Ended ones, and running ones whose turn is longer than the window:
    // together far more than one budget.
    for i in 0..30 {
        let id = format!("kid{i}");
        let mut lines = vec![
            json!({"type": "session_meta", "payload": {"id": id, "cwd": "/w",
                "source": {"subagent": {"thread_spawn": {"parent_thread_id": PARENT}}}}}),
            event("task_started"),
            json!({"type": "turn_context", "payload": {"model": "gpt-a"}}),
        ];
        let running = i % 3 == 0;
        lines.extend(std::iter::repeat(output.clone()).take(if running { 12 } else { 2 }));
        if !running {
            lines.push(event("task_complete"));
        }
        let path = day.join(format!("rollout-x-{id}.jsonl"));
        fs::write(&path, jsonl(&lines)).unwrap();
        age(&path, 5 * 60);
    }
    let b = Binding {
        agent: AgentKind::Codex,
        session_id: PARENT,
        record_cwd: "",
        source: IdSource::Hook,
    };
    let l = list(&b, dir.path(), "", &mut None);
    assert_eq!(l.len(), 30);
    assert!(l.iter().all(|s| s.model == "gpt-a"));
    assert_eq!(l.iter().filter(|s| s.status == "working").count(), 10);
}

#[test]
fn a_quiet_claude_subagent_is_working_only_inside_a_tool_call() {
    let c = Claude::new();
    let call = json!([{"type": "tool_use", "id": "t", "name": "Bash", "input": {}}]);
    let result = json!([{"type": "tool_result", "tool_use_id": "t", "content": "o"}]);
    let cases = [
        (
            "call",
            side("assistant", call.clone(), Some("tool_use")),
            120,
            "working",
        ),
        (
            "streamed",
            side("assistant", call.clone(), None),
            14 * 60,
            "working",
        ),
        ("result", side("user", result, None), 120, "working"),
        (
            "killed",
            side("assistant", call, Some("tool_use")),
            16 * 60,
            "done",
        ),
        (
            "ended",
            side("assistant", json!("ok"), Some("end_turn")),
            0,
            "done",
        ),
        ("task", side("user", json!("go"), None), 120, "done"),
        ("text", side("assistant", json!("hm"), None), 120, "done"),
        ("fresh", side("assistant", json!("hm"), None), 0, "working"),
    ];
    for (id, last, secs, _) in &cases {
        c.agent(PARENT, id, json!({}), std::slice::from_ref(last));
        let name = format!("agent-{id}.jsonl");
        let folder = c.dir.path().join("p").join(PARENT).join("subagents");
        age(&folder.join(name), *secs);
    }
    let l = c.list();
    for (id, _, _, want) in &cases {
        let got = l.iter().find(|s| s.id == *id).unwrap();
        assert_eq!(got.status, *want, "{id}");
    }
}

#[test]
fn the_list_keeps_every_running_one() {
    let s = |status: &'static str, t: u64| Subagent {
        id: t.to_string(),
        name: String::new(),
        task: String::new(),
        model: String::new(),
        status,
        started_ms: t,
        ended_ms: t,
    };
    let mut all: Vec<Subagent> = (0..60).map(|t| s("done", t)).collect();
    all.extend([s("working", 200), s("working", 100)]);
    let l = order(all.clone());
    assert_eq!(l.len(), 50);
    assert_eq!(
        (l[0].started_ms, l[1].started_ms, l[2].ended_ms),
        (100, 200, 59)
    );
    all.extend((300..360).map(|t| s("working", t)));
    assert_eq!(order(all).len(), 62);
}

#[test]
fn a_subagents_own_lines_show_only_when_asked_for() {
    let c = Claude::new();
    c.agent(
        PARENT,
        "a1",
        json!({"agentType": "x"}),
        &[
            side(
                "user",
                json!("<teammate-message teammate_id=\"lead\" summary=\"s\">\nDo it\n</teammate-message>"),
                None,
            ),
            side(
                "assistant",
                json!([{"type": "tool_use", "id": "t1", "name": "Bash", "input": {"command": "ls"}}]),
                None,
            ),
            side(
                "user",
                json!([{"type": "tool_result", "tool_use_id": "t1", "content": "out"}]),
                None,
            ),
        ],
    );
    let main = c.page(None);
    assert_eq!(texts(&main), [("user".to_string(), "main".to_string())]);
    let sub = c.page(Some("a1"));
    let got = texts(&sub);
    assert_eq!(got[0], ("user".to_string(), "Do it".to_string()));
    assert_eq!((got[1].0.as_str(), got[2].0.as_str()), ("tool", "result"));
    let conv = sub["page"]["conv"].as_str().unwrap();
    assert_ne!(conv, main["page"]["conv"].as_str().unwrap());
    assert_eq!(conv, c.page(Some("a1"))["page"]["conv"]);
    let id = sub["page"]["items"][0]["id"].as_str().unwrap();
    let detail = |sub| rich::detail(&c.binding(), c.dir.path(), "", conv, id, sub, &mut None);
    assert_eq!(detail(Some("a1"))["text"], "Do it");
    assert_eq!(detail(None), json!({"result": "gone"}));
    // The phone's reader has no way in and still skips sidechain lines.
    let b = c.binding();
    let phone = chat::answer(
        &b,
        c.dir.path(),
        "",
        "",
        None,
        None,
        true,
        true,
        &mut None,
        &mut 0,
    );
    let local = chat::answer_local(&b, c.dir.path(), "", "", None, &mut None);
    for reply in [phone, local] {
        assert_eq!(reply.unwrap()["items"].as_array().unwrap().len(), 1);
    }
}

#[test]
fn only_this_conversations_subagents_open() {
    let c = Claude::new();
    let lines = [side("user", json!("go"), None)];
    c.agent(PARENT, "a1", json!({}), &lines);
    c.agent(OTHER, "b1", json!({}), &lines);
    let unbound = json!({"state": "unbound"});
    for bad in [
        "b1",
        "nope",
        "..",
        "../a1",
        "a1.jsonl",
        "",
        &"a".repeat(129),
    ] {
        assert_eq!(c.page(Some(bad)), unbound, "{bad:?}");
    }
    // A second hard link, and a `subagents` folder that leads elsewhere.
    let folder = |id: &str| c.dir.path().join("p").join(id).join("subagents");
    let dir = folder(PARENT);
    fs::hard_link(dir.join("agent-a1.jsonl"), c.dir.path().join("twin")).unwrap();
    assert_eq!(c.page(Some("a1")), unbound);
    fs::remove_dir_all(&dir).unwrap();
    let target = folder(OTHER);
    #[cfg(windows)]
    let linked = std::process::Command::new("cmd")
        .args(["/d", "/c", "mklink", "/J"])
        .args([&dir, &target])
        .output()
        .is_ok_and(|o| o.status.success());
    #[cfg(unix)]
    let linked = std::os::unix::fs::symlink(&target, &dir).is_ok();
    assert!(linked);
    assert_eq!(c.page(Some("b1")), unbound);
    assert!(c.list().is_empty());
}

#[test]
fn codex_children_are_found_from_the_parents_day_on() {
    let _caches = CACHE_TESTS.lock();
    let dir = tempfile::tempdir().unwrap();
    let write = |rel: String, lines: &[Value]| {
        let p = dir.path().join(rel);
        fs::create_dir_all(p.parent().unwrap()).unwrap();
        fs::write(p, jsonl(lines)).unwrap();
    };
    let meta = |id: &str, parent: &str, nick: Value| {
        json!({"type": "session_meta", "payload": {"id": id, "cwd": "/w",
            "timestamp": "2026-12-15T09:00:00Z", "source": {"subagent": {"thread_spawn":
            {"parent_thread_id": parent, "agent_nickname": nick, "agent_role": "worker"}}}}})
    };
    let event = |t: &str| json!({"type": "event_msg", "timestamp": "2026-12-15T09:05:00Z", "payload": {"type": t}});
    write(
        format!("2026/12/15/rollout-x-{PARENT}.jsonl"),
        &[json!({"type": "session_meta", "payload": {"id": PARENT, "cwd": "/w"}})],
    );
    write(
        "2026/12/15/rollout-x-c1.jsonl".into(),
        &[
            meta("c1", PARENT, json!("Planck")),
            event("task_started"),
            event("task_complete"),
        ],
    );
    write(
        "2026/12/16/rollout-x-c2.jsonl".into(),
        &[meta("c2", PARENT, Value::Null), event("task_started")],
    );
    write(
        "2026/12/16/rollout-x-c3.jsonl".into(),
        &[meta("c3", OTHER, Value::Null)],
    );
    write(
        "2026/12/14/rollout-x-c0.jsonl".into(),
        &[meta("c0", PARENT, Value::Null)],
    );
    let b = Binding {
        agent: AgentKind::Codex,
        session_id: PARENT,
        record_cwd: "",
        source: IdSource::Hook,
    };
    // A child killed mid-turn (started, then silent) beside one still quiet.
    write(
        "2026/12/16/rollout-x-c4.jsonl".into(),
        &[meta("c4", PARENT, Value::Null), event("task_started")],
    );
    age(&dir.path().join("2026/12/16/rollout-x-c4.jsonl"), 16 * 60);
    age(&dir.path().join("2026/12/16/rollout-x-c2.jsonl"), 14 * 60);
    let mut l = list(&b, dir.path(), "", &mut None);
    let killed = l.remove(l.iter().position(|s| s.id == "c4").unwrap());
    assert_eq!(killed.status, "done");
    let quiet = ms(Ok(SystemTime::now())) - killed.ended_ms;
    assert!((16 * 60_000..17 * 60_000).contains(&quiet), "{quiet}");
    let got: Vec<_> = l
        .iter()
        .map(|s| (s.id.as_str(), s.name.as_str(), s.task.as_str(), s.status))
        .collect();
    assert_eq!(
        got,
        [
            ("c2", "worker", "", "working"),
            ("c1", "Planck", "worker", "done")
        ]
    );
    assert_eq!(l[1].ended_ms, rfc3339_ms("2026-12-15T09:05:00Z").unwrap());
    let page = |sub| rich::page(&b, dir.path(), "", "", None, Some(sub), &mut None);
    // Found once, a child is read again without walking the date folders.
    assert_eq!(page("c1")["state"], "ok");
    let walks = WALKS.with(|w| w.get());
    assert_eq!(page("c1")["state"], "ok");
    assert_eq!(page("c1")["state"], "ok");
    assert_eq!(WALKS.with(|w| w.get()), walks);
    // Gone from where it was: the walk finds it again.
    let moved = dir.path().join("2026/12/16/rollout-y-c1.jsonl");
    fs::rename(dir.path().join("2026/12/15/rollout-x-c1.jsonl"), moved).unwrap();
    assert_eq!(page("c1")["state"], "ok");
    assert_eq!(WALKS.with(|w| w.get()), walks + 1);
    for bad in ["c3", "c0", PARENT] {
        assert_eq!(page(bad), json!({"state": "unbound"}), "{bad}");
    }
}

#[test]
fn a_codex_child_out_of_reach_of_the_budget_is_asked_for_again() {
    let dir = tempfile::tempdir().unwrap();
    let day = dir.path().join("2026/12/15");
    fs::create_dir_all(&day).unwrap();
    let parent = day.join(format!("rollout-x-{PARENT}.jsonl"));
    fs::write(&parent, "{}\n").unwrap();
    // First lines that are no child's, more than one call may read.
    let line = format!("{{\"pad\":\"{}\"}}\n", "x".repeat(250_000));
    for i in 0..40 {
        fs::write(day.join(format!("rollout-x-n{i}.jsonl")), &line).unwrap();
    }
    let cache = cache_for(AgentKind::Codex, dir.path(), PARENT);
    let find = || {
        with_ctx(&cache, |ctx| {
            codex_child(ctx, dir.path(), &parent, PARENT, "none")
        })
    };
    assert!(matches!(find(), Err(OpenErr::Io)));
    // What was read is remembered: the next call gets to the end.
    assert!(matches!(find(), Err(OpenErr::Refused)));
}

#[test]
fn agy_children_are_those_the_parent_messaged_first() {
    let dir = tempfile::tempdir().unwrap();
    let write = |id: &str, lines: &[Value]| {
        let p = agy_transcript(dir.path(), id);
        fs::create_dir_all(p.parent().unwrap()).unwrap();
        fs::write(p, jsonl(lines)).unwrap();
    };
    let first = |sender: &str| {
        json!({"step_index": 0, "source": "SYSTEM", "type": "SYSTEM_MESSAGE",
            "created_at": "2026-12-19T16:45:01Z", "content": format!(
            "<SYSTEM_MESSAGE>\n[Message] timestamp=t sender={sender} priority=HIGH content=Review it\nmore\n</SYSTEM_MESSAGE>")})
    };
    write(
        PARENT,
        &[json!({"step_index": 0, "type": "USER_INPUT", "content": "hi"})],
    );
    write("kid", &[first(PARENT)]);
    write("stranger", &[first(OTHER)]);
    let b = Binding {
        agent: AgentKind::Agy,
        session_id: PARENT,
        record_cwd: "",
        source: IdSource::Hook,
    };
    let l = list(&b, dir.path(), "", &mut None);
    assert_eq!(l.len(), 1);
    assert_eq!((l[0].id.as_str(), l[0].task.as_str()), ("kid", "Review it"));
    let page = |sub| rich::page(&b, dir.path(), "", "", None, Some(sub), &mut None);
    assert_eq!(
        texts(&page("kid")),
        [("user".to_string(), "Review it\nmore".to_string())]
    );
    assert_eq!(page("stranger"), json!({"state": "unbound"}));
}

#[test]
fn an_agy_child_is_done_once_it_has_answered_or_reported() {
    let dir = tempfile::tempdir().unwrap();
    let write = |id: &str, lines: &[Value]| {
        let p = agy_transcript(dir.path(), id);
        fs::create_dir_all(p.parent().unwrap()).unwrap();
        fs::write(p, jsonl(lines)).unwrap();
    };
    let message = |step: u64, sender: &str, at: &str| {
        json!({"step_index": step, "source": "SYSTEM", "type": "SYSTEM_MESSAGE", "status": "DONE",
            "created_at": at, "content": format!(
            "The following is a <SYSTEM_MESSAGE>.\n<SYSTEM_MESSAGE>\n[Message] timestamp=t sender={sender} priority=HIGH content=Do it\n</SYSTEM_MESSAGE>")})
    };
    let planner = |at: &str, calls: Value| {
        json!({"step_index": 8, "source": "MODEL", "type": "PLANNER_RESPONSE", "status": "DONE",
            "created_at": at, "content": "Reported.", "tool_calls": calls})
    };
    let result = |at: &str| json!({"step_index": 7, "source": "MODEL", "type": "GENERIC", "status": "DONE", "created_at": at, "content": "ok"});
    let task = |id: &str, rest: Vec<Value>| {
        let mut lines = vec![message(0, PARENT, "2026-12-22T13:00:05Z")];
        lines.extend(rest);
        write(id, &lines);
    };
    let call = json!([{"name": "run_command", "args": {}}]);
    // Answered.
    task(
        "answered",
        vec![planner("2026-12-22T13:00:49Z", Value::Null)],
    );
    // Asked again by the parent.
    task(
        "again",
        vec![
            planner("2026-12-22T13:00:49Z", Value::Null),
            message(9, PARENT, "2026-12-22T13:02:00Z"),
        ],
    );
    // Its report reached the parent, and nothing since.
    task("reported", vec![result("2026-12-22T13:00:48Z")]);
    // Reported progress, then went on.
    task("went-on", vec![result("2026-12-22T13:03:00Z")]);
    task("in-a-tool", vec![planner("2026-12-22T13:00:37Z", call)]);
    write(
        PARENT,
        &[
            json!({"step_index": 0, "type": "USER_INPUT", "content": "hi"}),
            message(10, "reported", "2026-12-22T13:00:51Z"),
            message(11, "went-on", "2026-12-22T13:00:52Z"),
            message(12, "in-a-tool", "2026-12-22T13:00:53Z"),
            message(13, "again", "2026-12-22T13:00:51Z"),
        ],
    );
    let b = Binding {
        agent: AgentKind::Agy,
        session_id: PARENT,
        record_cwd: "",
        source: IdSource::Hook,
    };
    let l = list(&b, dir.path(), "", &mut None);
    let got = |id: &str| {
        let s = l.iter().find(|s| s.id == id).expect(id);
        (s.status, s.ended_ms)
    };
    let at = |t: &str| rfc3339_ms(t).unwrap();
    assert_eq!(got("answered"), ("done", at("2026-12-22T13:00:49Z")));
    assert_eq!(got("reported"), ("done", at("2026-12-22T13:00:51Z")));
    for id in ["again", "went-on", "in-a-tool"] {
        assert_eq!(got(id), ("working", 0), "{id}");
    }
}

/// The real subagents of a conversation:
/// `YMUX_LIVE_SUBAGENTS=<claude|codex|agy>;<transcript root>;<session id>`.
#[test]
#[ignore = "reads a real conversation"]
fn live_subagents() {
    let env = std::env::var("YMUX_LIVE_SUBAGENTS").unwrap();
    let parts: Vec<&str> = env.split(';').collect();
    let (root, session) = (Path::new(parts[1]), parts[2]);
    let b = Binding {
        agent: crate::agent_models::agent_kind(parts[0]).unwrap(),
        session_id: session,
        record_cwd: "",
        source: IdSource::Hook,
    };
    let start = std::time::Instant::now();
    list(&b, root, "", &mut None);
    println!("first {:?}", start.elapsed());
    let start = std::time::Instant::now();
    let l = list(&b, root, "", &mut None);
    println!("second {:?}, {} entries", start.elapsed(), l.len());
    for s in l.iter().take(6) {
        println!(
            "{} {} {} {} task={} chars",
            s.id,
            s.name,
            s.model,
            s.status,
            s.task.len()
        );
    }
    let v = rich::page(&b, root, "", "", None, Some(&l[0].id), &mut None);
    let items: Vec<_> = texts(&v)
        .into_iter()
        .map(|(role, text)| (role, text.len()))
        .collect();
    println!(
        "{} {} items {:?}",
        v["state"],
        items.len(),
        &items[..items.len().min(8)]
    );
}

#[test]
fn a_device_reads_a_subagent_redacted_and_only_this_conversations() {
    let c = Claude::new();
    c.agent(
        PARENT,
        "a1",
        json!({}),
        &[
            side("assistant", json!("key sk-ant-abcdefgh12345678"), None),
            side(
                "assistant",
                json!([{"type": "tool_use", "id": "t", "name": "TodoWrite", "input": {"todos": [
                    {"content": "use sk-ant-abcdefgh12345678", "status": "pending"}]}}]),
                None,
            ),
        ],
    );
    c.agent(OTHER, "b1", json!({}), &[side("user", json!("go"), None)]);
    let ask = |sub| {
        chat::answer(
            &c.binding(),
            c.dir.path(),
            "",
            "",
            None,
            Some(sub),
            true,
            true,
            &mut None,
            &mut 0,
        )
        .unwrap()
    };
    let got = ask("a1");
    assert_eq!(got["items"].as_array().unwrap().len(), 2, "{got}");
    assert_eq!(got["items"][1]["todos"][0]["text"], "use [REDACTED]");
    assert!(!got.to_string().contains("sk-ant"), "{got}");
    for bad in ["b1", "nope", "../a1"] {
        assert_eq!(ask(bad), chat::none(), "{bad}");
    }
    let linked = c
        .dir
        .path()
        .join(format!("p/{PARENT}/subagents/agent-a1.jsonl"));
    fs::hard_link(linked, c.dir.path().join("twin")).unwrap();
    assert_eq!(ask("a1"), chat::none());
}

#[test]
fn a_device_does_not_wait_out_a_listing_that_holds_the_lock() {
    let dir = tempfile::tempdir().unwrap();
    let day = dir.path().join("2026/12/15");
    fs::create_dir_all(&day).unwrap();
    fs::write(
        day.join(format!("rollout-x-{PARENT}.jsonl")),
        jsonl(&[json!({"type": "session_meta", "payload": {"id": PARENT, "cwd": "/w"}})]),
    )
    .unwrap();
    let b = Binding {
        agent: AgentKind::Codex,
        session_id: PARENT,
        record_cwd: "",
        source: IdSource::Hook,
    };
    let cache = cache_for(AgentKind::Codex, dir.path(), PARENT);
    let _held = cache.lock();
    let got = chat::answer(
        &b,
        dir.path(),
        "",
        "",
        None,
        Some("c1"),
        false,
        true,
        &mut None,
        &mut 0,
    );
    // `internal`, not "no conversation".
    assert_eq!(got, None);
}

#[test]
fn unknown_codex_children_do_not_walk_again_at_once() {
    let dir = tempfile::tempdir().unwrap();
    let day = dir.path().join("2026/12/15");
    fs::create_dir_all(&day).unwrap();
    let write = |id: &str, parent: &str| {
        let mut meta = json!({"type": "session_meta", "payload": {"id": id, "cwd": "/w"}});
        if !parent.is_empty() {
            meta["payload"]["source"] =
                json!({"subagent": {"thread_spawn": {"parent_thread_id": parent}}});
        }
        fs::write(day.join(format!("rollout-x-{id}.jsonl")), jsonl(&[meta])).unwrap();
    };
    write(PARENT, "");
    let b = Binding {
        agent: AgentKind::Codex,
        session_id: PARENT,
        record_cwd: "",
        source: IdSource::Hook,
    };
    let page = |sub| rich::page(&b, dir.path(), "", "", None, Some(sub), &mut None);
    let before = WALKS.with(|w| w.get());
    for id in ["n1", "n2", "n1"] {
        assert_eq!(page(id), json!({"state": "unbound"}));
    }
    assert_eq!(WALKS.with(|w| w.get()), before + 1);
    // One made right after a miss opens a few seconds later.
    write("n1", PARENT);
    std::thread::sleep(std::time::Duration::from_millis(2_100));
    assert_eq!(page("n1")["state"], "ok");
}
