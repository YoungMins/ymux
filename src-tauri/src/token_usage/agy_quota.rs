//! Antigravity limits and login, both from `agy usage --json`: a network call
//! of a few seconds that creates no conversation. It runs on its own thread,
//! one at a time; a snapshot only ever shows the last answer.
use super::model::{ProviderUsage, Quota};
use crate::agent_scan_disk::parse_rfc3339_secs;
use serde_json::Value;
use std::time::{Duration, Instant};

const REFRESH: Duration = Duration::from_secs(5 * 60);
const MANUAL_REFRESH: Duration = Duration::from_secs(60);
const FAILURE_BACKOFF: Duration = Duration::from_secs(5 * 60);
const GROUP_MAX: usize = 60;

#[derive(Debug)]
pub(super) enum Failure {
    NotInstalled,
    /// No usable answer (offline, timeout, signed out, unknown output).
    NoAnswer,
}

/// The limits in one answer; `None` unless it is a successful one. A group
/// with every bucket off is still success.
pub(super) fn parse_usage(output: &str, now: u64) -> Option<Vec<Quota>> {
    let answer: Value = serde_json::from_str(output.trim()).ok()?;
    if answer.get("status")?.as_str()? != "SUCCESS" {
        return None;
    }
    let groups = answer.pointer("/command/data/groups")?.as_array()?;
    let mut quotas = Vec::new();
    for group in groups {
        let name: String = group
            .get("name")
            .and_then(Value::as_str)
            .unwrap_or("")
            .chars()
            .filter(|c| !c.is_control())
            .take(GROUP_MAX)
            .collect();
        let buckets = group.get("buckets").and_then(Value::as_array);
        for bucket in buckets.into_iter().flatten() {
            if bucket.get("disabled").and_then(Value::as_bool) == Some(true) {
                continue;
            }
            let window_minutes = match bucket.get("window").and_then(Value::as_str) {
                Some("5h") => 300,
                Some("weekly") => 10080,
                _ => continue,
            };
            let Some(left) = bucket
                .get("remaining_fraction")
                .and_then(Value::as_f64)
                .filter(|f| (0.0..=1.0).contains(f))
            else {
                continue;
            };
            quotas.push(Quota {
                window_minutes,
                used_percent: (1.0 - left) * 100.0,
                resets_at: bucket
                    .get("reset_time")
                    .and_then(Value::as_str)
                    .and_then(parse_rfc3339_secs),
                observed_at: now,
                group: name.clone(),
            });
        }
    }
    Some(quotas)
}

#[derive(Clone, Copy, Default, PartialEq, Eq)]
enum Outcome {
    #[default]
    Unasked,
    Answered,
    Failed,
    NotInstalled,
}

#[derive(Default)]
struct State {
    attempted: Option<Instant>,
    running: bool,
    outcome: Outcome,
    quotas: Vec<Quota>,
}

impl State {
    /// Claim a run if one is due: the caller must then [`State::finish`].
    fn start(&mut self, now: Instant, manual: bool) -> bool {
        let interval = match self.outcome {
            Outcome::Failed => FAILURE_BACKOFF,
            _ if manual => MANUAL_REFRESH,
            _ => REFRESH,
        };
        if self.running
            || self
                .attempted
                .is_some_and(|at| now.saturating_duration_since(at) < interval)
        {
            return false;
        }
        self.running = true;
        self.attempted = Some(now);
        true
    }

    fn finish(&mut self, result: Result<Vec<Quota>, Failure>) {
        self.running = false;
        self.outcome = match result {
            Ok(quotas) => {
                self.quotas = quotas;
                Outcome::Answered
            }
            Err(Failure::NoAnswer) => Outcome::Failed,
            Err(Failure::NotInstalled) => {
                self.quotas.clear();
                Outcome::NotInstalled
            }
        };
    }

    /// Put the last answer on the card. `auth_status` is left at what the files
    /// said ("unknown") unless the latest run answered.
    fn apply(&self, card: &mut ProviderUsage) {
        card.quotas = self.quotas.clone();
        match self.outcome {
            Outcome::Answered => card.auth_status = "credentials_present",
            Outcome::Failed => card.warnings.push(if self.quotas.is_empty() {
                "quota_unavailable"
            } else {
                "quota_stale"
            }),
            Outcome::Unasked | Outcome::NotInstalled => {}
        }
    }
}

#[cfg(feature = "desktop")]
static STATE: parking_lot::Mutex<State> = parking_lot::Mutex::new(State {
    attempted: None,
    running: false,
    outcome: Outcome::Unasked,
    quotas: Vec::new(),
});

/// Reports the run's result, a failure if the thread unwinds.
#[cfg(feature = "desktop")]
struct Run(Option<Result<Vec<Quota>, Failure>>);

#[cfg(feature = "desktop")]
impl Drop for Run {
    fn drop(&mut self) {
        STATE
            .lock()
            .finish(self.0.take().unwrap_or(Err(Failure::NoAnswer)));
    }
}

#[cfg(feature = "desktop")]
fn ask() -> Result<Vec<Quota>, Failure> {
    let program = crate::agent_launch::find_program("agy").ok_or(Failure::NotInstalled)?;
    let now = std::time::SystemTime::now()
        .duration_since(std::time::SystemTime::UNIX_EPOCH)
        .map_or(0, |d| d.as_secs());
    crate::agent_models::run_query(program, &["usage", "--json"])
        .and_then(|out| parse_usage(&out, now))
        .ok_or(Failure::NoAnswer)
}

/// Show the last answer and, if it is old, ask again in the background.
#[cfg(feature = "desktop")]
pub(super) fn enrich(snapshot: &mut super::TokenSnapshot, manual: bool) {
    for card in snapshot.providers.iter_mut().filter(|p| p.id == "agy") {
        if !card.dir.is_dir() {
            continue;
        }
        let mut state = STATE.lock();
        if state.start(Instant::now(), manual) {
            let spawned = std::thread::Builder::new()
                .name("ymux-agy-usage".into())
                .spawn(|| {
                    let mut run = Run(None);
                    run.0 = Some(ask());
                });
            if spawned.is_err() {
                state.finish(Err(Failure::NoAnswer));
            }
        }
        state.apply(card);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const ANSWER: &str = r#"{"status":"SUCCESS","command":{"name":"usage","data":{"groups":[
        {"name":"Gemini\u0007 Models","buckets":[
            {"id":"gemini-weekly","window":"weekly","remaining_fraction":0,"reset_time":"2026-01-01T00:00:00Z"},
            {"id":"gemini-5h","window":"5h","disabled":true,"remaining_fraction":0.93}]},
        {"name":"Claude and GPT models","buckets":[
            {"id":"3p-weekly","window":"weekly","remaining_fraction":0.75},
            {"id":"no-fraction","window":"5h"},
            {"id":"over","window":"5h","remaining_fraction":1.5},
            {"id":"odd","window":"daily","remaining_fraction":0.5}]}]}}}"#;

    #[test]
    fn only_applicable_buckets_of_a_successful_answer_count() {
        let got = parse_usage(ANSWER, 42).expect("success");
        let seen: Vec<_> = got
            .iter()
            .map(|q| {
                (
                    q.group.as_str(),
                    q.window_minutes,
                    q.used_percent,
                    q.resets_at,
                )
            })
            .collect();
        assert_eq!(
            seen,
            [
                ("Gemini Models", 10080, 100.0, Some(1_767_225_600)),
                ("Claude and GPT models", 10080, 25.0, None),
            ]
        );
        for bad in [
            "",
            "Please sign in",
            r#"{"status":"ERROR"}"#,
            r#"{"status":"SUCCESS"}"#,
        ] {
            assert!(parse_usage(bad, 42).is_none(), "{bad}");
        }
    }

    fn card() -> ProviderUsage {
        ProviderUsage {
            id: "agy",
            account: String::new(),
            also: Vec::new(),
            auth_status: "unknown",
            five_hour: Default::default(),
            seven_day: Default::default(),
            all_time: Default::default(),
            quotas: Vec::new(),
            files: 0,
            skipped: 0,
            warnings: Vec::new(),
            dir: Default::default(),
            claude_env: None,
        }
    }

    fn shown(state: &State) -> (&'static str, usize, Vec<&'static str>) {
        let mut card = card();
        state.apply(&mut card);
        (card.auth_status, card.quotas.len(), card.warnings)
    }

    #[test]
    fn one_run_at_a_time_with_refresh_and_failure_intervals() {
        let mut state = State::default();
        let t = Instant::now();
        let after = |secs| t + Duration::from_secs(secs);
        assert_eq!(shown(&state), ("unknown", 0, vec![]));
        assert!(state.start(t, false));
        assert!(!state.start(after(1000), true), "already running");
        state.finish(Err(Failure::NoAnswer));
        assert_eq!(shown(&state), ("unknown", 0, vec!["quota_unavailable"]));
        assert!(!state.start(after(299), true), "a failure backs off");
        assert!(state.start(after(300), false));
        state.finish(Ok(parse_usage(ANSWER, 1).unwrap()));
        assert_eq!(shown(&state), ("credentials_present", 2, vec![]));
        assert!(!state.start(after(359), true));
        assert!(!state.start(after(599), false));
        assert!(state.start(after(360), true));
        state.finish(Err(Failure::NoAnswer));
        assert_eq!(shown(&state), ("unknown", 2, vec!["quota_stale"]));
        assert!(state.start(after(660), false));
        state.finish(Err(Failure::NotInstalled));
        assert_eq!(shown(&state), ("unknown", 0, vec![]));
    }
}
