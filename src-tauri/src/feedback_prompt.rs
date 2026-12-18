//! The one-off "feedback prompt": a small banner that invites the user to
//! rate yMux in the Microsoft Store (Store build) and/or star it on GitHub
//! (every build). Pure: the decision, the state and its file. The Tauri
//! commands are in `commands.rs`.
//!
//! State is backend-owned (not a `Config` field, so a stale page save cannot
//! revert it) in `<config>/feedback_prompt.json`, replaced through
//! `durable::write_atomic`. A file that cannot be read means "do not ask".
//! No network call, no telemetry: the banner only opens a page when clicked.

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::error::{YmuxError, YmuxResult};

/// The Store's review page for yMux. A constant on purpose: the command that
/// opens it takes no argument, so no page can make it open anything else.
pub const STORE_REVIEW_URI: &str = "ms-windows-store://review/?ProductId=9N20Z9NKD2Q1";

/// Distinct local days of use before the first ask.
pub const MIN_DAYS: u32 = 5;
/// Not in the first minutes after launch.
pub const MIN_UPTIME_MS: i64 = 5 * 60 * 1000;
/// "Later" asks again after this long.
pub const LATER_MS: i64 = 30 * 24 * 60 * 60 * 1000;
/// A stored day further ahead of today than this is forgotten.
pub const FUTURE_SLACK_DAYS: i64 = 2;
/// At most this many asks, ever.
pub const MAX_ASKS: u32 = 2;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Variant {
    /// Packaged (Store) build: "Rate in the Store" + "Star on GitHub".
    Store,
    /// Any other build: "Star on GitHub" only.
    Github,
}

impl Variant {
    pub fn as_str(self) -> &'static str {
        match self {
            Variant::Store => "store",
            Variant::Github => "github",
        }
    }
}

pub fn variant_for(packaged: bool) -> Variant {
    if packaged {
        Variant::Store
    } else {
        Variant::Github
    }
}

/// `YMUX_DEV_FEEDBACK_PROMPT` value -> forced variant (debug builds only,
/// the caller checks that).
pub fn dev_override(value: &str) -> Option<Variant> {
    match value.trim() {
        "store" => Some(Variant::Store),
        "github" => Some(Variant::Github),
        _ => None,
    }
}

/// The URI the Store command may open: only in a packaged build.
pub fn store_review_target(packaged: bool) -> YmuxResult<&'static str> {
    if packaged {
        Ok(STORE_REVIEW_URI)
    } else {
        Err(YmuxError::Other(
            "open_store_review: not a Store build".into(),
        ))
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct State {
    /// Distinct local days of use counted so far.
    pub days_used: u32,
    /// The latest local day number counted.
    pub last_day: i64,
    /// Times the banner was shown.
    pub asks: u32,
    /// Wall clock (ms) of the latest ask.
    pub last_ask_ms: i64,
    /// Rate / star clicked, or "Don't ask again": never ask again.
    pub done: bool,
}

impl State {
    /// Count `day` (local day number) as a day of use. Only a day later than
    /// the latest counted one counts. A stored `last_day` more than
    /// `FUTURE_SLACK_DAYS` in the future (a clock that was wrong once) is
    /// treated as unknown: today is stored without counting an extra day. Returns whether the state changed.
    pub fn note_day(&mut self, day: i64) -> bool {
        if self.days_used == 0 || day > self.last_day {
            self.days_used = self.days_used.saturating_add(1);
            self.last_day = day;
            return true;
        }
        // More than two days ahead of today: a wrong clock once. A smaller
        // step back is ignored, so clock flapping cannot add days.
        if self.last_day - day > FUTURE_SLACK_DAYS {
            self.last_day = day;
            return true;
        }
        false
    }

    /// One check of the running app. `visible`: the window is on screen; a
    /// day counts, and a banner may appear, only then. Returns whether to
    /// show the banner now (the ask is recorded here).
    pub fn tick(&mut self, visible: bool, day: i64, now_ms: i64, uptime_ms: i64) -> bool {
        if !visible {
            return false;
        }
        self.note_day(day);
        if self.should_ask(now_ms, uptime_ms) {
            self.record_ask(now_ms);
            return true;
        }
        false
    }
    /// Whether to show the banner now. `uptime_ms` is the time since launch.
    pub fn should_ask(&self, now_ms: i64, uptime_ms: i64) -> bool {
        if self.done || self.asks >= MAX_ASKS || self.days_used < MIN_DAYS {
            return false;
        }
        if uptime_ms < MIN_UPTIME_MS || now_ms <= 0 {
            return false;
        }
        if self.asks == 0 {
            return true;
        }
        // A clock that moved backwards past the last ask waits.
        now_ms >= self.last_ask_ms && now_ms - self.last_ask_ms >= LATER_MS
    }

    pub fn record_ask(&mut self, now_ms: i64) {
        self.asks = self.asks.saturating_add(1);
        self.last_ask_ms = now_ms;
    }
}

pub fn state_path() -> Option<PathBuf> {
    crate::appdirs::config_dir().map(|d| d.join("ymux").join("feedback_prompt.json"))
}

/// A missing file is a fresh state; an unreadable or corrupt one is an error
/// (the caller then does not ask).
pub fn load(path: &Path) -> YmuxResult<State> {
    match std::fs::read(path) {
        Ok(bytes) => serde_json::from_slice(&bytes)
            .map_err(|e| YmuxError::Other(format!("feedback_prompt: {e}"))),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(State::default()),
        Err(e) => Err(YmuxError::Other(format!("feedback_prompt: {e}"))),
    }
}

pub fn save(path: &Path, state: &State) -> YmuxResult<()> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let bytes =
        serde_json::to_vec(state).map_err(|e| YmuxError::Other(format!("feedback_prompt: {e}")))?;
    crate::durable::write_atomic(path, &bytes)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    const DAY: i64 = 24 * 60 * 60 * 1000;
    const T0: i64 = 1_800_000_000_000;
    const LONG: i64 = MIN_UPTIME_MS;

    fn ready() -> State {
        State {
            days_used: MIN_DAYS,
            last_day: 100,
            ..State::default()
        }
    }

    #[test]
    fn needs_five_distinct_days() {
        let mut s = State::default();
        for d in 0..4 {
            s.note_day(100 + d);
            assert!(!s.should_ask(T0, LONG));
        }
        s.note_day(104);
        assert!(s.should_ask(T0, LONG));
    }

    #[test]
    fn same_day_and_backwards_days_do_not_count() {
        let mut s = State::default();
        assert!(s.note_day(100));
        assert!(!s.note_day(100));
        s.note_day(50);
        assert_eq!(s.days_used, 1);
        assert!(s.note_day(101));
        assert_eq!(s.days_used, 2);
    }

    #[test]
    fn a_future_last_day_is_forgotten_without_an_extra_day() {
        let mut s = State {
            days_used: 3,
            last_day: 99_999,
            ..State::default()
        };
        assert!(s.note_day(100));
        assert_eq!((s.days_used, s.last_day), (3, 100));
        assert!(s.note_day(101));
        assert_eq!(s.days_used, 4);
    }

    #[test]
    fn clock_flapping_within_two_days_adds_nothing() {
        let mut s = State::default();
        s.note_day(100);
        s.note_day(101);
        for _ in 0..5 {
            assert!(!s.note_day(100));
            assert!(!s.note_day(99));
            assert!(!s.note_day(101));
        }
        assert_eq!((s.days_used, s.last_day), (2, 101));
        // Exactly two days ahead is still ignored; three is forgotten.
        assert!(!s.note_day(99));
        assert!(s.note_day(98));
        assert_eq!((s.days_used, s.last_day), (2, 98));
    }

    #[test]
    fn a_hidden_window_counts_nothing_and_asks_nothing() {
        let mut s = ready();
        s.days_used = MIN_DAYS - 1;
        assert!(!s.tick(false, 101, T0, LONG));
        assert_eq!(s.days_used, MIN_DAYS - 1);
        assert!(s.tick(true, 101, T0, LONG));
        assert_eq!((s.days_used, s.asks), (MIN_DAYS, 1));
        // Once asked, a further visible check the same moment does not ask again.
        assert!(!s.tick(true, 101, T0, LONG));
    }

    #[test]
    fn days_accumulate_over_a_long_running_app() {
        let mut s = State::default();
        for d in 0..MIN_DAYS as i64 {
            assert!(!s.tick(true, 100 + d, T0, LONG) || d == MIN_DAYS as i64 - 1);
        }
        assert_eq!(s.asks, 1);
    }

    #[test]
    fn not_in_the_first_minutes() {
        let s = ready();
        assert!(!s.should_ask(T0, LONG - 1));
        assert!(s.should_ask(T0, LONG));
    }

    #[test]
    fn later_waits_thirty_days() {
        let mut s = ready();
        s.record_ask(T0);
        assert!(!s.should_ask(T0 + 29 * DAY, LONG));
        assert!(s.should_ask(T0 + 30 * DAY, LONG));
    }

    #[test]
    fn at_most_two_asks() {
        let mut s = ready();
        s.record_ask(T0);
        s.record_ask(T0 + 30 * DAY);
        assert!(!s.should_ask(T0 + 400 * DAY, LONG));
    }

    #[test]
    fn done_never_asks_again() {
        let mut s = ready();
        s.done = true;
        assert!(!s.should_ask(T0, LONG));
    }

    #[test]
    fn clock_backwards_does_not_ask() {
        let mut s = ready();
        s.record_ask(T0);
        assert!(!s.should_ask(T0 - 60 * DAY, LONG));
        assert!(!s.should_ask(0, LONG));
        assert!(!s.should_ask(-5, LONG));
    }

    #[test]
    fn variants() {
        assert_eq!(variant_for(true), Variant::Store);
        assert_eq!(variant_for(false), Variant::Github);
        assert_eq!(Variant::Store.as_str(), "store");
        assert_eq!(dev_override("store"), Some(Variant::Store));
        assert_eq!(dev_override(" github "), Some(Variant::Github));
        assert_eq!(dev_override("1"), None);
    }

    #[test]
    fn store_command_refuses_outside_a_package() {
        assert!(store_review_target(false).is_err());
        assert_eq!(store_review_target(true).unwrap(), STORE_REVIEW_URI);
        assert!(STORE_REVIEW_URI.starts_with("ms-windows-store://review/"));
    }

    #[test]
    fn state_round_trips_and_unreadable_means_error() {
        let dir = std::env::temp_dir().join(format!("ymux-fp-{}", uuid::Uuid::new_v4()));
        let path = dir.join("feedback_prompt.json");
        assert_eq!(load(&path).unwrap(), State::default());
        let mut s = ready();
        s.record_ask(T0);
        save(&path, &s).unwrap();
        assert_eq!(load(&path).unwrap(), s);
        std::fs::write(&path, b"{ not json").unwrap();
        assert!(load(&path).is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
