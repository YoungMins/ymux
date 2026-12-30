//! `agent_chat_commands`: the user's own slash commands for a pane's agent,
//! for the chat view's message box (`agent_commands`), and `agent_chat_sessions`:
//! the conversations its `/resume` card offers (`agent_resume_list`). Desktop
//! only, local only.

use serde_json::{json, Value};
use tauri::ipc::Request;
use tauri::{AppHandle, Manager, Webview};

use crate::agent_commands;
use crate::agent_models::agent_kind;
use crate::agent_resume_list;
use crate::agent_sessions::AgentKind;
use crate::agents::SharedAgents;
use crate::commands::AppState;
use crate::error::{YmuxError, YmuxResult};
use crate::fspath::guard_local;
use crate::remote::locate::locate_pane;

/// `ChatCommand[]` for `agent` in the pane's own account folders and live
/// directory.
#[tauri::command]
pub async fn agent_chat_commands(
    webview: Webview,
    request: Request<'_>,
    app: AppHandle,
    pane_id: String,
    agent: String,
) -> YmuxResult<Value> {
    guard_local(&webview, &request, "agent_chat_commands")?;
    let Some(kind) = agent_kind(&agent) else {
        return Ok(json!([]));
    };
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        // A pane that is gone has no folders of its own to read.
        let Some(id) = uuid::Uuid::parse_str(&pane_id)
            .ok()
            .filter(|id| state.pty.has(*id))
        else {
            return json!([]);
        };
        let dirs = state
            .pty
            .agent_dirs(id)
            .unwrap_or_else(|| crate::accounts::home_dirs(dirs::home_dir().as_deref()));
        let cwd = state.pty.cwd_for(id).unwrap_or_default();
        json!(agent_commands::cached(kind, &dirs, &cwd))
    })
    .await
    .map_err(|e| YmuxError::Other(e.to_string()))
}

/// `ChatSession[]`: the conversations of the pane's folder that its agent can
/// resume, the pane's present one marked.
#[tauri::command]
pub async fn agent_chat_sessions(
    webview: Webview,
    request: Request<'_>,
    app: AppHandle,
    pane_id: String,
) -> YmuxResult<Value> {
    guard_local(&webview, &request, "agent_chat_sessions")?;
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let Some(id) = uuid::Uuid::parse_str(&pane_id)
            .ok()
            .filter(|id| state.pty.has(*id))
        else {
            return Ok(json!([]));
        };
        let bound = locate_pane(&app, &pane_id);
        // A CLI that has not been prompted yet has no conversation to go by:
        // the running agent says which one it is.
        let lead = app
            .state::<SharedAgents>()
            .0
            .lock()
            .snapshot()
            .get(&id)
            .and_then(|p| p.lead.as_ref())
            .and_then(|a| agent_kind(&a.kind));
        let Some(kind) = lead.or_else(|| bound.as_ref().map(|l| l.agent)) else {
            return Ok(json!([]));
        };
        if kind == AgentKind::Agy {
            return Ok(json!([]));
        }
        let dirs = state
            .pty
            .agent_dirs(id)
            .unwrap_or_else(|| crate::accounts::home_dirs(dirs::home_dir().as_deref()));
        let cwd = state.pty.cwd_for(id).unwrap_or_default();
        // No lock is held across the disk reads.
        let mut list = agent_resume_list::resumable(kind, dirs.for_agent(kind), &cwd)?;
        if let Some(b) = bound.filter(|b| b.agent == kind) {
            for s in &mut list {
                s.current = s.id == b.session_id;
            }
        }
        Ok(json!(list))
    })
    .await
    .map_err(|e| YmuxError::Other(e.to_string()))?
}
