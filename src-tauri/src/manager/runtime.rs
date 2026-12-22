//! Manager agent: the desktop runtime and its Tauri commands (CLAUDE.md
//! rules 13 and 16). The MCP server lives for one manager run; the call
//! pipeline is `dispatch.rs`, this file only supplies the Tauri-backed
//! [`Host`]: the clock, the config, and the round trip to the page.
//!
//! Nothing here holds the token after `manager_start` returns except the
//! server itself and the one-shot env of the manager pane.

use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use parking_lot::Mutex;
use serde::Serialize;
use serde_json::{json, Value};
use tauri::ipc::Request;
use tauri::{AppHandle, Emitter, Manager as _, State, Webview};

use super::dispatch::{Host, Pipeline, Waits};
use super::fs_tools::{check_work_root, default_broad, ensure_manager_dir};
use super::launch::{self, ManagerState};
use super::mcp_http::{McpServer, StopFlag};
use super::reply::ActionLog;
use super::ManagerPaths;
use crate::commands::AppState;
use crate::error::{YmuxError, YmuxResult};
use crate::fspath::guard_local;
use crate::remote::locate::{locate_pane, PathKey};
use crate::remote::proto::ChatPos;

/// Event the page answers with `manager_reply`.
const REQUEST_EVENT: &str = "manager://request";
/// The only webview a request is sent to.
const MAIN: &str = "main";

fn refuse(kind: &'static str, message: &str) -> YmuxError {
    YmuxError::Manager {
        kind,
        message: message.to_string(),
    }
}

struct Run {
    /// The manager pane's id, hyphenated lower case.
    pane: String,
    server: McpServer,
}

/// Managed state: the current run, the waiting calls and the action log.
#[derive(Default)]
pub struct ManagerRuntime {
    run: Mutex<Option<Run>>,
    waits: Arc<Waits>,
    log: Arc<Mutex<ActionLog>>,
    /// The transcript path the last `manager_chat` found, keyed by identity.
    found: Mutex<Option<(PathKey, PathBuf)>>,
    /// Held for the whole of a start, so two starts never interleave.
    starting: Mutex<()>,
    /// The (agent, session id) last written to `state.json`.
    saved: Mutex<Option<(String, String)>>,
}

impl ManagerRuntime {
    /// Stop the run (if any): free the port, wake every waiting call.
    pub fn stop(&self) {
        let run = self.run.lock().take();
        if let Some(r) = run {
            r.server.stop();
        }
        // Dropping the senders also wakes waiters that missed the flag.
        self.waits.clear();
    }

    /// Stop the run when `pane` is the manager's pane (called by `kill_pane`).
    pub fn pane_killed(&self, pane: uuid::Uuid) {
        let is_manager = self
            .run
            .lock()
            .as_ref()
            .is_some_and(|r| r.pane == pane.to_string());
        if is_manager {
            self.stop();
        }
    }

    /// Save the manager's conversation to `state.json` when it differs from
    /// what was saved last (compared in memory, not by reading the file).
    fn remember(&self, agent: &str, session_id: &str) {
        if !matches!(agent, "claude" | "codex") {
            return;
        }
        let now = (agent.to_string(), session_id.to_string());
        let mut saved = self.saved.lock();
        if saved.as_ref() == Some(&now) {
            return;
        }
        let Some(home) = dirs::home_dir() else {
            return;
        };
        let st = ManagerState {
            agent: now.0.clone(),
            session_id: now.1.clone(),
        };
        // Losing this only costs the next Resume; retried on the next poll.
        if st.save(&ManagerPaths::under(&home).state).is_ok() {
            *saved = Some(now);
        }
    }

    fn pane(&self) -> Option<String> {
        self.run.lock().as_ref().map(|r| r.pane.clone())
    }
}

/// The Tauri-backed [`Host`] of one run.
struct TauriHost {
    app: AppHandle,
    waits: Arc<Waits>,
    pane: String,
    recipes: PathBuf,
}

impl Host for TauriHost {
    fn now_ms(&self) -> u64 {
        crate::remote::now_ms()
    }

    fn work_root(&self) -> String {
        self.app
            .state::<AppState>()
            .config
            .snapshot()
            .manager
            .work_root
    }

    fn manager_pane(&self) -> String {
        self.pane.clone()
    }

    fn recipes_dir(&self) -> PathBuf {
        self.recipes.clone()
    }

    fn forward(
        &self,
        tool: &str,
        args: Value,
        deadline_ms: u64,
        stop: &StopFlag,
    ) -> Result<Value, &'static str> {
        if stop.is_set() {
            return Err("stopped");
        }
        let (id, rx) = self.waits.register()?;
        // A stop between the first check and the emit must send nothing.
        if stop.is_set() {
            self.waits.cancel(id);
            return Err("stopped");
        }
        let payload = json!({
            "id": id,
            "tool": tool,
            "args": args,
            "deadline_ms": self.now_ms().saturating_add(deadline_ms),
        });
        if self.app.emit_to(MAIN, REQUEST_EVENT, payload).is_err() {
            self.waits.cancel(id);
            return Err("internal");
        }
        self.waits
            .wait(id, &rx, Duration::from_millis(deadline_ms), stop)
    }
}

/// What `manager_start` hands the page: the command line to type into the
/// manager pane's shell and the folder to start it in. Never the token.
#[derive(Debug, Serialize)]
pub struct ManagerStart {
    pub argv: Vec<String>,
    pub cwd: String,
}

/// Start (or restart) the manager: serve MCP, write its config and arm the
/// pane's environment.
///
/// Timing: the token goes into `pane_id`'s one-shot env (`set_pane_env`)
/// just before this returns, and the page spawns that pane right after. If
/// the spawn fails the page calls Start again, which stops this run, mints a
/// fresh token and arms the env again, so a consumed (or unused) env is never
/// reused across tokens.
#[tauri::command]
pub async fn manager_start(
    webview: Webview,
    request: Request<'_>,
    app: AppHandle,
    pane_id: String,
    resume: bool,
) -> YmuxResult<ManagerStart> {
    guard_local(&webview, &request, "manager_start")?;
    tauri::async_runtime::spawn_blocking(move || start_blocking(&app, &pane_id, resume))
        .await
        .map_err(|e| YmuxError::Other(e.to_string()))?
}

fn start_blocking(app: &AppHandle, pane_id: &str, resume: bool) -> YmuxResult<ManagerStart> {
    let pane = uuid::Uuid::parse_str(pane_id).map_err(|_| refuse("invalid", "bad pane id"))?;
    let state = app.state::<AppState>();
    let rt = app.state::<ManagerRuntime>();
    // One start at a time: stop the old run ... arm the env ... store the
    // run, so the pane's token is always the stored run's token.
    let _one_start = rt.starting.lock();
    let cfg = state.config.snapshot();
    if !cfg.agent_tracking {
        return Err(refuse(
            "tracking_off",
            "turn on agent tracking before starting the manager",
        ));
    }
    let agent = cfg.manager.agent.clone();
    if !matches!(agent.as_str(), "claude" | "codex") {
        return Err(refuse(
            "agent_missing",
            "the manager agent is not supported",
        ));
    }
    rt.stop();
    let home = dirs::home_dir().ok_or_else(|| YmuxError::Other("no home folder".into()))?;
    let paths = ManagerPaths::under(&home);
    ensure_manager_dir(&paths)?;
    let program = crate::agent_launch::detect_agents(false)
        .into_iter()
        .find(|a| a.id == agent)
        .map(|a| a.path.unwrap_or(a.program))
        .ok_or_else(|| refuse("agent_missing", "the manager agent is not installed"))?;

    let token = crate::hook_http::new_token();
    let host = Arc::new(TauriHost {
        app: app.clone(),
        waits: rt.waits.clone(),
        pane: pane.to_string(),
        recipes: paths.recipes.clone(),
    });
    let pipeline = Arc::new(Pipeline::new(host, rt.log.clone()));
    // Dropping the server (any early return below) frees the port.
    let server = McpServer::start(token.clone(), pipeline)?;

    crate::durable::write_atomic(
        &paths.mcp_config,
        launch::mcp_config_json(server.port()).as_bytes(),
    )?;
    let mcp = crate::fspath::real_path(paths.mcp_config.clone());
    let saved = ManagerState::load(&paths.state);
    let resume_id = if resume {
        saved.resume_id(&agent)
    } else {
        None
    };
    let argv = launch::argv(
        &agent,
        &program,
        server.port(),
        &mcp,
        resume_id,
        &cfg.manager.flags,
    )
    .ok_or_else(|| refuse("agent_missing", "the manager agent is not supported"))?;

    state
        .pty
        .set_pane_env(pane, vec![(super::TOKEN_ENV.to_string(), token)]);
    *rt.run.lock() = Some(Run {
        pane: pane.to_string(),
        server,
    });
    Ok(ManagerStart {
        argv,
        cwd: crate::fspath::real_dir(&paths.root)
            .to_string_lossy()
            .into_owned(),
    })
}

/// Stop the manager run. Async so the server's wake-up connect (up to
/// 500 ms) never blocks the command thread.
#[tauri::command(async)]
pub fn manager_stop(
    webview: Webview,
    request: Request<'_>,
    rt: State<'_, ManagerRuntime>,
) -> YmuxResult<()> {
    guard_local(&webview, &request, "manager_stop")?;
    rt.stop();
    Ok(())
}

/// The page's answer to a `manager://request`. An unknown or expired id is
/// ignored.
#[tauri::command]
pub fn manager_reply(
    webview: Webview,
    request: Request<'_>,
    rt: State<'_, ManagerRuntime>,
    id: u64,
    data: Value,
) -> YmuxResult<()> {
    guard_local(&webview, &request, "manager_reply")?;
    rt.waits.reply(id, data);
    Ok(())
}

/// Choose the work folder. Returns its canonical form; the raw spelling is
/// what is stored. The only writer of `config.manager.work_root`.
#[tauri::command]
pub fn manager_set_root(
    webview: Webview,
    request: Request<'_>,
    state: State<'_, AppState>,
    path: String,
) -> YmuxResult<String> {
    guard_local(&webview, &request, "manager_set_root")?;
    let (home, broad) = default_broad();
    let canon = check_work_root(&path, home.as_deref(), &broad)
        .map_err(|code| refuse(code, &format!("work folder refused: {code}")))?;
    state.config.update(|c| c.manager.work_root = path);
    state.config.flush()?;
    Ok(canon.to_string_lossy().into_owned())
}

/// Choosing a directory does not grant access. Only manager_set_root can save it.
#[tauri::command]
pub async fn manager_pick_root(
    webview: Webview,
    request: Request<'_>,
) -> YmuxResult<Option<String>> {
    guard_local(&webview, &request, "manager_pick_root")?;
    Ok(rfd::AsyncFileDialog::new()
        .set_parent(&webview.window())
        .pick_folder()
        .await
        .map(|folder| folder.path().to_string_lossy().into_owned()))
}

/// The stored work folder ("" when unset).
#[tauri::command]
pub fn manager_get_root(
    webview: Webview,
    request: Request<'_>,
    state: State<'_, AppState>,
) -> YmuxResult<String> {
    guard_local(&webview, &request, "manager_get_root")?;
    Ok(state.config.snapshot().manager.work_root)
}

/// The manager view's poll: the manager pane's conversation (cleaned, not
/// redacted; it only goes to this page) and the actions since `log_since`.
#[tauri::command]
pub async fn manager_chat(
    webview: Webview,
    request: Request<'_>,
    app: AppHandle,
    conv: String,
    after: Option<u64>,
    before: Option<u64>,
    log_since: u64,
) -> YmuxResult<Value> {
    guard_local(&webview, &request, "manager_chat")?;
    tauri::async_runtime::spawn_blocking(move || {
        chat_blocking(&app, &conv, after, before, log_since)
    })
    .await
    .map_err(|e| YmuxError::Other(e.to_string()))
}

fn chat_blocking(
    app: &AppHandle,
    conv: &str,
    after: Option<u64>,
    before: Option<u64>,
    log_since: u64,
) -> Value {
    let rt = app.state::<ManagerRuntime>();
    let none = || json!({ "conv": "" });
    let (actions, log_seq) = rt.log.lock().since(log_since);
    let Some(pane) = rt.pane() else {
        return json!({
            "running": false,
            "pane": null,
            "chat": none(),
            "actions": actions,
            "log_seq": log_seq,
        });
    };
    let chat = match locate_pane(app, &pane) {
        None => none(),
        Some(l) => {
            let pos = match (after, before) {
                (Some(a), _) => Some(ChatPos::After(a)),
                (None, Some(b)) => Some(ChatPos::Before(b)),
                _ => None,
            };
            let mut cached = rt
                .found
                .lock()
                .as_ref()
                .filter(|(k, _)| *k == l.key)
                .map(|(_, p)| p.clone());
            let answer = crate::remote::chat::answer_local(
                &l.binding(),
                &l.root,
                &l.pane_cwd,
                conv,
                pos,
                &mut cached,
            );
            *rt.found.lock() = cached.map(|p| (l.key.clone(), p));
            // Only a conversation the reader vetted (it answered with a
            // `conv`) may become the resume id: a Disk-guessed binding that
            // fails the cwd check never does.
            if answer
                .as_ref()
                .and_then(|a| a.get("conv"))
                .and_then(Value::as_str)
                .is_some_and(|c| !c.is_empty())
            {
                rt.remember(l.agent.as_str(), &l.session_id);
            }
            answer.unwrap_or_else(none)
        }
    };
    json!({
        "running": true,
        "pane": pane,
        "chat": chat,
        "actions": actions,
        "log_seq": log_seq,
    })
}
