//! The chat view (experimental): a pane's own agent conversation, read from
//! its transcript by `remote::chat::rich`. Desktop only and local only: the
//! text is cleaned but not redacted, goes to the `main` page and is never
//! logged. No `remote.*` switch applies.

use std::collections::HashMap;
use std::path::PathBuf;

use parking_lot::Mutex;
use serde_json::{json, Value};
use tauri::ipc::Request;
use tauri::{AppHandle, Manager, Webview};

use crate::agent_models;
use crate::agent_sessions::AgentKind;
use crate::commands::AppState;
use crate::error::{YmuxError, YmuxResult};
use crate::fspath::guard_local;
use crate::remote::chat::{model, rich, subagents};
use crate::remote::locate::{locate_pane, Located, PathKey};
use crate::remote::proto::ChatPos;

/// The transcript path last found per pane, keyed by identity.
#[derive(Default)]
pub struct ChatPaths(Mutex<HashMap<String, (PathKey, PathBuf)>>);

/// Run `f` on the pane's transcript off the async threads; `unbound` when the
/// pane has none to show.
async fn with_pane<T: Send + 'static>(
    app: AppHandle,
    pane: String,
    unbound: T,
    f: impl FnOnce(&Located, &mut Option<PathBuf>) -> T + Send + 'static,
) -> YmuxResult<T> {
    tauri::async_runtime::spawn_blocking(move || {
        let paths = app.state::<ChatPaths>();
        let Some(l) = locate_pane(&app, &pane) else {
            paths.0.lock().remove(&pane);
            return unbound;
        };
        // No lock is held across the disk reads.
        let mut cached = paths
            .0
            .lock()
            .get(&pane)
            .filter(|(k, _)| *k == l.key)
            .map(|(_, p)| p.clone());
        let out = f(&l, &mut cached);
        let mut map = paths.0.lock();
        match cached {
            Some(p) => map.insert(pane, (l.key.clone(), p)),
            None => map.remove(&pane),
        };
        out
    })
    .await
    .map_err(|e| YmuxError::Other(e.to_string()))
}

/// `ChatReply`: the newest page, or the one after / before a position.
// The arguments are the IPC call's own.
#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn agent_chat(
    webview: Webview,
    request: Request<'_>,
    app: AppHandle,
    pane_id: String,
    conv: String,
    after: Option<u64>,
    before: Option<u64>,
    sub: Option<String>,
) -> YmuxResult<Value> {
    guard_local(&webview, &request, "agent_chat")?;
    let pos = match (after, before) {
        (Some(a), _) => Some(ChatPos::After(a)),
        (None, Some(b)) => Some(ChatPos::Before(b)),
        _ => None,
    };
    with_pane(
        app,
        pane_id,
        json!({"state": "unbound"}),
        move |l, cached| {
            let b = l.binding();
            rich::page(&b, &l.root, &l.pane_cwd, &conv, pos, sub.as_deref(), cached)
        },
    )
    .await
}

/// `ChatDetail`: the whole message, input or output of one item.
#[tauri::command]
pub async fn agent_chat_detail(
    webview: Webview,
    request: Request<'_>,
    app: AppHandle,
    pane_id: String,
    conv: String,
    id: String,
    sub: Option<String>,
) -> YmuxResult<Value> {
    guard_local(&webview, &request, "agent_chat_detail")?;
    with_pane(app, pane_id, json!({"result": "gone"}), move |l, cached| {
        let b = l.binding();
        rich::detail(&b, &l.root, &l.pane_cwd, &conv, &id, sub.as_deref(), cached)
    })
    .await
}

/// `ChatPicture`: one listed picture, whole.
#[tauri::command]
pub async fn agent_chat_image(
    webview: Webview,
    request: Request<'_>,
    app: AppHandle,
    pane_id: String,
    conv: String,
    id: String,
    sub: Option<String>,
) -> YmuxResult<Value> {
    guard_local(&webview, &request, "agent_chat_image")?;
    with_pane(app, pane_id, json!({"result": "gone"}), move |l, cached| {
        let b = l.binding();
        rich::picture(&b, &l.root, &l.pane_cwd, &conv, &id, sub.as_deref(), cached)
    })
    .await
}

/// `ModelState | null`: the models `agent`'s CLI offers and the one the pane
/// runs (the newest record of its transcript, else the CLI's saved default).
#[tauri::command]
pub async fn agent_chat_models(
    webview: Webview,
    request: Request<'_>,
    app: AppHandle,
    pane_id: String,
    agent: String,
) -> YmuxResult<Value> {
    guard_local(&webview, &request, "agent_chat_models")?;
    let Some(kind) = agent_models::agent_kind(&agent) else {
        return Ok(Value::Null);
    };
    let turn = with_pane(app.clone(), pane_id.clone(), None, move |l, cached| {
        // A conversation of another agent is not this one's.
        (l.agent == kind)
            .then(|| model::latest(&l.binding(), &l.root, &l.pane_cwd, cached))
            .flatten()
    })
    .await?;
    tauri::async_runtime::spawn_blocking(move || {
        // The pane's own account directories, as `locate_pane` takes them.
        let dirs = uuid::Uuid::parse_str(&pane_id)
            .ok()
            .and_then(|id| app.state::<AppState>().pty.agent_dirs(id))
            .unwrap_or_else(|| crate::accounts::home_dirs(dirs::home_dir().as_deref()));
        let dir = dirs.for_agent(kind);
        let file = match kind {
            AgentKind::Codex => "config.toml",
            AgentKind::Claude | AgentKind::Agy => "settings.json",
        };
        let config = agent_models::read_file(dir, file);
        let models = match kind {
            AgentKind::Claude => {
                // `.claude.json` sits in `CLAUDE_CONFIG_DIR`, else at home.
                let account = match &dirs.claude_env {
                    Some(d) => Some(d.clone()),
                    None => dirs::home_dir().map(|h| h.display().to_string()),
                };
                let seen = account.and_then(|d| agent_models::read_account(&d));
                agent_models::claude_models(seen.as_deref(), config.as_deref())
            }
            AgentKind::Codex => agent_models::read_file(dir, "models_cache.json")
                .map(|t| agent_models::parse_codex_cache(&t))
                .unwrap_or_default(),
            AgentKind::Agy => agent_models::agy_models(),
        };
        let state = agent_models::assemble(kind, models, turn, config.as_deref());
        serde_json::to_value(state).unwrap_or(Value::Null)
    })
    .await
    .map_err(|e| YmuxError::Other(e.to_string()))
}

/// `ChatSubagent[]`: the subagents of the pane's present conversation.
#[tauri::command]
pub async fn agent_chat_subagents(
    webview: Webview,
    request: Request<'_>,
    app: AppHandle,
    pane_id: String,
) -> YmuxResult<Value> {
    guard_local(&webview, &request, "agent_chat_subagents")?;
    with_pane(app, pane_id, json!([]), |l, cached| {
        json!(subagents::list(&l.binding(), &l.root, &l.pane_cwd, cached))
    })
    .await
}

/// Files to attach to a message; empty when the dialog was cancelled.
#[tauri::command]
pub async fn agent_chat_pick_files(
    webview: Webview,
    request: Request<'_>,
) -> YmuxResult<Vec<String>> {
    guard_local(&webview, &request, "agent_chat_pick_files")?;
    Ok(rfd::AsyncFileDialog::new()
        .set_parent(&webview.window())
        .pick_files()
        .await
        .unwrap_or_default()
        .into_iter()
        .map(|f| f.path().to_string_lossy().into_owned())
        .collect())
}
