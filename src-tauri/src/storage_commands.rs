//! The storage view's commands (CLAUDE.md rule 24; `desktop` only). The page
//! gets a scan with opaque ids and sends ids back, never a path. Walking and
//! deleting run on threads of their own, one at a time, with no app lock held.
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use parking_lot::Mutex;
use serde::Serialize;
use tauri::ipc::Request;
use tauri::{AppHandle, Emitter, Manager, State, Webview};

use crate::agent_scan::{exe_stem, ProcEntry};
use crate::commands::AppState;
use crate::error::{YmuxError, YmuxResult};
use crate::fspath::guard_local;
use crate::storage::{self, Guard, GuardInput, OwnerCache, Roots, Scan, WorkspaceFolders};

const CHANGED_EVENT: &str = "storage://changed";
const PROGRESS_EVENT: &str = "storage://progress";
/// A cached scan younger than this is not redone just because the view opened.
const FRESH: Duration = Duration::from_secs(10 * 60);
/// The first background scan, and how often after it (for the size warning).
const FIRST_SCAN: Duration = Duration::from_secs(2 * 60);
const SCAN_EVERY: Duration = Duration::from_secs(6 * 60 * 60);

#[derive(Default)]
struct Inner {
    /// A scan or a deletion is running.
    busy: AtomicBool,
    scanning: AtomicBool,
    last: Mutex<Option<(Instant, Arc<Scan>)>>,
    /// Bytes on disk, from the latest scan of either sort.
    total: Mutex<Option<u64>>,
    /// A totals-only walk is running (it does not stand in a scan's way).
    totalling: AtomicBool,
    /// Full scans whose totals are out, so an older measurement is dropped.
    scans: AtomicU64,
    owners: Mutex<OwnerCache>,
}

#[derive(Default)]
pub struct StorageState(Arc<Inner>);

#[derive(Serialize)]
pub struct StorageView {
    scanning: bool,
    can_delete: bool,
    scan: Option<Arc<Scan>>,
}

/// Marks the one running operation; dropped (also on a panic) when it ends.
struct Busy(Arc<Inner>);

impl Busy {
    fn take(inner: &Arc<Inner>) -> Option<Self> {
        (!inner.busy.swap(true, Ordering::SeqCst)).then(|| Self(inner.clone()))
    }
}

impl Drop for Busy {
    fn drop(&mut self) {
        self.0.scanning.store(false, Ordering::SeqCst);
        self.0.busy.store(false, Ordering::SeqCst);
    }
}

fn now_secs() -> u64 {
    crate::agent_sessions::now_secs()
}

/// The folders on this machine, and whether this build may delete in them.
fn roots(app: &AppHandle) -> (Roots, Roots, bool) {
    let state = app.state::<AppState>();
    let home = dirs::home_dir();
    let mut dirs: Vec<_> = crate::accounts::account_dirs(
        &state.config.snapshot().accounts,
        |k| std::env::var(k).ok(),
        home.as_deref(),
    )
    .into_iter()
    .map(|(_, d)| d)
    .collect();
    dirs.extend(state.pty.agent_dirs_snapshot().into_values());
    let distinct = |pick: fn(&crate::accounts::AgentDirs) -> &String| {
        let pairs = dirs.iter().map(|d| (String::new(), pick(d).clone()));
        crate::accounts::distinct(pairs)
            .into_iter()
            .map(|g| PathBuf::from(g.dir))
            .collect::<Vec<_>>()
    };
    let real = Roots {
        claude: distinct(|d| &d.claude),
        codex: distinct(|d| &d.codex),
        agy: distinct(|d| &d.agy),
        temp: vec![std::env::temp_dir().join("claude")],
        claude_all: Vec::new(),
    };
    let dev = std::env::var(storage::DEV_ROOT_ENV).ok();
    let (used, can_delete) =
        storage::resolve_roots(cfg!(debug_assertions), dev.as_deref(), real.clone());
    (storage::distinct_roots(used), real, can_delete)
}

fn processes() -> Vec<ProcEntry> {
    use sysinfo::{ProcessRefreshKind, ProcessesToUpdate, System, UpdateKind};
    let mut system = System::new();
    system.refresh_processes_specifics(
        ProcessesToUpdate::All,
        true,
        ProcessRefreshKind::nothing()
            .with_exe(UpdateKind::Always)
            .with_cmd(UpdateKind::Always),
    );
    system
        .processes()
        .values()
        .map(|p| ProcEntry {
            pid: p.pid().as_u32(),
            parent: p.parent().map(|pp| pp.as_u32()),
            exe_stem: exe_stem(p.exe(), &p.name().to_string_lossy()),
            argv: p
                .cmd()
                .iter()
                .map(|a| a.to_string_lossy().into_owned())
                .collect(),
            start_secs: p.start_time(),
            cwd: None,
        })
        .collect()
}

/// What is in use right now.
fn guard(app: &AppHandle, used: &Roots, real: &Roots) -> Guard {
    // The real Claude folders too: under a dev override they still run.
    let mut claude = used.claude.clone();
    claude.extend(real.claude.iter().cloned());
    let (pid_files, unread) = storage::read_pid_files(&claude);
    let manager = dirs::home_dir().map(|h| crate::manager::ManagerPaths::under(&h).state);
    let (mut bound, unusable) = storage::remembered_ids(
        &crate::agent_sessions::store_path(),
        &manager.clone().unwrap_or_default(),
    );
    bound.extend(
        app.state::<crate::agent_sessions::SharedSessions>()
            .0
            .lock()
            .store()
            .sessions
            .values()
            .map(|s| s.session_id.clone()),
    );
    let procs = processes();
    storage::guard(GuardInput {
        now: now_secs(),
        procs: &procs,
        pid_files: &pid_files,
        bound,
        blind: unread || unusable || manager.is_none() || procs.is_empty(),
    })
}

fn workspaces(app: &AppHandle) -> Vec<WorkspaceFolders> {
    let config = app.state::<AppState>().config.snapshot();
    config
        .workspaces
        .iter()
        .map(|w| WorkspaceFolders {
            name: w.id.to_string(),
            folders: w.panes().iter().filter_map(|p| p.cwd.clone()).collect(),
        })
        .collect()
}

fn changed(app: &AppHandle) {
    if let Err(e) = app.emit_to("main", CHANGED_EVENT, ()) {
        tracing::warn!(error = %e, "emit storage://changed failed");
    }
}

/// Scan on a thread of its own, unless something is already running.
fn start_scan(app: &AppHandle, inner: &Arc<Inner>) {
    let Some(busy) = Busy::take(inner) else {
        return;
    };
    inner.scanning.store(true, Ordering::SeqCst);
    let handle = app.clone();
    let spawned = std::thread::Builder::new()
        .name("ymux-storage-scan".into())
        .spawn(move || {
            let inner = busy.0.clone();
            let (used, real, _) = roots(&handle);
            let guard = guard(&handle, &used, &real);
            let workspaces = workspaces(&handle);
            let mut owners = std::mem::take(&mut *inner.owners.lock());
            // The totals first: working out the items takes much longer.
            let publish = |scan: &Scan| {
                inner.scans.fetch_add(1, Ordering::SeqCst);
                *inner.total.lock() = Some(scan.total);
                *inner.last.lock() = Some((Instant::now(), Arc::new(scan.clone())));
                changed(&handle);
            };
            let scan = storage::scan(storage::ScanInput {
                on_totals: &publish,
                roots: &used,
                guard: &guard,
                workspaces: &workspaces,
                owners: &mut owners,
                work: &crate::git::holds_work,
            });
            *inner.owners.lock() = owners;
            *inner.total.lock() = Some(scan.total);
            inner.scans.fetch_add(1, Ordering::SeqCst);
            *inner.last.lock() = Some((Instant::now(), Arc::new(scan)));
            drop(busy);
            changed(&handle);
        });
    match spawned {
        Ok(_) => changed(app),
        Err(e) => tracing::warn!(error = %e, "cannot start the storage scan"),
    }
}

/// Marks the running measurement; dropped (also on a panic) when it ends.
struct Totalling(Arc<Inner>);

impl Drop for Totalling {
    fn drop(&mut self) {
        self.0.totalling.store(false, Ordering::SeqCst);
    }
}

/// Measure the size alone, on a thread of its own.
fn start_total(app: &AppHandle, inner: &Arc<Inner>) {
    if inner.totalling.swap(true, Ordering::SeqCst) {
        return;
    }
    let (handle, running) = (app.clone(), Totalling(inner.clone()));
    let spawned = std::thread::Builder::new()
        .name("ymux-storage-total".into())
        .spawn(move || {
            let state = running.0.clone();
            let before = state.scans.load(Ordering::SeqCst);
            let total = storage::total(&roots(&handle).0);
            // A scan that reported meanwhile knows better.
            if state.scans.load(Ordering::SeqCst) == before {
                *state.total.lock() = Some(total);
            }
            drop(running);
            changed(&handle);
        });
    // A thread that never started drops the guard with its closure.
    if let Err(e) = spawned {
        tracing::warn!(error = %e, "cannot measure the agents' storage");
    }
}

/// The background measure that feeds the size warning: totals only, so no
/// transcript is read and no git is run while nobody is looking.
pub fn start(app: AppHandle) {
    let spawned = std::thread::Builder::new()
        .name("ymux-storage-timer".into())
        .spawn(move || {
            std::thread::sleep(FIRST_SCAN);
            loop {
                if app.state::<AppState>().config.snapshot().storage_alert_gb > 0 {
                    start_total(&app, &app.state::<StorageState>().0);
                }
                std::thread::sleep(SCAN_EVERY);
            }
        });
    if let Err(e) = spawned {
        tracing::warn!(error = %e, "cannot start the storage timer");
    }
}

#[tauri::command]
pub fn storage_get(
    webview: Webview,
    request: Request<'_>,
    state: State<'_, StorageState>,
) -> YmuxResult<StorageView> {
    guard_local(&webview, &request, "storage_get")?;
    let dev = std::env::var(storage::DEV_ROOT_ENV).ok();
    let (_, can_delete) =
        storage::resolve_roots(cfg!(debug_assertions), dev.as_deref(), Roots::default());
    Ok(StorageView {
        scanning: state.0.scanning.load(Ordering::SeqCst),
        can_delete,
        scan: state.0.last.lock().as_ref().map(|(_, s)| s.clone()),
    })
}

/// The size for the status bar warning; `measure` also starts measuring it.
#[tauri::command]
pub fn storage_total(
    webview: Webview,
    request: Request<'_>,
    app: AppHandle,
    state: State<'_, StorageState>,
    measure: bool,
) -> YmuxResult<Option<u64>> {
    guard_local(&webview, &request, "storage_total")?;
    if measure {
        start_total(&app, &state.0);
    }
    Ok(*state.0.total.lock())
}

/// `force`: scan now; otherwise only when the last one is old or missing.
#[tauri::command]
pub fn storage_refresh(
    webview: Webview,
    request: Request<'_>,
    app: AppHandle,
    state: State<'_, StorageState>,
    force: bool,
) -> YmuxResult<()> {
    guard_local(&webview, &request, "storage_refresh")?;
    let stale = state
        .0
        .last
        .lock()
        .as_ref()
        .map_or(true, |(at, scan)| scan.partial || at.elapsed() >= FRESH);
    if force || stale {
        start_scan(&app, &state.0);
    }
    Ok(())
}

#[tauri::command]
pub async fn storage_delete(
    webview: Webview,
    request: Request<'_>,
    app: AppHandle,
    state: State<'_, StorageState>,
    ids: Vec<String>,
    confirm_work: bool,
) -> YmuxResult<storage::Report> {
    guard_local(&webview, &request, "storage_delete")?;
    let inner = state.0.clone();
    let error = |code: &str| YmuxError::Other(code.into());
    let busy = Busy::take(&inner).ok_or_else(|| error("busy"))?;
    let handle = app.clone();
    let report = tauri::async_runtime::spawn_blocking(move || {
        let inner = busy.0.clone();
        let scan = inner.last.lock().as_ref().map(|(_, s)| s.clone());
        let scan = scan.ok_or("stale")?;
        let (used, real, can_delete) = roots(&handle);
        if !can_delete {
            return Err("disabled");
        }
        let accounts = handle.state::<AppState>().config.snapshot().accounts;
        let index_ready = crate::token_usage::refresh_for_delete(&accounts);
        // Gathered again as the deletion goes; a process listing is reused
        // for two seconds.
        let mut last: Option<(Instant, Guard)> = None;
        let mut fresh = || match &last {
            Some((at, g)) if at.elapsed() < Duration::from_secs(2) => g.clone(),
            _ => {
                let g = guard(&handle, &used, &real);
                last = Some((Instant::now(), g.clone()));
                g
            }
        };
        let mut owners = std::mem::take(&mut *inner.owners.lock());
        let report = storage::delete(
            &scan,
            &used,
            &ids,
            confirm_work,
            storage::DeleteCtx {
                guard: &mut fresh,
                owners: &mut owners,
                work: &crate::git::holds_work,
                index_ready,
                covers: &crate::token_usage::covers,
            },
            &|done, total| {
                let _ = handle.emit_to("main", PROGRESS_EVENT, (done, total));
            },
        );
        *inner.owners.lock() = owners;
        crate::token_usage::refresh_after_delete(&accounts);
        Ok(report)
    })
    .await
    .map_err(|_| error("failed"))?
    .map_err(error)?;
    // The cached figures are out of date now.
    start_scan(&app, &state.0);
    changed(&app);
    Ok(report)
}
