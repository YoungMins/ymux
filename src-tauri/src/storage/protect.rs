//! What is in use, and so may not be deleted. Every doubt protects.
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

use crate::agent_binding::ClaudePidFile;
use crate::agent_scan::{match_agent, ProcEntry};
use crate::agent_sessions::{is_valid_session_id, AgentKind};

/// Anything written within this long is protected.
pub const DAY_SECS: u64 = 24 * 60 * 60;

/// A pid file whose process is not here (WSL, a container) still protects its
/// conversation while it was written this recently.
const ELSEWHERE_SECS: u64 = 7 * DAY_SECS;

/// One `sessions/<pid>.json`: the pid from its name, `None` when unreadable.
pub struct PidFile {
    pub pid: u32,
    pub file: Option<ClaudePidFile>,
    /// When the file was last written.
    pub written: u64,
}

pub struct GuardInput<'a> {
    pub now: u64,
    pub procs: &'a [ProcEntry],
    pub pid_files: &'a [PidFile],
    /// Every id a pane or the manager remembers.
    pub bound: HashSet<String>,
    /// One of the sources above could not be read.
    pub blind: bool,
}

#[derive(Debug, Default, Clone)]
pub struct Guard {
    pub now: u64,
    pub live: HashSet<String>,
    /// Named by a recent pid file whose process is not in our list.
    pub elsewhere: HashSet<String>,
    pub bound: HashSet<String>,
    /// Start of the oldest running Claude.
    pub oldest_claude: Option<u64>,
    /// Start of the oldest running Claude whose conversation is not known.
    pub unknown_since: Option<u64>,
    pub blind: bool,
}

fn earliest(slot: &mut Option<u64>, at: u64) {
    *slot = Some(slot.map_or(at, |old| old.min(at)));
}

/// Is this pid file about the process `proc`? `agent_binding`'s check without
/// its entrypoint rule: a non-terminal Claude is just as alive.
fn same_process(file: &ClaudePidFile, proc: &ProcEntry) -> bool {
    match file.proc_start_secs {
        Some(start) => proc.start_secs == 0 || start.abs_diff(proc.start_secs) <= 1,
        // Written after the process began; older means the pid was reused.
        None => file.started_at_ms / 1000 + 2 >= proc.start_secs,
    }
}

/// Claude Desktop (its main process and `--type=` children), which is not
/// Claude Code: told by where it is installed. Anything else stays a Claude.
fn is_desktop(argv: &[String]) -> bool {
    let Some(exe) = argv.first() else {
        return false;
    };
    let exe = exe.replace('\\', "/").to_ascii_lowercase();
    exe.contains("/anthropicclaude/")
        || exe.contains("/windowsapps/claude_")
        || exe.contains("/claude.app/contents/")
}

pub fn guard(input: GuardInput<'_>) -> Guard {
    let mut guard = Guard {
        now: input.now,
        bound: input.bound,
        blind: input.blind,
        ..Guard::default()
    };
    let by_pid: HashMap<u32, &ProcEntry> = input.procs.iter().map(|p| (p.pid, p)).collect();
    // Pids whose pid file names their conversation.
    let mut known = Vec::new();
    for pid_file in input.pid_files {
        let proc = by_pid.get(&pid_file.pid).filter(|proc| {
            pid_file
                .file
                .as_ref()
                .map_or(true, |file| same_process(file, proc))
        });
        let named = pid_file
            .file
            .as_ref()
            .filter(|file| is_valid_session_id(&file.session_id));
        match (proc, named) {
            (Some(proc), Some(file)) => {
                guard.live.insert(file.session_id.clone());
                earliest(&mut guard.oldest_claude, proc.start_secs);
                known.push(pid_file.pid);
            }
            (Some(proc), None) => {
                earliest(&mut guard.oldest_claude, proc.start_secs);
                earliest(&mut guard.unknown_since, proc.start_secs);
            }
            (None, Some(file)) => {
                if input.now.saturating_sub(pid_file.written) < ELSEWHERE_SECS {
                    guard.elsewhere.insert(file.session_id.clone());
                }
            }
            (None, None) => {}
        }
    }
    // A pid file covers its process, that process's parent (the launcher and
    // the CLI it runs are one Claude), and further up only through `cmd` and
    // `node` shims. Not through a shell: that is how one Claude starts another.
    let mut covered: HashSet<u32> = known.iter().copied().collect();
    // What a Claude with a pid file starts itself is a helper of it.
    covered.extend(
        input
            .procs
            .iter()
            .filter(|p| p.parent.is_some_and(|pp| known.contains(&pp)))
            .map(|p| p.pid),
    );
    for &pid in &known {
        let mut at = by_pid.get(&pid);
        for step in 0..32 {
            let shim = at.is_some_and(|p| {
                matches!(p.exe_stem.to_ascii_lowercase().as_str(), "cmd" | "node")
            });
            if step > 0 && !shim {
                break;
            }
            let Some(parent) = at.and_then(|p| p.parent) else {
                break;
            };
            covered.insert(parent);
            at = by_pid.get(&parent);
        }
    }
    // Every Claude process, with or without a pid file.
    let own = crate::agent_models::own_runs();
    for proc in input.procs {
        if match_agent(&proc.exe_stem, &proc.argv) != Some("claude")
            || own.contains(&proc.pid)
            || is_desktop(&proc.argv)
            || proc.argv.get(1).is_some_and(|a| a == "--ant-search-server")
        {
            continue;
        }
        earliest(&mut guard.oldest_claude, proc.start_secs);
        guard.live.extend(crate::agent_binding::argv_session_id(
            AgentKind::Claude,
            &proc.argv,
        ));
        if !covered.contains(&proc.pid) {
            earliest(&mut guard.unknown_since, proc.start_secs);
        }
    }
    guard
}

impl Guard {
    /// Why an item owned by `sessions` (empty = no owner found), last written
    /// at `newest`, may not be deleted. `temp`: a temp folder, which a running
    /// Claude may still use under an id it no longer reports (`/clear`), or
    /// one that only another session's transcript names.
    pub fn reason(
        &self,
        sessions: &[&str],
        newest: Option<u64>,
        temp: bool,
    ) -> Option<&'static str> {
        if self.blind {
            return Some("unknown");
        }
        let Some(newest) = newest.filter(|n| *n > 0) else {
            return Some("unknown");
        };
        if sessions.iter().any(|s| self.live.contains(*s)) {
            return Some("live");
        }
        if sessions.iter().any(|s| self.elsewhere.contains(*s)) {
            return Some("elsewhere");
        }
        if sessions.iter().any(|s| self.bound.contains(*s)) {
            return Some("bound");
        }
        if self.now.saturating_sub(newest) < DAY_SECS {
            return Some("recent");
        }
        let since = |start: Option<u64>| start.is_some_and(|s| newest >= s);
        let any_claude = temp || sessions.is_empty();
        if since(self.unknown_since) || (any_claude && since(self.oldest_claude)) {
            return Some("since_start");
        }
        None
    }
}

/// Every `sessions/<pid>.json` of these Claude folders, and whether some
/// folder could not be read.
pub fn read_pid_files(claude_dirs: &[PathBuf]) -> (Vec<PidFile>, bool) {
    let mut files = Vec::new();
    let mut blind = false;
    for dir in claude_dirs {
        let dir = dir.join("sessions");
        let entries = match std::fs::read_dir(&dir) {
            Ok(e) => e,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
            Err(_) => {
                blind = true;
                continue;
            }
        };
        for entry in entries {
            let Ok(entry) = entry else {
                blind = true;
                continue;
            };
            let name = entry.file_name();
            let pid = name
                .to_str()
                .and_then(|n| n.strip_suffix(".json"))
                .and_then(|n| n.parse().ok());
            if let Some(pid) = pid {
                let file = crate::agent_scan_disk::read_claude_pid_file(&dir, pid);
                // An unknown time counts as just written.
                let written = entry
                    .metadata()
                    .ok()
                    .and_then(|m| m.modified().ok())
                    .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                    .map_or(u64::MAX, |d| d.as_secs());
                files.push(PidFile { pid, file, written });
            }
        }
    }
    (files, blind)
}

/// A JSON file that may be missing; `Err` when it is there and unusable.
fn json_if_there(path: &Path) -> Result<Option<serde_json::Value>, ()> {
    match std::fs::read_to_string(path) {
        Ok(text) => serde_json::from_str(&text).map(Some).map_err(|_| ()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(_) => Err(()),
    }
}

/// The ids `agent-sessions.json` (`store`) and the manager's `state.json`
/// hold, and whether one of them is there but cannot be read.
pub fn remembered_ids(store: &Path, manager_state: &Path) -> (HashSet<String>, bool) {
    let mut ids = HashSet::new();
    let mut blind = false;
    match json_if_there(store) {
        Ok(Some(serde_json::Value::Object(records))) => ids.extend(
            records
                .values()
                .filter_map(|r| r.get("session_id")?.as_str().map(String::from)),
        ),
        Ok(None) => {}
        _ => blind = true,
    }
    match json_if_there(manager_state) {
        Ok(state) => ids.extend(
            state
                .and_then(|s| s.get("session_id")?.as_str().map(String::from))
                .filter(|id| !id.is_empty()),
        ),
        Err(()) => blind = true,
    }
    (ids, blind)
}
