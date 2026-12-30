//! Finding an agent's session id by reading the transcripts the CLI keeps for
//! itself — the baseline source, because it works for a user who never turned
//! agent tracking on (spec §2). Hooks are faster and exact when present; this
//! is what makes resume work without them.
//!
//! Tauri-free, so the parsers *and* the directory walk are covered by
//! `cargo test --no-default-features --lib -p ymux` on Linux CI (rule 1). The
//! walk takes its root directory as an argument, exactly as
//! `scrollback::save_blob_under` does, so its tests build a fake transcript
//! tree in a temp directory and never read the developer's real `~/.claude`.
//!
//! ## What the formats actually are
//!
//! Both were checked against the real data on a machine with 24 Claude
//! transcripts and 847 Codex rollouts; the surprises are documented at each
//! parser.
//!
//! ## The scan is bounded
//!
//! 847 rollout files is normal and parsing them all on every pane spawn is
//! not. The walk only ever *stats* directory entries, then reads the head of
//! at most [`MAX_CANDIDATES`] files whose mtime is inside the freshness
//! window — on the machine this was written on, 3 of 847.

use std::collections::{HashMap, HashSet};
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

use crate::agent_sessions::{is_valid_session_id, AgentKind, FRESH_WINDOW};

/// Directory entries the walk will visit before giving up. A guard against a
/// pathological `~/.codex/sessions` (or a symlink loop), not a tuning knob:
/// the real tree has a few hundred.
pub const MAX_DIR_ENTRIES: usize = 20_000;

/// Transcripts whose head is actually read and parsed, after the mtime filter
/// has run and the survivors have been sorted newest-first.
pub const MAX_CANDIDATES: usize = 64;

/// Bytes read from one transcript. Codex embeds its full system prompt in the
/// `session_meta` line — the longest first line across the 847 rollouts here
/// is 44 KB — so the cap has room, but a corrupt file with no newline at all
/// still cannot pull an unbounded read into memory.
pub const MAX_HEAD_BYTES: usize = 256 * 1024;

/// Lines read from a Claude transcript while looking for its `cwd`. The field
/// appears on the first *conversation* record, after a handful of small
/// metadata lines; across every transcript here it was at index 2–5.
pub const MAX_HEAD_LINES: usize = 40;

/// What a transcript scan found for one directory.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DiskSession {
    /// The id to hand to the CLI's resume command.
    pub session_id: String,
    /// The cwd as the transcript itself recorded it (raw spelling).
    pub cwd: String,
    pub modified: SystemTime,
    /// When the conversation began, in seconds since the Unix epoch, as the
    /// transcript itself records it — the first top-level `timestamp` of a
    /// Claude transcript, `session_meta.payload.timestamp` of a Codex rollout.
    ///
    /// Deliberately *not* the file's creation time. Claude rewrites the head
    /// of a live transcript (the `last-prompt` / `mode` / `ai-title` records
    /// sit above the first conversation record, and move as the session
    /// goes on), so a file's birth time is the last rewrite, not the start of
    /// the conversation. The recorded timestamp is written once and carried
    /// along. `None` when the head has none; such a transcript can never be
    /// bound by its start (see `agent_binding`).
    pub created: Option<u64>,
    /// When the user last sent a prompt into it, from Codex's own history
    /// ([`parse_codex_history`]). Always `None` for Claude and agy.
    pub prompted: Option<u64>,
    /// The newest [`MAX_PROMPT_TIMES`] of them, oldest first.
    pub recent_prompts: Vec<u64>,
}

// ---------------------------------------------------------------------------
// Claude: ~/.claude/projects/<mangled cwd>/<session-id>.jsonl
// ---------------------------------------------------------------------------

/// Claude Code's project-directory name for `cwd`.
///
/// The rule is `cwd.replace(/[^a-zA-Z0-9]/g, "-")` — lifted verbatim from the
/// installed CLI binary, not guessed:
///
/// ```text
/// function O(e){let r=e.replace(/[^a-zA-Z0-9]/g,"-");if(r.length<=C)return r;
///               return `${r.slice(0,C)}-${Math.abs(xJ(e)).toString(36)}`}   // C = 200
/// ```
///
/// So **every** character outside `[A-Za-z0-9]` becomes one `-`, not just the
/// separators: `D:\Git\TouchDesigner\2609_Exhibition` is stored under
/// `D--Git-TouchDesigner-2609-Exhibition`, with the underscore folded too.
/// The regex has no `/u` flag, so JS applies it per UTF-16 code unit and an
/// astral character becomes *two* dashes; [`mangle`] matches that.
///
/// Past 200 characters Claude truncates and appends a hash of the original,
/// so the name is not reconstructible; [`claude_dir_key`] handles that by
/// comparing only the part before the truncation point, and the in-file `cwd`
/// check below is what actually decides a match.
pub fn claude_project_dir_name(cwd: &str) -> String {
    mangle(cwd)
}

/// Truncation point Claude applies to a project directory name.
const CLAUDE_DIR_NAME_CAP: usize = 200;

fn mangle(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for c in s.chars() {
        if c.is_ascii_alphanumeric() {
            out.push(c);
        } else {
            // One dash per UTF-16 code unit, because the JS regex is not
            // Unicode-aware: a non-BMP character is a surrogate pair there.
            for _ in 0..c.len_utf16() {
                out.push('-');
            }
        }
    }
    out
}

/// A comparison key for a Claude project directory name.
///
/// Mangling is lossy in two ways that this key absorbs, leaving the in-file
/// `cwd` check to make the real decision:
///
/// * **Runs of dashes are not countable.** macOS reports decomposed (NFD)
///   filenames, and `한` is one code unit composed but three decomposed —
///   so the same directory mangles to a different number of dashes depending
///   on which side spelled it. Runs collapse to one.
/// * **Case.** `D:\Git\ymux` and `d:\git\ymux` are one directory that mangles
///   to two names; `/srv/A` and `/srv/a` are two directories that must not be
///   merged. Which rule applies is a property of the path's *syntax*, so the
///   answer comes from `ypath::is_windows_path_like`, never `cfg!(windows)`
///   (rule 15). Mangled names are pure ASCII, so ASCII case folding is exact.
///
/// `windows_syntax` comes from the *path* being matched, not from the
/// directory name (which no longer has a syntax to inspect).
pub fn claude_dir_key(dir_name: &str, windows_syntax: bool) -> String {
    let mut out = String::with_capacity(dir_name.len());
    let mut last_dash = false;
    for c in dir_name.chars().take(CLAUDE_DIR_NAME_CAP) {
        if c == '-' {
            if !last_dash {
                out.push('-');
            }
            last_dash = true;
        } else {
            out.push(if windows_syntax {
                c.to_ascii_lowercase()
            } else {
                c
            });
            last_dash = false;
        }
    }
    out
}

/// Whether `dir_name` is plausibly the project directory for `cwd`. A cheap
/// index into the projects tree — every hit is confirmed against the `cwd`
/// recorded inside the transcript before it is believed.
pub fn claude_dir_matches(cwd: &str, dir_name: &str) -> bool {
    let win = ypath::is_windows_path_like(cwd);
    claude_dir_key(&claude_project_dir_name(cwd), win) == claude_dir_key(dir_name, win)
}

/// What a Claude transcript's head says about itself.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct ClaudeMeta {
    pub cwd: Option<String>,
    /// `"cli"` for a terminal session, `"claude-desktop"` for the desktop app.
    /// Only a `cli` session can have been the thing running in a ymux pane.
    pub entrypoint: Option<String>,
    /// The first top-level `timestamp` in the head, in epoch seconds.
    pub created: Option<u64>,
}

/// Parse the head of a Claude transcript (JSONL). Stops as soon as all three
/// fields are known, and ignores any line that is not a JSON object — the
/// first few records are small control entries (`last-prompt`, `mode`,
/// `permission-mode`, `atis-latch`) that carry neither field.
pub fn parse_claude_head(head: &str) -> ClaudeMeta {
    let mut meta = ClaudeMeta::default();
    for line in head.lines().take(MAX_HEAD_LINES) {
        let Ok(v) = serde_json::from_str::<serde_json::Value>(line) else {
            continue;
        };
        if meta.cwd.is_none() {
            if let Some(s) = v.get("cwd").and_then(|c| c.as_str()) {
                if !s.is_empty() {
                    meta.cwd = Some(s.to_string());
                }
            }
        }
        if meta.entrypoint.is_none() {
            if let Some(s) = v.get("entrypoint").and_then(|c| c.as_str()) {
                meta.entrypoint = Some(s.to_string());
            }
        }
        if meta.created.is_none() {
            meta.created = v
                .get("timestamp")
                .and_then(|t| t.as_str())
                .and_then(parse_rfc3339_secs);
        }
        if meta.cwd.is_some() && meta.entrypoint.is_some() && meta.created.is_some() {
            break;
        }
    }
    meta
}

// ---------------------------------------------------------------------------
// Codex: ~/.codex/sessions/YYYY/MM/DD/rollout-<ts>-<id>.jsonl
// ---------------------------------------------------------------------------

/// What a Codex rollout's `session_meta` line says about itself.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CodexMeta {
    pub id: String,
    pub cwd: String,
    /// `payload.source`: the string `"cli"`, `"exec"` or `"vscode"`, or — for
    /// a subagent rollout — the object `{"subagent": {…}}`, which reads back
    /// here as `None`.
    pub source: Option<String>,
    /// `payload.originator`: `"codex-tui"` for the interactive TUI (since
    /// codex-cli 0.160.1 that rollout says `source: "vscode"`, not `"cli"`).
    pub originator: Option<String>,
    /// `payload.timestamp` (falling back to the line's own `timestamp`), in
    /// epoch seconds: when the session was created. A resumed session keeps
    /// appending to its original rollout, so this stays the original date.
    pub created: Option<u64>,
}

/// Parse a Codex rollout's first line.
///
/// Two things the spec's table does not say, both found by surveying all 847
/// rollouts on this machine:
///
/// * **`payload.session_id` is the *thread root*, not this file's id.** For a
///   subagent rollout it is the parent's id, so 561 files here would resume
///   their parent. `payload.id` always equals the id in the filename; that is
///   the one to use. On 145 older `codex_exec` rollouts `session_id` is
///   absent entirely, which is why it is only a fallback.
/// * **`payload.source` is the reliable discriminator, and it is not always a
///   string.** It is `{"subagent": …}` for every one of the 561 subagent
///   rollouts and a plain string otherwise. Checking `session_id == id`
///   instead would be wrong in both directions here: 110 subagent rollouts
///   satisfy it and 145 non-subagent ones do not.
pub fn parse_codex_meta(first_line: &str) -> Option<CodexMeta> {
    let v: serde_json::Value = serde_json::from_str(first_line).ok()?;
    if v.get("type").and_then(|t| t.as_str()) != Some("session_meta") {
        return None;
    }
    let p = v.get("payload")?;
    let id = p
        .get("id")
        .and_then(|x| x.as_str())
        .or_else(|| p.get("session_id").and_then(|x| x.as_str()))?
        .to_string();
    let cwd = p.get("cwd").and_then(|x| x.as_str())?.to_string();
    if cwd.is_empty() {
        return None;
    }
    let created = p
        .get("timestamp")
        .or_else(|| v.get("timestamp"))
        .and_then(|t| t.as_str())
        .and_then(parse_rfc3339_secs);
    Some(CodexMeta {
        id,
        cwd,
        source: p.get("source").and_then(|x| x.as_str()).map(str::to_string),
        originator: p
            .get("originator")
            .and_then(|x| x.as_str())
            .map(str::to_string),
        created,
    })
}

/// Whether this rollout is one a ymux pane could have been running.
///
/// Only the interactive TUI: `source == "cli"` (codex-cli before 0.160), or
/// `originator == "codex-tui"` with `source` `"cli"` or `"vscode"` (0.160.1+
/// writes `"vscode"` there). `"exec"` is `codex exec` (non-interactive); the
/// `Codex Desktop` and `Claude Code` originators and `codex_vscode` are other
/// front ends, and the object-valued `source` (read back here as `None`) is a
/// subagent thread. Resuming any of those in a pane would drop the user into
/// a conversation they never had in that terminal.
pub fn codex_is_resumable(meta: &CodexMeta) -> bool {
    let tui = meta.source.as_deref() == Some("cli")
        || (meta.originator.as_deref() == Some("codex-tui")
            && matches!(meta.source.as_deref(), Some("cli" | "vscode")));
    tui && is_valid_session_id(&meta.id)
}

// ---------------------------------------------------------------------------
// The bounded walk
// ---------------------------------------------------------------------------

/// Read at most `MAX_HEAD_BYTES` from `path`, stopping early at `max_lines`
/// complete lines. Any IO error is "no transcript here", not a failure: the
/// agent may be rewriting the file right now.
pub fn read_head(path: &Path, max_lines: usize) -> Option<String> {
    let file = std::fs::File::open(path).ok()?;
    let mut reader = BufReader::new(file.take(MAX_HEAD_BYTES as u64));
    let mut out = String::new();
    for _ in 0..max_lines {
        let mut line = String::new();
        match reader.read_line(&mut line) {
            Ok(0) | Err(_) => break,
            Ok(_) => out.push_str(&line),
        }
    }
    Some(out)
}

/// One candidate transcript: its path and mtime, before anything is read.
struct Candidate {
    path: PathBuf,
    modified: SystemTime,
}

/// Collect `.jsonl` files under `dir` (non-recursive) whose mtime is within
/// `window` of `now`, newest first, at most `MAX_CANDIDATES`.
///
/// A file whose name ends in an id of `recent` is dated by its own path:
/// Windows keeps the listing's time stale while the file is held open.
///
/// Non-recursive on purpose for Claude: a session's *subagent* transcripts
/// live in `<session-id>/subagents/agent-*.jsonl`, and none of those is a
/// conversation a user can resume. Recursing would offer 45 candidates in
/// this repo's project directory instead of 1.
fn candidates_in(
    dir: &Path,
    now: SystemTime,
    window: Duration,
    budget: &mut usize,
    recent: &HashSet<&str>,
) -> Vec<Candidate> {
    let mut out = Vec::new();
    let Ok(entries) = std::fs::read_dir(dir) else {
        return out;
    };
    for entry in entries.flatten() {
        if *budget == 0 {
            break;
        }
        *budget -= 1;
        let path = entry.path();
        if path.extension().and_then(|e| e.to_str()) != Some("jsonl") {
            continue;
        }
        let Ok(meta) = entry.metadata() else { continue };
        if !meta.is_file() {
            continue;
        }
        let named_recent = path
            .file_stem()
            .and_then(|s| s.to_str())
            .and_then(|s| s.get(s.len().checked_sub(36)?..))
            .is_some_and(|id| recent.contains(id));
        let modified = if named_recent {
            std::fs::metadata(&path).and_then(|m| m.modified())
        } else {
            meta.modified()
        };
        let Ok(modified) = modified else {
            continue;
        };
        if now.duration_since(modified).unwrap_or_default() > window {
            continue;
        }
        out.push(Candidate { path, modified });
    }
    out.sort_by_key(|c| std::cmp::Reverse(c.modified));
    out.truncate(MAX_CANDIDATES);
    out
}

/// Every resumable Claude transcript for `cwd` under a `.claude/projects`
/// root, newest (by mtime) first.
///
/// The project directory name is derived from `cwd`, so this is one
/// `read_dir` of the projects root (22 entries here) plus one of the matching
/// project directory. Every candidate is confirmed against the `cwd` recorded
/// *inside* the transcript with `ypath::same_path` (rule 15) — mangling folds
/// `_`, `.` and `-` together, so the directory name alone cannot prove a
/// match.
///
/// This only says which transcripts *could* belong to a pane in `cwd`; which
/// one actually does is `agent_binding`'s decision, made against the agent
/// process running in the pane. "The newest one here" is not an answer: it
/// is whichever conversation anyone touched last in that directory.
pub fn claude_candidates(projects_root: &Path, cwd: &str, now: SystemTime) -> Vec<DiskSession> {
    let mut budget = MAX_DIR_ENTRIES;
    let mut dirs: Vec<PathBuf> = Vec::new();
    let Ok(entries) = std::fs::read_dir(projects_root) else {
        return Vec::new();
    };
    for entry in entries.flatten() {
        if budget == 0 {
            break;
        }
        budget -= 1;
        let name = entry.file_name();
        let Some(name) = name.to_str() else { continue };
        if claude_dir_matches(cwd, name) {
            dirs.push(entry.path());
        }
    }
    let mut all: Vec<Candidate> = Vec::new();
    for dir in dirs {
        all.extend(candidates_in(
            &dir,
            now,
            FRESH_WINDOW,
            &mut budget,
            &HashSet::new(),
        ));
    }
    all.sort_by_key(|c| std::cmp::Reverse(c.modified));
    all.truncate(MAX_CANDIDATES);
    let mut out = Vec::new();
    for c in all {
        let Some(stem) = c.path.file_stem().and_then(|s| s.to_str()) else {
            continue;
        };
        if !is_valid_session_id(stem) {
            continue;
        }
        let Some(head) = read_head(&c.path, MAX_HEAD_LINES) else {
            continue;
        };
        let meta = parse_claude_head(&head);
        // A transcript with no recorded cwd cannot be confirmed, and one
        // started from the desktop app was never in a terminal.
        let Some(found_cwd) = meta.cwd else { continue };
        if meta.entrypoint.as_deref() != Some("cli") {
            continue;
        }
        if !ypath::same_path(cwd, &found_cwd) {
            continue;
        }
        out.push(DiskSession {
            session_id: stem.to_string(),
            cwd: found_cwd,
            modified: c.modified,
            created: meta.created,
            prompted: None,
            recent_prompts: Vec::new(),
        });
    }
    out
}

/// How much of the end of `history.jsonl` is read.
pub const MAX_HISTORY_BYTES: u64 = 1024 * 1024;

/// How many prompt times are kept per session.
pub const MAX_PROMPT_TIMES: usize = 32;

/// The newest [`MAX_PROMPT_TIMES`] prompt times of each session in Codex's
/// `history.jsonl`, oldest first: one `{"session_id", "ts", "text"}` line per
/// submitted prompt. Only the interactive TUI writes it. The prompt itself is
/// never deserialized.
pub fn parse_codex_history_times(text: &str) -> HashMap<String, Vec<u64>> {
    #[derive(serde::Deserialize)]
    struct Line {
        session_id: String,
        ts: u64,
    }
    let mut out: HashMap<String, Vec<u64>> = HashMap::new();
    for line in text.lines() {
        let Ok(l) = serde_json::from_str::<Line>(line) else {
            continue;
        };
        if is_valid_session_id(&l.session_id) {
            out.entry(l.session_id).or_default().push(l.ts);
        }
    }
    for times in out.values_mut() {
        times.sort_unstable();
        times.drain(..times.len().saturating_sub(MAX_PROMPT_TIMES));
    }
    out
}

/// The latest prompt time of each session ([`parse_codex_history_times`]).
pub fn parse_codex_history(text: &str) -> HashMap<String, u64> {
    latest_prompts(parse_codex_history_times(text))
}

fn latest_prompts(times: HashMap<String, Vec<u64>>) -> HashMap<String, u64> {
    times
        .into_iter()
        .filter_map(|(id, t)| Some((id, *t.last()?)))
        .collect()
}

/// [`parse_codex_history`] of the tail of `<config_dir>/history.jsonl`. Any
/// error is an empty map.
pub fn read_codex_history(config_dir: &Path) -> HashMap<String, u64> {
    latest_prompts(read_codex_history_times(config_dir))
}

/// [`parse_codex_history_times`] of the same tail.
pub fn read_codex_history_times(config_dir: &Path) -> HashMap<String, Vec<u64>> {
    fn tail(path: &Path) -> Option<String> {
        // Checked first: opening a FIFO would block.
        if !std::fs::metadata(path).ok()?.is_file() {
            return None;
        }
        let mut file = std::fs::File::open(path).ok()?;
        let start = file
            .metadata()
            .ok()?
            .len()
            .saturating_sub(MAX_HISTORY_BYTES);
        file.seek(SeekFrom::Start(start)).ok()?;
        let mut bytes = Vec::new();
        file.take(MAX_HISTORY_BYTES).read_to_end(&mut bytes).ok()?;
        let from = if start == 0 {
            0
        } else {
            // The first line is partial, maybe cut inside a character.
            bytes.iter().position(|&b| b == b'\n')? + 1
        };
        Some(String::from_utf8_lossy(&bytes[from..]).into_owned())
    }
    tail(&config_dir.join("history.jsonl"))
        .map(|t| parse_codex_history_times(&t))
        .unwrap_or_default()
}

/// Every resumable Codex rollout for `cwd` under a `.codex/sessions` root,
/// newest (by mtime) first. See [`claude_candidates`] for why this is a list.
///
/// The tree is `YYYY/MM/DD/`, but the date directory is *not* a usable filter:
/// 44 of the 847 rollouts here have an mtime on a later day than their
/// directory, because a resumed session keeps appending to its original file.
/// Narrowing by directory date would therefore skip exactly the sessions most
/// worth resuming. Instead every day directory is listed — `read_dir` only,
/// no file is opened — and the mtime window does the narrowing: 3 of 847 here.
pub fn codex_candidates(sessions_root: &Path, cwd: &str, now: SystemTime) -> Vec<DiskSession> {
    codex_candidates_with(sessions_root, cwd, now, &HashMap::new())
}

/// [`codex_candidates`], with Codex's own history to fill `prompted` and to
/// find a rollout whose listed time is stale.
fn codex_candidates_with(
    sessions_root: &Path,
    cwd: &str,
    now: SystemTime,
    history: &HashMap<String, Vec<u64>>,
) -> Vec<DiskSession> {
    let now_secs = now
        .duration_since(SystemTime::UNIX_EPOCH)
        .map_or(0, |d| d.as_secs());
    let recent: HashSet<&str> = history
        .iter()
        .filter(|(_, t)| {
            t.last()
                .is_some_and(|&at| now_secs.saturating_sub(at) <= FRESH_WINDOW.as_secs())
        })
        .map(|(id, _)| id.as_str())
        .collect();
    let mut budget = MAX_DIR_ENTRIES;
    let mut all: Vec<Candidate> = Vec::new();
    // YYYY / MM / DD
    let mut level: Vec<PathBuf> = vec![sessions_root.to_path_buf()];
    for _ in 0..3 {
        let mut next = Vec::new();
        for dir in &level {
            let Ok(entries) = std::fs::read_dir(dir) else {
                continue;
            };
            for entry in entries.flatten() {
                if budget == 0 {
                    break;
                }
                budget -= 1;
                if entry.file_type().is_ok_and(|t| t.is_dir()) {
                    next.push(entry.path());
                }
            }
        }
        level = next;
    }
    for dir in &level {
        all.extend(candidates_in(dir, now, FRESH_WINDOW, &mut budget, &recent));
    }
    all.sort_by_key(|c| std::cmp::Reverse(c.modified));
    all.truncate(MAX_CANDIDATES);

    let mut out = Vec::new();
    for c in all {
        let Some(head) = read_head(&c.path, 1) else {
            continue;
        };
        let Some(meta) = parse_codex_meta(head.trim_end()) else {
            continue;
        };
        if !codex_is_resumable(&meta) || !ypath::same_path(cwd, &meta.cwd) {
            continue;
        }
        let recent_prompts = history.get(&meta.id).cloned().unwrap_or_default();
        out.push(DiskSession {
            session_id: meta.id,
            cwd: meta.cwd,
            modified: c.modified,
            created: meta.created,
            prompted: recent_prompts.last().copied(),
            recent_prompts,
        });
    }
    out
}

/// Where an agy conversation's log lives below its `brain/<id>/` directory.
pub const AGY_LOG_DIR: [&str; 2] = [".system_generated", "logs"];

/// The full transcript inside [`AGY_LOG_DIR`].
pub const AGY_TRANSCRIPT_FILE: &str = "transcript_full.jsonl";

/// `<brain root>/<id>/.system_generated/logs/transcript_full.jsonl`.
pub fn agy_transcript_path(brain_root: &Path, session_id: &str) -> PathBuf {
    let mut p = brain_root.join(session_id);
    for seg in AGY_LOG_DIR {
        p.push(seg);
    }
    p.push(AGY_TRANSCRIPT_FILE);
    p
}

/// The `created_at` of a transcript's first line, in whole seconds. `None`
/// when the line is not a JSON object with a string `created_at` that
/// [`parse_rfc3339_secs`] understands.
pub fn parse_agy_created(first_line: &str) -> Option<u64> {
    let v: serde_json::Value = serde_json::from_str(first_line.trim()).ok()?;
    parse_rfc3339_secs(v.get("created_at")?.as_str()?)
}

/// Every agy conversation under `brain_root` that a pane could be running:
/// a directory named like a session id whose full transcript is a regular
/// file modified inside [`FRESH_WINDOW`]. agy records no cwd, so each result
/// carries the pane's own `cwd` (where a resume will spawn). `created` is
/// `None` when the first line has no readable `created_at`.
pub fn agy_candidates(brain_root: &Path, cwd: &str, now: SystemTime) -> Vec<DiskSession> {
    let Ok(entries) = std::fs::read_dir(brain_root) else {
        return Vec::new();
    };
    let mut all: Vec<(String, PathBuf, SystemTime)> = Vec::new();
    for entry in entries.flatten().take(MAX_DIR_ENTRIES) {
        if !entry.file_type().is_ok_and(|t| t.is_dir()) {
            continue;
        }
        let Some(id) = entry.file_name().to_str().map(str::to_string) else {
            continue;
        };
        if !is_valid_session_id(&id) {
            continue;
        }
        let path = agy_transcript_path(brain_root, &id);
        let Ok(meta) = std::fs::metadata(&path) else {
            continue;
        };
        let Ok(modified) = meta.modified() else {
            continue;
        };
        let fresh = now
            .duration_since(modified)
            .map(|age| age <= FRESH_WINDOW)
            .unwrap_or(true);
        if meta.is_file() && fresh {
            all.push((id, path, modified));
        }
    }
    all.sort_by_key(|c| std::cmp::Reverse(c.2));
    all.truncate(MAX_CANDIDATES);
    all.into_iter()
        .map(|(id, path, modified)| DiskSession {
            session_id: id,
            cwd: cwd.to_string(),
            modified,
            created: read_head(&path, 1).and_then(|h| parse_agy_created(&h)),
            prompted: None,
            recent_prompts: Vec::new(),
        })
        .collect()
}

/// Seconds since the Unix epoch for an RFC 3339 timestamp as both CLIs write
/// them (`2026-09-18T12:31:01.889Z`, or with a `±HH:MM` offset). Fractional
/// seconds are dropped — rounding *down* — which is the safe direction for
/// "was this conversation created at or after that process started?": the
/// process start time is whole seconds rounded down too, so a transcript
/// written after the process began can never compare as earlier.
///
/// Hand-rolled because the crate has no date library and this is the only
/// place that needs one. `None` for anything it does not fully understand.
pub fn parse_rfc3339_secs(s: &str) -> Option<u64> {
    let b = s.as_bytes();
    if b.len() < 20 || b[4] != b'-' || b[7] != b'-' || !matches!(b[10], b'T' | b't' | b' ') {
        return None;
    }
    if b[13] != b':' || b[16] != b':' {
        return None;
    }
    let num = |r: std::ops::Range<usize>| -> Option<i64> {
        let part = s.get(r)?;
        if part.is_empty() || !part.bytes().all(|c| c.is_ascii_digit()) {
            return None;
        }
        part.parse().ok()
    };
    let (year, month, day) = (num(0..4)?, num(5..7)?, num(8..10)?);
    let (hour, min, sec) = (num(11..13)?, num(14..16)?, num(17..19)?);
    if !(1..=12).contains(&month) || !(1..=31).contains(&day) || hour > 23 || min > 59 || sec > 60 {
        return None;
    }
    // Skip fractional seconds, then read the zone.
    let mut i = 19;
    if b.get(i) == Some(&b'.') {
        i += 1;
        let start = i;
        while b.get(i).is_some_and(u8::is_ascii_digit) {
            i += 1;
        }
        if i == start {
            return None;
        }
    }
    let offset = match *b.get(i)? {
        b'Z' | b'z' if i + 1 == b.len() => 0,
        sign @ (b'+' | b'-') if i + 6 == b.len() && b[i + 3] == b':' => {
            let off = num(i + 1..i + 3)? * 3600 + num(i + 4..i + 6)? * 60;
            if sign == b'+' {
                off
            } else {
                -off
            }
        }
        _ => return None,
    };
    // Days from civil (Howard Hinnant's algorithm).
    let y = if month <= 2 { year - 1 } else { year };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let mp = (month + 9) % 12;
    let doy = (153 * mp + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;
    let secs = days * 86_400 + hour * 3600 + min * 60 + sec - offset;
    u64::try_from(secs).ok()
}

/// Where `agent` keeps its transcripts inside its config directory
/// (`CLAUDE_CONFIG_DIR` / `CODEX_HOME`, or the default).
pub fn transcript_root(agent: AgentKind, config_dir: &str) -> PathBuf {
    Path::new(config_dir).join(match agent {
        AgentKind::Claude => "projects",
        AgentKind::Codex => "sessions",
        AgentKind::Agy => "brain",
    })
}

/// Every transcript for `agent` in `cwd` that a pane could be running, under
/// one config directory.
pub fn candidate_sessions_in(agent: AgentKind, config_dir: &str, cwd: &str) -> Vec<DiskSession> {
    if config_dir.is_empty() {
        return Vec::new();
    }
    let root = transcript_root(agent, config_dir);
    let now = SystemTime::now();
    match agent {
        AgentKind::Claude => claude_candidates(&root, cwd, now),
        AgentKind::Codex => {
            let history = read_codex_history_times(Path::new(config_dir));
            codex_candidates_with(&root, cwd, now, &history)
        }
        AgentKind::Agy => agy_candidates(&root, cwd, now),
    }
}

/// `<claude config dir>/sessions`: one `<pid>.json` per running interactive
/// Claude.
fn claude_pid_dir(config_dir: &str) -> PathBuf {
    Path::new(config_dir).join("sessions")
}

/// Largest pid file believed. The real ones are under 1 KB.
const MAX_PID_FILE_BYTES: u64 = 64 * 1024;

/// Read `<dir>/<pid>.json` — by name, never by listing the directory. Missing,
/// oversized or unparseable is `None`: the file is undocumented, so anything
/// unexpected means "don't know".
pub fn read_claude_pid_file(dir: &Path, pid: u32) -> Option<crate::agent_binding::ClaudePidFile> {
    let path = dir.join(format!("{pid}.json"));
    if std::fs::metadata(&path).ok()?.len() > MAX_PID_FILE_BYTES {
        return None;
    }
    let text = std::fs::read_to_string(&path).ok()?;
    crate::agent_binding::parse_claude_pid_file(&text).filter(|f| f.pid == pid)
}

/// Most pids probed for a pid file per agent. Each probe is one `stat` by
/// name; `agent_scan::ProcTree::claude_probes` already yields only the agent
/// and the Claude processes it launched, so this is a backstop.
pub const MAX_PID_FILE_PROBES: usize = 32;

/// The session id Claude's own pid file names for an agent, when it is
/// believable (`agent_binding::registry_session_id`). The first of
/// `claude_dirs` that holds a believable file answers: a pid is unique on the
/// machine, so at most one directory has a file for this very process.
///
/// `probes` comes from `agent_scan::ProcTree::claude_probes`, in order: the
/// agent process the scan bound first, then the Claude processes it launched
/// directly. On Windows the bound process is often a launcher (npm's
/// `node … claude-code` starting the native `claude.exe`, or a package
/// manager's `claude.exe` shim) while Claude writes `sessions/<pid>.json`
/// under its *own* pid, a child. A tool child (`bash`, an MCP server) or a
/// nested `claude -p` the agent ran is never probed, and each file's start
/// time is checked against its own pid's start, so a stale file whose pid
/// was reused cannot pass on the agent's start time.
pub fn claude_pid_file_id_in(
    claude_dirs: &[&str],
    probes: &[crate::agent_binding::ProcessKey],
) -> Option<String> {
    for probe in probes.iter().take(MAX_PID_FILE_PROBES) {
        let found = claude_dirs
            .iter()
            .filter(|d| !d.is_empty())
            .filter_map(|d| read_claude_pid_file(&claude_pid_dir(d), probe.pid))
            .find_map(|file| crate::agent_binding::registry_session_id(probe, &file));
        if found.is_some() {
            return found;
        }
    }
    None
}

/// Directory entries one existence check may visit. The check runs as a pane
/// spawns, so it is bounded well below [`MAX_DIR_ENTRIES`]; the fast paths
/// below make the typical answer a single `stat`.
pub const MAX_EXISTS_ENTRIES: usize = 5_000;

/// Whether the transcript for `session_id` is still on disk.
///
/// A *search by id*, not only a path rebuilt from the record's `cwd`. Two
/// reasons, one per agent:
///
/// * Claude's directory name is derived from the cwd, and the spelling in the
///   record came from whatever produced it — a hook-borne record carries the
///   shell's OSC 7 spelling, which from Git Bash is `/d/Git/ymux`, not
///   `D:\Git\ymux`. So the directory `cwd_hint` mangles to is tried first
///   (one `stat`, and right for every disk-scanned record), and only then
///   every project directory.
/// * Codex's filename embeds a timestamp *before* the id, so there is no path
///   to rebuild at all; and asking "is this still the newest session here?"
///   would decline a perfectly good resume as soon as any later Codex run
///   touched the same directory. The date tree is walked newest first, since
///   a resumable session was active in the last day.
///
/// Both read directory entries only and open nothing, and both give up
/// (answering "gone") after `budget` entries.
pub fn transcript_exists_within(
    agent: AgentKind,
    root: &Path,
    session_id: &str,
    cwd_hint: &str,
    budget: usize,
) -> bool {
    transcript_path_within(agent, root, session_id, cwd_hint, budget).is_some()
}

/// [`transcript_exists_within`], returning where the transcript is (any error
/// is "not found"). The path is not yet known to be a regular file inside
/// `root` for a Claude file reached through a link; a caller that reads it
/// must check.
pub fn transcript_path_within(
    agent: AgentKind,
    root: &Path,
    session_id: &str,
    cwd_hint: &str,
    budget: usize,
) -> Option<PathBuf> {
    transcript_lookup(agent, root, session_id, cwd_hint, budget)
        .ok()
        .flatten()
}

/// `Ok(None)` when the transcript is not there; `Err` when looking failed for a
/// reason other than a missing directory or file (a transient read error), so
/// the caller can tell "gone" from "could not look".
pub fn transcript_lookup(
    agent: AgentKind,
    root: &Path,
    session_id: &str,
    cwd_hint: &str,
    mut budget: usize,
) -> std::io::Result<Option<PathBuf>> {
    if !is_valid_session_id(session_id) {
        return Ok(None);
    }
    let file_name = format!("{session_id}.jsonl");
    match agent {
        AgentKind::Agy => {
            let path = agy_transcript_path(root, session_id);
            Ok(is_file_at(&path)?.then_some(path))
        }
        AgentKind::Claude => {
            if !cwd_hint.is_empty() {
                let path = root
                    .join(claude_project_dir_name(cwd_hint))
                    .join(&file_name);
                if is_file_at(&path)? {
                    return Ok(Some(path));
                }
            }
            let Some(entries) = read_dir_opt(root)? else {
                return Ok(None);
            };
            for entry in entries {
                let entry = entry?;
                if budget == 0 {
                    return Ok(None);
                }
                budget -= 1;
                let path = entry.path().join(&file_name);
                match is_file_at(&path) {
                    Ok(true) => return Ok(Some(path)),
                    Ok(false) => {}
                    // A stray file among the project folders: Unix says
                    // ENOTDIR (Windows: not found).
                    Err(_) if entry.path().is_file() => {}
                    Err(e) => return Err(e),
                }
            }
            Ok(None)
        }
        AgentKind::Codex => {
            let suffix = format!("-{file_name}");
            codex_find(root, 0, &suffix, &mut budget)
        }
    }
}

/// `read_dir`, with a missing directory (or a name that is not a directory) as
/// `None`.
fn read_dir_opt(dir: &Path) -> std::io::Result<Option<std::fs::ReadDir>> {
    match std::fs::read_dir(dir) {
        Ok(r) => Ok(Some(r)),
        Err(e) if is_absent(&e) => Ok(None),
        Err(e) => Err(e),
    }
}

fn is_absent(e: &std::io::Error) -> bool {
    e.kind() == std::io::ErrorKind::NotFound
}

/// Is there a regular file at `p` (a link is followed)? A missing path is `false`.
fn is_file_at(p: &Path) -> std::io::Result<bool> {
    match std::fs::metadata(p) {
        Ok(m) => Ok(m.is_file()),
        Err(e) if is_absent(&e) => Ok(false),
        Err(e) => Err(e),
    }
}

/// The rollout file of a Codex session, found the same way
/// [`transcript_exists_within`] looks for it (a bounded, newest-first walk
/// of `YYYY/MM/DD`). `None` for an invalid id or a rollout not on disk.
pub fn codex_rollout_path(root: &Path, session_id: &str) -> Option<PathBuf> {
    if !is_valid_session_id(session_id) {
        return None;
    }
    let suffix = format!("-{session_id}.jsonl");
    let mut budget = MAX_EXISTS_ENTRIES;
    codex_find(root, 0, &suffix, &mut budget).ok().flatten()
}

/// Depth-first over `YYYY/MM/DD/rollout-*.jsonl`, newest name first at every
/// level. Only a regular file (not a link, FIFO or directory) is a rollout.
/// A missing directory is `Ok(None)`; any other read error is an `Err`.
fn codex_find(
    dir: &Path,
    depth: usize,
    suffix: &str,
    budget: &mut usize,
) -> std::io::Result<Option<PathBuf>> {
    let Some(entries) = read_dir_opt(dir)? else {
        return Ok(None);
    };
    let mut names: Vec<(String, PathBuf)> = Vec::new();
    for entry in entries {
        let entry = entry?;
        if *budget == 0 {
            return Ok(None);
        }
        *budget -= 1;
        let Some(name) = entry.file_name().to_str().map(str::to_string) else {
            continue;
        };
        if depth == 3 {
            if name.ends_with(suffix) && entry.file_type()?.is_file() {
                return Ok(Some(entry.path()));
            }
        } else if entry.file_type()?.is_dir() {
            names.push((name, entry.path()));
        }
    }
    names.sort_by(|a, b| b.0.cmp(&a.0));
    for (_, path) in &names {
        if let Some(found) = codex_find(path, depth + 1, suffix, budget)? {
            return Ok(Some(found));
        }
    }
    Ok(None)
}

/// [`transcript_exists_within`] with the default budget.
pub fn transcript_exists_under(
    agent: AgentKind,
    root: &Path,
    session_id: &str,
    cwd_hint: &str,
) -> bool {
    transcript_exists_within(agent, root, session_id, cwd_hint, MAX_EXISTS_ENTRIES)
}

/// [`transcript_exists_under`] inside one config directory. An empty
/// directory (no home to default to) has no transcripts.
pub fn transcript_exists_in(
    agent: AgentKind,
    config_dir: &str,
    session_id: &str,
    cwd_hint: &str,
) -> bool {
    !config_dir.is_empty()
        && transcript_exists_under(
            agent,
            &transcript_root(agent, config_dir),
            session_id,
            cwd_hint,
        )
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashSet;

    /// No session ids claimed by other panes.
    fn none() -> HashSet<String> {
        HashSet::new()
    }

    /// The newest unclaimed candidate — what these ordering and filtering
    /// tests look at. Which candidate a pane actually gets is decided in
    /// `agent_binding`, against the process running in it.
    fn newest_claude_session(
        root: &Path,
        cwd: &str,
        now: SystemTime,
        claimed: &HashSet<String>,
    ) -> Option<DiskSession> {
        claude_candidates(root, cwd, now)
            .into_iter()
            .find(|d| !claimed.contains(&d.session_id))
    }

    fn newest_codex_session(
        root: &Path,
        cwd: &str,
        now: SystemTime,
        claimed: &HashSet<String>,
    ) -> Option<DiskSession> {
        codex_candidates(root, cwd, now)
            .into_iter()
            .find(|d| !claimed.contains(&d.session_id))
    }

    #[test]
    fn rfc3339_timestamps_parse_to_epoch_seconds() {
        // 2026-09-18T12:31:01Z = 1789734661 (`date -u -d … +%s`).
        assert_eq!(
            parse_rfc3339_secs("2026-09-18T12:31:01.889Z"),
            Some(1_789_734_661)
        );
        assert_eq!(
            parse_rfc3339_secs("2026-09-18T12:31:01Z"),
            Some(1_789_734_661)
        );
        assert_eq!(
            parse_rfc3339_secs("2026-09-18T21:31:01+09:00"),
            Some(1_789_734_661),
            "an offset is applied"
        );
        assert_eq!(parse_rfc3339_secs("1970-01-01T00:00:00Z"), Some(0));
        assert_eq!(
            parse_rfc3339_secs("2000-02-29T00:00:00Z"),
            Some(951_782_400)
        );
        for bad in [
            "",
            "yesterday",
            "2026-09-18",
            "2026-09-18T12:31:01",
            "2026-13-18T12:31:01Z",
            "2026-09-18T12:31:01.Z",
            "2026-09-18T12:31:01Zjunk",
        ] {
            assert_eq!(parse_rfc3339_secs(bad), None, "{bad:?}");
        }
    }

    #[test]
    fn claude_head_reports_when_the_conversation_began() {
        // The control records at the top carry no timestamp; the first one
        // that does is the conversation's first record.
        let head = concat!(
            r#"{"type":"ai-title","aiTitle":"x","sessionId":"20aebce7"}"#,
            "\n",
            r#"{"type":"mode","mode":"normal","sessionId":"20aebce7"}"#,
            "\n",
            r#"{"parentUuid":null,"type":"attachment","timestamp":"2026-09-18T12:31:01.889Z","entrypoint":"cli","cwd":"/w"}"#,
            "\n",
            r#"{"type":"user","timestamp":"2026-09-18T12:40:00.000Z"}"#,
            "\n",
        );
        assert_eq!(parse_claude_head(head).created, Some(1_789_734_661));
    }

    #[test]
    fn codex_meta_reports_when_the_session_began() {
        let line = r#"{"timestamp":"2026-09-23T01:54:14.590Z","type":"session_meta","payload":{"id":"01a07644-42b3-7183-a7fd-70379b88af1f","timestamp":"2026-09-23T01:54:14.479Z","cwd":"/w","source":"cli"}}"#;
        let meta = parse_codex_meta(line).expect("parses");
        assert_eq!(meta.created, parse_rfc3339_secs("2026-09-23T01:54:14Z"));
    }

    fn tempdir(tag: &str) -> PathBuf {
        let base = std::env::temp_dir().join(format!(
            "ymux-scan-disk-{tag}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&base).expect("mkdir");
        base
    }

    /// Every one of these pairs is a real directory in `~/.claude/projects` on
    /// the machine this was written on, checked against the `cwd` recorded
    /// inside its own transcripts.
    #[test]
    fn claude_dir_name_matches_real_directories() {
        for (cwd, dir) in [
            ("D:\\Git\\ymux", "D--Git-ymux"),
            ("C:\\Git\\ScoreServer", "C--Git-ScoreServer"),
            (
                "C:\\Git\\Unity\\CubeStealthEscape",
                "C--Git-Unity-CubeStealthEscape",
            ),
            ("D:\\Git\\Project\\Tactica", "D--Git-Project-Tactica"),
            (
                "D:\\Git\\Project\\clicktolink",
                "D--Git-Project-clicktolink",
            ),
            (
                "D:\\git\\Project\\AutoThreads",
                "D--git-Project-AutoThreads",
            ),
            // The one that proves it is not just the separators: the `_` in
            // `2609_Exhibition` is folded to `-` too.
            (
                "D:\\Git\\TouchDesigner\\2609_Exhibition",
                "D--Git-TouchDesigner-2609-Exhibition",
            ),
        ] {
            assert_eq!(claude_project_dir_name(cwd), dir, "mangling {cwd}");
            assert!(claude_dir_matches(cwd, dir), "matching {cwd}");
        }
    }

    #[test]
    fn claude_mangling_folds_dots_spaces_and_forward_slashes() {
        assert_eq!(
            claude_project_dir_name("/home/alice/my project/.config"),
            "-home-alice-my-project--config"
        );
        assert_eq!(claude_project_dir_name("C:/Git/a.b"), "C--Git-a-b");
    }

    #[test]
    fn claude_mangling_is_per_utf16_code_unit() {
        // The CLI's regex has no `/u` flag, so JS walks UTF-16 code units and
        // an astral character (here U+1F600) becomes two dashes, not one.
        assert_eq!(claude_project_dir_name("a\u{1F600}b"), "a--b");
        // A BMP non-ASCII character is one code unit, so one dash.
        assert_eq!(claude_project_dir_name("a\u{AC00}b"), "a-b");
    }

    #[test]
    fn claude_dir_matching_folds_case_only_for_windows_paths() {
        // Rule 15: a drive path is one directory however it is cased.
        assert!(claude_dir_matches("D:\\Git\\ymux", "d--git-ymux"));
        assert!(claude_dir_matches("d:/git/YMUX", "D--Git-ymux"));
        // A POSIX path is not: `/srv/A` and `/srv/a` are two directories, and
        // folding them would silently merge distinct projects.
        assert!(claude_dir_matches("/srv/A", "-srv-A"));
        assert!(!claude_dir_matches("/srv/A", "-srv-a"));
    }

    #[test]
    fn claude_dir_matching_absorbs_nfd_vs_nfc() {
        // macOS reports decomposed filenames. "한" is one UTF-16 code unit
        // composed and three decomposed, so the same directory mangles to a
        // different number of dashes depending on who spelled it. The key
        // collapses dash runs; the in-file `cwd` check decides the rest.
        let nfc = "D:\\Git\\\u{D55C}\u{AE00}";
        let nfd = "D:\\Git\\\u{1112}\u{1161}\u{AB03}";
        let dir_from_nfc = claude_project_dir_name(nfc);
        assert!(
            claude_dir_matches(nfd, &dir_from_nfc),
            "{nfd} should match the directory {dir_from_nfc} spelled from NFC"
        );
    }

    #[test]
    fn parse_claude_head_reads_a_real_transcript_head() {
        // Verbatim shape of a real `~/.claude/projects/D--Git-ymux/*.jsonl`
        // head: four control records with no `cwd`, then the first
        // conversation record that carries both fields.
        let head = concat!(
            r#"{"type":"last-prompt","leafUuid":"f76b0648","sessionId":"20aebce7"}"#,
            "\n",
            r#"{"type":"mode","mode":"normal","sessionId":"20aebce7"}"#,
            "\n",
            r#"{"type":"permission-mode","permissionMode":"bypassPermissions","sessionId":"20aebce7"}"#,
            "\n",
            r#"{"type":"atis-latch","atis":"43c31c4f","sessionId":"20aebce7"}"#,
            "\n",
            r#"{"parentUuid":null,"type":"attachment","timestamp":"2026-09-18T12:31:01.889Z","userType":"external","entrypoint":"cli","cwd":"D:\\Git\\ymux","sessionId":"20aebce7","version":"2.1.276","gitBranch":"main"}"#,
            "\n",
        );
        let meta = parse_claude_head(head);
        assert_eq!(meta.cwd.as_deref(), Some("D:\\Git\\ymux"));
        assert_eq!(meta.entrypoint.as_deref(), Some("cli"));
    }

    #[test]
    fn parse_claude_head_survives_junk_and_missing_fields() {
        assert_eq!(parse_claude_head(""), ClaudeMeta::default());
        assert_eq!(
            parse_claude_head("not json\n{\"type\":\"mode\"}\n"),
            ClaudeMeta::default()
        );
    }

    #[test]
    fn parse_codex_meta_reads_a_real_session_meta_line() {
        // Trimmed from a real `~/.codex/sessions/2026/09/23/rollout-*.jsonl`.
        let line = r#"{"timestamp":"2026-09-23T01:54:14.590Z","ordinal":0,"type":"session_meta","payload":{"session_id":"01a07644-42b3-7183-a7fd-70379b88af1f","id":"01a07644-42b3-7183-a7fd-70379b88af1f","timestamp":"2026-09-23T01:54:14.479Z","cwd":"C:\\Git\\Unity\\CubeStealthEscape","originator":"codex-tui","cli_version":"0.155.1","source":"cli","thread_source":"user"}}"#;
        let meta = parse_codex_meta(line).expect("real session_meta must parse");
        assert_eq!(meta.id, "01a07644-42b3-7183-a7fd-70379b88af1f");
        // Rule 15's point: the field really is a Windows path with backslashes.
        assert_eq!(meta.cwd, "C:\\Git\\Unity\\CubeStealthEscape");
        assert_eq!(meta.source.as_deref(), Some("cli"));
        assert!(codex_is_resumable(&meta));
    }

    #[test]
    fn a_codex_subagent_rollout_is_not_resumable() {
        // The real shape: `source` is an object, and `session_id` is the
        // *parent* thread — resuming it would drop the user into someone
        // else's conversation. 561 of the 847 rollouts here look like this.
        let line = r#"{"timestamp":"2026-09-23T01:54:14.590Z","type":"session_meta","payload":{"session_id":"01a07644-42b3-7183-a7fd-70379b88af1f","id":"01a0cbf8-7b21-7d50-b2b3-1cef6aba1698","parent_thread_id":"01a07644-42b3-7183-a7fd-70379b88af1f","cwd":"C:\\Git\\Unity\\CubeStealthEscape","originator":"codex-tui","source":{"subagent":{"depth":1}},"thread_source":"subagent"}}"#;
        let meta = parse_codex_meta(line).expect("parses");
        // `payload.id`, never `payload.session_id`.
        assert_eq!(meta.id, "01a0cbf8-7b21-7d50-b2b3-1cef6aba1698");
        assert_eq!(meta.source, None, "an object source reads back as None");
        assert!(!codex_is_resumable(&meta));
    }

    #[test]
    fn a_codex_exec_rollout_is_not_resumable() {
        // `codex exec` is non-interactive; 167 rollouts here. It also has no
        // `session_id` at all, which is why `payload.id` is the primary.
        let line = r#"{"type":"session_meta","payload":{"id":"019d83fd-05f3-7282-a670-9f09375875b7","cwd":"D:\\Git\\ymux","originator":"codex_exec","source":"exec"}}"#;
        let meta = parse_codex_meta(line).expect("parses");
        assert_eq!(meta.id, "019d83fd-05f3-7282-a670-9f09375875b7");
        assert!(!codex_is_resumable(&meta));
    }

    /// First lines shaped like codex-cli 0.166 writes them (key structure of
    /// real ones; every value is made up).
    fn modern_meta(id: &str, cwd: &str, originator: &str, source: &str) -> String {
        format!(
            r#"{{"timestamp":"2026-11-20T00:16:24.000Z","ordinal":0,"type":"session_meta","payload":{{"session_id":"{id}","id":"{id}","timestamp":"2026-11-20T00:16:23.900Z","cwd":{cwd},"runtime_workspace_roots":[],"originator":"{originator}","cli_version":"0.166.0","source":{source},"model_provider":"openai","base_instructions":{{"text":"x"}},"history_mode":"full","multi_agent_version":2,"context_window":1,"git":{{}}}}}}"#,
            cwd = serde_json::Value::from(cwd),
        )
    }

    const MODERN_ID: &str = "01a1f64f-c166-7a61-8806-767f14218193";

    #[test]
    fn a_modern_tui_rollout_reads_as_resumable_despite_source_vscode() {
        // codex-cli 0.160.1+ stamps the interactive TUI with source "vscode".
        let line = modern_meta(MODERN_ID, "/w", "codex-tui", "\"vscode\"");
        let meta = parse_codex_meta(&line).expect("parses");
        assert_eq!(meta.originator.as_deref(), Some("codex-tui"));
        assert_eq!(meta.source.as_deref(), Some("vscode"));
        assert!(codex_is_resumable(&meta));
    }

    #[test]
    fn other_codex_front_ends_are_not_resumable() {
        for (originator, source) in [
            ("Codex Desktop", "\"vscode\""),
            ("Claude Code", "\"vscode\""),
            ("codex_vscode", "\"vscode\""),
            ("codex_exec", "\"exec\""),
            ("codex-tui", r#"{"subagent":{"depth":1}}"#),
            ("something-new", "\"vscode\""),
            ("codex-tui", "\"exec\""),
            ("codex-tui", "\"mcp\""),
            ("codex-tui", "\"\""),
        ] {
            let line = modern_meta(MODERN_ID, "/w", originator, source);
            let meta = parse_codex_meta(&line).expect("parses");
            assert!(!codex_is_resumable(&meta), "{originator} / {source}");
        }
    }

    #[test]
    fn codex_history_keeps_the_latest_prompt_per_session() {
        let a = "01a1f64f-0000-7000-8000-00000000000a";
        let b = "01a1f64f-0000-7000-8000-00000000000b";
        let line = |id: &str, ts: u64| format!(r#"{{"session_id":"{id}","ts":{ts},"text":"x"}}"#);
        let text = [
            line(a, 30),
            "not json".to_string(),
            line("../x", 99),
            format!(r#"{{"session_id":"{b}"}}"#),
            line(b, 20),
            line(a, 10),
        ]
        .join("\n");
        let many: Vec<String> = (0..40).rev().map(|ts| line(a, ts)).collect();
        let times = parse_codex_history_times(&many.join("\n"));
        assert_eq!(times[a], (8..40).collect::<Vec<u64>>());

        let got = parse_codex_history(&text);
        assert_eq!(got.len(), 2);
        assert_eq!((got.get(a), got.get(b)), (Some(&30), Some(&20)));

        let dir = tempdir("codex-history");
        assert!(read_codex_history(&dir).is_empty(), "missing file");
        // The cap falls inside the first line, in the middle of a character.
        let cut = format!(
            r#"{{"session_id":"{a}","ts":30,"text":"{}"}}"#,
            "한".repeat(400_000)
        );
        let body = format!("{cut}\n{}\n", line(b, 20));
        std::fs::write(dir.join("history.jsonl"), body).expect("write");
        let got = read_codex_history(&dir);
        assert_eq!(got.len(), 1);
        assert_eq!(got.get(b), Some(&20));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn codex_candidates_carry_when_they_were_last_prompted() {
        let home = tempdir("codex-prompted");
        let id = "01a1f64f-0000-7000-8000-00000000000a";
        write(
            &home.join(format!("sessions/2026/11/20/rollout-{id}.jsonl")),
            &format!(
                r#"{{"type":"session_meta","payload":{{"id":"{id}","cwd":"/w/proj","source":"cli"}}}}"#
            ),
        );
        write(
            &home.join("history.jsonl"),
            &format!(r#"{{"session_id":"{id}","ts":1234,"text":"x"}}"#),
        );
        let found = candidate_sessions_in(AgentKind::Codex, home.to_str().unwrap(), "/w/proj");
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].prompted, Some(1234));
        let _ = std::fs::remove_dir_all(&home);
    }

    /// Windows keeps a directory entry's time stale while the file is written
    /// elsewhere (an open handle; here, deterministically, a second link).
    #[test]
    fn a_rollout_prompted_lately_is_dated_by_the_file_not_the_listing() {
        use std::io::Write;
        let home = tempdir("codex-stale");
        let id = "01a1f64f-0000-7000-8000-00000000000a";
        let other = home.join("elsewhere.jsonl");
        write(
            &other,
            &format!(
                "{{\"type\":\"session_meta\",\"payload\":{{\"id\":\"{id}\",\"cwd\":\"/w/proj\",\"source\":\"cli\"}}}}\n"
            ),
        );
        let old = SystemTime::now() - FRESH_WINDOW * 3;
        std::fs::File::options()
            .write(true)
            .open(&other)
            .and_then(|f| f.set_modified(old))
            .expect("age");
        let day = home.join("sessions/2026/11/20");
        std::fs::create_dir_all(&day).expect("mkdir");
        std::fs::hard_link(&other, day.join(format!("rollout-{id}.jsonl"))).expect("link");
        std::fs::File::options()
            .append(true)
            .open(&other)
            .and_then(|mut f| f.write_all(b"{}\n"))
            .expect("append");
        let now = SystemTime::now()
            .duration_since(SystemTime::UNIX_EPOCH)
            .expect("clock")
            .as_secs();
        write(
            &home.join("history.jsonl"),
            &format!(r#"{{"session_id":"{id}","ts":{now},"text":"x"}}"#),
        );
        let found = candidate_sessions_in(AgentKind::Codex, home.to_str().unwrap(), "/w/proj");
        assert_eq!(found.len(), 1);
        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn codex_candidates_keeps_only_the_interactive_tui_rollout() {
        let root = tempdir("codex-five");
        let now = SystemTime::now();
        let cwd = "/w/proj";
        let day = root.join("2026/11/20");
        let cases = [
            (
                "01a1f64f-0000-7000-8000-000000000001",
                "codex-tui",
                "\"vscode\"",
            ),
            (
                "01a1f64f-0000-7000-8000-000000000002",
                "Codex Desktop",
                "\"vscode\"",
            ),
            (
                "01a1f64f-0000-7000-8000-000000000003",
                "Claude Code",
                "\"vscode\"",
            ),
            (
                "01a1f64f-0000-7000-8000-000000000004",
                "codex_vscode",
                "\"vscode\"",
            ),
            (
                "01a1f64f-0000-7000-8000-000000000005",
                "codex_exec",
                "\"exec\"",
            ),
            (
                "01a1f64f-0000-7000-8000-000000000006",
                "codex-tui",
                r#"{"subagent":{"depth":1}}"#,
            ),
        ];
        for (id, originator, source) in cases {
            let f = day.join(format!("rollout-2026-11-20T09-16-24-{id}.jsonl"));
            write(
                &f,
                &format!("{}\n", modern_meta(id, cwd, originator, source)),
            );
        }
        let found = codex_candidates(&root, cwd, now);
        let ids: Vec<&str> = found.iter().map(|d| d.session_id.as_str()).collect();
        assert_eq!(ids, vec!["01a1f64f-0000-7000-8000-000000000001"]);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn parse_codex_meta_rejects_a_non_meta_first_line() {
        assert_eq!(parse_codex_meta(r#"{"type":"event_msg"}"#), None);
        assert_eq!(parse_codex_meta("garbage"), None);
        assert_eq!(
            parse_codex_meta(r#"{"type":"session_meta","payload":{"id":"a-1"}}"#),
            None,
            "no cwd means nothing to match against"
        );
    }

    fn write(path: &Path, body: &str) {
        std::fs::create_dir_all(path.parent().unwrap()).expect("mkdir");
        std::fs::write(path, body).expect("write");
    }

    fn claude_transcript(cwd: &str, entrypoint: &str) -> String {
        format!(
            "{}\n{}\n",
            r#"{"type":"mode","mode":"normal"}"#,
            serde_json::json!({
                "type": "user",
                "entrypoint": entrypoint,
                "cwd": cwd,
            })
        )
    }

    #[test]
    fn claude_scan_picks_the_newest_transcript_for_the_cwd() {
        let root = tempdir("claude-newest");
        let proj = root.join("D--Git-ymux");
        let old = proj.join("aaaaaaaa-0000-0000-0000-000000000001.jsonl");
        let new = proj.join("bbbbbbbb-0000-0000-0000-000000000002.jsonl");
        write(&old, &claude_transcript("D:\\Git\\ymux", "cli"));
        write(&new, &claude_transcript("D:\\Git\\ymux", "cli"));
        let now = SystemTime::now();
        filetime_set(&old, now - Duration::from_secs(3600));
        filetime_set(&new, now - Duration::from_secs(60));

        let found =
            newest_claude_session(&root, "D:\\Git\\ymux", now, &none()).expect("should find one");
        assert_eq!(found.session_id, "bbbbbbbb-0000-0000-0000-000000000002");
        assert_eq!(found.cwd, "D:\\Git\\ymux");

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn claude_scan_ignores_subagent_transcripts_and_the_desktop_app() {
        let root = tempdir("claude-filter");
        let proj = root.join("D--Git-ymux");
        let now = SystemTime::now();
        // A subagent transcript, in the nested directory the CLI really uses.
        let sub = proj
            .join("cccccccc-0000-0000-0000-000000000003")
            .join("subagents")
            .join("agent-a0d95a789b278dd14.jsonl");
        write(&sub, &claude_transcript("D:\\Git\\ymux", "cli"));
        filetime_set(&sub, now - Duration::from_secs(10));
        // A desktop-app session, at the top level but never in a terminal.
        let desk = proj.join("dddddddd-0000-0000-0000-000000000004.jsonl");
        write(&desk, &claude_transcript("D:\\Git\\ymux", "claude-desktop"));
        filetime_set(&desk, now - Duration::from_secs(20));

        assert_eq!(
            newest_claude_session(&root, "D:\\Git\\ymux", now, &none()),
            None
        );
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn claude_scan_rejects_a_directory_whose_in_file_cwd_disagrees() {
        // Mangling folds `_`, `.` and `-` together, so `Gadodaeng_3rd_2` and
        // `Gadodaeng-3rd-2` share a directory name. The in-file `cwd` is what
        // actually decides, via `ypath::same_path`.
        let root = tempdir("claude-collide");
        let proj = root.join("D--git-Project-Gadodaeng-3rd-2");
        let f = proj.join("eeeeeeee-0000-0000-0000-000000000005.jsonl");
        write(
            &f,
            &claude_transcript("D:\\git\\Project\\Gadodaeng_3rd_2", "cli"),
        );
        let now = SystemTime::now();
        filetime_set(&f, now - Duration::from_secs(10));

        assert_eq!(
            newest_claude_session(&root, "D:\\git\\Project\\Gadodaeng-3rd-2", now, &none()),
            None,
            "a different real directory must not match"
        );
        let found = newest_claude_session(&root, "d:/git/project/gadodaeng_3rd_2", now, &none())
            .expect("the real one matches, case and separators folded (rule 15)");
        assert_eq!(found.session_id, "eeeeeeee-0000-0000-0000-000000000005");
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn claude_scan_ignores_a_transcript_older_than_the_window() {
        let root = tempdir("claude-stale");
        let f = root
            .join("D--Git-ymux")
            .join("ffffffff-0000-0000-0000-000000000006.jsonl");
        write(&f, &claude_transcript("D:\\Git\\ymux", "cli"));
        let now = SystemTime::now();
        filetime_set(&f, now - FRESH_WINDOW - Duration::from_secs(60));
        assert_eq!(
            newest_claude_session(&root, "D:\\Git\\ymux", now, &none()),
            None
        );
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn codex_scan_walks_the_date_tree_and_picks_the_newest_cli_session() {
        let root = tempdir("codex-newest");
        let now = SystemTime::now();
        let meta = |id: &str, cwd: &str, source: serde_json::Value| {
            serde_json::json!({
                "type": "session_meta",
                "payload": { "id": id, "session_id": id, "cwd": cwd, "source": source }
            })
            .to_string()
        };
        // An older CLI session in one day directory...
        let a = root
            .join("2026/09/21")
            .join("rollout-2026-09-21T10-00-00-01a00000-0000-0000-0000-00000000000a.jsonl");
        write(
            &a,
            &meta(
                "01a00000-0000-0000-0000-00000000000a",
                "D:\\Git\\ymux",
                serde_json::json!("cli"),
            ),
        );
        filetime_set(&a, now - Duration::from_secs(7200));
        // ...and a newer one in another. A resumed session keeps appending to
        // its original file, so its mtime outruns its directory's date — the
        // reason the walk cannot narrow by directory date.
        let b = root
            .join("2026/09/20")
            .join("rollout-2026-09-20T10-00-00-01a00000-0000-0000-0000-00000000000b.jsonl");
        write(
            &b,
            &meta(
                "01a00000-0000-0000-0000-00000000000b",
                "D:\\Git\\ymux",
                serde_json::json!("cli"),
            ),
        );
        filetime_set(&b, now - Duration::from_secs(60));
        // A subagent rollout, newer than both, for the same cwd.
        let c = root
            .join("2026/09/23")
            .join("rollout-2026-09-23T10-00-00-01a00000-0000-0000-0000-00000000000c.jsonl");
        write(
            &c,
            &meta(
                "01a00000-0000-0000-0000-00000000000c",
                "D:\\Git\\ymux",
                serde_json::json!({ "subagent": { "depth": 1 } }),
            ),
        );
        filetime_set(&c, now - Duration::from_secs(5));
        // A CLI session for a different directory, newest of all.
        let d = root
            .join("2026/09/23")
            .join("rollout-2026-09-23T11-00-00-01a00000-0000-0000-0000-00000000000d.jsonl");
        write(
            &d,
            &meta(
                "01a00000-0000-0000-0000-00000000000d",
                "C:\\Git\\ScoreServer",
                serde_json::json!("cli"),
            ),
        );
        filetime_set(&d, now - Duration::from_secs(1));

        let found =
            newest_codex_session(&root, "D:\\Git\\ymux", now, &none()).expect("should find one");
        assert_eq!(found.session_id, "01a00000-0000-0000-0000-00000000000b");
        // Case and separators fold for a drive path (rule 15).
        let found2 =
            newest_codex_session(&root, "d:/git/YMUX", now, &none()).expect("same directory");
        assert_eq!(found2.session_id, found.session_id);

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn codex_scan_returns_nothing_when_no_cwd_matches() {
        let root = tempdir("codex-miss");
        let now = SystemTime::now();
        let f = root
            .join("2026/09/23")
            .join("rollout-2026-09-23T10-00-00-01a00000-0000-0000-0000-00000000000e.jsonl");
        write(
            &f,
            &serde_json::json!({
                "type": "session_meta",
                "payload": {
                    "id": "01a00000-0000-0000-0000-00000000000e",
                    "cwd": "/srv/other",
                    "source": "cli"
                }
            })
            .to_string(),
        );
        filetime_set(&f, now - Duration::from_secs(5));
        assert_eq!(newest_codex_session(&root, "/srv/mine", now, &none()), None);
        // A POSIX path is case-sensitive: `/srv/Other` is a different place.
        assert_eq!(
            newest_codex_session(&root, "/srv/Other", now, &none()),
            None
        );
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn a_claimed_transcript_is_skipped_so_two_panes_keep_their_own() {
        // Two panes in one directory. Without the exclusion the second pane's
        // rescan returns the same newest transcript the first already holds —
        // and worse, the *first* pane's next rescan picks up the second's
        // newer conversation.
        let root = tempdir("claude-claimed");
        let proj = root.join("D--Git-ymux");
        let mine = "aaaaaaaa-0000-0000-0000-000000000001";
        let theirs = "bbbbbbbb-0000-0000-0000-000000000002";
        let now = SystemTime::now();
        for (id, age) in [(mine, 600u64), (theirs, 60)] {
            let f = proj.join(format!("{id}.jsonl"));
            write(&f, &claude_transcript("D:\\Git\\ymux", "cli"));
            filetime_set(&f, now - Duration::from_secs(age));
        }
        // Nothing claimed: the newest wins.
        assert_eq!(
            newest_claude_session(&root, "D:\\Git\\ymux", now, &none()).map(|d| d.session_id),
            Some(theirs.to_string())
        );
        // With the newest claimed by another pane, this one keeps its own.
        let claimed: HashSet<String> = [theirs.to_string()].into_iter().collect();
        assert_eq!(
            newest_claude_session(&root, "D:\\Git\\ymux", now, &claimed).map(|d| d.session_id),
            Some(mine.to_string())
        );
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn codex_scan_skips_a_claimed_rollout() {
        let root = tempdir("codex-claimed");
        let now = SystemTime::now();
        let mine = "01a00000-0000-0000-0000-00000000001a";
        let theirs = "01a00000-0000-0000-0000-00000000001b";
        for (id, age) in [(mine, 600u64), (theirs, 60)] {
            let f = root
                .join("2026/09/23")
                .join(format!("rollout-2026-09-23T10-00-00-{id}.jsonl"));
            write(
                &f,
                &serde_json::json!({
                    "type": "session_meta",
                    "payload": { "id": id, "cwd": "D:\\Git\\ymux", "source": "cli" }
                })
                .to_string(),
            );
            filetime_set(&f, now - Duration::from_secs(age));
        }
        let claimed: HashSet<String> = [theirs.to_string()].into_iter().collect();
        assert_eq!(
            newest_codex_session(&root, "D:\\Git\\ymux", now, &claimed).map(|d| d.session_id),
            Some(mine.to_string())
        );
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn claude_transcript_is_found_by_id_whatever_the_cwd_was_spelled_like() {
        // A hook-borne record carries the shell's OSC 7 spelling, which from
        // Git Bash is `/d/Git/ymux` — mangling *that* gives `-d-Git-ymux`,
        // a directory that does not exist. Searching by id finds it anyway.
        let root = tempdir("claude-exists");
        let id = "aaaaaaaa-0000-0000-0000-00000000000f";
        write(
            &root.join("D--Git-ymux").join(format!("{id}.jsonl")),
            &claude_transcript("D:\\Git\\ymux", "cli"),
        );
        assert!(transcript_exists_under(AgentKind::Claude, &root, id, ""));
        assert!(!transcript_exists_under(
            AgentKind::Claude,
            &root,
            "cccccccc-0000-0000-0000-00000000000f",
            ""
        ));
        // And it refuses an id that is not safe to build a filename from.
        assert!(!transcript_exists_under(
            AgentKind::Claude,
            &root,
            "../evil",
            ""
        ));
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn codex_transcript_is_found_by_id_even_when_a_newer_session_exists() {
        // The filename embeds a timestamp before the id, so there is no path
        // to rebuild; and "is this still the newest session here?" would
        // decline a good resume the moment any later Codex run touched the
        // same directory.
        let root = tempdir("codex-exists");
        let mine = "01a00000-0000-0000-0000-00000000002a";
        let newer = "01a00000-0000-0000-0000-00000000002b";
        for (id, day) in [(mine, "2026/09/20"), (newer, "2026/09/23")] {
            write(
                &root
                    .join(day)
                    .join(format!("rollout-2026-09-20T10-00-00-{id}.jsonl")),
                "{}",
            );
        }
        assert!(transcript_exists_under(AgentKind::Codex, &root, mine, ""));
        assert!(transcript_exists_under(AgentKind::Codex, &root, newer, ""));
        assert!(!transcript_exists_under(
            AgentKind::Codex,
            &root,
            "01a00000-0000-0000-0000-00000000002c",
            ""
        ));
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn the_existence_check_is_one_stat_when_the_cwd_says_where_to_look() {
        let root = tempdir("claude-exists-fast");
        let id = "aaaaaaaa-0000-0000-0000-00000000001f";
        for n in 0..20 {
            std::fs::create_dir_all(root.join(format!("C--other-{n}"))).expect("mkdir");
        }
        write(
            &root.join("D--Work-proj").join(format!("{id}.jsonl")),
            &claude_transcript("D:\\Work\\proj", "cli"),
        );
        // No directory walk allowed at all: only the derived path is tried.
        assert!(transcript_exists_within(
            AgentKind::Claude,
            &root,
            id,
            "D:\\Work\\proj",
            0
        ));
        // A hint spelled differently (Git Bash's OSC 7) misses the fast path
        // and falls back to the bounded walk.
        assert!(!transcript_exists_within(
            AgentKind::Claude,
            &root,
            id,
            "/d/Work/proj",
            0
        ));
        assert!(transcript_exists_within(
            AgentKind::Claude,
            &root,
            id,
            "/d/Work/proj",
            100
        ));
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn the_codex_existence_check_walks_newest_first_and_is_bounded() {
        let root = tempdir("codex-exists-bounded");
        let recent = "01a00000-0000-0000-0000-00000000003a";
        // Many old days, and the session in the newest one.
        for day in 1..=28 {
            std::fs::create_dir_all(root.join(format!("2025/01/{day:02}"))).expect("mkdir");
        }
        write(
            &root
                .join("2026/09/23")
                .join(format!("rollout-2026-09-23T10-00-00-{recent}.jsonl")),
            "{}",
        );
        // Found with a budget far below the size of the tree...
        assert!(transcript_exists_within(
            AgentKind::Codex,
            &root,
            recent,
            "",
            8
        ));
        // ...and a budget of nothing finds nothing, rather than walking on.
        assert!(!transcript_exists_within(
            AgentKind::Codex,
            &root,
            recent,
            "",
            1
        ));
        let _ = std::fs::remove_dir_all(&root);
    }

    fn codex_rollout(root: &Path, id: &str, cwd: &str) {
        let f = root
            .join("2026/10/01")
            .join(format!("rollout-2026-10-01T10-00-00-{id}.jsonl"));
        write(
            &f,
            &serde_json::json!({
                "type": "session_meta",
                "payload": { "id": id, "session_id": id, "cwd": cwd, "source": "cli" }
            })
            .to_string(),
        );
    }

    #[test]
    fn codex_rollout_path_names_the_file_and_rejects_bad_ids() {
        let root = tempdir("rollout-path");
        let id = "01a00000-0000-0000-0000-00000000000f";
        codex_rollout(&root, id, "/x");
        let path = codex_rollout_path(&root, id).expect("found");
        assert!(path.is_file());
        assert!(path.to_string_lossy().ends_with(&format!("-{id}.jsonl")));
        assert_eq!(
            codex_rollout_path(&root, "01a00000-0000-0000-0000-0000000000ff"),
            None
        );
        assert_eq!(codex_rollout_path(&root, "../../etc"), None);
        assert_eq!(codex_rollout_path(&root, ""), None);
        let _ = std::fs::remove_dir_all(&root);
    }

    const AGY_FIRST: &str = r#"{"step_index":0,"source":"USER_EXPLICIT","type":"USER_INPUT","status":"DONE","created_at":"2026-12-09T10:00:00Z","content":"x"}"#;
    const AGY_A: &str = "aaaaaaaa-0000-0000-0000-00000000000a";
    const AGY_B: &str = "bbbbbbbb-0000-0000-0000-00000000000b";
    const AGY_C: &str = "cccccccc-0000-0000-0000-00000000000c";

    #[test]
    fn agy_transcript_lookup_finds_only_the_full_transcript() {
        let root = tempdir("agy-lookup");
        write(&agy_transcript_path(&root, AGY_A), "{}\n");
        assert_eq!(
            transcript_lookup(AgentKind::Agy, &root, AGY_A, "", 100).unwrap(),
            Some(agy_transcript_path(&root, AGY_A))
        );
        write(
            &root
                .join(AGY_B)
                .join(".system_generated/logs/transcript.jsonl"),
            "{}\n",
        );
        assert_eq!(
            transcript_lookup(AgentKind::Agy, &root, AGY_B, "", 100).unwrap(),
            None
        );
        assert_eq!(
            transcript_lookup(AgentKind::Agy, &root, "../x", "", 100).unwrap(),
            None
        );
        assert_eq!(
            transcript_root(AgentKind::Agy, "/c"),
            Path::new("/c").join("brain")
        );
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn agy_candidates_take_created_from_the_first_line() {
        let root = tempdir("agy-cands");
        write(
            &agy_transcript_path(&root, AGY_A),
            &format!("{AGY_FIRST}\n"),
        );
        std::fs::create_dir_all(root.join(AGY_B)).expect("mkdir");
        write(
            &agy_transcript_path(&root, "not-an-id"),
            &format!("{AGY_FIRST}\n"),
        );
        write(&agy_transcript_path(&root, AGY_C), "{\"step_index\":0}\n");
        let mut found = agy_candidates(&root, "/pane", SystemTime::now());
        found.sort_by(|a, b| a.session_id.cmp(&b.session_id));
        let got: Vec<(&str, &str, Option<u64>)> = found
            .iter()
            .map(|d| (d.session_id.as_str(), d.cwd.as_str(), d.created))
            .collect();
        assert_eq!(
            got,
            vec![
                (AGY_A, "/pane", parse_rfc3339_secs("2026-12-09T10:00:00Z")),
                (AGY_C, "/pane", None),
            ]
        );
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn parse_agy_created_reads_whole_seconds() {
        assert_eq!(
            parse_agy_created(AGY_FIRST),
            parse_rfc3339_secs("2026-12-09T10:00:00Z")
        );
        assert!(parse_agy_created(AGY_FIRST).is_some());
        assert_eq!(parse_agy_created("{}"), None);
        assert_eq!(parse_agy_created("not json"), None);
        assert_eq!(parse_agy_created(r#"{"created_at":5}"#), None);
    }

    #[test]
    fn candidates_come_only_from_the_given_config_dir() {
        let base = tempdir("cand-dirs");
        let (a, b) = (base.join("a"), base.join("b"));
        let (ca, cb) = (a.display().to_string(), b.display().to_string());
        let (id_a, id_b) = (
            "aaaaaaaa-0000-0000-0000-00000000000a",
            "bbbbbbbb-0000-0000-0000-00000000000b",
        );
        for (dir, id) in [(&a, id_a), (&b, id_b)] {
            write(
                &dir.join("projects/D--Git-ymux").join(format!("{id}.jsonl")),
                &claude_transcript("D:\\Git\\ymux", "cli"),
            );
        }
        let cwd = "D:\\Git\\ymux";
        let ids = |v: Vec<DiskSession>| v.into_iter().map(|d| d.session_id).collect::<Vec<_>>();
        assert_eq!(
            ids(candidate_sessions_in(AgentKind::Claude, &ca, cwd)),
            [id_a]
        );
        assert_eq!(
            ids(candidate_sessions_in(AgentKind::Claude, &cb, cwd)),
            [id_b]
        );
        assert!(candidate_sessions_in(AgentKind::Claude, "", cwd).is_empty());
        assert!(candidate_sessions_in(AgentKind::Codex, &ca, cwd).is_empty());

        let (x, y) = (
            "01a00000-0000-0000-0000-0000000000a1",
            "01a00000-0000-0000-0000-0000000000b2",
        );
        codex_rollout(&a.join("sessions"), x, cwd);
        codex_rollout(&b.join("sessions"), y, cwd);
        assert_eq!(ids(candidate_sessions_in(AgentKind::Codex, &ca, cwd)), [x]);
        assert_eq!(ids(candidate_sessions_in(AgentKind::Codex, &cb, cwd)), [y]);
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn transcript_exists_in_ignores_other_dirs() {
        let base = tempdir("exists-dirs");
        let (a, b) = (base.join("a"), base.join("b"));
        let (ca, cb) = (a.display().to_string(), b.display().to_string());
        let id = "aaaaaaaa-0000-0000-0000-00000000000f";
        write(
            &a.join("projects/D--Git-ymux").join(format!("{id}.jsonl")),
            &claude_transcript("D:\\Git\\ymux", "cli"),
        );
        let cx = "01a00000-0000-0000-0000-0000000000c3";
        codex_rollout(&a.join("sessions"), cx, "D:\\Git\\ymux");
        assert!(transcript_exists_in(AgentKind::Claude, &ca, id, ""));
        assert!(transcript_exists_in(
            AgentKind::Claude,
            &ca,
            id,
            "D:\\Git\\ymux"
        ));
        assert!(!transcript_exists_in(AgentKind::Claude, &cb, id, ""));
        assert!(!transcript_exists_in(AgentKind::Claude, "", id, ""));
        assert!(transcript_exists_in(AgentKind::Codex, &ca, cx, ""));
        assert!(!transcript_exists_in(AgentKind::Codex, &cb, cx, ""));
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn pid_file_probe_takes_first_believable_dir() {
        let base = tempdir("pid-dirs");
        let (a, b, c) = (base.join("a"), base.join("b"), base.join("c"));
        let (ia, ib) = (
            "aaaaaaaa-0000-0000-0000-00000000000a",
            "bbbbbbbb-0000-0000-0000-00000000000b",
        );
        let started = 1_790_212_418_u64;
        let proc = [crate::agent_binding::ProcessKey {
            pid: 4242,
            start_secs: started,
        }];
        let pid_file = |dir: &Path, id: &str, entrypoint: &str| {
            write(
                &dir.join("sessions/4242.json"),
                &serde_json::json!({
                    "pid": 4242, "sessionId": id,
                    "startedAt": (started + 1) * 1000, "entrypoint": entrypoint,
                })
                .to_string(),
            );
        };
        // `a` holds a file about this pid that is not believable (desktop
        // entrypoint); `b` and `c` both hold believable ones.
        pid_file(&a, ia, "claude-desktop");
        pid_file(&b, ib, "cli");
        pid_file(&c, ia, "cli");
        let dirs = |v: &[&Path]| {
            v.iter()
                .map(|p| p.display().to_string())
                .collect::<Vec<_>>()
        };
        let probe = |v: &[&Path]| {
            let owned = dirs(v);
            let refs: Vec<&str> = owned.iter().map(String::as_str).collect();
            claude_pid_file_id_in(&refs, &proc)
        };
        assert_eq!(probe(&[&a, &b, &c]), Some(ib.to_string()));
        assert_eq!(probe(&[&c, &b]), Some(ia.to_string()));
        assert_eq!(probe(&[&a]), None);
        assert_eq!(probe(&[&base.join("missing")]), None);
        assert_eq!(claude_pid_file_id_in(&[], &proc), None);
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn pid_file_of_a_child_process_names_the_session() {
        // Windows: the scan binds the launcher (`node … claude-code`, pid
        // 12), while Claude itself (pid 13) writes `sessions/13.json`.
        let base = tempdir("pid-child");
        let id = "cccccccc-0000-0000-0000-00000000000c";
        let started = 1_790_212_418_u64;
        let file = |pid: u32, id: &str| {
            write(
                &base.join(format!("sessions/{pid}.json")),
                &serde_json::json!({
                    "pid": pid, "sessionId": id,
                    "startedAt": (started + 2) * 1000, "entrypoint": "cli",
                })
                .to_string(),
            );
        };
        file(13, id);
        // A file for a process that is not probed is never read.
        file(99, "dddddddd-0000-0000-0000-00000000000d");
        let dir = base.display().to_string();
        let key = |pid: u32| crate::agent_binding::ProcessKey {
            pid,
            start_secs: started,
        };
        assert_eq!(
            claude_pid_file_id_in(&[&dir], &[key(12), key(13)]),
            Some(id.to_string())
        );
        assert_eq!(claude_pid_file_id_in(&[&dir], &[key(12)]), None);
        // The agent's own file wins over a child's.
        let own = "eeeeeeee-0000-0000-0000-00000000000e";
        file(12, own);
        assert_eq!(
            claude_pid_file_id_in(&[&dir], &[key(12), key(13)]),
            Some(own.to_string())
        );
        let _ = std::fs::remove_dir_all(&base);
    }

    /// The probe list the scan builds, run against real pid files: the
    /// launcher's Claude child is found; a nested `claude -p` and a tool child
    /// that reused a stale file's pid are not.
    #[test]
    fn pid_file_probes_follow_the_launcher_but_not_tools_or_nested_agents() {
        use crate::agent_scan::{ProcEntry, ProcTree};
        let base = tempdir("pid-probes");
        let dir = base.display().to_string();
        let t0 = 1_790_212_418_u64;
        let file = |pid: u32, id: &str, started_secs: u64| {
            write(
                &base.join(format!("sessions/{pid}.json")),
                &serde_json::json!({
                    "pid": pid, "sessionId": id,
                    "startedAt": (started_secs + 1) * 1000, "entrypoint": "cli",
                })
                .to_string(),
            );
        };
        let p = |pid: u32, parent: u32, stem: &str, argv: &[&str], start: u64| ProcEntry {
            pid,
            parent: Some(parent),
            exe_stem: stem.into(),
            argv: argv.iter().map(|a| a.to_string()).collect(),
            start_secs: start,
            cwd: None,
        };
        let real = "aaaaaaaa-0000-0000-0000-00000000000a";
        let nested = "bbbbbbbb-0000-0000-0000-00000000000b";
        let stale = "cccccccc-0000-0000-0000-00000000000c";
        // shell 10 → launcher 12 (node … claude-code) → real claude 50
        //   → bash 51 → nested `claude -p` 52; 50 → nested claude 53 directly.
        let procs = vec![
            p(10, 1, "bash", &["bash"], t0 - 100),
            p(
                12,
                10,
                "node",
                &["node", "/n/@anthropic-ai/claude-code/cli.js"],
                t0,
            ),
            p(50, 12, "claude", &["claude"], t0 + 1),
            p(51, 50, "bash", &["bash", "-c", "claude -p hi"], t0 + 30),
            p(52, 51, "claude", &["claude", "-p", "hi"], t0 + 30),
            p(53, 50, "claude", &["claude", "-p", "x"], t0 + 40),
        ];
        let tree = ProcTree::new(&procs);
        let lead = tree.agent_proc_under(10).expect("agent").1;
        let probes = tree.claude_probes(lead);
        // Nested agents write believable files too; none of them is probed.
        file(52, nested, t0 + 30);
        file(53, nested, t0 + 40);
        assert_eq!(claude_pid_file_id_in(&[&dir], &probes), None);
        file(50, real, t0 + 1);
        assert_eq!(
            claude_pid_file_id_in(&[&dir], &probes),
            Some(real.to_string())
        );

        // The real Claude is the lead and has no file yet; its bash tool child
        // 61 reused the pid of a dead Claude whose stale file is still there,
        // and the file's start even fits the lead's. Not believed.
        let _ = std::fs::remove_dir_all(base.join("sessions"));
        let procs = vec![
            p(10, 1, "bash", &["bash"], t0 - 100),
            p(60, 10, "claude", &["claude"], t0),
            p(61, 60, "bash", &["bash"], t0 + 5),
        ];
        file(61, stale, t0);
        let tree = ProcTree::new(&procs);
        let lead = tree.agent_proc_under(10).expect("agent").1;
        let probes = tree.claude_probes(lead);
        assert_eq!(claude_pid_file_id_in(&[&dir], &probes), None);
        // A Claude child whose pid reused a stale file's: checked against its
        // own start, not the lead's, so it is rejected too.
        let procs = vec![
            p(10, 1, "bash", &["bash"], t0 - 100),
            p(
                12,
                10,
                "node",
                &["node", "/n/@anthropic-ai/claude-code/cli.js"],
                t0,
            ),
            p(61, 12, "claude", &["claude"], t0 + 300),
        ];
        let tree = ProcTree::new(&procs);
        let probes = tree.claude_probes(tree.agent_proc_under(10).expect("agent").1);
        assert_eq!(claude_pid_file_id_in(&[&dir], &probes), None);
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn read_head_is_capped() {
        let dir = tempdir("head-cap");
        let f = dir.join("big.jsonl");
        // No newline anywhere: a single line far larger than the cap.
        std::fs::write(&f, "x".repeat(MAX_HEAD_BYTES * 2)).expect("write");
        let head = read_head(&f, 1).expect("should read something");
        assert!(head.len() <= MAX_HEAD_BYTES, "read must stop at the cap");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Real-data gate, read-only (counts only, no paths or text): over this
    /// machine's `~/.codex/sessions`, how many plain rollouts the old
    /// `source == "cli"` rule accepted and how many the current rule does, and
    /// what `codex_candidates` returns for the cwds of the 10 newest ones.
    /// Run: `cargo test --no-default-features --lib -p ymux real_codex_tui_gate -- --ignored --nocapture`
    #[test]
    #[ignore = "reads the real ~/.codex/sessions"]
    fn real_codex_tui_gate() {
        fn walk(dir: &Path, depth: usize, out: &mut Vec<(PathBuf, SystemTime)>, zst: &mut usize) {
            let Ok(entries) = std::fs::read_dir(dir) else {
                return;
            };
            for e in entries.flatten() {
                let p = e.path();
                let Ok(md) = e.metadata() else { continue };
                if md.is_dir() && depth < 4 {
                    walk(&p, depth + 1, out, zst);
                } else if md.is_file()
                    && p.file_name()
                        .and_then(|n| n.to_str())
                        .is_some_and(|n| n.starts_with("rollout-") && n.ends_with(".jsonl.zst"))
                {
                    *zst += 1;
                } else if md.is_file()
                    && p.extension().and_then(|x| x.to_str()) == Some("jsonl")
                    && p.file_name()
                        .and_then(|n| n.to_str())
                        .is_some_and(|n| n.starts_with("rollout-"))
                {
                    out.push((p, md.modified().unwrap_or(SystemTime::UNIX_EPOCH)));
                }
            }
        }
        let home = std::env::var_os("USERPROFILE")
            .or_else(|| std::env::var_os("HOME"))
            .expect("home dir");
        let root = PathBuf::from(home).join(".codex").join("sessions");
        let mut files = Vec::new();
        let mut compressed = 0;
        walk(&root, 0, &mut files, &mut compressed);
        files.sort_by_key(|(_, m)| std::cmp::Reverse(*m));
        let (mut plain, mut parsed, mut before, mut after, mut tui_vscode) = (0, 0, 0, 0, 0);
        let mut cwds: Vec<String> = Vec::new();
        for (i, (p, _)) in files.iter().enumerate() {
            plain += 1;
            let Some(head) = read_head(p, 1) else {
                continue;
            };
            let Some(meta) = parse_codex_meta(head.trim_end()) else {
                continue;
            };
            parsed += 1;
            before += usize::from(meta.source.as_deref() == Some("cli"));
            after += usize::from(codex_is_resumable(&meta));
            tui_vscode += usize::from(
                meta.originator.as_deref() == Some("codex-tui")
                    && meta.source.as_deref() == Some("vscode"),
            );
            if i < 10 && !cwds.contains(&meta.cwd) {
                cwds.push(meta.cwd);
            }
        }
        // Within the 24 h freshness window, as the app asks.
        let now = SystemTime::now();
        let candidates: usize = cwds
            .iter()
            .map(|c| codex_candidates(&root, c, now).len())
            .sum();
        println!(
            "codex gate: only plain .jsonl rollouts are examined; compressed .jsonl.zst \
             rollouts are skipped (plain={plain} compressed_skipped={compressed})"
        );
        println!(
            "codex gate: plain_rollouts={plain} parsed={parsed} accepted_before={before} \
             accepted_now={after} tui_with_source_vscode={tui_vscode} \
             newest10_distinct_cwds={} codex_candidates_fresh_total={candidates}",
            cwds.len()
        );
    }

    /// Set a file's mtime. `std::fs` has no portable setter, so this goes
    /// through the platform APIs directly — the scan is mtime-driven, and a
    /// test that cannot control mtime cannot test it.
    fn filetime_set(path: &Path, when: SystemTime) {
        let file = std::fs::OpenOptions::new()
            .write(true)
            .open(path)
            .expect("open for mtime");
        set_mtime(&file, when);
    }

    #[cfg(windows)]
    fn set_mtime(file: &std::fs::File, when: SystemTime) {
        use std::os::windows::io::AsRawHandle;
        let d = when
            .duration_since(SystemTime::UNIX_EPOCH)
            .expect("post-epoch");
        // FILETIME: 100 ns ticks since 1601-01-01, which is 11644473600 s
        // before the Unix epoch.
        let ticks = (d.as_secs() + 11_644_473_600) * 10_000_000 + u64::from(d.subsec_nanos()) / 100;
        #[repr(C)]
        struct FileTime {
            low: u32,
            high: u32,
        }
        extern "system" {
            fn SetFileTime(
                handle: *mut std::ffi::c_void,
                creation: *const FileTime,
                access: *const FileTime,
                write: *const FileTime,
            ) -> i32;
        }
        let ft = FileTime {
            low: (ticks & 0xFFFF_FFFF) as u32,
            high: (ticks >> 32) as u32,
        };
        let ok = unsafe {
            SetFileTime(
                file.as_raw_handle().cast(),
                std::ptr::null(),
                std::ptr::null(),
                &ft,
            )
        };
        assert_ne!(ok, 0, "SetFileTime failed");
    }

    #[cfg(unix)]
    fn set_mtime(file: &std::fs::File, when: SystemTime) {
        use std::os::fd::AsRawFd;
        let d = when
            .duration_since(SystemTime::UNIX_EPOCH)
            .expect("post-epoch");
        #[repr(C)]
        #[derive(Clone, Copy)]
        struct TimeSpec {
            sec: i64,
            nsec: i64,
        }
        extern "C" {
            fn futimens(fd: i32, times: *const TimeSpec) -> i32;
        }
        let ts = TimeSpec {
            sec: d.as_secs() as i64,
            nsec: i64::from(d.subsec_nanos()),
        };
        let times = [ts, ts];
        let ok = unsafe { futimens(file.as_raw_fd(), times.as_ptr()) };
        assert_eq!(ok, 0, "futimens failed");
    }

    #[test]
    fn a_stray_file_among_the_project_folders_is_not_a_read_error() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("stray"), "x").unwrap();
        let found = transcript_lookup(AgentKind::Claude, dir.path(), "abc", "", 100);
        assert!(matches!(found, Ok(None)), "{found:?}");
    }
}
