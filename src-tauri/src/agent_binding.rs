//! Which conversation is *this pane's* agent process running?
//!
//! The answer decides what ymux types into the pane on the next launch — and
//! a resumed Claude comes back with `--dangerously-skip-permissions` — so a
//! wrong answer is worse than none. Everything here is pure (no IO, no Tauri)
//! and tested on Linux CI (rule 1); the scan thread gathers the inputs.
//!
//! ## Sources, most exact first
//!
//! 1. **A Claude Code hook** (`y agent-hook`): the agent naming its own id.
//! 2. **`~/.claude/sessions/<pid>.json`**: Claude Code keeps one per running
//!    interactive process, `{"pid", "sessionId", "startedAt", "entrypoint",
//!    …}`, and rewrites it when the process switches conversation (`/resume`,
//!    `/clear`). Undocumented — so it is only believed when its pid is the
//!    pane's agent process (or the Claude it launched) and its `startedAt`
//!    agrees with that very process's start time ([`registry_session_id`]); anything else falls through.
//! 3. **The process's own argv**: `claude --resume <id>`, `claude
//!    --session-id <id>`, `codex resume <id>` ([`argv_session_id`]). This is
//!    what binds a pane ymux itself resumed.
//! 4. **A transcript created after the process started** ([`guess_transcript`];
//!    for Codex also one prompted after it, [`pick_codex_session`]),
//!    the only source for an older Claude without the pid file, or Codex
//!    started without an id. Guarded so it abstains whenever another agent
//!    process could have written the transcript.
//!
//! Sources 1–3 are exact and may move a pane to a new id. Source 4 is a guess:
//! it is never changed while the same process lives
//! (`SessionTracker::observe`), because the only thing a later rescan can add
//! is someone else's conversation. The exception is Codex, whose history says
//! when each conversation was prompted: a prompt typed in the pane moves it,
//! also away from the id in argv, which is only where a Codex starts.

use std::collections::{BTreeSet, HashMap, HashSet};

use crate::agent_scan_disk::DiskSession;
use crate::agent_sessions::{is_valid_session_id, AgentKind};

/// The agent process the scan found in a pane.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PaneProcess {
    pub pid: u32,
    /// Process start, whole seconds since the Unix epoch (sysinfo's
    /// `start_time`, which rounds down).
    pub start_secs: u64,
    pub argv: Vec<String>,
    /// The agent's own process subtree, itself included. A node-hosted Codex
    /// spawns its native binary as a child; that child is the same agent, not
    /// a second one competing for the same transcript.
    pub subtree: BTreeSet<u32>,
}

impl PaneProcess {
    /// What identifies *this* process across scans: a pid alone is reused.
    pub fn key(&self) -> ProcessKey {
        ProcessKey {
            pid: self.pid,
            start_secs: self.start_secs,
        }
    }
}

/// A process's identity: pid plus start time, so a reused pid is a new key.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub struct ProcessKey {
    pub pid: u32,
    pub start_secs: u64,
}

/// Any other agent process on the machine — in another pane, or in a
/// terminal ymux knows nothing about. Only the outermost process of each
/// agent is listed (a wrapper's native child is not a second agent).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OtherAgent {
    pub kind: AgentKind,
    pub pid: u32,
    pub start_secs: u64,
    /// Its working directory, when the OS let us read it. `None` counts as
    /// "could be anywhere", i.e. possibly the pane's directory.
    pub cwd: Option<String>,
    /// The conversation it is known to hold (its own pid file, argv, or the
    /// pane binding ymux already made for it). A process with a known id is
    /// not a candidate author of some *other* transcript.
    pub known_id: Option<String>,
}

/// One `~/.claude/sessions/<pid>.json`, reduced to what is checked.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ClaudePidFile {
    pub pid: u32,
    pub session_id: String,
    /// Milliseconds since the Unix epoch.
    pub started_at_ms: u64,
    /// The process's own start in Unix seconds, when the file states it in the
    /// Windows form ([`filetime_secs`]).
    pub proc_start_secs: Option<u64>,
    pub entrypoint: Option<String>,
}

/// Parse a `~/.claude/sessions/<pid>.json`. `None` for anything that is not
/// the shape observed on Claude Code 2.1.281 — the file is undocumented, so
/// a different shape means "don't know", never an error.
pub fn parse_claude_pid_file(json: &str) -> Option<ClaudePidFile> {
    let v: serde_json::Value = serde_json::from_str(json).ok()?;
    Some(ClaudePidFile {
        pid: u32::try_from(v.get("pid")?.as_u64()?).ok()?,
        session_id: v.get("sessionId")?.as_str()?.to_string(),
        started_at_ms: v.get("startedAt")?.as_u64()?,
        proc_start_secs: v
            .get("procStart")
            .and_then(|p| p.as_str())
            .and_then(filetime_secs),
        entrypoint: v
            .get("entrypoint")
            .and_then(|e| e.as_str())
            .map(str::to_string),
    })
}

/// A Windows FILETIME (100 ns ticks since 1601) as Unix seconds. `None` for
/// anything outside 2001..2100, so another platform's `procStart` is ignored.
fn filetime_secs(ticks: &str) -> Option<u64> {
    let secs = (ticks.parse::<u64>().ok()? / 10_000_000).checked_sub(11_644_473_600)?;
    (1_000_000_000..4_102_444_800)
        .contains(&secs)
        .then_some(secs)
}

/// How long after the OS says a process started its pid file may say it
/// started, when the file does not state the process's own start. Claude writes `startedAt` from JS once the runtime is up, which is
/// after the process exists; two minutes absorbs a slow start while still
/// rejecting a stale file whose pid the OS has since reused.
pub const PID_FILE_START_SLACK_SECS: u64 = 120;

/// The session id `file` names for the process `probe`, if the file is
/// believable: it is about that very pid, it describes a process that started
/// when *that* process did (so not a dead one whose pid was reused — checked
/// against the probed pid's own start, never the pane agent's), it comes from
/// the terminal CLI, and the id is safe to type into a shell.
///
/// Which pids are probed at all — the pane's agent and the Claude processes
/// that are part of it, never a tool child or a nested agent — is decided by
/// the scan (`agent_scan::ProcTree::claude_probes`).
pub fn registry_session_id(probe: &ProcessKey, file: &ClaudePidFile) -> Option<String> {
    if file.pid != probe.pid {
        return None;
    }
    // `startedAt` waits for the folder-trust question, which may stay open for
    // any time, so the process's own start decides when the file has it.
    let same_process = match file.proc_start_secs {
        Some(start) => start.abs_diff(probe.start_secs) <= 1,
        None => {
            let started = file.started_at_ms / 1000;
            (probe.start_secs..=probe.start_secs + PID_FILE_START_SLACK_SECS).contains(&started)
        }
    };
    if !same_process {
        return None;
    }
    if file.entrypoint.as_deref() != Some("cli") {
        return None;
    }
    is_valid_session_id(&file.session_id).then(|| file.session_id.clone())
}

/// The session id a process was *started* on, read off its argv.
///
/// * Claude: `--session-id <id>` names the conversation outright (with
///   `--fork-session` it is the new fork's id — still this process's). Else
///   `--resume <id>` / `-r <id>` names it, unless `--fork-session` is present,
///   in which case the process is running a fresh copy under an id argv does
///   not show. A `--resume` value may be a transcript path; its file stem is
///   the id.
/// * Codex: `codex [global flags] resume <id>`. `fork`, `--last`, a session
///   *name*, or anything else is `None`.
///
/// The CLI may be node-hosted (`node …/cli.js --resume <id>`), so the host
/// and its script are skipped first.
pub fn argv_session_id(agent: AgentKind, argv: &[String]) -> Option<String> {
    let args = cli_args(argv);
    match agent {
        AgentKind::Claude => claude_argv_id(args),
        AgentKind::Codex => codex_argv_id(args),
        AgentKind::Agy => agy_argv_id(args),
    }
}

/// `agy` subcommands, read off `agy --help`. One as the first positional
/// means the process runs no interactive conversation.
pub(crate) const AGY_SUBCOMMANDS: &[&str] = &[
    "acp",
    "agent",
    "agents",
    "changelog",
    "conversations",
    "help",
    "install",
    "login",
    "logout",
    "mcp",
    "mic-serve",
    "models",
    "plugin",
    "plugins",
    "remote-control",
    "server",
    "update",
    "usage",
];

/// agy flags that take a separate value when written without `=`.
const AGY_VALUE_FLAGS: &[&str] = &[
    "add-dir",
    "agent",
    "conversation",
    "resume",
    "r",
    "settings",
    "effort",
    "input-format",
    "json-schema",
    "log-file",
    "mode",
    "model",
    "output-format",
    "print-timeout",
    "project",
    "i",
    "prompt-interactive",
];

/// One argument in Go `flag` syntax: one or two leading dashes, then the name
/// and an optional `=value`. `None` for a positional argument and for a bare
/// `-` / `--`.
fn agy_flag(a: &str) -> Option<(&str, Option<&str>)> {
    let rest = a.strip_prefix("--").or_else(|| a.strip_prefix('-'))?;
    if rest.is_empty() {
        return None;
    }
    Some(match rest.split_once('=') {
        Some((name, value)) => (name, Some(value)),
        None => (rest, None),
    })
}

/// Whether some argument is agy's self-update child (`--bg-updater`).
pub fn is_agy_updater(argv: &[String]) -> bool {
    argv.iter()
        .any(|a| a == "--bg-updater" || a.starts_with("--bg-updater="))
}

/// `agy models` / `agy usage [--json]`: they print and exit, writing no
/// conversation. ymux runs both itself (chat view, usage limits), so they must
/// not count as a rival author.
pub fn is_agy_query(argv: &[String]) -> bool {
    match cli_args(argv) {
        [only] => only == "models" || only == "usage",
        [first, flag] => first == "usage" && flag == "--json",
        _ => false,
    }
}

/// Whether an agy process is something other than an interactive session: the
/// updater, a print / help / version run, or a subcommand. Such a process is
/// never the author of a pane's conversation.
pub fn is_background_agy(argv: &[String]) -> bool {
    if is_agy_updater(argv) {
        return true;
    }
    let args = cli_args(argv);
    let mut i = 0;
    while i < args.len() {
        let a = args[i].as_str();
        match agy_flag(a) {
            Some((name, value)) => {
                if matches!(name, "p" | "print" | "prompt" | "h" | "help" | "version") {
                    return true;
                }
                i += if value.is_none() && AGY_VALUE_FLAGS.contains(&name) {
                    2
                } else {
                    1
                };
            }
            None => return AGY_SUBCOMMANDS.contains(&a),
        }
    }
    false
}

/// Whether agy was started to continue an earlier conversation (`-c`): which
/// one is not in argv.
pub fn agy_continues(argv: &[String]) -> bool {
    let args = cli_args(argv);
    let mut i = 0;
    while i < args.len() {
        let Some((name, value)) = agy_flag(&args[i]) else {
            return false;
        };
        if matches!(name, "c" | "continue") && value != Some("false") {
            return true;
        }
        i += if value.is_none() && AGY_VALUE_FLAGS.contains(&name) {
            2
        } else {
            1
        };
    }
    false
}

fn agy_argv_id(args: &[String]) -> Option<String> {
    let mut i = 0;
    while i < args.len() {
        let (name, value) = agy_flag(&args[i])?;
        if matches!(name, "conversation" | "resume" | "r") {
            let v = match value {
                Some(v) => v,
                None => args.get(i + 1)?.as_str(),
            };
            return is_valid_session_id(v).then(|| v.to_string());
        }
        i += if value.is_none() && AGY_VALUE_FLAGS.contains(&name) {
            2
        } else {
            1
        };
    }
    None
}

/// The CLI's own arguments: everything after the program, or after the
/// script when the program is a script host.
fn cli_args(argv: &[String]) -> &[String] {
    let Some(first) = argv.first() else {
        return argv;
    };
    let stem = first
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or(first)
        .to_ascii_lowercase();
    let stem = stem.strip_suffix(".exe").unwrap_or(&stem);
    if matches!(stem, "node" | "bun") {
        // Host flags, then the script, then the CLI's arguments.
        match argv.iter().skip(1).position(|a| !a.starts_with('-')) {
            Some(i) => &argv[i + 2..],
            None => &[],
        }
    } else {
        &argv[1..]
    }
}

fn id_from_value(v: &str) -> Option<String> {
    if is_valid_session_id(v) {
        return Some(v.to_string());
    }
    // `--resume C:\Users\…\projects\D--x\<id>.jsonl` — seen in the wild on a
    // Claude background session.
    let name = v.rsplit(['/', '\\']).next()?;
    let stem = name.strip_suffix(".jsonl")?;
    is_valid_session_id(stem).then(|| stem.to_string())
}

fn claude_argv_id(args: &[String]) -> Option<String> {
    let value_of = |names: &[&str]| -> Option<String> {
        let mut i = 0;
        while i < args.len() {
            let a = args[i].as_str();
            for n in names {
                if a == *n {
                    return args.get(i + 1).cloned();
                }
                if let Some(v) = a.strip_prefix(n).and_then(|r| r.strip_prefix('=')) {
                    return Some(v.to_string());
                }
            }
            i += 1;
        }
        None
    };
    if let Some(v) = value_of(&["--session-id"]) {
        return id_from_value(&v);
    }
    if args.iter().any(|a| a == "--fork-session") {
        return None;
    }
    value_of(&["--resume", "-r"]).and_then(|v| id_from_value(&v))
}

/// Codex options (global, and `resume`'s own) that take exactly one value,
/// read off `codex --help` / `codex resume --help` (codex-cli 0.155).
const CODEX_VALUE_FLAGS: &[&str] = &[
    "-c",
    "--config",
    "--enable",
    "--disable",
    "--remote",
    "--remote-auth-token-env",
    "-m",
    "--model",
    "--local-provider",
    "-p",
    "--profile",
    "-s",
    "--sandbox",
    "-C",
    "--cd",
    "--add-dir",
    "-a",
    "--ask-for-approval",
];

/// Codex subcommands that run no interactive session: a process running one
/// is a background server or a one-shot, not a possible author of the rollout
/// a pane's TUI is about to write. Deliberately not `agent_sessions`'s
/// `CODEX_SUBCOMMANDS` (which answers "is this startup command resumable").
const CODEX_BACKGROUND_SUBCOMMANDS: &[&str] = &[
    "app-server",
    "exec-server",
    "exec",
    "e",
    "mcp-server",
    "mcp",
    // Read off `codex --help`: none of these opens an interactive session.
    // `resume` and `fork` do, and `agents` / `cloud` are left interactive
    // when in doubt.
    "review",
    "login",
    "logout",
    "plugin",
    "remote-control",
    "app",
    "completion",
    "update",
    "doctor",
    "sandbox",
    "debug",
    "apply",
    "a",
    "queue",
    "archive",
    "delete",
    "migrate-rollouts",
    "migrate-nfs-db",
    "unarchive",
    "features",
    "help",
];

/// Flags that make Codex print something and exit.
const CODEX_PROBE_FLAGS: &[&str] = &["--version", "-V", "--help", "-h"];

/// Whether a Codex process's first positional argument is one of
/// [`CODEX_BACKGROUND_SUBCOMMANDS`]. A prompt or `resume` is interactive.
pub fn is_background_codex(argv: &[String]) -> bool {
    let args = cli_args(argv);
    let mut i = 0;
    while i < args.len() {
        let a = args[i].as_str();
        if CODEX_VALUE_FLAGS.contains(&a) {
            i += 2;
        } else if a.starts_with('-') {
            if CODEX_PROBE_FLAGS.contains(&a) {
                return true;
            }
            i += 1;
        } else {
            return CODEX_BACKGROUND_SUBCOMMANDS.contains(&a);
        }
    }
    false
}

fn codex_argv_id(args: &[String]) -> Option<String> {
    let mut i = 0;
    let mut in_resume = false;
    while i < args.len() {
        let a = args[i].as_str();
        if a == "-i" || a == "--image" {
            // Variadic: where its values end cannot be told from argv.
            return None;
        }
        if CODEX_VALUE_FLAGS.contains(&a) {
            i += 2;
            continue;
        }
        if a.starts_with('-') {
            if in_resume && a == "--last" {
                return None;
            }
            i += 1;
            continue;
        }
        if !in_resume {
            if a != "resume" {
                // `fork`, `exec`, a prompt, …: not a resume of a known id.
                return None;
            }
            in_resume = true;
            i += 1;
            continue;
        }
        return is_valid_session_id(a).then(|| a.to_string());
    }
    None
}

/// Seconds of slack between the first prompt ymux saw typed into an agy pane
/// and the creation time agy records for that prompt's conversation (clock
/// truncation on both sides, plus the 2 s scan that samples the input).
pub const AGY_INPUT_SLACK: u64 = 2;

/// Whether a write from the page into a pane submits something: it carries a
/// CR or LF. xterm's own replies to a TUI's queries (device attributes,
/// cursor position, colours), focus reports and mouse reports go through the
/// same write path but never contain either, so they do not count as the
/// user prompting the agent.
pub fn is_submit(data: &[u8]) -> bool {
    data.iter().any(|&b| b == b'\r' || b == b'\n')
}

/// The earliest conversation creation time a disk guess may take for `agent`,
/// or `None` when no guess may be made at all.
///
/// For most agents that is the process start. agy writes its transcript only
/// at the first prompt, so an idle agy pane has no conversation of its own on
/// disk and a lone candidate may be a short-lived `agy -p` run elsewhere. An
/// agy guess therefore needs a submit typed into the pane in a later second
/// than the process started (`first_input`; the Enter that launched agy lands
/// in the same second) and only takes a conversation created no earlier than
/// that input, less [`AGY_INPUT_SLACK`]. An unknown start time (0) would make
/// every conversation on the machine eligible.
pub fn guess_floor(agent: AgentKind, start_secs: u64, first_input: Option<u64>) -> Option<u64> {
    if agent != AgentKind::Agy {
        return Some(start_secs);
    }
    let input = first_input.filter(|&i| start_secs != 0 && i > start_secs)?;
    Some(start_secs.max(input.saturating_sub(AGY_INPUT_SLACK)))
}

/// What [`pick_codex_session`] found.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CodexPick<'a> {
    None,
    One(&'a DiskSession),
    Ambiguous,
}

/// Whether `d` was prompted after a process that started at `start`. An
/// unknown start (0) proves nothing.
pub fn prompted_since(d: &DiskSession, start: u64) -> bool {
    start != 0 && d.prompted.is_some_and(|p| p > start)
}

/// How far a history time may be from the submit that accounts for it.
pub const PROMPT_PROOF_SLACK: u64 = 3;

/// `candidates` with `prompted` replaced by the newest of their prompt times
/// that is proven: one of `submits` (when Enter was seen in this pane)
/// accounts for it, or it was proven earlier (`remembered`, which outlives the
/// submit). The history names every Codex on the machine, so a time alone does
/// not say who typed it.
pub fn proven_prompts(
    candidates: &[DiskSession],
    submits: &[u64],
    remembered: &HashMap<String, u64>,
) -> Vec<DiskSession> {
    let mut out = candidates.to_vec();
    for d in &mut out {
        d.prompted = d
            .recent_prompts
            .iter()
            .copied()
            .chain(d.prompted)
            .filter(|p| submits.iter().any(|s| p.abs_diff(*s) <= PROMPT_PROOF_SLACK))
            .chain(remembered.get(&d.session_id).copied())
            .max();
    }
    out
}

/// The rollout of the pane's folder that a Codex process started at `start` is
/// running: one it began, or one prompted after it started (`/resume`). Of
/// several, only the one prompted last, and only if nothing else began later
/// than that prompt. `held` ids belong to someone else. Nothing is picked for
/// a process whose start is unknown (0). The caller passes
/// [`proven_prompts`].
pub fn pick_codex_session<'a>(
    candidates: &'a [DiskSession],
    start: u64,
    held: impl Fn(&str) -> bool,
) -> CodexPick<'a> {
    if start == 0 {
        return CodexPick::None;
    }
    let eligible: Vec<&DiskSession> = candidates
        .iter()
        .filter(|d| d.created.is_some_and(|c| c >= start) || prompted_since(d, start))
        .filter(|d| !held(&d.session_id))
        .collect();
    match eligible[..] {
        [] => return CodexPick::None,
        [only] => return CodexPick::One(only),
        _ => {}
    }
    let latest = eligible
        .iter()
        .copied()
        .filter(|d| prompted_since(d, start))
        .max_by_key(|d| d.prompted);
    match latest {
        Some(best)
            if eligible.iter().all(|&d| {
                std::ptr::eq(d, best) || (d.prompted < best.prompted && d.created <= best.prompted)
            }) =>
        {
            CodexPick::One(best)
        }
        _ => CodexPick::Ambiguous,
    }
}

/// The transcript `proc` most plausibly started, or `None` when that cannot
/// be said with confidence.
///
/// `candidates` are the transcripts recorded for the pane's cwd. The rule:
///
/// 1. Only a transcript whose conversation began **at or after** the
///    process started can be one it started. Yesterday's session in the same
///    folder is older than the process and is out, unless it is a Codex one
///    prompted since ([`pick_codex_session`]).
/// 2. Not one another pane has claimed, nor one another process is known to
///    be running.
/// 3. Of what is left, the **earliest** — the process's first conversation,
///    not whichever one somebody touched last. Codex: the only one, or the
///    one prompted last. agy: only a lone one.
/// 4. And only if **no other agent process could have written it**: one of
///    the same kind, outside this process's own tree, not already known to
///    hold a different conversation, started no later than the transcript
///    (or, for Codex, its last prompt),
///    and in the same directory (or one we cannot read). Two unbound Claudes
///    in one folder, or one in a terminal ymux cannot see, make the answer
///    ambiguous — and no resume beats a wrong one.
///
/// `first_input` is when a submit was first typed into the pane after the
/// process started (see [`guess_floor`]); only agy uses it.
pub fn guess_transcript(
    agent: AgentKind,
    pane_cwd: &str,
    proc: &PaneProcess,
    candidates: &[DiskSession],
    claimed: &HashSet<String>,
    others: &[OtherAgent],
    first_input: Option<u64>,
) -> Option<DiskSession> {
    let floor = guess_floor(agent, proc.start_secs, first_input)?;
    let held_elsewhere = |id: &str| {
        claimed.contains(id)
            || others
                .iter()
                .any(|o| !proc.subtree.contains(&o.pid) && o.known_id.as_deref() == Some(id))
    };
    let first = if agent == AgentKind::Codex {
        match pick_codex_session(candidates, floor, held_elsewhere) {
            CodexPick::One(d) => d,
            CodexPick::None | CodexPick::Ambiguous => return None,
        }
    } else {
        let eligible = || {
            candidates
                .iter()
                .filter(|d| d.created.is_some_and(|c| c >= floor))
                .filter(|d| !held_elsewhere(&d.session_id))
        };
        // agy's conversations carry no cwd and its sub-agents write more of
        // them, so only a lone one is a guess.
        if agent == AgentKind::Agy && eligible().count() != 1 {
            return None;
        }
        eligible().min_by(|a, b| {
            a.created
                .cmp(&b.created)
                .then_with(|| a.session_id.cmp(&b.session_id))
        })?
    };
    // `prompted` is Codex's alone.
    let since = first.created.max(first.prompted)?;
    let contested = others.iter().any(|o| {
        o.kind == agent
            && !proc.subtree.contains(&o.pid)
            && o.known_id.is_none()
            && o.start_secs <= since
            // agy's conversations are machine-wide, so its rivals are too.
            && (agent == AgentKind::Agy
                || o.cwd
                    .as_deref()
                    .map_or(true, |c| ypath::same_path(c, pane_cwd)))
    });
    (!contested).then(|| first.clone())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::SystemTime;

    const CWD: &str = "D:\\Work\\proj";
    const ID_A: &str = "aaaaaaaa-0000-0000-0000-00000000000a";
    const ID_B: &str = "bbbbbbbb-0000-0000-0000-00000000000b";
    const ID_Y: &str = "99999999-0000-0000-0000-000000000099";

    fn argv(parts: &[&str]) -> Vec<String> {
        parts.iter().map(|s| s.to_string()).collect()
    }

    fn proc(pid: u32, start: u64) -> PaneProcess {
        PaneProcess {
            pid,
            start_secs: start,
            argv: argv(&["claude"]),
            subtree: [pid].into_iter().collect(),
        }
    }

    fn other(pid: u32, start: u64) -> OtherAgent {
        OtherAgent {
            kind: AgentKind::Claude,
            pid,
            start_secs: start,
            cwd: Some(CWD.to_string()),
            known_id: None,
        }
    }

    fn transcript(id: &str, created: u64) -> DiskSession {
        DiskSession {
            session_id: id.to_string(),
            cwd: CWD.to_string(),
            modified: SystemTime::UNIX_EPOCH,
            created: Some(created),
            prompted: None,
            recent_prompts: Vec::new(),
        }
    }

    fn guess(p: &PaneProcess, c: &[DiskSession], others: &[OtherAgent]) -> Option<String> {
        guess_transcript(AgentKind::Claude, CWD, p, c, &HashSet::new(), others, None)
            .map(|d| d.session_id)
    }

    #[test]
    fn agy_argv_id_reads_go_style_flags() {
        for a in [
            argv(&["agy", "--conversation", ID_A]),
            argv(&["agy", "--resume", ID_A]),
            argv(&["agy", &format!("-r={ID_A}")]),
            argv(&["agy", &format!("-conversation={ID_A}")]),
            argv(&["C:\\x\\agy.exe", "--model", "m", "--conversation", ID_A]),
        ] {
            assert_eq!(
                argv_session_id(AgentKind::Agy, &a).as_deref(),
                Some(ID_A),
                "{a:?}"
            );
        }
        for a in [
            argv(&["agy", "--conversation", "../x"]),
            argv(&["agy", "-c"]),
            argv(&["agy"]),
        ] {
            assert_eq!(argv_session_id(AgentKind::Agy, &a), None, "{a:?}");
        }
    }

    #[test]
    fn agy_background_and_continue() {
        // What ymux asks for itself is neither a session nor a rival.
        let usage = argv(&["agy", "usage", "--json"]);
        assert!(is_background_agy(&usage) && is_agy_query(&usage));
        assert!(is_agy_query(&argv(&["agy", "models"])));
        assert!(!is_agy_query(&argv(&["agy", "-p", "usage"])));
        for a in [
            argv(&["agy", "-p", "x"]),
            argv(&["agy", "--print=x"]),
            argv(&["agy", "models"]),
            argv(&["agy", "server", "run"]),
            argv(&["agy", "conversations", "list"]),
            argv(&["agy", "--model", "m", "mcp", "list"]),
            argv(&["agy", "--bg-updater"]),
            argv(&["agy", "--help"]),
            argv(&["agy", "--bg-updater=x"]),
            argv(&["agy", "--model", "m", "-p", "x"]),
        ] {
            assert!(is_background_agy(&a), "{a:?}");
        }
        for a in [
            argv(&["agy"]),
            argv(&["agy", "--dangerously-skip-permissions"]),
            argv(&["agy", "-i", "hello"]),
            argv(&["agy", "--model", "models"]),
        ] {
            assert!(!is_background_agy(&a), "{a:?}");
        }
        for a in [
            argv(&["agy", "-c"]),
            argv(&["agy", "--continue"]),
            argv(&["agy", "-c=true"]),
            argv(&["agy", "--model", "m", "-c"]),
        ] {
            assert!(agy_continues(&a), "{a:?}");
        }
        for a in [
            argv(&["agy", "-c=false"]),
            argv(&["agy", "--model", "m", "-c=false"]),
            argv(&["agy"]),
        ] {
            assert!(!agy_continues(&a), "{a:?}");
        }
    }

    #[test]
    fn agy_guess_is_machine_wide() {
        let p = proc(10, 1_000);
        let guess_agy = |c: &[DiskSession], others: &[OtherAgent]| {
            guess_transcript(
                AgentKind::Agy,
                CWD,
                &p,
                c,
                &HashSet::new(),
                others,
                Some(1_100),
            )
            .map(|d| d.session_id)
        };
        let rival = OtherAgent {
            kind: AgentKind::Agy,
            cwd: Some("D:\\elsewhere".to_string()),
            ..other(20, 900)
        };
        let one = [transcript(ID_A, 1_500)];
        assert_eq!(guess_agy(&one, &[rival]), None);
        assert_eq!(guess_agy(&one, &[]), Some(ID_A.to_string()));
        // An unknown process start time makes every conversation eligible.
        let unknown = proc(10, 0);
        assert!(guess_transcript(
            AgentKind::Agy,
            CWD,
            &unknown,
            &one,
            &HashSet::new(),
            &[],
            Some(1_100)
        )
        .is_none());
        assert_eq!(
            guess_agy(&[transcript(ID_A, 1_500), transcript(ID_B, 1_600)], &[]),
            None
        );
    }

    #[test]
    fn only_a_write_with_cr_or_lf_is_a_submit() {
        for data in [&b"hello\r"[..], b"\r", b"\x1b[200~a\rb\x1b[201~", b"x\n"] {
            assert!(is_submit(data), "{data:?}");
        }
        // xterm's replies to queries, focus and mouse reports, plain keys.
        for data in [
            &b"\x1b[?1;2c"[..],
            b"\x1b[12;40R",
            b"\x1b[I",
            b"\x1b[O",
            b"\x1b[<0;10;5M",
            b"\x1b]11;rgb:0000/0000/0000\x1b\\",
            b"h",
            b"",
        ] {
            assert!(!is_submit(data), "{data:?}");
        }
    }

    #[test]
    fn agy_guess_needs_a_prompt_typed_after_start() {
        let p = proc(10, 1_000);
        let g = |c: &[DiskSession], input: Option<u64>| {
            guess_transcript(AgentKind::Agy, CWD, &p, c, &HashSet::new(), &[], input)
                .map(|d| d.session_id)
        };
        // Idle pane: a foreign lone conversation, nothing typed.
        assert_eq!(g(&[transcript(ID_A, 1_200)], None), None);
        // Input at 1100, its conversation created a second later.
        assert_eq!(
            g(&[transcript(ID_A, 1_101)], Some(1_100)),
            Some(ID_A.into())
        );
        // Within the slack either side of the input.
        assert_eq!(
            g(&[transcript(ID_A, 1_100 - AGY_INPUT_SLACK)], Some(1_100)),
            Some(ID_A.into())
        );
        // Created before the pane's first input: someone else's.
        assert_eq!(g(&[transcript(ID_A, 1_050)], Some(1_100)), None);
        // The Enter that launched agy lands in the start second: not a prompt.
        assert_eq!(g(&[transcript(ID_A, 1_001)], Some(1_000)), None);
        assert_eq!(g(&[transcript(ID_A, 1_001)], Some(900)), None);
        // The machine-wide rival rule still applies.
        let rival = OtherAgent {
            kind: AgentKind::Agy,
            cwd: Some("D:\\elsewhere".to_string()),
            ..other(20, 900)
        };
        assert_eq!(
            guess_transcript(
                AgentKind::Agy,
                CWD,
                &p,
                &[transcript(ID_A, 1_101)],
                &HashSet::new(),
                &[rival],
                Some(1_100)
            ),
            None
        );
        // Other agents ignore the input entirely.
        assert_eq!(guess_floor(AgentKind::Codex, 1_000, None), Some(1_000));
        assert_eq!(
            guess_floor(AgentKind::Claude, 1_000, Some(5_000)),
            Some(1_000)
        );
    }

    #[test]
    fn yesterdays_session_in_the_same_folder_is_not_this_process() {
        let p = proc(10, 100_000);
        assert_eq!(guess(&p, &[transcript(ID_Y, 100_000 - 86_000)], &[]), None);
        // Its own conversation, once written, is.
        assert_eq!(
            guess(
                &p,
                &[
                    transcript(ID_Y, 100_000 - 86_000),
                    transcript(ID_A, 100_030)
                ],
                &[]
            ),
            Some(ID_A.to_string())
        );
    }

    #[test]
    fn a_transcript_with_no_recorded_start_is_never_guessed() {
        let mut t = transcript(ID_A, 1_030);
        t.created = None;
        assert_eq!(guess(&proc(10, 1_000), &[t], &[]), None);
    }

    #[test]
    fn the_earliest_eligible_transcript_wins_not_the_newest() {
        let p = proc(10, 1_000);
        assert_eq!(
            guess(&p, &[transcript(ID_B, 1_500), transcript(ID_A, 1_030)], &[]),
            Some(ID_A.to_string())
        );
    }

    #[test]
    fn two_panes_in_one_folder_never_swap() {
        // A starts at 1000, B at 1100. The user prompts in B first (1200),
        // then in A (1300). Both transcripts are after both starts, so from
        // timestamps alone either could be either: neither pane may guess.
        let a = proc(10, 1_000);
        let b = proc(20, 1_100);
        let disk = [transcript(ID_B, 1_200), transcript(ID_A, 1_300)];
        assert_eq!(guess(&a, &disk, &[other(20, 1_100)]), None);
        assert_eq!(guess(&b, &disk, &[other(10, 1_000)]), None);
    }

    #[test]
    fn two_panes_in_one_folder_each_bind_their_own_when_it_is_decidable() {
        // A prompts (1050) before B even starts (1100). A's transcript can
        // only be A's; once A is bound, B's is the only one left for B.
        let a = proc(10, 1_000);
        let b = proc(20, 1_100);
        let disk = [transcript(ID_A, 1_050), transcript(ID_B, 1_200)];
        assert_eq!(
            guess(&a, &disk, &[other(20, 1_100)]),
            Some(ID_A.to_string())
        );
        // B scanned before A is bound: A might have written ID_B.
        assert_eq!(guess(&b, &disk, &[other(10, 1_000)]), None);
        // After A is bound to ID_A it is no longer a candidate author.
        let mut a_bound = other(10, 1_000);
        a_bound.known_id = Some(ID_A.to_string());
        assert_eq!(guess(&b, &disk, &[a_bound]), Some(ID_B.to_string()));
    }

    #[test]
    fn a_claude_in_an_outside_terminal_is_never_adopted() {
        // The pane's Claude has not written anything yet; one started in
        // another terminal in the same folder has — before or after ours.
        let p = proc(10, 1_000);
        for outside_start in [900, 1_100] {
            let o = other(77, outside_start);
            assert_eq!(
                guess(&p, &[transcript(ID_B, 1_200)], std::slice::from_ref(&o)),
                None,
                "outside process started at {outside_start}"
            );
            // Unreadable cwd counts as "could be here".
            let mut blind = o.clone();
            blind.cwd = None;
            assert_eq!(guess(&p, &[transcript(ID_B, 1_200)], &[blind]), None);
            // One in a different folder is not a competitor.
            let mut elsewhere = o;
            elsewhere.cwd = Some("D:\\Work\\other".into());
            assert_eq!(
                guess(&p, &[transcript(ID_B, 1_200)], &[elsewhere]),
                Some(ID_B.to_string())
            );
        }
    }

    #[test]
    fn a_process_known_to_hold_a_transcript_owns_it() {
        let p = proc(10, 1_000);
        let mut o = other(77, 900);
        o.known_id = Some(ID_B.to_string());
        assert_eq!(guess(&p, &[transcript(ID_B, 1_200)], &[o]), None);
        let claimed: HashSet<String> = [ID_A.to_string()].into_iter().collect();
        assert_eq!(
            guess_transcript(
                AgentKind::Claude,
                CWD,
                &p,
                &[transcript(ID_A, 1_100)],
                &claimed,
                &[],
                None
            ),
            None,
            "another pane's claim"
        );
    }

    #[test]
    fn the_agents_own_child_is_not_a_competitor() {
        // node codex.js (pid 10) runs codex.exe (pid 11): one agent.
        let mut p = proc(10, 1_000);
        p.subtree.insert(11);
        let mut child = other(11, 1_001);
        child.kind = AgentKind::Codex;
        let t = [transcript(ID_A, 1_030)];
        assert_eq!(
            guess_transcript(
                AgentKind::Codex,
                CWD,
                &p,
                &t,
                &HashSet::new(),
                &[child],
                None
            )
            .map(|d| d.session_id),
            Some(ID_A.to_string())
        );
    }

    #[test]
    fn a_different_agent_kind_is_not_a_competitor() {
        let mut codex = other(77, 900);
        codex.kind = AgentKind::Codex;
        assert_eq!(
            guess(&proc(10, 1_000), &[transcript(ID_A, 1_030)], &[codex]),
            Some(ID_A.to_string())
        );
    }

    #[test]
    fn claude_argv_names_the_session() {
        let c = AgentKind::Claude;
        assert_eq!(
            argv_session_id(
                c,
                &argv(&["claude", "--resume", ID_A, "--dangerously-skip-permissions"])
            ),
            Some(ID_A.to_string())
        );
        assert_eq!(
            argv_session_id(c, &argv(&["claude", "-r", ID_A])),
            Some(ID_A.to_string())
        );
        assert_eq!(
            argv_session_id(c, &argv(&["claude", &format!("--resume={ID_A}")])),
            Some(ID_A.to_string())
        );
        // A fork runs under a new id argv does not show...
        assert_eq!(
            argv_session_id(c, &argv(&["claude", "--resume", ID_A, "--fork-session"])),
            None
        );
        // ...unless `--session-id` names it — the exact shape a Claude
        // background session was seen running with.
        let bg = argv(&[
            "C:\\Users\\u\\.local\\bin\\claude.exe",
            "--session-id",
            ID_B,
            "--fork-session",
            "--resume",
            &format!("C:\\Users\\u\\.claude\\projects\\D--x\\{ID_A}.jsonl"),
            "--model",
            "opus",
        ]);
        assert_eq!(argv_session_id(c, &bg), Some(ID_B.to_string()));
        // A transcript path as the resume value.
        assert_eq!(
            argv_session_id(
                c,
                &argv(&[
                    "claude",
                    "--resume",
                    &format!("/h/.claude/projects/-w/{ID_A}.jsonl")
                ])
            ),
            Some(ID_A.to_string())
        );
        // Node-hosted.
        assert_eq!(
            argv_session_id(
                c,
                &argv(&[
                    "node",
                    "--max-old-space-size=4096",
                    "/n/@anthropic-ai/claude-code/cli.js",
                    "--resume",
                    ID_A
                ])
            ),
            Some(ID_A.to_string())
        );
        // Nothing to go on.
        for bare in [
            argv(&["claude"]),
            argv(&["claude", "-c"]),
            argv(&["claude", "--resume"]),
            argv(&["claude", "--resume", "my search"]),
        ] {
            assert_eq!(argv_session_id(c, &bare), None, "{bare:?}");
        }
    }

    #[test]
    fn codex_argv_names_the_session() {
        let k = AgentKind::Codex;
        assert_eq!(
            argv_session_id(k, &argv(&["codex", "resume", ID_A])),
            Some(ID_A.to_string())
        );
        assert_eq!(
            argv_session_id(k, &argv(&["codex", "-m", "o3", "resume", "--search", ID_A])),
            Some(ID_A.to_string())
        );
        assert_eq!(
            argv_session_id(
                k,
                &argv(&["node", "/n/@openai/codex/bin/codex.js", "resume", ID_A])
            ),
            Some(ID_A.to_string())
        );
        for none in [
            argv(&["codex"]),
            argv(&["codex", "resume", "--last"]),
            argv(&["codex", "resume", "my-name"]),
            argv(&["codex", "fork", ID_A]),
            argv(&["codex", "review this"]),
            argv(&["codex", "-i", "a.png", "resume", ID_A]),
        ] {
            assert_eq!(argv_session_id(k, &none), None, "{none:?}");
        }
    }

    #[test]
    fn the_claude_pid_file_parses_the_shape_observed_in_the_wild() {
        // Trimmed from a real `~/.claude/sessions/53676.json`.
        let json = r#"{"pid":53676,"sessionId":"20aebce7-f8e2-4582-b480-bf1ae90d7a0b","cwd":"D:\\Work\\proj","startedAt":1790212419413,"procStart":"134346860185931977","version":"2.1.281","kind":"interactive","entrypoint":"cli","status":"idle"}"#;
        let f = parse_claude_pid_file(json).expect("parses");
        assert_eq!(f.pid, 53676);
        assert_eq!(f.session_id, "20aebce7-f8e2-4582-b480-bf1ae90d7a0b");
        assert_eq!(f.started_at_ms, 1_790_212_419_413);
        assert_eq!(f.proc_start_secs, Some(1_790_212_418));
        assert_eq!(f.entrypoint.as_deref(), Some("cli"));
        assert_eq!(parse_claude_pid_file("{}"), None);
        assert_eq!(parse_claude_pid_file("not json"), None);
    }

    #[test]
    fn the_pid_file_is_believed_only_for_this_very_process() {
        let p = proc(53676, 1_790_212_418);
        let file = ClaudePidFile {
            pid: 53676,
            session_id: ID_A.to_string(),
            started_at_ms: 1_790_212_419_413,
            proc_start_secs: None,
            entrypoint: Some("cli".into()),
        };
        assert_eq!(registry_session_id(&p.key(), &file), Some(ID_A.to_string()));
        // A stale file whose pid the OS has since reused.
        let reused = proc(53676, 1_790_300_000);
        assert_eq!(registry_session_id(&reused.key(), &file), None);
        // Some other process's file.
        assert_eq!(
            registry_session_id(&proc(1, 1_790_212_418).key(), &file),
            None
        );
        // The desktop app, or an unsafe id.
        let mut desk = file.clone();
        desk.entrypoint = Some("claude-desktop".into());
        assert_eq!(registry_session_id(&p.key(), &desk), None);
        let mut evil = file;
        evil.session_id = "$(rm -rf /)".into();
        assert_eq!(registry_session_id(&p.key(), &evil), None);
    }

    #[test]
    fn the_pid_file_survives_a_folder_trust_question_left_open() {
        // Seen live: `startedAt` 161 s after the process, answered late.
        let json = r#"{"pid":88076,"sessionId":"605b87c8-ec67-4e4a-bc9a-3e10c0f5dac4","startedAt":1798095040174,"procStart":"134425684792348929","entrypoint":"cli"}"#;
        let file = parse_claude_pid_file(json).expect("parses");
        let id = Some("605b87c8-ec67-4e4a-bc9a-3e10c0f5dac4".to_string());
        assert_eq!(
            registry_session_id(&proc(88076, 1_798_094_879).key(), &file),
            id
        );
        // A reused pid is told apart even within the old two minutes.
        assert_eq!(
            registry_session_id(&proc(88076, 1_798_094_950).key(), &file),
            None
        );
        // Another platform's `procStart` leaves the slack rule in place.
        let other = json.replace("134425684792348929", "Thu Dec 24 15:47:59 2026");
        let file = parse_claude_pid_file(&other).expect("parses");
        assert_eq!(file.proc_start_secs, None);
        assert_eq!(
            registry_session_id(&proc(88076, 1_798_095_000).key(), &file),
            id
        );
    }
}
