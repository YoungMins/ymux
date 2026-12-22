//! The model a pane's conversation last ran (`agent_chat_models`), read from
//! the same vetted transcript `chat` and the chat view read.

use std::path::{Path, PathBuf};

use super::{conv_id, resolve, Binding, Resolved};
use crate::agent_models::{scan_tail, Turn};

/// The newest model record, or `None` when the transcript may not or cannot be
/// read or has none.
pub fn latest(
    b: &Binding<'_>,
    root: &Path,
    pane_cwd: &str,
    cached: &mut Option<PathBuf>,
) -> Option<Turn> {
    let Resolved::Open(mut o) = resolve(b, root, pane_cwd, cached) else {
        return None;
    };
    let found = scan_tail(&mut o.file, o.len, b.agent)?;
    let conv = conv_id(b.agent, b.session_id, &o.path, o.id);
    Some(Turn {
        model: found.model,
        effort: found.effort,
        turn: format!("{conv}:{}", found.offset),
    })
}
