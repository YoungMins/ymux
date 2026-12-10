//! Where a pane's agent transcript is and who it belongs to (CLAUDE.md rule
//! 19). Shared by the remote `chat` / `image` ops and the local canvas
//! (`links::canvas_last_answer`). Locating reads no `RemoteConfig`: each
//! caller keeps its own switch (`share_chat`, `share_images`) or has none.

use tauri::{AppHandle, Manager};

use super::chat;
use crate::agent_scan_disk::transcript_root;
use crate::agent_sessions::{record_matches_pane, session_config_dir, SharedSessions};
use crate::commands::AppState;

/// (agent, session id, config dir): the identity of a remembered path.
pub(crate) type PathKey = (crate::agent_sessions::AgentKind, String, String);

/// Where a pane's transcript is and who it belongs to: what `chat`, `image`
/// and the canvas both need before they read anything.
pub(crate) struct Located {
    pub(crate) id: uuid::Uuid,
    pub(crate) agent: crate::agent_sessions::AgentKind,
    pub(crate) session_id: String,
    pub(crate) record_cwd: String,
    pub(crate) source: crate::agent_sessions::IdSource,
    pub(crate) root: std::path::PathBuf,
    /// The pane's live directory, never the record's own.
    pub(crate) pane_cwd: String,
    pub(crate) key: PathKey,
}

impl Located {
    pub(crate) fn binding(&self) -> chat::Binding<'_> {
        chat::Binding {
            agent: self.agent,
            session_id: &self.session_id,
            record_cwd: &self.record_cwd,
            source: self.source,
        }
    }
}

/// The transcript of the agent in `pane`, if the pane has one it may show:
/// a live pane with a servable agent record that belongs to the pane's own
/// account directories. `None` = nothing to show.
pub(crate) fn locate_pane(app: &AppHandle, pane: &str) -> Option<Located> {
    let state = app.state::<AppState>();
    let id = uuid::Uuid::parse_str(pane).ok()?;
    if !state.pty.has(id) {
        return None;
    }
    // Copy the record out: no lock is held across the disk reads that follow.
    // Running, or an agent-vouched conversation that has just ended (the
    // agent went back to the shell) and no new agent is unbound in the
    // pane: see `SessionTracker::servable_record`.
    let rec = app
        .state::<SharedSessions>()
        .0
        .lock()
        .servable_record(id, crate::agent_sessions::now_secs())?;
    // Only the directories this pane's own agents use: another account's
    // conversation is not this pane's, even if the id matches.
    let home = crate::accounts::home_dirs(dirs::home_dir().as_deref());
    let dirs = state.pty.agent_dirs(id).unwrap_or_else(|| home.clone());
    if !record_matches_pane(&rec, &dirs, &home) {
        return None;
    }
    let config_dir = session_config_dir(&rec, &home).to_string();
    let root = transcript_root(rec.agent, &config_dir);
    // The pane's live directory, never the record's own: a disk-inferred
    // binding is checked against where the pane really is.
    let pane_cwd = state.pty.cwd_for(id).unwrap_or_default();
    let key = (rec.agent, rec.session_id.clone(), config_dir);
    Some(Located {
        id,
        agent: rec.agent,
        session_id: rec.session_id.clone(),
        record_cwd: rec.cwd.clone(),
        source: rec.source,
        root,
        pane_cwd,
        key,
    })
}
