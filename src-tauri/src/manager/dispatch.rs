//! Manager agent: the pure call pipeline behind the MCP server.
//!
//! Order: rate limit -> shape validation -> self-target refusal -> path
//! precheck -> route (Rust tool, or forward to the page) -> rebuild the page's
//! reply -> action log. The page forwarding and the clock sit behind [`Host`],
//! so the order is unit-testable; `runtime.rs` supplies the Tauri-backed one.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{mpsc, Arc};
use std::time::{Duration, Instant};

use parking_lot::Mutex;
use serde_json::{json, Value};

use super::fs_tools::{
    inside_work_root, parse_recipe, project_create, recipe_get, recipe_list, recipe_save,
    resolve_role_cwd,
};
use super::mcp_http::{Dispatch, StopFlag, ToolOutcome};
use super::reply::{rebuild, ActionLog};
use super::tools::{refuses_self, validate, RateLimit, ToolCall, Where};

/// What the pipeline needs from its surroundings.
pub trait Host: Send + Sync + 'static {
    fn now_ms(&self) -> u64;
    /// The work folder as stored ("" = unset); re-read on every call.
    fn work_root(&self) -> String;
    /// The manager's own pane id ("" when unknown).
    fn manager_pane(&self) -> String;
    fn recipes_dir(&self) -> PathBuf;
    /// Ask the page to run `tool` and wait up to `deadline_ms` for its raw
    /// reply. `Err` is a pipeline code: `busy`, `timeout` or `stopped`.
    fn forward(
        &self,
        tool: &str,
        args: Value,
        deadline_ms: u64,
        stop: &StopFlag,
    ) -> Result<Value, &'static str>;
}

/// Check and rewrite the paths of `call` against the work folder.
///
/// `panel_spawn.cwd` may be the root itself; `project_create.path` and
/// `recipe_apply.project_dir` must be a subfolder of it. Each is rewritten to
/// its canonical form. `panel_spawn.cwd` must also be an existing folder
/// (`invalid` otherwise; `project_create` makes one first). Errors: `no_root`, `invalid`, `not_local`,
/// `outside_root`.
pub fn precheck(call: &mut ToolCall, work_root: &str) -> Result<(), &'static str> {
    let (key, subfolder_only) = match call.name {
        "panel_spawn" => ("cwd", false),
        "project_create" => ("path", true),
        "recipe_apply" => ("project_dir", true),
        _ => return Ok(()),
    };
    let raw = call
        .args
        .get(key)
        .and_then(Value::as_str)
        .ok_or("invalid")?
        .to_string();
    let canon = inside_work_root(work_root, &raw)?;
    if subfolder_only {
        let root = inside_work_root(work_root, work_root)?;
        if ypath::same_path(&root.to_string_lossy(), &canon.to_string_lossy()) {
            return Err("outside_root");
        }
    }
    // A spawn into a folder that is missing would fall back to the home
    // folder (outside the work folder): create it with project_create first.
    if call.name == "panel_spawn" && !canon.is_dir() {
        return Err("invalid");
    }
    call.args[key] = Value::String(canon.to_string_lossy().into_owned());
    Ok(())
}

/// Tools whose calls are not worth an entry in the action log.
fn is_read_only(name: &str) -> bool {
    name.ends_with("_list") || name.ends_with("_get") || name == "panel_read" || name == "link_log"
}

/// What the log calls the call's object: first target pane, else a path or
/// name argument, else the workspace id.
fn log_target(call: &ToolCall) -> String {
    if let Some(p) = call.target_panes.first() {
        return p.clone();
    }
    for k in ["path", "project_dir", "cwd", "name", "title"] {
        if let Some(s) = call.args.get(k).and_then(Value::as_str) {
            return s.chars().take(120).collect();
        }
    }
    call.args
        .get("workspace")
        .map(|w| w.to_string())
        .unwrap_or_default()
}

/// Run a tool the backend answers itself.
fn run_rust(call: &ToolCall, work_root: &str, recipes: &Path) -> ToolOutcome {
    let a = &call.args;
    let text = |k: &str| a.get(k).and_then(Value::as_str).unwrap_or_default();
    let flag = |k: &str| a.get(k).and_then(Value::as_bool).unwrap_or(false);
    match call.name {
        "project_create" => {
            match project_create(work_root, text("path"), flag("git"), flag("adopt")) {
                Ok(mut v) => {
                    v["result"] = json!("ok");
                    ToolOutcome::Ok(v)
                }
                Err(c) => ToolOutcome::Err(c.to_string()),
            }
        }
        "recipe_list" => ToolOutcome::Ok(json!({ "recipes": recipe_list(recipes) })),
        "recipe_get" => match recipe_get(recipes, text("name")) {
            Ok(t) => ToolOutcome::Ok(json!({ "name": text("name"), "toml": t })),
            Err(c) => ToolOutcome::Err(c.to_string()),
        },
        "recipe_save" => match recipe_save(recipes, text("name"), text("toml")) {
            Ok(()) => ToolOutcome::Ok(json!({ "result": "ok" })),
            Err(m) => ToolOutcome::Err(m),
        },
        _ => ToolOutcome::Err("internal".into()),
    }
}

/// `recipe_apply`: read and validate the recipe, resolve every role folder
/// inside the project, and build the arguments the page gets.
fn prepare_recipe_apply(call: &ToolCall, recipes: &Path) -> Result<Value, String> {
    let name = call.args["name"].as_str().unwrap_or_default();
    let text = recipe_get(recipes, name).map_err(str::to_string)?;
    let mut recipe = parse_recipe(&text)?;
    let project = PathBuf::from(call.args["project_dir"].as_str().unwrap_or_default());
    for role in &mut recipe.roles {
        let dir = resolve_role_cwd(&project, &role.cwd).map_err(str::to_string)?;
        role.cwd = dir.to_string_lossy().into_owned();
    }
    let mut args = json!({
        "recipe": serde_json::to_value(&recipe).map_err(|_| "internal".to_string())?,
        "project_dir": project.to_string_lossy(),
    });
    if let Some(w) = call.args.get("workspace") {
        args["workspace"] = w.clone();
    }
    Ok(args)
}

/// Most forwarded calls waiting for the page at once.
pub const MAX_WAITING: usize = 8;
/// Longest single sleep of a waiter, so the stop flag is noticed promptly.
const SLICE: Duration = Duration::from_millis(100);

/// Calls forwarded to the page that wait for its reply (pure, no Tauri).
#[derive(Default)]
pub struct Waits {
    map: Mutex<HashMap<u64, mpsc::Sender<Value>>>,
    next: AtomicU64,
}

impl Waits {
    /// Reserve a slot; `busy` when [`MAX_WAITING`] are already waiting.
    pub fn register(&self) -> Result<(u64, mpsc::Receiver<Value>), &'static str> {
        let mut m = self.map.lock();
        if m.len() >= MAX_WAITING {
            return Err("busy");
        }
        let id = self.next.fetch_add(1, Ordering::SeqCst) + 1;
        let (tx, rx) = mpsc::channel();
        m.insert(id, tx);
        Ok((id, rx))
    }

    /// Give up on `id` (nothing was sent to the page).
    pub fn cancel(&self, id: u64) {
        self.map.lock().remove(&id);
    }

    /// Wait for the reply to `id` for at most `deadline`, in short slices.
    /// The slot is always released. `stopped` when `stop` is set or the
    /// waiters were cleared, `timeout` at the deadline.
    pub fn wait(
        &self,
        id: u64,
        rx: &mpsc::Receiver<Value>,
        deadline: Duration,
        stop: &StopFlag,
    ) -> Result<Value, &'static str> {
        let end = Instant::now() + deadline;
        let r = loop {
            if stop.is_set() {
                break Err("stopped");
            }
            let left = end.saturating_duration_since(Instant::now());
            if left.is_zero() {
                break Err("timeout");
            }
            match rx.recv_timeout(left.min(SLICE)) {
                Ok(v) => break Ok(v),
                Err(mpsc::RecvTimeoutError::Timeout) => {}
                Err(mpsc::RecvTimeoutError::Disconnected) => break Err("stopped"),
            }
        };
        self.cancel(id);
        r
    }

    /// The page's answer; an unknown or expired id is ignored.
    pub fn reply(&self, id: u64, data: Value) {
        let tx = self.map.lock().remove(&id);
        if let Some(tx) = tx {
            let _ = tx.send(data);
        }
    }

    /// Drop every waiter (they answer `stopped`).
    pub fn clear(&self) {
        self.map.lock().clear();
    }
}

/// The pipeline: one per manager run.
pub struct Pipeline {
    host: Arc<dyn Host>,
    rate: Mutex<RateLimit>,
    log: Arc<Mutex<ActionLog>>,
}

impl Pipeline {
    pub fn new(host: Arc<dyn Host>, log: Arc<Mutex<ActionLog>>) -> Pipeline {
        Pipeline {
            host,
            rate: Mutex::new(RateLimit::new()),
            log,
        }
    }
}

impl Dispatch for Pipeline {
    fn list_tools(&self) -> Value {
        super::tools::catalog()
    }

    fn call(&self, name: &str, args: &Value, stop: &StopFlag) -> ToolOutcome {
        let host = &self.host;
        if !self.rate.lock().admit(host.now_ms()) {
            return ToolOutcome::Err("busy".into());
        }
        let mut call = match validate(name, args) {
            Ok(c) => c,
            Err(e) => return ToolOutcome::Err(e.to_string()),
        };
        let outcome = self.route(&mut call, stop);
        if !is_read_only(call.name) {
            let result = match &outcome {
                ToolOutcome::Ok(v) => v
                    .get("result")
                    .and_then(Value::as_str)
                    .unwrap_or("ok")
                    .to_string(),
                ToolOutcome::Err(c) => c.clone(),
            };
            self.log
                .lock()
                .push(host.now_ms(), call.name, &log_target(&call), &result);
        }
        outcome
    }
}

impl Pipeline {
    /// Everything after shape validation.
    fn route(&self, call: &mut ToolCall, stop: &StopFlag) -> ToolOutcome {
        let host = &self.host;
        if refuses_self(call, &host.manager_pane()) {
            return ToolOutcome::Err("self".into());
        }
        let root = host.work_root();
        if let Err(c) = precheck(call, &root) {
            return ToolOutcome::Err(c.to_string());
        }
        let deadline = match call.where_ {
            Where::Rust => return run_rust(call, &root, &host.recipes_dir()),
            Where::Page { deadline_ms } => deadline_ms,
        };
        let args = if call.name == "recipe_apply" {
            match prepare_recipe_apply(call, &host.recipes_dir()) {
                Ok(a) => a,
                Err(m) => return ToolOutcome::Err(m),
            }
        } else {
            call.args.clone()
        };
        match host.forward(call.name, args, deadline, stop) {
            Err(code) => ToolOutcome::Err(code.to_string()),
            Ok(data) => match rebuild(call.name, &data) {
                Some(v) => ToolOutcome::Ok(v),
                None => ToolOutcome::Err("internal".into()),
            },
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::fs;

    const P1: &str = "123e4567-e89b-12d3-a456-426614174000";
    const P2: &str = "223e4567-e89b-12d3-a456-426614174000";

    struct Fake {
        root: String,
        pane: String,
        recipes: PathBuf,
        now: Mutex<u64>,
        reply: Mutex<Result<Value, &'static str>>,
        seen: Mutex<Vec<(String, Value, u64)>>,
    }

    impl Fake {
        fn new(root: &str, recipes: PathBuf) -> Arc<Fake> {
            Arc::new(Fake {
                root: root.to_string(),
                pane: P1.to_string(),
                recipes,
                now: Mutex::new(1_000),
                reply: Mutex::new(Ok(json!({"result": "ok"}))),
                seen: Mutex::new(Vec::new()),
            })
        }
    }

    impl Host for Fake {
        fn now_ms(&self) -> u64 {
            *self.now.lock()
        }
        fn work_root(&self) -> String {
            self.root.clone()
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
            _stop: &StopFlag,
        ) -> Result<Value, &'static str> {
            self.seen.lock().push((tool.to_string(), args, deadline_ms));
            self.reply.lock().clone()
        }
    }

    struct Env {
        _dir: tempfile::TempDir,
        root: PathBuf,
        host: Arc<Fake>,
        pipe: Pipeline,
        log: Arc<Mutex<ActionLog>>,
    }

    fn env() -> Env {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("work");
        fs::create_dir_all(&root).unwrap();
        let recipes = dir.path().join("recipes");
        fs::create_dir_all(&recipes).unwrap();
        let host = Fake::new(&root.to_string_lossy(), recipes);
        let log = Arc::new(Mutex::new(ActionLog::new()));
        let pipe = Pipeline::new(host.clone(), log.clone());
        Env {
            _dir: dir,
            root,
            host,
            pipe,
            log,
        }
    }

    fn stop() -> StopFlag {
        StopFlag::new()
    }

    fn err(o: ToolOutcome) -> String {
        match o {
            ToolOutcome::Err(e) => e,
            other => panic!("expected Err, got {other:?}"),
        }
    }

    #[test]
    fn waits_busy_timeout_stopped_and_replies() {
        let w = Waits::default();
        let live = StopFlag::new();
        // The 9th concurrent waiter is busy; a freed slot is reusable.
        let held: Vec<_> = (0..MAX_WAITING).map(|_| w.register().unwrap()).collect();
        assert_eq!(w.register().err(), Some("busy"));
        w.cancel(held[0].0);
        assert!(w.register().is_ok());
        w.clear();

        // Deadline.
        let (id, rx) = w.register().unwrap();
        let t = Instant::now();
        assert_eq!(
            w.wait(id, &rx, Duration::from_millis(150), &live),
            Err("timeout")
        );
        assert!(t.elapsed() >= Duration::from_millis(150));
        // A reply after the timeout is ignored.
        w.reply(id, json!({"late": true}));
        assert!(rx.try_recv().is_err());
        // Unknown ids are ignored.
        w.reply(9_999, json!(1));

        // Stop flag, noticed within a slice.
        let (id, rx) = w.register().unwrap();
        let stop = StopFlag::new();
        stop.set();
        let t = Instant::now();
        assert_eq!(
            w.wait(id, &rx, Duration::from_secs(10), &stop),
            Err("stopped")
        );
        assert!(t.elapsed() < Duration::from_secs(2));

        // Reply in time.
        let (id, rx) = w.register().unwrap();
        std::thread::scope(|s| {
            s.spawn(|| {
                std::thread::sleep(Duration::from_millis(50));
                w.reply(id, json!({"result": "ok"}));
            });
            assert_eq!(
                w.wait(id, &rx, Duration::from_secs(5), &live),
                Ok(json!({"result": "ok"}))
            );
        });

        // Clearing wakes a waiter as stopped.
        let (id, rx) = w.register().unwrap();
        std::thread::scope(|s| {
            s.spawn(|| {
                std::thread::sleep(Duration::from_millis(50));
                w.clear();
            });
            assert_eq!(
                w.wait(id, &rx, Duration::from_secs(5), &live),
                Err("stopped")
            );
        });
    }

    #[test]
    fn precheck_paths_by_tool() {
        let e = env();
        let root = e.root.to_string_lossy().to_string();
        let sub = e.root.join("proj");
        // panel_spawn: the root itself is fine and is rewritten canonical.
        let mut c = crate::manager::tools::validate(
            "panel_spawn",
            &json!({"workspace":1,"kind":"shell","cwd":root}),
        )
        .unwrap();
        precheck(&mut c, &root).unwrap();
        assert!(c.args["cwd"].is_string());
        // project_create: the root itself is refused, a subfolder is not.
        let mut c =
            crate::manager::tools::validate("project_create", &json!({"path": root})).unwrap();
        assert_eq!(precheck(&mut c, &root), Err("outside_root"));
        let mut c = crate::manager::tools::validate(
            "project_create",
            &json!({"path": sub.to_string_lossy()}),
        )
        .unwrap();
        precheck(&mut c, &root).unwrap();
        // recipe_apply: same subfolder rule on project_dir.
        let mut c = crate::manager::tools::validate(
            "recipe_apply",
            &json!({"name":"r","project_dir": root}),
        )
        .unwrap();
        assert_eq!(precheck(&mut c, &root), Err("outside_root"));
        // Other tools are untouched.
        let mut c = crate::manager::tools::validate("panel_close", &json!({"panel": P2})).unwrap();
        let before = c.clone();
        precheck(&mut c, "").unwrap();
        assert_eq!(c, before);
    }

    #[test]
    fn dispatch_paths() {
        let e = env();
        let outside = e._dir.path().join("elsewhere");
        fs::create_dir_all(&outside).unwrap();
        let o = e.pipe.call(
            "panel_spawn",
            &json!({"workspace":1,"kind":"shell","cwd": outside.to_string_lossy()}),
            &stop(),
        );
        assert_eq!(err(o), "outside_root");
        assert!(e.host.seen.lock().is_empty(), "never reached the forwarder");

        // No root set.
        let dir = tempfile::tempdir().unwrap();
        let host = Fake::new("", dir.path().to_path_buf());
        let pipe = Pipeline::new(host.clone(), Arc::new(Mutex::new(ActionLog::new())));
        let o = pipe.call(
            "panel_spawn",
            &json!({"workspace":1,"kind":"shell","cwd": outside.to_string_lossy()}),
            &stop(),
        );
        assert_eq!(err(o), "no_root");
        assert!(host.seen.lock().is_empty());
    }

    #[test]
    fn panel_spawn_cwd_must_be_an_existing_folder_inside_the_root() {
        let e = env();
        let spawn = |cwd: &Path| {
            e.pipe.call(
                "panel_spawn",
                &json!({"workspace":1,"kind":"shell","cwd": cwd.to_string_lossy()}),
                &stop(),
            )
        };
        // A missing subfolder would fall back to the home folder at spawn.
        assert_eq!(err(spawn(&e.root.join("missing"))), "invalid");
        // A file is no folder.
        let file = e.root.join("f.txt");
        fs::write(&file, "x").unwrap();
        assert_eq!(err(spawn(&file)), "invalid");
        assert!(e.host.seen.lock().is_empty(), "never reached the forwarder");
        // An existing subfolder and the root itself pass.
        let sub = e.root.join("sub");
        fs::create_dir_all(&sub).unwrap();
        assert!(matches!(spawn(&sub), ToolOutcome::Ok(_)));
        assert!(matches!(spawn(&e.root), ToolOutcome::Ok(_)));
    }

    #[test]
    fn pipeline_order_rate_then_validate_then_self_then_paths() {
        let e = env();
        // Unknown tool and bad args come from validation.
        assert_eq!(
            err(e.pipe.call("nope", &json!({}), &stop())),
            "unknown_tool"
        );
        assert_eq!(
            err(e.pipe.call("panel_close", &json!({"panel":"x"}), &stop())),
            "invalid"
        );
        // Self-target: refused before anything is forwarded.
        assert_eq!(
            err(e.pipe.call("panel_close", &json!({"panel": P1}), &stop())),
            "self"
        );
        assert!(e.host.seen.lock().is_empty());
        // The rate limit answers busy first, even for an invalid call.
        let e = env();
        for _ in 0..crate::manager::RATE_CALLS {
            let _ = e.pipe.call("workspace_list", &json!({}), &stop());
        }
        assert_eq!(err(e.pipe.call("nope", &json!({}), &stop())), "busy");
        // The window slides.
        *e.host.now.lock() += crate::manager::RATE_WINDOW_MS;
        assert_eq!(
            err(e.pipe.call("nope", &json!({}), &stop())),
            "unknown_tool"
        );
    }

    #[test]
    fn page_tools_forward_rebuild_and_log() {
        let e = env();
        *e.host.reply.lock() = Ok(json!({"result":"gone","evil":"x"}));
        let o = e.pipe.call("panel_close", &json!({"panel": P2}), &stop());
        assert_eq!(o, ToolOutcome::Ok(json!({"result":"gone"})));
        let seen = e.host.seen.lock().clone();
        assert_eq!(seen.len(), 1);
        assert_eq!(seen[0].0, "panel_close");
        assert_eq!(seen[0].2, crate::manager::CALL_DEADLINE_MS);
        let (entries, last) = e.log.lock().since(0);
        assert_eq!(last, 1);
        assert_eq!(entries[0]["tool"], "panel_close");
        assert_eq!(entries[0]["target"], P2);
        assert_eq!(entries[0]["result"], "gone");

        // A malformed page reply is `internal`.
        *e.host.reply.lock() = Ok(json!({"result":"bogus"}));
        assert_eq!(
            err(e.pipe.call("panel_close", &json!({"panel": P2}), &stop())),
            "internal"
        );
        // Forwarder codes pass through.
        for code in ["busy", "timeout", "stopped"] {
            *e.host.reply.lock() = Err(code);
            assert_eq!(
                err(e.pipe.call("panel_escape", &json!({"panel": P2}), &stop())),
                code
            );
        }
        // Long tools get the long deadline.
        *e.host.reply.lock() = Ok(json!({"result":"ok"}));
        let o = e.pipe.call(
            "panel_spawn",
            &json!({"workspace":1,"kind":"shell","cwd": e.root.to_string_lossy()}),
            &stop(),
        );
        assert!(matches!(o, ToolOutcome::Ok(_)));
        assert_eq!(
            e.host.seen.lock().last().unwrap().2,
            crate::manager::LONG_DEADLINE_MS
        );
    }

    #[test]
    fn rust_tools_run_in_process() {
        let e = env();
        let proj = e.root.join("p1");
        let o = e.pipe.call(
            "project_create",
            &json!({"path": proj.to_string_lossy()}),
            &stop(),
        );
        match o {
            ToolOutcome::Ok(v) => assert_eq!(v["created"], true),
            other => panic!("{other:?}"),
        }
        assert!(proj.is_dir());
        assert!(e.host.seen.lock().is_empty());
        let o = e.pipe.call("recipe_list", &json!({}), &stop());
        assert!(matches!(o, ToolOutcome::Ok(_)));
        let o = e
            .pipe
            .call("recipe_get", &json!({"name":"missing"}), &stop());
        assert_eq!(err(o), "gone");
    }

    #[test]
    fn recipe_apply_forwards_a_resolved_recipe() {
        let e = env();
        let proj = e.root.join("proj");
        fs::create_dir_all(&proj).unwrap();
        let toml = "name = \"duo\"\n[[roles]]\nid = \"a\"\nagent = \"claude\"\ncwd = \"sub\"\n[[roles]]\nid = \"b\"\nagent = \"codex\"\ncwd = \"\"\n[[links]]\nfrom = \"a\"\nto = \"b\"\n";
        crate::manager::fs_tools::recipe_save(&e.host.recipes, "duo", toml).unwrap();
        let o = e.pipe.call(
            "recipe_apply",
            &json!({"name":"duo","project_dir": proj.to_string_lossy()}),
            &stop(),
        );
        assert!(matches!(o, ToolOutcome::Ok(_)), "{o:?}");
        let seen = e.host.seen.lock().clone();
        let (tool, args, deadline) = &seen[0];
        assert_eq!(tool, "recipe_apply");
        assert_eq!(*deadline, crate::manager::LONG_DEADLINE_MS);
        let roles = args["recipe"]["roles"].as_array().unwrap();
        assert_eq!(roles.len(), 2);
        let cwd_a = PathBuf::from(roles[0]["cwd"].as_str().unwrap());
        assert!(cwd_a.is_absolute() && cwd_a.ends_with("sub") && cwd_a.is_dir());
        assert!(args["project_dir"].is_string());
        // Unknown recipe and a missing project never reach the page.
        let n = seen.len();
        assert_eq!(
            err(e.pipe.call(
                "recipe_apply",
                &json!({"name":"nope","project_dir": proj.to_string_lossy()}),
                &stop()
            )),
            "gone"
        );
        assert_eq!(e.host.seen.lock().len(), n);
    }
}
