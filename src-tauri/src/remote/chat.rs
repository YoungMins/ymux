//! The `chat` op (PROTOCOL.md section 5.2): the conversation of the agent in a
//! pane, read from the agent's own transcript file (Claude Code JSONL or a
//! Codex rollout), never from the screen and never through the page.
//!
//! Pure `std` plus `serde_json`: no Tauri, so every rule here runs on Linux CI.
//! Two halves:
//!
//! - [`locate`] turns a pane's recorded agent session into one transcript file
//!   that is allowed to be served: a regular file inside the agent's transcript
//!   root and, when the session id was only *inferred* from a transcript on
//!   disk (`IdSource::Disk`), one whose recorded cwd is the pane's cwd
//!   (`ypath::same_path`, CLAUDE.md rule 15).
//! - [`read`] answers one request from that file. Positions (`start`, `end`,
//!   `after`, `before`) are byte offsets of line starts; an item's `id` is
//!   `<line offset>.<index within the line>`, so ids are stable while the file
//!   only grows. Only complete lines (ending in a newline) count, a request
//!   reads at most [`MAX_READ`] bytes, a line over [`MAX_LINE`] is skipped
//!   without being parsed, and a reply holds at most 40 items and 64 KiB of
//!   text, always whole lines.
//!
//! A line longer than the read budget is crossed in steps: the reply's `end`
//! (forward) or `start` (backward) is then a byte inside that line, everything
//! up to it is examined, and the next request resumes from it, skipping the
//! rest of the line unparsed. Positions therefore always move, and a reply
//! never claims bytes it did not examine.
//!
//! Pictures (the `image` op, [`pics`]) make lines long: a line with a picture
//! is routinely over [`MAX_LINE`]. Such a line, up to [`IMAGE_LINE_MAX`], IS
//! parsed (by the borrowing parser in [`json`], which never copies a picture),
//! and its bytes are charged to a pool of their own ([`BIG_BUDGET`] per
//! request) instead of the page's [`MAX_READ`]. A line over [`IMAGE_LINE_MAX`]
//! is skipped unparsed, and crossed in steps, as before.
//!
//! Descriptors are listed only when the caller says picture sharing is on
//! (`images`); with it off no picture byte is looked at. A picture's id is
//! `<line offset>.<100 + n>`, `n` counting the pictures a line lists, in
//! order; item ids use `<line offset>.<0..20>`, so the two never meet.
//!
//! Nothing here may panic (a panic would end the remote worker thread for the
//! rest of the run): every offset sum
//! is saturating or checked, bytes are never sliced as text, and a line that
//! is not valid JSON is simply not an item.

pub mod fileimg;
pub mod json;
pub mod last;
pub mod model;
pub mod pics;
pub mod rich;
pub mod subagents;

use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};

use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use self::json::J;
use self::pics::{Pic, PicCache};
use super::clip::{self, CHAT_BYTES_MAX, CHAT_ITEMS_MAX};
use super::proto::{ChatPos, CHAT_POS_MAX};
use crate::agent_scan_disk::{
    parse_claude_head, parse_codex_meta, parse_rfc3339_secs, transcript_lookup, AGY_LOG_DIR,
    AGY_TRANSCRIPT_FILE, MAX_EXISTS_ENTRIES, MAX_HEAD_BYTES, MAX_HEAD_LINES,
};
use crate::agent_sessions::{AgentKind, IdSource};
use crate::attach::{open_plain_leaf, plain_path, real_path_of};

/// Most bytes of the file one request reads.
pub const MAX_READ: u64 = 4 * 1024 * 1024;
/// A line longer than this is a "big" line: parsed only up to
/// [`IMAGE_LINE_MAX`], and read out of the [`BIG_BUDGET`] pool.
pub const MAX_LINE: u64 = 2 * 1024 * 1024;
/// A line longer than this is skipped without parsing.
pub const IMAGE_LINE_MAX: u64 = 24 * 1024 * 1024;
/// Most bytes of big lines (past their first [`MAX_LINE`]) one request reads.
/// Two lines of [`IMAGE_LINE_MAX`] fit; a line that is the first of a request
/// always gets its turn, so a page always makes progress.
pub const BIG_BUDGET: u64 = 48 * 1024 * 1024;
/// Chunk for reading a big line, so a 24 MiB line is not 24 small reads (and
/// going backwards, not 24 copies of everything already read).
const BIG_CHUNK: u64 = 4 * 1024 * 1024;
/// A page is sized to the limit minus this much, so that even if the reply
/// check changed a text by a few bytes (it should not: the texts are already
/// final) a page would still fit. Simpler than dropping items in `reply_data`,
/// which would have to keep `start`/`end` and the cursor guarantee truthful.
const PAGE_SLACK: usize = 512;
/// Most bytes the end-of-file scan for the last newline may cover, apart from
/// the page budget: an unfinished last line up to this long is stepped over.
const SCAN_MAX: u64 = 64 * 1024 * 1024;
/// First read size; doubles up to [`CHUNK_MAX`].
const CHUNK: u64 = 64 * 1024;
const CHUNK_MAX: u64 = 1024 * 1024;
/// One line yields at most this many items with text, and at most as many that
/// exist only for their pictures, and this many bytes of text, so any single
/// line fits one reply (20 + 20 <= 40 items, 48 KiB <= 64 KiB) and paging by
/// whole lines always makes progress.
const LINE_ITEMS_MAX: usize = 20;
const LINE_BYTES_MAX: usize = 48 * 1024;

/// The reply for "nothing to show".
pub fn none() -> Value {
    json!({"conv": ""})
}

// ------------------------------------------------------------------ locate

/// What the session tracker knows about a pane's agent.
pub struct Binding<'a> {
    pub agent: AgentKind,
    pub session_id: &'a str,
    /// The cwd the record carries (a hint for Claude's project directory).
    pub record_cwd: &'a str,
    pub source: IdSource,
}

/// The transcript file of `b` under `root` (the agent's `projects` / `sessions`
/// directory), or `None` when it may not be served: not found, not a regular
/// file, outside `root` once links are resolved, or (for a `Disk` binding) not
/// recorded as having run in `pane_cwd`. An unknown pane cwd refuses a `Disk`
/// binding: the record's own cwd is the very thing being checked.
pub fn locate(b: &Binding<'_>, root: &Path, pane_cwd: &str) -> Option<PathBuf> {
    let found = find(b, root).ok()??;
    open(b, root, &found, pane_cwd).ok().map(|o| o.path)
}

/// Walk the transcript root for the session's file (the slow part: callers
/// that poll keep the result, see [`answer`]). `Ok(None)` is "not there";
/// `Err(Io)` is a read error while looking.
pub fn find(b: &Binding<'_>, root: &Path) -> Result<Option<PathBuf>, OpenErr> {
    transcript_lookup(
        b.agent,
        root,
        b.session_id,
        b.record_cwd,
        MAX_EXISTS_ENTRIES,
    )
    .map_err(|_| OpenErr::Io)
}

/// Why a candidate file is not served.
#[derive(Debug, PartialEq, Eq)]
pub enum OpenErr {
    /// There is no such file (any more), or it is not one this session may
    /// show: another session's file behind a link, outside the root, not a
    /// regular file, a `Disk` binding in another directory. Nothing to show.
    Refused,
    /// It exists but could not be opened or read this time.
    Io,
}

/// An opened, vetted transcript. Everything after the checks reads through
/// `file`, so a path swapped afterwards changes nothing.
#[derive(Debug)]
pub struct Opened {
    file: File,
    pub path: PathBuf,
    len: u64,
    id: Option<(u64, u64)>,
}

/// Is `path` (canonical) the transcript of `session_id`? Claude names the file
/// `<session id>.jsonl`; Codex ends it `-<session id>.jsonl` (the rule
/// `codex_rollout_path` finds it by). A link inside the root that points at
/// another session's file fails this.
pub fn is_session_file(agent: AgentKind, path: &Path, session_id: &str) -> bool {
    let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
        return false;
    };
    match agent {
        AgentKind::Claude => name.strip_suffix(".jsonl") == Some(session_id),
        AgentKind::Codex => name.ends_with(&format!("-{session_id}.jsonl")),
        // The model can write files under `brain/<id>/scratch/`, so a suffix
        // is not enough: the exact depth `<id>/.system_generated/logs/` is.
        AgentKind::Agy => {
            fn name_of(p: Option<&Path>) -> Option<&str> {
                p.and_then(Path::file_name).and_then(|n| n.to_str())
            }
            let logs = path.parent();
            let system = logs.and_then(Path::parent);
            name == AGY_TRANSCRIPT_FILE
                && name_of(logs) == Some(AGY_LOG_DIR[1])
                && name_of(system) == Some(AGY_LOG_DIR[0])
                && name_of(system.and_then(Path::parent)) == Some(session_id)
        }
    }
}

/// An agy transcript is `<root>/<id>/.system_generated/logs/<file>`: the id
/// directory's parent must be the brain root itself, no deeper and no shallower
/// (`is_session_file` sees only the tail). Other agents pass.
fn agy_directly_under(agent: AgentKind, root: &str, file: &str) -> bool {
    agent != AgentKind::Agy
        || Path::new(file)
            .ancestors()
            .nth(4)
            .is_some_and(|brain| ypath::same_path(&brain.to_string_lossy(), root))
}

/// Canonicalise `candidate` (every time: a link retargeted since it was found
/// is noticed), check it, open it once without following a link at the leaf and
/// check the handle: a regular file with one hard link whose real path, read
/// back from the handle, is inside the canonical root and is this session's
/// file. A leaf that is not a regular file is never opened (no hang on a FIFO).
pub fn open(
    b: &Binding<'_>,
    root: &Path,
    candidate: &Path,
    pane_cwd: &str,
) -> Result<Opened, OpenErr> {
    let io = |e: std::io::Error| match e.kind() {
        std::io::ErrorKind::NotFound => OpenErr::Refused,
        _ => OpenErr::Io,
    };
    let root = root.canonicalize().map_err(io)?;
    let path = candidate.canonicalize().map_err(io)?;
    let root_plain = plain_path(&root.to_string_lossy());
    if !path.starts_with(&root)
        || !is_session_file(b.agent, &path, b.session_id)
        || !agy_directly_under(b.agent, &root_plain, &plain_path(&path.to_string_lossy()))
    {
        return Err(OpenErr::Refused);
    }
    let Some(mut file) = open_plain_leaf(&path).map_err(io)? else {
        return Err(OpenErr::Refused);
    };
    // Where the handle really is, which a swap after `canonicalize` cannot
    // change: inside the root, and still this session's file.
    let real = real_path_of(&file).map_err(|_| OpenErr::Io)?;
    if !crate::fsx::is_within(&root_plain, &real)
        || !is_session_file(b.agent, Path::new(&real), b.session_id)
        || !agy_directly_under(b.agent, &root_plain, &real)
    {
        return Err(OpenErr::Refused);
    }
    let md = file.metadata().map_err(io)?;
    if b.source == IdSource::Disk && !recorded_in(b.agent, &mut file, pane_cwd)? {
        return Err(OpenErr::Refused);
    }
    let id = file_identity(&file);
    Ok(Opened {
        file,
        path,
        len: md.len(),
        id,
    })
}

/// The whole answer for a pane, or with `sub` for that subagent's own
/// conversation (vetted by [`subagents::open_sub`]; no pictures): find (or reuse `cached`), open and vet, read.
/// `Some({"conv":""})` when nothing may be shown, `None` when the conversation
/// exists but could not be read this time (a read error while looking, opening
/// or reading). `cached` is the path the directory walk found last time, as
/// found (not canonicalised); it is replaced by what this request found, and
/// dropped when it no longer opens (then the walk is done again once). Every
/// request canonicalises and vets the file, cached path or not.
///
/// `images`: list the pictures of the conversation (picture sharing is on).
/// `work` is increased by the length of each big line (over [`MAX_LINE`]) this
/// call read, for the per-device work budget. `big`: big lines may be read.
/// Without it the answer holds what can be served without one and stops in
/// front of the first big line (`newer` / `older` true, cursors honest); when
/// the very first line needed is big, the answer is [`busy`].
#[allow(clippy::too_many_arguments)]
pub fn answer(
    b: &Binding<'_>,
    root: &Path,
    pane_cwd: &str,
    conv: &str,
    pos: Option<ChatPos>,
    sub: Option<&str>,
    images: bool,
    big: bool,
    cached: &mut Option<PathBuf>,
    work: &mut u64,
) -> Option<Value> {
    let images = images && sub.is_none();
    let (resolved, session) = match sub {
        None => (resolve(b, root, pane_cwd, cached), b.session_id.to_string()),
        Some(sub) => {
            let wait = Some(subagents::REMOTE_LOCK_WAIT);
            match subagents::open_sub(b, root, pane_cwd, sub, wait, cached) {
                Ok((o, session)) => (Resolved::Open(o), session),
                Err(OpenErr::Refused) => (Resolved::Nothing, String::new()),
                Err(OpenErr::Io) => (Resolved::Io, String::new()),
            }
        }
    };
    match resolved {
        Resolved::Open(opened) => match read_opened_with(
            Rd {
                agent: b.agent,
                images,
                big,
                redact: true,
                rich: false,
                sub: sub.is_some(),
            },
            &session,
            opened,
            conv,
            pos,
            work,
            // Sharing on: the picture files the texts name may be listed.
            images.then(|| fileimg::Files::new(pane_cwd)),
        ) {
            Ok(v) => Some(v),
            // Nothing can be served without a big line the device may not
            // have read just now.
            Err(Fail::Denied) => Some(busy()),
            Err(_) => None,
        },
        Resolved::Nothing => Some(none()),
        Resolved::Io => None,
    }
}

/// [`answer`] for the local manager view: no pictures, big lines allowed, and
/// texts cleaned and clipped but NOT redacted (they never leave the machine).
/// Same vetting, paging and shape as [`answer`].
pub fn answer_local(
    b: &Binding<'_>,
    root: &Path,
    pane_cwd: &str,
    conv: &str,
    pos: Option<ChatPos>,
    cached: &mut Option<PathBuf>,
) -> Option<Value> {
    match resolve(b, root, pane_cwd, cached) {
        Resolved::Open(opened) => read_opened_with(
            Rd {
                agent: b.agent,
                images: false,
                big: true,
                redact: false,
                rich: false,
                sub: false,
            },
            b.session_id,
            opened,
            conv,
            pos,
            &mut 0,
            None,
        )
        .ok(),
        Resolved::Nothing => Some(none()),
        Resolved::Io => None,
    }
}

/// What [`resolve`] made of a binding.
enum Resolved {
    Open(Opened),
    /// Nothing that may be shown.
    Nothing,
    /// It exists but could not be read this time.
    Io,
}

/// Find (or reuse `cached`), open and vet the transcript. The path that
/// worked is left in `cached`.
fn resolve(b: &Binding<'_>, root: &Path, pane_cwd: &str, cached: &mut Option<PathBuf>) -> Resolved {
    let mut walked = false;
    let (opened, found) = loop {
        let path = match cached.take() {
            Some(p) => p,
            None => {
                walked = true;
                match find(b, root) {
                    Ok(Some(p)) => p,
                    Ok(None) => return Resolved::Nothing,
                    Err(_) => return Resolved::Io,
                }
            }
        };
        match open(b, root, &path, pane_cwd) {
            Ok(o) => break (o, path),
            Err(e) if walked => {
                return match e {
                    OpenErr::Refused => Resolved::Nothing,
                    OpenErr::Io => Resolved::Io,
                }
            }
            // A remembered path that no longer works: look again, once.
            Err(_) => {}
        }
    };
    *cached = Some(found);
    Resolved::Open(opened)
}

/// Does the transcript's own first records say it ran in `pane_cwd`?
fn recorded_in(agent: AgentKind, file: &mut File, pane_cwd: &str) -> Result<bool, OpenErr> {
    if pane_cwd.trim().is_empty() {
        return Ok(false);
    }
    let mut head = Vec::new();
    file.seek(SeekFrom::Start(0)).map_err(|_| OpenErr::Io)?;
    Read::by_ref(file)
        .take(MAX_HEAD_BYTES as u64)
        .read_to_end(&mut head)
        .map_err(|_| OpenErr::Io)?;
    let text = String::from_utf8_lossy(&head);
    Ok(match agent {
        AgentKind::Claude => {
            let head: String = text
                .lines()
                .take(MAX_HEAD_LINES)
                .collect::<Vec<_>>()
                .join("\n");
            parse_claude_head(&head)
                .cwd
                .is_some_and(|c| ypath::same_path(&c, pane_cwd))
        }
        AgentKind::Codex => text
            .split_inclusive('\n')
            .next()
            .filter(|l| l.ends_with('\n'))
            .and_then(parse_codex_meta)
            .is_some_and(|m| ypath::same_path(&m.cwd, pane_cwd)),
        // agy records no cwd: the binding's own rules vouch for the id
        // (deviation 3), for the phone and the canvas alike.
        AgentKind::Agy => true,
    })
}

#[cfg(unix)]
fn file_identity(f: &File) -> Option<(u64, u64)> {
    use std::os::unix::fs::MetadataExt;
    let md = f.metadata().ok()?;
    Some((md.dev(), md.ino()))
}

/// Volume serial number and file index: `std` has no stable accessor.
#[cfg(windows)]
fn file_identity(f: &File) -> Option<(u64, u64)> {
    use std::os::windows::io::AsRawHandle;
    use windows::Win32::Foundation::HANDLE;
    use windows::Win32::Storage::FileSystem::{
        GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION,
    };
    let mut bi = BY_HANDLE_FILE_INFORMATION::default();
    // SAFETY: the handle is owned by `f` for the whole call and `bi` is a
    // valid, writable out-parameter.
    unsafe { GetFileInformationByHandle(HANDLE(f.as_raw_handle() as isize), &mut bi) }.ok()?;
    Some((
        u64::from(bi.dwVolumeSerialNumber),
        (u64::from(bi.nFileIndexHigh) << 32) | u64::from(bi.nFileIndexLow),
    ))
}

#[cfg(not(any(unix, windows)))]
fn file_identity(_: &File) -> Option<(u64, u64)> {
    None
}

/// `conv`: the first 12 bytes of SHA-256 over the agent, the session id, the
/// path string and (when the system gives one) the file's identity, separated
/// by NUL, base64url without padding. A file replaced by another one at the
/// same path is another conversation.
pub fn conv_id(
    agent: AgentKind,
    session_id: &str,
    path: &Path,
    identity: Option<(u64, u64)>,
) -> String {
    let mut h = Sha256::new();
    h.update(agent.as_str().as_bytes());
    h.update([0]);
    h.update(session_id.as_bytes());
    h.update([0]);
    h.update(path.to_string_lossy().as_bytes());
    if let Some((dev, ino)) = identity {
        h.update([0]);
        h.update(dev.to_le_bytes());
        h.update(ino.to_le_bytes());
    }
    super::keys::b64u(&h.finalize()[..12])
}

// ------------------------------------------------------------------- items

/// A picture an item lists: its ordinal in the line (the number in its id),
/// its type (from the file signature) and decoded size.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Img {
    ord: u32,
    kind: &'static str,
    size: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct Item {
    role: &'static str,
    text: String,
    ts_ms: u64,
    /// The number after the dot in the item's id: 0..20 for an item with text,
    /// 20..40 for one that exists only for its pictures.
    idx: u32,
    images: Vec<Img>,
    /// Which tool call this item is, or answers (Claude only).
    link: Link,
    /// The picture files listed in `images`: ordinal and resolved path.
    named: Vec<(u32, String)>,
    /// The local chat view's part ([`rich`]); `None` in every other reading.
    extra: Option<rich::Extra>,
    /// A device's `plan` and `todos` of a tool call, cleaned and redacted.
    plan: String,
    todos: Vec<(String, &'static str)>,
}

impl Item {
    /// What the item costs a page: its text, or all of it for a rich one.
    fn weight(&self) -> usize {
        let todos: usize = self.todos.iter().map(|(t, _)| t.len()).sum();
        self.extra
            .as_ref()
            .map_or(self.text.len() + self.plan.len() + todos, |e| e.bytes)
    }
}

/// A `Read` call and the result that answers it, matched by tool-use id. Only
/// used to avoid listing one picture twice ([`drop_read_dupes`]).
#[derive(Debug, Clone, PartialEq, Eq, Default)]
enum Link {
    #[default]
    None,
    Read {
        id: String,
        path: String,
    },
    Result(String),
}

/// An item while the line it came from is still borrowed: its pictures are
/// still base64.
struct ItemP<'t> {
    item: Item,
    pics: Vec<(u32, Pic<'t>)>,
}

/// Milliseconds since the epoch of an RFC 3339 timestamp.
fn rfc3339_ms(s: &str) -> Option<u64> {
    let secs = parse_rfc3339_secs(s)?;
    let frac = s
        .get(19..)
        .and_then(|r| r.strip_prefix('.'))
        .map_or(0, |r| {
            let mut digits = r.bytes().take_while(u8::is_ascii_digit);
            (0..3).fold(0u64, |ms, _| {
                ms * 10 + digits.next().map_or(0, |c| u64::from(c - b'0'))
            })
        });
    secs.checked_mul(1000)?.checked_add(frac)
}

fn flag(v: &J<'_>, key: &str) -> bool {
    v.get(key).and_then(J::as_bool) == Some(true)
}

/// Text that only carries the agent harness's own markup: slash-command echoes,
/// injected reminders, notifications, session context. Not a message of the user.
fn is_wrapper(agent: AgentKind, text: &str) -> bool {
    let t = text.trim_start();
    let prefixes: &[&str] = match agent {
        AgentKind::Claude => &[
            "<command-name>",
            "<command-message>",
            "<command-args>",
            "<local-command-stdout>",
            "<local-command-stderr>",
            "<local-command-caveat>",
            "<bash-stdout>",
            "<bash-stderr>",
            "<system-reminder>",
            "<task-notification>",
            "<ide_opened_file>",
            "<ide_selection>",
        ],
        // The harness's own turns and the metadata block that rides after the
        // user's request.
        AgentKind::Agy => &["<SYSTEM_MESSAGE>", "<ADDITIONAL_METADATA>"],
        AgentKind::Codex => &[
            "<environment_context>",
            "<user_instructions>",
            "<user_action>",
            "<turn_aborted>",
            "<permissions instructions>",
            "<collaboration_mode>",
            "<user_shell_command>",
            "# AGENTS.md instructions",
            "<hook_prompt",
            "<skill",
            "<codex_internal_context",
            "<goal_context",
            "<recommended_plugins",
            "<in-app-browser-context",
            // Codex brackets an attached picture with `<image name=[Image #1]
            // path="…">` and `</image>` blocks (a local path), and wraps
            // attached files the same way: dropped whole.
            "<image",
            "</image",
            "<file ",
            "<local_file",
        ],
    };
    prefixes.iter().any(|p| t.starts_with(p))
}

/// The arguments that say who a Codex subagent call is about.
fn codex_who(name: &str) -> &'static [&'static str] {
    match name {
        "spawn_agent" => &["task_name", "agent_type"],
        "send_message" | "send_input" | "followup_task" => &["target"],
        _ => &[],
    }
}

/// [`summarize`], but a subagent call shows who and never its `message`.
fn codex_summary(name: &str, args: &J<'_>) -> String {
    let who = codex_who(name);
    if who.is_empty() {
        return summarize(args);
    }
    who.iter()
        .find_map(|k| args.get(k)?.as_str().filter(|s| !s.trim().is_empty()))
        .unwrap_or("")
        .to_string()
}

/// The main input of a tool call, as one short string.
fn summarize(input: &J<'_>) -> String {
    const KEYS: [&str; 9] = [
        "command",
        "cmd",
        "file_path",
        "path",
        "pattern",
        "query",
        "url",
        "description",
        "prompt",
    ];
    for k in KEYS {
        match input.get(k) {
            Some(J::Str(s)) if !s.trim().is_empty() => return shell_words(s),
            Some(J::Arr(a)) => {
                let words: Vec<&str> = a.iter().filter_map(J::as_str).collect();
                if !words.is_empty() {
                    return shell_argv(&words);
                }
            }
            _ => {}
        }
    }
    String::new()
}

/// The field as it is; `clip::chat_tool_line` redacts it whole before cutting.
fn shell_words(s: &str) -> String {
    s.to_string()
}

/// `["bash","-lc","cargo test"]` reads as `cargo test`.
fn shell_argv(words: &[&str]) -> String {
    let shown = if words.len() >= 3 && words[1].starts_with('-') && words[1].ends_with('c') {
        words[2..].join(" ")
    } else {
        words.join(" ")
    };
    shell_words(&shown)
}

/// What a line holds before cleaning: message text, or a tool call's name and
/// its main input (cut to one line later, after redaction).
///
/// A message can carry pictures (an empty text is fine then). `ToolPics` is a
/// tool's result that handed the agent pictures: an item of role `tool` with no
/// text (the call it answers is on another line, and its own text output is
/// never shown).
enum Raw<'t> {
    Text(&'static str, String, Vec<Pic<'t>>),
    Tool(String, String, Link),
    ToolPics(Vec<Pic<'t>>, Link),
}

fn tool<'t>(name: &str, summary: &str) -> Raw<'t> {
    let name = if name.is_empty() { "tool" } else { name };
    Raw::Tool(name.to_string(), summary.to_string(), Link::None)
}

/// `<bash-input>cmd</bash-input>`: Claude Code's record of a `!cmd` the user
/// ran. Its output arrives as `<bash-stdout>` / `<bash-stderr>` records.
fn bash_input(text: &str) -> Option<&str> {
    let rest = text.trim_start().strip_prefix("<bash-input>")?;
    Some(command_end(
        rest,
        &["</bash-input>", "<bash-stdout>", "<bash-stderr>"],
    ))
}

/// Codex's record of a user shell command: only the command, never the result.
fn user_shell_command(text: &str) -> Option<String> {
    let rest = text.trim_start().strip_prefix("<user_shell_command>")?;
    let cmd = rest.split_once("<command>").map_or("", |(_, c)| {
        command_end(c, &["</command>", "<result>", "</user_shell_command>"])
    });
    Some(cmd.to_string())
}

/// The command in `rest`: up to the first of `enders` (a closing tag, or the
/// start of the output that follows); with none of them, its first line. A
/// missing closing tag must never turn the output into the command.
fn command_end<'a>(rest: &'a str, enders: &[&str]) -> &'a str {
    let end = enders
        .iter()
        .filter_map(|e| rest.find(e))
        .min()
        .unwrap_or_else(|| {
            rest.trim_start().find('\n').map_or(rest.len(), |i| {
                // `i` is in the trimmed string: map back to `rest`.
                rest.len() - rest.trim_start().len() + i
            })
        });
    rest[..end].trim()
}

/// Claude Code agent teams: a teammate's message arrives as a user line. It is
/// the harness talking, not the owner.
fn is_teammate_block(text: &str) -> bool {
    let t = text.trim_start();
    t.starts_with("Another Claude session sent a message:") || t.starts_with("<teammate-message")
}

/// The text inside a `<teammate-message …>` wrapper.
fn teammate_body(text: &str) -> Option<&str> {
    let rest = text.trim().strip_prefix("<teammate-message")?;
    let body = rest.split_once('>')?.1;
    Some(
        body.strip_suffix("</teammate-message>")
            .unwrap_or(body)
            .trim(),
    )
}

/// The value of `key="…"` (or `'…'`) in a tag's attribute text.
fn tag_attr<'a>(attrs: &'a str, key: &str) -> Option<&'a str> {
    let mut from = 0;
    while let Some(i) = attrs[from..].find(key) {
        let at = from + i;
        from = at + key.len();
        let before_ok = attrs[..at]
            .chars()
            .next_back()
            .map_or(true, |c| c.is_whitespace());
        let Some(rest) = attrs[from..].trim_start().strip_prefix('=') else {
            continue;
        };
        let rest = rest.trim_start();
        let q = rest.chars().next().filter(|c| matches!(c, '"' | '\''));
        if let (true, Some(q)) = (before_ok, q) {
            let body = &rest[1..];
            return body.find(q).map(|e| &body[..e]);
        }
    }
    None
}

/// `(teammate id, one-line summary)` of a teammate message block: the tag's
/// `summary`, else the first body line that is not markup. `None` when the tag
/// or its id is missing (the block is then dropped).
fn teammate_line(text: &str) -> Option<(String, String)> {
    let rest = &text[text.find("<teammate-message")? + "<teammate-message".len()..];
    let (attrs, body) = rest.split_once('>')?;
    let id = tag_attr(attrs, "teammate_id")?.trim();
    if id.is_empty() {
        return None;
    }
    let summary = tag_attr(attrs, "summary")
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| {
            body.lines()
                .map(str::trim)
                .find(|l| !l.is_empty() && !l.starts_with('<'))
        })
        .unwrap_or("");
    Some((id.to_string(), summary.to_string()))
}

/// Codex context blocks that carry the user's request after a marker line.
const CODEX_CONTEXT_HEADERS: &[&str] = &[
    "# In app browser",
    "# Context from my IDE setup",
    "# Files mentioned by the user",
];
const CODEX_REQUEST_MARKER: &str = "## My request for Codex:";

/// What of one text block is the user's own: the block itself, the request
/// after the marker line of a context block (nothing without one), or nothing
/// for a harness wrapper.
fn keep_text(agent: AgentKind, t: &str) -> Option<&str> {
    if t.trim().is_empty() {
        return None;
    }
    if agent == AgentKind::Codex
        && CODEX_CONTEXT_HEADERS
            .iter()
            .any(|h| t.trim_start().starts_with(h))
    {
        let mut offset = 0;
        for line in t.split_inclusive('\n') {
            offset += line.len();
            if line.trim() == CODEX_REQUEST_MARKER {
                return Some(t[offset..].trim()).filter(|r| !r.is_empty());
            }
        }
        return None;
    }
    (!is_wrapper(agent, t)).then_some(t)
}

/// Joined text blocks: blank ones and the harness's wrappers are dropped.
fn join_texts<'a>(agent: AgentKind, texts: impl Iterator<Item = &'a str>) -> Option<String> {
    let kept: Vec<&str> = texts.filter_map(|t| keep_text(agent, t)).collect();
    (!kept.is_empty()).then(|| kept.join("\n\n"))
}

fn block_type<'t>(b: &'t J<'_>) -> Option<&'t str> {
    b.get("type").and_then(J::as_str)
}

/// The user's own words of an agy `USER_INPUT` content: what sits inside
/// `<USER_REQUEST>`, never the metadata block after it. Content without that
/// tag is kept only when it is not itself harness markup.
fn agy_user_text(content: &str) -> Option<&str> {
    if let Some((_, rest)) = content.split_once("<USER_REQUEST>") {
        // A missing closing tag ends the request at the metadata that follows.
        let end = [
            "</USER_REQUEST>",
            "<ADDITIONAL_METADATA>",
            "<USER_SETTINGS_CHANGE>",
        ]
        .iter()
        .filter_map(|e| rest.find(e))
        .min()
        .unwrap_or(rest.len());
        let inner = rest.get(..end).unwrap_or("");
        return Some(inner.trim()).filter(|t| !t.is_empty());
    }
    keep_text(AgentKind::Agy, content)
}

/// The main argument of an agy tool call as one short string: the first of the
/// usual keys (agy spells them `CommandLine`, `Path`, ...), any case. An MCP
/// call (`call_mcp_tool`) shows `ServerName.ToolName` only, never `Arguments`.
fn agy_summary(name: &str, args: &J<'_>) -> String {
    const KEYS: [&str; 6] = [
        "commandline",
        "command",
        "path",
        "searchpath",
        "query",
        "url",
    ];
    let J::Obj(m) = args else {
        return String::new();
    };
    let field = |k: &str| {
        m.iter()
            .rev()
            .find(|(n, _)| n.eq_ignore_ascii_case(k))
            .and_then(|(_, v)| v.as_str())
            .filter(|s| !s.trim().is_empty())
    };
    // A subagent call: who, never the `Prompt` or `Message`.
    let who: &[&str] = match name {
        "invoke_subagent" => &["Role", "TypeName"],
        "send_message" => &["Recipient"],
        "manage_subagents" => &["Action"],
        _ => &[],
    };
    if !who.is_empty() {
        return who.iter().find_map(|k| field(k)).unwrap_or("").to_string();
    }
    if name == "call_mcp_tool" {
        return match (field("ServerName"), field("ToolName")) {
            (Some(s), Some(t)) => format!("{s}.{t}"),
            (None, Some(t)) => t.to_string(),
            _ => String::new(),
        };
    }
    KEYS.iter()
        .find_map(|k| field(k))
        .map(shell_words)
        .unwrap_or_default()
}

/// One `transcript_full.jsonl` line of agy: the user's request, the planner's
/// text and one line per tool call. `thinking`, tool output, system messages
/// and a response still in progress are never shown.
fn agy_raw<'t>(v: &'t J<'_>, sidechain: bool) -> Vec<Raw<'t>> {
    let status = v.get("status").map(|s| s.as_str());
    let done = matches!(status, None | Some(Some("DONE")));
    let content = v.get("content").and_then(J::as_str);
    match v.get("type").and_then(J::as_str) {
        // A subagent's task: the parent's message that opens its transcript.
        Some("SYSTEM_MESSAGE")
            if sidechain && v.get("step_index").and_then(J::as_i64) == Some(0) =>
        {
            content
                .and_then(subagents::agy_message)
                .map(|(_, body)| Raw::Text("user", body.to_string(), Vec::new()))
                .into_iter()
                .collect()
        }
        Some("USER_INPUT") if done => content
            .and_then(agy_user_text)
            .map(|t| Raw::Text("user", t.to_string(), Vec::new()))
            .into_iter()
            .collect(),
        // A cancelled or failed response was still on the user's screen.
        Some("PLANNER_RESPONSE") if done || matches!(status, Some(Some("CANCELED" | "ERROR"))) => {
            let mut out: Vec<Raw<'t>> = Vec::new();
            if let Some(t) = content.and_then(|c| keep_text(AgentKind::Agy, c)) {
                out.push(Raw::Text("assistant", t.to_string(), Vec::new()));
            }
            for c in v.get("tool_calls").and_then(J::as_array).unwrap_or(&[]) {
                let name = c.get("name").and_then(J::as_str).unwrap_or("");
                let summary = c
                    .get("args")
                    .map(|a| agy_summary(name, a))
                    .unwrap_or_default();
                out.push(tool(name, &summary));
            }
            out
        }
        _ => Vec::new(),
    }
}

/// What the user typed while Claude was working: recorded as an attachment, not
/// as a `user` line. Peers' messages (`isMeta`, another origin) and task
/// notifications are not the user's.
fn queued_prompt<'a, 't>(v: &'a J<'t>) -> Option<&'a J<'t>> {
    if v.get("type").and_then(J::as_str) != Some("attachment") {
        return None;
    }
    let a = v.get("attachment")?;
    let text = |k: &str| a.get(k).and_then(J::as_str);
    let human = a
        .get("origin")
        .filter(|o| !matches!(o, J::Null))
        .map_or(true, |o| o.get("kind").and_then(J::as_str) == Some("human"));
    (text("type") == Some("queued_command")
        && text("commandMode") == Some("prompt")
        && !flag(a, "isMeta")
        && human)
        .then(|| a.get("prompt"))
        .flatten()
}

/// `images`: look for pictures (picture sharing is on).
/// `sidechain`: the file is a subagent's own transcript, where every line is
/// marked a sidechain (local view only).
fn claude_raw<'t>(v: &'t J<'_>, images: bool, sidechain: bool) -> Vec<Raw<'t>> {
    if flag(v, "isSidechain") && !sidechain {
        return Vec::new();
    }
    let mut content = v.get("message").and_then(|m| m.get("content"));
    let mut kind = v.get("type").and_then(J::as_str);
    if let Some(prompt) = queued_prompt(v) {
        (content, kind) = (Some(prompt), Some("user"));
    }
    match kind {
        Some("user") => {
            if flag(v, "isMeta") || flag(v, "isCompactSummary") {
                return Vec::new();
            }
            let mut pics: Vec<Pic<'t>> = Vec::new();
            let texts: Vec<&str> = match content {
                Some(J::Str(s)) => vec![&**s],
                Some(J::Arr(blocks)) => {
                    // A tool result line is the harness talking back, whatever
                    // else rides along in it: no text of it is shown. What a
                    // tool handed the agent as a picture (a file it opened, a
                    // screenshot) is, one item per result.
                    if blocks.iter().any(|b| block_type(b) == Some("tool_result")) {
                        if !images {
                            return Vec::new();
                        }
                        return blocks
                            .iter()
                            .filter(|b| block_type(b) == Some("tool_result"))
                            .filter_map(|b| match b.get("content") {
                                Some(J::Arr(inner)) => {
                                    let id = b.get("tool_use_id").and_then(J::as_str);
                                    Some((pics::claude_pics(inner), id))
                                }
                                _ => None,
                            })
                            .filter(|(p, _)| !p.is_empty())
                            .map(|(p, id)| {
                                Raw::ToolPics(p, id.map_or(Link::None, |i| Link::Result(i.into())))
                            })
                            .collect();
                    }
                    if images {
                        pics = pics::claude_pics(blocks);
                    }
                    blocks
                        .iter()
                        .filter(|b| block_type(b) == Some("text"))
                        .filter_map(|b| b.get("text").and_then(J::as_str))
                        .collect()
                }
                _ => return Vec::new(),
            };
            // A `!cmd` the user ran is a tool item; its output is a wrapper.
            // In a subagent's own transcript a teammate block is its task.
            let (mates, texts): (Vec<&str>, Vec<&str>) = texts
                .into_iter()
                .partition(|t| !sidechain && is_teammate_block(t));
            let texts: Vec<&str> = texts
                .into_iter()
                .map(|t| sidechain.then(|| teammate_body(t)).flatten().unwrap_or(t))
                .collect();
            let (shell, plain): (Vec<&str>, Vec<&str>) =
                texts.into_iter().partition(|t| bash_input(t).is_some());
            let text = join_texts(AgentKind::Claude, plain.into_iter());
            let mut out: Vec<Raw<'t>> = Vec::new();
            if text.is_some() || !pics.is_empty() {
                out.push(Raw::Text("user", text.unwrap_or_default(), pics));
            }
            out.extend(
                shell
                    .into_iter()
                    .filter_map(bash_input)
                    .map(|c| tool("Bash", c)),
            );
            // A teammate's report is a tool item, never a user turn.
            out.extend(
                mates
                    .into_iter()
                    .filter_map(teammate_line)
                    .map(|(id, summary)| tool(&format!("↩ {id}"), &summary)),
            );
            out
        }
        Some("assistant") => {
            let mut out: Vec<Raw<'t>> = Vec::new();
            let mut run: Vec<&str> = Vec::new();
            let flush = |run: &mut Vec<&str>, out: &mut Vec<Raw<'t>>| {
                if let Some(t) = join_texts(AgentKind::Claude, run.drain(..)) {
                    out.push(Raw::Text("assistant", t, Vec::new()));
                }
            };
            match content {
                Some(J::Str(s)) => run.push(&**s),
                Some(J::Arr(blocks)) => {
                    for b in blocks {
                        match b.get("type").and_then(J::as_str) {
                            Some("text") => {
                                if let Some(t) = b.get("text").and_then(J::as_str) {
                                    run.push(t);
                                }
                            }
                            Some("tool_use") => {
                                flush(&mut run, &mut out);
                                let name = b.get("name").and_then(J::as_str).unwrap_or("");
                                let input = b.get("input").unwrap_or(&J::Null);
                                let mut t = tool(name, &summarize(input));
                                let id = b.get("id").and_then(J::as_str);
                                let path = input.get("file_path").and_then(J::as_str);
                                if let (Raw::Tool(.., link), "Read", Some(id), Some(path)) =
                                    (&mut t, name, id, path)
                                {
                                    *link = Link::Read {
                                        id: id.into(),
                                        path: path.into(),
                                    };
                                }
                                out.push(t);
                            }
                            // Reasoning, results, anything new: never shown.
                            _ => {}
                        }
                    }
                }
                _ => {}
            }
            flush(&mut run, &mut out);
            out
        }
        _ => Vec::new(),
    }
}

fn codex_raw<'t>(v: &'t J<'_>, images: bool) -> Vec<Raw<'t>> {
    if v.get("type").and_then(J::as_str) != Some("response_item") {
        return Vec::new();
    }
    let Some(p) = v.get("payload") else {
        return Vec::new();
    };
    match p.get("type").and_then(J::as_str) {
        Some("message") => {
            let role = match p.get("role").and_then(J::as_str) {
                Some("user") => "user",
                Some("assistant") => "assistant",
                _ => return Vec::new(),
            };
            let Some(blocks) = p.get("content").and_then(J::as_array) else {
                return Vec::new();
            };
            let texts: Vec<&str> = blocks
                .iter()
                .filter(|b| {
                    matches!(
                        b.get("type").and_then(J::as_str),
                        Some("input_text" | "output_text")
                    )
                })
                .filter_map(|b| b.get("text").and_then(J::as_str))
                .collect();
            // Only what the user attached; a picture the model wrote is not
            // part of what this view shows.
            let pics = if images && role == "user" {
                pics::codex_pics(blocks)
            } else {
                Vec::new()
            };
            let text = join_texts(AgentKind::Codex, texts.iter().copied());
            let mut out: Vec<Raw<'t>> = Vec::new();
            if text.is_some() || !pics.is_empty() {
                out.push(Raw::Text(role, text.unwrap_or_default(), pics));
            }
            if role == "user" {
                out.extend(
                    texts
                        .iter()
                        .filter_map(|t| user_shell_command(t))
                        .map(|c| tool("shell", &c)),
                );
            }
            out
        }
        Some("function_call") => {
            let name = p.get("name").and_then(J::as_str).unwrap_or("");
            let summary = match p.get("arguments") {
                Some(J::Str(s)) => match json::parse_str(s) {
                    Some(args) => codex_summary(name, &args),
                    // Unreadable arguments could hold the message.
                    None if codex_who(name).is_empty() => shell_words(s),
                    None => String::new(),
                },
                Some(args) => codex_summary(name, args),
                None => String::new(),
            };
            vec![tool(name, &summary)]
        }
        Some("local_shell_call") => {
            let words: Vec<&str> = p
                .get("action")
                .and_then(|a| a.get("command"))
                .and_then(J::as_array)
                .map(|a| a.iter().filter_map(J::as_str).collect())
                .unwrap_or_default();
            vec![tool("shell", &shell_argv(&words))]
        }
        Some("custom_tool_call") => {
            let name = p.get("name").and_then(J::as_str).unwrap_or("");
            let first = p
                .get("input")
                .and_then(J::as_str)
                .and_then(|s| s.lines().find(|l| !l.trim().is_empty()))
                .unwrap_or("");
            vec![tool(name, &shell_words(first))]
        }
        // What a call handed back: its text is never shown, a picture in it
        // (an array of content items) is.
        Some("function_call_output" | "custom_tool_call_output") if images => {
            match p.get("output").and_then(J::as_array) {
                Some(items) => {
                    let pics = pics::codex_pics(items);
                    if pics.is_empty() {
                        Vec::new()
                    } else {
                        vec![Raw::ToolPics(pics, Link::None)]
                    }
                }
                None => Vec::new(),
            }
        }
        // Reasoning, outputs of calls, developer messages: never shown.
        _ => Vec::new(),
    }
}

/// The items of one transcript line, cleaned, redacted and clipped. At most
/// [`LINE_ITEMS_MAX`] items and [`LINE_BYTES_MAX`] bytes, in order. `images`:
/// list the pictures too (an item may then have an empty text).
#[cfg(test)]
fn line_items(agent: AgentKind, line: &[u8], images: bool) -> Vec<Item> {
    line_items_r(agent, line, images, true)
}

/// [`line_items`]; `redact` off only for the local manager view.
#[cfg(test)]
fn line_items_r(agent: AgentKind, line: &[u8], images: bool, redact: bool) -> Vec<Item> {
    with_items_r(agent, line, images, redact, false, None, |items| {
        items.into_iter().map(|i| i.item).collect()
    })
    .unwrap_or_default()
}

/// Parse `line` and hand its items, pictures still borrowed from the line, to
/// `f`. `None` when the line is not JSON (or is too wild to parse). The line
/// is parsed by [`json`]: a picture's base64 is never copied.
fn with_items<R>(
    agent: AgentKind,
    line: &[u8],
    images: bool,
    f: impl for<'t> FnOnce(Vec<ItemP<'t>>) -> R,
) -> Option<R> {
    with_items_r(agent, line, images, true, false, None, f)
}

/// [`with_items`]; `redact` off only for the local views, `caps` only for the
/// local chat view (rich items, cleaned and never redacted).
fn with_items_r<R>(
    agent: AgentKind,
    line: &[u8],
    images: bool,
    redact: bool,
    // The line is from a subagent's own transcript.
    sidechain: bool,
    caps: Option<&rich::Caps>,
    f: impl for<'t> FnOnce(Vec<ItemP<'t>>) -> R,
) -> Option<R> {
    // A CRLF file leaves a `\r` on every line.
    let end = line
        .iter()
        .rposition(|b| !b.is_ascii_whitespace())
        .map_or(0, |i| i + 1);
    let line = line.get(..end)?;
    if line.is_empty() {
        return None;
    }
    // A big line holds few values (a picture is one string); one that holds
    // hundreds of thousands is skipped rather than built into a tree.
    let v = json::parse_with(
        line,
        if line.len() as u64 > MAX_LINE {
            json::BIG_NODE_MAX
        } else {
            json::NODE_MAX
        },
    )?;
    // agy stamps a line `created_at`, the others `timestamp`.
    let ts_key = if agent == AgentKind::Agy {
        "created_at"
    } else {
        "timestamp"
    };
    let ts_ms = v
        .get(ts_key)
        .and_then(J::as_str)
        .and_then(rfc3339_ms)
        .unwrap_or(0);
    let raw = match agent {
        AgentKind::Claude => claude_raw(&v, images, sidechain),
        AgentKind::Codex => codex_raw(&v, images),
        AgentKind::Agy => agy_raw(&v, sidechain),
    };
    let mut calls = caps
        .map(|c| rich::calls(agent, &v, c))
        .unwrap_or_default()
        .into_iter();
    // A device's plan and to-do list, one per tool call of the line.
    let wanted = redact
        && caps.is_none()
        && raw
            .iter()
            .any(|r| matches!(r, Raw::Tool(name, ..) if rich::has_plan_or_todos(name)));
    let mut plans = if wanted {
        rich::plan_todos(agent, &v)
    } else {
        Vec::new()
    }
    .into_iter();
    let mut left = caps.map_or(0, |c| c.line_text);
    let mut out: Vec<ItemP<'_>> = Vec::new();
    let mut bytes = 0usize;
    let mut ord = 0u32;
    let (mut n_text, mut n_pic) = (0usize, 0usize);
    for r in raw {
        let mut extra = None;
        let mut shown = rich::PlanTodos::default();
        if matches!(r, Raw::Tool(..)) {
            shown = plans.next().unwrap_or_default();
        }
        let plan = match shown.plan.trim().is_empty() {
            true => String::new(),
            false => clip::chat_text(&shown.plan),
        };
        let todos: Vec<(String, &'static str)> = shown
            .todos
            .iter()
            .map(|(t, s)| (clip::chat_todo(t), *s))
            .collect();
        let (role, text, pics, link) = match r {
            Raw::Text(role, t, pics) if caps.is_some() => {
                let (t, e) = rich::message(&t, &mut left, caps.unwrap_or(&rich::PAGE));
                extra = Some(e);
                (role, t, pics, Link::None)
            }
            Raw::Tool(name, summary, link) if caps.is_some() => {
                let text = clip::chat_tool_line_local(&name, &summary);
                let c = caps.unwrap_or(&rich::PAGE);
                extra = Some(rich::tool(calls.next(), &name, &summary, &text, c));
                ("tool", text, Vec::new(), link)
            }
            Raw::Text(role, t, pics) if redact => (role, clip::chat_text(&t), pics, Link::None),
            Raw::Text(role, t, pics) => (role, clip::chat_text_local(&t), pics, Link::None),
            Raw::Tool(name, summary, link) if redact => (
                "tool",
                clip::chat_tool_line(&name, &summary),
                Vec::new(),
                link,
            ),
            Raw::Tool(name, summary, link) => (
                "tool",
                clip::chat_tool_line_local(&name, &summary),
                Vec::new(),
                link,
            ),
            Raw::ToolPics(pics, link) => {
                extra = caps.map(|_| rich::plain());
                ("tool", String::new(), pics, link)
            }
        };
        if text.trim().is_empty() && pics.is_empty() {
            continue;
        }
        // An item that exists only for its pictures has an index of its own
        // (20..40), so every item that is there with sharing off keeps the
        // index it has then: ids do not move when the switch is flipped. Such
        // an item over its cap is skipped; a text item over its cap ends the
        // line (as it always did), whatever came before it.
        let pic_only = text.trim().is_empty();
        let idx = if pic_only {
            if n_pic >= LINE_ITEMS_MAX {
                continue;
            }
            n_pic += 1;
            LINE_ITEMS_MAX + n_pic - 1
        } else {
            // A rich line never drops items for their size: texts are cut.
            let size = text.len() + plan.len() + todos.iter().map(|t| t.0.len()).sum::<usize>();
            let full = caps.is_none() && bytes + size > LINE_BYTES_MAX;
            if n_text >= LINE_ITEMS_MAX || full {
                break;
            }
            n_text += 1;
            n_text - 1
        };
        bytes += text.len() + plan.len() + todos.iter().map(|t| t.0.len()).sum::<usize>();
        // Numbered in the order the line lists them, so the same line always
        // gives the same ids (the `image` op finds a picture by running this
        // very function again).
        let numbered: Vec<(u32, Pic<'_>)> = pics
            .into_iter()
            .take(pics::PER_ITEM)
            .map(|p| {
                ord += 1;
                (ord - 1, p)
            })
            .collect();
        let listed = numbered
            .iter()
            .map(|(ord, p)| Img {
                ord: *ord,
                kind: p.kind,
                size: p.size,
            })
            .collect();
        out.push(ItemP {
            item: Item {
                role,
                text,
                ts_ms,
                idx: idx as u32,
                images: listed,
                link,
                named: Vec::new(),
                extra,
                plan,
                todos,
            },
            pics: numbered,
        });
    }
    let results = caps
        .map(|c| rich::results(agent, &v, c))
        .unwrap_or_default();
    for (n, e) in (rich::RESULT_IDX..).zip(results) {
        out.push(ItemP {
            item: Item {
                role: "result",
                text: String::new(),
                ts_ms,
                idx: n,
                images: Vec::new(),
                link: Link::None,
                named: Vec::new(),
                extra: Some(e),
                plan: String::new(),
                todos: Vec::new(),
            },
            pics: Vec::new(),
        });
    }
    let notes = caps
        .map(|c| rich::notes(agent, &v, &mut left, c))
        .unwrap_or_default();
    for (n, (role, text, e)) in (rich::NOTE_IDX..).zip(notes) {
        out.push(ItemP {
            item: Item {
                role,
                text,
                ts_ms,
                idx: n,
                images: Vec::new(),
                link: Link::None,
                named: Vec::new(),
                extra: Some(e),
                plan: String::new(),
                todos: Vec::new(),
            },
            pics: Vec::new(),
        });
    }
    Some(f(out))
}

/// The user's own words of one transcript line, as written (the caller cleans
/// them): what a conversation with no title of its own is listed under
/// (`agent_resume_list`).
pub(crate) fn first_user_text(agent: AgentKind, line: &[u8]) -> Option<String> {
    let v = json::parse_with(line, json::NODE_MAX)?;
    let raw = match agent {
        AgentKind::Claude => claude_raw(&v, false, false),
        AgentKind::Codex => codex_raw(&v, false),
        AgentKind::Agy => return None,
    };
    raw.into_iter().find_map(|r| match r {
        Raw::Text("user", t, _) if !t.trim().is_empty() => Some(t),
        _ => None,
    })
}

// ------------------------------------------------------------------ reader

#[derive(Debug)]
enum Fail {
    /// The file could not be read.
    Io,
    /// The read budget ran out.
    Budget,
    /// The request cannot make any progress without reading a big line, and the
    /// device is over its big-line work budget: the answer is `busy`.
    Denied,
}

/// What one request reads with: the agent's file format, whether to list
/// pictures, and whether big lines may be read at all (`big`: the device is
/// inside its big-line work budget). Without `big` the reader serves what it
/// can and stops, truthfully, in front of the first big line it would need.
#[derive(Clone, Copy)]
struct Rd {
    agent: AgentKind,
    images: bool,
    big: bool,
    /// Redact texts (the phone). Off only for the local manager view, whose
    /// text never leaves the machine.
    redact: bool,
    /// The local chat view ([`rich`]): tool calls, results and whole texts.
    /// Never for a device.
    rich: bool,
    /// A subagent's own transcript: its sidechain lines are shown.
    sub: bool,
}

struct Src {
    file: File,
    len: u64,
    /// Bytes read for the page (everything except the big part of big lines).
    used: u64,
    /// Bytes read for big lines, past their first [`MAX_LINE`] (the per-request
    /// pool, [`BIG_BUDGET`]).
    big_used: u64,
    /// What the request cost the device's work budget: the length of each big
    /// line it read (once per line), nothing for a line of [`MAX_LINE`] or less.
    work: u64,
    /// Picture files the conversation names may be listed (sharing is on).
    files: Option<fileimg::Files>,
}

impl Src {
    fn new(file: File, len: u64) -> Self {
        Src {
            files: None,
            file,
            len,
            used: 0,
            big_used: 0,
            work: 0,
        }
    }

    /// A line of `len` bytes was read (or, mid-line, that much of it is in
    /// hand): charge it if it is big. Lines over [`IMAGE_LINE_MAX`] cost what
    /// was read of them as big (their first [`IMAGE_LINE_MAX`] bytes).
    fn charge_line(&mut self, len: u64) {
        if len > MAX_LINE {
            self.work += len.min(IMAGE_LINE_MAX);
        }
    }
}

/// The `so_far` of a line whose start is not in hand (a resumed position):
/// its rest is skipped unparsed and paid out of the page budget.
const SKIPPING: u64 = u64::MAX;

impl Src {
    fn left(&self) -> u64 {
        MAX_READ.saturating_sub(self.used)
    }

    /// How much of the next read of a line that already has `so_far` bytes in
    /// hand is allowed: the chunk, but never past the point where the line
    /// changes class (normal / big / too long to parse), and bigger chunks for
    /// a big line.
    fn line_chunk(chunk: u64, so_far: u64) -> u64 {
        if so_far < MAX_LINE {
            chunk.min(MAX_LINE - so_far)
        } else if so_far < IMAGE_LINE_MAX {
            chunk.max(BIG_CHUNK).min(IMAGE_LINE_MAX - so_far)
        } else {
            chunk
        }
    }

    /// What is left of the pool that pays for the next bytes of a line with
    /// `so_far` bytes in hand: the big pool for a big line, else the page's.
    fn pool_left(&self, so_far: u64) -> u64 {
        if (MAX_LINE..IMAGE_LINE_MAX).contains(&so_far) {
            BIG_BUDGET.saturating_sub(self.big_used)
        } else {
            self.left()
        }
    }

    /// Charge `n` bytes read for a line that had `so_far` bytes in hand.
    fn charge(&mut self, so_far: u64, n: usize) {
        if (MAX_LINE..IMAGE_LINE_MAX).contains(&so_far) {
            self.big_used += n as u64;
        } else {
            self.used += n as u64;
        }
    }

    /// Up to `n` bytes at `off`, clamped to the file only: not charged to any
    /// budget (the callers are the end-of-file scan, one-byte probes, and the
    /// page readers, which [`Src::charge`] what they read themselves).
    fn raw(&mut self, off: u64, n: u64) -> Result<Vec<u8>, Fail> {
        let n = n.min(self.len.saturating_sub(off));
        if n == 0 {
            return Ok(Vec::new());
        }
        self.file.seek(SeekFrom::Start(off)).map_err(|_| Fail::Io)?;
        let mut buf = vec![0u8; usize::try_from(n).map_err(|_| Fail::Io)?];
        self.file.read_exact(&mut buf).map_err(|_| Fail::Io)?;
        Ok(buf)
    }

    /// The offset just after the last newline in the file: where the last
    /// complete line ends (0 when there is none). The scan has a budget of its
    /// own ([`SCAN_MAX`]) so an unfinished last line never takes anything from
    /// the page that follows. If no newline turns up within it, the answer is
    /// the position the scan stopped at when that is a line start, else an
    /// error (the conversation exists but cannot be read this time).
    fn last_complete_end(&mut self) -> Result<u64, Fail> {
        let mut hi = self.len;
        let mut scanned = 0u64;
        let mut chunk = CHUNK;
        while hi > 0 {
            if scanned >= SCAN_MAX {
                return if self.raw(hi - 1, 1)?.first() == Some(&b'\n') {
                    Ok(hi)
                } else {
                    Err(Fail::Budget)
                };
            }
            let n = chunk.min(hi);
            let lo = hi - n;
            let buf = self.raw(lo, n)?;
            if let Some(i) = buf.iter().rposition(|b| *b == b'\n') {
                return Ok(lo + i as u64 + 1);
            }
            scanned += n;
            chunk = (chunk * 2).min(CHUNK_MAX);
            hi = lo;
        }
        Ok(0)
    }

    /// Is `p` the start of a line (the file start, or just after a newline)?
    fn at_line_start(&mut self, p: u64) -> Result<bool, Fail> {
        if p == 0 {
            return Ok(true);
        }
        Ok(self.raw(p - 1, 1)?.first() == Some(&b'\n'))
    }
}

/// Whole lines, newest last in `lines` after the final reverse.
struct Page {
    /// `(line offset, items)` of each line that has items, in file order.
    lines: Vec<(u64, Vec<Item>)>,
    /// Everything from `start` to `end` has been examined. A position is a
    /// line start, or a byte inside a line that was too long for the budget to
    /// step over in one request (the next request resumes from it).
    start: u64,
    end: u64,
    older: bool,
    newer: bool,
}

/// Would adding `n` items of `b` bytes to a page that holds `count` / `bytes`
/// break a reply bound?
fn overflows(count: usize, bytes: usize, items: &[Item]) -> bool {
    // A rich line can be bigger than the plain limits: the first line of a
    // page is always taken, so paging moves.
    let rich = items.iter().any(|i| i.extra.is_some());
    let max = if rich {
        rich::PAGE_BYTES
    } else {
        CHAT_BYTES_MAX - PAGE_SLACK
    };
    (!rich || count > 0)
        && (count + items.len() > CHAT_ITEMS_MAX || bytes + text_bytes(items) > max)
}

fn text_bytes(items: &[Item]) -> usize {
    items.iter().map(Item::weight).sum()
}

/// Items of the line `[ls, le)` (`le` exclusive of its newline) held in `buf`
/// from `base`. A line over [`IMAGE_LINE_MAX`] is not looked at.
fn items_of(
    rd: Rd,
    files: Option<&fileimg::Files>,
    buf: &[u8],
    base: u64,
    ls: u64,
    le: u64,
) -> Vec<Item> {
    if le.saturating_sub(ls) > IMAGE_LINE_MAX {
        return Vec::new();
    }
    let (Ok(a), Ok(b)) = (
        usize::try_from(ls.saturating_sub(base)),
        usize::try_from(le.saturating_sub(base)),
    ) else {
        return Vec::new();
    };
    let mut items = buf
        .get(a..b)
        .and_then(|l| {
            let caps = rd
                .rich
                .then_some(if rd.sub { &rich::SUB_PAGE } else { &rich::PAGE });
            with_items_r(rd.agent, l, rd.images, rd.redact, rd.sub, caps, |items| {
                items.into_iter().map(|i| i.item).collect::<Vec<_>>()
            })
        })
        .unwrap_or_default();
    if let Some(f) = files {
        attach_files(&mut items, f);
    }
    items
}

/// List the picture files the items' texts name (picture sharing is on): each
/// path that passes [`fileimg::Files::describe`] becomes a descriptor of the
/// item that names it first, after that item's embedded pictures, at most
/// [`pics::PER_ITEM`] per item. `n` counts the line's distinct paths, so an id
/// is the same whether or not the file is there.
fn attach_files(items: &mut [Item], files: &fileimg::Files) {
    let found = fileimg::collect(items.iter().map(|i| i.text.as_str()));
    for (n, (at, path)) in found.into_iter().enumerate() {
        let Some(item) = items.get_mut(at) else {
            continue;
        };
        if item.images.len() >= pics::PER_ITEM {
            continue;
        }
        if let Some((kind, size)) = files.describe(&path) {
            let ord = fileimg::FILE_ID_BASE - pics::ID_BASE + n as u32;
            item.named.extend(files.resolve(&path).map(|p| (ord, p)));
            item.images.push(Img {
                // `make_id` adds `ID_BASE`: the id comes out `FILE_ID_BASE + n`.
                ord,
                kind,
                size,
            });
        }
    }
}

/// The page's lines, in file order: a picture a tool result carries is not
/// listed again when it answers a `Read` of a file that an earlier item of the
/// page already lists as a picture file (the user named it). Only what is in
/// this page is compared, so a message outside the window hides nothing. The
/// item numbers stay as they are; an item left with no picture and no text is
/// dropped. Paths are compared with `ypath` (rule 15). The `image` op is not
/// touched: the hidden picture's id still answers.
fn drop_read_dupes(lines: &mut Vec<(u64, Vec<Item>)>, files: Option<&fileimg::Files>) {
    let Some(files) = files else {
        return;
    };
    let mut named: Vec<String> = Vec::new();
    let mut reads: Vec<(String, String)> = Vec::new();
    for (_, items) in lines.iter_mut() {
        for it in items.iter_mut() {
            match &it.link {
                Link::Read { id, path } => {
                    // The call's own line names the file too: not a second time.
                    let seen = |p: &String| named.iter().any(|n| ypath::same_path(n, p));
                    let dups: Vec<u32> = it
                        .named
                        .iter()
                        .filter(|(_, p)| seen(p))
                        .map(|(o, _)| *o)
                        .collect();
                    it.images.retain(|i| !dups.contains(&i.ord));
                    it.named.retain(|(o, _)| !dups.contains(o));
                    if let Some(p) = files.resolve(path) {
                        reads.push((id.clone(), p));
                    }
                }
                Link::Result(id) if it.text.is_empty() && !it.images.is_empty() => {
                    let dup = reads
                        .iter()
                        .any(|(r, p)| r == id && named.iter().any(|n| ypath::same_path(n, p)));
                    if dup {
                        it.images.clear();
                    }
                }
                _ => {}
            }
            named.extend(it.named.iter().map(|(_, p)| p.clone()));
        }
        items.retain(|it| {
            !it.text.is_empty()
                || !it.images.is_empty()
                || it
                    .extra
                    .as_ref()
                    .is_some_and(|e| e.result.is_some() || e.compact.is_some())
        });
    }
    lines.retain(|(_, items)| !items.is_empty());
}

impl Src {
    /// The lines just before `hi` (a line start), newest first scanned, from
    /// the end of the file towards its start.
    ///
    /// `partial`: `hi` is inside a line (a resumed position), whose head is
    /// skipped unparsed.
    fn page_back(&mut self, rd: Rd, hi: u64, mut partial: bool) -> Result<Page, Fail> {
        let mut buf: Vec<u8> = Vec::new();
        // `buf` holds the file bytes [lo, hi).
        let mut lo = hi;
        // Everything from `pe` to `hi` is examined.
        let mut pe = hi;
        let mut chunk = CHUNK;
        let mut exhausted = false;
        let mut lines: Vec<(u64, Vec<Item>)> = Vec::new();
        let (mut count, mut bytes) = (0usize, 0usize);
        let (older, start) = loop {
            if pe == 0 {
                break (false, 0);
            }
            // The text of the line before `pe` ends at its newline (pe - 1),
            // or at `pe` itself for a position inside a line.
            let text_end = if partial { pe } else { pe - 1 };
            let ls = loop {
                if text_end > lo {
                    let hay_end = usize::try_from(text_end - lo).map_err(|_| Fail::Io)?;
                    if let Some(i) = buf
                        .get(..hay_end)
                        .and_then(|h| h.iter().rposition(|b| *b == b'\n'))
                    {
                        break Some(lo + i as u64 + 1);
                    }
                }
                if lo == 0 {
                    break Some(0);
                }
                if exhausted {
                    break None;
                }
                // What the budget still allows, taken from the end of the
                // unread part (the bytes nearest to `lo`). A big line is paid
                // for by the big pool, the head of a resumed line by the page.
                let so_far = if partial {
                    SKIPPING
                } else {
                    text_end.saturating_sub(lo)
                };
                if !rd.big && so_far >= MAX_LINE && so_far != SKIPPING {
                    // The line has MAX_LINE bytes in hand and no start yet: it
                    // is big unless the byte before them is its predecessor's
                    // newline (a line of exactly MAX_LINE bytes).
                    if self.raw(lo - 1, 1)?.first() == Some(&b'\n') {
                        let mut got = self.raw(lo - 1, 1)?;
                        lo -= 1;
                        got.extend_from_slice(&buf);
                        buf = got;
                        continue;
                    }
                    // Not allowed to read it: after whole lines the page stops
                    // in front of it; as the first thing there is no progress.
                    if pe < hi {
                        break None;
                    }
                    return Err(Fail::Denied);
                }
                let want = Self::line_chunk(chunk, so_far).min(lo);
                let n = self.pool_left(so_far).min(want);
                if n < want {
                    exhausted = true;
                }
                if n == 0 {
                    break None;
                }
                let mut got = self.raw(lo - n, n)?;
                self.charge(so_far, got.len());
                lo -= n;
                got.extend_from_slice(&buf);
                buf = got;
                chunk = (chunk * 2).min(CHUNK_MAX);
            };
            let Some(ls) = ls else {
                // The line before `pe` is longer than the budget has left.
                // After whole lines the page stops at a line start; as the
                // first thing it stops inside the line, and the next request
                // resumes from there (so a long line is crossed in steps).
                if pe >= hi && !partial {
                    self.charge_line(text_end.saturating_sub(lo));
                }
                break if pe < hi { (true, pe) } else { (lo > 0, lo) };
            };
            if partial {
                partial = false;
                pe = ls;
                continue;
            }
            let items = items_of(rd, self.files.as_ref(), &buf, lo, ls, pe - 1);
            if !items.is_empty() && overflows(count, bytes, &items) {
                // Not consumed into this reply: the next request reads it
                // again, and is charged for it then.
                break (true, pe);
            }
            self.charge_line(pe - 1 - ls);
            count += items.len();
            bytes += text_bytes(&items);
            if !items.is_empty() {
                lines.push((ls, items));
            }
            pe = ls;
        };
        lines.reverse();
        drop_read_dupes(&mut lines, self.files.as_ref());
        Ok(Page {
            lines,
            start,
            end: hi,
            older,
            newer: false,
        })
    }

    /// The lines from `from` (a line start) up to `lc` (the end of the last
    /// complete line), oldest first.
    ///
    /// `partial`: `from` is inside a line (a resumed position): the rest of
    /// that line is skipped unparsed.
    fn page_fwd(&mut self, rd: Rd, from: u64, lc: u64, mut partial: bool) -> Result<Page, Fail> {
        let mut buf: Vec<u8> = Vec::new();
        // `buf` holds the file bytes [from, from + buf.len()).
        let mut cur = from;
        let mut chunk = CHUNK;
        let mut exhausted = false;
        let mut lines: Vec<(u64, Vec<Item>)> = Vec::new();
        let (mut count, mut bytes) = (0usize, 0usize);
        let (end, newer) = loop {
            if cur >= lc {
                break (cur, false);
            }
            let rel = usize::try_from(cur - from).map_err(|_| Fail::Io)?;
            let nl = buf
                .get(rel..)
                .and_then(|b| b.iter().position(|c| *c == b'\n'));
            let Some(p) = nl else {
                let have = from + buf.len() as u64;
                if exhausted || have >= lc {
                    // The line at `cur` does not end within the budget. After
                    // whole lines stop at its start; as the first thing, stop
                    // inside it (everything read is examined) and let the
                    // next request resume there.
                    if cur == from && !partial {
                        self.charge_line(have - cur);
                    }
                    break if cur > from {
                        (cur, true)
                    } else {
                        (have, have < lc)
                    };
                }
                // The line at `cur` has `so_far` bytes in hand: a big line is
                // paid for by the big pool, the rest of a resumed one by the
                // page.
                let so_far = if partial { SKIPPING } else { have - cur };
                if !rd.big && !partial && so_far >= MAX_LINE {
                    // MAX_LINE bytes and no newline: big, unless the very next
                    // byte ends a line of exactly MAX_LINE.
                    if self.raw(have, 1)?.first() == Some(&b'\n') {
                        buf.push(b'\n');
                        continue;
                    }
                    // Not allowed to read it: stop in front of it, or, with
                    // nothing before it, there is no progress to be made.
                    if cur > from {
                        break (cur, true);
                    }
                    return Err(Fail::Denied);
                }
                let want = Self::line_chunk(chunk, so_far).min(lc - have);
                let n = self.pool_left(so_far).min(want);
                if n < want {
                    exhausted = true;
                }
                let got = self.raw(have, n)?;
                self.charge(so_far, got.len());
                buf.extend_from_slice(&got);
                chunk = (chunk * 2).min(CHUNK_MAX);
                continue;
            };
            let le = cur + p as u64;
            if partial {
                partial = false;
                cur = le + 1;
                continue;
            }
            let items = items_of(rd, self.files.as_ref(), &buf, from, cur, le);
            if !items.is_empty() && overflows(count, bytes, &items) {
                // Not consumed into this reply: the next request reads it
                // again, and is charged for it then.
                break (cur, true);
            }
            self.charge_line(le - cur);
            count += items.len();
            bytes += text_bytes(&items);
            if !items.is_empty() {
                lines.push((cur, items));
            }
            cur = le + 1;
        };
        drop_read_dupes(&mut lines, self.files.as_ref());
        Ok(Page {
            lines,
            start: from,
            end,
            older: from > 0,
            newer,
        })
    }
}

fn reply(agent: AgentKind, conv: &str, page: Page) -> Value {
    let items: Vec<Value> = page
        .lines
        .iter()
        .flat_map(|(off, items)| {
            items.iter().map(move |it| {
                let mut v = json!({"id": format!("{off}.{}", it.idx), "role": it.role,
                                   "text": it.text, "ts_ms": it.ts_ms});
                if !it.images.is_empty() {
                    v["images"] = it
                        .images
                        .iter()
                        .map(|m| {
                            // The chat view names the type without `image/`.
                            let kind = match it.extra {
                                Some(_) => m.kind.trim_start_matches("image/"),
                                None => m.kind,
                            };
                            json!({"id": pics::make_id(*off, m.ord), "type": kind,
                                   "size": m.size})
                        })
                        .collect();
                }
                if !it.plan.is_empty() {
                    v["plan"] = json!(it.plan);
                }
                if !it.todos.is_empty() {
                    v["todos"] = it
                        .todos
                        .iter()
                        .map(|(text, status)| json!({"text": text, "status": status}))
                        .collect();
                }
                if let Some(e) = &it.extra {
                    if e.more {
                        v["more"] = json!(true);
                    }
                    if let Some(t) = &e.tool {
                        v["tool"] = t.clone();
                    }
                    if let Some(r) = &e.result {
                        v["result"] = r.clone();
                    }
                    if let Some(c) = &e.command {
                        v["command"] = c.clone();
                    }
                    if let Some(c) = &e.compact {
                        v["compact"] = c.clone();
                    }
                }
                v
            })
        })
        .collect();
    json!({
        "conv": conv, "agent": agent.as_str(), "items": items,
        "start": page.start.min(CHAT_POS_MAX), "end": page.end.min(CHAT_POS_MAX),
        "older": page.older, "newer": page.newer,
    })
}

/// Answer one `chat` request from the transcript at `path`. `conv` and `pos`
/// are the device's; a `conv` that is not this file's, or a position beyond
/// the complete lines or not at a line start, is ignored and the newest items
/// are answered. A file that cannot be read is [`none`].
///
/// This opens `path` itself and vets nothing (tests, and callers that did):
/// the app goes through [`answer`].
pub fn read(
    agent: AgentKind,
    session_id: &str,
    path: &Path,
    conv: &str,
    pos: Option<ChatPos>,
) -> Value {
    read_with(agent, session_id, path, conv, pos, false)
}

/// [`read`], listing pictures when `images` is set.
pub fn read_with(
    agent: AgentKind,
    session_id: &str,
    path: &Path,
    conv: &str,
    pos: Option<ChatPos>,
    images: bool,
) -> Value {
    let opened = File::open(path).and_then(|file| {
        let md = file.metadata()?;
        if !md.is_file() {
            return Err(std::io::Error::other("not a regular file"));
        }
        Ok(Opened {
            id: file_identity(&file),
            len: md.len(),
            path: path.to_path_buf(),
            file,
        })
    });
    opened
        .ok()
        .and_then(|o| {
            let rd = Rd {
                agent,
                images,
                big: true,
                redact: true,
                rich: false,
                sub: false,
            };
            read_opened(rd, session_id, o, conv, pos, &mut 0).ok()
        })
        .unwrap_or_else(none)
}

/// Reply rules: a reply that honoured `after: e` has `start == e`, one that
/// honoured `before: s` has `end == s`; every other reply is the newest page
/// (its own `start` and `end`). A position inside a line (one this reader
/// handed out after a line too long to cross in one request) is honoured too:
/// the rest of that line is skipped unparsed.
fn read_opened(
    rd: Rd,
    session_id: &str,
    opened: Opened,
    conv: &str,
    pos: Option<ChatPos>,
    work: &mut u64,
) -> Result<Value, Fail> {
    read_opened_with(rd, session_id, opened, conv, pos, work, None)
}

/// [`read_opened`], also listing the picture files the texts name (`files`).
fn read_opened_with(
    rd: Rd,
    session_id: &str,
    opened: Opened,
    conv: &str,
    pos: Option<ChatPos>,
    work: &mut u64,
    files: Option<fileimg::Files>,
) -> Result<Value, Fail> {
    let Opened {
        file,
        path,
        len,
        id,
    } = opened;
    let agent = rd.agent;
    let mut src = Src::new(file, len);
    src.files = files;
    let me = conv_id(agent, session_id, &path, id);
    let lc = src.last_complete_end()?;
    // A position only counts for this very conversation.
    let pos = pos.filter(|_| conv == me);
    let page = match pos {
        Some(ChatPos::After(e)) if e <= lc => {
            let partial = !src.at_line_start(e)?;
            src.page_fwd(rd, e, lc, partial)
        }
        Some(ChatPos::Before(s)) if s <= lc => {
            let partial = !src.at_line_start(s)?;
            src.page_back(rd, s, partial).map(|mut p| {
                p.newer = s < lc;
                p
            })
        }
        _ => src.page_back(rd, lc, false),
    };
    // What big lines cost this request, whether or not it succeeded.
    *work += src.work;
    Ok(reply(agent, &me, page?))
}

// ------------------------------------------------------------------- image

/// `{"result":"gone"}`: the picture cannot be had.
pub fn gone() -> Value {
    json!({"result": "gone"})
}

/// The host's answer when the request cannot be served without reading a big
/// line and the device is over its big-line work budget: the engine turns it
/// into a `busy` reply (it never reaches a device as data).
pub fn busy() -> Value {
    json!({"busy": true})
}

pub fn is_busy(v: &Value) -> bool {
    v.get("busy") == Some(&Value::Bool(true))
}

/// The `image` op: one part of one picture of the conversation a pane is on.
/// `Some({"result":"gone"})` for anything that cannot be served (no transcript,
/// another conversation, an id that is not a picture of a complete line, a
/// picture that fails the checks, a part out of range), `None` for a read
/// error ([`Engine::chat_failed`]'s `internal`).
///
/// The transcript is found and vetted exactly like [`answer`]'s. `pane` is only
/// the key of `cache`, which keeps the last decoded pictures so that the parts
/// of one picture cost one read. Callers check that picture sharing is on.
/// `work` is increased by the length of the big line (over [`MAX_LINE`]) this
/// call read, for the per-device work budget. `big`: big lines may be read; a
/// cache hit is served either way, a miss that needs a big line without it
/// answers [`busy`].
#[allow(clippy::too_many_arguments)]
pub fn image(
    b: &Binding<'_>,
    root: &Path,
    pane_cwd: &str,
    pane: &str,
    conv: &str,
    id: &str,
    part: u32,
    big: bool,
    cached: &mut Option<PathBuf>,
    cache: &mut PicCache,
    work: &mut u64,
) -> Option<Value> {
    match resolve(b, root, pane_cwd, cached) {
        Resolved::Open(opened) => image_opened_in(
            &fileimg::Files::new(pane_cwd),
            b.agent,
            b.session_id,
            opened,
            pane,
            conv,
            id,
            part,
            big,
            cache,
            work,
        ),
        Resolved::Nothing => Some(gone()),
        Resolved::Io => None,
    }
}

/// [`image_opened_in`] for tests that have no pane directory.
#[cfg(test)]
#[allow(clippy::too_many_arguments)]
fn image_opened(
    agent: AgentKind,
    session_id: &str,
    opened: Opened,
    pane: &str,
    conv: &str,
    id: &str,
    part: u32,
    big: bool,
    cache: &mut PicCache,
    work: &mut u64,
) -> Option<Value> {
    let none = fileimg::Files::with_roots("", Path::new(""), Path::new(""));
    image_opened_in(
        &none, agent, session_id, opened, pane, conv, id, part, big, cache, work,
    )
}

#[allow(clippy::too_many_arguments)]
fn image_opened_in(
    files: &fileimg::Files,
    agent: AgentKind,
    session_id: &str,
    opened: Opened,
    pane: &str,
    conv: &str,
    id: &str,
    part: u32,
    big: bool,
    cache: &mut PicCache,
    work: &mut u64,
) -> Option<Value> {
    let Opened {
        file,
        path,
        len,
        id: ident,
    } = opened;
    let me = conv_id(agent, session_id, &path, ident);
    // The pane moved on to another conversation: what was kept for it goes.
    cache.forget_other_conv(pane, &me);
    if conv != me {
        return Some(gone());
    }
    let mut src = Src::new(file, len);
    // A picture file the conversation names (any agent, agy included).
    if let Some((off, n)) = fileimg::parse_id(id) {
        return file_image(
            &mut src,
            files,
            (agent, &me),
            (off, n),
            (pane, id, part),
            big,
            cache,
            work,
        );
    }
    // Embedded pictures: agy's media is never read (rule 19).
    if agent == AgentKind::Agy {
        return Some(gone());
    }
    let Some((off, ord)) = pics::parse_id(id) else {
        return Some(gone());
    };
    if let Some((kind, data, stamp)) = cache.get_stamped(pane, &me, id) {
        // Only while the bytes are still in the file: it did not shrink, and
        // the line at `off` still has the length it had when it was decoded.
        match src.line_is_unchanged(off, stamp) {
            Ok(true) => {
                return Some(pics::part_reply(&me, id, kind, &data, part).unwrap_or_else(gone))
            }
            Ok(false) => cache.remove(pane, &me, id),
            Err(_) => return None,
        }
    }
    let line = src.whole_line(off, big);
    *work += src.work;
    let line = match line {
        Ok(Line::Found(l)) => l,
        Ok(Line::No) => return Some(gone()),
        Ok(Line::Denied) => return Some(busy()),
        Err(_) => return None,
    };
    let stamp = pics::Stamp {
        file_len: src.len,
        line_len: line.len() as u64,
        file_key: (0, 0, 0),
    };
    // The same parse as the listing, so ordinal `ord` is the same picture.
    let found = with_items(agent, &line, true, |items| {
        items
            .into_iter()
            .flat_map(|i| i.pics)
            .find(|(o, _)| *o == ord)
            .and_then(|(_, p)| pics::decode(&p).map(|d| (p.kind, d)))
    })
    .flatten();
    drop(line);
    let Some((kind, data)) = found else {
        return Some(gone());
    };
    let data = std::sync::Arc::new(data);
    let reply = pics::part_reply(&me, id, kind, &data, part).unwrap_or_else(gone);
    cache.put_stamped(pane, &me, id, kind, data, stamp);
    Some(reply)
}

/// One part of a picture FILE the line at `off` names (the `n`th distinct path
/// of its texts). The line is read again and the path vetted from scratch every
/// time (a file deleted, moved out of its root or swapped since the listing is
/// `gone`); the cache only saves re-reading the bytes, and is used only while
/// the file's identity, modification time and length are what they were.
#[allow(clippy::too_many_arguments)]
fn file_image(
    src: &mut Src,
    files: &fileimg::Files,
    (agent, me): (AgentKind, &str),
    (off, n): (u64, usize),
    (pane, id, part): (&str, &str, u32),
    big: bool,
    cache: &mut PicCache,
    work: &mut u64,
) -> Option<Value> {
    let line = src.whole_line(off, big);
    *work += src.work;
    let line = match line {
        Ok(Line::Found(l)) => l,
        Ok(Line::No) => return Some(gone()),
        Ok(Line::Denied) => return Some(busy()),
        Err(_) => return None,
    };
    let paths = with_items(agent, &line, false, |items| {
        fileimg::collect(items.iter().map(|i| i.item.text.as_str()))
    })
    .unwrap_or_default();
    drop(line);
    let Some((_, path)) = paths.into_iter().nth(n) else {
        return Some(gone());
    };
    let Some(mut c) = files.open(&path) else {
        cache.remove(pane, me, id);
        return Some(gone());
    };
    let stamp = pics::Stamp {
        file_len: c.size,
        line_len: 0,
        file_key: c.stamp,
    };
    // No file identity from the system: nothing is kept (mtime and length alone
    // are too weak a key for a file someone may replace).
    let cacheable = (c.stamp.0, c.stamp.1) != (0, 0);
    if let Some((kind, data, st)) = cache.get_stamped(pane, me, id) {
        if cacheable && st == stamp {
            return Some(pics::part_reply(me, id, kind, &data, part).unwrap_or_else(gone));
        }
        cache.remove(pane, me, id);
    }
    // A file over what one line may cost is paid for like a big line.
    if c.size > MAX_LINE {
        if !big {
            return Some(busy());
        }
        *work += c.size;
    }
    let data = std::sync::Arc::new(fileimg::read_all(&mut c)?);
    let reply = pics::part_reply(me, id, c.kind, &data, part).unwrap_or_else(gone);
    if cacheable {
        cache.put_stamped(pane, me, id, c.kind, data, stamp);
    }
    Some(reply)
}

/// What [`Src::whole_line`] found.
enum Line {
    Found(Vec<u8>),
    /// Not a line start, no newline yet, or longer than [`IMAGE_LINE_MAX`].
    No,
    /// The line is big and the device is over its big-line budget.
    Denied,
}

impl Src {
    /// The complete line that starts at `off` (without its newline). Read in
    /// growing steps, so a short line costs a short read; a line over
    /// [`MAX_LINE`] is [`Line::Denied`] unless `big`, and is charged by its
    /// length once it is read.
    fn whole_line(&mut self, off: u64, big: bool) -> Result<Line, Fail> {
        if off >= self.len || !self.at_line_start(off)? {
            return Ok(Line::No);
        }
        let mut line: Vec<u8> = Vec::new();
        let mut chunk = CHUNK;
        loop {
            let have = off.saturating_add(line.len() as u64);
            let got = self.raw(have, chunk)?;
            chunk = (chunk * 2).min(BIG_CHUNK);
            if got.is_empty() {
                return Ok(Line::No);
            }
            if let Some(i) = got.iter().position(|c| *c == b'\n') {
                line.extend_from_slice(got.get(..i).unwrap_or_default());
                let n = line.len() as u64;
                if n > MAX_LINE && !big {
                    return Ok(Line::Denied);
                }
                self.charge_line(n);
                return Ok(if n <= IMAGE_LINE_MAX {
                    Line::Found(line)
                } else {
                    Line::No
                });
            }
            line.extend_from_slice(&got);
            let n = line.len() as u64;
            if n > MAX_LINE && !big {
                return Ok(Line::Denied);
            }
            if n > IMAGE_LINE_MAX {
                self.charge_line(n);
                return Ok(Line::No);
            }
        }
    }

    /// Is the line a cached picture came from still there as it was: the file
    /// has not shrunk, `off` still starts a line, and that line still ends
    /// where it did?
    fn line_is_unchanged(&mut self, off: u64, stamp: pics::Stamp) -> Result<bool, Fail> {
        if self.len < stamp.file_len || !self.at_line_start(off)? {
            return Ok(false);
        }
        let end = off.saturating_add(stamp.line_len);
        Ok(self.raw(end, 1)?.first() == Some(&b'\n'))
    }
}

#[cfg(test)]
mod file_tests;
#[cfg(test)]
mod golden_tests;
#[cfg(test)]
mod last_tests;
#[cfg(test)]
mod note_tests;
#[cfg(test)]
mod pic_tests;
#[cfg(test)]
mod rich_tests;
#[cfg(test)]
mod tests;
