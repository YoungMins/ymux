//! The subagents of a pane's present conversation and their own transcripts,
//! for the chat view and a paired device (`chat` with `sub`). Where each CLI
//! keeps them:
//! - Claude: `<transcript stem>/subagents/agent-<id>.{meta.json,jsonl}`;
//! - Codex: child rollouts whose `session_meta` names the parent thread, in
//!   the date folders from the parent's day on;
//! - agy: `brain/<id>/` conversations whose first record is a system message
//!   sent by the parent.
//!
//! The list is polled while the view is shown, so what a file said is cached
//! and each call reads a bounded amount. No link is followed.

use std::collections::{HashMap, HashSet};
use std::fs::Metadata;
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::{open, resolve, rfc3339_ms, Binding, OpenErr, Opened, Resolved};
use crate::agent_models::{lines_back, record};
use crate::agent_scan_disk::{AGY_LOG_DIR, AGY_TRANSCRIPT_FILE};
use crate::agent_sessions::{AgentKind, IdSource};
use crate::attach::open_plain_leaf;
use crate::remote::clip::is_format_char;

const LIST_MAX: usize = 50;
/// How long the remote link's worker waits for a listing that holds the lock.
pub(super) const REMOTE_LOCK_WAIT: Duration = Duration::from_millis(300);
/// A subagent with nothing clear about its turn may be working when written to
/// more recently than this.
const RECENT_MS: u64 = 60_000;
/// One whose turn is clearly unfinished (a tool is running) may be quiet for
/// this long; past it, it was killed.
const BUSY_MS: u64 = 15 * 60_000;
/// Bytes one listing may read; what does not fit is read by a later call.
const BUDGET: u64 = 8 * 1024 * 1024;
const META_MAX: u64 = 64 * 1024;
const HEAD_MAX: u64 = 256 * 1024;
const TAIL_MAX: u64 = 1024 * 1024;
const ENTRIES_MAX: usize = 20_000;
const CACHE_MAX: usize = 4000;
/// Where [`codex_tail`] looks first.
const TAIL_NEAR: u64 = 64 * 1024;
/// How long after a walk missed a Codex child no other walk is made: a device
/// may name unknown ids at will.
const MISS_MS: u64 = 2_000;
/// Budgets one listing may spend: what a cold cache cannot read in one is
/// read in the next, and remembered.
const PASSES: usize = 8;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Subagent {
    pub id: String,
    pub name: String,
    pub task: String,
    pub model: String,
    /// "working" or "done" (the page knows "waiting" from the hooks).
    pub status: &'static str,
    pub started_ms: u64,
    pub ended_ms: u64,
}

/// What a subagent's first record (Claude: and meta file) says.
#[derive(Debug, Clone, Default)]
struct Head {
    /// Codex: its thread id.
    id: String,
    /// Codex and agy: the conversation that started it.
    parent: String,
    name: String,
    task: String,
    started_ms: u64,
}

#[derive(Debug, Clone, Default)]
struct Tail {
    model: String,
    /// `Some(true)`: its turn has ended; `Some(false)`: it has not.
    finished: Option<bool>,
    at_ms: u64,
    /// agy: the last record waits on a tool or on the model's reply to a
    /// message, so a message the parent already has does not end it.
    pending: bool,
}

/// A transcript that counts what is read of it, for the budget.
struct Counted {
    file: std::fs::File,
    read: u64,
}

impl Read for Counted {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        let n = self.file.read(buf)?;
        self.read += n as u64;
        Ok(n)
    }
}

impl Seek for Counted {
    fn seek(&mut self, pos: SeekFrom) -> std::io::Result<u64> {
        self.file.seek(pos)
    }
}

/// (length, mtime) of the file an entry was read from.
type Stamp = (u64, u64);

#[derive(Default)]
struct Cache {
    /// The files the current listing looked at.
    seen: HashSet<PathBuf>,
    /// `None`: a whole first line that is no subagent's.
    heads: HashMap<PathBuf, (u64, Option<Head>)>,
    tails: HashMap<PathBuf, (Stamp, Tail)>,
    /// Where a Codex child was found, by (root, parent session, id): reading
    /// it again does not walk the date folders.
    children: HashMap<(PathBuf, String, String), PathBuf>,
    /// Codex: when a whole walk last missed the child asked for.
    missed_ms: u64,
    /// agy parents: when each sender's newest message arrived.
    heard: HashMap<PathBuf, (Stamp, HashMap<String, u64>)>,
}

/// What one conversation's subagents were seen as. A cache and a lock of its
/// own, so that one slow disk does not stall another pane's reads.
type CacheKey = (AgentKind, PathBuf, String);
/// How many conversations are remembered, least recently used first out.
const CACHES_MAX: usize = 16;
static CACHES: Mutex<Vec<(CacheKey, Arc<Mutex<Cache>>)>> = Mutex::new(Vec::new());

fn cache_for(agent: AgentKind, root: &Path, session: &str) -> Arc<Mutex<Cache>> {
    let key = (agent, root.to_path_buf(), session.to_string());
    let mut all = CACHES.lock();
    let entry = match all.iter().position(|(k, _)| *k == key) {
        Some(i) => all.remove(i),
        None => (key, Arc::default()),
    };
    let cache = entry.1.clone();
    all.push(entry);
    let over = all.len().saturating_sub(CACHES_MAX);
    all.drain(..over);
    cache
}

struct Ctx<'c> {
    cache: &'c mut Cache,
    budget: u64,
    now_ms: u64,
}

/// A subagent's transcript as found on disk.
struct File_ {
    id: String,
    path: PathBuf,
    stamp: Stamp,
}

// ------------------------------------------------------------------ helpers

pub fn valid_id(s: &str) -> bool {
    (1..=128).contains(&s.len())
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

fn clip(s: &str, max: usize) -> String {
    let s: String = s
        .chars()
        .map(|c| if c.is_whitespace() { ' ' } else { c })
        .filter(|c| !c.is_control() && !is_format_char(*c))
        .collect();
    s.trim().chars().take(max).collect()
}

fn ms(t: std::io::Result<SystemTime>) -> u64 {
    t.ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map_or(0, |d| d.as_millis() as u64)
}

fn stamp(md: &Metadata) -> Stamp {
    (md.len(), ms(md.modified()))
}

/// The metadata of a regular file that is not a link.
fn file_md(path: &Path) -> Option<Metadata> {
    std::fs::symlink_metadata(path)
        .ok()
        .filter(Metadata::is_file)
}

/// The first `max` bytes of a plain file.
fn head_bytes(path: &Path, max: u64) -> Option<Vec<u8>> {
    let file = open_plain_leaf(path).ok()??;
    let mut buf = Vec::new();
    file.take(max).read_to_end(&mut buf).ok()?;
    Some(buf)
}

impl Ctx<'_> {
    /// Whether a subagent last written at `mtime_ms` is at work, given whether
    /// its turn has ended (`None`: unclear).
    fn working(&self, finished: Option<bool>, mtime_ms: u64) -> bool {
        let quiet = self.now_ms.saturating_sub(mtime_ms);
        match finished {
            Some(true) => false,
            Some(false) => quiet < BUSY_MS,
            None => quiet < RECENT_MS,
        }
    }

    /// The first record of `path`, read once per `version`.
    fn head(
        &mut self,
        path: &Path,
        version: u64,
        parse: impl FnOnce(&Value) -> Option<Head>,
    ) -> Option<Head> {
        self.cache.seen.insert(path.to_path_buf());
        if let Some((v, h)) = self.cache.heads.get(path) {
            if *v == version {
                return h.clone();
            }
        }
        if self.budget == 0 {
            return None;
        }
        let file = open_plain_leaf(path).ok()??;
        let mut buf = Vec::new();
        BufReader::with_capacity(16 * 1024, file.take(HEAD_MAX))
            .read_until(b'\n', &mut buf)
            .ok()?;
        self.budget = self.budget.saturating_sub(buf.len() as u64);
        let end = (buf.last() == Some(&b'\n')).then(|| buf.len() - 1);
        // An unfinished line is looked at again; one past the cap is not.
        if end.is_none() && (buf.len() as u64) < HEAD_MAX {
            return None;
        }
        let head = end
            .and_then(|e| serde_json::from_slice::<Value>(&buf[..e]).ok())
            .and_then(|v| parse(&v));
        self.cache
            .heads
            .insert(path.to_path_buf(), (version, head.clone()));
        head
    }

    /// What the end of `path` says, read once per length and mtime. Without
    /// budget, what it said before.
    fn tail(&mut self, path: &Path, at: Stamp, read: fn(&mut Counted, u64, u64) -> Tail) -> Tail {
        self.cache.seen.insert(path.to_path_buf());
        let known = self.cache.tails.get(path);
        let stale = known.map(|(_, t)| t.clone()).unwrap_or_default();
        if known.is_some_and(|(s, _)| *s == at) || self.budget == 0 {
            return stale;
        }
        let Ok(Some(file)) = open_plain_leaf(path) else {
            return stale;
        };
        let mut file = Counted { file, read: 0 };
        let max = self.budget.min(TAIL_MAX);
        let mut tail = read(&mut file, at.0, max);
        self.budget = self.budget.saturating_sub(file.read);
        if tail.model.is_empty() {
            tail.model = stale.model;
        }
        // Cut short by the budget: look again next time, unless it is all
        // there.
        if max == TAIL_MAX || (tail.finished.is_some() && !tail.model.is_empty()) {
            self.cache
                .tails
                .insert(path.to_path_buf(), (at, tail.clone()));
        }
        tail
    }
}

// ------------------------------------------------------------------ Claude

#[derive(Deserialize)]
struct ClaudeRec {
    #[serde(rename = "type")]
    kind: String,
    message: Option<ClaudeMsg>,
}

#[derive(Deserialize)]
struct ClaudeMsg {
    model: Option<String>,
    stop_reason: Option<String>,
    #[serde(default)]
    content: Value,
}

/// Whether a record's content holds a block of type `kind`.
fn has_block(content: &Value, kind: &str) -> bool {
    content
        .as_array()
        .is_some_and(|blocks| blocks.iter().any(|b| b["type"] == kind))
}

/// The last user or assistant record: an ended turn, a clearly unfinished one
/// (a tool call or its result), or neither.
fn claude_tail(file: &mut Counted, len: u64, max: u64) -> Tail {
    let mut model = String::new();
    let finished = lines_back(file, len, max, |line, _| {
        let r: ClaudeRec = serde_json::from_slice(line).ok()?;
        match r.kind.as_str() {
            "assistant" => {
                let m = r.message?;
                model = m.model.filter(|m| m != "<synthetic>").unwrap_or_default();
                Some(match m.stop_reason.as_deref() {
                    Some("end_turn") => Some(true),
                    Some("tool_use") => Some(false),
                    _ => has_block(&m.content, "tool_use").then_some(false),
                })
            }
            "user" => Some(
                r.message
                    .is_some_and(|m| has_block(&m.content, "tool_result"))
                    .then_some(false),
            ),
            _ => None,
        }
    });
    Tail {
        pending: false,
        model,
        finished: finished.flatten(),
        at_ms: 0,
    }
}

/// `<canonical transcript without .jsonl>/subagents`, when that is a real
/// directory there and not a link to elsewhere.
fn claude_dir(parent: &Path) -> Option<PathBuf> {
    let dir = parent.with_extension("").join("subagents");
    let real = dir.canonicalize().ok()?;
    (real.is_dir() && ypath::same_path(&real.to_string_lossy(), &dir.to_string_lossy()))
        .then_some(dir)
}

fn claude_list(ctx: &mut Ctx<'_>, parent: &Path) -> Vec<Subagent> {
    let Some(dir) = claude_dir(parent) else {
        return Vec::new();
    };
    let Ok(entries) = std::fs::read_dir(&dir) else {
        return Vec::new();
    };
    let mut files: Vec<File_> = entries
        .take(ENTRIES_MAX)
        .flatten()
        .filter_map(|e| {
            let name = e.file_name();
            let id = name
                .to_str()?
                .strip_prefix("agent-")?
                .strip_suffix(".meta.json")?;
            if !valid_id(id) {
                return None;
            }
            let path = dir.join(format!("agent-{id}.jsonl"));
            let stamp = stamp(&file_md(&path)?);
            Some(File_ {
                id: id.to_string(),
                path,
                stamp,
            })
        })
        .collect();
    files.sort_by_key(|f| std::cmp::Reverse(f.stamp.1));
    let mut out = Vec::new();
    for f in files {
        // Past the cap, only one that may still be running is looked at.
        if out.len() >= LIST_MAX && !ctx.working(Some(false), f.stamp.1) {
            break;
        }
        let meta_path = dir.join(format!("agent-{}.meta.json", f.id));
        let Some(meta_md) = file_md(&meta_path) else {
            continue;
        };
        let meta: Value = head_bytes(&meta_path, META_MAX)
            .and_then(|b| serde_json::from_slice(&b).ok())
            .unwrap_or_default();
        ctx.budget = ctx.budget.saturating_sub(meta_md.len().min(META_MAX));
        let text = |k: &str| meta[k].as_str().filter(|s| !s.is_empty());
        let started = ctx
            .head(&f.path, 0, |v| {
                Some(Head {
                    started_ms: v["timestamp"].as_str().and_then(rfc3339_ms)?,
                    ..Head::default()
                })
            })
            .map(|h| h.started_ms)
            .unwrap_or_else(|| file_md(&f.path).map_or(0, |m| ms(m.created())));
        let tail = ctx.tail(&f.path, f.stamp, claude_tail);
        let working = ctx.working(tail.finished, f.stamp.1);
        out.push(Subagent {
            name: clip(text("name").or(text("agentType")).unwrap_or_default(), 60),
            task: clip(text("description").unwrap_or_default(), 200),
            model: clip(text("model").unwrap_or(&tail.model), 80),
            status: if working { "working" } else { "done" },
            started_ms: started,
            ended_ms: if working { 0 } else { f.stamp.1 },
            id: f.id,
        });
    }
    out
}

// ------------------------------------------------------------------ Codex

fn codex_head(v: &Value) -> Option<Head> {
    let p = &v["payload"];
    let spawn = &p["source"]["subagent"]["thread_spawn"];
    if v["type"] != "session_meta" {
        return None;
    }
    let id = p["id"].as_str().filter(|s| valid_id(s))?;
    let text = |k: &str| {
        spawn[k]
            .as_str()
            .or_else(|| p[k].as_str())
            .filter(|s| !s.is_empty())
    };
    let nickname = text("agent_nickname");
    let role = text("agent_role");
    Some(Head {
        id: id.to_string(),
        parent: spawn["parent_thread_id"].as_str()?.to_string(),
        name: clip(nickname.or(role).unwrap_or_default(), 60),
        task: clip(nickname.and(role).unwrap_or_default(), 200),
        started_ms: p["timestamp"]
            .as_str()
            .or_else(|| v["timestamp"].as_str())
            .and_then(rfc3339_ms)
            .unwrap_or(0),
    })
}

/// The sub-folders of `dir` named by digits, not links.
fn date_dirs(dir: &Path) -> Vec<(String, PathBuf)> {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return Vec::new();
    };
    entries
        .take(ENTRIES_MAX)
        .flatten()
        .filter(|e| e.file_type().is_ok_and(|t| t.is_dir()))
        .filter_map(|e| Some((e.file_name().into_string().ok()?, e.path())))
        .filter(|(n, _)| n.bytes().all(|b| b.is_ascii_digit()))
        .collect()
}

#[cfg(test)]
thread_local! {
    /// Walks of Codex's date folders made by this thread.
    static WALKS: std::cell::Cell<u32> = const { std::cell::Cell::new(0) };
}

/// The children of `session` among the rollouts of the parent's day and later
/// (`root/YYYY/MM/DD`; `parent` is the parent's canonical rollout).
fn codex_children(
    ctx: &mut Ctx<'_>,
    root: &Path,
    parent: &Path,
    session: &str,
) -> Vec<(File_, Head)> {
    let mut since: Vec<String> = parent
        .ancestors()
        .skip(1)
        .take(3)
        .filter_map(|p| p.file_name().map(|n| n.to_string_lossy().into_owned()))
        .collect();
    since.reverse();
    let Ok(root) = root.canonicalize() else {
        return Vec::new();
    };
    #[cfg(test)]
    WALKS.with(|w| w.set(w.get() + 1));
    let mut days = Vec::new();
    for (y, year) in date_dirs(&root) {
        for (m, month) in date_dirs(&year) {
            for (d, day) in date_dirs(&month) {
                let key = vec![y.clone(), m.clone(), d];
                if key >= since {
                    days.push((key, day));
                }
            }
        }
    }
    // Newest first: what the budget leaves out is the oldest.
    days.sort_by(|a, b| b.0.cmp(&a.0));
    let mut out = Vec::new();
    for (_, day) in days {
        let Ok(entries) = std::fs::read_dir(day) else {
            continue;
        };
        for e in entries.take(ENTRIES_MAX).flatten() {
            let name = e.file_name();
            let Some(name) = name.to_str() else { continue };
            if !name.starts_with("rollout-") || !name.ends_with(".jsonl") {
                continue;
            }
            let path = e.path();
            let Some(head) = ctx.head(&path, 0, codex_head) else {
                continue;
            };
            if head.parent != session || !name.ends_with(&format!("-{}.jsonl", head.id)) {
                continue;
            }
            let Some(md) = file_md(&path) else { continue };
            let file = File_ {
                id: head.id.clone(),
                path,
                stamp: stamp(&md),
            };
            out.push((file, head));
        }
    }
    out
}

/// The rollout of the child `id` of `session`: where it was last found while
/// that file still says so, else by the walk.
fn codex_child(
    ctx: &mut Ctx<'_>,
    root: &Path,
    parent: &Path,
    session: &str,
    id: &str,
) -> Result<PathBuf, OpenErr> {
    let key = (root.to_path_buf(), session.to_string(), id.to_string());
    if let Some(path) = ctx.cache.children.get(&key).cloned() {
        let named = path
            .file_name()
            .is_some_and(|n| n.to_string_lossy().ends_with(&format!("-{id}.jsonl")));
        if named
            && file_md(&path).is_some()
            && ctx
                .head(&path, 0, codex_head)
                .is_some_and(|h| h.parent == session && h.id == id)
        {
            return Ok(path);
        }
        ctx.cache.children.remove(&key);
    }
    if ctx.now_ms.saturating_sub(ctx.cache.missed_ms) < MISS_MS {
        return Err(OpenErr::Refused);
    }
    // Every child the walk saw is kept: one that was there is not refused.
    let mut found = None;
    for (file, _) in codex_children(ctx, root, parent, session) {
        if file.id == id {
            found = Some(file.path.clone());
        }
        if ctx.cache.children.len() >= CACHE_MAX {
            ctx.cache.children.clear();
        }
        let key = (key.0.clone(), key.1.clone(), file.id);
        ctx.cache.children.insert(key, file.path);
    }
    match found {
        Some(path) => Ok(path),
        // Out of budget: not looked at everywhere, so ask again.
        None if ctx.budget == 0 => Err(OpenErr::Io),
        None => {
            ctx.cache.missed_ms = ctx.now_ms;
            Err(OpenErr::Refused)
        }
    }
}

#[derive(Deserialize)]
struct CodexRec {
    #[serde(rename = "type")]
    kind: String,
    timestamp: Option<String>,
    payload: Option<CodexPayload>,
}

#[derive(Deserialize)]
struct CodexPayload {
    #[serde(rename = "type")]
    kind: Option<String>,
}

/// The newest of `task_started` / `task_complete` / `turn_aborted`, and the
/// newest model, in one pass.
fn codex_tail(file: &mut Counted, len: u64, max: u64) -> Tail {
    let mut tail = Tail::default();
    let mut scan = |file: &mut Counted, max: u64| {
        lines_back(file, len, max, |line, _| {
            if tail.model.is_empty() {
                if let Some((model, _)) = record(AgentKind::Codex, line) {
                    tail.model = model;
                }
            }
            if tail.finished.is_none() {
                if let Some((finished, at)) = codex_turn(line) {
                    tail.finished = Some(finished);
                    tail.at_ms = at;
                }
            }
            (tail.finished.is_some() && !tail.model.is_empty()).then_some(())
        });
        tail.finished.is_some()
    };
    // Where the turn stands is near the end as a rule: look further back only
    // for that, never for the model alone.
    if !scan(file, max.min(TAIL_NEAR)) && max > TAIL_NEAR {
        scan(file, max);
    }
    // A turn longer than the whole window: it began before it and has not
    // ended in it.
    if max >= TAIL_MAX && len > max {
        tail.finished.get_or_insert(false);
    }
    if tail.model.is_empty() && tail.finished.is_some() {
        tail.model = head_model(file).unwrap_or_default();
    }
    tail
}

/// The newest model named in the first [`HEAD_MAX`] bytes of a rollout.
fn head_model(file: &mut Counted) -> Option<String> {
    file.seek(SeekFrom::Start(0)).ok()?;
    let mut buf = Vec::new();
    file.by_ref().take(HEAD_MAX).read_to_end(&mut buf).ok()?;
    buf.split(|b| *b == b'\n')
        .rev()
        .find_map(|line| record(AgentKind::Codex, line))
        .map(|(model, _)| model)
}

/// (ended, time) of a turn record.
fn codex_turn(line: &[u8]) -> Option<(bool, u64)> {
    let r: CodexRec = serde_json::from_slice(line).ok()?;
    if r.kind != "event_msg" {
        return None;
    }
    let finished = match r.payload?.kind.as_deref()? {
        "task_started" => false,
        "task_complete" | "turn_aborted" => true,
        _ => return None,
    };
    let at = r.timestamp.as_deref().and_then(rfc3339_ms).unwrap_or(0);
    Some((finished, at))
}

fn codex_list(ctx: &mut Ctx<'_>, root: &Path, parent: &Path, session: &str) -> Vec<Subagent> {
    codex_children(ctx, root, parent, session)
        .into_iter()
        .map(|(f, head)| {
            let tail = ctx.tail(&f.path, f.stamp, codex_tail);
            // No turn record in reach: a file being written is at work. A
            // started turn gone quiet for long was killed.
            let done = !ctx.working(tail.finished, f.stamp.1);
            // The turn's own end, else the last activity.
            let ended = match tail.finished {
                Some(true) if tail.at_ms > 0 => tail.at_ms,
                _ => f.stamp.1,
            };
            Subagent {
                id: f.id,
                name: head.name,
                task: head.task,
                model: clip(&tail.model, 80),
                status: if done { "done" } else { "working" },
                started_ms: head.started_ms,
                ended_ms: if done { ended } else { 0 },
            }
        })
        .collect()
}

// ------------------------------------------------------------------ agy

/// The task of an agy message record and who sent it.
pub(super) fn agy_message(content: &str) -> Option<(&str, &str)> {
    let rest = content.split_once("[Message] ")?.1;
    let sender = rest.split_once("sender=")?.1.split_whitespace().next()?;
    let body = rest.split_once("content=")?.1;
    let body = body.split("</SYSTEM_MESSAGE>").next().unwrap_or(body);
    Some((sender, body.trim()))
}

fn agy_head(v: &Value) -> Option<Head> {
    if v["type"] != "SYSTEM_MESSAGE" || v["step_index"] != 0 {
        return None;
    }
    let (sender, body) = agy_message(v["content"].as_str()?)?;
    Some(Head {
        parent: sender.to_string(),
        name: "subagent".to_string(),
        task: clip(body.lines().next().unwrap_or_default(), 200),
        started_ms: v["created_at"].as_str().and_then(rfc3339_ms).unwrap_or(0),
        ..Head::default()
    })
}

fn agy_transcript(root: &Path, id: &str) -> PathBuf {
    root.join(id)
        .join(AGY_LOG_DIR[0])
        .join(AGY_LOG_DIR[1])
        .join(AGY_TRANSCRIPT_FILE)
}

/// How much of a parent's end is searched for its children's messages.
const HEARD_MAX: u64 = 1024 * 1024;

/// The newest record says where the child stands: a finished planner response
/// without a tool call ends its turn. The newest model, in the same pass.
fn agy_tail(file: &mut Counted, len: u64, max: u64) -> Tail {
    let mut tail = Tail::default();
    lines_back(file, len, max, |line, _| {
        if tail.model.is_empty() {
            if let Some((model, _)) = record(AgentKind::Agy, line) {
                tail.model = model;
            }
        }
        if tail.finished.is_none() {
            if let Ok(v) = serde_json::from_slice::<Value>(line) {
                let planner = v["type"] == "PLANNER_RESPONSE";
                let calls = v["tool_calls"].as_array().is_some_and(|c| !c.is_empty());
                tail.finished = Some(planner && !calls && v["status"] == "DONE");
                tail.pending = (planner && calls) || v["type"] == "SYSTEM_MESSAGE";
                tail.at_ms = v["created_at"].as_str().and_then(rfc3339_ms).unwrap_or(0);
            }
        }
        (tail.finished.is_some() && !tail.model.is_empty()).then_some(())
    });
    tail
}

/// When the parent at `path` last received a message of each sender.
fn agy_heard(ctx: &mut Ctx<'_>, path: &Path) -> HashMap<String, u64> {
    ctx.cache.seen.insert(path.to_path_buf());
    let Some(at) = file_md(path).map(|md| stamp(&md)) else {
        return HashMap::new();
    };
    let known = ctx.cache.heard.get(path);
    let stale = known.map(|(_, h)| h.clone()).unwrap_or_default();
    if known.is_some_and(|(s, _)| *s == at) || ctx.budget == 0 {
        return stale;
    }
    let Ok(Some(file)) = open_plain_leaf(path) else {
        return stale;
    };
    let mut file = Counted { file, read: 0 };
    let max = ctx.budget.min(HEARD_MAX);
    let mut heard: HashMap<String, u64> = HashMap::new();
    lines_back(&mut file, at.0, max, |line, _| -> Option<()> {
        if !line.windows(10).any(|w| w == b"[Message] ") {
            return None;
        }
        let v: Value = serde_json::from_slice(line).ok()?;
        if v["type"] != "SYSTEM_MESSAGE" {
            return None;
        }
        let time = rfc3339_ms(v["created_at"].as_str()?)?;
        let content = v["content"].as_str()?;
        for (i, _) in content.match_indices("[Message] ") {
            if let Some((sender, _)) = agy_message(&content[i..]) {
                let newest = heard.entry(sender.to_string()).or_default();
                *newest = time.max(*newest);
            }
        }
        None
    });
    ctx.budget = ctx.budget.saturating_sub(file.read);
    ctx.cache
        .heard
        .insert(path.to_path_buf(), (at, heard.clone()));
    heard
}

fn agy_list(ctx: &mut Ctx<'_>, root: &Path, session: &str) -> Vec<Subagent> {
    let Ok(entries) = std::fs::read_dir(root) else {
        return Vec::new();
    };
    let heard = agy_heard(ctx, &agy_transcript(root, session));
    let mut out = Vec::new();
    for e in entries.take(ENTRIES_MAX).flatten() {
        // Not a linked conversation folder.
        if !e.file_type().is_ok_and(|t| t.is_dir()) {
            continue;
        }
        let Some(id) = e.file_name().into_string().ok().filter(|n| valid_id(n)) else {
            continue;
        };
        let path = agy_transcript(root, &id);
        let Some(md) = file_md(&path) else { continue };
        let Some(head) = ctx.head(&path, 0, agy_head) else {
            continue;
        };
        if head.parent != session {
            continue;
        }
        let at = stamp(&md);
        let tail = ctx.tail(&path, at, agy_tail);
        // Its own last word, else the report the parent has and nothing
        // written since.
        let reported = heard
            .get(&id)
            .copied()
            .filter(|t| !tail.pending && tail.at_ms > 0 && *t >= tail.at_ms);
        let ended = match tail.finished {
            Some(true) if tail.at_ms > 0 => Some(tail.at_ms),
            Some(true) => Some(at.1),
            _ => reported,
        };
        let done = ended.is_some() || !ctx.working(tail.finished, at.1);
        let ended = ended.unwrap_or(at.1);
        out.push(Subagent {
            id,
            name: head.name,
            task: head.task,
            model: clip(&tail.model, 80),
            status: if done { "done" } else { "working" },
            started_ms: head.started_ms,
            ended_ms: if done { ended } else { 0 },
        });
    }
    out
}

// ------------------------------------------------------------------ public

/// Running ones first (oldest first), then finished ones, latest first; at
/// most [`LIST_MAX`], but every running one.
fn order(mut list: Vec<Subagent>) -> Vec<Subagent> {
    list.sort_by(|a, b| {
        let done = |s: &Subagent| s.status == "done";
        done(a).cmp(&done(b)).then_with(|| {
            if done(a) {
                b.ended_ms.cmp(&a.ended_ms)
            } else {
                a.started_ms.cmp(&b.started_ms)
            }
        })
    });
    let running = list.iter().filter(|s| s.status != "done").count();
    list.truncate(running.max(LIST_MAX));
    list
}

fn with_ctx<R>(cache: &Mutex<Cache>, f: impl FnOnce(&mut Ctx<'_>) -> R) -> R {
    let mut cache = cache.lock();
    f(&mut ctx_of(&mut cache))
}

/// [`with_ctx`], giving up (`Io`) after `wait`; `None` waits for as long as
/// it takes.
fn open_ctx<R>(
    cache: &Mutex<Cache>,
    wait: Option<Duration>,
    f: impl FnOnce(&mut Ctx<'_>) -> R,
) -> Result<R, OpenErr> {
    let Some(wait) = wait else {
        return Ok(with_ctx(cache, f));
    };
    let mut cache = cache.try_lock_for(wait).ok_or(OpenErr::Io)?;
    Ok(f(&mut ctx_of(&mut cache)))
}

fn ctx_of(cache: &mut Cache) -> Ctx<'_> {
    Ctx {
        cache,
        budget: BUDGET,
        now_ms: ms(Ok(SystemTime::now())),
    }
}

/// Above [`CACHE_MAX`], drop what the listing just made did not look at. A
/// conversation larger than the cap keeps all of its own, so it is not read
/// again on every poll.
fn evict(cache: &mut Cache, max: usize) {
    if cache.heads.len() > max || cache.tails.len() > max || cache.heard.len() > max {
        let seen = &cache.seen;
        cache.heads.retain(|p, _| seen.contains(p));
        cache.tails.retain(|p, _| seen.contains(p));
        cache.heard.retain(|p, _| seen.contains(p));
    }
}

/// The subagents of the conversation `b` names; empty when it may not be read.
pub fn list(
    b: &Binding<'_>,
    root: &Path,
    pane_cwd: &str,
    cached: &mut Option<PathBuf>,
) -> Vec<Subagent> {
    let Resolved::Open(parent) = resolve(b, root, pane_cwd, cached) else {
        return Vec::new();
    };
    let cache = cache_for(b.agent, root, b.session_id);
    order(with_ctx(&cache, |ctx| {
        ctx.cache.seen.clear();
        let mut pass = 1;
        let found = loop {
            let found = match b.agent {
                AgentKind::Claude => claude_list(ctx, &parent.path),
                AgentKind::Codex => codex_list(ctx, root, &parent.path, b.session_id),
                AgentKind::Agy => agy_list(ctx, root, b.session_id),
            };
            // Budget left: nothing was skipped for want of it.
            if ctx.budget > 0 || pass == PASSES {
                break found;
            }
            pass += 1;
            ctx.budget = BUDGET;
        };
        evict(ctx.cache, CACHE_MAX);
        found
    }))
}

/// Open the transcript of the subagent `sub` of the conversation `b` names,
/// vetted like the conversation itself, with the session id it goes by. `sub`
/// comes from the page or a device: nothing is built from it before
/// [`valid_id`].
pub(super) fn open_sub(
    b: &Binding<'_>,
    root: &Path,
    pane_cwd: &str,
    sub: &str,
    wait: Option<Duration>,
    cached: &mut Option<PathBuf>,
) -> Result<(Opened, String), OpenErr> {
    if !valid_id(sub) {
        return Err(OpenErr::Refused);
    }
    let parent = match resolve(b, root, pane_cwd, cached) {
        Resolved::Open(o) => o,
        Resolved::Nothing => return Err(OpenErr::Refused),
        Resolved::Io => return Err(OpenErr::Io),
    };
    let mut dir = None;
    let (path, session) = match b.agent {
        AgentKind::Claude => {
            let d = claude_dir(&parent.path).ok_or(OpenErr::Refused)?;
            let session = format!("agent-{sub}");
            let path = d.join(format!("{session}.jsonl"));
            dir = Some(d);
            (path, session)
        }
        AgentKind::Codex => {
            let cache = cache_for(b.agent, root, b.session_id);
            let path = open_ctx(&cache, wait, |ctx| {
                codex_child(ctx, root, &parent.path, b.session_id, sub)
            })??;
            (path, sub.to_string())
        }
        AgentKind::Agy => {
            let path = agy_transcript(root, sub);
            let cache = cache_for(b.agent, root, b.session_id);
            open_ctx(&cache, wait, |ctx| ctx.head(&path, 0, agy_head))?
                .filter(|h| h.parent == b.session_id)
                .ok_or(OpenErr::Refused)?;
            (path, sub.to_string())
        }
    };
    // A link at the leaf would be resolved by `open`'s canonicalize.
    file_md(&path).ok_or(OpenErr::Refused)?;
    let child = Binding {
        agent: b.agent,
        session_id: &session,
        record_cwd: "",
        // Vouched for by the parent, which passed its own checks.
        source: IdSource::Hook,
    };
    let opened = open(&child, root, &path, pane_cwd)?;
    let inside = dir.map_or(true, |d| {
        opened
            .path
            .parent()
            .is_some_and(|p| ypath::same_path(&p.to_string_lossy(), &d.to_string_lossy()))
    });
    if !inside {
        return Err(OpenErr::Refused);
    }
    Ok((opened, session))
}

#[cfg(test)]
#[path = "subagent_tests.rs"]
mod tests;
