//! The Tauri half of sync (rule 23): the managed [`Control`], the guarded
//! `sync_*` commands and the two events. Desktop only.
//!
//! Lock order: `inner`, then the library or the secret store. The remote link
//! calls in holding none of its own locks; the library commands only set a
//! flag, so the window thread never waits here. Events go out unlocked.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use parking_lot::Mutex;
use serde::Serialize;
use tauri::ipc::Request;
use tauri::{AppHandle, Emitter, Manager, State, Webview};

use super::control::{is_sync_frame, Control, Link, SyncStatus};
use super::phones::Device;
use super::settings::Values;
use crate::commands::AppState;
use crate::error::{YmuxError, YmuxResult};
use crate::fspath::guard_local;
use crate::library::Library;
use crate::library_commands::LibraryState;
use crate::remote::keys::LinkKey;
use crate::remote::now_ms;
use crate::remote::proto::Cap;
use crate::secrets::SecretStore;

const CHANGED_EVENT: &str = "sync://changed";
/// `{values}`: display settings to apply; also asks the page to report.
const SETTINGS_EVENT: &str = "sync://settings";
const LIBRARY_EVENT: &str = "library://changed";
/// `sync://changed` goes out at most this often from the link's thread.
const LEAVE_WAIT: Duration = Duration::from_secs(3);
const EVENT_EVERY: Duration = Duration::from_millis(500);

struct Inner {
    control: Control,
    /// Something may differ from the last status sent.
    dirty: bool,
    sent: Instant,
    last: String,
    settings: Option<Values>,
}

pub struct SyncRuntime {
    app: AppHandle,
    secrets: Arc<SecretStore>,
    /// The paired phones changed and are to be read again.
    devices_stale: AtomicBool,
    /// One reader of them at a time, so an older list never lands last.
    feeding: Mutex<()>,
    inner: Mutex<Inner>,
    user_change: AtomicBool,
    /// The remote link may connect in this instance.
    allowed: bool,
}

pub fn start(app: &AppHandle, secrets: Arc<SecretStore>, allowed: bool) {
    let path = crate::config::config_path().with_file_name("sync.json");
    let control = Control::new(secrets.clone(), path, &app.state::<LibraryState>().0);
    app.manage(SyncRuntime {
        app: app.clone(),
        secrets,
        devices_stale: AtomicBool::new(true),
        feeding: Mutex::new(()),
        inner: Mutex::new(Inner {
            control,
            dirty: false,
            sent: Instant::now(),
            last: String::new(),
            settings: None,
        }),
        user_change: AtomicBool::new(false),
        allowed,
    });
}

impl SyncRuntime {
    fn server(&self) -> bool {
        let remote = self.app.state::<AppState>().config.snapshot().remote;
        self.allowed && remote.enabled && !remote.server_url.trim().is_empty()
    }

    /// One step on the controller, then the events it calls for. `f` answers
    /// with whether the status may differ now; `force` sends it at once,
    /// otherwise it waits its turn. `None`: sync panicked (the link goes on).
    fn step<R>(
        &self,
        force: bool,
        f: impl FnOnce(&mut Control, &Mutex<Library>, u64) -> (R, bool),
    ) -> Option<R> {
        self.feed_devices();
        let library = self.app.state::<LibraryState>();
        let library = &library.0;
        // Read before locking `inner`: it takes the config's lock. A step from
        // the link is on a configured server by definition.
        let server = !force || self.server();
        let (out, status, changed, settings) = {
            let mut inner = self.inner.lock();
            let now = now_ms();
            let edited = self.user_change.swap(false, Ordering::SeqCst);
            let out = inner.control.guarded(library, |c| {
                if edited {
                    c.user_changed_library(now);
                }
                f(c, library, now)
            });
            inner.dirty |= edited || out.as_ref().map_or(true, |o| o.1);
            let changed = inner.control.take_library_changed();
            let mut status = None;
            if force || (inner.dirty && inner.sent.elapsed() >= EVENT_EVERY) {
                inner.dirty = false;
                inner.sent = Instant::now();
                let s = inner
                    .control
                    .guarded(library, |c| c.status(server, library, now));
                let json = serde_json::to_string(&s).unwrap_or_default();
                if json != inner.last {
                    inner.last = json;
                    status = s;
                }
            }
            let signal = inner.control.settings_signal();
            let settings = (signal != inner.settings).then(|| {
                inner.settings.clone_from(&signal);
                signal
            });
            (out.map(|o| o.0), status, changed, settings.flatten())
        };
        if changed {
            let snapshot = library.lock().snapshot();
            self.emit(LIBRARY_EVENT, &snapshot);
        }
        if let Some(s) = status {
            self.emit(CHANGED_EVENT, &s);
        }
        if let Some(values) = settings {
            self.emit(SETTINGS_EVENT, &serde_json::json!({ "values": values }));
        }
        out
    }

    /// Mark the paired phones as changed; taken up by the next step. Safe to
    /// call under the remote link's locks.
    pub fn devices_stale(&self) {
        self.devices_stale.store(true, Ordering::SeqCst);
    }

    /// Take a change of the paired phones up at once. Call with no lock held.
    pub fn devices_changed(&self) {
        self.devices_stale();
        self.step(true, |_, _, _| ((), true));
    }

    /// Give the link's thread a moment to take this PC's grants back: after a
    /// stop it no longer can. Call with no lock held, never on that thread.
    fn leave_phones(&self) {
        if self.step(false, |c, _, _| (c.begin_stop(), false)) != Some(true) {
            return;
        }
        let start = Instant::now();
        let mut reading = true;
        while start.elapsed() < LEAVE_WAIT && !self.inner.lock().control.phones_left() {
            // The last third is for the grants.
            if reading && start.elapsed() >= LEAVE_WAIT * 2 / 3 {
                reading = false;
                self.inner.lock().control.stop_reading();
            }
            std::thread::sleep(Duration::from_millis(50));
        }
    }

    /// `f` once the phones have been left; they are kept if it fails.
    fn after_leaving(
        &self,
        f: impl FnOnce(&mut Control, &Mutex<Library>, u64) -> Result<(), &'static str>,
    ) -> YmuxResult<SyncStatus> {
        self.leave_phones();
        let done = self.act(f);
        if done.is_err() {
            self.step(false, |c, _, _| (c.stay(), false));
        }
        done
    }

    /// Reads the config and the secrets with `inner` unlocked.
    fn feed_devices(&self) {
        let _one = self.feeding.lock();
        if !self.devices_stale.swap(false, Ordering::SeqCst) {
            return;
        }
        let paired = self
            .app
            .state::<AppState>()
            .config
            .snapshot()
            .remote
            .devices;
        let devices = paired
            .into_iter()
            .map(|d| {
                let id = crate::remote::runtime::link_secret_id(&d.id);
                let link = self.secrets.get_checked(&id, "secret").ok().flatten();
                Device {
                    prompt: Cap::parse(&d.cap) == Some(Cap::Prompt),
                    link: link.and_then(|s| LinkKey::from_b64u(&s)),
                    id: d.id,
                    name: d.name,
                    pubkey: d.pubkey,
                    added_ms: d.added_ms,
                }
            })
            .collect();
        let library = self.app.state::<LibraryState>();
        let mut inner = self.inner.lock();
        inner.control.guarded(&library.0, |c| c.devices(devices));
        inner.dirty = true;
    }

    fn emit(&self, event: &str, payload: &impl Serialize) {
        if let Err(e) = self.app.emit_to("main", event, payload) {
            tracing::warn!(error = %e, event, "emit failed");
        }
    }

    pub fn connected(&self, link: Link) {
        self.step(false, |c, library, now| {
            (c.connected(link, library, now), true)
        });
    }

    pub fn frame(&self, text: &str) {
        if !is_sync_frame(text) {
            return;
        }
        self.step(false, |c, library, now| (c.frame(text, library, now), true));
    }

    pub fn poll(&self) -> Vec<String> {
        self.step(false, |c, library, now| {
            let frames = c.poll(library, now);
            let sent = !frames.is_empty();
            (frames, sent)
        })
        .unwrap_or_default()
    }

    pub fn disconnected(&self) {
        self.step(true, |c, library, now| (c.disconnected(library, now), true));
    }

    /// The user changed the library; picked up at the link's next pass.
    pub fn library_changed(&self) {
        self.user_change.store(true, Ordering::SeqCst);
    }

    fn status(&self) -> SyncStatus {
        let server = self.server();
        let library = self.app.state::<LibraryState>();
        let inner = self.inner.lock();
        inner.control.status(server, &library.0, now_ms())
    }

    /// An owner's action; the answer is the status after it. A refusal is a
    /// short code the page has a sentence for.
    fn act(
        &self,
        f: impl FnOnce(&mut Control, &Mutex<Library>, u64) -> Result<(), &'static str>,
    ) -> YmuxResult<SyncStatus> {
        self.step(true, |c, library, now| (f(c, library, now), true))
            .unwrap_or(Err("crashed"))
            .map_err(refusal)?;
        Ok(self.status())
    }
}

fn refusal(code: &'static str) -> YmuxError {
    YmuxError::Other(code.to_string())
}

#[tauri::command(async)]
pub fn sync_status(
    webview: Webview,
    request: Request<'_>,
    sync: State<'_, SyncRuntime>,
) -> YmuxResult<SyncStatus> {
    guard_local(&webview, &request, "sync_status")?;
    Ok(sync.status())
}

#[tauri::command(async)]
pub fn sync_start(
    webview: Webview,
    request: Request<'_>,
    sync: State<'_, SyncRuntime>,
) -> YmuxResult<SyncStatus> {
    guard_local(&webview, &request, "sync_start")?;
    sync.act(|c, library, now| c.start(library, now))
}

#[tauri::command(async)]
pub fn sync_join(
    webview: Webview,
    request: Request<'_>,
    sync: State<'_, SyncRuntime>,
    code: String,
) -> YmuxResult<SyncStatus> {
    guard_local(&webview, &request, "sync_join")?;
    sync.act(|c, library, now| c.join(&code, library, now))
}

#[tauri::command(async)]
pub fn sync_join_confirm(
    webview: Webview,
    request: Request<'_>,
    sync: State<'_, SyncRuntime>,
) -> YmuxResult<SyncStatus> {
    guard_local(&webview, &request, "sync_join_confirm")?;
    sync.act(|c, library, now| c.join_confirm(library, now))
}

#[tauri::command(async)]
pub fn sync_join_cancel(
    webview: Webview,
    request: Request<'_>,
    sync: State<'_, SyncRuntime>,
) -> YmuxResult<SyncStatus> {
    guard_local(&webview, &request, "sync_join_cancel")?;
    sync.act(|c, _, _| {
        c.join_cancel();
        Ok(())
    })
}

/// The only way the code leaves the backend.
#[tauri::command(async)]
pub fn sync_show_code(
    webview: Webview,
    request: Request<'_>,
    sync: State<'_, SyncRuntime>,
) -> YmuxResult<String> {
    guard_local(&webview, &request, "sync_show_code")?;
    sync.inner.lock().control.show_code().map_err(refusal)
}

#[tauri::command(async)]
pub fn sync_stop(
    webview: Webview,
    request: Request<'_>,
    sync: State<'_, SyncRuntime>,
) -> YmuxResult<SyncStatus> {
    guard_local(&webview, &request, "sync_stop")?;
    sync.after_leaving(|c, library, _| c.stop(library))
}

#[tauri::command(async)]
pub fn sync_replace(
    webview: Webview,
    request: Request<'_>,
    sync: State<'_, SyncRuntime>,
) -> YmuxResult<SyncStatus> {
    guard_local(&webview, &request, "sync_replace")?;
    sync.act(|c, library, _| c.may_replace(library).map(|_| ()))?;
    sync.after_leaving(|c, library, now| c.replace(library, now))
}

#[tauri::command(async)]
pub fn sync_settings_report(
    webview: Webview,
    request: Request<'_>,
    sync: State<'_, SyncRuntime>,
    values: Values,
) -> YmuxResult<Values> {
    guard_local(&webview, &request, "sync_settings_report")?;
    let pending = sync.step(false, |c, _, now| (c.report_settings(values, now), false));
    Ok(pending.unwrap_or_default())
}

#[tauri::command(async)]
pub fn sync_settings_enable(
    webview: Webview,
    request: Request<'_>,
    sync: State<'_, SyncRuntime>,
    on: bool,
) -> YmuxResult<SyncStatus> {
    guard_local(&webview, &request, "sync_settings_enable")?;
    sync.act(|c, _, _| c.enable_settings(on))
}
