//! The key's life against a server small enough to script.

use std::collections::BTreeMap;

use serde_json::{json, Value};

use super::*;
use crate::library::PutItem;

/// One space: `enter`, `index`, `get`, `put`, `end`.
#[derive(Default)]
struct Server {
    items: BTreeMap<String, (u64, String)>,
    ended: Vec<String>,
    space: String,
    log: Vec<String>,
}

impl Server {
    fn answer(&mut self, frame: &str) -> String {
        let f: Value = serde_json::from_str(frame).unwrap();
        let k = f["k"].as_str().unwrap();
        self.log.push(k.to_string());
        let mut a = json!({"t":"sync","re":f["re"],"k":"ok"});
        let no = |code: &str| json!({"t":"sync","re":f["re"],"k":"no","code":code}).to_string();
        match k {
            "enter" => {
                let space = crate::sync::keys::space_id(f["vk"].as_str().unwrap());
                if self.ended.contains(&space) {
                    return no("ended");
                }
                if self.space != space {
                    self.space = space;
                    self.items.clear();
                }
                a["pcs"] = json!([]);
            }
            "index" => {
                let items: Vec<Value> = self
                    .items
                    .iter()
                    .map(|(id, (_, b))| json!([id, crate::sync::envelope::record_hash(b)]))
                    .collect();
                a["k"] = "index".into();
                a["items"] = items.into();
            }
            "get" => {
                let items: Vec<Value> = f["ids"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .filter_map(|id| {
                        let (e, body) = self.items.get(id.as_str()?)?;
                        Some(json!({"id":id,"e":e,"body":body}))
                    })
                    .collect();
                a["k"] = "items".into();
                a["items"] = items.into();
            }
            "put" => {
                let body = f["body"].as_str().unwrap().to_string();
                a["hash"] = crate::sync::envelope::record_hash(&body).into();
                let id = f["id"].as_str().unwrap().to_string();
                self.items.insert(id, (f["e"].as_u64().unwrap(), body));
            }
            "end" => self.ended.push(self.space.clone()),
            "grant" | "ungrant" => {}
            "props" => {
                a["k"] = "props".into();
                a["items"] = json!([]);
            }
            _ => unreachable!(),
        }
        a.to_string()
    }
}

struct Pc {
    dir: tempfile::TempDir,
    library: Mutex<Library>,
    c: Control,
    now: u64,
}

impl Pc {
    fn new(memos: &[&str]) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let library = Mutex::new(Library::load(dir.path().join("library.json")));
        for text in memos {
            let put: PutItem = serde_json::from_value(json!({
                "id": uuid::Uuid::new_v4().to_string(), "kind": "memo", "text": text,
            }))
            .unwrap();
            library.lock().put(put, 1_000).unwrap();
        }
        let c = Self::control(dir.path(), &library);
        Pc {
            dir,
            library,
            c,
            now: 1_000_000,
        }
    }

    fn control(dir: &Path, library: &Mutex<Library>) -> Control {
        let secrets = Arc::new(SecretStore::new(dir));
        Control::new(secrets, dir.join("sync.json"), library)
    }

    fn restart(&mut self) {
        self.c = Self::control(self.dir.path(), &self.library);
    }

    fn connect(&mut self) {
        let link = Link {
            origin: "https://sync.test".into(),
            nonce: "n".into(),
            server_sync: true,
            desktop_id: "11111111-1111-4111-8111-111111111111".into(),
        };
        self.c.connected(link, &self.library, self.now);
    }

    fn run(&mut self, server: &mut Server) {
        for _ in 0..100 {
            self.now += 500;
            for f in self.c.poll(&self.library, self.now) {
                let a = server.answer(&f);
                self.c.frame(&a, &self.library, self.now);
            }
        }
    }

    fn secret(&self) -> Option<String> {
        SecretStore::new(self.dir.path())
            .get_checked(SECRET_ID, FIELD)
            .unwrap()
    }

    fn memos(&self) -> usize {
        self.library.lock().snapshot().items.len()
    }

    fn state(&self) -> SyncStatus {
        self.c.status(true, &self.library, self.now)
    }
}

fn started(server: &mut Server, memos: &[&str]) -> Pc {
    let mut pc = Pc::new(memos);
    pc.connect();
    pc.c.start(&pc.library, pc.now).unwrap();
    pc.run(server);
    assert_eq!((pc.state().phase, pc.state().state), (Phase::On, "on"));
    pc
}

#[test]
fn a_start_stores_the_key_before_the_first_upload_leaves() {
    let mut server = Server::default();
    let mut pc = Pc::new(&["one"]);
    assert_eq!(pc.c.start(&pc.library, pc.now), Err("offline"));
    pc.connect();
    pc.c.start(&pc.library, pc.now).unwrap();
    assert_eq!(pc.c.show_code(), Err("not_ready"));
    for _ in 0..20 {
        pc.now += 500;
        for f in pc.c.poll(&pc.library, pc.now) {
            if f.contains("\"put\"") {
                assert!(pc.secret().is_some());
            }
            let a = server.answer(&f);
            pc.c.frame(&a, &pc.library, pc.now);
        }
    }
    assert_eq!(server.items.len(), 1);
    let code = pc.c.show_code().unwrap();
    assert_eq!(
        Some(SpaceKey::from_code(&code).unwrap().secret()),
        pc.secret()
    );
    // Nothing secret in what the page or the disk gets.
    let told = serde_json::to_string(&pc.state()).unwrap();
    let file = std::fs::read_to_string(pc.dir.path().join("sync.json")).unwrap();
    for hidden in [&code, &pc.secret().unwrap()] {
        assert!(!told.contains(hidden.as_str()) && !file.contains(hidden.as_str()));
    }
}

#[test]
fn a_join_copies_the_library_aside_and_survives_a_lost_key() {
    let mut server = Server::default();
    let first = started(&mut server, &["shared", "only first"]);
    let code = first.c.show_code().unwrap();
    let mut second = Pc::new(&["shared", "only second"]);
    second.connect();
    assert_eq!(second.c.join("nope", &second.library, 0), Err("bad_code"));
    second.c.join(&code, &second.library, second.now).unwrap();
    second.run(&mut server);
    let preview = second.state().preview.unwrap();
    assert_eq!(
        (preview.memos, preview.merged, preview.fresh),
        (3, 1, false)
    );
    assert_eq!((second.secret(), second.memos()), (None, 2));
    second.c.join_confirm(&second.library, second.now).unwrap();
    assert!(second.secret().is_some());
    assert!(second.dir.path().join("library.before-sync.json").exists());
    // As if the key had not reached the disk: joining again adds nothing.
    SecretStore::new(second.dir.path())
        .set_checked(SECRET_ID, FIELD, "")
        .unwrap();
    second.restart();
    second.connect();
    second.c.join(&code, &second.library, second.now).unwrap();
    second.run(&mut server);
    assert_eq!(second.state().preview.unwrap().memos, 3);
}

#[test]
fn replacing_swaps_the_key_and_finishes_after_a_restart() {
    let mut server = Server::default();
    let mut other = Pc::new(&[]);
    let mut pc = started(&mut server, &["kept"]);
    let old = pc.secret();
    other.connect();
    other
        .c
        .join(&pc.c.show_code().unwrap(), &other.library, 0)
        .unwrap();
    other.run(&mut server);
    other.c.join_confirm(&other.library, other.now).unwrap();
    // `end` is sent and answered by the server, but the answer is lost.
    pc.c.replace(&pc.library, pc.now).unwrap();
    assert_eq!(pc.c.show_code(), Err("not_ready"));
    for f in pc.c.poll(&pc.library, pc.now + 500) {
        server.answer(&f);
    }
    assert_eq!((server.ended.len(), pc.secret()), (1, old.clone()));
    pc.restart();
    pc.connect();
    pc.run(&mut server);
    assert_ne!(pc.secret(), old);
    assert!(pc.secret().is_some() && !pc.state().replacing);
    assert_eq!((pc.state().state, server.items.len()), ("on", 1));
    // The other PC is out, and keeps what it has.
    other.connect();
    other.run(&mut server);
    assert_eq!((other.state().state, other.secret()), ("ended", None));
    assert_eq!(other.memos(), 1);
    other.restart();
    assert_eq!(other.state().state, "ended");
}

#[test]
fn an_unreadable_secret_store_is_never_written_over() {
    let mut pc = Pc::new(&[]);
    let file = pc.dir.path().join("secrets.json");
    std::fs::write(&file, b"garbage").unwrap();
    pc.restart();
    pc.connect();
    assert_eq!(pc.state().code, Some("secret_store"));
    assert_eq!(pc.c.start(&pc.library, pc.now), Err("secret_store"));
    assert_eq!(pc.c.stop(&pc.library), Err("secret_store"));
    assert_eq!(std::fs::read(&file).unwrap(), b"garbage");
}

#[test]
fn a_space_with_records_this_pc_cannot_read_is_not_ended() {
    let mut server = Server::default();
    let mut pc = started(&mut server, &["mine"]);
    let foreign = (1, "AAAA".to_string());
    server
        .items
        .insert(uuid::Uuid::new_v4().to_string(), foreign);
    pc.restart();
    pc.connect();
    pc.run(&mut server);
    assert_eq!((pc.state().state, pc.state().unverifiable), ("on", 1));
    assert_eq!(pc.c.replace(&pc.library, pc.now), Err("unread"));
}

#[test]
fn a_key_left_over_from_an_ended_space_does_not_block_a_new_start() {
    let mut pc = Pc::new(&[]);
    pc.connect();
    pc.c.saved.ended = true;
    assert!(pc.c.store(&SpaceKey::generate().secret()));
    assert_eq!(pc.c.start(&pc.library, pc.now), Ok(()));
}

#[test]
fn a_panic_stops_sync_until_the_next_connection() {
    let mut server = Server::default();
    let mut pc = started(&mut server, &[]);
    let out = pc.c.guarded(&pc.library, |_| panic!("boom"));
    assert_eq!(out, None::<()>);
    assert_eq!(
        (pc.state().state, pc.state().code),
        ("paused", Some("crashed"))
    );
    assert!(pc.c.poll(&pc.library, pc.now + 500).is_empty());
    pc.connect();
    pc.run(&mut server);
    assert_eq!(pc.state().state, "on");
}

#[test]
fn a_stop_takes_the_phones_grants_back_first() {
    let mut server = Server::default();
    let mut pc = started(&mut server, &[]);
    pc.c.devices(vec![Device {
        id: "99999999-9999-4999-8999-999999999999".into(),
        name: "Pixel".into(),
        pubkey: String::new(),
        added_ms: 5,
        prompt: true,
        link: Some(crate::remote::keys::LinkKey::from_bytes([3; 32])),
    }]);
    pc.run(&mut server);
    assert!(server.log.iter().any(|k| k == "grant"));
    server.log.clear();
    assert!(pc.c.begin_stop());
    assert!(!pc.c.phones_left());
    pc.run(&mut server);
    assert!(pc.c.phones_left());
    assert_eq!(server.log, ["props", "ungrant"], "and no new grant");
    pc.c.stop(&pc.library).unwrap();
    // Offline there is no one to ask.
    let mut pc = started(&mut server, &[]);
    pc.c.disconnected(&pc.library, pc.now);
    assert!(!pc.c.begin_stop() && pc.c.phones_left());
}
