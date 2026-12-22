//! The last answer of an agent's latest turn, for the local canvas.
//!
//! Same vetting and line parsing as the remote `chat` reader, but the text is
//! only cleaned, NOT redacted: it never leaves the machine (the caller hands it
//! to the `main` page and a local PTY, never to a log, webhook or remote reply).

use std::path::{Path, PathBuf};

use super::json::{self, J};
use super::{
    claude_raw, codex_raw, resolve, rfc3339_ms, Binding, Raw, Resolved, Src, MAX_LINE, MAX_READ,
};
use crate::agent_sessions::AgentKind;
use crate::remote::clip::clean_chat;

/// Most bytes of an answer, the truncation marker included.
pub const ANSWER_MAX: usize = 32 * 1024;
/// Put where the middle of an over-long answer was cut out.
pub const TRUNCATED: &str = "\n[… answer truncated by ymux …]\n";
/// A last line longer than this is not kept through a cut.
const LAST_LINE_MAX: usize = 1024;

#[derive(Clone, PartialEq, Eq, serde::Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum LastAnswer {
    Answer {
        text: String,
        at_ms: u64,
        id: String,
        truncated: bool,
    },
    /// No final answer newer than `since_ms` yet (or a read error: retry).
    Stale,
    /// Located, but nothing may be read (no file, refused by the vetting).
    None,
    /// The pane has no servable agent record (set by the command, never here).
    Unbound,
}

// The text is unredacted (rule 17): `Debug` shows its length, never its content.
impl std::fmt::Debug for LastAnswer {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Answer {
                text,
                at_ms,
                id,
                truncated,
            } => f
                .debug_struct("Answer")
                .field("text_len", &text.len())
                .field("at_ms", at_ms)
                .field("id", id)
                .field("truncated", truncated)
                .finish(),
            Self::Stale => f.write_str("Stale"),
            Self::None => f.write_str("None"),
            Self::Unbound => f.write_str("Unbound"),
        }
    }
}

/// Keep `text` whole when it fits; otherwise its start, the marker and its last
/// non-empty line (the reply tag lives there), at most [`ANSWER_MAX`] bytes.
pub(crate) fn cap_answer(text: &str) -> (String, bool) {
    if text.len() <= ANSWER_MAX {
        return (text.to_string(), false);
    }
    let (last_start, last) = text
        .rmatch_indices('\n')
        .map(|(i, _)| i + 1)
        .chain(std::iter::once(0))
        .map(|s| (s, text.get(s..).unwrap_or("")))
        .find(|(_, l)| !l.trim().is_empty())
        .unwrap_or((text.len(), ""));
    let (last_start, last) = if last.len() > LAST_LINE_MAX {
        (text.len(), "")
    } else {
        (last_start, last)
    };
    let mut end = ANSWER_MAX
        .saturating_sub(TRUNCATED.len())
        .saturating_sub(last.len())
        .min(last_start);
    while end > 0 && !text.is_char_boundary(end) {
        end -= 1;
    }
    let head = text.get(..end).unwrap_or("");
    (format!("{head}{TRUNCATED}{last}"), true)
}

/// One kept item of a line: its role and cleaned text.
fn line_items(agent: AgentKind, line: &[u8]) -> Option<(u64, Vec<(&'static str, String)>)> {
    let end = line
        .iter()
        .rposition(|b| !b.is_ascii_whitespace())
        .map_or(0, |i| i + 1);
    let line = line.get(..end).filter(|l| !l.is_empty())?;
    let v = json::parse_with(line, json::NODE_MAX)?;
    let ts_key = if agent == AgentKind::Agy {
        "created_at"
    } else {
        "timestamp"
    };
    let ts = v
        .get(ts_key)
        .and_then(J::as_str)
        .and_then(rfc3339_ms)
        .unwrap_or(0);
    let raw = match agent {
        AgentKind::Claude => claude_raw(&v, false, false),
        AgentKind::Codex => codex_raw(&v, false),
        AgentKind::Agy => return Some((ts, agy_items(&v))),
    };
    let items = raw
        .into_iter()
        .filter_map(|r| match r {
            Raw::Text(role, t, _) => {
                let t = clean_chat(&t);
                (!t.trim().is_empty()).then_some((role, t))
            }
            Raw::Tool(..) | Raw::ToolPics(..) => Some(("tool", String::new())),
        })
        .collect();
    Some((ts, items))
}

/// Items of one `transcript_full.jsonl` line of agy. Tolerant: unknown fields,
/// types and shapes only make a boundary. `thinking` is never read.
fn agy_items(v: &J<'_>) -> Vec<(&'static str, String)> {
    let boundary = || vec![("tool", String::new())];
    if v.get("type").and_then(J::as_str) != Some("PLANNER_RESPONSE") {
        return boundary();
    }
    if v.get("status").is_some_and(|s| s.as_str() != Some("DONE")) {
        return boundary();
    }
    let mut items = Vec::new();
    if let Some(text) = v.get("content").and_then(J::as_str) {
        let text = clean_chat(text);
        if !text.trim().is_empty() {
            items.push(("assistant", text));
        }
    }
    if v.get("tool_calls")
        .and_then(J::as_array)
        .is_some_and(|c| !c.is_empty())
    {
        items.push(("tool", String::new()));
    }
    items
}

/// The trailing run of assistant text of the newest turn, if it is newer than
/// `since_ms`. Reads through the vetted handle only, newest lines first, at
/// most [`MAX_READ`] bytes.
pub fn last_answer(
    b: &Binding<'_>,
    root: &Path,
    pane_cwd: &str,
    since_ms: u64,
    cached: &mut Option<PathBuf>,
) -> LastAnswer {
    let opened = match resolve(b, root, pane_cwd, cached) {
        Resolved::Open(o) => o,
        Resolved::Nothing => return LastAnswer::None,
        Resolved::Io => return LastAnswer::Stale,
    };
    let mut src = Src::new(opened.file, opened.len);
    let Ok(end) = src.last_complete_end() else {
        return LastAnswer::Stale;
    };
    match walk(&mut src, b.agent, end) {
        Some((run, at_ms, id))
            if at_ms != 0 && at_ms >= answer_floor(b.agent, since_ms) && !run.is_empty() =>
        {
            let (text, truncated) = cap_answer(&run);
            LastAnswer::Answer {
                text,
                at_ms,
                id,
                truncated,
            }
        }
        _ => LastAnswer::Stale,
    }
}

/// The oldest answer stamp that still counts as newer than `since_ms`.
/// agy stamps every step of a turn with the turn's start (the moment it took
/// the prompt), in whole seconds, so its answer to a prompt pasted at
/// `since_ms` carries a stamp at or just below it: compare against the
/// whole second, less one second of slack. An answer of an earlier turn is
/// stamped at that turn's start and stays below.
fn answer_floor(agent: AgentKind, since_ms: u64) -> u64 {
    match agent {
        AgentKind::Agy => (since_ms - since_ms % 1000).saturating_sub(1000),
        _ => since_ms,
    }
}

/// `(text, at_ms, id)` of the run, or `None` on a read error.
fn walk(src: &mut Src, agent: AgentKind, end: u64) -> Option<(String, u64, String)> {
    let mut buf: Vec<u8> = Vec::new(); // file bytes [lo, end_of_buf)
    let mut lo = end;
    let mut hi = end; // the line being looked for ends before `hi`
    let mut read = 0u64;
    let mut chunk = 64 * 1024u64;
    let mut run: Vec<String> = Vec::new(); // newest first
    let mut newest: Option<(u64, String)> = None;
    while hi > 0 {
        let text_end = hi - 1; // the newline closing the line
        let ls = loop {
            let hay = usize::try_from(text_end.saturating_sub(lo)).ok()?;
            if text_end > lo {
                if let Some(i) = buf.get(..hay)?.iter().rposition(|c| *c == b'\n') {
                    break Some(lo + i as u64 + 1);
                }
            }
            if lo == 0 {
                break Some(0);
            }
            if text_end.saturating_sub(lo) > MAX_LINE || read >= MAX_READ {
                break None;
            }
            let n = chunk.min(lo).min(MAX_READ - read);
            let more = src.raw(lo - n, n).ok()?;
            read += n;
            chunk = (chunk * 2).min(1024 * 1024);
            lo -= n;
            let mut nb = more;
            nb.extend_from_slice(&buf);
            buf = nb;
        };
        let Some(ls) = ls else { break };
        if text_end - ls > MAX_LINE {
            break;
        }
        let (a, z) = (
            usize::try_from(ls - lo).ok()?,
            usize::try_from(text_end - lo).ok()?,
        );
        let line = buf.get(a..z);
        let parsed = line.and_then(|l| line_items(agent, l));
        // A non-blank line that does not parse could be the user turn that
        // separates two runs: once the run has begun, stop rather than glue
        // an older turn's text on.
        if parsed.is_none()
            && newest.is_some()
            && line.is_some_and(|l| l.iter().any(|c| !c.is_ascii_whitespace()))
        {
            break;
        }
        if let Some((ts, items)) = parsed {
            let mut stop = false;
            for (idx, (role, text)) in items.into_iter().enumerate().rev() {
                if role != "assistant" {
                    stop = true;
                    break;
                }
                if newest.is_none() {
                    newest = Some((ts, format!("{ls}.{idx}")));
                }
                run.push(text);
            }
            if stop {
                break;
            }
        }
        hi = ls;
    }
    let (at_ms, id) = newest.unwrap_or((0, String::new()));
    run.reverse();
    Some((run.join("\n\n"), at_ms, id))
}
