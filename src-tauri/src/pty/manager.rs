//! Owner of all [`PtySession`]s for the running app.
//!
//! The manager keeps a registry keyed by pane [`Uuid`] and centralises the
//! reader → frontend event channel. Each spawned pane pushes its bytes into a
//! single bounded `mpsc` channel ([`EVENT_QUEUE`]); the caller (the Tauri
//! layer) drains it on a dedicated thread and forwards events to the webview.

use std::collections::HashMap;
use std::sync::mpsc::{sync_channel, Receiver, SyncSender};
use std::sync::Arc;

use parking_lot::Mutex;
use portable_pty::PtySize;
use uuid::Uuid;

use crate::accounts::AgentDirs;
use crate::config::model::{PaneSpec, ShellProfile};
use crate::error::{YmuxError, YmuxResult};
use crate::pty::session::{CwdMap, PaneEvent, PtySession, EVENT_QUEUE};

/// Metadata returned to the frontend after a successful spawn.
#[derive(Debug, Clone, serde::Serialize)]
pub struct SpawnedPane {
    pub id: Uuid,
    pub shell: String,
}

pub struct PtyManager {
    /// `Arc` so `write`/`resize` can run without holding the map lock: a
    /// write into a child that is not reading its stdin blocks, and it must
    /// not block every other pane's commands (and the hook receiver's
    /// `has`) with it.
    sessions: Mutex<HashMap<Uuid, Arc<PtySession>>>,
    tx: SyncSender<PaneEvent>,
    // Held so it doesn't drop; consumers take it with `take_event_receiver`.
    rx: Mutex<Option<Receiver<PaneEvent>>>,
    // Shared `pane id → latest cwd` map. Reader threads push updates into it
    // as they parse OSC 7 sequences, and `save_config` reads from it to
    // patch the persisted layout with live working directories.
    cwds: CwdMap,
    // Extra environment variables injected into every spawned PTY process
    // (`YMUX_HOOK_TOKEN`). Set once at startup, read on every spawn.
    extra_env: Mutex<Vec<(String, String)>>,
    // Where each live pane's agents keep their data, derived at spawn from
    // exactly the environment the child got (env is fixed at spawn, so a
    // pane keeps the dirs it started with even if its account changes later).
    agent_dirs: Mutex<HashMap<Uuid, AgentDirs>>,
    // When the page last wrote a submit into each live pane (epoch seconds;
    // `agent_binding::is_submit`). Memory only; an agy disk guess waits for
    // one (`agent_binding::guess_floor`).
    submits: Mutex<HashMap<Uuid, u64>>,
    // One-shot env for a single pane's next spawn (the manager pane's
    // token). Memory only; `Debug` prints keys only.
    pane_env: Mutex<PaneEnvMap>,
}

/// `pane id → env for its next spawn`. Its `Debug` hides the values.
#[derive(Default)]
struct PaneEnvMap(HashMap<Uuid, Vec<(String, String)>>);

impl std::fmt::Debug for PaneEnvMap {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let mut m = f.debug_map();
        for (id, env) in &self.0 {
            m.entry(id, &env.iter().map(|(k, _)| k.as_str()).collect::<Vec<_>>());
        }
        m.finish()
    }
}

impl Default for PtyManager {
    fn default() -> Self {
        let (tx, rx) = sync_channel(EVENT_QUEUE);
        Self {
            sessions: Mutex::new(HashMap::new()),
            tx,
            rx: Mutex::new(Some(rx)),
            cwds: Arc::new(Mutex::new(HashMap::new())),
            extra_env: Mutex::new(Vec::new()),
            agent_dirs: Mutex::new(HashMap::new()),
            submits: Mutex::new(HashMap::new()),
            pane_env: Mutex::new(PaneEnvMap::default()),
        }
    }
}

impl PtyManager {
    /// Take ownership of the event receiver. The caller is expected to park a
    /// single consumer thread on it. Returns `None` if already taken.
    pub fn take_event_receiver(&self) -> Option<Receiver<PaneEvent>> {
        self.rx.lock().take()
    }

    /// Register extra environment variables that will be injected into every
    /// subsequently spawned PTY process. Intended for things like
    /// `YMUX_HOOK_TOKEN`.
    pub fn set_extra_env(&self, env: Vec<(String, String)>) {
        *self.extra_env.lock() = env;
    }

    /// Set env for `id`'s next spawn only (applied after the extra env and
    /// before `YMUX_PANE_ID`, consumed by [`Self::take_pane_env`]).
    pub fn set_pane_env(&self, id: Uuid, env: Vec<(String, String)>) {
        self.pane_env.lock().0.insert(id, env);
    }

    /// Take (and forget) the one-shot env set for `id`; empty if none.
    pub fn take_pane_env(&self, id: Uuid) -> Vec<(String, String)> {
        self.pane_env.lock().0.remove(&id).unwrap_or_default()
    }

    pub fn spawn(
        &self,
        spec: &PaneSpec,
        profile: &ShellProfile,
        size: PtySize,
        remove_env: &[&str],
    ) -> YmuxResult<SpawnedPane> {
        let mut extra = self.extra_env.lock().clone();
        // The one-shot pane env rides at the end of the extras, so it comes
        // after them in the child's environment and before `YMUX_PANE_ID`.
        extra.extend(self.take_pane_env(spec.id));
        // The layers mirror `PtySession::spawn`'s order: profile env, pane
        // env (which carries the account's variables), then manager extras.
        let dirs = crate::accounts::agent_dirs(
            remove_env,
            &[&profile.env, &spec.env, &extra],
            |k| std::env::var(k).ok(),
            dirs::home_dir().as_deref(),
        );
        // A session already under this id is killed (and its cwd cleared)
        // first, so its detached reader cannot report under the new
        // session's id.
        let replaced = self.sessions.lock().remove(&spec.id);
        if let Some(old) = replaced {
            let _ = old.kill();
            self.cwds.lock().remove(&spec.id);
        }
        let session = PtySession::spawn(
            spec,
            profile,
            size,
            self.tx.clone(),
            Arc::clone(&self.cwds),
            &extra,
            remove_env,
        )?;
        let id = session.id;
        let shell = profile.name.clone();
        self.agent_dirs.lock().insert(id, dirs);
        self.sessions.lock().insert(id, Arc::new(session));
        Ok(SpawnedPane { id, shell })
    }

    /// Return the most recently reported working directory for `id`, if any.
    pub fn cwd_for(&self, id: Uuid) -> Option<String> {
        self.cwds.lock().get(&id).cloned()
    }

    /// Snapshot of the entire `pane id → cwd` map. Cheap clone used by
    /// `save_config` to patch the layout tree in one pass.
    pub fn cwds_snapshot(&self) -> HashMap<Uuid, String> {
        self.cwds.lock().clone()
    }

    /// Record that the page just wrote a submit into `id`.
    pub fn note_submit(&self, id: Uuid, now_secs: u64) {
        self.submits.lock().insert(id, now_secs);
    }

    /// When the page last wrote a submit into `id` (see [`Self::note_submit`]).
    pub fn last_submit_secs(&self, id: Uuid) -> Option<u64> {
        self.submits.lock().get(&id).copied()
    }

    /// The directories `id`'s agents use, as of its spawn.
    pub fn agent_dirs(&self, id: Uuid) -> Option<AgentDirs> {
        self.agent_dirs.lock().get(&id).cloned()
    }

    /// Every live pane's [`Self::agent_dirs`].
    pub fn agent_dirs_snapshot(&self) -> HashMap<Uuid, AgentDirs> {
        self.agent_dirs.lock().clone()
    }

    /// Snapshot of `pane id → shell PID` for every live session whose PID is
    /// known. Read by the agent scan every 2 s.
    pub fn pids_snapshot(&self) -> HashMap<Uuid, u32> {
        self.sessions
            .lock()
            .iter()
            .filter_map(|(id, s)| s.pid().map(|p| (*id, p)))
            .collect()
    }

    fn session(&self, id: Uuid) -> YmuxResult<Arc<PtySession>> {
        self.sessions
            .lock()
            .get(&id)
            .cloned()
            .ok_or(YmuxError::UnknownPane(id))
    }

    /// Write to the pane's PTY. May block for as long as the child does not
    /// read (flow control, a huge paste), so it runs off the main thread and
    /// without the map lock; only writes to this same pane wait behind it.
    pub fn write(&self, id: Uuid, data: &[u8]) -> YmuxResult<()> {
        self.session(id)?.write(data)
    }

    pub fn resize(&self, id: Uuid, size: PtySize) -> YmuxResult<()> {
        self.session(id)?.resize(size)
    }

    pub fn kill(&self, id: Uuid) -> YmuxResult<()> {
        // Remove under the lock so the Drop impl can run unguarded and join
        // the reader thread without deadlocking the manager.
        let session = self.sessions.lock().remove(&id);
        // Kill first: it sets the flag the reader thread checks before
        // touching `cwds`, so no stale cwd can be re-inserted after the clear
        // below.
        let killed = match session {
            Some(s) => s.kill(),
            None => Err(YmuxError::UnknownPane(id)),
        };
        // Drop the dead pane's cached cwd so a later pane reusing the same
        // id doesn't inherit a stale directory.
        self.cwds.lock().remove(&id);
        self.agent_dirs.lock().remove(&id);
        self.submits.lock().remove(&id);
        killed
    }

    pub fn has(&self, id: Uuid) -> bool {
        self.sessions.lock().contains_key(&id)
    }

    pub fn len(&self) -> usize {
        self.sessions.lock().len()
    }

    pub fn is_empty(&self) -> bool {
        self.sessions.lock().is_empty()
    }

    /// Drop every session. Used on window close.
    pub fn shutdown_all(&self) {
        let drained: Vec<Arc<PtySession>> = self.sessions.lock().drain().map(|(_, s)| s).collect();
        self.agent_dirs.lock().clear();
        // Kill explicitly: a write blocked on a child that never reads holds
        // its own `Arc`, so dropping ours alone would not run `Drop` (and so
        // never kill that child, which is what unblocks the write).
        for s in drained {
            let _ = s.kill();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pids_snapshot_tracks_live_sessions() {
        let profile = if cfg!(windows) {
            ShellProfile {
                name: "cmd".into(),
                executable: "cmd.exe".into(),
                args: vec![],
                icon: None,
                color: None,
                env: Vec::new(),
            }
        } else {
            ShellProfile {
                name: "sh".into(),
                executable: "/bin/sh".into(),
                args: vec![],
                icon: None,
                color: None,
                env: Vec::new(),
            }
        };
        let mgr = PtyManager::default();
        let spec = PaneSpec::new_default();
        let size = PtySize {
            rows: 24,
            cols: 80,
            pixel_width: 0,
            pixel_height: 0,
        };
        mgr.spawn(&spec, &profile, size, &[]).expect("spawn");
        assert!(mgr.pids_snapshot().get(&spec.id).is_some_and(|p| *p > 0));
        assert!(mgr.agent_dirs(spec.id).is_some());
        mgr.cwds.lock().insert(spec.id, "/x".into());
        mgr.kill(spec.id).expect("kill");
        assert!(mgr.cwd_for(spec.id).is_none());
        assert!(!mgr.pids_snapshot().contains_key(&spec.id));
        assert!(mgr.agent_dirs(spec.id).is_none());
    }

    #[test]
    fn pane_env_is_one_shot() {
        let mgr = PtyManager::default();
        let id = Uuid::new_v4();
        mgr.set_pane_env(id, vec![("A".into(), "1".into())]);
        assert!(mgr.take_pane_env(Uuid::new_v4()).is_empty());
        assert_eq!(
            mgr.take_pane_env(id),
            vec![("A".to_string(), "1".to_string())]
        );
        assert!(mgr.take_pane_env(id).is_empty());
    }
}
