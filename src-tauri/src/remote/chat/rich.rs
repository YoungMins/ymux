//! "Rich" reading for the local chat view (experimental): the same transcript,
//! vetting, paging and item ids as the phone's `chat`, plus what each tool call
//! did and what came back (`src/chat/host.ts`). Local only: the text is cleaned
//! but NOT redacted, and nothing here is ever sent to a device or logged.
//!
//! A tool call keeps the item (and id) the plain reader gives it and gains
//! `tool`; results are items of their own, `<line offset>.<40 + n>`, which
//! never meet the text items (0..20), the picture-only ones (20..40) or the
//! picture ids (100.., 1000..). Unknown shapes degrade to kind `other`.
//! What the plain reader hides (a slash command, its output, a compaction)
//! is items `<line offset>.<60 + n>`.
//!
//! Diff line numbers: `structuredPatch` and a whole-file `Write` carry real
//! ones; anything worked out from a call alone (Edit, a Codex patch) has
//! `old_start` / `new_start` 0 = unknown.

use std::path::{Path, PathBuf};

use base64::Engine as _;
use serde_json::{json, Map, Value};

use super::json::{self, J};
use super::{
    conv_id, fileimg, flag, pics, read_opened_with, resolve, subagents, summarize, with_items_r,
    Binding, ItemP, Line, OpenErr, Rd, Resolved, Src,
};
use crate::agent_sessions::AgentKind;
use crate::remote::clip::clean_chat;
use crate::remote::proto::ChatPos;

/// The items of one page weigh at most this much serialized (the first line of
/// a page is always taken, so paging moves whatever it holds).
pub const PAGE_BYTES: usize = 256 * 1024;
/// Most result items one line yields.
pub const RESULTS_MAX: usize = 20;
/// The number after the dot of a line's first result item.
pub const RESULT_IDX: u32 = 40;
/// The number after the dot of a line's first command, output or compaction.
pub const NOTE_IDX: u32 = RESULT_IDX + RESULTS_MAX as u32;
const TODOS_MAX: usize = 50;
/// Characters of a plan to approve, shown with its call.
const PLAN_CHARS: usize = 8000;
const TODO_CHARS: usize = 200;
const FIELD_CHARS: usize = 1024;
/// A message always keeps at least this much, however full its line is.
const TEXT_FLOOR: usize = 256;

/// How much of each part is taken.
#[derive(Debug, Clone, Copy)]
pub struct Caps {
    /// Bytes of one message, tool input or output.
    pub item_text: usize,
    /// Bytes of all the messages of one line together.
    pub line_text: usize,
    diff_lines: usize,
    diff_bytes: usize,
    preview_lines: usize,
    preview_chars: usize,
    /// The file is a subagent's own: show its sidechain lines.
    pub sidechain: bool,
}

/// What a page shows.
pub const PAGE: Caps = Caps {
    item_text: 128 * 1024,
    line_text: 128 * 1024,
    diff_lines: 120,
    diff_bytes: 8 * 1024,
    preview_lines: 20,
    preview_chars: 2000,
    sidechain: false,
};

/// [`PAGE`] of a subagent's transcript.
pub const SUB_PAGE: Caps = Caps {
    sidechain: true,
    ..PAGE
};

/// What `detail` shows of one item.
pub const DETAIL: Caps = Caps {
    item_text: 1024 * 1024,
    line_text: usize::MAX,
    diff_lines: usize::MAX,
    diff_bytes: 1024 * 1024,
    preview_lines: 20,
    preview_chars: 2000,
    sidechain: false,
};

/// The rich half of an item.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub(super) struct Extra {
    /// A message was cut.
    pub(super) more: bool,
    pub(super) tool: Option<Value>,
    pub(super) result: Option<Value>,
    /// A `command` item's `{name, args}`.
    pub(super) command: Option<Value>,
    /// A `compact` item's `{trigger, before, after}`.
    pub(super) compact: Option<Value>,
    /// A tool's whole input, or a result's whole output (for `detail`).
    full: String,
    /// `full` or the diff was cut.
    cut: bool,
    /// Serialized size of the item.
    pub(super) bytes: usize,
}

impl Extra {
    fn weigh(&mut self, text: &str) {
        let len = |v: &Option<Value>| v.as_ref().map_or(0, |v| v.to_string().len());
        let text = serde_json::to_string(text).map_or(text.len(), |s| s.len());
        // 96: the keys, the id, the role and the time.
        let notes = len(&self.command) + len(&self.compact);
        self.bytes = 96 + text + len(&self.tool) + len(&self.result) + notes;
    }
}

/// `s` up to `max` bytes, on a character boundary.
fn head(s: &str, max: usize) -> &str {
    let mut end = max.min(s.len());
    while !s.is_char_boundary(end) {
        end -= 1;
    }
    &s[..end]
}

/// `s` cleaned and cut to `max` bytes, and whether it was cut.
fn cleaned(s: &str, max: usize) -> (String, bool) {
    let part = head(s, max);
    (clean_chat(part), part.len() < s.len())
}

fn field(s: &str) -> String {
    let s: String = clean_chat(head(s, FIELD_CHARS * 4))
        .chars()
        .take(FIELD_CHARS)
        .collect();
    s.replace('\n', " ")
}

/// A message's text and the item's rich half; `left` is what the line has left.
pub(super) fn message(text: &str, left: &mut usize, caps: &Caps) -> (String, Extra) {
    let room = caps.item_text.min(*left).max(TEXT_FLOOR);
    let (text, more) = cleaned(text, room);
    *left = left.saturating_sub(text.len());
    let mut e = Extra {
        more,
        cut: more,
        ..Extra::default()
    };
    e.weigh(&text);
    (text, e)
}

/// The rich half of an item that only carries pictures.
pub(super) fn plain() -> Extra {
    let mut e = Extra::default();
    e.weigh("");
    e
}

// -------------------------------------------------------------------- diff

struct Diff<'c> {
    caps: &'c Caps,
    hunks: Vec<(u64, u64, Vec<String>)>,
    /// A patch's files: path, added, removed, and its first hunk.
    files: Vec<(String, u64, u64, usize)>,
    added: u64,
    removed: u64,
    lines: usize,
    bytes: usize,
    truncated: bool,
}

impl<'c> Diff<'c> {
    fn new(caps: &'c Caps) -> Self {
        Diff {
            caps,
            hunks: Vec::new(),
            files: Vec::new(),
            added: 0,
            removed: 0,
            lines: 0,
            bytes: 0,
            truncated: false,
        }
    }

    fn hunk(&mut self, old_start: u64, new_start: u64) {
        self.hunks.push((old_start, new_start, Vec::new()));
    }

    /// The lines from here on belong to `path`.
    fn file(&mut self, path: &str) {
        self.files.push((field(path), 0, 0, self.hunks.len()));
    }

    /// Counted always; kept while the caps allow.
    fn line(&mut self, sign: char, text: &str) {
        match sign {
            '+' => self.added += 1,
            '-' => self.removed += 1,
            _ => {}
        }
        if let Some(f) = self.files.last_mut() {
            f.1 += u64::from(sign == '+');
            f.2 += u64::from(sign == '-');
        }
        if self.truncated
            || self.lines >= self.caps.diff_lines
            || self.bytes >= self.caps.diff_bytes
        {
            self.truncated = true;
            return;
        }
        let room = self.caps.diff_bytes.saturating_sub(self.bytes + 4);
        let (text, cut) = cleaned(text.trim_end_matches('\r'), room);
        self.truncated = cut;
        if cut && text.is_empty() {
            return;
        }
        if let Some((_, _, lines)) = self.hunks.last_mut() {
            self.lines += 1;
            self.bytes += text.len() + 4;
            lines.push(format!("{sign}{}", text.replace('\n', " ")));
        }
    }

    /// `old` replaced by `new`: the common start and end lines become up to
    /// three lines of context.
    fn replace(&mut self, old: &str, new: &str) {
        let (n_old, n_new) = (old.lines().count(), new.lines().count());
        let pre = old
            .lines()
            .zip(new.lines())
            .take_while(|(a, b)| a == b)
            .count();
        let suf = old
            .lines()
            .rev()
            .zip(new.lines().rev())
            .take(n_old.min(n_new) - pre)
            .take_while(|(a, b)| a == b)
            .count();
        self.hunk(0, 0);
        for l in old.lines().take(pre).skip(pre.saturating_sub(3)) {
            self.line(' ', l);
        }
        for l in old.lines().skip(pre).take(n_old - pre - suf) {
            self.line('-', l);
        }
        for l in new.lines().skip(pre).take(n_new - pre - suf) {
            self.line('+', l);
        }
        for l in old.lines().skip(n_old - suf).take(3) {
            self.line(' ', l);
        }
    }

    fn finish(self) -> Option<Value> {
        // One file is the call's own `path`; only several are told apart.
        let files = if self.files.len() > 1 {
            self.files
        } else {
            Vec::new()
        };
        let hunks: Vec<Value> = self
            .hunks
            .into_iter()
            .enumerate()
            .filter(|(_, h)| !h.2.is_empty())
            .map(|(i, (o, n, lines))| {
                let mut h = json!({"old_start": o, "new_start": n, "lines": lines});
                if let Some(f) = files.iter().rev().find(|f| f.3 <= i) {
                    h["path"] = json!(f.0);
                }
                h
            })
            .collect();
        (!hunks.is_empty() || self.truncated).then(|| {
            let mut d = json!({"hunks": hunks, "added": self.added, "removed": self.removed,
                               "truncated": self.truncated});
            if !files.is_empty() {
                d["files"] = files
                    .iter()
                    .map(|f| json!({"path": f.0, "added": f.1, "removed": f.2}))
                    .collect();
            }
            d
        })
    }
}

/// `toolUseResult.structuredPatch`.
fn structured(v: &J<'_>, caps: &Caps) -> Option<Value> {
    let hunks = v.get("toolUseResult")?.get("structuredPatch")?.as_array()?;
    let mut d = Diff::new(caps);
    for h in hunks {
        let n = |k: &str| h.get(k).and_then(J::as_i64).map_or(0, |n| n.max(0) as u64);
        d.hunk(n("oldStart"), n("newStart"));
        for l in h.get("lines").and_then(J::as_array).unwrap_or(&[]) {
            let Some(l) = l.as_str() else { continue };
            let mut c = l.chars();
            if let Some(sign @ (' ' | '+' | '-')) = c.next() {
                d.line(sign, c.as_str());
            }
        }
    }
    d.finish()
}

/// An `apply_patch` text somewhere in `text`: the first file it names and the
/// change to all of them. `None` unless it parses to its end marker.
fn patch(text: &str, caps: &Caps) -> Option<(String, Option<Value>)> {
    #[derive(PartialEq)]
    enum In {
        Nothing,
        Add,
        Update,
        Delete,
    }
    let mut lines = text.get(text.find("*** Begin Patch")?..)?.lines();
    if lines.next()?.trim_end() != "*** Begin Patch" {
        return None;
    }
    let mut d = Diff::new(caps);
    let mut at = In::Nothing;
    let mut path: Option<&str> = None;
    for l in lines {
        if l.starts_with("*** End Patch") {
            return Some((field(path?), d.finish()));
        }
        if let Some(p) = l.strip_prefix("*** Add File: ") {
            at = In::Add;
            path = path.or(Some(p));
            d.file(p);
            d.hunk(0, 1);
        } else if let Some(p) = l.strip_prefix("*** Update File: ") {
            at = In::Update;
            path = path.or(Some(p));
            d.file(p);
            d.hunk(0, 0);
        } else if let Some(p) = l.strip_prefix("*** Delete File: ") {
            at = In::Delete;
            path = path.or(Some(p));
            d.file(p);
        } else if at == In::Update
            && (l.starts_with("*** Move to: ") || l.starts_with("*** End of File"))
        {
        } else if at == In::Update && l.starts_with("@@") {
            d.hunk(0, 0);
        } else {
            let mut c = l.chars();
            match (&at, c.next()) {
                (In::Add, Some('+')) => d.line('+', c.as_str()),
                (In::Update, Some(sign @ (' ' | '+' | '-'))) => d.line(sign, c.as_str()),
                (In::Update, None) => d.line(' ', ""),
                _ => return None,
            }
        }
    }
    None
}

// ------------------------------------------------------------------- calls

fn kind_of(name: &str) -> &'static str {
    match name {
        "Bash" | "PowerShell" | "shell" | "shell_command" | "exec" | "exec_command"
        | "local_shell" | "run_command" => "shell",
        "Edit" | "MultiEdit" | "NotebookEdit" | "apply_patch" | "edit_file" => "edit",
        "Write" | "write_file" => "write",
        "Read" | "read_file" | "view_file" | "view_image" => "read",
        "Grep" | "Glob" | "WebSearch" | "WebFetch" | "web_search" | "grep_search" => "search",
        "TodoWrite" | "update_plan" | "update_steps" => "todo",
        "Agent" | "Task" => "agent",
        "AskUserQuestion" => "question",
        n if n.starts_with('↩') => "agent",
        _ => "other",
    }
}

/// What a call says beyond the one line the plain reader shows.
#[derive(Default)]
pub(super) struct Call {
    id: String,
    name: String,
    kind: &'static str,
    path: String,
    diff: Option<Value>,
    todos: Vec<Value>,
    todos_cut: bool,
    full: String,
    full_cut: bool,
    /// Claude's `ExitPlanMode`: the plan the owner is asked to approve.
    plan: Option<String>,
}

impl Call {
    fn new(id: &str, name: &str) -> Call {
        let name = if name.is_empty() { "tool" } else { name };
        Call {
            id: field(id),
            name: field(name),
            kind: kind_of(name),
            ..Call::default()
        }
    }

    fn input(&mut self, s: &str, caps: &Caps) {
        (self.full, self.full_cut) = cleaned(s, caps.item_text);
    }

    fn todos(&mut self, list: Option<&J<'_>>, text_key: &str, caps: &Caps) {
        let Some(list) = list.and_then(J::as_array) else {
            return;
        };
        self.todos_cut = list.len() > TODOS_MAX;
        // The whole list as text, for `detail` when the one shown is cut.
        let mut all = String::new();
        for t in list {
            let Some(text) = get_ci(t, text_key).and_then(J::as_str) else {
                continue;
            };
            let status = todo_status(t);
            if all.len() < caps.item_text {
                all.push_str(&format!("[{status}] {}\n", head(text, caps.item_text)));
            }
            if self.todos.len() < TODOS_MAX {
                let (short, cut) = cleaned(text, TODO_CHARS);
                self.todos_cut |= cut;
                self.todos.push(json!({"text": short, "status": status}));
            }
        }
        if self.todos_cut {
            self.input(all.trim_end(), caps);
        }
    }

    fn patched(&mut self, text: &str, caps: &Caps) -> bool {
        let Some((path, diff)) = patch(text, caps) else {
            return false;
        };
        self.kind = "edit";
        self.path = path;
        self.diff = diff;
        true
    }
}

fn get_ci<'a, 'v>(v: &'v J<'a>, key: &str) -> Option<&'v J<'a>> {
    match v {
        J::Obj(m) => m
            .iter()
            .rev()
            .find(|(k, _)| k.eq_ignore_ascii_case(key))
            .map(|(_, v)| v),
        _ => None,
    }
}

fn str_of<'v>(v: &'v J<'_>, keys: &[&str]) -> Option<&'v str> {
    keys.iter().find_map(|k| get_ci(v, k).and_then(J::as_str))
}

fn to_value(v: &J<'_>) -> Value {
    match v {
        J::Null => Value::Null,
        J::Bool(b) => json!(b),
        J::Num(n) => Value::Number(n.clone()),
        J::Str(s) => json!(&**s),
        J::Arr(a) => a.iter().map(to_value).collect(),
        J::Obj(m) => Value::Object(
            m.iter()
                .map(|(k, v)| (k.to_string(), to_value(v)))
                .collect::<Map<_, _>>(),
        ),
    }
}

fn pretty(v: &J<'_>) -> String {
    match v {
        J::Null => String::new(),
        J::Str(s) => s.to_string(),
        v => serde_json::to_string_pretty(&to_value(v)).unwrap_or_default(),
    }
}

fn claude_call(block: &J<'_>, caps: &Caps) -> Call {
    let name = block.get("name").and_then(J::as_str).unwrap_or("");
    let mut c = Call::new(block.get("id").and_then(J::as_str).unwrap_or(""), name);
    let input = block.get("input").unwrap_or(&J::Null);
    let str = |k: &str| input.get(k).and_then(J::as_str);
    c.path = str("file_path")
        .or_else(|| str("notebook_path"))
        .map(field)
        .unwrap_or_default();
    let mut d = Diff::new(caps);
    match name {
        "Edit" => {
            if let (Some(old), Some(new)) = (str("old_string"), str("new_string")) {
                d.replace(old, new);
            }
        }
        "MultiEdit" => {
            for e in input.get("edits").and_then(J::as_array).unwrap_or(&[]) {
                let s = |k: &str| e.get(k).and_then(J::as_str);
                if let (Some(old), Some(new)) = (s("old_string"), s("new_string")) {
                    d.replace(old, new);
                }
            }
        }
        "Write" => {
            if let Some(content) = str("content") {
                d.hunk(0, 1);
                content.lines().for_each(|l| d.line('+', l));
            }
        }
        _ => {}
    }
    c.diff = d.finish();
    match c.kind {
        "shell" | "read" | "search" => c.input(&summarize(input), caps),
        "agent" => c.input(str("prompt").or(str("description")).unwrap_or(""), caps),
        "question" => {
            let mut q = Vec::new();
            for one in input.get("questions").and_then(J::as_array).unwrap_or(&[]) {
                q.extend(one.get("question").and_then(J::as_str).map(str::to_string));
                for o in one.get("options").and_then(J::as_array).unwrap_or(&[]) {
                    let label = o.get("label").and_then(J::as_str);
                    q.extend(label.map(|l| format!("- {l}")));
                }
            }
            c.input(&q.join("\n"), caps);
        }
        "todo" => c.todos(input.get("todos"), "content", caps),
        _ if name == "ExitPlanMode" && str("plan").is_some() => {
            c.input(str("plan").unwrap_or_default(), caps);
            c.plan = Some(c.full.chars().take(PLAN_CHARS).collect());
        }
        _ if c.diff.is_none() => c.input(&pretty(input), caps),
        _ => {}
    }
    c
}

fn codex_call(p: &J<'_>, caps: &Caps) -> Option<Call> {
    let id = p.get("call_id").and_then(J::as_str).unwrap_or("");
    let name = p.get("name").and_then(J::as_str).unwrap_or("");
    match p.get("type").and_then(J::as_str)? {
        "function_call" => {
            let mut c = Call::new(id, name);
            let parsed = p.get("arguments").and_then(J::as_str);
            let owned = parsed.and_then(json::parse_str);
            let args = owned
                .as_ref()
                .or_else(|| p.get("arguments"))
                .unwrap_or(&J::Null);
            let patches = matches!(c.kind, "shell" | "edit")
                && match args {
                    J::Obj(m) => m.iter().any(|(_, v)| match v {
                        J::Str(s) => c.patched(s, caps),
                        J::Arr(a) => a.iter().filter_map(J::as_str).any(|s| c.patched(s, caps)),
                        _ => false,
                    }),
                    _ => false,
                };
            if c.kind == "todo" {
                c.todos(args.get("plan"), "step", caps);
            } else if !patches {
                if c.path.is_empty() {
                    c.path = str_of(args, &["file_path", "path"])
                        .map(field)
                        .unwrap_or_default();
                }
                match c.kind {
                    "shell" => c.input(&summarize(args), caps),
                    _ => match owned.as_ref() {
                        Some(a) => c.input(&pretty(a), caps),
                        None => c.input(parsed.unwrap_or(""), caps),
                    },
                }
            }
            Some(c)
        }
        "custom_tool_call" => {
            let mut c = Call::new(id, name);
            let input = p.get("input").and_then(J::as_str).unwrap_or("");
            if !c.patched(input, caps) {
                c.input(input, caps);
            }
            Some(c)
        }
        "local_shell_call" => {
            let mut c = Call::new(id, "shell");
            let words: Vec<&str> = p
                .get("action")
                .and_then(|a| a.get("command"))
                .and_then(J::as_array)
                .map(|a| a.iter().filter_map(J::as_str).collect())
                .unwrap_or_default();
            c.input(&super::shell_argv(&words), caps);
            Some(c)
        }
        _ => None,
    }
}

fn agy_call(call: &J<'_>, caps: &Caps) -> Call {
    let name = call.get("name").and_then(J::as_str).unwrap_or("");
    let mut c = Call::new("", name);
    let args = call.get("args").unwrap_or(&J::Null);
    // An MCP call's arguments are not shown (as in the plain reader).
    if name == "call_mcp_tool" {
        return c;
    }
    c.path = str_of(args, &["path", "targetfile", "file_path"])
        .map(field)
        .unwrap_or_default();
    let mut d = Diff::new(caps);
    match c.kind {
        "edit" => {
            if let (Some(old), Some(new)) =
                (str_of(args, &["target"]), str_of(args, &["replacement"]))
            {
                d.replace(old, new);
            }
        }
        "write" => {
            if let Some(content) = str_of(args, &["content"]) {
                d.hunk(0, 1);
                content.lines().for_each(|l| d.line('+', l));
            }
        }
        _ => {}
    }
    c.diff = d.finish();
    match c.kind {
        "shell" => c.input(
            str_of(args, &["commandline", "command"]).unwrap_or(""),
            caps,
        ),
        "todo" => c.todos(get_ci(args, "steps"), "title", caps),
        _ if c.diff.is_none() => c.input(&pretty(args), caps),
        _ => {}
    }
    c
}

/// What a device also gets of a tool call: the plan to approve and the to-do
/// list, as written (the caller cleans, redacts and clips).
#[derive(Default)]
pub(super) struct PlanTodos {
    pub plan: String,
    pub todos: Vec<(String, &'static str)>,
}

pub(super) fn has_plan_or_todos(name: &str) -> bool {
    name == "ExitPlanMode" || kind_of(name) == "todo"
}

fn todo_status(t: &J<'_>) -> &'static str {
    match get_ci(t, "status").and_then(J::as_str) {
        Some("completed" | "done") => "completed",
        Some("in_progress" | "running") => "in_progress",
        _ => "pending",
    }
}

fn todo_list(list: Option<&J<'_>>, text_key: &str) -> Vec<(String, &'static str)> {
    list.and_then(J::as_array)
        .unwrap_or(&[])
        .iter()
        .filter_map(|t| {
            let text = get_ci(t, text_key).and_then(J::as_str)?;
            Some((text.to_string(), todo_status(t)))
        })
        .take(TODOS_MAX)
        .collect()
}

/// One per tool call of the line, in [`calls`]' order.
pub(super) fn plan_todos(agent: AgentKind, v: &J<'_>) -> Vec<PlanTodos> {
    let one = |name: &str, args: &J<'_>| {
        let mut out = PlanTodos::default();
        match (agent, name) {
            (AgentKind::Claude, "ExitPlanMode") => {
                if let Some(plan) = args.get("plan").and_then(J::as_str) {
                    out.plan = plan.to_string();
                }
            }
            (AgentKind::Claude, n) if kind_of(n) == "todo" => {
                out.todos = todo_list(args.get("todos"), "content");
            }
            (AgentKind::Codex, n) if kind_of(n) == "todo" => {
                out.todos = todo_list(args.get("plan"), "step");
            }
            (AgentKind::Agy, n) if kind_of(n) == "todo" => {
                out.todos = todo_list(get_ci(args, "steps"), "title");
            }
            _ => {}
        }
        out
    };
    let name_of = |v: &J<'_>| v.get("name").and_then(J::as_str).unwrap_or("").to_string();
    match agent {
        AgentKind::Claude => v
            .get("message")
            .and_then(|m| m.get("content"))
            .and_then(J::as_array)
            .unwrap_or(&[])
            .iter()
            .filter(|b| b.get("type").and_then(J::as_str) == Some("tool_use"))
            .map(|b| one(&name_of(b), b.get("input").unwrap_or(&J::Null)))
            .collect(),
        AgentKind::Codex => v
            .get("payload")
            .map(|p| {
                let raw = p.get("arguments");
                let owned = raw.and_then(J::as_str).and_then(json::parse_str);
                let args = owned.as_ref().or(raw).unwrap_or(&J::Null);
                one(&name_of(p), args)
            })
            .into_iter()
            .collect(),
        AgentKind::Agy => v
            .get("tool_calls")
            .and_then(J::as_array)
            .unwrap_or(&[])
            .iter()
            .map(|c| one(&name_of(c), c.get("args").unwrap_or(&J::Null)))
            .collect(),
    }
}

/// The calls of a line, in the order the plain reader turns them into tool
/// items.
pub(super) fn calls(agent: AgentKind, v: &J<'_>, caps: &Caps) -> Vec<Call> {
    match agent {
        AgentKind::Claude => {
            if v.get("type").and_then(J::as_str) != Some("assistant") {
                return Vec::new();
            }
            v.get("message")
                .and_then(|m| m.get("content"))
                .and_then(J::as_array)
                .unwrap_or(&[])
                .iter()
                .filter(|b| b.get("type").and_then(J::as_str) == Some("tool_use"))
                .map(|b| claude_call(b, caps))
                .collect()
        }
        AgentKind::Codex => v
            .get("payload")
            .and_then(|p| codex_call(p, caps))
            .into_iter()
            .collect(),
        AgentKind::Agy => v
            .get("tool_calls")
            .and_then(J::as_array)
            .unwrap_or(&[])
            .iter()
            .map(|c| agy_call(c, caps))
            .collect(),
    }
}

/// The rich half of a tool item whose one-line text is `text`. `call` is
/// `None` for a tool item with no structured call (a `!` command, a teammate's
/// report): the line's own name and summary are then all there is.
pub(super) fn tool(
    call: Option<Call>,
    name: &str,
    summary: &str,
    text: &str,
    caps: &Caps,
) -> Extra {
    let c = call.unwrap_or_else(|| {
        let mut c = Call::new("", name);
        c.input(summary, caps);
        c
    });
    let diff_cut = c
        .diff
        .as_ref()
        .is_some_and(|d| d["truncated"] == Value::Bool(true));
    // The one line already holds the whole input?
    // A plan shown whole needs no `detail`.
    let rest = match &c.plan {
        Some(plan) => plan.len() < c.full.len(),
        None => !text.ends_with(c.full.as_str()),
    };
    let more = diff_cut || c.todos_cut || c.full_cut || rest;
    let mut t = json!({"call": c.id, "name": c.name, "kind": c.kind, "more": more});
    if let Some(plan) = &c.plan {
        t["plan"] = json!(plan);
    }
    if !c.path.is_empty() {
        t["path"] = json!(c.path);
    }
    if let Some(d) = c.diff {
        t["diff"] = d;
    }
    if !c.todos.is_empty() {
        t["todos"] = Value::Array(c.todos);
    }
    let mut e = Extra {
        tool: Some(t),
        full: c.full,
        cut: c.full_cut || diff_cut,
        ..Extra::default()
    };
    e.weigh(text);
    e
}

// ----------------------------------------------------------------- results

/// The text blocks of an output (a string, or content blocks), joined.
fn output_text(v: Option<&J<'_>>, keep: impl Fn(&str) -> bool) -> String {
    match v {
        Some(J::Str(s)) => s.to_string(),
        Some(J::Arr(blocks)) => blocks
            .iter()
            .filter_map(|b| b.get("text").and_then(J::as_str))
            .filter(|t| keep(t))
            .collect::<Vec<_>>()
            .join("\n"),
        _ => String::new(),
    }
}

/// Without the harness's reminders that ride along in Claude's tool output.
fn without_reminders(mut s: String) -> String {
    const OPEN: &str = "<system-reminder>";
    const CLOSE: &str = "</system-reminder>";
    let mut from = 0;
    while let Some(a) = s[from..].find(OPEN).map(|i| i + from) {
        // Only one that starts a line: a tool may print the tag as data.
        if a > 0 && !s[..a].ends_with('\n') {
            from = a + OPEN.len();
            continue;
        }
        let end = s[a..].find(CLOSE).map_or(s.len(), |i| a + i + CLOSE.len());
        s.replace_range(a..end, "");
        from = a;
    }
    s.truncate(s.trim_end().len());
    s
}

fn result(call: &str, ok: bool, out: &str, diff: Option<Value>, caps: &Caps) -> Extra {
    let out = out.trim_end();
    let total = out.lines().count();
    let mut preview = String::new();
    let mut chars = 0;
    let mut cut = false;
    for (i, line) in out.lines().enumerate() {
        if i >= caps.preview_lines || chars >= caps.preview_chars {
            cut = true;
            break;
        }
        if i > 0 {
            preview.push('\n');
            chars += 1;
        }
        let short: String = head(line, caps.preview_chars * 4)
            .chars()
            .take(caps.preview_chars.saturating_sub(chars))
            .collect();
        cut |= short.len() < line.len();
        chars += short.chars().count();
        preview.push_str(&short);
    }
    let preview = clean_chat(&preview);
    let (full, full_cut) = cleaned(out, caps.item_text);
    let diff_cut = diff
        .as_ref()
        .is_some_and(|d| d["truncated"] == Value::Bool(true));
    let mut r = json!({"call": field(call), "ok": ok, "preview": preview, "lines": total,
                       "more": cut || diff_cut});
    if let Some(d) = diff {
        r["diff"] = d;
    }
    let mut e = Extra {
        result: Some(r),
        full,
        cut: full_cut || diff_cut,
        ..Extra::default()
    };
    e.weigh("");
    e
}

/// Did a Codex tool run fail? Its outputs say so in a header line.
fn codex_failed(out: &str) -> bool {
    out.lines().take(6).any(|l| {
        let code = l
            .strip_prefix("Exit code: ")
            .or_else(|| l.split_once("exited with code ").map(|(_, c)| c));
        code.is_some_and(|c| c.trim().parse::<i64>().is_ok_and(|n| n != 0))
            || l.starts_with("Script failed")
            || l.starts_with("apply_patch verification failed")
    })
}

/// The result items of a line.
pub(super) fn results(agent: AgentKind, v: &J<'_>, caps: &Caps) -> Vec<Extra> {
    match agent {
        AgentKind::Claude => {
            if v.get("type").and_then(J::as_str) != Some("user")
                || (flag(v, "isSidechain") && !caps.sidechain)
                || flag(v, "isMeta")
                || flag(v, "isCompactSummary")
            {
                return Vec::new();
            }
            let blocks: Vec<&J<'_>> = v
                .get("message")
                .and_then(|m| m.get("content"))
                .and_then(J::as_array)
                .unwrap_or(&[])
                .iter()
                .filter(|b| b.get("type").and_then(J::as_str) == Some("tool_result"))
                .collect();
            // `toolUseResult` belongs to the line: with two results it cannot
            // be told whose it is.
            let mut diff = (blocks.len() == 1).then(|| structured(v, caps)).flatten();
            blocks
                .into_iter()
                .take(RESULTS_MAX)
                .map(|b| {
                    let out = without_reminders(output_text(b.get("content"), |_| true));
                    let id = b.get("tool_use_id").and_then(J::as_str).unwrap_or("");
                    result(id, !flag(b, "is_error"), &out, diff.take(), caps)
                })
                .collect()
        }
        AgentKind::Codex => {
            if v.get("type").and_then(J::as_str) != Some("response_item") {
                return Vec::new();
            }
            let Some(p) = v.get("payload") else {
                return Vec::new();
            };
            if !matches!(
                p.get("type").and_then(J::as_str),
                Some("function_call_output" | "custom_tool_call_output")
            ) {
                return Vec::new();
            }
            let mut out = output_text(p.get("output"), |_| true);
            let mut failed = false;
            // `{"output": …, "metadata": {"exit_code": N}}` in a string.
            if out.starts_with('{') {
                let inner = json::parse_str(&out).and_then(|j| {
                    let code = j.get("metadata")?.get("exit_code").and_then(J::as_i64);
                    Some((j.get("output")?.as_str()?.to_string(), code))
                });
                if let Some((text, code)) = inner {
                    failed = code.is_some_and(|c| c != 0);
                    out = text;
                }
            }
            failed |= codex_failed(&out);
            let id = p.get("call_id").and_then(J::as_str).unwrap_or("");
            vec![result(id, !failed, &out, None, caps)]
        }
        AgentKind::Agy => Vec::new(),
    }
}

// ---------------------------------------------- commands, output, compaction

/// `s` without ANSI escape sequences (cleaning alone would leave `[2m`).
pub(crate) fn strip_ansi(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut chars = s.chars().peekable();
    while let Some(c) = chars.next() {
        if c != '\u{1b}' {
            out.push(c);
            continue;
        }
        match chars.next() {
            // CSI: parameters up to one final byte.
            Some('[') => {
                chars.find(|c| ('@'..='~').contains(c));
            }
            // OSC: up to BEL or `ESC \`; an unterminated one ends with its line.
            Some(']') => {
                while let Some(c) = chars.next_if(|c| *c != '\n') {
                    if c == '\u{7}' || (c == '\u{1b}' && chars.next_if_eq(&'\\').is_some()) {
                        break;
                    }
                }
            }
            // A character set choice: one more character.
            Some('(' | ')') => {
                chars.next();
            }
            _ => {}
        }
    }
    out
}

/// `(name without its slash, args)` of a command line's text.
fn command_of(text: &str) -> Option<(&str, &str)> {
    const ARGS: &str = "<command-args>";
    // The args are the user's own and may hold tags: the name is looked for
    // outside them, and they run to the last closing tag.
    let (tags, args) = match text.split_once(ARGS) {
        Some((before, rest)) => {
            let end = rest.rfind("</command-args>").unwrap_or(rest.len());
            let after = rest.get(end..).unwrap_or("");
            let tags = if before.contains("<command-name>") {
                before
            } else {
                after
            };
            (tags, &rest[..end])
        }
        None => (text, ""),
    };
    let (_, rest) = tags.split_once("<command-name>")?;
    let name = rest.split_once("</command-name>")?.0.trim();
    let name = name.strip_prefix('/').unwrap_or(name);
    (!name.is_empty()).then(|| (name, args.trim()))
}

fn compact_note(trigger: &str, before: u64, after: u64) -> (&'static str, String, Extra) {
    let mut e = Extra {
        compact: Some(json!({"trigger": trigger, "before": before, "after": after})),
        ..Extra::default()
    };
    e.weigh("");
    ("compact", String::new(), e)
}

/// The `command`, `output` and `compact` items of a line, as `(role, text,
/// rich half)`. The plain reader shows none of these lines.
pub(super) fn notes(
    agent: AgentKind,
    v: &J<'_>,
    left: &mut usize,
    caps: &Caps,
) -> Vec<(&'static str, String, Extra)> {
    let kind = v.get("type").and_then(J::as_str);
    let str = |v: &J<'_>, k: &str| v.get(k).and_then(J::as_str).map(str::to_string);
    if agent == AgentKind::Codex {
        let done = kind == Some("event_msg")
            && v.get("payload").is_some_and(|p| {
                str(p, "type").as_deref() == Some("item_completed")
                    && p.get("item").and_then(|i| str(i, "type")).as_deref()
                        == Some("ContextCompaction")
            });
        return done.then(|| compact_note("", 0, 0)).into_iter().collect();
    }
    if agent != AgentKind::Claude
        || (flag(v, "isSidechain") && !caps.sidechain)
        || flag(v, "isMeta")
        || flag(v, "isCompactSummary")
    {
        return Vec::new();
    }
    let content = match (kind, v.get("subtype").and_then(J::as_str)) {
        (Some("system"), Some("compact_boundary")) => {
            let m = v.get("compactMetadata");
            let n = |k: &str| {
                m.and_then(|m| m.get(k))
                    .and_then(J::as_i64)
                    .map_or(0, |n| n.max(0) as u64)
            };
            let trigger = match m.and_then(|m| m.get("trigger")).and_then(J::as_str) {
                Some("auto") => "auto",
                Some("manual") => "manual",
                _ => "",
            };
            return vec![compact_note(trigger, n("preTokens"), n("postTokens"))];
        }
        (Some("system"), Some("local_command")) => v.get("content"),
        (Some("user"), _) => v.get("message").and_then(|m| m.get("content")),
        _ => None,
    };
    let texts: Vec<&str> = match content {
        Some(J::Str(s)) => vec![&**s],
        Some(J::Arr(blocks)) => {
            let ty = |b: &J<'_>| b.get("type").and_then(J::as_str) == Some("tool_result");
            if blocks.iter().any(ty) {
                return Vec::new();
            }
            blocks
                .iter()
                .filter_map(|b| b.get("text").and_then(J::as_str))
                .collect()
        }
        _ => return Vec::new(),
    };
    let mut out = Vec::new();
    // Only a text that starts with the harness's tag: one that merely holds it
    // is the user's own message.
    for t in texts {
        if out.len() >= RESULTS_MAX {
            break;
        }
        if t.starts_with("<command-name>") || t.starts_with("<command-message>") {
            let Some((name, args)) = command_of(t) else {
                continue;
            };
            let args = strip_ansi(head(args, caps.item_text));
            let (name, args) = (field(name), clean_chat(&args));
            let line = format!("/{name} {args}");
            let (text, mut e) = message(line.trim_end(), left, caps);
            let (args, _) = cleaned(&args, TEXT_FLOOR.max(text.len()));
            e.command = Some(json!({"name": name, "args": args}));
            e.weigh(&text);
            out.push(("command", text, e));
        } else if t.starts_with("<local-command-stdout>") || t.starts_with("<local-command-stderr>")
        {
            let mut body = head(t, caps.item_text.saturating_mul(2)).to_string();
            for tag in ["local-command-stdout>", "local-command-stderr>"] {
                body = body
                    .replace(&format!("<{tag}"), "")
                    .replace(&format!("</{tag}"), "");
            }
            let body = strip_ansi(&body);
            let body = body.trim();
            if body.is_empty() || body == "(no content)" {
                continue;
            }
            let (text, mut e) = message(body, left, caps);
            if t.len() > caps.item_text.saturating_mul(2) {
                (e.more, e.cut) = (true, true);
            }
            out.push(("output", text, e));
        }
    }
    out
}

// ----------------------------------------------------------------- replies

fn page_value(v: Value) -> Value {
    if v["conv"] == "" {
        json!({"state": "unbound"})
    } else {
        json!({"state": "ok", "page": v})
    }
}

/// The pane's conversation, or with `sub` that subagent's own, and the
/// session id it goes by.
fn view(
    b: &Binding<'_>,
    root: &Path,
    pane_cwd: &str,
    sub: Option<&str>,
    cached: &mut Option<PathBuf>,
) -> (Resolved, String) {
    let Some(sub) = sub else {
        let r = resolve(b, root, pane_cwd, cached);
        return (r, b.session_id.to_string());
    };
    match subagents::open_sub(b, root, pane_cwd, sub, None, cached) {
        Ok((o, session)) => (Resolved::Open(o), session),
        Err(OpenErr::Refused) => (Resolved::Nothing, String::new()),
        Err(OpenErr::Io) => (Resolved::Io, String::new()),
    }
}

/// The `ChatReply` for a pane's conversation: the newest page, or the one
/// `pos` asks for when `conv` is still the current one.
pub fn page(
    b: &Binding<'_>,
    root: &Path,
    pane_cwd: &str,
    conv: &str,
    pos: Option<ChatPos>,
    sub: Option<&str>,
    cached: &mut Option<PathBuf>,
) -> Value {
    let error = || json!({"state": "error"});
    let (resolved, session) = view(b, root, pane_cwd, sub, cached);
    match resolved {
        Resolved::Open(opened) => read_opened_with(
            Rd {
                agent: b.agent,
                images: true,
                big: true,
                redact: false,
                rich: true,
                sub: sub.is_some(),
            },
            &session,
            opened,
            conv,
            pos,
            &mut 0,
            Some(fileimg::Files::new(pane_cwd)),
        )
        .map_or_else(|_| error(), page_value),
        Resolved::Nothing => json!({"state": "unbound"}),
        Resolved::Io => error(),
    }
}

/// Run `f` on the items of the line at `off` of the conversation `conv`.
#[allow(clippy::too_many_arguments)]
fn with_line<R>(
    b: &Binding<'_>,
    root: &Path,
    pane_cwd: &str,
    conv: &str,
    off: u64,
    caps: &Caps,
    sub: Option<&str>,
    cached: &mut Option<PathBuf>,
    f: impl for<'t> FnOnce(Vec<ItemP<'t>>) -> Option<R>,
) -> Option<R> {
    let (Resolved::Open(o), session) = view(b, root, pane_cwd, sub, cached) else {
        return None;
    };
    if conv != conv_id(b.agent, &session, &o.path, o.id) {
        return None;
    }
    let Ok(Line::Found(line)) = Src::new(o.file, o.len).whole_line(off, true) else {
        return None;
    };
    let caps = Caps {
        sidechain: sub.is_some(),
        ..*caps
    };
    with_items_r(b.agent, &line, true, false, sub.is_some(), Some(&caps), f).flatten()
}

fn gone() -> Value {
    super::gone()
}

/// The `ChatDetail` of one item: its whole message, tool input or output.
pub fn detail(
    b: &Binding<'_>,
    root: &Path,
    pane_cwd: &str,
    conv: &str,
    id: &str,
    sub: Option<&str>,
    cached: &mut Option<PathBuf>,
) -> Value {
    let parsed = id
        .split_once('.')
        .and_then(|(off, n)| Some((off.parse::<u64>().ok()?, n.parse::<u32>().ok()?)));
    let Some((off, idx)) = parsed else {
        return gone();
    };
    with_line(
        b,
        root,
        pane_cwd,
        conv,
        off,
        &DETAIL,
        sub,
        cached,
        |items| {
            let item = items.into_iter().map(|i| i.item).find(|i| i.idx == idx)?;
            let e = item.extra?;
            let rich = e.tool.as_ref().or(e.result.as_ref());
            let diff = rich.and_then(|r| r.get("diff")).cloned();
            let text = if rich.is_some() { e.full } else { item.text };
            let mut v = json!({"result": "ok", "text": text, "truncated": e.cut});
            if let Some(d) = diff {
                v["diff"] = d;
            }
            Some(v)
        },
    )
    .unwrap_or_else(gone)
}

/// The `ChatPicture` of one picture the conversation lists, whole. Local, so
/// the phone's picture switch has no say.
pub fn picture(
    b: &Binding<'_>,
    root: &Path,
    pane_cwd: &str,
    conv: &str,
    id: &str,
    sub: Option<&str>,
    cached: &mut Option<PathBuf>,
) -> Value {
    let found = if let Some((off, n)) = fileimg::parse_id(id) {
        // The same caps as the listing, so path `n` is the same path.
        with_line(b, root, pane_cwd, conv, off, &PAGE, sub, cached, |items| {
            let paths = fileimg::collect(items.iter().map(|i| i.item.text.as_str()));
            let (_, path) = paths.into_iter().nth(n)?;
            let mut file = fileimg::Files::new(pane_cwd).open(&path)?;
            Some((file.kind, fileimg::read_all(&mut file)?))
        })
    } else if let Some((off, ord)) = pics::parse_id(id).filter(|_| b.agent != AgentKind::Agy) {
        with_line(b, root, pane_cwd, conv, off, &PAGE, sub, cached, |items| {
            let mut all = items.into_iter().flat_map(|i| i.pics);
            let (_, p) = all.find(|(o, _)| *o == ord)?;
            Some((p.kind, pics::decode(&p)?))
        })
    } else {
        None
    };
    match found {
        Some((kind, data)) => json!({
            "result": "ok",
            "type": kind.trim_start_matches("image/"),
            "data": base64::engine::general_purpose::STANDARD.encode(data),
        }),
        None => gone(),
    }
}
