//! Redaction and clipping of everything that leaves for a phone (PROTOCOL.md
//! section 5.2, last paragraph), plus shape checks on what the app hands back.
//!
//! The app's page is our own, but the reply that reaches the socket is built
//! here from validated pieces only: unknown fields are dropped, strings are
//! cleaned, redacted and clipped, enums are matched against fixed lists.

use serde_json::{json, Map, Value};

use super::chat::pics::{self, IMAGE_MAX, PARTS_MAX, PART_BYTES, PER_ITEM};
use super::chat::subagents;
use super::proto::{
    is_menu_id, is_picture_id, is_uuid, ManagerAction, Op, Pane, PaneLinks, LINES_MAX,
};
use crate::activity::redact::{clip, redact};
use crate::agent_models;

/// Longest screen line or question line sent out.
pub const LINE_MAX: usize = 2000;
/// Longest title, workspace label or option label.
pub const LABEL_MAX: usize = 120;
/// More panes than this are not sent (keeps the frame well under 256 KiB).
pub const PANES_MAX: usize = 200;
const MENU_MAX: usize = 50;
const QUESTION_MAX: usize = 40;
/// Longest option description and most rows of an unnumbered dialog.
const DETAIL_MAX: usize = 300;
const DIALOG_MAX: usize = 14;
const TURN_MAX: usize = 64;
const MODELS_MAX: usize = 100;
const EFFORTS_MAX: usize = 8;
const SUBAGENTS_MAX: usize = 100;
const COMMANDS_MAX: usize = 500;
const ALIASES_MAX: usize = 8;
const COMMANDS_BYTES: usize = 96 * 1024;
const USAGE_ACCOUNTS_MAX: usize = 32;
const USAGE_ALSO_MAX: usize = 8;
const USAGE_CLIS_MAX: usize = 3;
const USAGE_LIMITS_MAX: usize = 24;
/// A limit's window is at most a year.
const USAGE_MINUTES_MAX: u64 = 366 * 24 * 60;
/// Accounts past this much JSON are left out: sealed and base64'd, the reply
/// must stay under the relay's 200 KiB body limit (PROTOCOL.md).
const USAGE_BYTES: usize = 144 * 1024;
const SYSTEM_GPUS_MAX: usize = 8;
const SYSTEM_DISKS_MAX: usize = 16;
/// Where the producers cut a text before it is redacted here
/// (`chat::subagents`, `agent_commands`, `agent_models`).
const SUB_NAME_CUT: usize = 60;
const SUB_TASK_CUT: usize = 200;
const SUB_MODEL_CUT: usize = 80;
const COMMAND_DESC_CUT: usize = 200;
const COMMAND_ARGS_CUT: usize = 80;
const MODEL_LABEL_CUT: usize = 60;
/// Chars a possibly cut text loses from its end.
const CUT_TAIL: usize = 40;

const STATUSES: [&str; 5] = ["working", "waiting", "done", "idle", "none"];

/// Unicode format (Cf), line (Zl) and paragraph (Zp) separator characters:
/// invisible, and able to reorder or hide text on the phone (bidi overrides,
/// zero-width joiners, tag characters) or to split a redaction pattern.
/// Explicit ranges, so no Unicode table is needed.
pub fn is_format_char(c: char) -> bool {
    matches!(u32::from(c),
        0x00AD
        | 0x0600..=0x0605
        | 0x061C
        | 0x06DD
        | 0x070F
        | 0x0890..=0x0891
        | 0x08E2
        | 0x180E
        | 0x200B..=0x200F
        | 0x2028..=0x202E
        | 0x2060..=0x2064
        | 0x2066..=0x206F
        | 0xFEFF
        | 0xFFF9..=0xFFFB
        | 0x110BD
        | 0x110CD
        | 0x13430..=0x1343F
        | 0x1BCA0..=0x1BCA3
        | 0x1D173..=0x1D17A
        | 0xE0001
        | 0xE0020..=0xE007F)
}

/// Control characters become a space (tab, CR, LF) or vanish (the rest), and
/// so do format and separator characters, so a line cannot carry a terminal
/// escape or hidden text to the phone.
fn clean(s: &str) -> String {
    s.chars()
        .filter_map(|c| match c {
            '\t' | '\r' | '\n' => Some(' '),
            c if c.is_control() || is_format_char(c) => None,
            c => Some(c),
        })
        .collect()
}

/// One line of text as the phone may send it to be typed (`fill`): the
/// rules of [`clean`], public to the protocol parser.
pub fn clean_field(s: &str) -> String {
    clean(s)
}

/// A prompt as it may be typed: every control character except tab and
/// newline is removed (so no escape sequence), CR and CRLF become a newline.
pub fn clean_prompt(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut chars = s.chars().peekable();
    while let Some(c) = chars.next() {
        match c {
            '\r' => {
                if chars.peek() == Some(&'\n') {
                    chars.next();
                }
                out.push('\n');
            }
            '\t' | '\n' => out.push(c),
            c if c.is_control() => {}
            c => out.push(c),
        }
    }
    out
}

/// Longest `user` / `assistant` text of a `chat` item.
pub const CHAT_TEXT_MAX: usize = 8000;
/// Longest `tool` text of a `chat` item.
pub const CHAT_TOOL_MAX: usize = 200;
/// Most `chat` items in one reply.
pub const CHAT_ITEMS_MAX: usize = 40;
/// The texts of one `chat` reply total at most this many UTF-8 bytes.
pub const CHAT_BYTES_MAX: usize = 64 * 1024;

/// Message text as written: CR and CRLF become a newline, newline and tab
/// stay, every other control, format, line and paragraph separator character
/// goes (PROTOCOL.md 5.2, last paragraph).
pub(crate) fn clean_chat(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut chars = s.chars().peekable();
    while let Some(c) = chars.next() {
        match c {
            '\r' => {
                if chars.peek() == Some(&'\n') {
                    chars.next();
                }
                out.push('\n');
            }
            '\t' | '\n' => out.push(c),
            c if c.is_control() || is_format_char(c) => {}
            c => out.push(c),
        }
    }
    out
}

/// A `chat` item's `user` / `assistant` text: cleaned (newlines kept),
/// redacted, clipped to [`CHAT_TEXT_MAX`] chars (the ellipsis counts).
pub fn chat_text(s: &str) -> String {
    // The `…` that marks a cut can itself be redacted (a value right after
    // `password:`), so the text is passed through until it no longer changes:
    // what leaves is what `reply_data` would make of it again, to the byte.
    let mut t = chat_text_pass(s);
    for _ in 0..3 {
        let next = chat_text_pass(&t);
        if next == t {
            break;
        }
        t = next;
    }
    t
}

fn chat_text_pass(s: &str) -> String {
    // Order matters: clean first (so removed characters cannot move a cut
    // across a secret), then bound the work at TEXT_PRECUT chars, then redact.
    // A cut can separate a secret from its closer (a quote, the `@` of URL
    // userinfo), so after cutting the redactor is also shown those closers and
    // the last, partial line is not emitted.
    let cleaned = clean_chat(s);
    if cleaned.chars().nth(TEXT_PRECUT).is_none() {
        return clip(&redact(&cleaned), CHAT_TEXT_MAX);
    }
    let head: String = cleaned.chars().take(TEXT_PRECUT).collect();
    let mut t = redact_cut(&head);
    drop_partial_line(&mut t);
    let mut t = clip(&t, CHAT_TEXT_MAX - 1);
    if !t.ends_with('…') {
        t.push('…');
    }
    t
}

/// [`chat_text`] without the redaction, for the local manager view (the text
/// never leaves the machine): cleaned, cut at the same points, clipped to the
/// same length, the partial last line of a cut text dropped.
pub fn chat_text_local(s: &str) -> String {
    let cleaned = clean_chat(s);
    if cleaned.chars().nth(TEXT_PRECUT).is_none() {
        return clip(&cleaned, CHAT_TEXT_MAX);
    }
    let mut t: String = cleaned.chars().take(TEXT_PRECUT).collect();
    drop_partial_line(&mut t);
    let mut t = clip(&t, CHAT_TEXT_MAX - 1);
    if !t.ends_with('…') {
        t.push('…');
    }
    t
}

/// [`chat_tool_line`] without the redaction (local manager view).
pub fn chat_tool_line_local(name: &str, summary: &str) -> String {
    let name: String = clean(name).chars().take(TOOL_NAME_MAX).collect();
    let cleaned = clean(summary);
    let cut = cleaned.chars().nth(TOOL_PRECUT).is_some();
    let mut s: String = if cut {
        let mut s: String = cleaned.chars().take(TOOL_PRECUT).collect();
        drop_chars(&mut s, TOOL_TAIL);
        s
    } else {
        cleaned
    };
    let long = s.chars().count() > CHAT_TOOL_MAX;
    s = s.chars().take(CHAT_TOOL_MAX).collect();
    if cut || long {
        s.push('…');
    }
    let line = if s.is_empty() {
        name
    } else {
        format!("{name}: {s}")
    };
    clip(&clean(&line), CHAT_TOOL_MAX)
}

/// Message text is looked at up to this many (cleaned) chars before redaction.
pub const TEXT_PRECUT: usize = 32_000;
/// After a cut, the partial last line goes; if there is no newline within this
/// many chars of the end, this many chars go instead.
pub const TEXT_TAIL: usize = 4000;
/// A tool input is looked at up to this many (cleaned) chars before redaction,
/// and when it was cut loses this many of its last chars.
pub const TOOL_PRECUT: usize = 4000;
pub const TOOL_TAIL: usize = 1000;

/// Redact text that was cut off. Patterns that need a closer (`"..."`,
/// `'...'`, userinfo up to `@`) cannot match a value whose closer was cut
/// away, so they are shown one at the end; whatever of it is left is removed.
fn redact_cut(t: &str) -> String {
    let mut r = redact(&format!("{t}\"'@"));
    let keep = r.trim_end_matches(['"', '\'', '@']).len();
    r.truncate(keep);
    r
}

fn drop_partial_line(t: &mut String) {
    match t.rfind('\n') {
        Some(i) if t[i + 1..].chars().count() <= TEXT_TAIL => t.truncate(i),
        _ => drop_chars(t, TEXT_TAIL),
    }
}

fn drop_chars(t: &mut String, n: usize) {
    let keep = t.chars().count().saturating_sub(n);
    *t = t.chars().take(keep).collect();
}

/// A `chat` item's `tool` text: one line, at most [`CHAT_TOOL_MAX`] chars.
pub fn chat_tool(s: &str) -> String {
    text(s, CHAT_TOOL_MAX)
}

/// Longest to-do line of a `chat` item, and most of them.
pub const TODO_MAX: usize = 200;
const TODOS_MAX: usize = 50;

/// One to-do as a device may see it: one line, redacted before it is cut (as
/// [`chat_tool_line`]).
pub fn chat_todo(s: &str) -> String {
    let pass = |s: &str| {
        let cleaned = clean(s);
        if cleaned.chars().nth(TOOL_PRECUT).is_none() {
            return clip(&redact(&cleaned), TODO_MAX);
        }
        let head: String = cleaned.chars().take(TOOL_PRECUT).collect();
        let mut t = redact_cut(&head);
        drop_chars(&mut t, TOOL_TAIL);
        clip(&format!("{t}…"), TODO_MAX)
    };
    // Until stable, like `chat_text`: `reply_data` runs this again.
    let mut t = pass(s);
    for _ in 0..3 {
        let next = pass(&t);
        if next == t {
            break;
        }
        t = next;
    }
    t
}

/// `<name>: <summary>` for a tool call, one line of at most [`CHAT_TOOL_MAX`]
/// chars. Name and field are cleaned first, then (the field up to
/// [`TOOL_PRECUT`] chars) redacted, and only then cut to what fits, so a secret
/// is never cut in half before redaction sees it. A field that had to be cut
/// at [`TOOL_PRECUT`] also loses its last [`TOOL_TAIL`] chars.
pub fn chat_tool_line(name: &str, summary: &str) -> String {
    // The name is cleaned, then capped, then redacted (a capped name is cut
    // text like any other).
    let name = clean(name);
    let name = if name.chars().nth(TOOL_NAME_MAX).is_some() {
        let head: String = name.chars().take(TOOL_NAME_MAX).collect();
        redact_cut(&head)
    } else {
        redact(&name)
    };
    let cleaned = clean(summary);
    let cut = cleaned.chars().nth(TOOL_PRECUT).is_some();
    let s = if cut {
        let head: String = cleaned.chars().take(TOOL_PRECUT).collect();
        let mut s = redact_cut(&head);
        drop_chars(&mut s, TOOL_TAIL);
        s
    } else {
        redact(&cleaned)
    };
    let long = s.chars().count() > CHAT_TOOL_MAX;
    let mut s: String = s.chars().take(CHAT_TOOL_MAX).collect();
    if cut || long {
        s.push('…');
    }
    let line = if s.is_empty() {
        name
    } else {
        format!("{name}: {s}")
    };
    // Until stable, like `chat_text`: `reply_data` runs `chat_tool` on it again.
    let mut t = text(&line, CHAT_TOOL_MAX);
    for _ in 0..3 {
        let next = chat_tool(&t);
        if next == t {
            break;
        }
        t = next;
    }
    t
}

/// A tool name is at most this many chars.
pub const TOOL_NAME_MAX: usize = 100;

/// Is the first non-blank character of a prompt `!`? An agent CLI may run
/// such a line as a shell command, outside its permission rules. Blank
/// includes whitespace and invisible format characters.
pub fn starts_with_bang(text: &str) -> bool {
    text.chars()
        .find(|c| !c.is_whitespace() && !is_format_char(*c) && !c.is_control())
        == Some('!')
}

/// Clean, redact, then clip to `max` chars (the ellipsis counts).
pub fn text(s: &str, max: usize) -> String {
    // Bound the work first: a hostile 10 MB "line" costs nothing this way.
    let head: String = s.chars().take(max.saturating_mul(4)).collect();
    clip(&redact(&clean(&head)), max)
}

pub fn line(s: &str) -> String {
    text(s, LINE_MAX)
}

pub fn label(s: &str) -> String {
    text(s, LABEL_MAX)
}

/// `[a-z0-9_-]`, at most `max` chars, else empty.
fn token(s: &str, max: usize) -> String {
    if !s.is_empty()
        && s.chars().count() <= max
        && s.chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_' || c == '-')
    {
        s.to_string()
    } else {
        String::new()
    }
}

/// `#rrggbb` exactly (lower-cased), else empty.
fn hex_color(s: &str) -> String {
    let ok = s.len() == 7 && s.starts_with('#') && s[1..].chars().all(|c| c.is_ascii_hexdigit());
    if ok {
        s.to_ascii_lowercase()
    } else {
        String::new()
    }
}

fn status_of(v: Option<&Value>) -> String {
    match v.and_then(Value::as_str) {
        Some(s) if STATUSES.contains(&s) => s.to_string(),
        _ => "none".to_string(),
    }
}

/// A JSON number as a non-negative integer, tolerating a float spelling
/// (`1700000000000.0`) that a JS number can produce.
fn as_count(v: Option<&Value>) -> u64 {
    match v {
        Some(Value::Number(n)) => n.as_u64().unwrap_or_else(|| {
            n.as_f64()
                .filter(|f| f.is_finite() && *f >= 0.0 && *f < 9.0e15)
                .map_or(0, |f| f as u64)
        }),
        _ => 0,
    }
}

/// The pane list as it may leave the machine. `None` when `v` is not a list
/// (an object with a `panes` array is accepted too). Panes without a valid id
/// are dropped.
pub fn panes(v: &Value) -> Option<Vec<Pane>> {
    let arr = match v {
        Value::Array(a) => a,
        Value::Object(o) => o.get("panes")?.as_array()?,
        _ => return None,
    };
    let mut out = Vec::new();
    for p in arr.iter().take(PANES_MAX) {
        let Some(id) = p.get("pane").and_then(Value::as_str).filter(|s| is_uuid(s)) else {
            continue;
        };
        let get = |k: &str| p.get(k).and_then(Value::as_str).unwrap_or("");
        let account = label(get("account")).trim().to_string();
        let account_color = if account.is_empty() {
            String::new()
        } else {
            hex_color(get("account_color"))
        };
        out.push(Pane {
            pane: id.to_string(),
            ws: label(get("ws")),
            title: label(get("title")),
            kind: token(get("kind"), 24),
            status: status_of(p.get("status")),
            since_ms: as_count(p.get("since_ms")),
            queued: u32::try_from(as_count(p.get("queued")).min(9999)).unwrap_or(0),
            account,
            account_color,
            links: p.get("links").and_then(pane_links),
        });
    }
    Some(out)
}

/// `out` (clipped to 999) and `active`, both of the right JSON type, else none.
fn pane_links(v: &Value) -> Option<PaneLinks> {
    let o = v.as_object()?;
    Some(PaneLinks {
        out: u32::try_from(o.get("out")?.as_u64()?.min(999)).ok()?,
        active: o.get("active")?.as_bool()?,
    })
}

fn strings(v: Option<&Value>, max_items: usize, keep_tail: bool) -> Vec<String> {
    let Some(arr) = v.and_then(Value::as_array) else {
        return Vec::new();
    };
    let items: Vec<&str> = arr.iter().filter_map(Value::as_str).collect();
    let start = if keep_tail {
        items.len().saturating_sub(max_items)
    } else {
        0
    };
    items
        .into_iter()
        .skip(start)
        .take(max_items)
        .map(line)
        .collect()
}

fn peek(data: &Value) -> Option<Value> {
    let o = data.as_object()?;
    let menu: Vec<Value> = o
        .get("menu")
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .filter_map(|m| {
                    let n = u32::try_from(m.get("n").and_then(Value::as_u64)?).ok()?;
                    let mut item = json!({
                        "n": n,
                        "label": label(m.get("label").and_then(Value::as_str).unwrap_or("")),
                        "selected": m.get("selected").and_then(Value::as_bool).unwrap_or(false),
                        "input": m.get("input").and_then(Value::as_bool).unwrap_or(false),
                    });
                    // The description under the option.
                    let detail = m.get("detail").and_then(Value::as_str);
                    let detail = detail.map(|d| text(d, DETAIL_MAX)).unwrap_or_default();
                    if !detail.is_empty() {
                        item["detail"] = Value::String(detail);
                    }
                    Some(item)
                })
                .take(MENU_MAX)
                .collect()
        })
        .unwrap_or_default();
    let blocked = match o.get("blocked") {
        Some(Value::String(s)) => {
            let t = token(s, 32);
            if t.is_empty() {
                Value::Null
            } else {
                Value::String(t)
            }
        }
        _ => Value::Null,
    };
    let mut out = Map::new();
    out.insert(
        "lines".into(),
        json!(strings(o.get("lines"), LINES_MAX as usize, true)),
    );
    // A dialog without numbered options: its last rows.
    let dialog = match menu.is_empty() {
        true => strings(o.get("dialog"), DIALOG_MAX, true),
        false => Vec::new(),
    };
    if !dialog.is_empty() {
        out.insert("dialog".into(), json!(dialog));
    }
    out.insert("menu".into(), Value::Array(menu));
    // One appearance of one menu; "" when there is none or the page sent
    // something that is not an id.
    let menu_id = o
        .get("menu_id")
        .and_then(Value::as_str)
        .filter(|m| is_menu_id(m))
        .unwrap_or("");
    out.insert("menu_id".into(), Value::String(menu_id.to_string()));
    out.insert(
        "question".into(),
        json!(strings(o.get("question"), QUESTION_MAX, false)),
    );
    out.insert("blocked".into(), blocked);
    out.insert("status".into(), Value::String(status_of(o.get("status"))));
    // Present only when the page saw a question form: two booleans, nothing else.
    if let Some(f) = o.get("form").and_then(Value::as_object) {
        let flag = |k: &str| f.get(k).and_then(Value::as_bool).unwrap_or(false);
        out.insert(
            "form".into(),
            json!({"next": flag("next"), "back": flag("back")}),
        );
    }
    // Only a literal `true` is kept: a `fill` would be accepted now.
    if o.get("fill") == Some(&Value::Bool(true)) {
        out.insert("fill".into(), Value::Bool(true));
    }
    Some(Value::Object(out))
}

fn result(data: &Value, allowed: &[&str]) -> Option<Value> {
    let r = data.get("result")?.as_str()?;
    allowed.contains(&r).then(|| json!({ "result": r }))
}

/// An `upload` reply as it may leave (the engine's own, checked again):
/// `more` with a part number, `done` with a JPEG/PNG type and its size in
/// pixels, or a bare `off` / `full` / `invalid` / `gone`.
fn upload(data: &Value) -> Option<Value> {
    let o = data.as_object()?;
    match o.get("result")?.as_str()? {
        "more" => {
            let next = o
                .get("next")?
                .as_u64()
                .filter(|n| *n <= super::upload::IDX_MAX + 1)?;
            Some(json!({"result": "more", "next": next}))
        }
        "done" => {
            let ty = o
                .get("type")?
                .as_str()
                .filter(|t| matches!(*t, "image/jpeg" | "image/png"))?;
            let dim = |k: &str| o.get(k)?.as_u64().filter(|n| (1..=65_535).contains(n));
            Some(json!({"result": "done", "type": ty, "width": dim("width")?,
                        "height": dim("height")?}))
        }
        _ => result(data, &["off", "full", "invalid", "gone"]),
    }
}

/// A `file` reply as it may leave (the engine's own, checked again): `more`
/// with a part number, `done` with the cleaned name (cleaned, redacted and
/// clipped like every label) and the size, or a bare `off` / `full` /
/// `invalid` / `gone` / `refused`.
fn file(data: &Value) -> Option<Value> {
    let o = data.as_object()?;
    match o.get("result")?.as_str()? {
        "more" => {
            let next = o
                .get("next")?
                .as_u64()
                .filter(|n| *n <= super::files::FILE_IDX_MAX + 1)?;
            Some(json!({"result": "more", "next": next}))
        }
        "done" => {
            let name = label(o.get("name")?.as_str()?);
            let size = o
                .get("size")?
                .as_u64()
                .filter(|s| (1..=super::files::FILE_SIZE_MAX).contains(s))?;
            if name.is_empty() {
                return None;
            }
            Some(json!({"result": "done", "name": name, "size": size}))
        }
        _ => result(data, &["off", "full", "invalid", "gone", "refused"]),
    }
}

fn is_image_type(t: &str) -> bool {
    matches!(t, "image/png" | "image/jpeg" | "image/gif" | "image/webp")
}

/// The `images` of a chat item, rebuilt: at most [`PER_ITEM`], each with an id
/// not used before in the reply (`seen` collects them), one of the four types
/// and a size from 1 byte to [`IMAGE_MAX`]. `None` for anything else.
fn picture_descriptors<'a>(
    images: &'a Value,
    seen: &mut std::collections::HashSet<&'a str>,
) -> Option<Vec<Value>> {
    let list = images.as_array()?;
    if list.len() > PER_ITEM {
        return None;
    }
    let mut out = Vec::with_capacity(list.len());
    for p in list {
        let id = p.get("id")?.as_str()?;
        let ty = p.get("type")?.as_str()?;
        let size = p.get("size")?.as_u64()?;
        if !is_picture_id(id) || !is_image_type(ty) || size == 0 || size > IMAGE_MAX {
            return None;
        }
        if !seen.insert(id) {
            return None;
        }
        out.push(json!({"id": id, "type": ty, "size": size}));
    }
    Some(out)
}

/// An `image` reply as it may leave: `{"result":"gone"}`, or one part of a
/// picture, checked against its own arithmetic: `parts` is what `size` needs,
/// every part but the last is exactly [`PART_BYTES`] and the last holds the
/// rest, and part 0 starts with the signature of the type it claims. The data
/// is decoded and written again, so what leaves is canonical base64url.
fn image(data: &Value) -> Option<Value> {
    let o = data.as_object()?;
    if o.contains_key("result") {
        return result(data, &["gone"]);
    }
    let conv = o.get("conv")?.as_str().filter(|c| is_menu_id(c))?;
    let id = o.get("id")?.as_str().filter(|i| is_picture_id(i))?;
    let ty = o.get("type")?.as_str().filter(|t| is_image_type(t))?;
    let size = o
        .get("size")?
        .as_u64()
        .filter(|s| (1..=IMAGE_MAX).contains(s))?;
    let part = o.get("part")?.as_u64()?;
    let parts = o.get("parts")?.as_u64()?;
    if parts != pics::parts(size) || parts > PARTS_MAX || part >= parts {
        return None;
    }
    let bytes = super::keys::b64u_decode(o.get("data")?.as_str()?)?;
    let want = if part + 1 < parts {
        PART_BYTES as u64
    } else {
        size - (parts - 1) * PART_BYTES as u64
    };
    if bytes.len() as u64 != want || (part == 0 && pics::sniff(&bytes) != Some(ty)) {
        return None;
    }
    Some(json!({
        "conv": conv, "id": id, "type": ty, "size": size, "part": part,
        "parts": parts, "data": super::keys::b64u(&bytes),
    }))
}

/// A `chat` reply as it may leave: the reader's own output, checked field by
/// field (roles, id and conv spellings, counts, the 64 KiB total) and every
/// text cleaned again. `{"conv":""}` stays as it is.
fn chat(data: &Value) -> Option<Value> {
    let o = data.as_object()?;
    let conv = o.get("conv")?.as_str()?;
    if conv.is_empty() {
        return Some(json!({"conv": ""}));
    }
    if !is_menu_id(conv) {
        return None;
    }
    let agent = o
        .get("agent")?
        .as_str()
        .filter(|a| matches!(*a, "claude" | "codex" | "agy"))?;
    let raw = o.get("items")?.as_array()?;
    if raw.len() > CHAT_ITEMS_MAX {
        return None;
    }
    let mut total = 0usize;
    let mut items = Vec::with_capacity(raw.len());
    // Every id of the reply, items and pictures: unique within it.
    let mut seen: std::collections::HashSet<&str> = std::collections::HashSet::new();
    for it in raw {
        let id = it.get("id")?.as_str()?;
        if !is_picture_id(id) {
            return None;
        }
        // An id is used once in a reply: a repeated item id, or a picture that
        // reuses an item's (the reader's two number spaces never meet), is not
        // a reply of ours.
        if !seen.insert(id) {
            return None;
        }
        let role = it.get("role")?.as_str()?;
        let text = it.get("text")?.as_str()?;
        let text = match role {
            "user" | "assistant" => chat_text(text),
            "tool" => chat_tool(text),
            _ => return None,
        };
        total += text.len();
        if total > CHAT_BYTES_MAX {
            return None;
        }
        let mut item = json!({"id": id, "role": role, "text": text,
                              "ts_ms": as_count(it.get("ts_ms"))});
        // Only a tool call carries a plan or a to-do list.
        if role == "tool" {
            if let Some(plan) = it.get("plan").and_then(Value::as_str) {
                let plan = chat_text(plan);
                total += plan.len();
                item["plan"] = Value::String(plan);
            }
            if let Some(list) = it.get("todos").and_then(Value::as_array) {
                let todos: Vec<Value> = list
                    .iter()
                    .filter_map(|t| {
                        let status = match str_of(t, "status") {
                            s @ ("pending" | "in_progress" | "completed") => s,
                            _ => return None,
                        };
                        let text = chat_todo(t.get("text")?.as_str()?);
                        total += text.len();
                        Some(json!({"text": text, "status": status}))
                    })
                    .take(TODOS_MAX)
                    .collect();
                if !todos.is_empty() {
                    item["todos"] = Value::Array(todos);
                }
            }
            if total > CHAT_BYTES_MAX {
                return None;
            }
        }
        if let Some(images) = it.get("images") {
            let listed = picture_descriptors(images, &mut seen)?;
            if !listed.is_empty() {
                item["images"] = Value::Array(listed);
            }
        }
        items.push(item);
    }
    let pos = |k: &str| {
        o.get(k)?
            .as_u64()
            .filter(|n| *n <= super::proto::CHAT_POS_MAX)
    };
    Some(json!({
        "conv": conv, "agent": agent, "items": items,
        "start": pos("start")?, "end": pos("end")?,
        "older": o.get("older")?.as_bool()?, "newer": o.get("newer")?.as_bool()?,
    }))
}

fn str_of<'v>(v: &'v Value, k: &str) -> &'v str {
    v.get(k).and_then(Value::as_str).unwrap_or("")
}

/// `s` as a label when its producer may have cut it at `cut` chars: a secret
/// cut in half no longer matches its pattern, so a text that long is redacted
/// as cut text and loses its tail.
fn cut_label(s: &str, cut: usize) -> String {
    if s.chars().nth(cut - 1).is_none() {
        return label(s);
    }
    let head: String = s.chars().take(LABEL_MAX * 4).collect();
    let mut t = redact_cut(&clean(&head));
    // A run of 40 is redacted by its shape; a shorter one is within this.
    drop_chars(&mut t, CUT_TAIL);
    t.push('…');
    clip(&t, LABEL_MAX)
}

/// An effort level of a CLI, else empty.
fn effort_of(s: &str) -> &str {
    if agent_models::valid_effort(s) {
        s
    } else {
        ""
    }
}

/// `models`: ids, efforts and `turn` are what the phone sends back or
/// compares, so they are kept as they are or dropped, never rewritten.
fn models(data: &Value) -> Option<Value> {
    let o = data.as_object()?;
    let agent = agent_models::agent_kind(o.get("agent")?.as_str()?)?.as_str();
    let turn = o
        .get("turn")
        .and_then(Value::as_str)
        .filter(|t| t.len() <= TURN_MAX && t.bytes().all(|b| b.is_ascii_graphic()))
        .unwrap_or("");
    let id_of = |m: &Value| {
        Some(str_of(m, "id"))
            .filter(|id| agent_models::valid_id(id))
            .map(str::to_string)
    };
    let current = o
        .get("current")
        .and_then(|c| {
            let source = match str_of(c, "source") {
                s @ ("conversation" | "config") => s,
                _ => return None,
            };
            Some(json!({
                "id": id_of(c)?,
                "label": cut_label(str_of(c, "label"), MODEL_LABEL_CUT),
                "effort": effort_of(str_of(c, "effort")),
                "source": source,
            }))
        })
        .unwrap_or(Value::Null);
    let list: Vec<Value> = o
        .get("models")?
        .as_array()?
        .iter()
        .filter_map(|m| {
            let efforts: Vec<&str> = m
                .get("efforts")
                .and_then(Value::as_array)
                .map(|a| {
                    a.iter()
                        .filter_map(Value::as_str)
                        .filter(|e| agent_models::valid_effort(e))
                        .take(EFFORTS_MAX)
                        .collect()
                })
                .unwrap_or_default();
            let mut item = json!({
                "id": id_of(m)?,
                "label": cut_label(str_of(m, "label"), MODEL_LABEL_CUT),
                "efforts": efforts,
                "default_effort": effort_of(str_of(m, "default_effort")),
            });
            if m.get("older") == Some(&Value::Bool(true)) {
                item["older"] = Value::Bool(true);
            }
            Some(item)
        })
        .take(MODELS_MAX)
        .collect();
    Some(json!({"agent": agent, "turn": turn, "current": current, "models": list}))
}

fn subagent_list(data: &Value) -> Option<Value> {
    let agents: Vec<Value> = data
        .get("agents")?
        .as_array()?
        .iter()
        .filter_map(|a| {
            let id = Some(str_of(a, "id")).filter(|i| subagents::valid_id(i))?;
            let status = match str_of(a, "status") {
                s @ ("working" | "waiting" | "done") => s,
                _ => return None,
            };
            Some(json!({
                "id": id,
                "name": cut_label(str_of(a, "name"), SUB_NAME_CUT),
                "task": cut_label(str_of(a, "task"), SUB_TASK_CUT),
                "model": cut_label(str_of(a, "model"), SUB_MODEL_CUT),
                "status": status,
                "started_ms": as_count(a.get("started_ms")),
                "ended_ms": as_count(a.get("ended_ms")),
            }))
        })
        .take(SUBAGENTS_MAX)
        .collect();
    Some(json!({ "agents": agents }))
}

/// `usage`: names, colours, percentages and reset times, nothing else.
fn usage(data: &Value) -> Option<Value> {
    let ready = data.get("ready")?.as_bool()?;
    let list = data.get("accounts")?.as_array()?;
    if !ready {
        return Some(json!({"ready": false, "at_ms": 0, "accounts": []}));
    }
    let mut bytes = 0;
    let accounts: Vec<Value> = list
        .iter()
        .filter_map(usage_account)
        .take(USAGE_ACCOUNTS_MAX)
        .take_while(|a| {
            bytes += a.to_string().len() + 1;
            bytes < USAGE_BYTES - 128
        })
        .collect();
    Some(json!({"ready": true, "at_ms": as_count(data.get("at_ms")), "accounts": accounts}))
}

fn usage_account(a: &Value) -> Option<Value> {
    let kind = match str_of(a, "kind") {
        k @ ("default" | "home" | "account") => k,
        _ => return None,
    };
    let items = |key: &str| a.get(key).and_then(Value::as_array).into_iter().flatten();
    // The phone names the default and home logins itself.
    let (name, color) = if kind == "account" {
        (
            label(str_of(a, "name")).trim().to_string(),
            hex_color(str_of(a, "color")),
        )
    } else {
        Default::default()
    };
    let also: Vec<String> = items("also")
        .filter_map(Value::as_str)
        .map(|n| label(n).trim().to_string())
        .filter(|n| !n.is_empty())
        .take(USAGE_ALSO_MAX)
        .collect();
    let clis: Vec<Value> = items("clis")
        .filter_map(usage_cli)
        .take(USAGE_CLIS_MAX)
        .collect();
    Some(json!({"kind": kind, "name": name, "color": color, "also": also, "clis": clis}))
}

fn usage_cli(c: &Value) -> Option<Value> {
    let id = match str_of(c, "id") {
        i @ ("claude" | "codex" | "agy") => i,
        _ => return None,
    };
    let limits: Vec<Value> = c
        .get("limits")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|l| {
            let minutes =
                Some(as_count(l.get("minutes"))).filter(|m| (1..=USAGE_MINUTES_MAX).contains(m))?;
            let used = l.get("used")?.as_f64().filter(|u| u.is_finite())?;
            // Only Antigravity counts by model family.
            let group = if id == "agy" {
                label(str_of(l, "group")).trim().to_string()
            } else {
                String::new()
            };
            Some(json!({
                "group": group,
                "minutes": minutes,
                "used": (used.clamp(0.0, 100.0) * 10.0).round() / 10.0,
                "resets_ms": as_count(l.get("resets_ms")),
            }))
        })
        .take(USAGE_LIMITS_MAX)
        .collect();
    let stale = c.get("stale") == Some(&Value::Bool(true));
    Some(json!({"id": id, "stale": stale, "limits": limits}))
}

/// One decimal of a finite, non-negative number.
fn tenth(v: Option<&Value>, max: f64) -> Option<f64> {
    let n = v?.as_f64().filter(|n| n.is_finite())?;
    let r = (n.clamp(0.0, max) * 10.0).round() / 10.0;
    r.is_finite().then_some(r)
}

/// `system`: the status bar's figures, nothing else.
fn system(data: &Value) -> Option<Value> {
    if !data.get("ready")?.as_bool()? {
        return Some(json!({"ready": false}));
    }
    let items = |key: &str| {
        data.get(key)
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
    };
    let gpus: Vec<Value> = items("gpus")
        .filter_map(|g| {
            let used = tenth(g.get("used"), 100.0)?;
            Some(json!({"name": label(str_of(g, "name")).trim(), "used": used}))
        })
        .take(SYSTEM_GPUS_MAX)
        .collect();
    let disks: Vec<Value> = items("disks")
        .filter_map(|d| {
            let used = tenth(d.get("used_gb"), f64::MAX)?;
            let total = tenth(d.get("total_gb"), f64::MAX)?;
            let name = label(mount_leaf(str_of(d, "name"))).trim().to_string();
            Some(json!({"name": name, "used_gb": used, "total_gb": total}))
        })
        .take(SYSTEM_DISKS_MAX)
        .collect();
    let ram = data.get("ram")?;
    let net = data.get("net")?;
    Some(json!({
        "ready": true,
        "at_ms": as_count(data.get("at_ms")),
        "cpu": tenth(data.get("cpu"), 100.0)?,
        "ram": {"used_mb": as_count(ram.get("used_mb")), "total_mb": as_count(ram.get("total_mb"))},
        "gpus": gpus,
        "disks": disks,
        "net": {"up": as_count(net.get("up")), "down": as_count(net.get("down"))},
    }))
}

/// The last part of a mount point (`C:`, `Backup`, `/`): the folders above it
/// may name the user.
fn mount_leaf(mount: &str) -> &str {
    let m = mount.trim_end_matches(['/', '\\']);
    match m.rsplit(['/', '\\']).next() {
        Some(leaf) if !leaf.is_empty() => leaf,
        _ => mount,
    }
}

/// A command name the phone may send back: as it is, or not at all.
fn command_name(v: &Value) -> Option<&str> {
    v.as_str().filter(|n| !n.is_empty() && label(n) == *n)
}

/// `commands`, capped at [`COMMANDS_BYTES`] of JSON. `builtin_only`
/// (conversation sharing is off): nothing of the user's own leaves.
pub fn commands_reply(data: &Value, builtin_only: bool) -> Option<Value> {
    let o = data.as_object()?;
    let mut more = o.get("more") == Some(&Value::Bool(true));
    let mut out: Vec<Value> = Vec::new();
    let mut bytes = 0usize;
    for c in o.get("commands")?.as_array()? {
        let source = match str_of(c, "source") {
            s @ "builtin" => s,
            s @ ("user" | "project" | "plugin" | "skill") if !builtin_only => s,
            _ => continue,
        };
        let Some(name) = c.get("name").and_then(command_name) else {
            continue;
        };
        let mut item = json!({
            "name": name,
            "args": cut_label(str_of(c, "args"), COMMAND_ARGS_CUT),
            "desc": cut_label(str_of(c, "desc"), COMMAND_DESC_CUT),
            "source": source,
        });
        if let Some(aliases) = c.get("aliases").and_then(Value::as_array) {
            let aliases: Vec<&str> = aliases
                .iter()
                .filter_map(command_name)
                .take(ALIASES_MAX)
                .collect();
            if !aliases.is_empty() {
                item["aliases"] = json!(aliases);
            }
        }
        match c.get("screen") {
            Some(Value::Bool(true)) => item["screen"] = Value::Bool(true),
            Some(Value::String(s)) if s == "bare" => item["screen"] = json!("bare"),
            _ => {}
        }
        bytes += item.to_string().len() + 1;
        if out.len() == COMMANDS_MAX || bytes > COMMANDS_BYTES {
            more = true;
            break;
        }
        out.push(item);
    }
    Some(json!({"commands": out, "more": more}))
}

/// The reply `data` for `op`, rebuilt from the app's answer, or `None` when
/// the answer does not fit the protocol.
pub fn reply_data(op: Op, data: &Value) -> Option<Value> {
    match op {
        Op::List => list_reply(data, false, false),
        // `off` is the engine's own answer (the switch), never the page's.
        Op::StartAgent => result(
            data,
            &["sent", "already", "busy", "missing", "gone", "failed"],
        ),
        Op::Peek => peek(data),
        Op::Chat => chat(data),
        Op::Image => image(data),
        Op::Answer | Op::Form => result(data, &["sent", "stale", "gone", "failed"]),
        // `refused` is the engine's own answer, as for `Prompt`.
        Op::Fill => result(data, &["sent", "typed", "stale", "gone", "failed"]),
        Op::Interrupt => {
            let mut out = result(data, &["sent", "gone", "failed"])?;
            // The page put the sent text back into the composer.
            if out["result"] == "sent" && data.get("restored") == Some(&Value::Bool(true)) {
                out["restored"] = Value::Bool(true);
            }
            Some(out)
        }
        Op::Models => models(data),
        Op::SetModel => result(
            data,
            &[
                "sent", "confirm", "busy", "linked", "blocked", "stale", "gone", "failed",
            ],
        ),
        Op::Subagents => subagent_list(data),
        Op::Usage => usage(data),
        Op::System => system(data),
        // Fails closed; the engine uses `commands_reply`, which knows the switch.
        Op::Commands => commands_reply(data, true),
        Op::Upload => upload(data),
        Op::File => file(data),
        // `refused` and `missing` are the desktop's own answers, made in the
        // engine before the page is asked: the page can never give them.
        Op::Prompt => result(
            data,
            &["sent", "queued", "waiting", "blocked", "gone", "failed"],
        ),
        // Both actions' results; the engine uses `link_reply`, which knows
        // the action. `refused` is Rust's own answer, as for `Prompt`.
        Op::Link => result(
            data,
            &["started", "stopped", "none", "busy", "gone", "failed"],
        ),
        // Both kinds of results; the engine uses `manager_reply`, which knows
        // the action. `off` is Rust's own answer (the switch), never the page's.
        Op::Manager => result(
            data,
            &[
                "starting", "already", "tracking", "no_root", "stopped", "none", "failed",
            ],
        ),
    }
}

/// The reply `data` for a `manager` op, checked against its action: a start
/// is `starting` / `already` / `tracking`, a stop or stop-all `stopped` /
/// `none`. `off` is never accepted from the page.
pub fn manager_reply(action: ManagerAction, data: &Value) -> Option<Value> {
    match action {
        ManagerAction::Start { .. } => {
            result(data, &["starting", "already", "tracking", "no_root"])
        }
        // `failed`: the pane could not be closed (the agent may still run).
        ManagerAction::Stop => result(data, &["stopped", "none", "failed"]),
        ManagerAction::StopAll => result(data, &["stopped", "none"]),
    }
}

/// Bare terminals a phone may start an agent in.
const TERMINALS_MAX: usize = 50;
const START_AGENTS: [&str; 3] = ["claude", "codex", "agy"];

/// `terminals` and `start` of a `list` reply or `panes` push, rebuilt; each
/// only when the page sent it. The engine adds them only while its switch is on.
pub fn start_extra(v: &Value) -> Value {
    let mut out = json!({});
    if let Some(list) = v.get("terminals").and_then(Value::as_array) {
        let terminals: Vec<Value> = list
            .iter()
            .filter_map(|t| {
                let pane = Some(str_of(t, "pane")).filter(|p| is_uuid(p))?;
                Some(json!({
                    "pane": pane,
                    "ws": label(str_of(t, "ws")),
                    "title": label(str_of(t, "title")),
                    "free": t.get("free") == Some(&Value::Bool(true)),
                }))
            })
            .take(TERMINALS_MAX)
            .collect();
        out["terminals"] = Value::Array(terminals);
    }
    if let Some(list) = v.get("start").and_then(Value::as_array) {
        let start: Vec<&str> = START_AGENTS
            .into_iter()
            .filter(|a| list.iter().any(|v| v.as_str() == Some(a)))
            .collect();
        out["start"] = json!(start);
    }
    out
}

/// A `list` reply: the panes, plus the `manager` sibling when the page sent a
/// usable one. `allowed` is this desktop's own switch, whatever the page says.
pub fn list_reply(data: &Value, allowed: bool, start: bool) -> Option<Value> {
    let mut out = json!({ "panes": panes(data.get("panes")?)? });
    if let Some(m) = data.get("manager").and_then(|m| manager_state(m, allowed)) {
        out["manager"] = m;
    }
    if start {
        if let Value::Object(extra) = start_extra(data) {
            for (k, v) in extra {
                out[k] = v;
            }
        }
    }
    Some(out)
}

/// The `manager` state object, rebuilt field by field: unknown `state` or
/// `agent` drops the object, an unknown `error` is `other`, `error` and `pane`
/// are empty where the contract says so. `allowed` comes from the caller.
pub fn manager_state(v: &Value, allowed: bool) -> Option<Value> {
    let o = v.as_object()?;
    let state = o
        .get("state")?
        .as_str()
        .filter(|s| matches!(*s, "off" | "starting" | "on" | "failed"))?;
    let agent = o
        .get("agent")?
        .as_str()
        .filter(|a| matches!(*a, "claude" | "codex"))?;
    let pane = match (state, o.get("pane").and_then(Value::as_str)) {
        ("starting" | "on", Some(p)) if is_uuid(p) => p,
        _ => "",
    };
    let error = match (state, o.get("error").and_then(Value::as_str)) {
        ("failed", Some(e @ ("tracking" | "agent_missing" | "workspace_limit"))) => e,
        ("failed", _) => "other",
        _ => "",
    };
    Some(json!({
        "state": state, "pane": pane, "agent": agent,
        "allowed": allowed, "error": error,
    }))
}

/// The reply `data` for a `link`, checked against its action: a start may
/// be answered `started` / `none` / `busy` / `gone` / `failed`, a stop
/// `stopped` / `none` / `gone` / `failed`.
pub fn link_reply(stop: bool, data: &Value) -> Option<Value> {
    if stop {
        result(data, &["stopped", "none", "gone", "failed"])
    } else {
        result(data, &["started", "none", "busy", "gone", "failed"])
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const P: &str = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

    #[test]
    fn form_reply_allows_only_answer_results() {
        for r in ["sent", "stale", "gone", "failed"] {
            assert_eq!(
                reply_data(Op::Form, &json!({"result": r, "extra": 1})),
                Some(json!({"result": r}))
            );
        }
        for r in ["queued", "refused", "waiting", "missing", "started"] {
            assert_eq!(reply_data(Op::Form, &json!({"result": r})), None, "{r}");
        }
        assert_eq!(reply_data(Op::Form, &json!({})), None);
    }

    #[test]
    fn fill_reply_allows_only_its_results() {
        for r in ["sent", "typed", "stale", "gone", "failed"] {
            assert_eq!(
                reply_data(Op::Fill, &json!({"result": r, "extra": 1})),
                Some(json!({"result": r}))
            );
        }
        for r in ["queued", "refused", "waiting", "missing", "started"] {
            assert_eq!(reply_data(Op::Fill, &json!({"result": r})), None, "{r}");
        }
        assert_eq!(reply_data(Op::Fill, &json!({})), None);
    }

    #[test]
    fn peek_keeps_fill_only_as_true() {
        let with = |f: Value| reply_data(Op::Peek, &json!({"fill": f})).unwrap();
        assert_eq!(with(json!(true))["fill"], json!(true));
        for v in [
            json!(false),
            json!("true"),
            json!(1),
            json!({"a": 1}),
            Value::Null,
        ] {
            assert!(with(v.clone()).get("fill").is_none(), "{v}");
        }
        assert!(reply_data(Op::Peek, &json!({}))
            .unwrap()
            .get("fill")
            .is_none());
    }

    #[test]
    fn peek_keeps_only_boolean_form_flags() {
        let with = |f: Value| reply_data(Op::Peek, &json!({"form": f})).unwrap();
        assert_eq!(
            with(json!({"next": true, "back": false, "keys": "x"}))["form"],
            json!({"next": true, "back": false})
        );
        assert_eq!(
            with(json!({"next": "yes", "back": 1}))["form"],
            json!({"next": false, "back": false})
        );
        assert!(with(json!("text")).get("form").is_none());
        let none = reply_data(Op::Peek, &json!({})).unwrap();
        assert!(none.get("form").is_none());
    }

    #[test]
    fn link_replies_allow_only_the_link_results() {
        for r in ["started", "stopped", "none", "busy", "gone", "failed"] {
            assert_eq!(
                reply_data(Op::Link, &json!({"result": r})),
                Some(json!({"result": r}))
            );
        }
        for r in ["refused", "sent", "queued", "missing"] {
            assert_eq!(reply_data(Op::Link, &json!({"result": r})), None, "{r}");
        }
    }

    #[test]
    fn link_replies_are_checked_by_action() {
        let ok = |stop, r: &str| link_reply(stop, &json!({"result": r}));
        for r in ["started", "none", "busy", "gone", "failed"] {
            assert_eq!(ok(false, r), Some(json!({"result": r})), "start {r}");
        }
        for r in ["stopped", "none", "gone", "failed"] {
            assert_eq!(ok(true, r), Some(json!({"result": r})), "stop {r}");
        }
        for r in ["stopped", "refused", "sent"] {
            assert_eq!(ok(false, r), None, "start {r}");
        }
        for r in ["started", "busy", "refused", "sent"] {
            assert_eq!(ok(true, r), None, "stop {r}");
        }
    }

    #[test]
    fn manager_replies_are_checked_by_action() {
        let ok = |a, r: &str| manager_reply(a, &json!({"result": r, "x": 1}));
        let start = ManagerAction::Start { resume: true };
        for r in ["starting", "already", "tracking", "no_root"] {
            assert_eq!(ok(start, r), Some(json!({"result": r})), "start {r}");
        }
        for a in [ManagerAction::Stop, ManagerAction::StopAll] {
            for r in ["stopped", "none"] {
                assert_eq!(ok(a, r), Some(json!({"result": r})), "{a:?} {r}");
            }
        }
        // A stop can fail (the pane would not close); stop_all cannot.
        assert_eq!(
            ok(ManagerAction::Stop, "failed"),
            Some(json!({"result": "failed"}))
        );
        assert_eq!(ok(ManagerAction::StopAll, "failed"), None);
        // `off` is the engine's alone; a result of the other action, or any
        // word from another op, is not an answer.
        for r in [
            "off", "stopped", "none", "started", "refused", "sent", "failed",
        ] {
            assert_eq!(ok(start, r), None, "start {r}");
        }
        for a in [ManagerAction::Stop, ManagerAction::StopAll] {
            for r in ["off", "starting", "already", "tracking", "no_root", "gone"] {
                assert_eq!(ok(a, r), None, "{a:?} {r}");
            }
        }
        assert_eq!(manager_reply(start, &json!({})), None);
        // The generic table is the union, and still has no `off`.
        assert_eq!(reply_data(Op::Manager, &json!({"result": "off"})), None);
    }

    #[test]
    fn manager_state_is_rebuilt_field_by_field() {
        let mk = |s: &str, pane: &str, err: &str| {
            json!({"state": s, "pane": pane, "agent": "codex", "error": err,
                   "allowed": true, "cmd": "rm", "path": "C:/x"})
        };
        // `allowed` is the caller's, extras are dropped.
        assert_eq!(
            manager_state(&mk("on", P, ""), false),
            Some(json!({"state":"on","pane":P,"agent":"codex","allowed":false,"error":""}))
        );
        assert_eq!(
            manager_state(&mk("starting", "", ""), true).unwrap()["allowed"],
            json!(true)
        );
        // A pane id only in starting / on, and only a real one.
        assert_eq!(
            manager_state(&mk("on", "nope", ""), true).unwrap()["pane"],
            ""
        );
        assert_eq!(manager_state(&mk("off", P, ""), true).unwrap()["pane"], "");
        assert_eq!(
            manager_state(&mk("failed", P, "tracking"), true).unwrap()["pane"],
            ""
        );
        // `error` only in failed; fixed words only.
        for e in ["tracking", "agent_missing", "workspace_limit", "other"] {
            assert_eq!(
                manager_state(&mk("failed", "", e), true).unwrap()["error"],
                e
            );
        }
        for e in ["C:/secret/path", "boom", ""] {
            assert_eq!(
                manager_state(&mk("failed", "", e), true).unwrap()["error"],
                "other"
            );
        }
        assert_eq!(
            manager_state(&mk("on", P, "tracking"), true).unwrap()["error"],
            ""
        );
        // Unknown state / agent / shape drop the object.
        assert_eq!(manager_state(&mk("paused", "", ""), true), None);
        let mut m = mk("on", P, "");
        m["agent"] = json!("gemini");
        assert_eq!(manager_state(&m, true), None);
        m.as_object_mut().unwrap().remove("agent");
        assert_eq!(manager_state(&m, true), None);
        assert_eq!(manager_state(&json!("on"), true), None);
    }

    #[test]
    fn list_reply_carries_the_manager_only_when_usable() {
        let m = json!({"state":"on","pane":P,"agent":"claude","error":"","allowed":false});
        let r = list_reply(&json!({"panes": [], "manager": m}), true, false).unwrap();
        assert_eq!(r["manager"]["allowed"], json!(true));
        assert_eq!(r["manager"]["pane"], P);
        let r = list_reply(
            &json!({"panes": [], "manager": {"state": "x"}}),
            true,
            false,
        )
        .unwrap();
        assert!(r.get("manager").is_none());
        let r = list_reply(&json!({"panes": []}), true, false).unwrap();
        assert_eq!(r, json!({"panes": []}));
        // An old page's array-less answer is still no answer.
        assert_eq!(list_reply(&json!({"manager": m}), true, false), None);
    }

    #[test]
    fn pane_links_are_rebuilt_field_by_field() {
        let base = json!({"pane":P,"ws":"w","title":"t","kind":"claude","status":"idle","since_ms":0,"queued":0});
        let with = |l: Value| {
            let mut p = base.clone();
            p["links"] = l;
            panes(&json!([p])).unwrap().remove(0).links
        };
        assert_eq!(
            with(json!({"out":2,"active":true,"x":"leak"})),
            Some(PaneLinks {
                out: 2,
                active: true
            })
        );
        assert_eq!(
            with(json!({"out":100000,"active":false})),
            Some(PaneLinks {
                out: 999,
                active: false
            })
        );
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

    /// The phone echoes an option label back and the page's `labelMatches`
    /// (src/remote/remoteModel.ts) accepts it when it is equal to the screen's
    /// or a clipped copy: "first 119 chars + ellipsis" of the screen's own text.
    /// This pins what the desktop produces; a redaction inside the kept text
    /// makes the copy differ from the screen, so it must not be a prefix of it.
    #[test]
    fn clipped_label_is_a_prefix_of_the_screen_label_unless_redacted() {
        let plain = format!(
            "Yes, allow this command for the session {}",
            "and so on ".repeat(12)
        );
        assert_eq!(label("Yes"), "Yes");
        let sent = label(&plain);
        let head = sent.strip_suffix('…').expect("clipped with an ellipsis");
        assert_eq!(head.chars().count(), LABEL_MAX - 1);
        assert!(plain.starts_with(head));

        let secret = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";
        let with_secret = format!("Yes, use {secret} {}", "and so on ".repeat(12));
        let sent = label(&with_secret);
        let head = sent.strip_suffix('…').expect("clipped with an ellipsis");
        assert!(
            !with_secret.starts_with(head),
            "a redacted label no longer matches the screen"
        );
    }

    #[test]
    fn lines_are_clipped_to_2000_and_titles_to_120() {
        let long = "word ".repeat(1000);
        let l = line(&long);
        assert_eq!(l.chars().count(), 2000);
        assert!(l.ends_with('…'));
        assert_eq!(label(&long).chars().count(), 120);
        assert_eq!(line("short"), "short");
        // Multi-byte text is cut on a character, never a byte.
        let ko = "한".repeat(2500);
        assert_eq!(line(&ko).chars().count(), 2000);
    }

    #[test]
    fn secrets_are_redacted_before_they_leave() {
        let key = "sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789ABCDEF";
        let l = line(&format!("export ANTHROPIC_API_KEY={key} done"));
        assert!(!l.contains("abcdefghijklmnop"), "{l}");
        assert!(l.contains("done"));
        let t = label("ghp_abcdefghijklmnopqrstuvwxyz0123456789");
        assert!(!t.contains("abcdefghijklmnop"), "{t}");
        // A secret inside a menu label and a pane title too.
        let d = reply_data(
            Op::Peek,
            &json!({"menu":[{"n":1,"label":format!("use {key}"),"selected":true,"input":false}],
                    "lines":[], "question":[format!("Is {key} ok?")], "status":"waiting"}),
        )
        .unwrap();
        let s = d.to_string();
        assert!(!s.contains("abcdefghijklmnop"), "{s}");
    }

    #[test]
    fn control_characters_never_reach_the_phone() {
        assert_eq!(line("a\x1b[31mred\x07\x00"), "a[31mred");
        assert_eq!(line("a\tb\r\nc"), "a b  c");
    }

    #[test]
    fn format_and_separator_characters_are_dropped() {
        // Every character the brief names, one by one, inside a word.
        let named: Vec<u32> = [
            vec![0x00AD, 0x061C, 0x06DD, 0x070F, 0x180E, 0xFEFF, 0xE0001],
            (0x0600..=0x0605).collect(),
            (0x200B..=0x200F).collect(),
            (0x2028..=0x202E).collect(),
            (0x2060..=0x2064).collect(),
            (0x2066..=0x206F).collect(),
            (0xFFF9..=0xFFFB).collect(),
            (0xE0020..=0xE007F).collect(),
        ]
        .concat();
        for cp in named {
            let c = char::from_u32(cp).unwrap();
            assert_eq!(line(&format!("a{c}b")), "ab", "U+{cp:04X}");
            assert_eq!(label(&format!("a{c}b")), "ab", "U+{cp:04X}");
        }
        // Ordinary text, accents, emoji and Korean are untouched.
        assert_eq!(
            line("café 한글 \u{1F600} naïve"),
            "café 한글 \u{1F600} naïve"
        );
        // A right-to-left override cannot reorder a label.
        assert_eq!(label("Yes\u{202E}oN"), "YesoN");
        // Splitting a key with zero-width characters does not hide it.
        let key = "sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789ABCDEF";
        let split = format!("{}\u{200B}{}", &key[..20], &key[20..]);
        assert!(!line(&split).contains("abcdefghijklmnop"));
    }

    #[test]
    fn prompt_text_loses_controls_but_keeps_tab_and_newline() {
        assert_eq!(clean_prompt("a\x1b[31mb\x07\x00c"), "a[31mbc");
        assert_eq!(clean_prompt("a\r\nb\rc\nd\te"), "a\nb\nc\nd\te");
        assert_eq!(clean_prompt("a\u{9b}31mb\x7f"), "a31mb");
        assert_eq!(clean_prompt("한글 \u{1F600}"), "한글 \u{1F600}");
        assert_eq!(clean_prompt("\r\r\n"), "\n\n");
    }

    #[test]
    fn a_bang_first_is_detected_through_blanks_and_invisibles() {
        assert!(starts_with_bang("!ls"));
        assert!(starts_with_bang("  \t\n !ls"));
        assert!(starts_with_bang("\u{200B}\u{feff}!ls"));
        assert!(starts_with_bang("\u{a0}!ls"));
        assert!(!starts_with_bang("hello !ls"));
        assert!(!starts_with_bang("say !"));
        assert!(!starts_with_bang(""));
        assert!(!starts_with_bang("   "));
    }

    #[test]
    fn huge_input_is_bounded_before_the_regexes_run() {
        let huge = "lorem ipsum ".repeat(400_000);
        assert_eq!(line(&huge).chars().count(), 2000);
    }

    #[test]
    fn pane_list_is_sanitised() {
        let v = json!([
            {"pane":P,"ws":"main","title":"Fix the bug","kind":"claude","status":"waiting",
             "since_ms":1700000000000u64,"queued":2, "extra":"dropped"},
            {"pane":"not-a-uuid","title":"x"},
            {"pane":P,"ws":"w","title":"t","kind":"Evil Kind!","status":"exploding",
             "since_ms":-5,"queued":"many"},
            {"pane":P,"since_ms":1700000000000.0},
            5
        ]);
        let out = panes(&v).unwrap();
        assert_eq!(out.len(), 3);
        assert_eq!(out[0].status, "waiting");
        assert_eq!(out[0].since_ms, 1_700_000_000_000);
        assert_eq!(out[0].queued, 2);
        assert_eq!(out[1].kind, "");
        assert_eq!(out[1].status, "none");
        assert_eq!(out[1].since_ms, 0);
        assert_eq!(out[1].queued, 0);
        assert_eq!(out[2].since_ms, 1_700_000_000_000);
        let ser = serde_json::to_value(&out[0]).unwrap();
        assert!(ser.get("extra").is_none());
        assert_eq!(ser["pane"], P);
        assert!(panes(&json!("x")).is_none());
        assert!(panes(&json!({"panes": 3})).is_none());
        assert_eq!(panes(&json!({"panes": []})).unwrap().len(), 0);
    }

    #[test]
    fn pane_account_is_cleaned_and_color_validated() {
        let long = "work acct ".repeat(60);
        let v = json!([
            {"pane":P,"account":"Work","account_color":"#E5873B"},
            {"pane":P,"account":"Per\u{7}s\u{202e}onal\n","account_color":"red"},
            {"pane":P,"account":long,"account_color":"#12345"},
            {"pane":P,"account":"x","account_color":"#12345g"},
            {"pane":P,"account":"","account_color":"#112233"},
            {"pane":P,"account":5,"account_color":5},
            {"pane":P}
        ]);
        let out = panes(&v).unwrap();
        assert_eq!(out[0].account, "Work");
        assert_eq!(out[0].account_color, "#e5873b");
        assert_eq!(out[1].account, "Personal");
        assert_eq!(out[1].account_color, "");
        assert!((100..=LABEL_MAX).contains(&out[2].account.chars().count()));
        assert_eq!(out[2].account_color, "");
        assert_eq!(out[3].account_color, "");
        assert_eq!(out[4].account, "");
        assert_eq!(out[4].account_color, "");
        assert_eq!(out[5].account, "");
        let ser = serde_json::to_value(&out[6]).unwrap();
        assert!(ser.get("account").is_none());
        assert!(ser.get("account_color").is_none());
        let ser = serde_json::to_value(&out[0]).unwrap();
        assert_eq!(ser["account"], "Work");
        assert_eq!(ser["account_color"], "#e5873b");
    }

    #[test]
    fn pane_count_is_capped() {
        let many: Vec<Value> = (0..500).map(|_| json!({"pane": P})).collect();
        assert_eq!(panes(&Value::Array(many)).unwrap().len(), PANES_MAX);
    }

    #[test]
    fn peek_reply_is_rebuilt_in_protocol_shape() {
        let lines: Vec<String> = (0..300).map(|i| format!("line {i}")).collect();
        let d = reply_data(
            Op::Peek,
            &json!({"lines":lines,
                "menu":[{"n":1,"label":"Yes","selected":true,"input":false},
                        {"n":-1,"label":"bad n"},
                        {"n":2,"label":"No","junk":1}],
                "question":["Allow?"], "blocked":"permission", "status":"waiting",
                "menu_id":"Ab3_-z", "secret_extra":"nope"}),
        )
        .unwrap();
        assert_eq!(d["menu_id"], "Ab3_-z");
        assert_eq!(d["lines"].as_array().unwrap().len(), 200);
        // The newest lines are kept.
        assert_eq!(d["lines"][199], "line 299");
        assert_eq!(d["menu"].as_array().unwrap().len(), 2);
        assert_eq!(d["menu"][1]["selected"], false);
        assert_eq!(d["blocked"], "permission");
        assert_eq!(d["status"], "waiting");
        assert!(d.get("secret_extra").is_none());
        assert!(reply_data(Op::Peek, &json!([1])).is_none());
        let d = reply_data(Op::Peek, &json!({"blocked":"Has Spaces","status":"x"})).unwrap();
        assert_eq!(d["blocked"], Value::Null);
        assert_eq!(d["status"], "none");
        assert_eq!(d["lines"], json!([]));
        // No menu id, or one that is not an id, is the empty string.
        assert_eq!(d["menu_id"], "");
        for bad in [
            json!("has space"),
            json!("x".repeat(33)),
            json!(5),
            json!(null),
        ] {
            let d = reply_data(Op::Peek, &json!({"menu_id": bad})).unwrap();
            assert_eq!(d["menu_id"], "");
        }
    }

    #[test]
    fn chat_text_keeps_newlines_and_tabs_and_drops_the_rest() {
        assert_eq!(chat_text("a\r\nb\rc\nd\te"), "a\nb\nc\nd\te");
        // Controls, escapes, bidi/zero-width, NEL, LS and PS go.
        assert_eq!(
            chat_text("a\u{1b}[31mb\u{0}\u{7}\u{85}c\u{200b}d\u{202e}e\u{2028}f\u{2029}g"),
            "a[31mbcdefg"
        );
        assert_eq!(chat_text("한국어 문장\n- 목록"), "한국어 문장\n- 목록");
        // Redaction runs after cleaning, so a split key is still found.
        let key = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";
        let cut = format!("use gh\u{200b}p_{}", &key[3..]);
        assert!(!chat_text(&cut).contains("abcdefghijklmnop"));
        assert!(!chat_text(&format!("token {key}\nnext")).contains("abcdefghijklmnop"));
        assert!(chat_text(&format!("x {key}\nnext")).ends_with("\nnext"));
    }

    #[test]
    fn chat_text_is_clipped_to_8000_chars_with_an_ellipsis() {
        let long = "word ".repeat(5000);
        let t = chat_text(&long);
        assert_eq!(t.chars().count(), CHAT_TEXT_MAX);
        assert!(t.ends_with('…'));
        let exact = "a ".repeat(4000);
        assert_eq!(chat_text(&exact), exact);
        // A tool line is one line of at most 200 chars.
        let t = chat_tool(&format!("Bash: {}\nsecond", "x ".repeat(300)));
        assert_eq!(t.chars().count(), CHAT_TOOL_MAX);
        assert!(!t.contains('\n'));
        assert_eq!(chat_tool("Bash: a\nb"), "Bash: a b");
    }

    #[test]
    fn chat_text_cleaning_is_idempotent() {
        let key = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";
        for s in [
            format!("password: hunter2 {key}\n```rust\nfn main() {{}}\n```\n| a | b |"),
            "plain".repeat(3000),
            "word ".repeat(5000),
        ] {
            let once = chat_text(&s);
            assert_eq!(chat_text(&once), once);
        }
    }

    fn chat_item(id: &str, role: &str, text: &str) -> Value {
        json!({"id": id, "role": role, "text": text, "ts_ms": 5})
    }

    fn pic(id: &str, ty: &str, size: u64) -> Value {
        json!({"id": id, "type": ty, "size": size, "extra": 1})
    }

    #[test]
    fn chat_item_pictures_are_checked_and_rebuilt() {
        let base = |images: Value| {
            let mut it = chat_item("5.0", "user", "look");
            it["images"] = images;
            json!({"conv": "c", "agent": "claude", "items": [it], "start": 0, "end": 9,
                   "older": false, "newer": false})
        };
        let ok = reply_data(
            Op::Chat,
            &base(json!([
                pic("5.100", "image/png", 10),
                pic("5.101", "image/webp", 8_388_608)
            ])),
        )
        .unwrap();
        assert_eq!(
            ok["items"][0]["images"],
            json!([{"id":"5.100","type":"image/png","size":10},
                   {"id":"5.101","type":"image/webp","size":8_388_608}]),
            "rebuilt, `extra` dropped"
        );
        // No field when there are none (an empty list is not sent either).
        let none = reply_data(Op::Chat, &base(json!([]))).unwrap();
        assert!(none["items"][0].get("images").is_none());
        let bad = |v: Value| assert!(reply_data(Op::Chat, &base(v)).is_none());
        bad(json!([pic("5.100", "image/svg+xml", 10)]));
        bad(json!([pic("5.100", "image/PNG", 10)]));
        bad(json!([pic("5.100", "image/png", 0)]));
        bad(json!([pic("5.100", "image/png", 8_388_609)]));
        bad(json!([pic("5.100", "image/png", u64::MAX)]));
        bad(json!([pic("a.100", "image/png", 10)]));
        bad(json!([pic("", "image/png", 10)]));
        bad(json!([pic(&"1".repeat(41), "image/png", 10)]));
        bad(json!([json!({"id":"5.100","type":"image/png"})]));
        bad(json!([
            json!({"id":"5.100","type":"image/png","size":"10"})
        ]));
        bad(json!(["5.100"]));
        bad(json!("5.100"));
        bad(json!({"id":"5.100"}));
        // At most eight an item, ids unique across the reply.
        let nine: Vec<Value> = (0..9)
            .map(|i| pic(&format!("5.{}", 100 + i), "image/png", 10))
            .collect();
        bad(json!(nine));
        let eight: Vec<Value> = (0..8)
            .map(|i| pic(&format!("5.{}", 100 + i), "image/png", 10))
            .collect();
        assert!(reply_data(Op::Chat, &base(json!(eight))).is_some());
        bad(json!([
            pic("5.100", "image/png", 10),
            pic("5.100", "image/png", 11)
        ]));
        // A tool item may have an empty text and pictures.
        let mut it = chat_item("6.0", "tool", "");
        it["images"] = json!([pic("6.100", "image/gif", 3)]);
        let r = json!({"conv": "c", "agent": "codex", "items": [it], "start": 0, "end": 1,
                       "older": false, "newer": false});
        assert!(reply_data(Op::Chat, &r).is_some());
    }

    #[test]
    fn a_repeated_item_id_or_a_picture_reusing_one_is_not_a_reply() {
        let reply = |items: Value| {
            json!({"conv": "c", "agent": "claude", "items": items, "start": 0, "end": 9,
                   "older": false, "newer": false})
        };
        let ok = reply(json!([
            chat_item("1.0", "user", "a"),
            chat_item("2.0", "user", "b")
        ]));
        assert!(reply_data(Op::Chat, &ok).is_some());
        let dup = reply(json!([
            chat_item("1.0", "user", "a"),
            chat_item("1.0", "assistant", "b")
        ]));
        assert!(reply_data(Op::Chat, &dup).is_none(), "duplicate item id");
        let mut first = chat_item("1.0", "user", "a");
        first["images"] = json!([pic("1.0", "image/png", 10)]);
        assert!(
            reply_data(Op::Chat, &reply(json!([first]))).is_none(),
            "picture id = item id"
        );
    }

    const K96: usize = 98_304;

    /// `len` bytes that start like a PNG (so part 0 passes its signature check).
    fn part_data(len: usize) -> String {
        let mut bytes = vec![0x11u8; len];
        let sig = [0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];
        let n = len.min(8);
        bytes[..n].copy_from_slice(&sig[..n]);
        super::super::keys::b64u(&bytes)
    }

    fn image_part(size: u64, part: u64, parts: u64, len: usize) -> Value {
        json!({"conv": "c", "id": "5.100", "type": "image/png", "size": size, "part": part,
               "parts": parts, "data": part_data(len), "extra": 1})
    }

    #[test]
    fn image_reply_is_rebuilt_and_its_part_arithmetic_checked() {
        let size = 2 * K96 as u64 + 1000;
        let first = reply_data(Op::Image, &image_part(size, 0, 3, K96)).unwrap();
        assert!(first.get("extra").is_none());
        assert_eq!(
            (
                first["part"].clone(),
                first["parts"].clone(),
                first["size"].clone()
            ),
            (json!(0), json!(3), json!(size))
        );
        assert_eq!(
            (
                first["type"].clone(),
                first["conv"].clone(),
                first["id"].clone()
            ),
            (json!("image/png"), json!("c"), json!("5.100"))
        );
        // Middle and last parts: exactly 96 KiB, then the remainder.
        assert!(reply_data(Op::Image, &image_part(size, 1, 3, K96)).is_some());
        assert!(reply_data(Op::Image, &image_part(size, 2, 3, 1000)).is_some());
        assert!(reply_data(Op::Image, &image_part(size, 1, 3, K96 - 1)).is_none());
        assert!(reply_data(Op::Image, &image_part(size, 2, 3, 999)).is_none());
        assert!(reply_data(Op::Image, &image_part(size, 2, 3, 1001)).is_none());
        assert!(reply_data(Op::Image, &image_part(size, 2, 3, K96)).is_none());
        assert!(
            reply_data(Op::Image, &image_part(size, 0, 3, K96 + 1)).is_none(),
            "more than 96 KiB"
        );
        // A single small part.
        assert!(reply_data(Op::Image, &image_part(500, 0, 1, 500)).is_some());
        assert!(reply_data(Op::Image, &image_part(8, 0, 1, 8)).is_some());
        // Counts that do not agree with the size, or are out of range.
        assert!(
            reply_data(Op::Image, &image_part(size, 3, 3, 1000)).is_none(),
            "part < parts"
        );
        assert!(reply_data(Op::Image, &image_part(size, 0, 2, K96)).is_none());
        assert!(reply_data(Op::Image, &image_part(size, 0, 4, K96)).is_none());
        assert!(
            reply_data(Op::Image, &image_part(0, 0, 0, 0)).is_none(),
            "zero bytes"
        );
        assert!(
            reply_data(Op::Image, &image_part(8_388_609, 0, 86, K96)).is_none(),
            "over 8 MiB"
        );
        let max = 8_388_608u64;
        assert!(reply_data(Op::Image, &image_part(max, 85, 86, max as usize - 85 * K96)).is_some());
        assert!(reply_data(Op::Image, &image_part(max, 0, 86, K96)).is_some());
        assert!(reply_data(Op::Image, &image_part(max, 0, 257, K96)).is_none());
        assert!(reply_data(Op::Image, &image_part(size, 256, 3, K96)).is_none());
        assert!(reply_data(Op::Image, &image_part(size, u64::MAX, 3, K96)).is_none());
    }

    #[test]
    fn image_reply_fields_are_validated() {
        let ok = image_part(500, 0, 1, 500);
        let with = |f: &dyn Fn(&mut Value)| {
            let mut v = ok.clone();
            f(&mut v);
            reply_data(Op::Image, &v)
        };
        assert!(with(&|_| {}).is_some());
        assert!(with(&|v| v["conv"] = json!("a b")).is_none());
        assert!(with(&|v| v["conv"] = json!("")).is_none());
        assert!(with(&|v| v["id"] = json!("a.1")).is_none());
        assert!(with(&|v| v["id"] = json!("1".repeat(41))).is_none());
        assert!(with(&|v| v["type"] = json!("image/svg+xml")).is_none());
        assert!(
            with(&|v| v["type"] = json!("image/jpeg")).is_none(),
            "part 0 is a PNG, not a JPEG"
        );
        assert!(with(&|v| v["size"] = json!("500")).is_none());
        assert!(with(&|v| v["part"] = json!(-1)).is_none());
        assert!(with(&|v| v["data"] = json!(7)).is_none());
        assert!(
            with(&|v| v["data"] = json!("AAAA=")).is_none(),
            "no padding in base64url"
        );
        assert!(
            with(&|v| v["data"] = json!("+/+/")).is_none(),
            "base64url, not base64"
        );
        assert!(with(&|v| v["data"] = json!("!!!!")).is_none());
        assert!(with(&|v| v["data"] = json!("")).is_none());
        for k in ["conv", "id", "type", "size", "part", "parts", "data"] {
            assert!(
                with(&|v| {
                    v.as_object_mut().unwrap().remove(k);
                })
                .is_none(),
                "{k}"
            );
        }
        // Data that is not a picture at all (part 0 must start with the type).
        let mut text = ok.clone();
        text["data"] = json!(super::super::keys::b64u(&[b'x'; 500]));
        assert!(reply_data(Op::Image, &text).is_none());
    }

    #[test]
    fn gone_is_the_only_result_an_image_may_carry() {
        assert_eq!(
            reply_data(Op::Image, &json!({"result": "gone"})),
            Some(json!({"result": "gone"}))
        );
        assert!(reply_data(Op::Image, &json!({"result": "sent"})).is_none());
        assert!(reply_data(Op::Image, &json!({"result": 1})).is_none());
        assert!(reply_data(Op::Image, &json!(null)).is_none());
        assert!(reply_data(Op::Image, &json!([])).is_none());
        assert!(reply_data(Op::Image, &json!({})).is_none());
    }

    #[test]
    fn chat_reply_is_rebuilt_field_by_field() {
        let good = json!({
            "conv": "abc_-1", "agent": "claude", "extra": 1,
            "items": [chat_item("0.0", "user", "a\nb"), chat_item("12.1", "tool", "Bash: ls")],
            "start": 0, "end": 40, "older": false, "newer": true,
        });
        let d = reply_data(Op::Chat, &good).unwrap();
        assert!(d.get("extra").is_none());
        assert_eq!(d["items"][0]["text"], "a\nb");
        assert_eq!(d["items"][1]["role"], "tool");
        assert_eq!(
            (d["start"].clone(), d["end"].clone()),
            (json!(0), json!(40))
        );
        assert_eq!(d["newer"], true);
        // Nothing to show.
        assert_eq!(
            reply_data(Op::Chat, &json!({"conv": "", "items": [1]})),
            Some(json!({"conv": ""}))
        );
        let with = |f: &dyn Fn(&mut Value)| {
            let mut v = good.clone();
            f(&mut v);
            reply_data(Op::Chat, &v)
        };
        assert!(with(&|v| v["conv"] = json!("a b")).is_none());
        assert!(with(&|v| v["agent"] = json!("gemini")).is_none());
        assert_eq!(
            with(&|v| v["agent"] = json!("agy")).unwrap()["agent"],
            "agy"
        );
        assert!(with(&|v| v["items"][0]["role"] = json!("system")).is_none());
        assert!(with(&|v| v["items"][0]["id"] = json!("a.b")).is_none());
        assert!(with(&|v| v["items"][0]["id"] = json!("1".repeat(41))).is_none());
        assert!(with(&|v| v["start"] = json!(1u64 << 53)).is_none());
        assert!(with(&|v| v["older"] = json!("no")).is_none());
        assert!(with(&|v| v["items"] = json!([1])).is_none());
        // More than 40 items, or more than 64 KiB of text, is not a reply.
        let many: Vec<Value> = (0..41)
            .map(|i| chat_item(&i.to_string(), "user", "x"))
            .collect();
        assert!(with(&|v| v["items"] = json!(many)).is_none());
        let big: Vec<Value> = (0..9)
            .map(|i| chat_item(&i.to_string(), "user", &"x ".repeat(4000)))
            .collect();
        assert!(with(&|v| v["items"] = json!(big)).is_none());
        // A text the reader should have cleaned is cleaned again.
        let d = with(&|v| v["items"][0]["text"] = json!("x\u{1b}y")).unwrap();
        assert_eq!(d["items"][0]["text"], "xy");
    }

    #[test]
    fn a_secret_straddling_a_pre_cut_is_never_emitted_as_a_fragment() {
        // AWS-secret shaped: 40 chars of base64 with mixed case, digits, `/`.
        let token = "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY";
        assert_eq!(token.len(), 40);
        // Whole inside the input: redacted by the pattern itself.
        let t = chat_text(&format!("key {token} end"));
        assert!(!t.contains(&token[..12]), "{t:?}");
        // Cleaning comes first: control characters in front of a secret cannot
        // move the cut across it (they are gone before anything is counted).
        let pw = "Pw!#".repeat(500);
        let url = |pad: &str| format!("{pad}https://bob:{pw}@example.com tail");
        let t = chat_text(&url(&"\u{1b}".repeat(31_000)));
        assert!(!t.contains("Pw!#Pw!#"), "{t:?}");
        let t = chat_tool_line("Bash", &url(&"\u{7}".repeat(3_000)));
        assert!(!t.contains("Pw!#Pw!#"), "{t:?}");
        // A real straddle: 20 chars of the token before the cut, no newline.
        let pad = "ab ".repeat(TEXT_PRECUT / 3 - 6);
        assert_eq!(pad.chars().count(), TEXT_PRECUT - 20);
        let t = chat_text(&format!("{pad}{token} and more"));
        assert!(!t.contains(&token[..12]), "{t:?}");
        assert!(t.ends_with('…'), "{t:?}");
        // Userinfo whose `@` is past the cut, and a quoted value whose closing
        // quote is: patterns that need a closer are shown one.
        let t = chat_text(&format!(
            "https://bob:{}@example.com",
            "Pw!#".repeat(10_000)
        ));
        assert!(!t.contains("Pw!#Pw!#"), "{t:?}");
        let secret = "Zq7 Xk9 ".repeat(5_000);
        let t = chat_text(&format!("password = \"{secret}\" tail"));
        assert!(!t.contains("Zq7 Xk9 Zq7"), "{t:?}");
        // The redactor itself catches them (the tail drop is a second line).
        let r = redact_cut(&format!("password = \"{secret}"));
        assert!(
            !r.contains("Zq7 Xk9 Zq7") && r.contains("[REDACTED]"),
            "{r:?}"
        );
        let r = redact_cut(&format!("see https://bob:{}", "Pw!#".repeat(500)));
        assert!(!r.contains("Pw!#Pw!#") && r.contains("[REDACTED]"), "{r:?}");
        // Tool field cut inside a 3000-char quoted value (it shows its start).
        let secret = "Zq7 Xk9 ".repeat(500);
        let t = chat_tool_line("Bash", &format!("export API_PASSWORD=\"{secret}\" tail"));
        assert!(!t.contains("Zq7 Xk9 Zq7"), "{t:?}");
        assert!(t.starts_with("Bash"), "{t:?}");
        // Cut away from its closing quote (secret longer than the cut).
        let secret = "Zq7 Xk9 ".repeat(1_000);
        let t = chat_tool_line("Bash", &format!("export API_PASSWORD=\"{secret}\" tail"));
        assert!(!t.contains("Zq7 Xk9 Zq7"), "{t:?}");
        // The tool's name is cleaned and redacted too.
        let t = chat_tool_line(&format!("A\u{1b}\nB {token}"), "x");
        assert!(
            !t.contains(&token[..12]) && !t.contains('\n') && t.starts_with("A B "),
            "{t:?}"
        );
        let t = chat_tool_line(&format!("{} {token}", "n".repeat(90)), "x");
        assert!(!t.contains(&token[..12]), "{t:?}");
        // Cut at a newline: the partial last line is dropped, whole lines stay.
        let lines = "a line of text\n".repeat(3_000);
        let t = chat_text(&lines);
        assert!(
            t.ends_with('…') && t.starts_with("a line of text\n"),
            "{t:?}"
        );
        // Tool input over the cut is cut and says so.
        let t = chat_tool_line("Bash", &"y ".repeat(5_000));
        assert!(t.ends_with('…'), "{t:?}");
        // A field that fits is shown whole (and redacted when it is a secret).
        assert_eq!(chat_tool_line("Read", "/w/a.rs"), "Read: /w/a.rs");
        assert_eq!(chat_tool_line("Mystery", ""), "Mystery");
        let t = chat_tool_line("Bash", &format!("export K={token}"));
        assert!(!t.contains(&token[..12]), "{t:?}");
        // A long summary is cut to one line of 200 with an ellipsis.
        let t = chat_tool_line("Bash", &"x ".repeat(1000));
        assert_eq!(t.chars().count(), CHAT_TOOL_MAX);
        assert!(t.ends_with('…'));
    }

    /// A small deterministic generator.
    struct Lcg(u64);
    impl Lcg {
        fn next(&mut self) -> u64 {
            self.0 = self
                .0
                .wrapping_mul(6364136223846793005)
                .wrapping_add(1442695040888963407);
            self.0 >> 33
        }
        fn below(&mut self, n: u64) -> u64 {
            self.next() % n
        }
    }

    const TRIGGERS: [&str; 9] = [
        "password:",
        "password: ",
        "--token ",
        "API_KEY=",
        "Cookie: ",
        "secret=",
        "Authorization: Bearer ",
        "pass=",
        "https://bob:",
    ];

    /// Text built from words, newlines and trigger words, with a trigger put so
    /// that it ends right where the 8000-char clip (or a cut) will put its `…`.
    fn generated(g: &mut Lcg) -> String {
        let words = [
            "ab ",
            "foo ",
            "x\n",
            "한국어 ",
            "tab\t",
            "```\n",
            "- item\n",
            "ok. ",
        ];
        let target = [7_998usize, 7_999, 32_000, 31_990, 100, 20_000][g.below(6) as usize];
        let mut s = String::new();
        while s.chars().count() < target.saturating_sub(12) {
            s.push_str(words[g.below(words.len() as u64) as usize]);
        }
        if g.below(4) != 0 {
            let t = TRIGGERS[g.below(TRIGGERS.len() as u64) as usize];
            let keep = target.saturating_sub(t.chars().count());
            s = s.chars().take(keep).collect::<String>();
            s.push_str(t);
        }
        let extra = [0usize, 5, 50, 5_000, 12_000][g.below(5) as usize];
        for _ in 0..extra / 3 {
            s.push_str(["ab ", "x\n", "q "][g.below(3) as usize]);
        }
        s
    }

    #[test]
    fn chat_text_and_tool_lines_are_idempotent_and_bounded() {
        let mut g = Lcg(7);
        for i in 0..400 {
            let s = generated(&mut g);
            let t = chat_text(&s);
            assert_eq!(chat_text(&t), t, "case {i}");
            assert!(t.chars().count() <= CHAT_TEXT_MAX, "case {i}");
            // What `reply_data` does to an item changes nothing.
            let item = json!({"id": "0.0", "role": "assistant", "text": t, "ts_ms": 0});
            let reply = json!({"conv": "c", "agent": "claude", "items": [item],
                               "start": 0, "end": 1, "older": false, "newer": false});
            assert_eq!(reply_data(Op::Chat, &reply).unwrap()["items"][0]["text"], t);
            let name = ["Bash", "Read", "mcp__x__y"][g.below(3) as usize];
            let l = chat_tool_line(name, &s);
            assert_eq!(chat_tool(&l), l, "case {i}");
            assert!(l.chars().count() <= CHAT_TOOL_MAX, "case {i}");
        }
    }

    #[test]
    fn a_cut_right_after_a_trigger_word_stays_stable() {
        for t in TRIGGERS {
            // The ellipsis of the clip lands right after the trigger word.
            let keep = CHAT_TEXT_MAX - 1 - t.chars().count();
            let s = format!(
                "{}{t}{}",
                &"ab ".repeat(keep / 3 + 1)[..keep],
                "z ".repeat(9_000)
            );
            let out = chat_text(&s);
            assert_eq!(chat_text(&out), out, "{t:?}");
            // And on the pre-cut path: a long text whose last line ends there.
            let s = format!("{}{t}\n{}", "ab ".repeat(11_000), "q ".repeat(10_000));
            let out = chat_text(&s);
            assert_eq!(chat_text(&out), out, "{t:?}");
            let tool = chat_tool_line("Bash", &format!("{}{t}", "ab ".repeat(100)));
            assert_eq!(chat_tool(&tool), tool, "{t:?}");
        }
    }

    #[test]
    fn a_long_tool_name_is_cleaned_capped_and_redacted() {
        let key = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";
        let name = format!("{}\u{1b}\n{key}", "n".repeat(TOOL_NAME_MAX - 10));
        let t = chat_tool_line(&name, "x");
        assert!(!t.contains("abcdefghij"), "{t:?}");
        assert!(t.chars().count() <= CHAT_TOOL_MAX);
        let t = chat_tool_line(&"m".repeat(5_000), "x");
        assert!(
            t.chars().count() <= CHAT_TOOL_MAX && t.ends_with(": x"),
            "{t:?}"
        );
    }

    #[test]
    fn the_page_can_never_answer_refused() {
        // `refused` is the desktop's own answer to a `!` prompt.
        assert_eq!(reply_data(Op::Prompt, &json!({"result":"refused"})), None);
        assert_eq!(reply_data(Op::Answer, &json!({"result":"refused"})), None);
    }

    #[test]
    fn results_are_matched_per_op() {
        let ok = |op, r: &str| reply_data(op, &json!({"result": r}));
        assert_eq!(ok(Op::Answer, "stale"), Some(json!({"result":"stale"})));
        assert_eq!(ok(Op::Answer, "queued"), None);
        assert_eq!(ok(Op::Interrupt, "sent"), Some(json!({"result":"sent"})));
        assert_eq!(ok(Op::Interrupt, "stale"), None);
        assert_eq!(ok(Op::Prompt, "waiting"), Some(json!({"result":"waiting"})));
        assert_eq!(ok(Op::Prompt, "stale"), None);
        assert_eq!(reply_data(Op::Prompt, &json!({})), None);
        assert_eq!(reply_data(Op::Prompt, &json!({"result": 3})), None);
        assert_eq!(reply_data(Op::List, &json!({})), None);
        assert!(reply_data(Op::List, &json!({"panes": []})).is_some());
    }

    #[test]
    fn upload_replies_are_rebuilt_and_bounded() {
        let ok = |v: Value| reply_data(Op::Upload, &v);
        assert_eq!(
            ok(json!({"result":"more","next":3,"x":1})),
            Some(json!({"result":"more","next":3}))
        );
        assert!(ok(json!({"result":"more","next":256})).is_some());
        assert_eq!(ok(json!({"result":"more","next":257})), None);
        assert_eq!(ok(json!({"result":"more"})), None);
        assert_eq!(ok(json!({"result":"more","next":-1})), None);
        assert_eq!(
            ok(json!({"result":"done","type":"image/png","width":4,"height":3,"p":"/x"})),
            Some(json!({"result":"done","type":"image/png","width":4,"height":3}))
        );
        assert!(ok(json!({"result":"done","type":"image/jpeg","width":1,"height":1})).is_some());
        for bad in [
            json!({"result":"done","type":"image/gif","width":4,"height":3}),
            json!({"result":"done","type":"image/png","width":0,"height":3}),
            json!({"result":"done","type":"image/png","width":4}),
            json!({"result":"done","width":4,"height":3}),
            json!({"result":"sent"}),
            json!({"result":"missing"}),
            json!({}),
            json!("done"),
        ] {
            assert_eq!(ok(bad.clone()), None, "{bad}");
        }
        for r in ["off", "full", "invalid", "gone"] {
            assert_eq!(ok(json!({"result": r})), Some(json!({"result": r})));
        }
    }

    #[test]
    fn file_reply_rebuilt_field_by_field() {
        let ok = |v: Value| reply_data(Op::File, &v);
        assert_eq!(
            ok(json!({"result":"more","next":3,"x":1})),
            Some(json!({"result":"more","next":3}))
        );
        assert!(ok(json!({"result":"more","next":2134})).is_some());
        assert_eq!(ok(json!({"result":"more","next":2135})), None);
        assert_eq!(ok(json!({"result":"more"})), None);
        assert_eq!(
            ok(json!({"result":"done","name":"clip.mp4","size":1234,"p":"/x"})),
            Some(json!({"result":"done","name":"clip.mp4","size":1234}))
        );
        for bad in [
            json!({"result":"done","name":"","size":5}),
            json!({"result":"done","name":"a","size":0}),
            json!({"result":"done","name":"a","size":209_715_201u64}),
            json!({"result":"done","size":5}),
            json!({"result":"sent"}),
            json!({"result":"missing"}),
            json!({}),
        ] {
            assert_eq!(ok(bad.clone()), None, "{bad}");
        }
        let long = ok(json!({"result":"done","name":"x".repeat(500),"size":5})).unwrap();
        assert!(long["name"].as_str().unwrap().chars().count() <= LABEL_MAX);
        for r in ["off", "full", "invalid", "gone", "refused"] {
            assert_eq!(ok(json!({"result": r})), Some(json!({"result": r})));
        }
    }

    #[test]
    fn the_page_can_never_answer_missing_or_refused_to_a_prompt() {
        assert_eq!(reply_data(Op::Prompt, &json!({"result":"missing"})), None);
        assert_eq!(reply_data(Op::Prompt, &json!({"result":"refused"})), None);
        assert!(reply_data(Op::Prompt, &json!({"result":"waiting"})).is_some());
    }

    fn sample_replies() -> Vec<(Op, Value)> {
        vec![
            (
                Op::Models,
                json!({"agent":"claude","turn":"1048576",
                "current":{"id":"opus","label":"Opus 5.5","effort":"medium","source":"conversation"},
                "models":[{"id":"opus","label":"Opus 5.5","efforts":["low","medium","high"],
                           "default_effort":"medium"},
                          {"id":"claude-opus-4-1","label":"Opus 4.1","efforts":[],
                           "default_effort":"","older":true}]}),
            ),
            (
                Op::Models,
                json!({"agent":"agy","turn":"","current":null,"models":[]}),
            ),
            (Op::SetModel, json!({"result":"linked"})),
            (
                Op::Subagents,
                json!({"agents":[{"id":"a1b2c3","name":"Explore",
                "task":"Find the config loader","model":"Haiku 5.5","status":"working",
                "started_ms":1797946278267u64,"ended_ms":0}]}),
            ),
            (Op::Interrupt, json!({"result":"sent","restored":true})),
        ]
    }

    #[test]
    fn the_contract_sample_replies_pass_unchanged() {
        for (op, data) in sample_replies() {
            assert_eq!(reply_data(op, &data), Some(data));
        }
        let commands = json!({"commands":[
            {"name":"/model","args":"[model]","desc":"모델 바꾸기","source":"builtin","screen":"bare"},
            {"name":"/clear","aliases":["/reset"],"args":"","desc":"대화 비우기","source":"builtin"},
            {"name":"/deploy","args":"","desc":"Ship it","source":"user"}],"more":false});
        assert_eq!(commands_reply(&commands, false), Some(commands));
        let peek = json!({"lines":[],"menu":[],"menu_id":"","question":[],"blocked":null,
            "status":"idle","dialog":["Do you trust this folder?","> Yes","  No"]});
        assert_eq!(reply_data(Op::Peek, &peek), Some(peek));
    }

    #[test]
    fn peek_detail_and_dialog_are_bounded_and_the_dialog_needs_no_menu() {
        let data = json!({"menu":[{"n":1,"label":"Yes","detail":"x ".repeat(400)}],
                          "dialog":["a"]});
        let out = reply_data(Op::Peek, &data).unwrap();
        assert_eq!(
            out["menu"][0]["detail"].as_str().unwrap().chars().count(),
            300
        );
        assert!(out.get("dialog").is_none());
        let rows: Vec<String> = (0..30).map(|i| format!("row {i}")).collect();
        let out = reply_data(Op::Peek, &json!({ "dialog": rows })).unwrap();
        let dialog = out["dialog"].as_array().unwrap();
        assert_eq!((dialog.len(), &dialog[13]), (14, &json!("row 29")));
    }

    #[test]
    fn chat_plans_and_to_dos_are_rebuilt_on_tool_items_only() {
        let item = |id: &str, role: &str| {
            json!({"id": id, "role": role, "text": "t", "ts_ms": 0,
                   "plan": "# Plan\n\n- Add a comment",
                   "todos": [{"text": "Read the file", "status": "completed"},
                             {"text": "x", "status": "later"}]})
        };
        let data = json!({"conv": "c", "agent": "claude", "start": 0, "end": 9,
            "older": false, "newer": false,
            "items": [item("0.0", "tool"), item("0.1", "assistant")]});
        let out = reply_data(Op::Chat, &data).unwrap();
        assert_eq!(out["items"][0]["plan"], "# Plan\n\n- Add a comment");
        assert_eq!(
            out["items"][0]["todos"],
            json!([{"text": "Read the file", "status": "completed"}])
        );
        assert!(out["items"][1].get("plan").is_none());
        assert!(out["items"][1].get("todos").is_none());
        // They count toward the page budget.
        let big = json!({"id": "0.0", "role": "tool", "text": "t", "plan": "p ".repeat(4000)});
        let items: Vec<Value> = (0..12)
            .map(|i| {
                let mut v = big.clone();
                v["id"] = json!(format!("0.{i}"));
                v
            })
            .collect();
        let data = json!({"conv": "c", "agent": "claude", "start": 0, "end": 9,
            "older": false, "newer": false, "items": items});
        assert_eq!(reply_data(Op::Chat, &data), None);
        assert!(chat_todo(&"w ".repeat(500)).chars().count() <= TODO_MAX);
    }

    #[test]
    fn terminals_and_start_are_rebuilt_and_dropped_while_off() {
        let data = json!({"panes": [],
            "terminals": [{"pane": P, "ws": "ymux", "title": "PowerShell 7", "free": true, "cwd": "/x"},
                          {"pane": "nope", "ws": "", "title": "", "free": true}],
            "start": ["agy", "claude", "rm"]});
        assert_eq!(
            list_reply(&data, false, true),
            Some(json!({"panes": [],
                "terminals": [{"pane": P, "ws": "ymux", "title": "PowerShell 7", "free": true}],
                "start": ["claude", "agy"]}))
        );
        assert_eq!(list_reply(&data, false, false), Some(json!({"panes": []})));
        assert_eq!(reply_data(Op::StartAgent, &json!({"result": "off"})), None);
    }

    #[test]
    fn a_secret_cut_by_the_producer_leaves_no_fragment() {
        // `cut` chars exactly, ending in the front of a key; a long digest
        // earlier shrinks under redaction and pulls the end into view.
        let at = |cut: usize| {
            let head = "a1".repeat((cut.saturating_sub(30)) / 2);
            let pad = "w ".repeat((cut - head.len() - 8) / 2);
            let s = format!("{head} {pad}");
            let s: String = s.chars().take(cut - 7).collect();
            format!("{s}sk-ant-")
        };
        for cut in [SUB_NAME_CUT, COMMAND_ARGS_CUT, COMMAND_DESC_CUT] {
            assert_eq!(at(cut).chars().count(), cut);
            assert!(!cut_label(&at(cut), cut).contains("sk-"), "{cut}");
        }
        let sub = json!({"agents":[{"id":"a","status":"done",
            "name": at(60), "task": at(200), "model": at(80)}]});
        let cmd = json!({"commands":[{"name":"/x","source":"user",
            "args": at(80), "desc": at(200)}]});
        for out in [
            reply_data(Op::Subagents, &sub).unwrap(),
            commands_reply(&cmd, false).unwrap(),
        ] {
            assert!(!out.to_string().contains("sk-"), "{out}");
        }
    }

    #[test]
    fn commands_are_capped_and_a_redacted_name_is_dropped() {
        let one = |i: usize| {
            json!({"name": format!("/c{i}"), "args": "", "desc": "d ".repeat(60),
                   "source": "user"})
        };
        let list: Vec<Value> = (0..900).map(one).collect();
        let out = commands_reply(&json!({ "commands": list }), false).unwrap();
        assert_eq!(out["more"], true);
        assert!(out["commands"].to_string().len() <= COMMANDS_BYTES);
        let short: Vec<Value> = (0..600)
            .map(|i| json!({"name": format!("/c{i}"), "source": "builtin"}))
            .collect();
        let out = commands_reply(&json!({ "commands": short }), false).unwrap();
        assert!(out["commands"].as_array().unwrap().len() <= COMMANDS_MAX);
        assert_eq!(out["more"], true);

        let data = json!({"commands":[
            {"name":"/sk-ant-abcdefgh12345678","source":"user"},
            {"name":"/a\nb","source":"user"},
            {"name":"/ok","source":"elsewhere"},
            {"name":"/kept","source":"skill","screen":"no","extra":1,
             "aliases":["/sk-ant-abcdefgh12345678"]}]});
        assert_eq!(
            commands_reply(&data, false).unwrap()["commands"],
            json!([{"name":"/kept","args":"","desc":"","source":"skill"}])
        );
    }

    #[test]
    fn unknown_values_drop_the_item_and_bad_ids_are_not_rewritten() {
        let data = json!({"agent":"claude","turn":"x".repeat(65),
            "current":{"id":"opus","source":"guess"},
            "models":[{"id":"bad id"},{"id":"ok","efforts":["High","low"],"default_effort":"X"}]});
        assert_eq!(
            reply_data(Op::Models, &data),
            Some(json!({"agent":"claude","turn":"","current":null,"models":[
                {"id":"ok","label":"","efforts":["low"],"default_effort":""}]}))
        );
        let data = json!({"agents":[{"id":"../a","status":"done"},{"id":"b","status":"asleep"}]});
        assert_eq!(reply_data(Op::Subagents, &data), Some(json!({"agents":[]})));
        assert_eq!(reply_data(Op::SetModel, &json!({"result":"off"})), None);
        assert_eq!(
            reply_data(Op::Interrupt, &json!({"result":"gone","restored":true})),
            Some(json!({"result":"gone"}))
        );
    }

    #[test]
    fn a_system_reply_of_the_contract_passes_unchanged() {
        let data = json!({"ready": true, "at_ms": 1797946278267u64, "cpu": 12.5,
            "ram": {"used_mb": 8192, "total_mb": 16384},
            "gpus": [{"name": "RTX 4090", "used": 75.0}],
            "disks": [{"name": "C:", "used_gb": 250.5, "total_gb": 500.0}],
            "net": {"up": 1024, "down": 2048}});
        assert_eq!(reply_data(Op::System, &data), Some(data));
        // No folder above the mount point leaves.
        for (mount, leaf) in [("C:\\", "C:"), ("C:\\Users\\kim\\data", "data"), ("/", "/")] {
            assert_eq!(mount_leaf(mount), leaf);
        }
        assert_eq!(
            reply_data(Op::System, &json!({"ready": false, "cpu": 1})),
            Some(json!({"ready": false}))
        );
    }

    #[test]
    fn a_system_reply_is_rebuilt_clamped_and_capped() {
        let gpu = json!({"name": "G\u{202e}PU\n", "used": 250, "serial": "x"});
        let disk = json!({"name": "disk ".repeat(100), "used_gb": 1.26, "total_gb": 2});
        let mut gpus = vec![json!({"name": "nan", "used": null})];
        gpus.resize(20, gpu);
        let out = reply_data(
            Op::System,
            &json!({"ready": true, "host": "pc", "cpu": -3, "ram": {"used_mb": -1, "free": 9},
                    "gpus": gpus, "disks": vec![disk; 20], "net": {}}),
        )
        .unwrap();
        assert_eq!(out.as_object().unwrap().len(), 7);
        assert_eq!(out["cpu"], json!(0.0));
        assert_eq!(out["ram"], json!({"used_mb": 0, "total_mb": 0}));
        assert_eq!(out["gpus"].as_array().unwrap().len(), 8);
        assert_eq!(out["gpus"][0], json!({"name": "GPU", "used": 100.0}));
        assert_eq!(out["disks"].as_array().unwrap().len(), 16);
        assert_eq!(out["disks"][0]["used_gb"], json!(1.3));
        assert_eq!(
            out["disks"][0]["name"].as_str().unwrap().chars().count(),
            LABEL_MAX
        );
        // A figure that is missing or no number is not invented.
        for cpu in [json!(null), json!("5")] {
            let bad = json!({"ready": true, "cpu": cpu, "ram": {}, "net": {}});
            assert_eq!(reply_data(Op::System, &bad), None);
        }
    }

    fn usage_of(accounts: Value) -> Value {
        reply_data(
            Op::Usage,
            &json!({"ready": true, "at_ms": 5, "accounts": accounts}),
        )
        .unwrap()["accounts"]
            .take()
    }

    #[test]
    fn a_usage_reply_of_the_contract_passes_unchanged() {
        let data = json!({"ready": true, "at_ms": 1797946278267u64, "accounts": [
            {"kind":"default","name":"","color":"","also":["Work"],"clis":[
                {"id":"claude","stale":false,"limits":[
                    {"group":"","minutes":300,"used":25.5,"resets_ms":1797946278000u64}]},
                {"id":"codex","stale":true,"limits":[]}]},
            {"kind":"home","name":"","color":"","also":[],"clis":[
                {"id":"agy","stale":false,"limits":[
                    {"group":"Gemini","minutes":10080,"used":99.9,"resets_ms":0}]}]},
            {"kind":"account","name":"Work","color":"#e5873b","also":[],"clis":[]}]});
        assert_eq!(reply_data(Op::Usage, &data), Some(data));
    }

    #[test]
    fn a_usage_reply_is_rebuilt_and_hostile_values_dropped() {
        let limit = |minutes: Value, used: Value| json!({"group":"g","minutes":minutes,"used":used,"resets_ms":-4,"observed_at":1});
        let out = usage_of(json!([
            {"kind":"root","clis":[]},
            {"kind":"default","name":"secret","color":"red","email":"a@b.c","id":"acc-1",
             "also":["sk-ant-abcdefgh12345678", 4, "", "Wo\u{202e}rk\n"],
             "clis":[{"id":"gemini","limits":[]},
                     {"id":"claude","stale":"yes","tokens":9,"limits":[
                         limit(json!(300), json!(33.333)), limit(json!(300), json!(250)),
                         limit(json!(300), json!(-1)), limit(json!(0), json!(1)),
                         limit(json!("300"), json!(1)), limit(json!(1e12), json!(1)),
                         limit(json!(300), json!("1")), limit(json!(300), Value::Null)]},
                     {"id":"agy","limits":"none"}]}
        ]));
        assert_eq!(out.as_array().unwrap().len(), 1);
        let a = &out[0];
        assert_eq!((&a["name"], &a["color"]), (&json!(""), &json!("")));
        assert!(!out.to_string().contains("sk-ant"));
        assert_eq!(a["also"].as_array().unwrap().last().unwrap(), "Work");
        assert_eq!(a.as_object().unwrap().len(), 5);
        assert_eq!(a["clis"].as_array().unwrap().len(), 2);
        let claude = &a["clis"][0];
        assert_eq!(claude["stale"], false);
        let used: Vec<f64> = claude["limits"]
            .as_array()
            .unwrap()
            .iter()
            .map(|l| l["used"].as_f64().unwrap())
            .collect();
        assert_eq!(used, [33.3, 100.0, 0.0]);
        assert_eq!(
            claude["limits"][0],
            json!({"group":"","minutes":300,"used":33.3,"resets_ms":0})
        );
        assert_eq!(a["clis"][1], json!({"id":"agy","stale":false,"limits":[]}));
    }

    #[test]
    fn a_usage_reply_is_capped_and_a_wrong_shape_refused() {
        for bad in [
            json!({}),
            json!({"ready":"yes","accounts":[]}),
            json!({"ready":true,"at_ms":1}),
            json!({"ready":true,"accounts":{}}),
        ] {
            assert_eq!(reply_data(Op::Usage, &bad), None, "{bad}");
        }
        // Not ready carries nothing, whatever the page sent with it.
        let out = reply_data(
            Op::Usage,
            &json!({"ready":false,"at_ms":9,"accounts":[{"kind":"home","clis":[]}]}),
        );
        assert_eq!(out, Some(json!({"ready":false,"at_ms":0,"accounts":[]})));

        let limit = json!({"group":"g","minutes":300,"used":1.0,"resets_ms":0});
        let cli = json!({"id":"agy","stale":false,"limits":vec![limit; 40]});
        let account = json!({"kind":"account","name":"n","also":vec!["a"; 20],
                             "clis":vec![cli; 5]});
        let out = usage_of(json!(vec![account; 40]));
        let first = &out[0];
        assert_eq!(out.as_array().unwrap().len(), 32);
        assert_eq!(first["also"].as_array().unwrap().len(), 8);
        assert_eq!(first["clis"].as_array().unwrap().len(), 3);
        assert_eq!(first["clis"][0]["limits"].as_array().unwrap().len(), 24);

        // The longest names at every cap still fit one frame.
        let long = "가 ".repeat(200);
        let limit = json!({"group":long,"minutes":300,"used":1.0,"resets_ms":0});
        let cli = json!({"id":"agy","limits":vec![limit; 24]});
        let account = json!({"kind":"account","name":long,"also":vec![long.clone(); 8],
                             "clis":vec![cli; 3]});
        let out = usage_of(json!(vec![account; 32]));
        assert!(!out.as_array().unwrap().is_empty());
        // Sealed (nonce and tag) and base64'd, with room for the envelope.
        let sealed = (out.to_string().len() + 1024 + 28).div_ceil(3) * 4;
        assert!(sealed <= 204_800, "{sealed}");
    }
}
