//! Which models and effort levels an agent CLI offers, and which one a pane's
//! agent runs now (chat view, `agent_chat_models`; the JSON is `ModelState` of
//! `src/chat/host.ts`). Ids and efforts are typed into a terminal, so only
//! strictly shaped ones are kept. Nothing here writes a CLI's file, and nothing
//! read from one is logged.

use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::mpsc;
use std::time::{Duration, Instant};

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::agent_sessions::AgentKind;
use crate::remote::clip::is_format_char;

/// Effort levels in rising order (also the suffixes of agy's model ids).
const LEVELS: [&str; 6] = ["none", "low", "medium", "high", "xhigh", "max"];
const CLAUDE_FAMILIES: [(&str, &str); 4] = [
    ("fable", "Fable"),
    ("opus", "Opus"),
    ("sonnet", "Sonnet"),
    ("haiku", "Haiku"),
];
const LABEL_CHARS: usize = 60;
/// Codex's `models_cache.json` carries each model's instructions (600 KiB+).
const FILE_MAX: u64 = 8 * 1024 * 1024;
const TAIL_FIRST: u64 = 64 * 1024;
const TAIL_MAX: u64 = 8 * 1024 * 1024;
const OUTPUT_MAX: usize = 64 * 1024;
const RUN_TIMEOUT: Duration = Duration::from_secs(20);
const POLL: Duration = Duration::from_millis(20);
/// How long the output may still arrive after the program has exited.
const DRAIN: Duration = Duration::from_millis(500);
const OK_TTL: Duration = Duration::from_secs(600);
const FAIL_TTL: Duration = Duration::from_secs(30);

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ChatModel {
    pub id: String,
    pub label: String,
    pub efforts: Vec<String>,
    pub default_effort: String,
    /// An earlier version of a family (Claude): listed apart.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub older: bool,
}

#[derive(Debug, PartialEq, Eq, Serialize)]
pub struct Current {
    pub id: String,
    pub label: String,
    pub effort: String,
    pub source: &'static str,
}

#[derive(Debug, Serialize)]
pub struct ModelState {
    pub agent: &'static str,
    pub models: Vec<ChatModel>,
    pub current: Option<Current>,
    pub turn: String,
}

/// The newest model record of a transcript.
#[derive(Debug, PartialEq, Eq)]
pub struct Found {
    pub model: String,
    pub effort: String,
    /// Byte offset of its line.
    pub offset: u64,
}

/// A [`Found`] tied to its conversation.
#[derive(Debug)]
pub struct Turn {
    pub model: String,
    pub effort: String,
    pub turn: String,
}

pub fn agent_kind(agent: &str) -> Option<AgentKind> {
    [AgentKind::Claude, AgentKind::Codex, AgentKind::Agy]
        .into_iter()
        .find(|k| k.as_str() == agent)
}

// ------------------------------------------------------------------ shapes

pub(crate) fn valid_id(s: &str) -> bool {
    s.len() <= 80
        && s.starts_with(|c: char| c.is_ascii_alphanumeric())
        && s.chars()
            .all(|c| c.is_ascii_alphanumeric() || "._-[]".contains(c))
}

pub(crate) fn valid_effort(s: &str) -> bool {
    (1..=16).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_lowercase())
}

fn effort_or_empty(s: Option<&str>) -> String {
    s.filter(|e| valid_effort(e))
        .unwrap_or_default()
        .to_string()
}

fn clean_label(label: &str, id: &str) -> String {
    let s: String = label
        .chars()
        .filter(|c| !c.is_control() && !is_format_char(*c))
        .collect();
    let s: String = s.trim().chars().take(LABEL_CHARS).collect();
    if s.is_empty() {
        id.to_string()
    } else {
        s
    }
}

// ------------------------------------------------------------------ lists

/// A model's version, `[5, 6]` for `claude-opus-5-6`; empty when the id has
/// none. An 8-digit part is the release date.
fn claude_version(model: &str) -> Vec<u32> {
    model
        .split('[')
        .next()
        .unwrap_or_default()
        .split('-')
        .filter(|t| t.len() < 8 && !t.is_empty() && t.bytes().all(|b| b.is_ascii_digit()))
        .filter_map(|t| t.parse().ok())
        .collect()
}

/// The newest version of each family, when the account's file names none.
const CLAUDE_TABLE: [&str; 4] = [
    "claude-fable-5-2",
    "claude-opus-5-6",
    "claude-sonnet-5-6",
    "claude-haiku-5-5",
];

/// (levels, default) of a family's version, per Claude Code's model docs. No
/// version: the newest.
fn claude_efforts(family: &str, version: &[u32]) -> (Vec<String>, &'static str) {
    let at_least = |v: &[u32]| version.is_empty() || version >= v;
    let all = match family {
        "fable" => true,
        "opus" => at_least(&[4, 7]),
        "sonnet" => at_least(&[5]),
        _ => at_least(&[5, 5]),
    };
    let older = matches!(family, "opus" | "sonnet") && version == [4, 6];
    let levels: &[&str] = if all {
        &LEVELS[1..]
    } else if older {
        &["low", "medium", "high", "max"]
    } else {
        &[]
    };
    let medium_from: &[u32] = if family == "fable" { &[5, 2] } else { &[5, 5] };
    let default = if levels.is_empty() {
        ""
    } else if at_least(medium_from) {
        "medium"
    } else if family == "opus" && version == [4, 7] {
        "xhigh"
    } else {
        "high"
    };
    (levels.iter().map(|e| e.to_string()).collect(), default)
}

fn claude_model(id: &str, label: String, family: &str, version: &[u32], older: bool) -> ChatModel {
    let (efforts, default) = claude_efforts(family, version);
    ChatModel {
        id: id.to_string(),
        label,
        efforts,
        default_effort: default.to_string(),
        older,
    }
}

/// Claude Code has no list command: the models this account has seen (the keys
/// of `additionalModelCostsCache` in its `.claude.json`), else a built-in
/// table. The newest version of a family goes by its alias, as `/model` takes
/// it; `ANTHROPIC_DEFAULT_<FAMILY>_MODEL` in the settings says what that is.
pub fn claude_models(account: Option<&str>, settings: Option<&str>) -> Vec<ChatModel> {
    #[derive(Deserialize)]
    struct Account {
        #[serde(rename = "additionalModelCostsCache", default)]
        costs: std::collections::BTreeMap<String, serde::de::IgnoredAny>,
    }
    let seen = account
        .and_then(|t| serde_json::from_str::<Account>(t).ok())
        .map(|a| a.costs)
        .unwrap_or_default();
    let env = settings
        .and_then(|t| serde_json::from_str::<Value>(t).ok())
        .unwrap_or_default();
    let mut newest = Vec::new();
    let mut older = Vec::new();
    for ((family, name), known) in CLAUDE_FAMILIES.into_iter().zip(CLAUDE_TABLE) {
        // (version, id); of one version the shortest id, the undated one.
        let mut all: Vec<(Vec<u32>, &str)> = seen
            .keys()
            .map(String::as_str)
            .filter(|id| valid_id(id) && claude_family(id).is_some_and(|(f, _)| f == family))
            .map(|id| (claude_version(id), id))
            .filter(|(v, _)| !v.is_empty())
            .collect();
        // The built-in one counts too: the alias starts the newest there is,
        // whatever this account has used.
        all.push((claude_version(known), known));
        all.sort_by(|a, b| b.0.cmp(&a.0).then(a.1.len().cmp(&b.1.len())));
        all.dedup_by(|b, a| a.0 == b.0);
        let var = format!("ANTHROPIC_DEFAULT_{}_MODEL", family.to_ascii_uppercase());
        let alias = env["env"][&var]
            .as_str()
            .filter(|m| valid_id(m))
            .unwrap_or(all[0].1);
        let version = claude_version(alias);
        let label = if claude_family(alias).is_some() {
            claude_label(alias)
        } else {
            clean_label(alias, name)
        };
        newest.push(claude_model(family, label, family, &version, false));
        older.extend(
            all.iter()
                .filter(|(v, _)| *v != version)
                .map(|(v, id)| claude_model(id, claude_label(id), family, v, true)),
        );
    }
    newest.extend(older);
    newest
}

/// `<CODEX_HOME>/models_cache.json`: the listed models, in file order.
pub fn parse_codex_cache(text: &str) -> Vec<ChatModel> {
    let Ok(v) = serde_json::from_str::<Value>(text) else {
        return Vec::new();
    };
    let Some(models) = v["models"].as_array() else {
        return Vec::new();
    };
    models
        .iter()
        .filter(|m| m["visibility"] == "list")
        .filter_map(|m| {
            let id = m["slug"].as_str().filter(|s| valid_id(s))?;
            let efforts: Vec<String> = m["supported_reasoning_levels"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|l| l["effort"].as_str())
                .filter(|e| valid_effort(e))
                .map(str::to_string)
                .collect();
            let default_effort = m["default_reasoning_level"]
                .as_str()
                .filter(|d| efforts.iter().any(|e| e == d))
                .unwrap_or_default()
                .to_string();
            Some(ChatModel {
                id: id.to_string(),
                label: clean_label(m["display_name"].as_str().unwrap_or_default(), id),
                efforts,
                default_effort,
                older: false,
            })
        })
        .collect()
}

/// `Name (Level)` -> (`Name`, `level`) for a known level.
fn split_label(label: &str) -> Option<(&str, &'static str)> {
    let (name, level) = label.strip_suffix(')')?.rsplit_once('(')?;
    let level = LEVELS.iter().find(|l| level.eq_ignore_ascii_case(l))?;
    Some((name.trim_end(), level))
}

/// `agy models`: `<id>\t<label>` lines. Ids that differ only in a level suffix
/// which the label also names are one model with several efforts.
pub fn parse_agy_models(stdout: &str) -> Vec<ChatModel> {
    let mut out: Vec<ChatModel> = Vec::new();
    for line in stdout.lines() {
        let Some((id, label)) = line.split_once('\t') else {
            continue;
        };
        let (id, label) = (id.trim(), label.trim());
        if !valid_id(id) {
            continue;
        }
        let (base, name, level) = split_label(label)
            .and_then(|(name, level)| {
                let base = id.strip_suffix(level)?.strip_suffix('-')?;
                valid_id(base).then_some((base, name, Some(level)))
            })
            .unwrap_or((id, label, None));
        let i = out.iter().position(|m| m.id == base).unwrap_or_else(|| {
            out.push(ChatModel {
                id: base.to_string(),
                label: clean_label(name, base),
                efforts: Vec::new(),
                default_effort: String::new(),
                older: false,
            });
            out.len() - 1
        });
        if let Some(level) = level {
            if !out[i].efforts.iter().any(|e| e == level) {
                out[i].efforts.push(level.to_string());
            }
        }
    }
    for m in &mut out {
        m.efforts
            .sort_by_key(|e| LEVELS.iter().position(|l| l == e));
        m.default_effort = ["high", "medium"]
            .into_iter()
            .find(|d| m.efforts.iter().any(|e| e == d))
            .map(str::to_string)
            .or_else(|| m.efforts.first().cloned())
            .unwrap_or_default();
    }
    out
}

// ------------------------------------------------------------------ current

/// The family of a Claude alias or full id (`opus`, `opus[1m]`,
/// `claude-opus-5-6`), matched on whole `-` tokens.
fn claude_family(model: &str) -> Option<(&'static str, &'static str)> {
    let base = model.split('[').next().unwrap_or_default();
    let full = base.starts_with("claude-");
    CLAUDE_FAMILIES
        .into_iter()
        .find(|(id, _)| base == *id || (full && base.split('-').any(|t| t == *id)))
}

/// `Opus 5.6` for `claude-opus-5-6`; an unknown id is its own label.
fn claude_label(model: &str) -> String {
    let Some((_, name)) = claude_family(model) else {
        return clean_label(model, model);
    };
    let version: Vec<String> = claude_version(model).iter().map(u32::to_string).collect();
    let mut label = name.to_string();
    if !version.is_empty() {
        label = format!("{label} {}", version.join("."));
    }
    if model.ends_with("[1m]") {
        label.push_str(" (1M)");
    }
    label
}

/// The list entry and label of what Claude runs: an alias or the newest
/// version is the family's alias, another version its own entry, anything
/// else itself.
fn claude_current(model: &str, models: &[ChatModel]) -> (ChatModel, String) {
    let base = model.split('[').next().unwrap_or_default();
    let version = claude_version(base);
    let family = claude_family(model).map(|(id, _)| id);
    let listed = models.iter().find(|m| {
        m.id == base
            || family.is_some_and(|f| {
                // The alias entry carries its version in its label.
                let same = |other: &str| claude_version(other) == version;
                if m.older {
                    !version.is_empty()
                        && claude_family(&m.id).is_some_and(|(mf, _)| mf == f)
                        && same(&m.id)
                } else {
                    m.id == f
                        && (version.is_empty()
                            || m.label == claude_label(&format!("claude-{f}-{}", dashed(&version))))
                }
            })
    });
    match listed {
        Some(m) if version.is_empty() => {
            let mut label = m.label.clone();
            if model.ends_with("[1m]") {
                label.push_str(" (1M)");
            }
            (m.clone(), label)
        }
        Some(m) => (m.clone(), claude_label(model)),
        None => {
            let unknown = claude_model(
                model,
                claude_label(model),
                family.unwrap_or_default(),
                &version,
                false,
            );
            // A name of no family has no levels to offer.
            let unknown = match family {
                Some(_) => unknown,
                None => ChatModel {
                    efforts: Vec::new(),
                    default_effort: String::new(),
                    ..unknown
                },
            };
            (unknown, claude_label(model))
        }
    }
}

fn dashed(version: &[u32]) -> String {
    let parts: Vec<String> = version.iter().map(u32::to_string).collect();
    parts.join("-")
}

/// `level` if the model takes it, else the highest it takes below it (what
/// Claude Code does).
fn clamp_effort(level: &str, efforts: &[String]) -> Option<String> {
    let rank = |l: &str| LEVELS.iter().position(|x| *x == l);
    let wanted = rank(level)?;
    efforts
        .iter()
        .rfind(|e| rank(e).is_some_and(|r| r <= wanted))
        .cloned()
}

/// What Claude runs: the transcript's newest word, else the saved settings,
/// else Opus. The effort is filled whenever the model has levels.
fn claude_now(models: &mut Vec<ChatModel>, turn: Option<&Turn>, settings: Option<&str>) -> Current {
    let v: Value = settings
        .and_then(|t| serde_json::from_str(t).ok())
        .unwrap_or_default();
    let said = turn.filter(|t| !t.model.is_empty());
    let saved = v["model"]
        .as_str()
        .filter(|m| valid_id(m) && *m != "default");
    let model = said.map(|t| t.model.as_str()).or(saved).unwrap_or("opus");
    let (entry, label) = claude_current(model, models);
    // A version the account's file does not name still gets its own entry.
    if claude_family(&entry.id).is_some() && !models.iter().any(|m| m.id == entry.id) {
        models.push(ChatModel {
            older: true,
            ..entry.clone()
        });
    }
    let base = model.split('[').next().unwrap_or_default();
    let per_model = v["modelSettings"].as_object().and_then(|all| {
        all.get(model).or_else(|| all.get(base)).or_else(|| {
            // An alias: the key of its family's newest version.
            let (family, _) = claude_family(model).filter(|_| claude_version(model).is_empty())?;
            all.iter()
                .filter(|(k, _)| claude_family(k).is_some_and(|(f, _)| f == family))
                .find(|(k, _)| claude_label(k) == entry.label)
                .map(|(_, v)| v)
        })
    });
    let efforts = &entry.efforts;
    let take = |l: Option<&str>| l.and_then(|l| clamp_effort(l, efforts));
    // The environment outranks every other source; then the conversation.
    let effort = take(v["env"]["CLAUDE_CODE_EFFORT_LEVEL"].as_str())
        .or_else(|| {
            turn.map(|t| t.effort.clone())
                .filter(|e| !e.is_empty() && !efforts.is_empty())
        })
        .or_else(|| take(per_model.and_then(|m| m["effortLevel"].as_str())))
        .or_else(|| take(v["effortLevel"].as_str()))
        .unwrap_or_else(|| entry.default_effort.clone());
    Current {
        id: entry.id,
        label,
        effort,
        source: if said.is_some() {
            "conversation"
        } else {
            "config"
        },
    }
}

/// agy's recorded id (`gemini-4-neon-high`) as (model id, effort).
fn split_agy(raw: &str, models: &[ChatModel]) -> (String, String) {
    if !models.iter().any(|m| m.id == raw) {
        for level in LEVELS {
            let Some(base) = raw.strip_suffix(level).and_then(|b| b.strip_suffix('-')) else {
                continue;
            };
            let listed = models
                .iter()
                .any(|m| m.id == base && m.efforts.iter().any(|e| e == level));
            if valid_id(base) && (listed || models.is_empty()) {
                return (base.to_string(), level.to_string());
            }
        }
    }
    (raw.to_string(), String::new())
}

/// The saved default of a CLI's config file as (model, effort). Only these two
/// values leave the file.
fn config_current(kind: AgentKind, text: &str, models: &[ChatModel]) -> Option<(String, String)> {
    let (model, effort) = match kind {
        // Claude: [`claude_now`].
        AgentKind::Claude => return None,
        AgentKind::Codex => {
            // The parse error is dropped: its text quotes the file.
            let t: toml::Table = toml::from_str(text).ok()?;
            let effort = effort_or_empty(t.get("model_reasoning_effort").and_then(|v| v.as_str()));
            (t.get("model")?.as_str()?.to_string(), effort)
        }
        AgentKind::Agy => {
            // agy saves the label, not the id.
            let v: Value = serde_json::from_str(text).ok()?;
            let label = v["model"].as_str()?;
            match models.iter().find(|m| m.label == label) {
                Some(m) => (m.id.clone(), String::new()),
                None => {
                    let (name, level) = split_label(label)?;
                    let m = models
                        .iter()
                        .find(|m| m.label == name && m.efforts.iter().any(|e| e == level))?;
                    (m.id.clone(), level.to_string())
                }
            }
        }
    };
    valid_id(&model).then_some((model, effort))
}

/// The state from the list, what the transcript says and the text of the
/// CLI's config file.
pub fn assemble(
    kind: AgentKind,
    mut models: Vec<ChatModel>,
    turn: Option<Turn>,
    config: Option<&str>,
) -> ModelState {
    let mark = turn.as_ref().map(|t| t.turn.clone()).unwrap_or_default();
    let current = if kind == AgentKind::Claude {
        Some(claude_now(&mut models, turn.as_ref(), config))
    } else {
        other_now(kind, &models, turn, config)
    };
    ModelState {
        agent: kind.as_str(),
        models,
        current,
        turn: mark,
    }
}

/// Codex and agy: the transcript's newest record, else the saved default.
fn other_now(
    kind: AgentKind,
    models: &[ChatModel],
    turn: Option<Turn>,
    config: Option<&str>,
) -> Option<Current> {
    let saved = config.and_then(|c| config_current(kind, c, models));
    let (model, effort, source) = match turn {
        Some(t) => {
            // A record without an effort: the saved one.
            let effort = match (&saved, t.effort.is_empty()) {
                (Some((m, e)), true) if *m == t.model => e.clone(),
                _ => t.effort,
            };
            (t.model, effort, "conversation")
        }
        None => {
            let (model, effort) = saved?;
            (model, effort, "config")
        }
    };
    let (id, mut effort) = if kind == AgentKind::Agy && effort.is_empty() {
        split_agy(&model, models)
    } else {
        (model, effort)
    };
    let listed = models.iter().find(|m| m.id == id);
    if effort.is_empty() {
        effort = listed.map(|m| m.default_effort.clone()).unwrap_or_default();
    }
    let label = listed.map_or_else(|| clean_label(&id, &id), |m| m.label.clone());
    Some(Current {
        id,
        label,
        effort,
        source,
    })
}

// ------------------------------------------------------------------ transcript

#[derive(Deserialize)]
struct ClaudeLine {
    #[serde(rename = "type")]
    kind: String,
    #[serde(rename = "isSidechain", default)]
    sidechain: bool,
    effort: Option<Value>,
    message: Option<ModelOnly>,
}

#[derive(Deserialize)]
struct ModelOnly {
    model: Option<String>,
}

#[derive(Deserialize)]
struct CodexModel {
    #[serde(rename = "type", default)]
    kind: String,
    model: Option<String>,
    effort: Option<Value>,
    thread_settings: Option<ThreadSettings>,
}

#[derive(Deserialize)]
struct ThreadSettings {
    model: Option<String>,
    reasoning_effort: Option<Value>,
}

#[derive(Deserialize)]
struct CodexLine {
    #[serde(rename = "type")]
    kind: String,
    payload: Option<CodexModel>,
}

#[derive(Deserialize)]
struct AgyLine {
    source: String,
    model: Option<String>,
}

/// (model, effort) when the line is a model record.
pub(crate) fn record(kind: AgentKind, line: &[u8]) -> Option<(String, String)> {
    let needles: &[&[u8]] = match kind {
        AgentKind::Claude => &[b"\"assistant\""],
        AgentKind::Codex => &[b"\"turn_context\"", b"\"thread_settings_applied\""],
        AgentKind::Agy => &[b"\"model\""],
    };
    // Cheap test first: most lines are not model records.
    let has = |n: &[u8]| line.windows(n.len()).any(|w| w == n);
    if !needles.iter().any(|n| has(n)) {
        return None;
    }
    let (model, effort) = match kind {
        AgentKind::Claude => {
            let l: ClaudeLine = serde_json::from_slice(line).ok()?;
            if l.kind != "assistant" || l.sidechain {
                return None;
            }
            (l.message?.model?, l.effort)
        }
        AgentKind::Codex => {
            // A turn's context, or settings applied between turns (`/model`).
            let l: CodexLine = serde_json::from_slice(line).ok()?;
            let p = l.payload?;
            match l.kind.as_str() {
                "turn_context" => (p.model?, p.effort),
                "event_msg" if p.kind == "thread_settings_applied" => {
                    let s = p.thread_settings?;
                    (s.model?, s.reasoning_effort)
                }
                _ => return None,
            }
        }
        AgentKind::Agy => {
            let l: AgyLine = serde_json::from_slice(line).ok()?;
            if l.source != "MODEL" {
                return None;
            }
            (l.model?, None)
        }
    };
    // `<synthetic>` fails the id shape too.
    let effort = effort_or_empty(effort.as_ref().and_then(Value::as_str));
    valid_id(&model).then_some((model, effort))
}

/// The newest model record among the whole lines of the last [`TAIL_MAX`]
/// bytes.
pub fn scan_tail<R: Read + Seek>(file: &mut R, len: u64, kind: AgentKind) -> Option<Found> {
    scan_tail_within(file, len, kind, TAIL_MAX)
}

/// [`scan_tail`] over the last `max` bytes only.
pub(crate) fn scan_tail_within<R: Read + Seek>(
    file: &mut R,
    len: u64,
    kind: AgentKind,
    max: u64,
) -> Option<Found> {
    if kind == AgentKind::Claude {
        return claude_tail(file, len, max);
    }
    lines_back(file, len, max, |line, offset| {
        record(kind, line).map(|(model, effort)| Found {
            model,
            effort,
            offset,
        })
    })
}

/// What a Claude transcript line says about the model or the effort.
enum Said {
    /// An assistant record.
    Record { model: String, effort: String },
    /// The output of `/model`: the name it gave (`""` = not understood).
    Model { model: String, effort: String },
    /// The output of `/effort`; `""` = back to automatic.
    Effort(String),
}

/// The first level named in `text` as a word of its own.
fn level_in(text: &str) -> Option<&'static str> {
    text.split(|c: char| !c.is_ascii_alphabetic())
        .find_map(|w| LEVELS[1..].iter().find(|l| **l == w).copied())
}

/// `Sonnet 5.6`, `Opus 5.5 (1M context) (default)`, `opus` -> a model id.
fn model_of_name(name: &str) -> Option<String> {
    let mut words = name.split([' ', '(']);
    let first = words.next()?.to_ascii_lowercase();
    if first.starts_with("claude-") {
        return valid_id(&first).then_some(first);
    }
    let (family, _) = CLAUDE_FAMILIES.into_iter().find(|(f, _)| *f == first)?;
    let version: Vec<u32> = words
        .next()
        .into_iter()
        .flat_map(|v| v.split('.'))
        .map_while(|p| p.parse().ok())
        .collect();
    let mut id = if version.is_empty() {
        family.to_string()
    } else {
        format!("claude-{family}-{}", dashed(&version))
    };
    if name.contains("(1M") {
        id.push_str("[1m]");
    }
    Some(id)
}

/// The `/model` and `/effort` confirmations, as Claude Code words them.
fn command_output(content: &str) -> Option<Said> {
    let out = content.strip_prefix("<local-command-stdout>")?;
    let out = out.split("</local-command-stdout>").next().unwrap_or(out);
    // Older versions bold the name with terminal codes.
    let out = out.replace("\u{1b}[1m", "`").replace("\u{1b}[22m", "`");
    if let Some(rest) = out.strip_prefix("Set model to ") {
        let (name, after) = match rest.strip_prefix('`') {
            Some(r) => r.split_once('`')?,
            None => (rest.split(" and ").next().unwrap_or(rest), ""),
        };
        let effort = if after.contains("effort") {
            level_in(after).unwrap_or_default()
        } else {
            ""
        };
        return Some(Said::Model {
            model: model_of_name(name).unwrap_or_default(),
            effort: effort.to_string(),
        });
    }
    let rest = ["Set effort level to ", "Effort level set to "]
        .iter()
        .find_map(|p| out.strip_prefix(p))?;
    let word = rest
        .trim_start_matches('`')
        .split(|c: char| !c.is_ascii_alphabetic())
        .next()?;
    if word == "auto" {
        return Some(Said::Effort(String::new()));
    }
    level_in(word).map(|l| Said::Effort(l.to_string()))
}

fn claude_said(line: &[u8]) -> Option<Said> {
    let has = |n: &[u8]| line.windows(n.len()).any(|w| w == n);
    if has(b"<local-command-stdout>") {
        let v: Value = serde_json::from_slice(line).ok()?;
        // A user record or a system one; a tool's output is never a string. A
        // typed (or injected) message that quotes the wording says where it
        // came from, the command's own record does not.
        let typed = ["origin", "promptSource", "permissionMode"]
            .iter()
            .any(|k| v.get(k).is_some())
            || v["isMeta"] == true;
        let content = match v["type"].as_str()? {
            "user" if !typed => Some(&v["message"]["content"]),
            "system" => Some(&v["content"]),
            "user" => return None,
            // An answer that quotes the wording is still an answer.
            _ => None,
        };
        if let Some(content) = content {
            if v["isSidechain"] == true {
                return None;
            }
            return command_output(content.as_str()?);
        }
    }
    record(AgentKind::Claude, line).map(|(model, effort)| Said::Record { model, effort })
}

/// The newest model and effort of a Claude transcript. `/model` and `/effort`
/// after the last answer count; a model of `""` means only the effort is known.
fn claude_tail<R: Read + Seek>(file: &mut R, len: u64, max: u64) -> Option<Found> {
    let mut model: Option<String> = None;
    let mut effort: Option<String> = None;
    let mut newest: Option<u64> = None;
    // Newest line first, up to the word on the model. An effort set before a
    // `/model` belonged to the model left behind. (Lines are seen again when
    // the window grows; the first word kept is still the newest.)
    lines_back(file, len, max, |line, offset| {
        let said = claude_said(line)?;
        newest = newest.max(Some(offset));
        let (m, e) = match said {
            Said::Effort(e) => {
                effort.get_or_insert(e);
                return None;
            }
            Said::Model { model, effort } | Said::Record { model, effort } => (model, effort),
        };
        if !e.is_empty() {
            effort.get_or_insert(e);
        }
        model = Some(m);
        Some(())
    });
    Some(Found {
        model: model.unwrap_or_default(),
        effort: effort.unwrap_or_default(),
        offset: newest?,
    })
}

/// The first `Some` of `f` over the whole lines of the last `max` bytes, the
/// newest first, each with its offset. A small window is read first.
pub(crate) fn lines_back<R: Read + Seek, T>(
    file: &mut R,
    len: u64,
    max: u64,
    mut f: impl FnMut(&[u8], u64) -> Option<T>,
) -> Option<T> {
    let mut window = TAIL_FIRST.min(max);
    loop {
        let start = len.saturating_sub(window);
        // One byte early, to know whether `start` begins a line.
        let from = start.saturating_sub(1);
        file.seek(SeekFrom::Start(from)).ok()?;
        let mut buf = Vec::new();
        file.by_ref().take(len - from).read_to_end(&mut buf).ok()?;
        let first = match start {
            0 => Some(0),
            _ => buf.iter().position(|&b| b == b'\n').map(|i| i + 1),
        };
        // The end of the last terminated line.
        let last = buf.iter().rposition(|&b| b == b'\n');
        if let (Some(first), Some(last)) = (first, last) {
            let mut end = last;
            while end >= first {
                let begin = buf[first..end]
                    .iter()
                    .rposition(|&b| b == b'\n')
                    .map_or(first, |i| first + i + 1);
                if let Some(found) = f(&buf[begin..end], from + begin as u64) {
                    return Some(found);
                }
                if begin == first {
                    break;
                }
                end = begin - 1;
            }
        }
        if start == 0 || window >= max {
            return None;
        }
        window = (window * 8).min(max);
    }
}

// ------------------------------------------------------------------ files

/// A CLI's file in `dir`, when it is a regular file within the size cap. An
/// unknown (empty) or relative directory reads nothing.
pub fn read_file(dir: &str, name: &str) -> Option<String> {
    read_capped(dir, name, FILE_MAX)
}

/// The account's `.claude.json` in `dir` (it grows with every project).
pub fn read_account(dir: &str) -> Option<String> {
    read_capped(dir, ".claude.json", 4 * FILE_MAX)
}

fn read_capped(dir: &str, name: &str, max: u64) -> Option<String> {
    let path = Path::new(dir).join(name);
    if !Path::new(dir).is_absolute() || !std::fs::metadata(&path).ok()?.is_file() {
        return None;
    }
    let mut text = String::new();
    std::fs::File::open(path)
        .ok()?
        .take(max + 1)
        .read_to_string(&mut text)
        .ok()?;
    (text.len() as u64 <= max).then_some(text)
}

// ------------------------------------------------------------------ agy run

/// Processes this app started to ask a CLI something (pid, when it ended): the
/// process scan must not take one for an agent somebody else is running.
static OWN_RUNS: Mutex<Vec<(u32, Option<Instant>)>> = Mutex::new(Vec::new());
/// An ended run is remembered this long, for a scan already under way.
const OWN_RUN_LINGER: Duration = Duration::from_secs(10);

/// Marks `pid` as one of ours for as long as it is held, and a little after.
pub(crate) struct OwnRun(u32);

impl OwnRun {
    pub(crate) fn new(pid: u32) -> Self {
        let mut runs = OWN_RUNS.lock();
        runs.retain(|(_, ended)| ended.map_or(true, |at| at.elapsed() < OWN_RUN_LINGER));
        runs.push((pid, None));
        Self(pid)
    }
}

impl Drop for OwnRun {
    fn drop(&mut self) {
        let mut runs = OWN_RUNS.lock();
        if let Some(r) = runs.iter_mut().find(|r| r.0 == self.0 && r.1.is_none()) {
            r.1 = Some(Instant::now());
        }
    }
}

/// The processes of [`OwnRun`].
pub(crate) fn own_runs() -> Vec<u32> {
    OWN_RUNS
        .lock()
        .iter()
        .filter(|(_, ended)| ended.map_or(true, |at| at.elapsed() < OWN_RUN_LINGER))
        .map(|(pid, _)| *pid)
        .collect()
}

/// The last `agy models` answer. Callers that arrive during a run wait for it
/// and take its result.
struct ModelCache {
    done: Mutex<Option<(Instant, Vec<ChatModel>)>>,
    run: Mutex<()>,
}

impl ModelCache {
    const fn new() -> Self {
        Self {
            done: Mutex::new(None),
            run: Mutex::new(()),
        }
    }

    fn fresh(&self, now: Instant) -> Option<Vec<ChatModel>> {
        let done = self.done.lock();
        let (at, models) = done.as_ref()?;
        let ttl = if models.is_empty() { FAIL_TTL } else { OK_TTL };
        (now.saturating_duration_since(*at) < ttl).then(|| models.clone())
    }

    fn get(
        &self,
        now: impl Fn() -> Instant,
        fetch: impl FnOnce() -> Vec<ChatModel>,
    ) -> Vec<ChatModel> {
        if let Some(m) = self.fresh(now()) {
            return m;
        }
        let _run = self.run.lock();
        if let Some(m) = self.fresh(now()) {
            return m;
        }
        let models = fetch();
        *self.done.lock() = Some((now(), models.clone()));
        models
    }
}

/// agy's models, from `agy models`; empty when it could not be asked. Blocks
/// for up to the run timeout: call it off the async threads.
pub fn agy_models() -> Vec<ChatModel> {
    static CACHE: ModelCache = ModelCache::new();
    CACHE.get(Instant::now, || {
        crate::agent_launch::find_program("agy")
            .and_then(run_models)
            .map(|out| parse_agy_models(&out))
            .unwrap_or_default()
    })
}

fn run_models(program: PathBuf) -> Option<String> {
    run_query(program, &["models"])
}

/// `<program> <args>`: its stdout when it ends well within the deadline and
/// the output cap. No shell string, no stdin, no console window.
pub(crate) fn run_query(program: PathBuf, args: &[&str]) -> Option<String> {
    let mut cmd = Command::new(program);
    cmd.args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    run_capped(cmd, RUN_TIMEOUT, OUTPUT_MAX)
}

/// What a run started, so that all of it can be ended: a `.cmd` shim's real
/// program is its child, which killing the shim leaves running.
#[cfg(windows)]
struct Tree(Option<windows::Win32::Foundation::HANDLE>);

#[cfg(windows)]
impl Tree {
    /// A job holding `child`, and so whatever it starts from now on.
    fn of(child: &std::process::Child) -> Self {
        use std::os::windows::io::AsRawHandle;
        use windows::Win32::Foundation::{CloseHandle, HANDLE};
        use windows::Win32::System::JobObjects::{AssignProcessToJobObject, CreateJobObjectW};
        // SAFETY: no name and no attributes; `child` owns its handle for the
        // whole call, and a job that cannot take it is closed again.
        unsafe {
            let Ok(job) = CreateJobObjectW(None, windows::core::PCWSTR::null()) else {
                return Self(None);
            };
            if AssignProcessToJobObject(job, HANDLE(child.as_raw_handle() as isize)).is_err() {
                let _ = CloseHandle(job);
                return Self(None);
            }
            Self(Some(job))
        }
    }

    fn kill(&self) {
        if let Some(job) = self.0 {
            // SAFETY: `job` is open until `drop`.
            let _ = unsafe { windows::Win32::System::JobObjects::TerminateJobObject(job, 1) };
        }
    }
}

#[cfg(windows)]
impl Drop for Tree {
    fn drop(&mut self) {
        if let Some(job) = self.0 {
            // SAFETY: owned by `self`, closed once.
            let _ = unsafe { windows::Win32::Foundation::CloseHandle(job) };
        }
    }
}

/// The child's own process group (`process_group(0)` at spawn).
#[cfg(unix)]
struct Tree(u32);

#[cfg(unix)]
impl Tree {
    fn of(child: &std::process::Child) -> Self {
        Self(child.id())
    }

    fn kill(&self) {
        if let Ok(group) = libc::pid_t::try_from(self.0) {
            // SAFETY: sends a signal; no memory is involved.
            unsafe { libc::killpg(group, libc::SIGKILL) };
        }
    }
}

fn run_capped(mut cmd: Command, timeout: Duration, cap: usize) -> Option<String> {
    #[cfg(unix)]
    std::os::unix::process::CommandExt::process_group(&mut cmd, 0);
    let mut child = cmd.spawn().ok()?;
    let tree = Tree::of(&child);
    let _own = OwnRun::new(child.id());
    let mut stdout = child.stdout.take()?;
    let (tx, rx) = mpsc::channel();
    // Not joined: a grandchild can hold the pipe open past the child's end.
    std::thread::spawn(move || {
        let mut chunk = [0u8; 4096];
        while let Ok(n) = stdout.read(&mut chunk) {
            if tx.send(chunk[..n].to_vec()).is_err() || n == 0 {
                break;
            }
        }
    });
    let deadline = Instant::now() + timeout;
    let mut out = Vec::new();
    let mut ended: Option<(bool, Instant)> = None;
    // The child's exit is the signal; the pipe then gets a short grace.
    let success = loop {
        match rx.recv_timeout(POLL) {
            Ok(c) if out.len() + c.len() > cap => break false,
            Ok(c) if !c.is_empty() => out.extend_from_slice(&c),
            // EOF (an empty chunk, then the sender is gone).
            Ok(_) | Err(mpsc::RecvTimeoutError::Disconnected) => {
                if let Some((ok, _)) = ended {
                    break ok;
                }
                std::thread::sleep(POLL);
            }
            Err(mpsc::RecvTimeoutError::Timeout) => {}
        }
        match ended {
            Some((ok, until)) if Instant::now() >= until => break ok,
            Some(_) => {}
            None => match child.try_wait() {
                Ok(Some(s)) => ended = Some((s.success(), Instant::now() + DRAIN)),
                Ok(None) if Instant::now() < deadline => {}
                _ => break false,
            },
        }
    };
    // Cut off (time, output) or failed: nothing of it stays.
    // A Unix group is named by the child's pid, which is free for reuse once
    // the child is reaped; the Windows job has no such name.
    if !success && (cfg!(windows) || ended.is_none()) {
        tree.kill();
    }
    if ended.is_none() {
        let _ = child.kill();
        let _ = child.wait();
    }
    success.then(|| String::from_utf8_lossy(&out).into_owned())
}

#[cfg(test)]
#[path = "agent_models_tests.rs"]
mod tests;
