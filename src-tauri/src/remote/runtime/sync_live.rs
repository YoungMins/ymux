//! Live check of the pass-through and the sync controller: two desktops, the
//! real socket loop, a real yMux-Server (not part of CI).
//!
//! `YMUX_E2E_URL=http://127.0.0.1:<port> YMUX_E2E_TOKEN=<setup token>
//! cargo test -p ymux --lib -- --ignored live_sync`

use std::time::{Duration, Instant};

use super::*;
use crate::library::{Library, PutItem};
use crate::sync::control::{is_sync_frame, Control, Link, Phase, SyncStatus};

struct Desk {
    cfg: Mutex<RemoteConfig>,
    sync: Mutex<Control>,
    library: Mutex<Library>,
}

impl Host for Desk {
    fn cfg(&self) -> RemoteConfig {
        self.cfg.lock().clone()
    }
    fn emit_status(&self) {}
    fn emit_request(&self, _: Value) {}
    fn emit_pair(&self, _: Value) {}
    fn emit_pair_conflict(&self) {}
    fn set_desktop_id(&self, id: &str) {
        self.cfg.lock().desktop_id = id.to_string();
    }
    fn mark_registered(&self, _: &str) {
        self.cfg.lock().registered = true;
    }
    fn drop_devices(&self, _: &[String]) {}
    fn reset_identity(&self, _: &str) -> bool {
        false
    }
    fn chat(
        &self,
        _: &str,
        _: &str,
        _: Option<ChatPos>,
        _: Option<&str>,
        _: bool,
    ) -> Option<Value> {
        None
    }
    fn system(&self) -> Value {
        serde_json::json!({"ready": false})
    }
    fn image(&self, _: &str, _: &str, _: &str, _: u32, _: bool) -> Option<Value> {
        None
    }
    fn sync_ready(&self, link: Link) {
        self.sync.lock().connected(link, &self.library, now_ms());
    }
    fn sync_text(&self, text: &str) {
        // The same filter as the app's.
        if is_sync_frame(text) {
            self.sync.lock().frame(text, &self.library, now_ms());
        }
    }
    fn sync_step(&self) -> Vec<String> {
        self.sync.lock().poll(&self.library, now_ms())
    }
    fn sync_down(&self) {
        self.sync.lock().disconnected(&self.library, now_ms());
    }
}

impl Desk {
    fn up(dir: &std::path::Path, url: &str, token: &str) -> Arc<Self> {
        let secrets = Arc::new(SecretStore::new(dir));
        secrets.set(SECRET_ID, "api_key", token).unwrap();
        let library = Mutex::new(Library::load(dir.join("library.json")));
        let sync = Control::new(secrets.clone(), dir.join("sync.json"), &library);
        let desk = Arc::new(Desk {
            cfg: Mutex::new(RemoteConfig {
                enabled: true,
                server_url: url.to_string(),
                name: "sync live".into(),
                ..RemoteConfig::default()
            }),
            sync: Mutex::new(sync),
            library,
        });
        let shared = Shared::new(
            desk.clone(),
            secrets,
            Audit::new(dir.join("audit.jsonl")),
            true,
        );
        std::thread::spawn(move || shared.run());
        desk
    }

    fn status(&self) -> SyncStatus {
        self.sync.lock().status(true, &self.library, now_ms())
    }

    fn memo(&self, text: &str) {
        let put: PutItem = serde_json::from_value(serde_json::json!({
            "id": uuid::Uuid::new_v4().to_string(), "kind": "memo", "text": text,
        }))
        .unwrap();
        self.library.lock().put(put, now_ms()).unwrap();
        self.sync.lock().user_changed_library(now_ms());
    }

    fn texts(&self) -> Vec<String> {
        let mut v: Vec<String> = (self.library.lock().snapshot().items.into_iter())
            .map(|i| i.text)
            .collect();
        v.sort();
        v
    }
}

fn until(what: &str, f: impl Fn() -> bool) {
    let end = Instant::now() + Duration::from_secs(40);
    while !f() {
        assert!(Instant::now() < end, "timed out: {what}");
        std::thread::sleep(Duration::from_millis(100));
    }
}

#[test]
#[ignore = "needs a running yMux-Server and its setup token"]
fn live_sync_between_two_desktops() {
    let url = std::env::var("YMUX_E2E_URL").expect("YMUX_E2E_URL");
    let token = std::env::var("YMUX_E2E_TOKEN").expect("YMUX_E2E_TOKEN");
    let (da, db) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
    let a = Desk::up(da.path(), &url, &token);
    let b = Desk::up(db.path(), &url, &token);
    a.memo("from a");
    b.memo("from b");

    let begin = |d: &Desk, code: Option<&str>| {
        let mut c = d.sync.lock();
        match code {
            None => c.start(&d.library, now_ms()),
            Some(code) => c.join(code, &d.library, now_ms()),
        }
    };
    until("a starts", || begin(&a, None).is_ok());
    until("a is on", || a.status().state == "on");
    let code = a.sync.lock().show_code().unwrap();
    until("b joins", || begin(&b, Some(&code)).is_ok());
    until("preview", || b.status().preview.is_some());
    b.sync.lock().join_confirm(&b.library, now_ms()).unwrap();
    until("both have both", || {
        a.texts() == ["from a", "from b"] && b.texts() == a.texts()
    });
    assert_eq!(a.status().phase, Phase::On);

    b.memo("later");
    until("an edit travels", || a.texts().len() == 3);
    until("a has caught up", || a.status().state == "on");

    a.sync.lock().replace(&a.library, now_ms()).unwrap();
    until("a has a new space", || {
        let s = a.status();
        !s.replacing && s.state == "on" && a.sync.lock().show_code().unwrap() != code
    });
    until("b is out", || b.status().state == "ended");
    assert_eq!(b.texts().len(), 3);
}
