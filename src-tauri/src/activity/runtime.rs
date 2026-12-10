//! Desktop glue for the activity log: the worker thread, its [`Env`] over the
//! app's backend state, the Codex tail on the agent-scan tick, and the
//! commands the UI uses.
//!
//! Everything pure lives in the sibling modules; this file only wires them to
//! `AppState`. The runtime is managed state (`app.manage`) created in `setup`
//! *before* the hook receiver, which takes its [`ActivityTap`] from it.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::{Duration, Instant};

use parking_lot::Mutex;
use serde::Serialize;
use tauri::ipc::Request;
use tauri::{AppHandle, Manager, State, Webview};
use uuid::Uuid;

use super::gitstat::{self, GitBaseline};
use super::hub::ActivityHub;
use super::store::{ActivityStore, Record};
use super::tail::{
    turn_ends, CodexTailEnded, CodexTailer, CODEX_TAIL_ENDED_EVENT, CODEX_TURN_ENDED_EVENT,
};
use super::turn::DiffStat;
use super::worker::{self, Env, PaneCtx, Settings, Worker};
use super::ActivityMsg;
use crate::agent_sessions::{AgentKind, IdSource, SharedSessions};
use crate::commands::AppState;
use crate::config::model::{ActivityConfig, Config};
use crate::fspath::guard_local;
use crate::hook_http::{ActivityTap, ACTIVITY_QUEUE};
use crate::YmuxResult;

/// How long a config snapshot is reused for pane lookups.
const CONFIG_TTL: Duration = Duration::from_secs(2);
/// Most records one `activity_read` returns.
const MAX_READ_RECORDS: usize = 1000;

/// `<config>/ymux/activity/`.
pub fn activity_dir() -> PathBuf {
    ytheme::config_dir()
        .unwrap_or_else(|| PathBuf::from("./ymux-config"))
        .join("activity")
}

impl Settings {
    pub fn from_config(c: &ActivityConfig) -> Self {
        Self {
            enabled: c.enabled,
            record_prompts: c.record_prompts,
            lang: c.language.clone(),
            retention_days: c.retention_days,
            max_total_mb: c.max_total_mb,
            publish_disk_sourced: false,
        }
    }
}

/// Managed state.
pub struct ActivityRuntime {
    pub tap: ActivityTap,
    /// Finished `turn_end` / `permission` records, for the webhook dispatcher
    /// (`hub.subscribe`); nothing is delivered from here.
    pub hub: Arc<ActivityHub>,
    pub dir: PathBuf,
    settings: Arc<Mutex<Settings>>,
    tailer: Mutex<CodexTailer>,
}

impl ActivityRuntime {
    /// Apply the user's settings: the capture switch and the worker's live
    /// settings. Cheap; called on startup and on every `save_config`.
    pub fn apply_config(&self, c: &ActivityConfig) {
        *self.settings.lock() = Settings::from_config(c);
        self.tap.enabled.store(c.enabled, Ordering::Relaxed);
    }

    pub(crate) fn store(&self) -> ActivityStore {
        let s = self.settings.lock();
        ActivityStore::new(self.dir.clone(), s.retention_days, s.max_total_mb)
    }

    /// A pane was killed: the worker drops what it had open, the tail stops.
    pub fn forget_pane(&self, pane: Uuid) {
        self.tailer.lock().forget(pane);
        // Best effort: a full queue just leaves it to the worker's sweep.
        self.tap.offer(pane, ActivityMsg::Forget);
    }
}

/// The worker's view of the app.
struct AppEnv {
    app: AppHandle,
    cache: Option<(Instant, Config)>,
}

impl AppEnv {
    fn config(&mut self) -> &Config {
        let stale = self
            .cache
            .as_ref()
            .map_or(true, |(at, _)| at.elapsed() > CONFIG_TTL);
        if stale {
            let cfg = self.app.state::<AppState>().config.snapshot();
            self.cache = Some((Instant::now(), cfg));
        }
        &self.cache.as_ref().expect("just filled").1
    }
}

impl Env for AppEnv {
    fn now_ms(&self) -> u64 {
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0, |d| d.as_millis() as u64)
    }

    fn pane_ctx(&mut self, pane: Uuid) -> PaneCtx {
        let mut ctx = PaneCtx::default();
        let mut configured_cwd = String::new();
        {
            let cfg = self.config();
            for ws in &cfg.workspaces {
                if let Some(p) = ws.panes().into_iter().find(|p| p.id == pane) {
                    ctx.ws = ws.id;
                    ctx.title = p.title.clone().unwrap_or_default();
                    ctx.account =
                        crate::accounts::effective_account(&cfg.accounts, &p.account, &ws.account)
                            .map(|a| a.id.clone())
                            .unwrap_or_default();
                    configured_cwd = p.cwd.clone().unwrap_or_default();
                    break;
                }
            }
        }
        // The live OSC 7 directory wins over the layout's saved one.
        ctx.cwd = self
            .app
            .state::<AppState>()
            .pty
            .cwd_for(pane)
            .unwrap_or(configured_cwd);
        ctx
    }

    fn is_live(&self, pane: Uuid) -> bool {
        self.app.state::<AppState>().pty.has(pane)
    }

    fn branch(&mut self, cwd: &str) -> String {
        crate::git::current_branch(Path::new(cwd)).unwrap_or_default()
    }

    fn baseline(&mut self, cwd: &str) -> Option<GitBaseline> {
        gitstat::baseline(cwd)
    }

    fn stat(&mut self, baseline: &GitBaseline) -> Option<DiffStat> {
        gitstat::stat(baseline)
    }

    fn on_tick(&mut self, now_ms: u64) {
        let now = i64::try_from(now_ms).unwrap_or(i64::MAX);
        crate::webhooks::runtime::digest_tick(&self.app, now);
    }
}

/// Create the runtime, start the worker thread and manage the state. Call
/// once in `setup`, before `commands::start_hook_receiver`.
pub fn start(app: &AppHandle) {
    let (tap, rx) = ActivityTap::new(ACTIVITY_QUEUE);
    let hub = Arc::new(ActivityHub::new());
    let cfg = app.state::<AppState>().config.snapshot();
    let settings = Arc::new(Mutex::new(Settings::from_config(&cfg.activity)));
    tap.enabled.store(cfg.activity.enabled, Ordering::Relaxed);
    let dir = activity_dir();
    let w = Worker::new(
        AppEnv {
            app: app.clone(),
            cache: None,
        },
        dir.clone(),
        settings.clone(),
        hub.clone(),
    );
    let stats = tap.stats.clone();
    if let Err(e) = std::thread::Builder::new()
        .name("ymux-activity".into())
        .spawn(move || worker::run(w, rx, stats))
    {
        tracing::error!(error = %e, "failed to start the activity worker");
    }
    app.manage(ActivityRuntime {
        tap,
        hub,
        dir,
        settings,
        tailer: Mutex::new(CodexTailer::new()),
    });
}

/// One tick of the Codex tail, called by the agent scan with the panes that
/// are alive. Reads only for panes whose tracker record is an active Codex
/// session, at most 1 MiB each. The tail runs for every bound Codex pane, for
/// the page's link turn ends; only `tap.offer` (queueing the items without
/// waiting) is behind the activity-log opt-in. A newly seen pane still starts
/// at the file end.
pub fn codex_tick(app: &AppHandle, live: &HashSet<Uuid>) {
    let Some(rt) = app.try_state::<ActivityRuntime>() else {
        return;
    };
    let capture = rt.tap.enabled.load(Ordering::Relaxed);
    let targets: Vec<Target> = {
        let sessions = app.state::<SharedSessions>();
        let tracker = sessions.0.lock();
        tracker
            .store()
            .sessions
            .values()
            .filter(|s| s.agent == AgentKind::Codex && s.active && live.contains(&s.pane_id))
            .map(|s| Target {
                pane: s.pane_id,
                session: s.session_id.clone(),
                config_dir: s.config_dir.clone(),
                record_cwd: s.cwd.clone(),
                source: s.source,
            })
            .collect()
    };
    let now = crate::agent_sessions::now_secs();
    let map: HashMap<Uuid, String> = targets
        .iter()
        .map(|t| (t.pane, t.session.clone()))
        .collect();
    // Bound first so the lock is released before any emit.
    let resets = rt.tailer.lock().sync_targets(&map);
    for pane_id in resets {
        let _ = tauri::Emitter::emit_to(
            app,
            "main",
            CODEX_TAIL_ENDED_EVENT,
            CodexTailEnded { pane_id },
        );
    }
    let state = app.state::<AppState>();
    for t in targets {
        let dir = if t.config_dir.is_empty() {
            state.pty.agent_dirs(t.pane).map_or_else(
                || crate::accounts::home_dirs(dirs::home_dir().as_deref()).codex,
                |d| d.codex,
            )
        } else {
            t.config_dir
        };
        let root = crate::agent_scan_disk::transcript_root(AgentKind::Codex, &dir);
        // The rollout must have run where the pane is; the recorded session
        // cwd is only the fallback for a pane whose live directory is unknown.
        let cwd = state.pty.cwd_for(t.pane).unwrap_or(t.record_cwd);
        // The tailer's lock is held only to take the pane's state out and to
        // put it back: the disk reads below must never make `kill_pane` (which
        // forgets the pane through the same lock) wait on I/O.
        let mut st = rt.tailer.lock().take(t.pane);
        let items = st.poll(&t.session, &root, &cwd, now);
        if state.pty.has(t.pane) {
            rt.tailer.lock().put(t.pane, st);
        }
        for ended in turn_ends(t.pane, &t.session, &items) {
            let _ = tauri::Emitter::emit_to(app, "main", CODEX_TURN_ENDED_EVENT, ended);
        }
        if capture {
            for item in items {
                rt.tap.offer(
                    t.pane,
                    ActivityMsg::Codex {
                        session: t.session.clone(),
                        source: t.source,
                        item,
                    },
                );
            }
        }
    }
}

/// A Codex pane the tail should look at this tick.
struct Target {
    pane: Uuid,
    session: String,
    config_dir: String,
    record_cwd: String,
    source: IdSource,
}

/// Newest `n` records (at most 1000), oldest first. Already redacted on disk.
#[tauri::command(async)]
pub fn activity_read(
    webview: Webview,
    request: Request<'_>,
    rt: State<'_, ActivityRuntime>,
    n: usize,
) -> YmuxResult<Vec<Record>> {
    guard_local(&webview, &request, "activity_read")?;
    Ok(rt.store().read_recent(n.min(MAX_READ_RECORDS)))
}

#[derive(Debug, Serialize)]
pub struct ActivityCleared {
    pub files: usize,
}

/// Delete every daily log file.
#[tauri::command(async)]
pub fn activity_clear(
    webview: Webview,
    request: Request<'_>,
    rt: State<'_, ActivityRuntime>,
) -> YmuxResult<ActivityCleared> {
    guard_local(&webview, &request, "activity_clear")?;
    Ok(ActivityCleared {
        files: rt.store().clear(),
    })
}

/// Open the log folder in the OS file manager. The path is ymux's own, never
/// frontend input.
#[tauri::command(async)]
pub fn activity_open_dir(
    webview: Webview,
    request: Request<'_>,
    rt: State<'_, ActivityRuntime>,
) -> YmuxResult<()> {
    guard_local(&webview, &request, "activity_open_dir")?;
    std::fs::create_dir_all(&rt.dir)?;
    // Explorer runs outside a Store (MSIX) package (rule 18).
    let dir = crate::fspath::real_dir(&rt.dir);
    opener::open(&dir).map_err(|e| crate::YmuxError::Other(format!("activity_open_dir: {e}")))
}

/// The hook self-test (Settings -> "Test agent tracking"): a checklist of
/// whether Claude Code's hooks can reach this ymux. Read-only for
/// `settings.json`; the authenticated round trip uses a reserved, one-shot
/// pane id and touches no registry, log or webhook (`hook_http::selftest`).
#[tauri::command(async)]
pub async fn agent_tracking_selftest(
    webview: Webview,
    request: Request<'_>,
    app: AppHandle,
) -> YmuxResult<crate::hook_http::selftest::Report> {
    guard_local(&webview, &request, "agent_tracking_selftest")?;
    let config = app.state::<AppState>().config.snapshot();
    let port = app
        .try_state::<crate::commands::AgentHookPort>()
        .and_then(|h| h.port);
    tauri::async_runtime::spawn_blocking(move || selftest_report(&config, port))
        .await
        .map_err(|e| crate::YmuxError::Other(format!("agent_tracking_selftest: {e}")))
}

fn selftest_report(config: &Config, port: Option<u16>) -> crate::hook_http::selftest::Report {
    use crate::agent_hooks;
    use crate::hook_http::selftest::{self, Report, Status};
    let mut r = Report::default();
    let tracking = config.agent_tracking;
    r.push(
        "tracking",
        if tracking { Status::Ok } else { Status::Warn },
        if tracking {
            "on"
        } else {
            "off: the checks that need hooks are skipped"
        },
    );
    let persisted = config.agent_hook_port;
    let another = port.is_none() && persisted != 0 && crate::hook_http::probe_ymux(persisted);
    selftest::receiver_item(&mut r, port, persisted, another);
    if tracking {
        match (port, selftest::live_token()) {
            (Some(p), Some(token)) => selftest::net_items(&mut r, &selftest::probe(p, &token)),
            (Some(_), None) => r.push("roundtrip", Status::Fail, "the receiver has no token"),
            (None, _) => {
                for id in ["ping", "roundtrip", "wrong_token", "origin"] {
                    r.push(id, Status::Skip, "no receiver in this instance");
                }
            }
        }
        let desired = agent_hooks::desired_dirs(
            &config.accounts,
            |k| std::env::var(k).ok(),
            dirs::home_dir().as_deref(),
        );
        let mut dirs: Vec<String> = Vec::new();
        for d in config.agent_hook_dirs.iter().chain(&desired.all) {
            if !agent_hooks::has_dir(&dirs, d) {
                dirs.push(d.clone());
            }
        }
        let check_port = port.unwrap_or(persisted);
        for d in &dirs {
            selftest::dir_item(&mut r, d, &agent_hooks::inspect_dir(d, check_port));
        }
    } else {
        selftest::skipped_items(&mut r);
    }
    let claude = crate::agent_launch::detect_agents(false)
        .into_iter()
        .find(|a| a.id == "claude")
        .map(|a| selftest::run_version(&a.program, a.path.as_deref()));
    selftest::claude_item(&mut r, claude);
    r.finish(env!("CARGO_PKG_VERSION"))
}
