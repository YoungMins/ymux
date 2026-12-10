//! Agent links, backend half: the command the canvas calls to read a pane's
//! last agent answer (CLAUDE.md rule 19). Desktop only.

use tauri::ipc::Request;
use tauri::{AppHandle, Webview};

use crate::error::YmuxResult;
use crate::fspath::guard_local;
use crate::remote::chat::last::{last_answer, LastAnswer};
use crate::remote::locate::locate_pane;

/// The newest answer of the agent in `pane_id` that is not older than
/// `since_ms`. Independent of `remote.share_chat`: the text is cleaned but not
/// redacted and goes only to the `main` page, never to a log or the network.
#[tauri::command]
pub async fn canvas_last_answer(
    webview: Webview,
    request: Request<'_>,
    app: AppHandle,
    pane_id: String,
    since_ms: u64,
) -> YmuxResult<LastAnswer> {
    guard_local(&webview, &request, "canvas_last_answer")?;
    Ok(
        tauri::async_runtime::spawn_blocking(move || match locate_pane(&app, &pane_id) {
            None => LastAnswer::Unbound,
            Some(l) => last_answer(&l.binding(), &l.root, &l.pane_cwd, since_ms, &mut None),
        })
        .await
        .unwrap_or(LastAnswer::Stale),
    )
}
