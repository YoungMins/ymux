//! The phone's and the manager view's replies, byte for byte, over made-up
//! transcripts with tool results and diffs. `golden_phone.txt` was recorded
//! before the local chat view added "rich" reading: none of that may show up
//! here.

use super::*;
use serde_json::json;

const SID: &str = "0a1b2c3d-0000-4000-8000-0000000000aa";
const T0: &str = "2026-11-12T13:43:44.123Z";
const PNG: &str = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB";

fn claude_lines() -> Vec<Value> {
    let line = |ty: &str, content: Value| {
        json!({"type": ty, "timestamp": T0, "cwd": "/w",
               "message": {"role": ty, "content": content}})
    };
    let result = |id: &str, content: Value, extra: Value| {
        let mut v = line(
            "user",
            json!([{"type": "tool_result", "tool_use_id": id, "content": content}]),
        );
        v["toolUseResult"] = extra;
        v
    };
    let mut meta = line("user", json!("meta text"));
    meta["isMeta"] = json!(true);
    let mut side = line("assistant", json!([{"type": "text", "text": "sidechain"}]));
    side["isSidechain"] = json!(true);
    let mut lines: Vec<Value> = (0..45)
        .map(|i| line("user", json!(format!("filler message {i}"))))
        .collect();
    lines.extend([
        line("user", json!("edit the file please, password: hunter2")),
        line(
            "assistant",
            json!([
                {"type": "thinking", "thinking": "secret reasoning"},
                {"type": "text", "text": "Sure.\r\nHere \u{1b}[31mwe go."},
                {"type": "tool_use", "id": "t1", "name": "Edit",
                 "input": {"file_path": "/w/a.rs", "old_string": "a\nb", "new_string": "a\nc"}},
                {"type": "tool_use", "id": "t2", "name": "Bash",
                 "input": {"command": "cargo test\necho done", "description": "tests"}},
                {"type": "tool_use", "id": "t3", "name": "TodoWrite",
                 "input": {"todos": [{"content": "one", "status": "completed"}]}},
                {"type": "tool_use", "id": "t4", "name": "Read",
                 "input": {"file_path": "/w/shot.png"}},
            ]),
        ),
        result(
            "t1",
            json!("The file was updated"),
            json!({"structuredPatch": [{"oldStart": 1, "oldLines": 2, "newStart": 1,
                   "newLines": 2, "lines": [" a", "-b", "+c"]}]}),
        ),
        result(
            "t2",
            json!([{"type": "text", "text": "running 3 tests\nok"}]),
            json!({"stdout": "running 3 tests\nok", "stderr": ""}),
        ),
        result(
            "t4",
            json!([{"type": "image", "source": {"type": "base64",
                    "media_type": "image/png", "data": PNG}}]),
            json!("Error: nothing"),
        ),
        line(
            "user",
            json!([{"type": "text", "text": "look at this"},
                   {"type": "image", "source": {"type": "base64",
                    "media_type": "image/png", "data": PNG}}]),
        ),
        line("user", json!("<bash-input>ls -la</bash-input>")),
        line(
            "assistant",
            json!([{"type": "text", "text": "word ".repeat(3000)}]),
        ),
        meta,
        side,
    ]);
    lines
}

fn codex_lines() -> Vec<Value> {
    let item = |p: Value| json!({"type": "response_item", "timestamp": T0, "payload": p});
    vec![
        json!({"type": "session_meta", "timestamp": T0, "payload": {"cwd": "/w"}}),
        item(json!({"type": "message", "role": "user", "content": [
            {"type": "input_text", "text": "patch it"},
            {"type": "input_image", "image_url": format!("data:image/png;base64,{PNG}")}]})),
        item(json!({"type": "reasoning", "summary": [{"text": "hidden"}]})),
        item(
            json!({"type": "function_call", "name": "shell", "call_id": "c1",
                    "arguments": "{\"command\":[\"bash\",\"-lc\",\"cargo test\"]}"}),
        ),
        item(json!({"type": "function_call_output", "call_id": "c1",
                    "output": "Exit code: 1\nfailed"})),
        item(
            json!({"type": "custom_tool_call", "name": "apply_patch", "call_id": "c2",
                    "input": "*** Begin Patch\n*** Update File: a.rs\n@@\n-a\n+b\n*** End Patch"}),
        ),
        item(json!({"type": "custom_tool_call_output", "call_id": "c2",
                    "output": [{"type": "input_text", "text": "Script completed"},
                               {"type": "input_image",
                                "image_url": format!("data:image/png;base64,{PNG}")}]})),
        item(
            json!({"type": "function_call", "name": "update_plan", "call_id": "c3",
                    "arguments": "{\"plan\":[{\"step\":\"x\",\"status\":\"pending\"}]}"}),
        ),
        item(json!({"type": "message", "role": "assistant", "content": [
            {"type": "output_text", "text": "done"}]})),
    ]
}

fn agy_lines() -> Vec<Value> {
    vec![
        json!({"type": "USER_INPUT", "status": "DONE", "created_at": T0,
               "content": "<USER_REQUEST>fix it</USER_REQUEST>"}),
        json!({"type": "PLANNER_RESPONSE", "status": "DONE", "created_at": T0,
               "thinking": "hidden", "content": "ok",
               "tool_calls": [
                   {"name": "run_command", "args": {"CommandLine": "make"}},
                   {"name": "edit_file", "args": {"Path": "/w/a", "Target": "x",
                                                  "Replacement": "y"}},
                   {"name": "update_steps", "args": {"steps": [
                       {"title": "s", "status": "done"}]}}]}),
    ]
}

/// Every page shape: newest with pictures off and on, a page after the first
/// line, one before the last, and the manager's local reply.
fn replies(agent: AgentKind, lines: &[Value], out: &mut String) {
    let dir = tempfile::TempDir::new().unwrap();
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
    let mut text = String::new();
    let mut starts = Vec::new();
    for l in lines {
        starts.push(text.len() as u64);
        text.push_str(&l.to_string());
        text.push('\n');
    }
    std::fs::write(&path, &text).unwrap();
    let b = Binding {
        agent,
        session_id: SID,
        record_cwd: "",
        source: IdSource::Hook,
    };
    let mut push = |mut v: Value| {
        assert!(v["items"].as_array().is_some_and(|a| !a.is_empty()), "{v}");
        v["conv"] = json!("C");
        out.push_str(&v.to_string());
        out.push('\n');
    };
    let resolve_cached = || Some(path.clone());
    let phone = |conv: &str, pos, images| {
        let v = answer(
            &b,
            dir.path(),
            "",
            conv,
            pos,
            None,
            images,
            true,
            &mut resolve_cached(),
            &mut 0,
        )
        .unwrap();
        // None of the local chat view's data reaches a device.
        for item in v["items"].as_array().into_iter().flatten() {
            for key in ["tool", "result", "more"] {
                assert!(item.get(key).is_none(), "{item}");
            }
            assert_ne!(item["role"], "result");
        }
        let text = v.to_string();
        for secret in [
            "running 3 tests",
            "secret reasoning",
            "structuredPatch",
            "hunter2",
        ] {
            assert!(!text.contains(secret), "{secret}");
        }
        v
    };
    let conv = phone("", None, false)["conv"].as_str().unwrap().to_string();
    let first = starts[1];
    let last = *starts.last().unwrap();
    for images in [false, true] {
        push(phone("", None, images));
        push(phone(&conv, Some(ChatPos::After(first)), images));
        push(phone(&conv, Some(ChatPos::Before(last)), images));
    }
    for pos in [None, Some(ChatPos::After(first))] {
        push(answer_local(&b, dir.path(), "", &conv, pos, &mut resolve_cached()).unwrap());
    }
}

#[test]
fn phone_and_manager_replies_are_unchanged() {
    let mut out = String::new();
    replies(AgentKind::Claude, &claude_lines(), &mut out);
    replies(AgentKind::Codex, &codex_lines(), &mut out);
    replies(AgentKind::Agy, &agy_lines(), &mut out);
    let want = include_str!("golden_phone.txt").replace("\r\n", "\n");
    if std::env::var_os("YMUX_WRITE_GOLDEN").is_some() {
        let to = Path::new(env!("CARGO_MANIFEST_DIR")).join("src/remote/chat/golden_phone.txt");
        std::fs::write(to, &out).unwrap();
        return;
    }
    assert_eq!(out, want);
}
