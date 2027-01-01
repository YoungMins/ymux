use super::*;

#[test]
fn the_ledger_outlives_the_app_and_an_unreadable_one_assumes_a_removal() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("sync-phones.json");
    let device = |prompt| Device {
        id: "d".into(),
        name: "Pixel".into(),
        pubkey: String::new(),
        added_ms: 1,
        prompt,
        link: None,
    };
    let mut p = Phones::load(path.clone());
    p.set_space("one");
    // A grant that cannot be noted is not sent.
    p.failing = true;
    assert!(!p.granting("d|1", 1));
    assert!(!p.any_granted());
    p.failing = false;
    assert!(p.granting("d|1", 1));

    let mut p = Phones::load(path.clone());
    assert!(p.holds_writes(), "who is paired is not known yet");
    p.set_devices(Vec::new());
    assert!(!p.holds_writes());
    assert_eq!((p.revoked(), p.epoch(1)), (vec![("d|1".into(), 1)], 2));
    // Re-paired under the same id: the old pairing is still revoked.
    p.set_devices(vec![Device {
        added_ms: 2,
        ..device(true)
    }]);
    assert_eq!(p.epoch(1), 2);
    assert!(!p.must_ungrant("d|1"));
    p.set_space("two");
    assert_eq!((p.revoked(), p.epoch(1)), (Vec::new(), 1));

    std::fs::write(&path, b"not json").unwrap();
    let mut p = Phones::load(path.clone());
    p.set_devices(vec![device(false)]);
    p.recover(3);
    assert_eq!(p.epoch(3), 4);
    assert_eq!(p.revoked(), vec![("d|1".to_string(), 3)]);
    assert!(Phones::load(path).any_granted(), "written over");
}

#[test]
fn a_dropped_handled_id_cannot_be_replayed() {
    let mut h = Handled::default();
    let now = KEEP_MS * 2;
    for n in 0..=PER_DEVICE as u64 {
        h.record("d", &n.to_string(), Code::Ok, now + n, now + n);
    }
    assert_eq!(h.code("d", "0"), None);
    assert!(h.too_old("d", now, now + 1_000), "the dropped one");
    assert!(!h.too_old("d", now + 1_000, now + 1_000));
    assert!(!h.too_old("other", now, now + 1_000));
    assert!(h.too_old("other", now - KEEP_MS - 1, now));
    // A clock a year ahead: the id lasts as long as its time would pass.
    h.record("e", "x", Code::Ok, now * 3, now);
    h.record("e", "y", Code::Ok, now, now + KEEP_MS + 1);
    assert_eq!(h.code("e", "x"), Some(Code::Ok));
}

#[test]
fn a_conflict_copy_needs_room_too() {
    let memo = |id: String, text: &str| Record {
        id,
        kind: "memo".into(),
        label: String::new(),
        text: text.into(),
        batch: false,
        color: String::new(),
        pos: 0.0,
        pos_ms: 0,
        updated_ms: 10,
        deleted: false,
        sync: None,
        extra: Map::new(),
    };
    let mut items: Vec<Record> = (0..MAX_MEMOS).map(|n| memo(n.to_string(), "t")).collect();
    let before = items.clone();
    // Newer or older than the PC's, either version would add a copy.
    for at_ms in [20, 5] {
        let p = Proposal {
            id: "0".into(),
            kind: "memo".into(),
            remove: false,
            label: String::new(),
            text: "phone".into(),
            batch: false,
            color: String::new(),
            at_ms,
            bases: Vec::new(),
        };
        assert_eq!(apply(&mut items, &p, "x", 100, |_| true), Code::Full);
        assert!(items == before);
    }
}
