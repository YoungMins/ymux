//! Synthetic transcripts only.

use super::last::*;
use super::*;
use crate::agent_scan_disk::claude_project_dir_name;
use tempfile::TempDir;

const SID: &str = "0a1b2c3d-0000-4000-8000-000000000001";
const T_USER: &str = "2026-12-09T10:00:00.000Z";
const T_MID: &str = "2026-12-09T10:00:05.000Z";
const T_LAST: &str = "2026-12-09T10:00:10.500Z";

fn ms(t: &str) -> u64 {
    rfc3339_ms(t).unwrap()
}

fn claude_user(text: &str) -> String {
    json!({"type":"user","timestamp":T_USER,"isSidechain":false,
           "message":{"role":"user","content":text}})
    .to_string()
}

fn claude_assistant(text: &str, ts: &str) -> String {
    json!({"type":"assistant","timestamp":ts,"isSidechain":false,
           "message":{"role":"assistant","content":[{"type":"text","text":text}]}})
    .to_string()
}

fn claude_tool_use(ts: &str) -> String {
    json!({"type":"assistant","timestamp":ts,"isSidechain":false,
           "message":{"role":"assistant","content":[
               {"type":"tool_use","id":"t1","name":"Read","input":{"file_path":"/w/a.rs"}}]}})
    .to_string()
}

fn claude_tool_result(ts: &str) -> String {
    json!({"type":"user","timestamp":ts,"isSidechain":false,
           "message":{"role":"user","content":[
               {"type":"tool_result","tool_use_id":"t1","content":"ok"}]}})
    .to_string()
}

fn codex_msg(role: &str, text: &str, ts: &str) -> String {
    let kind = if role == "user" {
        "input_text"
    } else {
        "output_text"
    };
    json!({"type":"response_item","timestamp":ts,"payload":{"type":"message","role":role,
           "content":[{"type":kind,"text":text}]}})
    .to_string()
}

fn codex_call(ts: &str) -> String {
    json!({"type":"response_item","timestamp":ts,"payload":{"type":"function_call",
           "name":"shell","arguments":"{\"command\":[\"ls\"]}"}})
    .to_string()
}

fn bind(agent: AgentKind, source: IdSource) -> Binding<'static> {
    Binding {
        agent,
        session_id: SID,
        record_cwd: "/w",
        source,
    }
}

fn claude_root(lines: &[String], tail: &str) -> (TempDir, u64) {
    let d = TempDir::new().unwrap();
    let dir = d.path().join(claude_project_dir_name("/w"));
    std::fs::create_dir_all(&dir).unwrap();
    let mut s = lines.join("\n");
    s.push('\n');
    s.push_str(tail);
    std::fs::write(dir.join(format!("{SID}.jsonl")), &s).unwrap();
    let last = lines.len() - 1;
    let off: usize = lines[..last].iter().map(|l| l.len() + 1).sum();
    (d, off as u64)
}

fn run(d: &TempDir, agent: AgentKind, since: u64) -> LastAnswer {
    last_answer(
        &bind(agent, IdSource::Hook),
        d.path(),
        "/w",
        since,
        &mut None,
    )
}

fn session() -> Vec<String> {
    vec![
        claude_user("do it"),
        claude_assistant("Let me look", T_MID),
        claude_tool_use(T_MID),
        claude_tool_result(T_MID),
        claude_assistant("Part 1", T_MID),
        claude_assistant("Part 2\n[ymux-reply: yes]", T_LAST),
    ]
}

#[test]
fn claude_last_answer_is_the_trailing_assistant_run() {
    let lines = session();
    let (d, off) = claude_root(&lines, "");
    assert_eq!(
        run(&d, AgentKind::Claude, 0),
        LastAnswer::Answer {
            text: "Part 1\n\nPart 2\n[ymux-reply: yes]".into(),
            at_ms: ms(T_LAST),
            id: format!("{off}.0"),
            truncated: false,
        }
    );
}

#[test]
fn claude_answer_older_than_since_is_stale() {
    let (d, _) = claude_root(&session(), "");
    assert_eq!(
        run(&d, AgentKind::Claude, ms(T_LAST) + 1),
        LastAnswer::Stale
    );
    assert!(matches!(
        run(&d, AgentKind::Claude, ms(T_LAST)),
        LastAnswer::Answer { .. }
    ));
}

#[test]
fn an_unparseable_line_ends_the_run() {
    let l = vec![
        claude_user("one"),
        claude_assistant("Old turn", T_MID),
        "{not json".to_string(),
        claude_assistant("New turn\n[ymux-reply: yes]", T_LAST),
    ];
    let (d, _) = claude_root(&l, "");
    match run(&d, AgentKind::Claude, 0) {
        LastAnswer::Answer { text, .. } => assert_eq!(text, "New turn\n[ymux-reply: yes]"),
        other => panic!("{other:?}"),
    }
}

#[test]
fn turn_still_running_is_stale() {
    let mut l = session();
    l.push(claude_tool_use(T_LAST));
    let (d, _) = claude_root(&l, "");
    assert_eq!(run(&d, AgentKind::Claude, 0), LastAnswer::Stale);
}

#[test]
fn codex_rollout_last_answer() {
    let d = TempDir::new().unwrap();
    let day = d.path().join("2026/12/09");
    std::fs::create_dir_all(&day).unwrap();
    let meta = json!({"type":"session_meta","payload":{"id":SID,"cwd":"/w","source":"cli"}});
    let lines = [
        meta.to_string(),
        codex_msg("user", "Q", T_USER),
        codex_msg("assistant", "A1", T_MID),
        codex_call(T_MID),
        codex_msg("assistant", "Final\n[ymux-reply: no]", T_LAST),
    ];
    std::fs::write(
        day.join(format!("rollout-2026-12-09T10-00-00-{SID}.jsonl")),
        lines.join("\n") + "\n",
    )
    .unwrap();
    match run(&d, AgentKind::Codex, 0) {
        LastAnswer::Answer { text, at_ms, .. } => {
            assert_eq!(text, "Final\n[ymux-reply: no]");
            assert_eq!(at_ms, ms(T_LAST));
        }
        other => panic!("{other:?}"),
    }
}

#[test]
fn text_is_cleaned_not_redacted() {
    let secret = "sk-ant-api03-abcdefgh12345678";
    assert!(crate::activity::redact::redact(secret) != secret);
    let l = vec![
        claude_user("q"),
        claude_assistant(&format!("key {secret}\r\nnext\u{200b}"), T_LAST),
    ];
    let (d, _) = claude_root(&l, "");
    match run(&d, AgentKind::Claude, 0) {
        LastAnswer::Answer { text, .. } => assert_eq!(text, format!("key {secret}\nnext")),
        other => panic!("{other:?}"),
    }
}

#[test]
fn unfinished_last_line_is_ignored() {
    let (d, _) = claude_root(
        &session(),
        &claude_assistant("half written, no newline", T_LAST),
    );
    match run(&d, AgentKind::Claude, 0) {
        LastAnswer::Answer { text, .. } => assert!(text.ends_with("[ymux-reply: yes]")),
        other => panic!("{other:?}"),
    }
}

#[test]
fn refused_file_is_none() {
    let d = TempDir::new().unwrap();
    assert_eq!(run(&d, AgentKind::Claude, 0), LastAnswer::None);
}

#[test]
fn long_answer_keeps_its_last_line() {
    let body = "é".repeat(20_000) + "\n[ymux-reply: yes]";
    let (t, cut) = cap_answer(&body);
    assert!(cut && t.len() <= ANSWER_MAX);
    assert!(t.ends_with("\n[ymux-reply: yes]") && t.contains(TRUNCATED));
    assert!(std::str::from_utf8(t.as_bytes()).is_ok());
    assert_eq!(cap_answer("short"), ("short".to_string(), false));
}

#[test]
fn long_last_line_is_dropped_and_answer_still_fits() {
    let body = "a".repeat(40_000) + "\n" + &"b".repeat(5_000);
    let (t, cut) = cap_answer(&body);
    assert!(cut && t.len() <= ANSWER_MAX && t.ends_with(TRUNCATED));
}

#[test]
fn a_huge_line_ends_the_walk() {
    let mut l = session();
    // Between "Part 1" and "Part 2": the walk (newest first) reaches it, cannot
    // parse it and stops, so "Part 1" before it is not joined.
    l.insert(
        5,
        json!({"type":"attachment","blob":"x".repeat(MAX_LINE as usize + 10)}).to_string(),
    );
    let (d, _) = claude_root(&l, "");
    match run(&d, AgentKind::Claude, 0) {
        LastAnswer::Answer { text, .. } => assert_eq!(text, "Part 2\n[ymux-reply: yes]"),
        other => panic!("{other:?}"),
    }
}

#[test]
fn debug_never_shows_the_text() {
    let a = LastAnswer::Answer {
        text: "top-secret-text".into(),
        at_ms: 1,
        id: "7.0".into(),
        truncated: false,
    };
    let s = format!("{a:?}");
    assert!(!s.contains("secret") && s.contains("text_len"));
}
