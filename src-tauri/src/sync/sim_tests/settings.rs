//! Display settings between two engines against the same server.

use std::sync::Arc;

use serde_json::{json, Value};

use super::*;
use crate::sync::engine::SharedSettings;
use crate::sync::settings::{Store, Values};

fn attach(w: &mut World, i: usize, dir: &tempfile::TempDir) -> SharedSettings {
    let path = dir.path().join(format!("{i}.json"));
    let store = Arc::new(Mutex::new(Store::load(path)));
    w.pcs[i].engine.attach_settings(store.clone());
    store
}

/// What the page of `i` does: report its config.
fn report(w: &mut World, i: usize, s: &SharedSettings, values: &[(&str, Value)]) {
    let now = w.time(i);
    let values = values.iter().map(|(k, v)| (k.to_string(), v.clone()));
    s.lock().report(values.collect::<Values>(), now);
    w.pcs[i].engine.settings_changed(now);
}

fn pending(s: &SharedSettings) -> Value {
    json!(s.lock().pending())
}

/// The page of `i` applies what waits.
fn apply(w: &mut World, i: usize, s: &SharedSettings) {
    let waiting = s.lock().pending();
    let waiting: Vec<(&str, Value)> = waiting
        .iter()
        .map(|(k, v)| (k.as_str(), v.clone()))
        .collect();
    report(w, i, s, &waiting);
}

#[test]
fn a_joining_pc_takes_the_spaces_values_and_both_settle() {
    let dir = tempfile::tempdir().unwrap();
    let mut w = World::new(1);
    let a = w.add(Mode::Create, Library::in_memory(), 0);
    let sa = attach(&mut w, a, &dir);
    report(
        &mut w,
        a,
        &sa,
        &[
            ("appearance", json!("light")),
            ("canvas_grid", json!(false)),
        ],
    );
    w.connect(a);
    w.pass(a, 10_000);
    assert!(w.server.items.contains_key("settings"));

    let b = w.add(Mode::Join, Library::in_memory(), 0);
    let sb = attach(&mut w, b, &dir);
    // Its report comes before it has read anything.
    report(
        &mut w,
        b,
        &sb,
        &[
            ("appearance", json!("dark")),
            ("bottom_anchor", json!(true)),
        ],
    );
    w.connect(b);
    w.pass(b, 10_000);
    w.confirm(b);
    w.pass(b, 10_000);
    assert_eq!(
        pending(&sb),
        json!({"appearance": "light", "canvas_grid": false})
    );
    apply(&mut w, b, &sb);
    w.pass(b, 10_000);
    w.pass(a, 10_000);
    assert_eq!(pending(&sa), json!({"bottom_anchor": true}));
    apply(&mut w, a, &sa);

    let puts = w.server.puts;
    for _ in 0..3 {
        w.pass(a, 700_000);
        w.pass(b, 700_000);
    }
    assert_eq!(w.server.puts, puts);

    // An edit made while the upload is out still goes up.
    report(&mut w, a, &sa, &[("appearance", json!("system"))]);
    w.pass_unanswered(a);
    report(&mut w, a, &sa, &[("appearance", json!("dark"))]);
    w.pass(a, 60_000);
    w.pass(b, 700_000);
    assert_eq!(pending(&sb), json!({"appearance": "dark"}));
    assert!(!sa.lock().dirty());
}

#[test]
fn a_refused_settings_record_does_not_hold_memos_back() {
    let dir = tempfile::tempdir().unwrap();
    let mut w = World::new(2);
    let a = w.add(Mode::Create, Library::in_memory(), 0);
    let sa = attach(&mut w, a, &dir);
    report(&mut w, a, &sa, &[("appearance", json!("light"))]);
    w.connect(a);
    w.pass(a, 10_000);
    w.server.damaged.insert("settings".into());
    w.server.items.get_mut("settings").unwrap().1.push('x');
    let hint = json!({"t":"sync","k":"changed","id":"settings","hash":"other"});
    w.pcs[a].down.push_back(hint.to_string());
    w.receive(a);
    w.put(a, item("00000000-0000-4000-8000-000000000001", "memo", "m"));
    w.pass(a, 10_000);
    assert!(w
        .server
        .items
        .contains_key("00000000-0000-4000-8000-000000000001"));
    assert_eq!(w.pcs[a].engine.status(&w.pcs[a].lib).state, State::On);
}
