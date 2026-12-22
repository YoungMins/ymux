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

use crate::error::{YmuxError, YmuxResult};
use crate::fspath::guard_local;
use crate::remote::chat::rich;
use crate::remote::locate::{locate_pane, Located, PathKey};
use crate::remote::proto::ChatPos;

/// The transcript path last found per pane, keyed by identity.
#[derive(Default)]
pub struct ChatPaths(Mutex<HashMap<String, (PathKey, PathBuf)>>);

/// Run `f` on the pane's transcript off the async threads; `unbound` when the
/// pane has none to show.
async fn with_pane(
    app: AppHandle,
    pane: String,
    unbound: Value,
    f: impl FnOnce(&Located, &mut Option<PathBuf>) -> Value + Send + 'static,
) -> YmuxResult<Value> {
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
#[tauri::command]
pub async fn agent_chat(
    webview: Webview,
    request: Request<'_>,
    app: AppHandle,
    pane_id: String,
    conv: String,
    after: Option<u64>,
    before: Option<u64>,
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
        move |l, cached| rich::page(&l.binding(), &l.root, &l.pane_cwd, &conv, pos, cached),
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
) -> YmuxResult<Value> {
    guard_local(&webview, &request, "agent_chat_detail")?;
    with_pane(app, pane_id, json!({"result": "gone"}), move |l, cached| {
        rich::detail(&l.binding(), &l.root, &l.pane_cwd, &conv, &id, cached)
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
) -> YmuxResult<Value> {
    guard_local(&webview, &request, "agent_chat_image")?;
    with_pane(app, pane_id, json!({"result": "gone"}), move |l, cached| {
        rich::picture(&l.binding(), &l.root, &l.pane_cwd, &conv, &id, cached)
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
