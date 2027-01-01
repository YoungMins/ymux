//! One phone paired with one of the PCs, against the same small server.

use std::sync::Arc;

use super::*;
use crate::library::Prev;
use crate::remote::keys::{b64u, random_bytes, Keypair, LinkKey};
use crate::sync::phones::{grant_aad, proposal_aad, Device, Phones, SharedPhones};

const PHONE: &str = "99999999-9999-4999-8999-999999999999";

#[derive(Default)]
pub(super) struct Side {
    /// Device id -> the sealed grant the server holds.
    grants: BTreeMap<String, String>,
    pub(super) proposals: Vec<Value>,
    /// `(eid, code)` of every `take`.
    pub(super) taken: Vec<(String, String)>,
    /// Answer every phone request with this code.
    refuse: Option<&'static str>,
    phone: Option<Phone>,
}

struct Phone {
    pc: usize,
    ledger: SharedPhones,
    key: Keypair,
}

fn device(key: &Keypair, prompt: bool) -> Device {
    Device {
        id: PHONE.into(),
        name: "Pixel".into(),
        pubkey: key.public_b64u(),
        added_ms: 5,
        prompt,
        link: Some(LinkKey::from_bytes([3; 32])),
    }
}

impl World {
    /// A phone that may send prompts, paired with `pc`. Its ledger is held
    /// outside the engine, as the file is.
    pub(super) fn pair_phone(&mut self, pc: usize) {
        let key = Keypair::generate();
        let mut phones = Phones::load(Default::default());
        phones.set_devices(vec![device(&key, true)]);
        let ledger = Arc::new(Mutex::new(phones));
        self.server.phones.phone = Some(Phone { pc, ledger, key });
        self.attach(pc);
    }

    pub(super) fn attach(&mut self, i: usize) {
        if let Some(p) = self.server.phones.phone.as_ref().filter(|p| p.pc == i) {
            self.pcs[i].engine.attach_phones(p.ledger.clone());
        }
    }

    fn paired(&mut self, prompt: Option<bool>) {
        let p = self.server.phones.phone.as_ref().unwrap();
        let (i, devices) = (p.pc, prompt.map(|c| device(&p.key, c)));
        p.ledger.lock().set_devices(devices.into_iter().collect());
        self.pcs[i].engine.phones_changed();
    }

    pub(super) fn phone_answer(&mut self, i: usize, f: &Value) -> Value {
        let re = &f["re"];
        let kind = f["k"].as_str().unwrap();
        if let Some(code) = self.server.phones.refuse {
            return json!({"t":"sync","k":"no","re":re,"code":code});
        }
        let side = &mut self.server.phones;
        match kind {
            "grant" => {
                let id = f["device_id"].as_str().unwrap().to_string();
                let body = f["body"].as_str().unwrap().to_string();
                assert!(body.len() <= 16 * 1024);
                side.grants.insert(id, body);
            }
            "ungrant" => {
                let id = f["device_id"].as_str().unwrap();
                side.grants.remove(id);
                side.proposals.retain(|p| p["device_id"] != id);
            }
            "props" => {
                let items: Vec<&Value> = side.proposals.iter().take(2).collect();
                let more = side.proposals.len() > 2;
                return json!({"t":"sync","k":"props","re":re,"items":items,"more":more});
            }
            "take" => {
                let eid = f["eid"].as_str().unwrap().to_string();
                side.proposals.retain(|p| p["eid"] != eid.as_str());
                let code = f["code"].as_str().unwrap().to_string();
                side.taken.push((eid, code));
            }
            other => panic!("{other} from {i}"),
        }
        json!({"t":"sync","k":"ok","re":re})
    }

    /// The highest epoch the phone has a key for.
    fn granted_epoch(&self) -> Option<u32> {
        let body = self.server.phones.grants.get(PHONE)?;
        let aad = grant_aad(&self.pcs[0].name, PHONE);
        let plain = LinkKey::from_bytes([3; 32]).open(&aad, body).unwrap();
        let grant: Value = serde_json::from_slice(&plain).unwrap();
        assert_eq!(grant["space"], self.keys.space.as_str());
        let keys = grant["keys"].as_array().unwrap();
        assert_eq!(keys[0]["e"], 1);
        keys.last().and_then(|k| k["e"].as_u64()).map(|e| e as u32)
    }

    /// The phone proposes `payload` fields for `id`; returns the `eid`.
    fn propose(&mut self, id: &str, over: Value) -> String {
        let key = &self.server.phones.phone.as_ref().unwrap().key;
        let eid = b64u(&random_bytes(16));
        let mut p = json!({"v":1,"id":id,"kind":"memo","op":"put","label":"","text":"",
            "batch":false,"color":"","at_ms":self.time(0),"bases":[]});
        for (k, v) in over.as_object().unwrap() {
            p[k] = v.clone();
        }
        let aad = proposal_aad(&self.keys.space, PHONE, id, &eid, 1);
        let p = p.to_string();
        let s = key.sign(format!("{aad}|{p}").as_bytes());
        let plain = json!({"p":p,"s":s}).to_string();
        let body = self.key.read_key(1).seal(&aad, plain.as_bytes()).unwrap();
        self.server.phones.proposals.push(json!({
            "device_id": PHONE, "id": id, "eid": eid, "e": 1, "body": body,
        }));
        let pc = self.server.phones.phone.as_ref().unwrap().pc;
        if self.pcs[pc].entered {
            self.pcs[pc]
                .down
                .push_back(r#"{"t":"sync","k":"prop"}"#.into());
        }
        eid
    }

    /// The content hash the phone would name as its base.
    fn base(&self, id: &str) -> Vec<String> {
        let lib = self.pcs[0].lib.lock();
        let r = lib.records().iter().find(|r| r.id == id);
        r.map(content_hash).into_iter().collect()
    }

    /// A new memo or an edit of one the phone can see, one waiting per item.
    pub(super) fn phone_edit(&mut self) {
        let memos: Vec<_> = self.pcs[0].lib.lock().snapshot().items;
        let memos: Vec<_> = memos.into_iter().filter(|x| x.kind == "memo").collect();
        self.serial += 1;
        let text = format!("t{}", self.serial);
        let old = (!memos.is_empty() && self.rng.chance(70))
            .then(|| memos[self.rng.below(memos.len())].clone());
        let id = old.as_ref().map_or_else(
            || format!("00000000-0000-4000-8000-{:012x}", self.serial),
            |o| o.id.clone(),
        );
        if self
            .server
            .phones
            .proposals
            .iter()
            .any(|p| p["id"] == id.as_str())
        {
            return;
        }
        let bases = self.base(&id);
        if let Some(old) = &old {
            self.alive.remove(&old.text);
            self.parked.remove(&old.text);
        }
        self.alive.insert(text.clone(), id.clone());
        if let Some((words, _)) = old.and_then(|_| self.short(0, &id)) {
            let mut r = self.pcs[0]
                .lib
                .lock()
                .records()
                .iter()
                .find(|r| r.id == id)
                .unwrap()
                .clone();
            r.text = text.clone();
            let new = crate::sync::envelope::short_content(&r);
            self.replaced(super::BY_PHONE, &id, words, &[], new);
        }
        self.propose(&id, json!({"text": text, "bases": bases}));
    }

    fn codes(&self) -> Vec<&str> {
        self.server
            .phones
            .taken
            .iter()
            .map(|t| t.1.as_str())
            .collect()
    }

    fn one(&self, i: usize, id: &str) -> Option<crate::library::Item> {
        let items = self.pcs[i].lib.lock().snapshot().items;
        items.into_iter().find(|x| x.id == id)
    }

    fn epochs(&self) -> Vec<(String, u64)> {
        let items = self.server.items.iter().filter(|(k, _)| *k != "space");
        items.map(|(k, v)| (k.clone(), v.0)).collect()
    }
}

/// Two synced PCs, the phone paired with the first.
fn with_phone() -> World {
    let mut w = pair();
    w.pair_phone(0);
    w.settle();
    w
}

#[test]
fn a_phone_gets_keys_and_its_hotkey_waits_for_one_answer_on_any_pc() {
    let mut w = with_phone();
    assert_eq!(w.granted_epoch(), Some(1));
    let hot = |text: &str, bases: Vec<String>| json!({"kind":"hotkey","label":"go","text":text,"bases":bases});
    w.put(0, item(&id(1), "hotkey", "old"));
    w.settle();
    let bases = w.base(&id(1));
    w.propose(&id(1), hot("rm one", bases));
    w.settle();
    assert_eq!(w.codes(), ["ok"]);
    let asked = w.one(1, &id(1)).unwrap();
    let ask = asked.ask.expect("the other PC asks too");
    assert_eq!(
        (ask.from.as_str(), ask.prev.unwrap().text.as_str()),
        ("Pixel", "old")
    );

    // A second change keeps what a PC accepted; an answer to the first text
    // on the other PC does not accept the second.
    w.disconnect(0);
    let seen = Prev {
        label: "go".into(),
        text: "rm one".into(),
        batch: false,
    };
    assert!(w.pcs[1].lib.lock().accept(&id(1), &seen, 0).unwrap());
    let now = w.time(1);
    w.pcs[1].engine.library_changed(now);
    w.drive(1);
    // The phone's second change lands before PC 0 has read the acceptance.
    let now = w.time(0);
    w.pcs[0]
        .lib
        .lock()
        .apply(|items| {
            let r = items.iter_mut().find(|r| r.id == id(1)).unwrap();
            let prev = r.prev();
            r.text = "rm two".into();
            r.updated_ms = now;
            r.set_ask("Pixel", prev);
        })
        .unwrap();
    w.settle();
    w.assert_rest("accepted elsewhere");
    for i in 0..2 {
        let x = w.one(i, &id(1)).unwrap();
        let prev = x.ask.expect("the second text still asks").prev.unwrap();
        assert_eq!((x.text.as_str(), prev.text.as_str()), ("rm two", "rm one"));
    }

    // Accepting what was not shown does nothing; rejecting puts back.
    let stale = Prev {
        text: "rm one".into(),
        ..seen.clone()
    };
    assert!(!w.pcs[0].lib.lock().accept(&id(1), &stale, 0).unwrap());
    let shown = Prev {
        text: "rm two".into(),
        ..seen
    };
    let now = w.time(0);
    assert!(w.pcs[0].lib.lock().reject(&id(1), &shown, now).unwrap());
    w.pcs[0].engine.library_changed(now);
    w.settle();
    w.assert_rest("rejected");
    let x = w.one(1, &id(1)).unwrap();
    assert_eq!((x.text.as_str(), x.ask), ("rm one", None));

    // Rejecting a new one removes it everywhere.
    w.propose(&id(2), hot("new", Vec::new()));
    w.settle();
    let seen = Prev {
        label: "go".into(),
        text: "new".into(),
        batch: false,
    };
    let now = w.time(0);
    assert!(w.pcs[0].lib.lock().reject(&id(2), &seen, now).unwrap());
    w.pcs[0].engine.library_changed(now);
    w.settle();
    assert!(w.one(1, &id(2)).is_none());
}

#[test]
fn a_proposal_is_refused_replayed_or_behind() {
    let mut w = with_phone();
    w.put(0, item(&id(1), "memo", "first"));
    w.settle();
    let stale = w.base(&id(1));
    w.put(0, item(&id(1), "memo", "newer on the PC"));
    w.settle();
    let take = |w: &mut World| {
        w.settle();
        let last = w.server.phones.taken.pop().unwrap();
        assert!(w.server.phones.proposals.is_empty());
        last.1
    };

    // A removal that did not see the newer text.
    w.propose(&id(1), json!({"op":"remove","bases":stale}));
    assert_eq!(take(&mut w), "refused");
    assert_eq!(w.one(0, &id(1)).unwrap().text, "newer on the PC");

    for bad in [
        json!({"kind":"hotkey","text":"x"}),
        json!({"text":"x".repeat(20_001)}),
        json!({"label":"x".repeat(81),"text":"x"}),
        json!({"color":"Red","text":"x"}),
        json!({"at_ms":1,"text":"x"}),
    ] {
        w.propose(&id(1), bad);
        assert_eq!(take(&mut w), "refused");
    }
    // Signed by another key, and sealed for another item.
    let real = std::mem::replace(
        &mut w.server.phones.phone.as_mut().unwrap().key,
        Keypair::generate(),
    );
    w.propose(&id(1), json!({"text":"forged"}));
    assert_eq!(take(&mut w), "refused");
    w.server.phones.phone.as_mut().unwrap().key = real;
    w.propose(&id(1), json!({"text":"moved"}));
    w.server.phones.proposals[0]["id"] = id(9).into();
    assert_eq!(take(&mut w), "refused");
    assert_eq!(w.pcs[0].lib.lock().snapshot().items.len(), 1);

    // A replay gets the first answer and changes nothing.
    let bases = w.base(&id(1));
    w.propose(&id(1), json!({"text":"from the phone","bases":bases}));
    let replay = w.server.phones.proposals[0].clone();
    assert_eq!(take(&mut w), "ok");
    w.put(0, item(&id(1), "memo", "typed after"));
    w.settle();
    w.server.phones.proposals.push(replay);
    w.settle();
    w.paired(Some(true));
    assert_eq!(take(&mut w), "ok");
    assert_eq!(w.memo_texts(0), ["typed after".to_string()].into());

    // The capability is the one held when it is handled.
    w.paired(Some(false));
    w.propose(&id(1), json!({"text":"too late","bases":w.base(&id(1))}));
    w.settle();
    assert_eq!(w.memo_texts(0), ["typed after".to_string()].into());
}

#[test]
fn a_crash_between_the_commit_and_the_take_does_not_double() {
    let mut w = with_phone();
    w.put(0, item(&id(1), "memo", "base"));
    w.settle();
    let bases = w.base(&id(1));
    w.propose(&id(1), json!({"text":"from the phone","bases":bases}));
    // Up to the commit; the `take` never leaves.
    w.receive(0);
    while w.one(0, &id(1)).unwrap().text == "base" {
        w.serve(0);
        w.receive(0);
    }
    w.crash(0);
    assert_eq!(w.server.phones.proposals.len(), 1);
    w.put(0, item(&id(1), "memo", "edited since"));
    w.settle();
    w.assert_rest("crash");
    assert_eq!(w.codes(), ["ok"]);
    assert_eq!(w.memo_texts(1), ["edited since".to_string()].into());
}

#[test]
fn a_removal_raises_the_epoch_before_anything_new_is_written() {
    let mut w = with_phone();
    w.put(0, item(&id(1), "memo", "before"));
    w.settle();
    // Removed while the link is down, then a restart.
    w.disconnect(0);
    w.paired(None);
    w.crash(0);
    w.put(0, item(&id(2), "memo", "after"));
    // The space record's answer is lost, and the app dies again.
    w.connect(0);
    loop {
        let put_space = w.pcs[0]
            .up
            .front()
            .is_some_and(|f| f.contains(r#""id":"space""#) && f.contains(r#""k":"put""#));
        w.serve(0);
        if put_space {
            w.pcs[0].down.clear();
            break;
        }
        w.receive(0);
    }
    w.crash(0);
    w.settle();
    w.assert_rest("removal");
    assert_eq!(w.granted_epoch(), None, "ungranted");
    assert_eq!(w.epochs(), [(id(1), 1), (id(2), 2)]);
    // The other PC has read the record before it writes.
    w.put(1, item(&id(3), "memo", "elsewhere"));
    w.settle();
    assert_eq!(w.epochs()[2], (id(3), 2));

    // Paired again: every epoch from 1 up. Lowered: raised once more.
    w.paired(Some(true));
    w.settle();
    assert_eq!(w.granted_epoch(), Some(2));
    w.paired(Some(false));
    w.settle();
    assert_eq!(w.granted_epoch(), None);
    w.put(0, item(&id(4), "memo", "last"));
    w.settle();
    assert_eq!(w.epochs()[3], (id(4), 3));
}

#[test]
fn two_pcs_raising_at_once_converge_above_both() {
    let mut w = with_phone();
    // The first PC is two removals ahead of the second's ledger.
    let mut other = Phones::load(Default::default());
    let key = Keypair::generate();
    let mut theirs = device(&key, true);
    theirs.id = "88888888-8888-4888-8888-888888888888".into();
    other.set_devices(vec![]);
    assert!(other.granting(&theirs.key(), 1));
    w.disconnect(0);
    w.disconnect(1);
    w.paired(None);
    w.pcs[1].engine.attach_phones(Arc::new(Mutex::new(other)));
    w.connect(0);
    w.connect(1);
    // Both read "no record", then both write.
    for _ in 0..3 {
        for i in 0..2 {
            w.serve(i);
            w.receive(i);
        }
    }
    w.settle();
    w.put(0, item(&id(1), "memo", "a"));
    w.put(1, item(&id(2), "memo", "b"));
    w.settle();
    w.assert_rest("raced");
    assert_eq!(w.epochs(), [(id(1), 2), (id(2), 2)]);
}

#[test]
fn a_server_that_refuses_phones_does_not_stop_the_pcs() {
    for code in ["denied", "bad_request", "storage"] {
        let mut w = pair();
        w.server.phones.refuse = Some(code);
        w.pair_phone(0);
        w.settle();
        w.put(0, item(&id(1), "memo", "still syncs"));
        w.settle();
        w.assert_rest(code);
        assert_eq!(
            w.memo_texts(1),
            ["still syncs".to_string()].into(),
            "{code}"
        );
    }
}

#[test]
fn a_grant_that_overtakes_the_pairing_is_tried_again() {
    let mut w = pair();
    w.server.phones.refuse = Some("denied");
    w.pair_phone(0);
    w.connect(0);
    w.pass(0, 3_000);
    assert_eq!(w.granted_epoch(), None);
    w.server.phones.refuse = None;
    w.pass(0, 10_000);
    w.settle();
    assert_eq!(w.granted_epoch(), Some(1));
}

#[test]
fn a_device_that_may_no_longer_send_changes_nothing() {
    let mut w = with_phone();
    // Lowered while the server's answer with the proposal is on its way.
    w.propose(&id(1), json!({"text":"late"}));
    while !w.pcs[0]
        .up
        .front()
        .is_some_and(|f| f.contains(r#""k":"props""#))
    {
        w.receive(0);
        if w.pcs[0]
            .up
            .front()
            .is_some_and(|f| !f.contains(r#""k":"props""#))
        {
            w.serve(0);
        }
    }
    w.serve(0);
    w.paired(Some(false));
    w.settle();
    assert!(w.one(0, &id(1)).is_none());
    assert!(!w.codes().contains(&"ok"));

    // A device this PC never paired, with a key that signs well.
    w.paired(Some(true));
    w.settle();
    w.propose(&id(2), json!({"text":"stranger"}));
    w.server.phones.proposals[0]["device_id"] = "77777777-7777-4777-8777-777777777777".into();
    w.settle();
    assert!(w.one(0, &id(2)).is_none());
    assert!(!w.codes().contains(&"ok"));
}

#[test]
fn a_phones_text_stays_marked_through_a_conflict() {
    let hot = |text: &str, bases: Vec<String>| json!({"kind":"hotkey","label":"go","text":text,"bases":bases});
    let mine = |w: &World, i: usize| {
        let x = w.one(i, &id(1)).unwrap();
        let prev = x.ask.as_ref().and_then(|a| a.prev.as_ref());
        (
            x.text.clone(),
            x.ask.is_some(),
            prev.map(|p| p.text.clone()),
        )
    };
    let asked = |text: &str, prev: &str| (text.to_string(), true, Some(prev.to_string()));
    // Each case: did the owner type before or after the phone's change.
    for owner_later in [false, true] {
        // The phone's base is behind the PC's text.
        let mut w = with_phone();
        w.put(0, item(&id(1), "hotkey", "old"));
        w.settle();
        let stale = w.base(&id(1));
        w.put(0, item(&id(1), "hotkey", "owner"));
        w.settle();
        let typed = w.one(0, &id(1)).unwrap().updated_ms;
        let at = if owner_later { typed - 1 } else { typed + 1 };
        let mut over = hot("phone", stale);
        over["at_ms"] = at.into();
        w.propose(&id(1), over);
        w.settle();
        w.assert_rest("stale base");
        for i in 0..2 {
            let want = if owner_later {
                ("owner".to_string(), false, None)
            } else {
                asked("phone", "owner")
            };
            assert_eq!(mine(&w, i), want, "stale base {owner_later} pc {i}");
        }

        // The other PC edits while the first holds the phone's text.
        let mut w = with_phone();
        w.put(0, item(&id(1), "hotkey", "old"));
        w.settle();
        w.disconnect(1);
        if !owner_later {
            w.put(1, item(&id(1), "hotkey", "owner"));
            w.pass(0, 10_000);
        }
        w.propose(&id(1), hot("phone", w.base(&id(1))));
        w.settle();
        if owner_later {
            w.pass(1, 10_000);
            w.put(1, item(&id(1), "hotkey", "owner"));
        }
        w.connect(1);
        w.settle();
        w.assert_rest("edited elsewhere");
        for i in 0..2 {
            let got = mine(&w, i);
            assert!(
                got == ("owner".to_string(), false, None) || got == asked("phone", "owner"),
                "{owner_later} pc {i}: {got:?}"
            );
            assert_eq!(got.1, !owner_later, "{owner_later} pc {i}: {got:?}");
        }
    }

    // Renaming an asked one on the PC does not answer it.
    let mut w = with_phone();
    w.propose(&id(1), hot("phone", Vec::new()));
    w.settle();
    let mut renamed = item(&id(1), "hotkey", "phone");
    renamed.label = "renamed".into();
    w.put(0, renamed);
    w.settle();
    for i in 0..2 {
        let x = w.one(i, &id(1)).unwrap();
        assert_eq!((x.label.as_str(), x.ask.is_some()), ("renamed", true));
    }
}

#[test]
fn an_old_copy_or_a_replay_answers_nothing() {
    // Both hold X; one is offline while the other moves on and the phone
    // proposes X again.
    let mut w = with_phone();
    w.put(0, item(&id(1), "hotkey", "X"));
    w.settle();
    let old = w.server.items[&id(1)].clone();
    w.disconnect(1);
    w.put(0, item(&id(1), "hotkey", "Z"));
    w.pass(0, 10_000);
    let bases = w.base(&id(1));
    w.propose(&id(1), json!({"kind":"hotkey","text":"X","bases":bases}));
    w.pass(0, 30_000);
    w.settle();
    w.assert_rest("old copy");
    let asks = |w: &World, i: usize| w.one(i, &id(1)).unwrap().ask.is_some();
    assert!(asks(&w, 0) && asks(&w, 1));
    w.server.items.insert(id(1), old);
    w.settle();
    assert!(asks(&w, 0) && asks(&w, 1), "replayed");

    // A real answer counts everywhere, from a PC whose clock is far behind.
    w.pcs[1].skew = 0;
    w.now += 1_000_000;
    let seen = Prev {
        label: String::new(),
        text: "X".into(),
        batch: false,
    };
    assert!(w.pcs[1].lib.lock().accept(&id(1), &seen, 1).unwrap());
    let now = w.time(1);
    w.pcs[1].engine.library_changed(now);
    w.settle();
    w.assert_rest("accepted");
    assert!(!asks(&w, 0) && !asks(&w, 1));
}

#[test]
fn a_stop_takes_what_is_waiting_before_it_ungrants() {
    for refused in [false, true] {
        let mut w = with_phone();
        w.disconnect(0);
        w.propose(&id(1), json!({"text":"waiting"}));
        w.connect(0);
        w.pcs[0].engine.leave_phones();
        if refused {
            w.server.phones.refuse = Some("storage");
            w.pass(0, 3_000);
            w.server.phones.refuse = None;
        }
        w.pass(0, 40_000);
        assert!(w.pcs[0].engine.phones_left());
        assert_eq!(w.granted_epoch(), None);
        // Unanswered: left with the phone, untaken.
        assert_eq!(w.one(0, &id(1)).is_some(), !refused);
        assert_eq!(w.codes().contains(&"ok"), !refused);
    }
}

#[test]
fn a_wiped_server_gets_the_epoch_back() {
    let mut w = with_phone();
    w.paired(None);
    w.settle();
    w.put(0, item(&id(1), "memo", "a"));
    w.settle();
    assert_eq!(w.epochs(), [(id(1), 2)]);
    w.server.items.clear();
    w.disconnect(0);
    w.disconnect(1);
    w.settle();
    assert_eq!(w.server.items["space"].0, 0);
    assert_eq!(w.epochs(), [(id(1), 2)]);
}
