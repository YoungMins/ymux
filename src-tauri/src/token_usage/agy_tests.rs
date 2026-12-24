//! agy in the index: listing, per-step dedup, projects, retirement.
use super::{
    collect::collect_with, disk::Budget, index::Index, scan_roots, ScanRoot, TokenSnapshot,
};
use crate::accounts::AgentDirs;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::Duration;

const NOW: u64 = 1_790_000_000;
const AT: &str = "2026-09-21T00:00:00Z";

struct Env {
    _tmp: tempfile::TempDir,
    agy: PathBuf,
    index_dir: PathBuf,
    roots: Vec<ScanRoot>,
}

fn env() -> Env {
    let tmp = tempfile::tempdir().unwrap();
    let agy = tmp.path().join("agy");
    fs::create_dir_all(agy.join("brain")).unwrap();
    let roots = scan_roots(&[(
        String::new(),
        AgentDirs {
            claude: tmp.path().join("claude").display().to_string(),
            codex: tmp.path().join("codex").display().to_string(),
            agy: agy.display().to_string(),
            claude_env: None,
        },
    )]);
    Env {
        index_dir: tmp.path().join("index"),
        agy,
        roots,
        _tmp: tmp,
    }
}

fn index(env: &Env) -> Index {
    let mut index = Index::new(Some(env.index_dir.clone()));
    index.sweep_every = Duration::ZERO;
    index.persist_every = Duration::ZERO;
    index.retired_persist_every = Duration::ZERO;
    index
}

fn refresh(index: &mut Index, env: &Env, now: u64) -> TokenSnapshot {
    collect_with(index, &env.roots, now, Budget::unlimited())
}

fn logs(agy: &Path, id: &str) -> PathBuf {
    agy.join("brain").join(id).join(".system_generated/logs")
}

fn line(step: u64, model: &str, input: u64, cache: u64, output: u64) -> String {
    format!(
        "{{\"step_index\":{step},\"source\":\"MODEL\",\"type\":\"PLANNER_RESPONSE\",\"created_at\":\"{AT}\",\"model\":\"{model}\",\"input_tokens\":{input},\"cache_read_tokens\":{cache},\"output_tokens\":{output}}}\n"
    )
}

fn write(env: &Env, id: &str, name: &str, text: &str) {
    let dir = logs(&env.agy, id);
    fs::create_dir_all(&dir).unwrap();
    fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(dir.join(name))
        .unwrap()
        .write_all(text.as_bytes())
        .unwrap();
}

fn card(s: &TokenSnapshot) -> &super::ProviderUsage {
    s.providers
        .iter()
        .find(|p| p.id == "agy")
        .expect("agy card")
}

fn metadata(env: &Env, id: &str, uri: &str) {
    fs::create_dir_all(env.agy.join("cache")).unwrap();
    fs::write(
        env.agy.join("cache/conversation_metadata.json"),
        format!(
            "{{\"conversations\":{{\"{id}\":{{\"summary\":{{\"WorkspaceURIs\":[\"{uri}\"]}}}}}}}}"
        ),
    )
    .unwrap();
}

#[test]
fn only_the_full_transcript_counts_and_each_step_once() {
    let env = env();
    let text = [
        line(1, "gemini", 100, 1000, 10),
        "{\"step_index\":2,\"type\":\"USER_INPUT\",\"content\":{\"odd\":1}}\n".to_owned(),
        "not json\n".to_owned(),
        format!("{{\"step_index\":3,\"source\":\"SYSTEM\",\"type\":\"CHECKPOINT\",\"created_at\":\"{AT}\",\"input_tokens\":5,\"output_tokens\":1}}\n"),
    ]
    .concat();
    write(&env, "c1", "transcript_full.jsonl", &text);
    write(&env, "c1", "transcript.jsonl", &line(9, "x", 7777, 0, 0));
    write(&env, "c1", "chunks.jsonl", &line(9, "x", 7777, 0, 0));
    fs::write(
        env.agy.join("brain/c1/artifact.jsonl"),
        line(9, "x", 7777, 0, 0),
    )
    .unwrap();
    // A file where a folder belongs is not a transcript.
    fs::create_dir_all(env.agy.join("brain/c3")).unwrap();
    fs::write(
        env.agy.join("brain/c3/.system_generated"),
        line(1, "x", 7, 0, 0),
    )
    .unwrap();
    // The same step numbers in another conversation are other messages.
    write(
        &env,
        "c2",
        "transcript_full.jsonl",
        &line(1, "gemini", 1, 0, 1),
    );
    let mut index = index(&env);
    let got = refresh(&mut index, &env, NOW);
    let agy = card(&got);
    assert_eq!((agy.files, agy.skipped), (2, 1));
    let all = agy.all_time;
    assert_eq!(
        (all.total, all.input, all.cache_read, all.output),
        (1118, 106, 1000, 12)
    );
    assert!(got
        .rows
        .iter()
        .any(|r| r.model == "unknown" && r.all_time.total == 6));
    assert!(got.hourly.iter().all(|h| h.provider == "agy"));

    // A repeated step and a new one, appended.
    write(
        &env,
        "c1",
        "transcript_full.jsonl",
        &line(1, "gemini", 100, 1000, 10),
    );
    write(
        &env,
        "c1",
        "transcript_full.jsonl",
        &line(4, "gemini", 2, 0, 0),
    );
    assert_eq!(card(&refresh(&mut index, &env, NOW)).all_time.total, 1120);
}

#[test]
fn a_project_learned_late_heals_and_survives_retirement() {
    let env = env();
    write(
        &env,
        "c1",
        "transcript_full.jsonl",
        &line(1, "gemini", 10, 0, 0),
    );
    let mut first = index(&env);
    assert_eq!(refresh(&mut first, &env, NOW).rows[0].project, "unknown");
    metadata(&env, "c1", "file:///srv/my%20app");
    assert_eq!(
        refresh(&mut first, &env, NOW).rows[0].project,
        "/srv/my app"
    );
    drop(first);

    // From the shard, then appended: one row, the known project.
    let mut index = index(&env);
    write(
        &env,
        "c1",
        "transcript_full.jsonl",
        &line(2, "gemini", 5, 0, 0),
    );
    let got = refresh(&mut index, &env, NOW);
    assert_eq!(got.rows.len(), 1);
    assert_eq!(got.rows[0].project, "/srv/my app");

    fs::remove_dir_all(env.agy.join("brain/c1")).unwrap();
    let got = refresh(&mut index, &env, NOW);
    assert_eq!(card(&got).files, 0);
    assert_eq!(got.rows.len(), 1);
    assert_eq!(
        (got.rows[0].provider, got.rows[0].project.as_str()),
        ("agy", "/srv/my app")
    );
    assert_eq!(card(&got).all_time.total, 15);
}

#[test]
fn a_larger_copy_of_a_retired_step_stays_agy() {
    let env = env();
    write(
        &env,
        "c1",
        "transcript_full.jsonl",
        &line(1, "gemini", 10, 0, 0),
    );
    let mut index = index(&env);
    refresh(&mut index, &env, NOW);
    fs::remove_dir_all(env.agy.join("brain/c1")).unwrap();
    assert_eq!(card(&refresh(&mut index, &env, NOW)).all_time.total, 10);
    write(
        &env,
        "c1",
        "transcript_full.jsonl",
        &line(1, "gemini", 25, 0, 0),
    );
    // Now, and much later, once the events are folded into rollup and hours.
    for now in [NOW, NOW + 20 * 86400] {
        let got = refresh(&mut index, &env, now);
        assert_eq!(card(&got).all_time.total, 25);
        assert!(got.rows.iter().all(|r| r.provider == "agy"));
        assert!(got.hourly.iter().all(|h| h.provider == "agy"));
        assert_eq!(got.hourly.iter().map(|h| h.total).sum::<u64>(), 25);
    }
}

#[test]
fn an_existing_claude_and_codex_store_is_rewritten_byte_for_byte() {
    use super::retired::{decode_retired, migrate_retired, RETIRED_FORMAT};
    let store = concat!(
        r#"{"format":2,"claude":[[7,100,0,1,2,3,4,10]],"ctxs":[["","m","/p"]],"#,
        r#""codex":{"s":{"input":1,"output":1,"cache_read":0,"cache_write":0,"total":2}},"#,
        r#""recent":[{"at":100,"tokens":{"input":1,"output":1,"cache_read":0,"cache_write":0,"total":2},"account":"","provider":"codex","model":"g","project":"/p"}],"#,
        r#""rollup":[{"account":"","provider":"claude","model":"m","project":"/p","first_at":100,"first_total":10,"tokens":{"input":1,"output":2,"cache_read":3,"cache_write":4,"total":10}}],"#,
        r#""hours":[{"hour":0,"account":"","provider":"claude","total":10}],"pending_deletions":[]}"#
    );
    let Ok(loaded) = decode_retired(store.as_bytes(), RETIRED_FORMAT, &migrate_retired) else {
        panic!("a format 2 store");
    };
    assert_eq!(String::from_utf8(loaded.encode().unwrap()).unwrap(), store);
}
