use std::cell::Cell;
use std::io::Cursor;

use super::*;

const AGY: &str = "Fetching available models...\r\n\
gemini-4-neon-high\tGemini Neon (High)\r\n\
gemini-4-neon-xhigh\tGemini Neon (XHigh)\n\
gemini-4-neon-low\tGemini Neon (Low)\n\
gemini-4-carbon-medium\tGemini Carbon (Medium)\n\
gemini-4-carbon-low\tGemini Carbon (Low)\n\
gemini-pro-orchestrator-neon\tOrchestrator (Neon)\n\
gemini-pro-orchestrator\tOrchestrator (Carbon)\n\
bad id;rm\tBad (High)\n\
odd-high\tOdd (Low)\n";

fn ids(m: &[ChatModel]) -> Vec<&str> {
    m.iter().map(|m| m.id.as_str()).collect()
}

fn scan(kind: AgentKind, text: &str) -> Option<Found> {
    scan_tail(&mut Cursor::new(text.as_bytes()), text.len() as u64, kind)
}

fn turn(model: &str, effort: &str) -> Option<Turn> {
    Some(Turn {
        model: model.into(),
        effort: effort.into(),
        turn: "c:1".into(),
    })
}

fn current(kind: AgentKind, t: Option<Turn>, config: Option<&str>) -> Option<Current> {
    let models = match kind {
        AgentKind::Claude => claude_models(None, None),
        AgentKind::Codex => Vec::new(),
        AgentKind::Agy => parse_agy_models(AGY),
    };
    assemble(kind, models, t, config).current
}

fn triple(c: Option<Current>) -> (String, String, String) {
    let c = c.expect("current");
    (c.id, c.label, c.effort)
}

fn t(a: &str, b: &str, c: &str) -> (String, String, String) {
    (a.into(), b.into(), c.into())
}

#[test]
fn agy_models_group_by_level_and_keep_orchestrators_apart() {
    let m = parse_agy_models(AGY);
    assert_eq!(
        ids(&m),
        [
            "gemini-4-neon",
            "gemini-4-carbon",
            "gemini-pro-orchestrator-neon",
            "gemini-pro-orchestrator",
            "odd-high",
        ]
    );
    assert_eq!(m[0].label, "Gemini Neon");
    assert_eq!(m[0].efforts, ["low", "high", "xhigh"]);
    assert_eq!(m[0].default_effort, "high");
    assert_eq!(m[1].default_effort, "medium");
    assert_eq!(m[2].label, "Orchestrator (Neon)");
    assert!(m[3].efforts.is_empty() && m[3].default_effort.is_empty());
    // The label names another level than the id: not a level.
    assert_eq!(m[4].label, "Odd (Low)");
}

#[test]
fn codex_cache_keeps_listed_models_and_valid_values() {
    let text = r#"{"models":[
        {"slug":"gpt-b","display_name":"GPT\u202e B","visibility":"list",
         "default_reasoning_level":"low",
         "supported_reasoning_levels":[{"effort":"low"},{"effort":"HI GH"},{"effort":"ultra"}]},
        {"slug":"gpt-hidden","visibility":"hide"},
        {"slug":"gpt x\n","visibility":"list"},
        {"slug":"gpt-a","visibility":"list","default_reasoning_level":"max"}]}"#;
    let m = parse_codex_cache(text);
    assert_eq!(ids(&m), ["gpt-b", "gpt-a"]);
    assert_eq!(m[0].label, "GPT B");
    assert_eq!(m[0].efforts, ["low", "ultra"]);
    assert_eq!(m[0].default_effort, "low");
    assert_eq!(
        (m[1].label.as_str(), m[1].default_effort.as_str()),
        ("gpt-a", "")
    );
    assert!(parse_codex_cache("{").is_empty());
}

#[test]
fn ids_and_efforts_are_strictly_shaped() {
    for ok in ["opus", "opus[1m]", "gpt-6.3_x"] {
        assert!(valid_id(ok), "{ok}");
    }
    for bad in [
        "",
        "-x",
        "a b",
        "a;b",
        "<synthetic>",
        "a\r",
        &"a".repeat(81),
    ] {
        assert!(!valid_id(bad), "{bad:?}");
    }
    assert!(valid_effort("xhigh"));
    for bad in ["", "High", "x1", &"a".repeat(17)] {
        assert!(!valid_effort(bad), "{bad:?}");
    }
}

const ACCOUNT: &str = r#"{"userID":"secret","additionalModelCostsCache":{
    "claude-fable-5-2":{},"claude-fable-5-1":{},"claude-opus-4-5-20251101":{},
    "claude-opus-4-6":{},"claude-opus-4-7":{},"claude-opus-5-5":{},"claude-opus-5-6":{},
    "claude-sonnet-4-6":{},"claude-sonnet-5-6":{},"claude-haiku-4-5-20251001":{},
    "claude-haiku-5-5":{},"claude-other":{},"bad id":{}}}"#;

fn entry<'a>(m: &'a [ChatModel], id: &str) -> &'a ChatModel {
    m.iter().find(|m| m.id == id).expect(id)
}

#[test]
fn claude_models_have_versions_and_their_efforts() {
    let m = claude_models(Some(ACCOUNT), None);
    assert_eq!(
        ids(&m),
        [
            "fable",
            "opus",
            "sonnet",
            "haiku",
            "claude-fable-5-1",
            "claude-opus-5-5",
            "claude-opus-4-7",
            "claude-opus-4-6",
            "claude-opus-4-5-20251101",
            "claude-sonnet-4-6",
            "claude-haiku-4-5-20251001",
        ]
    );
    let got: Vec<_> = m
        .iter()
        .map(|m| {
            (
                m.label.as_str(),
                m.efforts.len(),
                m.default_effort.as_str(),
                m.older,
            )
        })
        .collect();
    assert_eq!(
        got,
        [
            ("Fable 5.2", 5, "medium", false),
            ("Opus 5.6", 5, "medium", false),
            ("Sonnet 5.6", 5, "medium", false),
            ("Haiku 5.5", 5, "medium", false),
            ("Fable 5.1", 5, "high", true),
            ("Opus 5.5", 5, "medium", true),
            ("Opus 4.7", 5, "xhigh", true),
            ("Opus 4.6", 4, "high", true),
            ("Opus 4.5", 0, "", true),
            ("Sonnet 4.6", 4, "high", true),
            ("Haiku 4.5", 0, "", true),
        ]
    );
    let table = claude_models(Some("{}"), None);
    assert_eq!(table.len(), 4);
    assert_eq!(table[1].label, "Opus 5.6");
    // An account that has not used the newest yet: the alias still starts it.
    let old = r#"{"additionalModelCostsCache":{"claude-opus-5-5":{}}}"#;
    let m = claude_models(Some(old), None);
    assert_eq!(entry(&m, "opus").label, "Opus 5.6");
    assert_eq!(entry(&m, "claude-opus-5-5").label, "Opus 5.5");
    // What the alias means can be overridden.
    let env = r#"{"env":{"ANTHROPIC_DEFAULT_OPUS_MODEL":"claude-opus-4-6"}}"#;
    let m = claude_models(Some(ACCOUNT), Some(env));
    assert_eq!(entry(&m, "opus").label, "Opus 4.6");
    assert_eq!(entry(&m, "claude-opus-5-6").label, "Opus 5.6");
}

#[test]
fn claude_current_is_always_known() {
    let m = claude_models(Some(ACCOUNT), None);
    let now = |model: &str, effort: &str, settings: Option<&str>| {
        let said = (!model.is_empty()).then(|| turn(model, effort)).flatten();
        triple(assemble(AgentKind::Claude, m.clone(), said, settings).current)
    };
    for (raw, id, label, effort) in [
        ("claude-opus-5-6", "opus", "Opus 5.6", "medium"),
        ("claude-opus-5-6[1m]", "opus", "Opus 5.6 (1M)", "medium"),
        ("claude-opus-5-5", "claude-opus-5-5", "Opus 5.5", "medium"),
        (
            "claude-haiku-4-5-20251001",
            "claude-haiku-4-5-20251001",
            "Haiku 4.5",
            "",
        ),
        (
            "claude-opus-4-5",
            "claude-opus-4-5-20251101",
            "Opus 4.5",
            "",
        ),
        ("claude-opus-3", "claude-opus-3", "Opus 3", ""),
        ("opus", "opus", "Opus 5.6", "medium"),
        ("opusplan", "opusplan", "opusplan", ""),
        (
            "claude-gemini-4-neon",
            "claude-gemini-4-neon",
            "claude-gemini-4-neon",
            "",
        ),
    ] {
        assert_eq!(now(raw, "", None), t(id, label, effort), "{raw}");
    }
    // A version the list lacks is added to it, as an older one.
    let s = assemble(
        AgentKind::Claude,
        m.clone(),
        turn("claude-opus-3", ""),
        None,
    );
    assert!(entry(&s.models, "claude-opus-3").older);
    assert_eq!(s.models.len(), m.len() + 1);
    // Nothing said anywhere: Opus and its default.
    assert_eq!(now("", "", None), t("opus", "Opus 5.6", "medium"));
    assert_eq!(now("", "", Some("{}")), t("opus", "Opus 5.6", "medium"));
    let settings = |model: &str| {
        format!(
            r#"{{"model":"{model}","effortLevel":"xhigh","modelSettings":{{
                "claude-opus-5-6":{{"effortLevel":"low"}}}}}}"#
        )
    };
    let saved = |model: &str| now("", "", Some(&settings(model)));
    assert_eq!(saved("opus"), t("opus", "Opus 5.6", "low"));
    assert_eq!(saved("sonnet"), t("sonnet", "Sonnet 5.6", "xhigh"));
    // A level the model lacks falls to the next one below.
    assert_eq!(
        saved("claude-opus-4-6"),
        t("claude-opus-4-6", "Opus 4.6", "high")
    );
    // The conversation outranks the settings, the environment both.
    assert_eq!(
        now("claude-opus-5-6", "max", Some(&settings("opus"))).2,
        "max"
    );
    let env = r#"{"env":{"CLAUDE_CODE_EFFORT_LEVEL":"high"}}"#;
    assert_eq!(now("claude-opus-5-6", "max", Some(env)).2, "high");
}

#[test]
fn claude_commands_after_the_last_answer_count() {
    let answer = r#"{"type":"assistant","message":{"model":"claude-opus-5-6"},"effort":"high"}"#;
    let out = |text: &str| {
        serde_json::json!({"type": "user", "message": {"content":
            format!("<local-command-stdout>{text}</local-command-stdout>")}})
        .to_string()
    };
    let got = |lines: &[&str]| {
        let text: String = lines.iter().map(|l| format!("{l}\n")).collect();
        let f = scan(AgentKind::Claude, &text).expect("found");
        (f.model, f.effort)
    };
    let pair = |m: &str, e: &str| (m.to_string(), e.to_string());
    let sonnet = out("Set model to `Sonnet 5.6` and saved as your default for new sessions");
    assert_eq!(got(&[answer, &sonnet]), pair("claude-sonnet-5-6", ""));
    assert_eq!(got(&[&sonnet, answer]), pair("claude-opus-5-6", "high"));
    let wide = out("Set model to `Opus 5.6 (1M context) (default)` with `low` effort");
    assert_eq!(got(&[answer, &wide]), pair("claude-opus-5-6[1m]", "low"));
    let low = out("Set effort level to low (this session only): Quick");
    assert_eq!(got(&[answer, &low]), pair("claude-opus-5-6", "low"));
    assert_eq!(got(&[answer, &low, &sonnet]), pair("claude-sonnet-5-6", ""));
    assert_eq!(
        got(&[answer, &sonnet, &low]),
        pair("claude-sonnet-5-6", "low")
    );
    assert_eq!(got(&[&low]), pair("", "low"));
    let system = r#"{"type":"system","subtype":"local_command","content":"<local-command-stdout>Set model to \u001b[1mFable 5.2\u001b[22m</local-command-stdout>"}"#;
    assert_eq!(got(&[answer, system]), pair("claude-fable-5-2", ""));
    // As really written: `/model opus`, then `/effort high`, after an answer.
    let opus = out("Set model to `Opus 5.6` and saved as your default for new sessions");
    let high = out("Set effort level to high (saved as your default for new sessions): Comprehensive implementation");
    let sonnet_answer =
        r#"{"type":"assistant","message":{"model":"claude-sonnet-5-6"},"effort":"medium"}"#;
    assert_eq!(
        got(&[sonnet_answer, &opus, &high]),
        pair("claude-opus-5-6", "high")
    );
    // A message that quotes the wording is not the command's record.
    for mark in [
        r#""promptSource":"typed""#,
        r#""origin":{"kind":"human"}"#,
        r#""isMeta":true"#,
    ] {
        let typed = opus.replacen('{', &format!("{{{mark},"), 1);
        assert_eq!(
            got(&[sonnet_answer, &typed]),
            pair("claude-sonnet-5-6", "medium"),
            "{mark}"
        );
    }
    // An answer that quotes the wording is an answer.
    let quoting = r#"{"type":"assistant","message":{"model":"claude-opus-5-5","content":[{"type":"text","text":"<local-command-stdout>Set model to `Haiku 5.5`"}]},"effort":"low"}"#;
    assert_eq!(got(&[answer, quoting]), pair("claude-opus-5-5", "low"));
    // A tool's output that quotes the wording is not the command's.
    let quoted = r#"{"type":"user","message":{"content":[{"type":"tool_result","content":"<local-command-stdout>Set model to `Haiku 5.5`"}]}}"#;
    let other = out("Claude Code will continue automatically");
    assert_eq!(
        got(&[answer, quoted, &other]),
        pair("claude-opus-5-6", "high")
    );
}

#[test]
fn claude_scan_skips_sidechain_synthetic_and_unterminated() {
    let first = r#"{"type":"assistant","message":{"model":"claude-opus-5-6"},"effort":"high"}"#;
    let text = format!(
        "{first}\n{}\n{}\n{}\n{}\n{}",
        r#"{"type":"assistant","isSidechain":true,"message":{"model":"claude-haiku-4-5"}}"#,
        r#"{"type":"assistant","message":{"model":"<synthetic>"}}"#,
        r#"{"type":"assistant","message":{"model":"bad model"}}"#,
        r#"{"type":"user","toolUseResult":{"type":"assistant","message":{"model":"claude-x"}}}"#,
        r#"{"type":"assistant","message":{"model":"claude-fable-5-2"}}"#,
    );
    assert_eq!(
        scan(AgentKind::Claude, &text),
        Some(Found {
            model: "claude-opus-5-6".into(),
            effort: "high".into(),
            offset: 0
        })
    );
    // The same record once its line is complete; effort may be missing.
    let found = scan(AgentKind::Claude, &format!("{text}\n")).unwrap();
    assert_eq!(
        (found.model.as_str(), found.effort.as_str()),
        ("claude-fable-5-2", "")
    );
    assert_eq!(found.offset, text.rfind('\n').unwrap() as u64 + 1);
}

#[test]
fn codex_and_agy_records() {
    let codex =
        "{\"type\":\"turn_context\",\"payload\":{\"model\":\"gpt-a\",\"effort\":\"low\"}}\n\
                 {\"type\":\"event_msg\",\"payload\":{}}\n";
    let f = scan(AgentKind::Codex, codex).unwrap();
    assert_eq!((f.model.as_str(), f.effort.as_str()), ("gpt-a", "low"));
    let agy = "{\"source\":\"MODEL\",\"model\":\"gemini-4-neon-high\"}\n\
               {\"source\":\"USER\",\"model\":\"other\"}\n";
    assert_eq!(
        scan(AgentKind::Agy, agy).unwrap().model,
        "gemini-4-neon-high"
    );
    assert_eq!(scan(AgentKind::Agy, "\n\n"), None);
    assert_eq!(scan(AgentKind::Agy, ""), None);
}

#[test]
fn tail_scan_grows_past_long_lines_and_stops_at_the_cap() {
    let rec = "{\"source\":\"MODEL\",\"model\":\"m\"}\n";
    let filler = |n: usize| format!("{}\n", "x".repeat(n - 1));
    // Found only after the window has grown over a long line.
    let text = format!("{}{rec}{}", filler(100), filler(3 * 1024 * 1024));
    assert_eq!(scan(AgentKind::Agy, &text).unwrap().offset, 100);
    // A record that starts exactly at the first window is a whole line.
    let text = format!("{}{rec}{}", filler(10), filler(64 * 1024 - rec.len()));
    assert_eq!(scan(AgentKind::Agy, &text).unwrap().offset, 10);
    // A record cut by the cap is not read.
    let cap = TAIL_MAX as usize;
    let text = format!("{rec}{}", filler(cap - rec.len() + 1));
    assert_eq!(scan(AgentKind::Agy, &text), None);
    let text = format!("{}{rec}{}", filler(9), filler(cap - rec.len()));
    assert_eq!(scan(AgentKind::Agy, &text).unwrap().offset, 9);
}

#[test]
fn conversation_current_by_agent() {
    assert_eq!(
        triple(current(
            AgentKind::Claude,
            turn("claude-opus-5-6", "medium"),
            None
        )),
        t("opus", "Opus 5.6", "medium")
    );
    assert_eq!(
        triple(current(AgentKind::Codex, turn("gpt-z", "low"), None)),
        t("gpt-z", "gpt-z", "low")
    );
    assert_eq!(
        triple(current(
            AgentKind::Agy,
            turn("gemini-4-neon-high", ""),
            None
        )),
        t("gemini-4-neon", "Gemini Neon", "high")
    );
    assert_eq!(
        triple(current(
            AgentKind::Agy,
            turn("gemini-pro-orchestrator-neon", ""),
            None
        )),
        t("gemini-pro-orchestrator-neon", "Orchestrator (Neon)", "")
    );
    // Without a list the suffix alone decides.
    assert_eq!(split_agy("m-x-low", &[]), ("m-x".into(), "low".into()));
    let s = assemble(
        AgentKind::Claude,
        claude_models(None, None),
        turn("claude-opus-5-6", ""),
        None,
    );
    assert_eq!(s.turn, "c:1");
    let v = serde_json::to_value(&s).unwrap();
    assert_eq!(v["current"]["source"], "conversation");
    assert_eq!(v["models"][0]["id"], "fable");
    assert_eq!(v["models"][0]["default_effort"], "medium");
}

#[test]
fn codex_settings_applied_between_turns_count() {
    let turn = r#"{"type":"turn_context","payload":{"model":"gpt-a","effort":"low"}}"#;
    let applied = r#"{"type":"event_msg","payload":{"type":"thread_settings_applied","thread_id":"t","thread_settings":{"model":"gpt-b","reasoning_effort":"high"}}}"#;
    let f = scan(AgentKind::Codex, &format!("{turn}\n{applied}\n")).expect("found");
    assert_eq!((f.model.as_str(), f.effort.as_str()), ("gpt-b", "high"));
    assert_eq!(f.offset, turn.len() as u64 + 1);
}

#[test]
fn codex_effort_is_filled_from_config_or_the_model() {
    let models = parse_codex_cache(
        r#"{"models":[{"slug":"gpt-a","visibility":"list","default_reasoning_level":"low",
            "supported_reasoning_levels":[{"effort":"low"},{"effort":"high"}]}]}"#,
    );
    let now = |said: Option<Turn>, c: Option<&str>| {
        triple(assemble(AgentKind::Codex, models.clone(), said, c).current).2
    };
    let high = "model = \"gpt-a\"\nmodel_reasoning_effort = \"high\"\n";
    assert_eq!(now(turn("gpt-a", ""), Some(high)), "high");
    assert_eq!(now(turn("gpt-a", ""), None), "low");
    assert_eq!(now(None, Some("model = \"gpt-a\"\n")), "low");
}

#[test]
fn config_is_the_fallback() {
    let claude = |model: &str| {
        format!(
            r#"{{"model":"{model}","env":{{"KEY":"secret"}},"modelSettings":{{
                "claude-opus-5-6":{{"effortLevel":"max"}},
                "claude-sonnet-5-5":{{"effortLevel":"low"}},
                "claude-sonnet-5-6":{{"effortLevel":"high"}}}}}}"#
        )
    };
    let c = |m: &str| triple(current(AgentKind::Claude, None, Some(&claude(m))));
    assert_eq!(c("claude-opus-5-6"), t("opus", "Opus 5.6", "max"));
    assert_eq!(c("opus"), t("opus", "Opus 5.6", "max"));
    assert_eq!(c("sonnet"), t("sonnet", "Sonnet 5.6", "high"));
    assert_eq!(c("claude-opus-4-1"), t("claude-opus-4-1", "Opus 4.1", ""));

    let codex = "model = \"gpt-a\"\nmodel_reasoning_effort = \"high\"\n";
    let s = assemble(AgentKind::Codex, Vec::new(), None, Some(codex));
    assert_eq!(s.turn, "");
    assert_eq!(s.current.as_ref().unwrap().source, "config");
    assert_eq!(triple(s.current), t("gpt-a", "gpt-a", "high"));

    let agy = |l: &str| current(AgentKind::Agy, None, Some(&format!(r#"{{"model":"{l}"}}"#)));
    assert_eq!(
        triple(agy("Gemini Carbon (Medium)")),
        t("gemini-4-carbon", "Gemini Carbon", "medium")
    );
    assert_eq!(
        triple(agy("Orchestrator (Carbon)")),
        t("gemini-pro-orchestrator", "Orchestrator (Carbon)", "")
    );
    assert!(agy("Nothing (High)").is_none());

    for bad in [
        None,
        Some("{}"),
        Some("model = "),
        Some(r#"{"model":"a;b"}"#),
    ] {
        // Claude always has an answer.
        let claude = current(AgentKind::Claude, None, bad);
        assert_eq!(claude.expect("current").id, "opus", "{bad:?}");
        assert!(current(AgentKind::Codex, None, bad).is_none(), "{bad:?}");
    }
}

#[test]
fn files_need_an_absolute_dir() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(dir.path().join("settings.json"), "{}").unwrap();
    let d = dir.path().to_string_lossy();
    assert_eq!(read_file(&d, "settings.json").as_deref(), Some("{}"));
    assert_eq!(read_file(&d, "missing"), None);
    assert_eq!(read_file("", "Cargo.toml"), None);
}

#[test]
fn a_success_is_cached_longer_than_a_failure() {
    let cache = ModelCache::new();
    let start = Instant::now();
    let now = Cell::new(start);
    let runs = Cell::new(0);
    let get = |result: Vec<ChatModel>| {
        cache.get(
            || now.get(),
            || {
                runs.set(runs.get() + 1);
                result
            },
        )
    };
    assert!(get(Vec::new()).is_empty());
    now.set(start + FAIL_TTL - Duration::from_secs(1));
    assert!(get(claude_models(None, None)).is_empty());
    now.set(start + FAIL_TTL);
    assert_eq!(get(claude_models(None, None)).len(), 4);
    now.set(start + FAIL_TTL + OK_TTL - Duration::from_secs(1));
    assert_eq!(get(Vec::new()).len(), 4);
    assert_eq!(runs.get(), 2);
}

#[test]
fn the_models_run_is_not_an_agent_of_a_pane() {
    let argv = ["agy".to_string(), "models".to_string()];
    assert!(crate::agent_binding::is_background_agy(&argv));
    assert!(crate::agent_binding::is_agy_model_list(&argv));
}

#[cfg(windows)]
#[test]
fn a_cmd_shim_in_a_folder_with_a_space_runs() {
    let dir = tempfile::Builder::new().prefix("a b ").tempdir().unwrap();
    let shim = dir.path().join("agy.cmd");
    std::fs::write(&shim, "@echo off\r\necho gemini-x-high\tX (High)\r\n").unwrap();
    let out = run_models(shim).expect("output");
    assert_eq!(ids(&parse_agy_models(&out)), ["gemini-x"]);
}

#[test]
fn a_grandchild_holding_the_pipe_does_not_lose_the_answer() {
    let mut c = if cfg!(windows) {
        let mut c = Command::new("cmd");
        c.args(["/d", "/c", "echo hi& start /b ping -n 6 127.0.0.1"]);
        c
    } else {
        let mut c = Command::new("sh");
        c.args(["-c", "echo hi; sleep 5 &"]);
        c
    };
    c.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    let before = Instant::now();
    let out = run_capped(c, Duration::from_secs(10), 10_000).expect("output");
    assert!(out.starts_with("hi"));
    assert!(before.elapsed() < Duration::from_secs(4));
}

#[test]
fn a_run_is_bounded_in_time_and_output() {
    let shell = |script: &str| {
        let mut c = if cfg!(windows) {
            let mut c = Command::new("cmd");
            c.args(["/d", "/c", script]);
            c
        } else {
            let mut c = Command::new("sh");
            c.args(["-c", script]);
            c
        };
        c.stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        c
    };
    let secs = Duration::from_secs(10);
    let ok = run_capped(shell("echo hi"), secs, 100).unwrap();
    assert_eq!(ok.trim(), "hi");
    assert_eq!(run_capped(shell("echo hello"), secs, 2), None);
    assert_eq!(run_capped(shell("exit 1"), secs, 100), None);
    let slow = if cfg!(windows) {
        "ping -n 5 127.0.0.1"
    } else {
        "sleep 5"
    };
    let before = Instant::now();
    assert_eq!(
        run_capped(shell(slow), Duration::from_millis(300), 10_000),
        None
    );
    assert!(before.elapsed() < Duration::from_secs(4));
}

#[test]
fn a_timeout_ends_the_whole_tree() {
    let dir = tempfile::tempdir().unwrap();
    let marker = dir.path().join("marker");
    // The program the run starts starts another, which would write the marker.
    let mut c = if cfg!(windows) {
        std::fs::write(
            dir.path().join("inner.cmd"),
            "@ping -n 4 127.0.0.1 >nul\r\n@echo x> \"%~dp0marker\"\r\n",
        )
        .unwrap();
        std::fs::write(
            dir.path().join("outer.cmd"),
            "@cmd /d /c \"%~dp0inner.cmd\"\r\n",
        )
        .unwrap();
        Command::new(dir.path().join("outer.cmd"))
    } else {
        let mut c = Command::new("sh");
        c.args(["-c", "sh -c 'sleep 2; touch marker'; true"]);
        c.current_dir(dir.path());
        c
    };
    c.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    assert_eq!(run_capped(c, Duration::from_millis(700), 10_000), None);
    std::thread::sleep(Duration::from_secs(5));
    assert!(!marker.exists());
}

/// Real detection, spawn and parse: `cargo test -- --ignored live_agy_models`.
#[test]
#[ignore = "needs an installed, signed-in agy"]
fn live_agy_models() {
    let m = agy_models();
    println!("{m:#?}");
    assert!(!m.is_empty());
}
