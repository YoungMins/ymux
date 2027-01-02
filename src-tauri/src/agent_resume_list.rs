//! The conversations the chat view's `/resume` card offers: a folder's own
//! interactive Claude Code or Codex ones, newest first. Unlike the disk guess
//! (`agent_scan_disk`) there is no freshness window. Every read is bounded, and
//! titles are never logged.

use std::collections::{HashMap, HashSet};
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

use crate::agent_scan_disk::{
    claude_dir_matches, codex_is_resumable, parse_claude_head, parse_codex_meta, read_head,
    transcript_root, MAX_DIR_ENTRIES, MAX_HISTORY_BYTES,
};
use crate::agent_sessions::{is_valid_session_id, AgentKind};
use crate::error::{YmuxError, YmuxResult};
use crate::remote::chat::first_user_text;
use crate::remote::chat::rich::strip_ansi;
use crate::remote::clip::clean_chat;

/// Most conversations listed.
pub const LIST_MAX: usize = 30;
/// Most transcripts opened for one list.
const CLAUDE_OPEN_MAX: usize = 300;
/// Higher: the rollouts of every folder and of every subagent share one tree.
const CODEX_OPEN_MAX: usize = 1500;
/// The end of a Claude transcript read for its title record.
const TAIL_BYTES: u64 = 256 * 1024;
const TITLE_CHARS: usize = 120;
/// How long one list may take (a cold disk, a virus scanner): the newest found
/// by then are returned. Finding Codex's rollouts may use half of it.
const TIME_BUDGET: Duration = Duration::from_secs(2);

/// One `ChatSession`. No `Debug`: the title is the user's own text.
#[derive(Serialize)]
pub struct Listed {
    pub id: String,
    pub title: String,
    pub at_ms: u64,
    pub current: bool,
}

struct File {
    path: PathBuf,
    modified: SystemTime,
}

/// The conversations of `cwd` under `config_dir` that `agent` can resume. An
/// error (which names no path) when the transcript folder cannot be read.
pub fn resumable(agent: AgentKind, config_dir: &str, cwd: &str) -> YmuxResult<Vec<Listed>> {
    let start = Instant::now();
    resumable_timed(agent, config_dir, cwd, &|| start.elapsed())
}

/// [`resumable`] on the caller's clock: the time spent so far.
fn resumable_timed(
    agent: AgentKind,
    config_dir: &str,
    cwd: &str,
    elapsed: &dyn Fn() -> Duration,
) -> YmuxResult<Vec<Listed>> {
    if config_dir.is_empty() || cwd.trim().is_empty() {
        return Ok(Vec::new());
    }
    let root = transcript_root(agent, config_dir);
    match agent {
        AgentKind::Claude => claude(&root, cwd, elapsed),
        AgentKind::Codex => codex(&root, Path::new(config_dir), cwd, elapsed),
        AgentKind::Agy => Ok(Vec::new()),
    }
}

/// The transcript folder itself. A missing one holds nothing; any other
/// failure must not pass for an empty list. No path in the error.
fn read_root(root: &Path) -> YmuxResult<Option<std::fs::ReadDir>> {
    match std::fs::read_dir(root) {
        Ok(entries) => Ok(Some(entries)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(YmuxError::Other(format!(
            "the conversations could not be read ({})",
            e.kind()
        ))),
    }
}

/// The regular `.jsonl` files of `dir` (links are not followed).
fn jsonl_files(dir: &Path, budget: &mut usize, out: &mut Vec<File>) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        if *budget == 0 {
            return;
        }
        *budget -= 1;
        let path = entry.path();
        if path.extension().and_then(|e| e.to_str()) != Some("jsonl") {
            continue;
        }
        if !entry.file_type().is_ok_and(|t| t.is_file()) {
            continue;
        }
        // Asked of the file itself: Windows keeps the listing's time stale
        // while a running CLI holds the file open.
        if let Ok(modified) = std::fs::metadata(&path).and_then(|m| m.modified()) {
            out.push(File { path, modified });
        }
    }
}

fn newest_first(files: &mut [File]) {
    files.sort_by_key(|f| std::cmp::Reverse(f.modified));
}

fn listed(id: String, title: String, modified: SystemTime) -> Listed {
    let at = modified.duration_since(UNIX_EPOCH).unwrap_or_default();
    Listed {
        id,
        title,
        at_ms: at.as_millis() as u64,
        current: false,
    }
}

/// `text` as one cleaned line of at most [`TITLE_CHARS`] characters.
fn title_line(text: &str) -> Option<String> {
    let bounded: String = text.chars().take(TITLE_CHARS * 8).collect();
    let line = clean_chat(&strip_ansi(&bounded))
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    let line: String = line.chars().take(TITLE_CHARS).collect();
    (!line.is_empty()).then_some(line)
}

fn first_message(agent: AgentKind, head: &str) -> Option<String> {
    head.lines()
        .find_map(|l| first_user_text(agent, l.as_bytes()).and_then(|t| title_line(&t)))
}

/// Claude's own title near the end of the transcript: the one set by
/// `/rename` (`custom-title`), else the generated one (`ai-title`).
fn claude_title(path: &Path) -> Option<String> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Record {
        r#type: String,
        custom_title: Option<String>,
        ai_title: Option<String>,
    }
    let mut file = std::fs::File::open(path).ok()?;
    let start = file.metadata().ok()?.len().saturating_sub(TAIL_BYTES);
    file.seek(SeekFrom::Start(start)).ok()?;
    let mut bytes = Vec::new();
    file.take(TAIL_BYTES).read_to_end(&mut bytes).ok()?;
    let (mut custom, mut ai) = (None, None);
    // A first line cut by the seek does not parse.
    for line in String::from_utf8_lossy(&bytes).lines().rev() {
        if !(line.starts_with("{\"type\":\"custom-title\"")
            || line.starts_with("{\"type\":\"ai-title\""))
        {
            continue;
        }
        let Ok(r) = serde_json::from_str::<Record>(line) else {
            continue;
        };
        if r.r#type == "custom-title" {
            custom = r.custom_title.as_deref().and_then(title_line);
        } else if ai.is_none() {
            ai = r.ai_title.as_deref().and_then(title_line);
        }
        if custom.is_some() {
            break;
        }
    }
    custom.or(ai)
}

/// The title the `/resume` card shows for one transcript, by bounded reads of
/// its end and its start. The user's text: never logged.
pub(crate) fn claude_session_title(path: &Path) -> Option<String> {
    claude_title(path).or_else(|| {
        read_head(path, usize::MAX).and_then(|head| first_message(AgentKind::Claude, &head))
    })
}

fn claude(projects: &Path, cwd: &str, elapsed: &dyn Fn() -> Duration) -> YmuxResult<Vec<Listed>> {
    let mut budget = MAX_DIR_ENTRIES;
    let mut files = Vec::new();
    let Some(entries) = read_root(projects)? else {
        return Ok(Vec::new());
    };
    for entry in entries.flatten().take(MAX_DIR_ENTRIES) {
        if entry
            .file_name()
            .to_str()
            .is_some_and(|n| claude_dir_matches(cwd, n))
        {
            jsonl_files(&entry.path(), &mut budget, &mut files);
        }
    }
    newest_first(&mut files);
    let mut out: Vec<Listed> = Vec::new();
    let mut seen = HashSet::new();
    for f in files.into_iter().take(CLAUDE_OPEN_MAX) {
        if out.len() >= LIST_MAX || elapsed() >= TIME_BUDGET {
            break;
        }
        let Some(id) = f.path.file_stem().and_then(|s| s.to_str()) else {
            continue;
        };
        if !is_valid_session_id(id) || seen.contains(id) {
            continue;
        }
        let Some(head) = read_head(&f.path, usize::MAX) else {
            continue;
        };
        // The disk guess's own rules: a terminal session of this folder.
        let meta = parse_claude_head(&head);
        if meta.entrypoint.as_deref() != Some("cli")
            || !meta.cwd.is_some_and(|c| ypath::same_path(cwd, &c))
        {
            continue;
        }
        let Some(title) = claude_title(&f.path).or_else(|| first_message(AgentKind::Claude, &head))
        else {
            continue;
        };
        seen.insert(id.to_string());
        out.push(listed(id.to_string(), title, f.modified));
    }
    Ok(out)
}

/// The first prompt of each session in the tail of Codex's `history.jsonl`.
fn codex_prompts(config_dir: &Path) -> HashMap<String, String> {
    #[derive(Deserialize)]
    struct Line {
        session_id: String,
        text: String,
    }
    fn tail(path: &Path) -> Option<Vec<u8>> {
        // Checked first: opening a FIFO would block.
        if !std::fs::metadata(path).ok()?.is_file() {
            return None;
        }
        let mut file = std::fs::File::open(path).ok()?;
        let len = file.metadata().ok()?.len();
        file.seek(SeekFrom::Start(len.saturating_sub(MAX_HISTORY_BYTES)))
            .ok()?;
        let mut bytes = Vec::new();
        file.take(MAX_HISTORY_BYTES).read_to_end(&mut bytes).ok()?;
        Some(bytes)
    }
    let mut out = HashMap::new();
    let Some(bytes) = tail(&config_dir.join("history.jsonl")) else {
        return out;
    };
    // A first line cut by the seek does not parse.
    for line in String::from_utf8_lossy(&bytes).lines() {
        let Ok(l) = serde_json::from_str::<Line>(line) else {
            continue;
        };
        if let Some(title) = title_line(&l.text) {
            out.entry(l.session_id).or_insert(title);
        }
    }
    out
}

/// The subdirectories of `dirs`, newest name first.
fn subdirs(dirs: &[PathBuf], budget: &mut usize) -> Vec<PathBuf> {
    let mut out = Vec::new();
    for dir in dirs {
        let Ok(entries) = std::fs::read_dir(dir) else {
            continue;
        };
        let mut here = Vec::new();
        for entry in entries.flatten() {
            if *budget == 0 {
                break;
            }
            *budget -= 1;
            if entry.file_type().is_ok_and(|t| t.is_dir()) {
                here.push(entry.path());
            }
        }
        here.sort_by(|a, b| b.cmp(a));
        out.extend(here);
    }
    out
}

fn codex(
    sessions: &Path,
    config_dir: &Path,
    cwd: &str,
    elapsed: &dyn Fn() -> Duration,
) -> YmuxResult<Vec<Listed>> {
    if read_root(sessions)?.is_none() {
        return Ok(Vec::new());
    }
    let mut budget = MAX_DIR_ENTRIES;
    // YYYY / MM / DD, newest first: a spent budget loses the oldest days.
    let mut dirs = vec![sessions.to_path_buf()];
    for _ in 0..3 {
        dirs = subdirs(&dirs, &mut budget);
    }
    let mut files = Vec::new();
    for dir in &dirs {
        if elapsed() >= TIME_BUDGET / 2 {
            break;
        }
        jsonl_files(dir, &mut budget, &mut files);
    }
    // By file time, not by day folder: a resumed session appends to its
    // original rollout.
    newest_first(&mut files);
    let prompts = codex_prompts(config_dir);
    let mut out: Vec<Listed> = Vec::new();
    let mut seen = HashSet::new();
    for f in files.into_iter().take(CODEX_OPEN_MAX) {
        if out.len() >= LIST_MAX || elapsed() >= TIME_BUDGET {
            break;
        }
        let Some(first) = read_head(&f.path, 1) else {
            continue;
        };
        let Some(meta) = parse_codex_meta(first.trim_end()) else {
            continue;
        };
        let named = f
            .path
            .file_name()
            .and_then(|n| n.to_str())
            .is_some_and(|n| n.ends_with(&format!("-{}.jsonl", meta.id)));
        if !named
            || !codex_is_resumable(&meta)
            || !ypath::same_path(cwd, &meta.cwd)
            || seen.contains(&meta.id)
        {
            continue;
        }
        let title = prompts.get(&meta.id).cloned().or_else(|| {
            read_head(&f.path, usize::MAX).and_then(|h| first_message(AgentKind::Codex, &h))
        });
        let Some(title) = title else { continue };
        seen.insert(meta.id.clone());
        out.push(listed(meta.id, title, f.modified));
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Value};
    use std::time::Duration;
    use tempfile::TempDir;

    const CWD: &str = "/w/proj";

    fn sid(n: u32) -> String {
        format!("0a1b2c3d-0000-4000-8000-{n:012}")
    }

    fn write(path: &Path, lines: &[Value], age_secs: u64) {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        let text: String = lines.iter().map(|l| format!("{l}\n")).collect();
        std::fs::write(path, text).unwrap();
        let file = std::fs::File::options().write(true).open(path).unwrap();
        file.set_modified(SystemTime::now() - Duration::from_secs(age_secs))
            .unwrap();
    }

    fn user(cwd: &str, entry: &str, text: &str) -> Value {
        json!({"type": "user", "cwd": cwd, "entrypoint": entry,
               "message": {"role": "user", "content": text}})
    }

    fn claude_file(dir: &TempDir, n: u32, lines: &[Value], age: u64) {
        let project = dir.path().join("projects").join("-w-proj");
        write(&project.join(format!("{}.jsonl", sid(n))), lines, age);
    }

    fn list(agent: AgentKind, dir: &TempDir) -> Vec<Listed> {
        resumable(agent, &dir.path().to_string_lossy(), CWD).unwrap()
    }

    fn ids(list: &[Listed]) -> Vec<String> {
        list.iter().map(|l| l.id.clone()).collect()
    }

    #[test]
    fn claude_order_folder_filters_and_titles() {
        let dir = TempDir::new().unwrap();
        // Older than the disk guess's window, and still listed.
        claude_file(&dir, 1, &[user(CWD, "cli", "old one")], 90 * 86_400);
        claude_file(
            &dir,
            2,
            &[
                user(CWD, "cli", "first words"),
                json!({"type": "ai-title", "aiTitle": "Early"}),
                json!({"type": "ai-title", "aiTitle": "Generated"}),
            ],
            10,
        );
        claude_file(&dir, 3, &[user(CWD, "claude-desktop", "desktop")], 1);
        claude_file(&dir, 4, &[user("/w-proj", "cli", "other folder")], 2);
        // No user message and no title: skipped.
        claude_file(
            &dir,
            5,
            &[user(CWD, "cli", "<command-name>/x</command-name>")],
            3,
        );
        claude_file(
            &dir,
            6,
            &[
                user(CWD, "cli", "hi"),
                json!({"type": "custom-title", "customTitle": "Mine"}),
                json!({"type": "ai-title", "aiTitle": "Later generated"}),
            ],
            20,
        );
        let got = list(AgentKind::Claude, &dir);
        assert_eq!(ids(&got), [sid(2), sid(6), sid(1)]);
        let titles: Vec<&str> = got.iter().map(|l| l.title.as_str()).collect();
        assert_eq!(titles, ["Generated", "Mine", "old one"]);
        assert!(got[0].at_ms > got[2].at_ms && !got[0].current);
    }

    #[test]
    fn titles_are_one_clean_bounded_line() {
        let dir = TempDir::new().unwrap();
        let text = format!("<b>a</b>\r\n\u{1b}\u{7}\u{202e}b\t{}", "x".repeat(5000));
        claude_file(&dir, 1, &[user(CWD, "cli", &text)], 1);
        let title = list(AgentKind::Claude, &dir).remove(0).title;
        assert!(title.starts_with("<b>a</b> b x"), "{title}");
        assert_eq!(title.chars().count(), TITLE_CHARS);
        assert!(!title.chars().any(char::is_control));
    }

    #[test]
    fn at_most_thirty_newest() {
        let dir = TempDir::new().unwrap();
        for n in 0..35 {
            claude_file(&dir, n, &[user(CWD, "cli", "m")], u64::from(n) + 1);
        }
        let got = list(AgentKind::Claude, &dir);
        assert_eq!(ids(&got), (0..30).map(sid).collect::<Vec<_>>());
    }

    #[test]
    fn codex_filters_titles_and_order() {
        let dir = TempDir::new().unwrap();
        let rollout = |n: u32, day: &str, cwd: &str, source: &str, ext: &str, age: u64| {
            let path = dir
                .path()
                .join(format!("sessions/2026/01/{day}/rollout-x-{}.{ext}", sid(n)));
            let meta = json!({"type": "session_meta", "payload":
                {"id": sid(n), "cwd": cwd, "source": source}});
            let env = json!({"type": "response_item", "payload": {"type": "message",
                "role": "user", "content": [{"type": "input_text",
                "text": "<environment_context>x</environment_context>"}]}});
            let said = json!({"type": "response_item", "payload": {"type": "message",
                "role": "user", "content": [{"type": "input_text",
                "text": format!("said {n}")}]}});
            write(&path, &[meta, env, said], age);
        };
        rollout(1, "01", CWD, "cli", "jsonl", 5);
        rollout(2, "02", CWD, "cli", "jsonl", 50);
        rollout(3, "02", CWD, "exec", "jsonl", 1);
        rollout(4, "02", "/elsewhere", "cli", "jsonl", 1);
        rollout(5, "02", CWD, "cli", "jsonl.zst", 1);
        let history = format!(
            "{}\n{}\n",
            json!({"session_id": sid(2), "ts": 1, "text": "first\nprompt"}),
            json!({"session_id": sid(2), "ts": 2, "text": "second"}),
        );
        std::fs::write(dir.path().join("history.jsonl"), history).unwrap();
        let got = list(AgentKind::Codex, &dir);
        assert_eq!(ids(&got), [sid(1), sid(2)]);
        assert_eq!(got[0].title, "said 1");
        assert_eq!(got[1].title, "first prompt");
    }

    #[test]
    fn a_file_is_dated_by_itself_not_by_the_listing() {
        use std::io::Write;
        let dir = TempDir::new().unwrap();
        // Written through a second link, a directory entry's time stays old on
        // Windows, as it does for a file a running CLI holds open.
        let other = dir.path().join("elsewhere");
        write(&other, &[user(CWD, "cli", "live")], 90 * 86_400);
        let project = dir.path().join("projects").join("-w-proj");
        std::fs::create_dir_all(&project).unwrap();
        std::fs::hard_link(&other, project.join(format!("{}.jsonl", sid(1)))).unwrap();
        let mut file = std::fs::File::options().append(true).open(&other).unwrap();
        file.write_all(b"{}\n").unwrap();
        drop(file);
        claude_file(&dir, 2, &[user(CWD, "cli", "older")], 3600);
        assert_eq!(ids(&list(AgentKind::Claude, &dir)), [sid(1), sid(2)]);
    }

    #[test]
    fn an_unreadable_root_is_an_error_without_a_path() {
        let dir = TempDir::new().unwrap();
        let home = dir.path().to_string_lossy().into_owned();
        // A file where the folder belongs cannot be listed.
        std::fs::write(dir.path().join("projects"), "x").unwrap();
        std::fs::write(dir.path().join("sessions"), "x").unwrap();
        for agent in [AgentKind::Claude, AgentKind::Codex] {
            let Err(e) = resumable(agent, &home, CWD) else {
                panic!("{agent:?}: listed");
            };
            assert!(!e.to_string().contains(&home), "{e}");
        }
    }

    /// Half a second passes each time the clock is read.
    fn slow() -> impl Fn() -> Duration {
        let reads = std::cell::Cell::new(0);
        move || Duration::from_millis(500) * reads.replace(reads.get() + 1)
    }

    #[test]
    fn a_slow_listing_returns_the_newest_found_in_time() {
        let dir = TempDir::new().unwrap();
        let home = dir.path().to_string_lossy().into_owned();
        for n in 0..10 {
            claude_file(&dir, n, &[user(CWD, "cli", "m")], u64::from(n) * 60 + 1);
            let path = dir
                .path()
                .join(format!("sessions/2026/01/01/rollout-x-{}.jsonl", sid(n)));
            let meta = json!({"type": "session_meta", "payload":
                {"id": sid(n), "cwd": CWD, "source": "cli"}});
            let said = json!({"type": "response_item", "payload": {"type": "message",
                "role": "user", "content": [{"type": "input_text", "text": "m"}]}});
            write(&path, &[meta, said], u64::from(n) * 60 + 1);
        }
        for agent in [AgentKind::Claude, AgentKind::Codex] {
            let got = ids(&resumable_timed(agent, &home, CWD, &slow()).unwrap());
            assert!((1..10).contains(&got.len()), "{agent:?}: {}", got.len());
            assert_eq!(got, (0..got.len() as u32).map(sid).collect::<Vec<_>>());
        }
    }

    #[test]
    fn titles_lose_their_escape_sequences() {
        let dir = TempDir::new().unwrap();
        claude_file(&dir, 1, &[user(CWD, "cli", "\u{1b}[31mred\u{1b}[0m")], 1);
        claude_file(
            &dir,
            2,
            &[
                user(CWD, "cli", "m"),
                json!({"type": "ai-title", "aiTitle": "\u{1b}[1mbold\u{1b}(B title"}),
            ],
            2,
        );
        let got = list(AgentKind::Claude, &dir);
        let titles: Vec<&str> = got.iter().map(|l| l.title.as_str()).collect();
        assert_eq!(titles, ["red", "bold title"]);
    }

    #[test]
    fn nothing_without_a_folder_or_for_agy() {
        let dir = TempDir::new().unwrap();
        claude_file(&dir, 1, &[user(CWD, "cli", "m")], 1);
        let home = dir.path().to_string_lossy().into_owned();
        let empty = |a, h: &str, c| resumable(a, h, c).unwrap().is_empty();
        assert!(empty(AgentKind::Claude, &home, ""));
        assert!(empty(AgentKind::Claude, "", CWD));
        assert!(empty(AgentKind::Agy, &home, CWD));
        // No transcript folder at all is an empty list, not an error.
        assert!(empty(AgentKind::Codex, &home, CWD));
    }
}
