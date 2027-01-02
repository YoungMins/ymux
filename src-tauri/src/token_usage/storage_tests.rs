//! The storage view deletes transcripts: the figures must not move
//! (CLAUDE.md rule 24).
use super::{
    collect::{collect_with, ScanRoot},
    disk::Budget,
    index::Index,
};

#[test]
fn only_a_held_transcript_is_covered_and_deleting_it_keeps_the_totals() {
    let temp = tempfile::tempdir().expect("tempdir");
    let claude = temp.path().join("claude");
    let project = claude.join("projects").join("p");
    std::fs::create_dir_all(&project).expect("mkdir");
    let path = project.join("11111111-1111-4111-8111-111111111111.jsonl");
    let line = r#"{"type":"assistant","timestamp":"2026-01-01T00:00:00Z","sessionId":"s","cwd":"/r","message":{"id":"m1","model":"x","usage":{"input_tokens":7,"output_tokens":5}}}"#;
    std::fs::write(&path, format!("{line}\n")).expect("write");
    let roots = [ScanRoot {
        provider: "claude",
        owner: String::new(),
        also: Vec::new(),
        dir: claude,
        claude_env: None,
    }];
    let mut index = Index::new(Some(temp.path().join("index")));
    let now = super::collect::now_for_tests();
    let refresh = |index: &mut Index| {
        collect_with(index, &roots, now, Budget::unlimited())
            .providers
            .iter()
            .map(|p| p.all_time.total)
            .sum::<u64>()
    };
    assert!(!index.covers(&path), "nothing is held before a refresh");
    let before = refresh(&mut index);
    assert_eq!(before, 12);
    index.persist_now();
    assert!(index.covers(&path));

    // It grew since: the held summary no longer covers it.
    std::fs::write(&path, format!("{line}\n{line}\n")).expect("write");
    assert!(!index.covers(&path));
    index.expire_sweeps();
    refresh(&mut index);
    index.persist_now();
    assert!(index.covers(&path));

    std::fs::remove_file(&path).expect("remove");
    index.expire_sweeps();
    assert_eq!(refresh(&mut index), before);
    assert_eq!(refresh(&mut index), before);
}
