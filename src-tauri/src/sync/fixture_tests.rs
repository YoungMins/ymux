//! The server project's sync fixtures (`remote/fixtures/sync_*.json`, copied
//! verbatim from `yMux-Server/fixtures`).

use parking_lot::Mutex;
use serde_json::Value;

use super::engine::{Engine, Mode, Out};
use super::envelope::{content_hash, open, record_hash, seal, Keys};
use super::keys::{enter_string, space_id, SpaceKey};
use super::phones;
use crate::library::{Library, PutItem};
use crate::remote::keys::{b64u, b64u_decode, verify, Keypair, LinkKey};

fn fixture(text: &str) -> Value {
    serde_json::from_str(text).unwrap()
}

fn str<'a>(v: &'a Value, k: &str) -> &'a str {
    v[k].as_str().unwrap_or_else(|| panic!("{k}"))
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn unhex(s: &str) -> Vec<u8> {
    (0..s.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&s[i..i + 2], 16).unwrap())
        .collect()
}

fn key() -> SpaceKey {
    let v = fixture(include_str!("../remote/fixtures/sync_keys.json"));
    SpaceKey::from_secret(str(&v, "sk")).unwrap()
}

#[test]
fn the_key_derivations_match() {
    let v = fixture(include_str!("../remote/fixtures/sync_keys.json"));
    let key = key();
    assert_eq!(hex(&b64u_decode(&key.secret()).unwrap()), str(&v, "sk_hex"));
    assert_eq!(key.code(), str(&v, "sync_code"));
    assert_eq!(
        SpaceKey::from_code(str(&v, "sync_code_plain")),
        Some(key.clone())
    );
    let write = key.write_key();
    assert_eq!(
        hex(&b64u_decode(&write.secret_b64u()).unwrap()),
        str(&v, "write_0_hex")
    );
    assert_eq!(write.public_b64u(), str(&v, "vk"));
    assert_eq!(space_id(&write.public_b64u()), str(&v, "space"));
    for (e, field) in [(0, "read_0_hex"), (1, "read_1_hex")] {
        let got = b64u_decode(&key.read_key(e).to_b64u()).unwrap();
        assert_eq!(hex(&got), str(&v, field));
    }
}

#[test]
fn the_records_match() {
    let v = fixture(include_str!("../remote/fixtures/sync_item.json"));
    let key = key();
    let keys = Keys::new(key.clone());
    for item in [&v, &v["tombstone"]] {
        let (id, body) = (str(item, "id"), str(item, "body"));
        let write = key.write_key();
        assert!(verify(
            &write.public_b64u(),
            str(item, "signed_string").as_bytes(),
            str(item, "sig")
        ));
        assert_eq!(
            write.sign(str(item, "signed_string").as_bytes()),
            str(item, "sig")
        );
        let sealed = key.read_key(1).seal_with_nonce(
            str(item, "aad"),
            str(item, "plaintext").as_bytes(),
            &unhex(str(item, "nonce_hex")),
        );
        assert_eq!(sealed.as_deref(), Some(body));
        assert_eq!(record_hash(body), str(item, "hash"));
        let got = open(&keys, id, 1, body).expect("opens");
        assert_eq!(content_hash(&got.rec), str(item, "content_hash"));
        // What this build seals reads back the same.
        let again = seal(&keys, 1, &got.rec, "me").unwrap();
        let again = open(&keys, id, 1, &again).expect("opens");
        assert_eq!(again.rec, got.rec);
    }
}

#[test]
fn the_frames_match() {
    let enter = fixture(include_str!("../remote/fixtures/sync_enter.json"));
    let frames = fixture(include_str!("../remote/fixtures/sync_frames.json"));
    let signed = str(&enter, "signed_string");
    let [_, _, space, desktop, origin, nonce] = signed.split('|').collect::<Vec<_>>()[..] else {
        panic!("{signed}");
    };
    assert_eq!(enter_string(space, desktop, origin, nonce), signed);

    let lib = Mutex::new(Library::in_memory());
    let mut engine = Engine::new(key(), desktop, Mode::Resume, &lib);
    let sent = |engine: &mut Engine| {
        engine
            .drain()
            .into_iter()
            .filter_map(|o| match o {
                Out::Send(text) => Some(fixture(&text)),
                _ => None,
            })
            .collect::<Vec<_>>()
    };
    engine.on_connect(origin, nonce, true, 1, &lib);
    assert_eq!(sent(&mut engine), [enter["frame"].clone()]);
    for (answer, next) in [("enter", "index"), ("index", "get")] {
        engine.on_frame(&frames[answer]["answer"].to_string(), 2, &lib);
        assert_eq!(sent(&mut engine), [frames[next]["request"].clone()]);
    }
    engine.on_frame(&frames["get"]["answer"].to_string(), 3, &lib);
    assert_eq!(sent(&mut engine), Vec::<Value>::new());
    assert_eq!(lib.lock().snapshot().items.len(), 1);

    // The hint for what is already here fetches nothing; an upload has the
    // fixture's shape.
    engine.on_frame(&frames["changed"].to_string(), 4, &lib);
    assert_eq!(sent(&mut engine), Vec::<Value>::new());
    let item = PutItem {
        id: "00000000-0000-4000-8000-000000000001".into(),
        kind: "memo".into(),
        label: String::new(),
        text: b64u(b"new"),
        batch: false,
        color: String::new(),
        base: None,
    };
    lib.lock().put(item, 5).unwrap();
    engine.library_changed(5);
    engine.on_tick(2_005, &lib);
    let put = sent(&mut engine).remove(0);
    let shape = |v: &Value| {
        let mut m: Vec<(String, std::mem::Discriminant<Value>)> = v
            .as_object()
            .unwrap()
            .iter()
            .map(|(k, v)| (k.clone(), std::mem::discriminant(v)))
            .collect();
        m.sort_by(|a, b| a.0.cmp(&b.0));
        m
    };
    assert_eq!(shape(&put), shape(&frames["put"]["request"]));

    let pcs = &frames["enter"]["answer"]["pcs"];
    let hint = serde_json::json!({"t": "sync", "k": "pcs", "pcs": pcs});
    let before = engine.status(&lib).pcs;
    engine.on_frame(&hint.to_string(), 6, &lib);
    assert_eq!(engine.status(&lib).pcs, before);
    engine.on_frame(&frames["ended"].to_string(), 6, &lib);
    assert_eq!(engine.drain(), [Out::Ended]);
}

#[test]
fn the_grant_matches() {
    let v = fixture(include_str!("../remote/fixtures/sync_grant.json"));
    let keys = Keys::new(key());
    let want: Value = serde_json::from_str(str(&v, "plaintext")).unwrap();
    let plain = phones::grant_plain(&keys, 1).unwrap();
    assert_eq!(String::from_utf8_lossy(&plain), str(&v, "plaintext"));
    let mut aad = str(&v, "aad").split('|').skip(2);
    let (desktop, device) = (aad.next().unwrap(), aad.next().unwrap());
    assert_eq!(phones::grant_aad(desktop, device), str(&v, "aad"));
    let link = LinkKey::from_bytes(unhex(str(&v, "link_key_hex")).try_into().unwrap());
    let body = link
        .seal_with_nonce(str(&v, "aad"), &plain, &unhex(str(&v, "nonce_hex")))
        .unwrap();
    assert_eq!(body, str(&v, "body"));
    assert_eq!(want["keys"][0]["e"], 1);
}

#[test]
fn the_proposal_opens_and_checks() {
    let v = fixture(include_str!("../remote/fixtures/sync_proposal.json"));
    let keys = Keys::new(key());
    let device_id = str(&v, "aad").split('|').nth(3).unwrap();
    let aad = phones::proposal_aad(&keys.space, device_id, str(&v, "id"), str(&v, "eid"), 1);
    assert_eq!(aad, str(&v, "aad"));
    // The device's key is the fixtures' device key.
    let device = phones::Device {
        id: device_id.into(),
        name: String::new(),
        pubkey: str(
            &fixture(include_str!("../remote/fixtures/keys.json"))["device"],
            "public",
        )
        .into(),
        added_ms: 0,
        prompt: true,
        link: None,
    };
    let header = (str(&v, "id"), str(&v, "eid"), 1, 1);
    let p = phones::open(&keys, &device, header, str(&v, "body")).expect("opens");
    assert_eq!(
        (p.kind.as_str(), p.text.as_str()),
        ("memo", "from the phone")
    );
    assert_eq!(p.bases.len(), 1);
    let other = phones::Device {
        pubkey: Keypair::generate().public_b64u(),
        ..device
    };
    assert!(phones::open(&keys, &other, header, str(&v, "body")).is_none());
}
