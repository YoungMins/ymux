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

const A_USER: &str = "2026-12-09T10:00:00Z";
const A_MID: &str = "2026-12-09T10:00:05Z";
const A_LAST: &str = "2026-12-09T10:00:10Z";

fn agy_line(step: u64, source: &str, ty: &str, ts: &str, extra: Value) -> String {
    let mut v = json!({"step_index":step,"source":source,"type":ty,
                       "status":"DONE","created_at":ts});
    if let (Some(m), Some(e)) = (v.as_object_mut(), extra.as_object()) {
        for (k, x) in e {
            m.insert(k.clone(), x.clone());
        }
    }
    v.to_string()
}

fn agy_user(text: &str, ts: &str) -> String {
    let content = format!(
        "<USER_REQUEST>\n{text}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: 2026-12-09T19:00:00+09:00\n</ADDITIONAL_METADATA>"
    );
    agy_line(
        0,
        "USER_EXPLICIT",
        "USER_INPUT",
        ts,
        json!({"content":content}),
    )
}

fn agy_tool_calls() -> Value {
    json!([{"name":"view_file","args":{"Path":"/w/a.rs"}}])
}

fn agy_tools(ts: &str) -> String {
    agy_line(
        1,
        "MODEL",
        "PLANNER_RESPONSE",
        ts,
        json!({"model":"m","input_tokens":1,"cache_read_tokens":0,"output_tokens":1,
               "tool_calls":agy_tool_calls()}),
    )
}

fn agy_generic(ts: &str) -> String {
    agy_line(2, "MODEL", "GENERIC", ts, json!({"content":"ok"}))
}

fn agy_answer(text: &str, ts: &str) -> String {
    agy_line(
        3,
        "MODEL",
        "PLANNER_RESPONSE",
        ts,
        json!({"content":text,"thinking":"…"}),
    )
}

fn agy_system(ts: &str) -> String {
    agy_line(
        4,
        "SYSTEM",
        "SYSTEM_MESSAGE",
        ts,
        json!({"content":"<SYSTEM_MESSAGE>x</SYSTEM_MESSAGE>"}),
    )
}

fn agy_root(full: &[String], truncated: Option<&[String]>) -> (TempDir, u64) {
    let d = TempDir::new().unwrap();
    let p = crate::agent_scan_disk::agy_transcript_path(d.path(), SID);
    let dir = p.parent().unwrap();
    std::fs::create_dir_all(dir).unwrap();
    std::fs::write(&p, format!("{}\n", full.join("\n"))).unwrap();
    if let Some(t) = truncated {
        std::fs::write(dir.join("transcript.jsonl"), format!("{}\n", t.join("\n"))).unwrap();
    }
    let off: usize = full[..full.len() - 1].iter().map(|l| l.len() + 1).sum();
    (d, off as u64)
}

fn agy_session() -> Vec<String> {
    vec![
        agy_user("do it", A_USER),
        agy_tools(A_MID),
        agy_generic(A_MID),
        agy_answer("Done\n[ymux-reply: yes]", A_LAST),
    ]
}

#[test]
fn agy_last_answer_is_the_final_planner_response() {
    let (d, off) = agy_root(&agy_session(), None);
    assert_eq!(
        run(&d, AgentKind::Agy, 0),
        LastAnswer::Answer {
            text: "Done\n[ymux-reply: yes]".into(),
            at_ms: ms(A_LAST),
            id: format!("{off}.0"),
            truncated: false,
        }
    );
}

#[test]
fn agy_answer_stamped_with_its_turn_start_counts_for_a_prompt_sent_that_second() {
    // agy stamps the whole turn with the second it took the prompt.
    let l = vec![agy_user("go", A_USER), agy_answer("Done", A_USER)];
    let (d, _) = agy_root(&l, None);
    match run(&d, AgentKind::Agy, ms(A_USER) + 700) {
        LastAnswer::Answer { text, .. } => assert_eq!(text, "Done"),
        other => panic!("{other:?}"),
    }
    // An answer from a turn that began seconds before the prompt is old.
    assert_eq!(
        run(&d, AgentKind::Agy, ms(A_USER) + 3000),
        LastAnswer::Stale
    );
}

#[test]
fn agy_long_answer_keeps_its_tag_from_the_full_transcript() {
    let long = format!("{}\n[ymux-reply: yes]", "x".repeat(5000));
    let cut: String = long.chars().take(2600).collect();
    let full = vec![agy_user("go", A_USER), agy_answer(&long, A_LAST)];
    let trunc = vec![agy_user("go", A_USER), agy_answer(&cut, A_LAST)];
    let (d, _) = agy_root(&full, Some(&trunc));
    match run(&d, AgentKind::Agy, 0) {
        LastAnswer::Answer { text, .. } => {
            assert!(text.ends_with("[ymux-reply: yes]"));
            assert_eq!(text.chars().count(), 5018);
        }
        other => panic!("{other:?}"),
    }
}

#[test]
fn agy_narration_with_tool_calls_and_tool_output_are_not_the_answer() {
    let narr = agy_line(
        1,
        "MODEL",
        "PLANNER_RESPONSE",
        A_MID,
        json!({"content":"Let me check","tool_calls":agy_tool_calls()}),
    );
    let (d, _) = agy_root(
        &[agy_user("go", A_USER), narr.clone(), agy_generic(A_LAST)],
        None,
    );
    assert_eq!(run(&d, AgentKind::Agy, 0), LastAnswer::Stale);
    let (d, _) = agy_root(&[agy_user("go", A_USER), narr], None);
    assert_eq!(run(&d, AgentKind::Agy, 0), LastAnswer::Stale);
}

#[test]
fn agy_system_message_ends_the_run_and_thinking_steps_are_skipped() {
    let thinking = agy_line(
        3,
        "MODEL",
        "PLANNER_RESPONSE",
        A_MID,
        json!({"thinking":"hmm"}),
    );
    let l = vec![
        agy_user("go", A_USER),
        agy_answer("Old", A_MID),
        agy_system(A_MID),
        thinking,
        agy_answer("New", A_LAST),
    ];
    let (d, _) = agy_root(&l, None);
    match run(&d, AgentKind::Agy, 0) {
        LastAnswer::Answer { text, .. } => assert_eq!(text, "New"),
        other => panic!("{other:?}"),
    }
}

#[test]
fn agy_unfinished_step_is_stale() {
    let half = agy_line(
        3,
        "MODEL",
        "PLANNER_RESPONSE",
        A_LAST,
        json!({"content":"half","status":"RUNNING"}),
    );
    let (d, _) = agy_root(&[agy_user("go", A_USER), half], None);
    assert_eq!(run(&d, AgentKind::Agy, 0), LastAnswer::Stale);
}

#[test]
// agy stamps a whole turn with its start second: the same second (and the
// one before, as slack) still counts; two seconds later does not.
fn agy_whole_second_timestamps_against_since() {
    let (d, _) = agy_root(&agy_session(), None);
    assert!(matches!(
        run(&d, AgentKind::Agy, ms(A_LAST)),
        LastAnswer::Answer { .. }
    ));
    assert_eq!(
        run(&d, AgentKind::Agy, ms(A_LAST) + 2001),
        LastAnswer::Stale
    );
    let (d, _) = agy_root(
        &[
            agy_user("one", A_USER),
            agy_answer("Old", A_MID),
            agy_user("two", A_LAST),
        ],
        None,
    );
    assert_eq!(run(&d, AgentKind::Agy, ms(A_USER)), LastAnswer::Stale);
}

#[test]
fn agy_disk_binding_reads_without_a_recorded_cwd() {
    let (d, _) = agy_root(&agy_session(), None);
    let got = last_answer(
        &bind(AgentKind::Agy, IdSource::Disk),
        d.path(),
        "/w",
        0,
        &mut None,
    );
    assert!(matches!(got, LastAnswer::Answer { .. }), "{got:?}");
}

#[test]
fn agy_garbage_lines_never_panic() {
    let l = vec![
        agy_user("go", A_USER),
        "[1,2".to_string(),
        r#"{"type":5,"status":[],"content":{},"tool_calls":"x"}"#.to_string(),
        agy_answer("Fine", A_LAST),
    ];
    let (d, _) = agy_root(&l, None);
    match run(&d, AgentKind::Agy, 0) {
        LastAnswer::Answer { text, .. } => assert_eq!(text, "Fine"),
        other => panic!("{other:?}"),
    }
}

#[test]
fn a_message_queued_mid_turn_ends_the_answer_run() {
    let queued = json!({"type":"attachment","attachment":{"type":"queued_command",
                        "commandMode":"prompt","prompt":"also this"}});
    let lines = [
        claude_user("Q"),
        claude_assistant("before", T_USER),
        queued.to_string(),
        claude_assistant("after", T_USER),
    ];
    let (d, _) = claude_root(&lines, "");
    match run(&d, AgentKind::Claude, 0) {
        LastAnswer::Answer { text, .. } => assert_eq!(text, "after"),
        other => panic!("{other:?}"),
    }
}
