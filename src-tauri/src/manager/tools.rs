//! The manager's MCP tool catalog: schemas, argument validation, the
//! self-target refusal and the call rate limit (all pure).
//!
//! Validation is shape only (types, ranges, lengths). Path containment is
//! `manager/dispatch.rs`'s `precheck`.

use std::collections::VecDeque;

use serde_json::{json, Map, Value};

use super::{CALL_DEADLINE_MS, LONG_DEADLINE_MS, RATE_CALLS, RATE_WINDOW_MS};

/// Longest `text` / `toml` argument, in chars.
pub const TEXT_MAX: usize = 32_000;
/// Longest `name` / `title` argument, in chars.
pub const NAME_MAX: usize = 120;
/// Longest path argument, in chars.
pub const PATH_MAX: usize = 1024;
/// Longest link instruction, in chars.
pub const INSTRUCTION_MAX: usize = 500;
/// Longest link id, in chars.
pub const LINK_ID_MAX: usize = 64;
/// Default and largest `panel_read.lines`.
pub const READ_LINES_DEFAULT: i64 = 80;
pub const READ_LINES_MAX: i64 = 200;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Kind {
    /// Integer in `min..=max`.
    Int(i64, i64),
    /// Non-empty string of at most `max` chars.
    Str(usize),
    /// String of at most `max` chars, may be empty.
    StrOrEmpty(usize),
    Uuid,
    Link,
    Bool,
    OneOf(&'static [&'static str]),
}

struct Field {
    name: &'static str,
    kind: Kind,
    required: bool,
    default: Option<i64>,
    doc: &'static str,
}

const fn f(name: &'static str, kind: Kind, required: bool, doc: &'static str) -> Field {
    Field {
        name,
        kind,
        required,
        default: None,
        doc,
    }
}

struct Tool {
    name: &'static str,
    description: &'static str,
    /// The `result` codes this tool itself can answer (page, backend or both).
    /// The one table: the catalog text and `reply::rebuild` both read it.
    codes: &'static [&'static str],
    fields: &'static [Field],
    /// 30 s deadline instead of 10 s.
    long: bool,
    /// Answered by the backend, not the page.
    rust: bool,
}

const fn tool(
    name: &'static str,
    description: &'static str,
    codes: &'static [&'static str],
    fields: &'static [Field],
) -> Tool {
    Tool {
        name,
        description,
        codes,
        fields,
        long: false,
        rust: false,
    }
}

/// Codes any call can end in, whatever the tool: the pipeline's own answers
/// (rate, shape, self-target, paths, forwarding, a malformed page reply).
pub const PIPELINE_CODES: &[&str] = &[
    "busy",
    "timeout",
    "stopped",
    "self",
    "internal",
    "invalid",
    "unknown_tool",
    "no_root",
    "outside_root",
];

/// The `result` codes of tool `name` (empty for an unknown tool).
pub fn result_codes(name: &str) -> &'static [&'static str] {
    TOOLS
        .iter()
        .find(|t| t.name == name)
        .map_or(&[], |t| t.codes)
}

/// Names of the tools the page answers (everything but the Rust tools).
#[cfg(test)]
pub fn page_tool_names() -> Vec<&'static str> {
    TOOLS.iter().filter(|t| !t.rust).map(|t| t.name).collect()
}

const WS: Kind = Kind::Int(0, u32::MAX as i64);
const KINDS: &[&str] = &["agent", "shell"];

static TOOLS: &[Tool] = &[
    tool(
        "workspace_list",
        "List workspaces (id, name, active).",
        &["ok", "failed"],
        &[],
    ),
    tool(
        "workspace_create",
        "Create a workspace.",
        &["ok", "full", "failed"],
        &[f("name", Kind::Str(NAME_MAX), true, "Workspace name")],
    ),
    tool(
        "workspace_rename",
        "Rename a workspace.",
        &["ok", "gone", "failed"],
        &[
            f("workspace", WS, true, "Workspace id"),
            f("name", Kind::Str(NAME_MAX), true, "New name"),
        ],
    ),
    tool(
        "workspace_switch",
        "Show a workspace.",
        &["ok", "gone", "failed"],
        &[f("workspace", WS, true, "Workspace id")],
    ),
    tool(
        "workspace_archive",
        "Archive a workspace.",
        &["ok", "gone", "refused", "failed"],
        &[f("workspace", WS, true, "Workspace id")],
    ),
    tool(
        "panel_list",
        "List panels (id, title, kind, agent, status).",
        &["ok", "failed"],
        &[f("workspace", WS, false, "Workspace id; default all")],
    ),
    Tool {
        long: true,
        ..tool(
            "panel_spawn",
            "Open an agent or shell panel.",
            &["ok", "gone", "full", "failed"],
            &[
                f("workspace", WS, true, "Workspace id"),
                f("kind", Kind::OneOf(KINDS), true, "agent or shell"),
                f(
                    "agent",
                    Kind::Str(64),
                    false,
                    "Agent id; required for kind agent",
                ),
                f("flags", Kind::StrOrEmpty(1024), false, "Extra agent flags"),
                f(
                    "cwd",
                    Kind::Str(PATH_MAX),
                    true,
                    "Existing folder inside the work root (create it with project_create first)",
                ),
                f(
                    "command",
                    Kind::StrOrEmpty(4096),
                    false,
                    "Command to type after start",
                ),
                f("title", Kind::Str(NAME_MAX), false, "Panel title"),
            ],
        )
    },
    tool(
        "panel_close",
        "Close a panel (not the manager's own; an editor with unsaved changes is kept).",
        &["ok", "gone", "unsaved", "refused", "failed"],
        &[f("panel", Kind::Uuid, true, "Panel id")],
    ),
    tool(
        "panel_move",
        "Move and resize a panel on the canvas.",
        &["ok", "gone", "unsupported", "failed"],
        &[
            f("panel", Kind::Uuid, true, "Panel id"),
            f("x", Kind::Int(-1_000_000, 1_000_000), true, "Left"),
            f("y", Kind::Int(-1_000_000, 1_000_000), true, "Top"),
            f("w", Kind::Int(1, 100_000), true, "Width"),
            f("h", Kind::Int(1, 100_000), true, "Height"),
        ],
    ),
    tool(
        "panel_read",
        "Read the last lines of a panel's screen.",
        &["ok", "gone", "failed"],
        &[
            f("panel", Kind::Uuid, true, "Panel id"),
            Field {
                name: "lines",
                kind: Kind::Int(1, READ_LINES_MAX),
                required: false,
                default: Some(READ_LINES_DEFAULT),
                doc: "Lines to read, 1..200, default 80",
            },
        ],
    ),
    tool(
        "panel_type",
        "Type text into a panel, optionally submitting.",
        &["sent", "pasted", "waiting", "busy", "gone", "failed"],
        &[
            f("panel", Kind::Uuid, true, "Panel id"),
            f("text", Kind::StrOrEmpty(TEXT_MAX), true, "Text to type"),
            f("submit", Kind::Bool, true, "Press Enter after the text"),
        ],
    ),
    tool(
        "panel_escape",
        "Send Escape to a panel.",
        &["ok", "gone", "failed"],
        &[f("panel", Kind::Uuid, true, "Panel id")],
    ),
    tool(
        "link_list",
        "List agent links of a workspace.",
        &["ok", "failed"],
        &[f("workspace", WS, true, "Workspace id")],
    ),
    tool(
        "link_create",
        "Link two agent panels.",
        &[
            "ok",
            "self",
            "duplicate",
            "not-terminal",
            "gone",
            "cross-workspace",
            "failed",
        ],
        &[
            f("from", Kind::Uuid, true, "Source panel id"),
            f("to", Kind::Uuid, true, "Target panel id"),
            f(
                "instruction",
                Kind::StrOrEmpty(INSTRUCTION_MAX),
                false,
                "Instruction line, up to 500 chars",
            ),
            f(
                "max_rounds",
                Kind::Int(1, 99),
                false,
                "Round limit, 1..99 (default 10)",
            ),
        ],
    ),
    tool(
        "link_remove",
        "Remove a link.",
        &["ok", "gone", "refused", "failed"],
        &[f("link", Kind::Link, true, "Link id")],
    ),
    tool(
        "link_start",
        "Start a link chain with a prompt.",
        &[
            "started", "none", "busy", "gone", "full", "empty", "refused", "failed",
        ],
        &[
            f("panel", Kind::Uuid, true, "Panel id"),
            f("text", Kind::Str(TEXT_MAX), true, "Prompt"),
            f(
                "to",
                Kind::Uuid,
                false,
                "Talk only with this panel (an enabled link panel -> to must exist)",
            ),
        ],
    ),
    tool(
        "link_log",
        "Read the latest conversation on a link.",
        &["ok", "gone", "failed"],
        &[f("link", Kind::Link, true, "Link id")],
    ),
    tool(
        "link_stop",
        "Stop the link chains of a panel.",
        &["stopped", "none", "gone", "failed"],
        &[f("panel", Kind::Uuid, true, "Panel id")],
    ),
    Tool {
        rust: true,
        ..tool(
            "project_create",
            "Create a project folder inside the work root.",
            &[
                "ok",
                "no_root",
                "outside_root",
                "invalid",
                "not_empty",
                "not_local",
                "io",
            ],
            &[
                f(
                    "path",
                    Kind::Str(PATH_MAX),
                    true,
                    "New folder inside the work root",
                ),
                f("git", Kind::Bool, false, "Run git init"),
                f("adopt", Kind::Bool, false, "Accept an existing folder"),
            ],
        )
    },
    Tool {
        rust: true,
        ..tool("recipe_list", "List saved recipes.", &["ok"], &[])
    },
    Tool {
        rust: true,
        ..tool(
            "recipe_get",
            "Read a recipe's TOML.",
            &["ok", "gone", "invalid"],
            &[f("name", Kind::Str(NAME_MAX), true, "Recipe name")],
        )
    },
    Tool {
        rust: true,
        ..tool(
            "recipe_save",
            "Save a recipe.",
            &["ok"],
            &[
                f("name", Kind::Str(NAME_MAX), true, "Recipe name"),
                f("toml", Kind::Str(TEXT_MAX), true, "Recipe TOML"),
            ],
        )
    },
    Tool {
        long: true,
        ..tool(
            "recipe_apply",
            "Apply a recipe to a project folder; yMux sends each role its instruction.",
            &["ok", "gone", "full", "failed"],
            &[
                f("name", Kind::Str(NAME_MAX), true, "Recipe name"),
                f(
                    "project_dir",
                    Kind::Str(PATH_MAX),
                    true,
                    "Project folder inside the work root",
                ),
                f("workspace", WS, false, "Workspace id; default a new one"),
            ],
        )
    },
];

fn schema_of(field: &Field) -> Value {
    let mut s = match field.kind {
        Kind::Int(min, max) => json!({"type": "integer", "minimum": min, "maximum": max}),
        Kind::Str(max) => json!({"type": "string", "minLength": 1, "maxLength": max}),
        Kind::StrOrEmpty(max) => json!({"type": "string", "maxLength": max}),
        Kind::Uuid => json!({"type": "string", "format": "uuid"}),
        Kind::Link => json!({"type": "string", "minLength": 1, "maxLength": LINK_ID_MAX}),
        Kind::Bool => json!({"type": "boolean"}),
        Kind::OneOf(v) => json!({"type": "string", "enum": v}),
    };
    s["description"] = json!(field.doc);
    if let Some(d) = field.default {
        s["default"] = json!(d);
    }
    s
}

/// The MCP `tools/list` entries: one object per tool.
pub fn catalog() -> Value {
    Value::Array(
        TOOLS
            .iter()
            .map(|t| {
                let props: Map<String, Value> = t
                    .fields
                    .iter()
                    .map(|fl| (fl.name.to_string(), schema_of(fl)))
                    .collect();
                let required: Vec<&str> = t
                    .fields
                    .iter()
                    .filter(|fl| fl.required)
                    .map(|fl| fl.name)
                    .collect();
                json!({
                    "name": t.name,
                    "description": format!(
                        "{} Result codes: {}. Any call may also end in: {}.",
                        t.description,
                        t.codes.join(", "),
                        PIPELINE_CODES.join(", ")
                    ),
                    "inputSchema": {
                        "type": "object",
                        "properties": props,
                        "required": required,
                        "additionalProperties": false,
                    }
                })
            })
            .collect(),
    )
}

/// Where a validated call runs.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Where {
    /// Forwarded to the page, answered within `deadline_ms`.
    Page { deadline_ms: u64 },
    /// Answered by the backend.
    Rust,
}

/// A validated call. The field is `where_` because `where` is a keyword.
#[derive(Debug, Clone, PartialEq)]
pub struct ToolCall {
    pub name: &'static str,
    /// Known keys only, defaults filled in.
    pub args: Value,
    /// Pane UUID strings the args name (`panel`, `from`, `to`).
    pub target_panes: Vec<String>,
    pub where_: Where,
}

fn is_uuid(s: &str) -> bool {
    let b = s.as_bytes();
    b.len() == 36
        && b.iter().enumerate().all(|(i, c)| match i {
            8 | 13 | 18 | 23 => *c == b'-',
            _ => c.is_ascii_hexdigit(),
        })
}

fn check(kind: Kind, v: &Value) -> bool {
    match kind {
        Kind::Int(min, max) => v.as_i64().is_some_and(|n| (min..=max).contains(&n)),
        Kind::Str(max) => v
            .as_str()
            .is_some_and(|s| !s.is_empty() && s.chars().count() <= max),
        Kind::StrOrEmpty(max) => v.as_str().is_some_and(|s| s.chars().count() <= max),
        Kind::Uuid => v.as_str().is_some_and(is_uuid),
        Kind::Link => v
            .as_str()
            .is_some_and(|s| !s.is_empty() && s.chars().count() <= LINK_ID_MAX),
        Kind::Bool => v.is_boolean(),
        Kind::OneOf(opts) => v.as_str().is_some_and(|s| opts.contains(&s)),
    }
}

/// Validate `args` for tool `name`; unknown keys are dropped.
pub fn validate(name: &str, args: &Value) -> Result<ToolCall, &'static str> {
    let tool = TOOLS
        .iter()
        .find(|t| t.name == name)
        .ok_or("unknown_tool")?;
    let empty = Map::new();
    let obj = match args {
        Value::Object(m) => m,
        Value::Null => &empty,
        _ => return Err("invalid"),
    };
    let mut out = Map::new();
    let mut targets = Vec::new();
    for fl in tool.fields {
        match obj.get(fl.name) {
            Some(v) if !v.is_null() => {
                if !check(fl.kind, v) {
                    return Err("invalid");
                }
                if fl.kind == Kind::Uuid && matches!(fl.name, "panel" | "from" | "to") {
                    targets.push(v.as_str().unwrap_or_default().to_string());
                }
                out.insert(fl.name.to_string(), v.clone());
            }
            _ if fl.required => return Err("invalid"),
            _ => {
                if let Some(d) = fl.default {
                    out.insert(fl.name.to_string(), json!(d));
                }
            }
        }
    }
    if tool.name == "panel_spawn" && out.get("kind").and_then(Value::as_str) == Some("agent") {
        let ok = out
            .get("agent")
            .and_then(Value::as_str)
            .is_some_and(|a| crate::agent_launch::AGENTS.iter().any(|d| d.id == a));
        if !ok {
            return Err("invalid");
        }
    }
    let where_ = if tool.rust {
        Where::Rust
    } else {
        Where::Page {
            deadline_ms: if tool.long {
                LONG_DEADLINE_MS
            } else {
                CALL_DEADLINE_MS
            },
        }
    };
    Ok(ToolCall {
        name: tool.name,
        args: Value::Object(out),
        target_panes: targets,
        where_,
    })
}

/// True when a write tool targets the manager's own pane.
pub fn refuses_self(call: &ToolCall, manager_pane: &str) -> bool {
    matches!(
        call.name,
        "panel_type"
            | "panel_escape"
            | "panel_close"
            | "panel_move"
            | "link_create"
            | "link_remove"
            | "link_start"
            | "link_stop"
    ) && call
        .target_panes
        .iter()
        .any(|p| p.eq_ignore_ascii_case(manager_pane))
}

/// At most [`RATE_CALLS`] calls per rolling [`RATE_WINDOW_MS`].
#[derive(Debug, Default)]
pub struct RateLimit {
    stamps: VecDeque<u64>,
}

impl RateLimit {
    pub fn new() -> Self {
        Self::default()
    }

    /// Record a call at `now_ms` if allowed; false means `busy`.
    pub fn admit(&mut self, now_ms: u64) -> bool {
        while self
            .stamps
            .front()
            .is_some_and(|t| now_ms.saturating_sub(*t) >= RATE_WINDOW_MS)
        {
            self.stamps.pop_front();
        }
        if self.stamps.len() >= RATE_CALLS {
            return false;
        }
        self.stamps.push_back(now_ms);
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const P1: &str = "123e4567-e89b-12d3-a456-426614174000";
    const P2: &str = "223e4567-e89b-12d3-a456-426614174000";

    #[test]
    fn catalog_has_23_unique_tools_with_object_schemas() {
        let c = catalog();
        let arr = c.as_array().unwrap();
        assert_eq!(arr.len(), 23);
        let mut names: Vec<&str> = arr.iter().map(|t| t["name"].as_str().unwrap()).collect();
        names.sort();
        names.dedup();
        assert_eq!(names.len(), 23);
        for t in arr {
            let s = &t["inputSchema"];
            assert_eq!(s["type"], "object");
            assert_eq!(s["additionalProperties"], false);
            assert!(s["properties"].is_object() && s["required"].is_array());
            assert!(!t["description"].as_str().unwrap().is_empty());
            assert_ne!(
                validate(t["name"].as_str().unwrap(), &json!({})),
                Err("unknown_tool")
            );
        }
    }

    #[test]
    fn validate_rejects_unknown_and_bad_types() {
        assert_eq!(validate("nope", &json!({})), Err("unknown_tool"));
        assert_eq!(
            validate("panel_read", &json!({"panel": P1, "lines": 500})),
            Err("invalid")
        );
        assert_eq!(
            validate("panel_read", &json!({"panel": P1, "lines": 0})),
            Err("invalid")
        );
        assert_eq!(
            validate(
                "panel_spawn",
                &json!({"workspace":1,"kind":"agent","agent":"nope","cwd":"/a"})
            ),
            Err("invalid")
        );
        assert_eq!(
            validate(
                "panel_spawn",
                &json!({"workspace":1,"kind":"agent","cwd":"/a"})
            ),
            Err("invalid")
        );
        assert!(validate(
            "panel_spawn",
            &json!({"workspace":1,"kind":"agent","agent":"claude","cwd":"/a"})
        )
        .is_ok());
        assert!(validate(
            "panel_spawn",
            &json!({"workspace":1,"kind":"shell","cwd":"/a"})
        )
        .is_ok());
        assert_eq!(
            validate(
                "panel_type",
                &json!({"panel": "x", "text": "a", "submit": true})
            ),
            Err("invalid")
        );
        assert_eq!(
            validate("panel_type", &json!({"panel": P1, "text": "a"})),
            Err("invalid")
        );
        assert_eq!(
            validate(
                "panel_type",
                &json!({"panel": P1, "text": "a".repeat(32_001), "submit": true})
            ),
            Err("invalid")
        );
        assert_eq!(validate("panel_read", &json!([1])), Err("invalid"));
        assert_eq!(
            validate("link_remove", &json!({"link": "x".repeat(65)})),
            Err("invalid")
        );
        assert_eq!(
            validate("workspace_switch", &json!({"workspace": -1})),
            Err("invalid")
        );
        assert_eq!(
            validate(
                "link_create",
                &json!({"from":P1,"to":P2,"instruction":"x".repeat(501)})
            ),
            Err("invalid")
        );
        assert_eq!(
            validate("link_create", &json!({"from":P1,"to":P2,"max_rounds":100})),
            Err("invalid")
        );
        // The manager never makes an unlimited link (rule 21): 0 is refused.
        assert_eq!(
            validate("link_create", &json!({"from":P1,"to":P2,"max_rounds":0})),
            Err("invalid")
        );
        for n in [1, 51, 99] {
            assert!(
                validate("link_create", &json!({"from":P1,"to":P2,"max_rounds":n})).is_ok(),
                "{n}"
            );
        }
        // extra key dropped, default filled
        let c = validate("panel_read", &json!({"panel": P1, "extra": 1})).unwrap();
        assert_eq!(c.args, json!({"panel": P1, "lines": 80}));
        assert_eq!(c.target_panes, vec![P1.to_string()]);
    }

    #[test]
    fn deadlines_by_tool() {
        let w = |n: &str, a: Value| validate(n, &a).unwrap().where_;
        assert_eq!(
            w(
                "panel_spawn",
                json!({"workspace":1,"kind":"shell","cwd":"/a"})
            ),
            Where::Page {
                deadline_ms: 30_000
            }
        );
        assert_eq!(
            w("recipe_apply", json!({"name":"r","project_dir":"/a/b"})),
            Where::Page {
                deadline_ms: 30_000
            }
        );
        assert_eq!(
            w("panel_read", json!({"panel": P1})),
            Where::Page {
                deadline_ms: 10_000
            }
        );
        assert_eq!(w("project_create", json!({"path": "/a/b"})), Where::Rust);
        assert_eq!(w("recipe_list", json!({})), Where::Rust);
        assert_eq!(w("recipe_get", json!({"name":"r"})), Where::Rust);
        assert_eq!(
            w("recipe_save", json!({"name":"r","toml":"x"})),
            Where::Rust
        );
    }

    #[test]
    fn self_target_refused_for_writes_only() {
        let me = P1.to_uppercase();
        for (n, a) in [
            ("panel_type", json!({"panel":P1,"text":"a","submit":false})),
            ("panel_escape", json!({"panel":P1})),
            ("panel_close", json!({"panel":P1})),
            ("panel_move", json!({"panel":P1,"x":0,"y":0,"w":10,"h":10})),
            ("link_create", json!({"from":P2,"to":P1})),
            ("link_start", json!({"panel":P1,"text":"a"})),
            ("link_start", json!({"panel":P2,"to":P1,"text":"a"})),
            ("link_stop", json!({"panel":P1})),
        ] {
            assert!(refuses_self(&validate(n, &a).unwrap(), &me), "{n}");
        }
        assert!(!refuses_self(
            &validate("panel_read", &json!({"panel":P1})).unwrap(),
            &me
        ));
        assert!(!refuses_self(
            &validate("panel_list", &json!({})).unwrap(),
            &me
        ));
        assert!(!refuses_self(
            &validate("panel_close", &json!({"panel":P2})).unwrap(),
            &me
        ));
    }

    #[test]
    fn rate_limit_30_per_10s() {
        let mut r = RateLimit::new();
        for _ in 0..30 {
            assert!(r.admit(0));
        }
        assert!(!r.admit(0));
        assert!(!r.admit(9_999));
        assert!(r.admit(10_001));
    }

    #[test]
    fn catalog_descriptions_list_the_codes_of_the_table() {
        let c = catalog();
        for t in c.as_array().unwrap() {
            let name = t["name"].as_str().unwrap();
            let d = t["description"].as_str().unwrap();
            let codes = result_codes(name);
            assert!(!codes.is_empty(), "{name} has no codes");
            assert!(
                d.contains(&format!("Result codes: {}.", codes.join(", "))),
                "{name}: {d}"
            );
            for g in PIPELINE_CODES {
                assert!(d.contains(g), "{name} misses {g}");
            }
        }
    }

    /// The `result` codes managerOps.ts can answer, per tool: the string
    /// literals of every `result: ...` expression, plus a few typed unions.
    fn ts_codes(src: &str) -> std::collections::BTreeMap<String, Vec<String>> {
        use std::collections::BTreeMap;
        fn quoted(s: &str) -> Vec<(usize, String)> {
            let mut out = Vec::new();
            let mut i = 0;
            while let Some(a) = s[i..].find('"') {
                let start = i + a + 1;
                let Some(b) = s[start..].find('"') else { break };
                out.push((i + a, s[start..start + b].to_string()));
                i = start + b + 1;
            }
            out
        }
        fn result_literals(block: &str) -> Vec<String> {
            let mut out = Vec::new();
            let mut at = 0;
            while let Some(p) = block[at..].find("result:") {
                let from = at + p;
                let end = block[from..].find('}').map_or(block.len(), |e| from + e);
                let span = &block[from..end];
                for (pos, lit) in quoted(span) {
                    let before = span[..pos].trim_end();
                    if before.ends_with("result:") || before.ends_with('?') || before.ends_with(':')
                    {
                        out.push(lit);
                    }
                }
                at = end;
            }
            out
        }
        let helper = |n: &str| match n {
            "spawn" => Some("panel_spawn"),
            "close" => Some("panel_close"),
            "read" => Some("panel_read"),
            "type" => Some("panel_type"),
            "createLink" => Some("link_create"),
            "removeLink" => Some("link_remove"),
            "startChain" => Some("link_start"),
            "applyRecipe" => Some("recipe_apply"),
            _ => None,
        };
        let mut found: BTreeMap<String, Vec<String>> = BTreeMap::new();
        let mut add = |tool: &str, mut v: Vec<String>| {
            found.entry(tool.to_string()).or_default().append(&mut v)
        };
        // Top-level functions, split at their first column.
        let mut starts: Vec<usize> = src
            .match_indices("\nfunction ")
            .chain(src.match_indices("\nasync function "))
            .map(|(i, _)| i + 1)
            .collect();
        starts.sort_unstable();
        for (k, s) in starts.iter().enumerate() {
            let e = starts.get(k + 1).copied().unwrap_or(src.len());
            let block = &src[*s..e];
            let head = block
                .trim_start_matches("async ")
                .trim_start_matches("function ");
            let name = head.split('(').next().unwrap_or("").trim();
            if let Some(tool) = helper(name) {
                add(tool, result_literals(block));
            } else if name == "run" {
                for part in block.split("\n    case \"").skip(1) {
                    let tool = part.split('"').next().unwrap_or("");
                    add(tool, result_literals(part));
                }
            }
        }
        // Typed unions the literals above do not show.
        for (needle, tool) in [
            ("export type SendResult", "panel_type"),
            ("export type ChainStart", "link_start"),
            ("movePanel(id: Uuid, r: Rect)", "panel_move"),
            ("stopChains(id: Uuid)", "link_stop"),
            ("refusal: \"self\"", "link_create"),
        ] {
            let line = src.lines().find(|l| l.contains(needle)).unwrap_or("");
            let v = quoted(line)
                .into_iter()
                .map(|(_, l)| l)
                .filter(|l| l != "no-paste")
                .collect();
            add(tool, v);
        }
        found
    }

    #[test]
    fn managerops_answers_only_codes_of_the_table() {
        let src = include_str!("../../../src/manager/managerOps.ts");
        let found = ts_codes(src);
        assert!(found.len() >= 12, "the scan found too little: {found:?}");
        for (tool, codes) in &found {
            let table = result_codes(tool);
            assert!(!table.is_empty(), "managerOps answers for unknown {tool}");
            for c in codes {
                assert!(
                    table.contains(&c.as_str()),
                    "managerOps.ts answers `{c}` for {tool}, which the table lacks ({table:?})"
                );
            }
        }
        // And the reverse for the codes only the page can produce.
        for (tool, c) in [
            ("panel_read", "gone"),
            ("panel_type", "waiting"),
            ("link_start", "full"),
            ("workspace_create", "full"),
            ("panel_close", "unsaved"),
            ("panel_move", "unsupported"),
        ] {
            assert!(found[tool].iter().any(|x| x == c), "scan lost {tool}/{c}");
        }
    }
}
