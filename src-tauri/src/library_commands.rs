//! The page's commands for the app-wide hotkeys and memos (`library.rs`).
//! Synchronous, so changes are applied in the order the page sent them.
//! Desktop only.

use parking_lot::Mutex;
use tauri::ipc::Request;
use tauri::{AppHandle, Emitter, Manager, State, Webview};

use crate::error::YmuxResult;
use crate::fspath::guard_local;
use crate::library::{Library, Prev, PutItem, Snapshot};

const CHANGED_EVENT: &str = "library://changed";

pub struct LibraryState(pub Mutex<Library>);

impl Default for LibraryState {
    fn default() -> Self {
        LibraryState(Mutex::new(Library::load(crate::library::library_path())))
    }
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as u64)
}

/// Run one change, and announce it if it changed anything.
fn change(
    app: &AppHandle,
    state: &LibraryState,
    op: impl FnOnce(&mut Library, u64) -> YmuxResult<bool>,
) -> YmuxResult<Snapshot> {
    let (changed, snapshot) = {
        let mut library = state.0.lock();
        let changed = op(&mut library, now_ms())?;
        (changed, library.snapshot())
    };
    if changed {
        if let Some(sync) = app.try_state::<crate::sync::runtime::SyncRuntime>() {
            sync.library_changed();
        }
        if let Err(e) = app.emit_to("main", CHANGED_EVENT, &snapshot) {
            tracing::warn!(error = %e, "emit library://changed failed");
        }
    }
    Ok(snapshot)
}

#[tauri::command]
pub fn library_list(
    webview: Webview,
    request: Request<'_>,
    state: State<'_, LibraryState>,
) -> YmuxResult<Snapshot> {
    guard_local(&webview, &request, "library_list")?;
    Ok(state.0.lock().snapshot())
}

#[tauri::command]
pub fn library_put(
    webview: Webview,
    request: Request<'_>,
    app: AppHandle,
    state: State<'_, LibraryState>,
    item: PutItem,
) -> YmuxResult<Snapshot> {
    guard_local(&webview, &request, "library_put")?;
    change(&app, &state, |l, now| l.put(item, now))
}

/// The owner's answers to a hotkey a phone wrote. `seen` is what the dialog
/// showed; a newer change is left waiting.
#[tauri::command]
pub fn library_accept(
    webview: Webview,
    request: Request<'_>,
    app: AppHandle,
    state: State<'_, LibraryState>,
    id: String,
    seen: Prev,
) -> YmuxResult<Snapshot> {
    guard_local(&webview, &request, "library_accept")?;
    change(&app, &state, |l, now| l.accept(&id, &seen, now))
}

#[tauri::command]
pub fn library_reject(
    webview: Webview,
    request: Request<'_>,
    app: AppHandle,
    state: State<'_, LibraryState>,
    id: String,
    seen: Prev,
) -> YmuxResult<Snapshot> {
    guard_local(&webview, &request, "library_reject")?;
    change(&app, &state, |l, now| l.reject(&id, &seen, now))
}

#[tauri::command]
pub fn library_remove(
    webview: Webview,
    request: Request<'_>,
    app: AppHandle,
    state: State<'_, LibraryState>,
    id: String,
) -> YmuxResult<Snapshot> {
    guard_local(&webview, &request, "library_remove")?;
    change(&app, &state, |l, now| l.remove(&id, now))
}

#[tauri::command]
pub fn library_reorder(
    webview: Webview,
    request: Request<'_>,
    app: AppHandle,
    state: State<'_, LibraryState>,
    kind: String,
    ids: Vec<String>,
) -> YmuxResult<Snapshot> {
    guard_local(&webview, &request, "library_reorder")?;
    change(&app, &state, |l, now| l.reorder(&kind, &ids, now))
}
