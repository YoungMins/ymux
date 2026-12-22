//! `agent_chat_commands`: the user's own slash commands for a pane's agent,
//! for the chat view's message box (`agent_commands`). Desktop only, local
//! only.

use serde_json::{json, Value};
use tauri::ipc::Request;
use tauri::{AppHandle, Manager, Webview};

use crate::agent_commands;
use crate::agent_models::agent_kind;
use crate::commands::AppState;
use crate::error::{YmuxError, YmuxResult};
use crate::fspath::guard_local;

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
