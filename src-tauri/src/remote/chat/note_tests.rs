//! Command, output and compaction items: the local chat view's alone.

use super::last::last_answer;
use super::rich::{detail, page};
use super::*;
use serde_json::json;
use tempfile::TempDir;

const SID: &str = "0a1b2c3d-0000-4000-8000-0000000000cc";
const T0: &str = "2026-11-12T13:43:44.123Z";

fn user(text: &str) -> Value {
    json!({"type": "user", "timestamp": T0, "cwd": "/w",
           "message": {"role": "user", "content": text}})
}

fn system(subtype: &str, content: &str) -> Value {
    json!({"type": "system", "subtype": subtype, "timestamp": T0, "content": content})
}

fn boundary() -> Value {
    let mut v = system("compact_boundary", "Conversation compacted");
    v["compactMetadata"] = json!({"trigger": "auto", "preTokens": 367000, "postTokens": 52000});
    v
}

fn command(name: &str, args: &str) -> String {
    format!(
        "<command-name>/{name}</command-name>\n  <command-message>{name}</command-message>\n  \
         <command-args>{args}</command-args>"
    )
}

fn stdout(text: &str) -> String {
    format!("<local-command-stdout>{text}</local-command-stdout>")
}

fn lines() -> Vec<Value> {
    let mut meta = user(&stdout("meta"));
    meta["isMeta"] = json!(true);
    let mut side = user(&command("side", ""));
    side["isSidechain"] = json!(true);
    vec![
        user("hello"),
        user(&command("model", "opus")),
        user(&stdout("Set model to \u{1b}[1mOpus\u{1b}[22m")),
        system(
            "local_command",
            "<command-message>a:b</command-message>\n<command-name>/a:b</command-name>\n\
             <command-args>x <command-name>y</command-name></command-args>",
        ),
        system(
            "local_command",
            "<local-command-stderr>nope</local-command-stderr>",
        ),
        user(&stdout("")),
        user(&stdout("(no content)")),
        meta,
        side,
        user("what is <command-name>/x</command-name> here?"),
        boundary(),
    ]
}

struct Chat {
    dir: TempDir,
    agent: AgentKind,
    path: PathBuf,
}

impl Chat {
    fn new(agent: AgentKind, lines: &[Value]) -> Chat {
        let dir = TempDir::new().unwrap();
        let path = match agent {
            AgentKind::Codex => dir.path().join(format!("rollout-{SID}.jsonl")),
            _ => dir.path().join(format!("{SID}.jsonl")),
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

    fn read(&self, pos: Option<ChatPos>, conv: &str) -> Value {
        let mut cached = Some(self.path.clone());
        let v = page(
            &self.binding(),
            self.dir.path(),
            "",
            conv,
            pos,
            None,
            &mut cached,
        );
        v["page"].clone()
    }

    fn items(&self) -> Vec<Value> {
        self.read(None, "")["items"].as_array().unwrap().clone()
    }
}

fn brief(items: &[Value]) -> Vec<(String, String)> {
    let s = |v: &Value| v.as_str().unwrap().to_string();
    items
        .iter()
        .map(|i| (s(&i["role"]), s(&i["text"])))
        .collect()
}

#[test]
fn claude_commands_output_and_compaction() {
    let items = Chat::new(AgentKind::Claude, &lines()).items();
    let want = [
        ("user", "hello"),
        ("command", "/model opus"),
        ("output", "Set model to Opus"),
        ("command", "/a:b x <command-name>y</command-name>"),
        ("output", "nope"),
        ("user", "what is <command-name>/x</command-name> here?"),
        ("compact", ""),
    ];
    assert_eq!(
        brief(&items),
        want.map(|(r, t)| (r.to_string(), t.to_string()))
    );
    assert_eq!(
        items[1]["command"],
        json!({"name": "model", "args": "opus"})
    );
    assert!(items[1]["id"].as_str().unwrap().ends_with(".60"));
    assert_eq!(items[3]["command"]["name"], "a:b");
    assert_eq!(
        items[6]["compact"],
        json!({"trigger": "auto", "before": 367000, "after": 52000})
    );
    assert!(items[0]["id"].as_str().unwrap().ends_with(".0"));
}

#[test]
fn codex_compaction_only_from_the_completed_item() {
    let c = Chat::new(
        AgentKind::Codex,
        &[
            json!({"type": "compacted", "timestamp": T0, "payload": {"message": "big"}}),
            json!({"type": "event_msg", "timestamp": T0, "payload":
                {"type": "item_completed", "item": {"type": "ContextCompaction"}}}),
        ],
    );
    let items = c.items();
    assert_eq!(items.len(), 1);
    assert_eq!(
        items[0]["compact"],
        json!({"trigger": "", "before": 0, "after": 0})
    );
}

#[test]
fn a_cut_output_has_its_detail() {
    let long = "line\n".repeat(40_000);
    let c = Chat::new(AgentKind::Claude, &[user(&stdout(&long))]);
    let v = c.read(None, "");
    let item = &v["items"][0];
    assert_eq!(item["more"], true);
    let mut cached = Some(c.path.clone());
    let d = detail(
        &c.binding(),
        c.dir.path(),
        "",
        v["conv"].as_str().unwrap(),
        item["id"].as_str().unwrap(),
        None,
        &mut cached,
    );
    assert_eq!(d["text"].as_str().unwrap(), long.trim_end());
    assert_eq!(d["truncated"], false);
}

#[test]
fn a_command_and_its_output_across_two_pages() {
    let mut all = vec![user(&command("cost", ""))];
    all.push(user(&stdout("spent")));
    // Enough lines that the output opens the newest page.
    all.extend((0..CHAT_ITEMS_MAX - 1).map(|i| user(&format!("m{i}"))));
    let c = Chat::new(AgentKind::Claude, &all);
    let newest = c.read(None, "");
    assert_eq!(newest["items"][0]["role"], "output");
    let before = ChatPos::Before(newest["start"].as_u64().unwrap());
    let older = c.read(Some(before), newest["conv"].as_str().unwrap());
    assert_eq!(older["items"][0]["text"], "/cost");
}

#[test]
fn the_phone_the_manager_and_the_canvas_show_none_of_it() {
    let c = Chat::new(AgentKind::Claude, &lines());
    let phone = read(AgentKind::Claude, SID, &c.path, "", None);
    let mut cached = Some(c.path.clone());
    let manager = answer_local(&c.binding(), c.dir.path(), "", "", None, &mut cached).unwrap();
    for v in [phone, manager] {
        let items = v["items"].as_array().unwrap();
        assert_eq!(items.len(), 2, "{v}");
        assert!(items.iter().all(|i| i["role"] == "user"));
    }
}

#[test]
fn the_canvas_answer_is_the_same_with_notes_after_it() {
    let answer = json!({"type": "assistant", "timestamp": T0,
        "message": {"role": "assistant", "stop_reason": "end_turn",
                    "content": [{"type": "text", "text": "done"}]}});
    let mut with = vec![user("hello"), answer];
    let last = |lines: &[Value]| {
        let c = Chat::new(AgentKind::Claude, lines);
        let mut cached = Some(c.path.clone());
        last_answer(&c.binding(), c.dir.path(), "", 0, &mut cached)
    };
    let plain = last(&with);
    with.extend([
        user(&command("cost", "")),
        user(&stdout("spent")),
        boundary(),
    ]);
    let after = last(&with);
    assert_eq!(serde_json::to_value(&plain).unwrap()["text"], "done");
    assert_eq!(serde_json::to_value(&after).unwrap()["text"], "done");
}

#[test]
fn escape_sequences_are_removed_whole() {
    let out = "a \u{1b}]0;title\nb \u{1b}(Bc \u{1b})0d \u{1b}]8;;u\u{7}e \u{1b}]8;;u\u{1b}\\f";
    let items = Chat::new(
        AgentKind::Claude,
        &[
            user(&stdout(out)),
            user(&command("x", "\u{1b}[31mred\u{1b}[0m")),
        ],
    )
    .items();
    assert_eq!(items[0]["text"], "a \nb c d e f");
    assert_eq!(items[1]["text"], "/x red");
    assert_eq!(items[1]["command"]["args"], "red");
}
