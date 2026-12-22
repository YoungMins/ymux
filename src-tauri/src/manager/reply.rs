//! Rebuilds the page's answer to a forwarded tool call, field by field.
//!
//! The page is not trusted to be well-formed: every reply is rebuilt here from
//! known keys only, codes are checked against a fixed list and texts are
//! cleaned and clipped. The text goes only to the manager on this machine, so
//! it is NOT redacted (same as `canvas_last_answer`).

use std::collections::VecDeque;

use serde_json::{json, Map, Value};

use super::tools::result_codes;
use crate::remote::clip::clean_chat;

/// Most entries kept by [`ActionLog`].
pub const LOG_MAX: usize = 500;

type Obj = Map<String, Value>;

/// Cleaned text clipped to `max` chars.
fn clip(s: &str, max: usize) -> String {
    clean_chat(s).chars().take(max).collect()
}

fn s(o: &Obj, k: &str, max: usize) -> Option<String> {
    o.get(k).and_then(Value::as_str).map(|v| clip(v, max))
}

/// An optional string: absent / null is `Some(None)`, a wrong type is `None`.
fn opt_s(o: &Obj, k: &str, max: usize) -> Option<Option<String>> {
    match o.get(k) {
        None | Some(Value::Null) => Some(None),
        Some(Value::String(v)) => Some(Some(clip(v, max))),
        _ => None,
    }
}

fn b(o: &Obj, k: &str) -> Option<bool> {
    o.get(k).and_then(Value::as_bool)
}

fn int(o: &Obj, k: &str) -> Option<u32> {
    o.get(k)
        .and_then(Value::as_u64)
        .and_then(|n| u32::try_from(n).ok())
}

fn uuid_str(v: &Value) -> Option<String> {
    let t = v.as_str()?;
    let bs = t.as_bytes();
    let ok = bs.len() == 36
        && bs.iter().enumerate().all(|(i, c)| match i {
            8 | 13 | 18 | 23 => *c == b'-',
            _ => c.is_ascii_hexdigit(),
        });
    ok.then(|| t.to_ascii_lowercase())
}

fn uuid(o: &Obj, k: &str) -> Option<String> {
    o.get(k).and_then(uuid_str)
}

/// `result` checked against the fixed list `codes`.
fn code(o: &Obj, codes: &[&str]) -> Option<String> {
    let r = o.get("result")?.as_str()?;
    codes.contains(&r).then(|| r.to_string())
}

/// A list: entries that fail to rebuild are dropped, at most `max` kept.
fn list(v: &Value, max: usize, f: impl Fn(&Obj) -> Option<Value>) -> Option<Vec<Value>> {
    let arr = v.as_array()?;
    Some(
        arr.iter()
            .filter_map(|e| e.as_object().and_then(&f))
            .take(max)
            .collect(),
    )
}

fn result_only(o: &Obj, codes: &[&str]) -> Option<Value> {
    Some(json!({ "result": code(o, codes)? }))
}

fn workspace_entry(o: &Obj) -> Option<Value> {
    let mode = o.get("mode")?.as_str()?;
    if mode != "canvas" && mode != "split" {
        return None;
    }
    Some(json!({
        "id": int(o, "id")?,
        "name": s(o, "name", 120)?,
        "active": b(o, "active")?,
        "archived": b(o, "archived")?,
        "mode": mode,
        "panels": int(o, "panels")?,
    }))
}

fn panel_entry(o: &Obj) -> Option<Value> {
    let mut m = Obj::new();
    m.insert("id".into(), json!(uuid(o, "id")?));
    m.insert("workspace".into(), json!(int(o, "workspace")?));
    m.insert("kind".into(), json!(s(o, "kind", 32)?));
    m.insert("title".into(), json!(s(o, "title", 120)?));
    m.insert("cwd".into(), json!(s(o, "cwd", 1024)?));
    if let Some(a) = opt_s(o, "agent", 32)? {
        m.insert("agent".into(), json!(a));
    }
    if let Some(a) = opt_s(o, "status", 16)? {
        m.insert("status".into(), json!(a));
    }
    m.insert("manager_created".into(), json!(b(o, "manager_created")?));
    Some(Value::Object(m))
}

fn link_entry(o: &Obj) -> Option<Value> {
    Some(json!({
        "id": s(o, "id", 64)?,
        "from": uuid(o, "from")?,
        "to": uuid(o, "to")?,
        "enabled": b(o, "enabled")?,
        "max_rounds": int(o, "max_rounds")?,
        "instruction": s(o, "instruction", 500)?,
        "active": b(o, "active")?,
    }))
}

fn log_entry(o: &Obj) -> Option<Value> {
    let kind = o.get("kind")?.as_str()?;
    let status = o.get("status")?.as_str()?;
    if !["start", "hop"].contains(&kind)
        || !["queued", "sent", "not-sent", "refused"].contains(&status)
    {
        return None;
    }
    Some(json!({
        "kind": kind,
        "from": s(o, "from", 120)?,
        "to": opt_s(o, "to", 120)?,
        "round": match o.get("round") {
            None | Some(Value::Null) => None,
            _ => Some(int(o, "round")?),
        },
        "status": status,
        "text": s(o, "text", 4000)?,
    }))
}

/// Inserts `o[key]` as an integer when present; a wrong type fails.
fn put_int(m: &mut Obj, o: &Obj, key: &str) -> Option<()> {
    match o.get(key) {
        None | Some(Value::Null) => {}
        Some(v) => {
            m.insert(key.into(), json!(u32::try_from(v.as_u64()?).ok()?));
        }
    }
    Some(())
}

/// Rebuilds the page's reply to `tool`. `None`: malformed, or a tool that
/// runs in Rust and never comes from the page.
pub fn rebuild(tool: &str, data: &Value) -> Option<Value> {
    let o = data.as_object()?;
    // Every allowed code comes from the one table in `tools.rs`.
    let codes = result_codes(tool);
    // A tool that returns a payload answers a bare `{result}` when it could
    // not produce one (`failed`, `gone`); `ok` always carries the payload.
    if matches!(
        tool,
        "workspace_list" | "panel_list" | "panel_read" | "link_list" | "link_log"
    ) && o.contains_key("result")
    {
        let c = code(o, codes).filter(|c| c != "ok")?;
        return Some(json!({ "result": c }));
    }
    match tool {
        "workspace_list" => {
            let l = list(o.get("workspaces")?, 64, workspace_entry)?;
            Some(json!({ "workspaces": l }))
        }
        "workspace_create" => {
            let mut m = Obj::new();
            m.insert("result".into(), json!(code(o, codes)?));
            put_int(&mut m, o, "workspace")?;
            Some(Value::Object(m))
        }
        "workspace_rename" | "workspace_switch" | "workspace_archive" => result_only(o, codes),
        "panel_list" => {
            let l = list(o.get("panels")?, 128, panel_entry)?;
            Some(json!({ "panels": l }))
        }
        "panel_spawn" => {
            let mut m = Obj::new();
            m.insert("result".into(), json!(code(o, codes)?));
            match o.get("panel") {
                None | Some(Value::Null) => {}
                Some(v) => {
                    m.insert("panel".into(), json!(uuid_str(v)?));
                }
            }
            Some(Value::Object(m))
        }
        "panel_close" | "panel_move" | "panel_escape" | "panel_type" => result_only(o, codes),
        "panel_read" => {
            let lines: Vec<Value> = o
                .get("lines")?
                .as_array()?
                .iter()
                .map(|l| l.as_str().map(|t| json!(clip(t, 2000))))
                .collect::<Option<_>>()?;
            // The newest lines are the useful ones.
            let skip = lines.len().saturating_sub(200);
            let lines: Vec<Value> = lines.into_iter().skip(skip).collect();
            Some(json!({
                "lines": lines,
                "status": s(o, "status", 16)?,
                "menu": b(o, "menu")?,
            }))
        }
        "link_list" => {
            let l = list(o.get("links")?, 128, link_entry)?;
            Some(json!({ "links": l }))
        }
        "link_log" => Some(json!({
            "active": b(o, "active")?,
            "end": opt_s(o, "end", 32)?,
            "entries": list(o.get("entries")?, 20, log_entry)?,
        })),
        "link_create" => {
            let mut m = Obj::new();
            m.insert("result".into(), json!(code(o, codes)?));
            match o.get("link") {
                None | Some(Value::Null) => {}
                Some(v) => {
                    m.insert("link".into(), link_entry(v.as_object()?)?);
                }
            }
            Some(Value::Object(m))
        }
        "link_remove" | "link_start" | "link_stop" => result_only(o, codes),
        "recipe_apply" => {
            let mut m = Obj::new();
            m.insert("result".into(), json!(code(o, codes)?));
            put_int(&mut m, o, "workspace")?;
            match o.get("panels") {
                None | Some(Value::Null) => {}
                Some(v) => {
                    let mut p = Obj::new();
                    for (k, val) in v.as_object()? {
                        if let Some(id) = uuid_str(val) {
                            p.insert(clip(k, 64), json!(id));
                        }
                    }
                    m.insert("panels".into(), Value::Object(p));
                }
            }
            Some(Value::Object(m))
        }
        _ => None,
    }
}

#[derive(Debug, Clone)]
struct Entry {
    seq: u64,
    at_ms: u64,
    tool: String,
    target: String,
    result: String,
}

/// The manager's recent actions: a ring of [`LOG_MAX`] numbered entries.
#[derive(Debug, Default)]
pub struct ActionLog {
    entries: VecDeque<Entry>,
    last: u64,
}

impl ActionLog {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn push(&mut self, at_ms: u64, tool: &str, target: &str, result: &str) {
        self.last += 1;
        if self.entries.len() >= LOG_MAX {
            self.entries.pop_front();
        }
        self.entries.push_back(Entry {
            seq: self.last,
            at_ms,
            tool: clip(tool, 32),
            target: clip(target, 120),
            result: clip(result, 32),
        });
    }

    /// Entries after `seq`, oldest first, and the last sequence number.
    pub fn since(&self, seq: u64) -> (Vec<Value>, u64) {
        let v = self
            .entries
            .iter()
            .filter(|e| e.seq > seq)
            .map(|e| {
                json!({
                    "seq": e.seq,
                    "at_ms": e.at_ms,
                    "tool": e.tool,
                    "target": e.target,
                    "result": e.result,
                })
            })
            .collect();
        (v, self.last)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const ID: &str = "123e4567-e89b-12d3-a456-426614174000";

    #[test]
    fn rebuild_drops_unknown_fields_and_bad_codes() {
        assert_eq!(rebuild("panel_type", &json!({"result": "rm -rf"})), None);
        assert_eq!(
            rebuild("panel_type", &json!({"result": "sent", "x": 1})),
            Some(json!({"result": "sent"}))
        );
        assert_eq!(
            rebuild("link_remove", &json!({"result": "refused"})),
            Some(json!({"result": "refused"}))
        );
        assert_eq!(rebuild("project_create", &json!({"result": "ok"})), None);
        let r = rebuild(
            "panel_list",
            &json!({"extra": 1, "panels": [
                {"id": ID.to_uppercase(), "workspace": 1, "kind": "terminal", "title": "t",
                 "cwd": "/a", "manager_created": false, "evil": true},
                {"id": "nope", "workspace": 1, "kind": "k", "title": "t", "cwd": "", "manager_created": true},
            ]}),
        )
        .unwrap();
        let p = r["panels"].as_array().unwrap();
        assert_eq!(p.len(), 1);
        assert_eq!(p[0]["id"], ID);
        assert!(p[0].get("evil").is_none() && p[0].get("agent").is_none());
        assert_eq!(rebuild("panel_list", &json!({"panels": "x"})), None);
        assert_eq!(
            rebuild("workspace_list", &json!({"workspaces": [{"id": -1}]})),
            Some(json!({"workspaces": []}))
        );
    }

    #[test]
    fn every_page_tool_accepts_failed_and_its_own_codes() {
        use crate::manager::tools::{page_tool_names, result_codes};
        for tool in page_tool_names() {
            // The page's catch-all answer is valid for every tool.
            assert_eq!(
                rebuild(tool, &json!({"result": "failed"})),
                Some(json!({"result": "failed"})),
                "{tool} must accept failed"
            );
            // A made-up code never is.
            assert_eq!(rebuild(tool, &json!({"result": "rm -rf"})), None, "{tool}");
            // Result-only tools take exactly the codes of the one table.
            let payload = [
                "workspace_list",
                "panel_list",
                "link_list",
                "panel_read",
                "workspace_create",
                "panel_spawn",
                "link_create",
                "recipe_apply",
                "link_log",
            ];
            if payload.contains(&tool) {
                continue;
            }
            for c in result_codes(tool) {
                assert_eq!(
                    rebuild(tool, &json!({"result": c})),
                    Some(json!({"result": c})),
                    "{tool} must accept {c}"
                );
            }
        }
        // Payload tools take their table codes beside the payload too.
        for (tool, c) in [
            ("workspace_create", "full"),
            ("panel_spawn", "full"),
            ("link_create", "cross-workspace"),
            ("recipe_apply", "full"),
        ] {
            assert!(result_codes_has(tool, c));
            assert_eq!(
                rebuild(tool, &json!({"result": c})),
                Some(json!({"result": c}))
            );
        }
    }

    fn result_codes_has(tool: &str, c: &str) -> bool {
        crate::manager::tools::result_codes(tool).contains(&c)
    }

    #[test]
    fn panel_read_of_an_unknown_panel_answers_gone() {
        assert_eq!(
            rebuild("panel_read", &json!({"result": "gone"})),
            Some(json!({"result": "gone"}))
        );
        // `ok` is not a bare answer: a read carries its lines.
        assert_eq!(rebuild("panel_read", &json!({"result": "ok"})), None);
    }

    #[test]
    fn rebuild_link_log_field_by_field() {
        let e = json!({"kind": "hop", "from": "f".repeat(300), "to": "B", "round": 2,
                       "status": "sent", "text": "x".repeat(5000), "tag": "secret"});
        let mut entries = vec![
            json!({"kind": "stop", "from": "A", "to": null, "round": null, "status": "sent", "text": ""}),
            json!({"kind": "hop", "from": "A", "to": null, "round": null, "status": "lost", "text": ""}),
            json!({"kind": "start", "from": "A", "to": null, "round": null, "status": "queued", "text": "go"}),
        ];
        entries.extend(vec![e; 25]);
        let r = rebuild(
            "link_log",
            &json!({"active": true, "end": "e".repeat(99), "entries": entries, "junk": 1}),
        )
        .unwrap();
        assert_eq!(r.as_object().unwrap().len(), 3);
        assert_eq!(r["active"], true);
        assert_eq!(r["end"].as_str().unwrap().len(), 32);
        let l = r["entries"].as_array().unwrap();
        assert_eq!(l.len(), 20);
        assert_eq!(
            l[0],
            json!({"kind": "start", "from": "A", "to": null, "round": null, "status": "queued", "text": "go"})
        );
        assert_eq!(l[1]["from"].as_str().unwrap().len(), 120);
        assert_eq!(l[1]["text"].as_str().unwrap().len(), 4000);
        assert_eq!(l[1]["round"], 2);
        assert!(l[1].get("tag").is_none());
        assert_eq!(
            rebuild(
                "link_log",
                &json!({"active": false, "end": null, "entries": []})
            ),
            Some(json!({"active": false, "end": null, "entries": []}))
        );
        assert_eq!(
            rebuild("link_log", &json!({"result": "gone"})),
            Some(json!({"result": "gone"}))
        );
        assert_eq!(rebuild("link_log", &json!({"result": "ok"})), None);
    }

    #[test]
    fn rebuild_clips_lines() {
        let lines: Vec<String> = (0..201)
            .map(|i| format!("l{i}\u{1b}\u{7} sk-ant-api03-abcdef"))
            .collect();
        let r = rebuild(
            "panel_read",
            &json!({"lines": lines, "status": "working", "menu": false}),
        )
        .unwrap();
        let l = r["lines"].as_array().unwrap();
        assert_eq!(l.len(), 200);
        assert_eq!(l[0], "l1 sk-ant-api03-abcdef");
        let long = rebuild(
            "panel_read",
            &json!({"lines": ["a".repeat(5000)], "status": "x", "menu": true}),
        )
        .unwrap();
        assert_eq!(long["lines"][0].as_str().unwrap().chars().count(), 2000);
        assert_eq!(
            rebuild(
                "panel_read",
                &json!({"lines": [1], "status": "x", "menu": true})
            ),
            None
        );
    }

    #[test]
    fn action_log_ring_and_since() {
        let mut log = ActionLog::new();
        for i in 0..501u64 {
            log.push(i, "panel_type", &"t".repeat(300), "sent");
        }
        let (all, last) = log.since(0);
        assert_eq!(all.len(), 500);
        assert_eq!(last, 501);
        assert_eq!(all[0]["seq"], 2);
        assert_eq!(all[0]["target"].as_str().unwrap().chars().count(), 120);
        assert!(log.since(last).0.is_empty());
        assert_eq!(log.since(499).0.len(), 2);
    }
}
