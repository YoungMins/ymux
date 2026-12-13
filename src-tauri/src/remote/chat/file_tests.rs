//! Picture files a conversation names (`fileimg`, rule 19).

use super::fileimg::{self, Files};
use super::*;
use tempfile::TempDir;

const SID: &str = "0a1b2c3d-0000-4000-8000-000000000001";

fn png(extra: usize) -> Vec<u8> {
    let mut v = vec![0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];
    v.extend(std::iter::repeat(7u8).take(extra));
    v
}

struct Env {
    cwd: TempDir,
    /// A folder that is NOT a root.
    other: TempDir,
    /// Stand-ins for the temp and pasted-images roots (empty, unrelated).
    temp: TempDir,
    paste: TempDir,
}

impl Env {
    fn new() -> Env {
        Env {
            cwd: TempDir::new().unwrap(),
            other: TempDir::new().unwrap(),
            temp: TempDir::new().unwrap(),
            paste: TempDir::new().unwrap(),
        }
    }
    fn cwd(&self) -> String {
        self.cwd.path().to_string_lossy().into_owned()
    }
    fn files(&self) -> Files {
        Files::with_roots(&self.cwd(), self.temp.path(), self.paste.path())
    }
}

fn text_item(text: &str) -> Item {
    Item {
        role: "assistant",
        text: text.to_string(),
        ts_ms: 0,
        idx: 0,
        images: Vec::new(),
    }
}

fn listed(files: &Files, text: &str) -> Vec<Img> {
    let mut items = vec![text_item(text)];
    attach_files(&mut items, files);
    items.remove(0).images
}

fn put(dir: &Path, rel: &str, bytes: &[u8]) -> PathBuf {
    let p = dir.join(rel);
    std::fs::create_dir_all(p.parent().unwrap()).unwrap();
    std::fs::write(&p, bytes).unwrap();
    p
}

#[test]
fn a_path_inside_the_cwd_is_listed_with_its_signature_type() {
    let e = Env::new();
    let p = put(e.cwd.path(), "shots/home.png", &png(100));
    let got = listed(&e.files(), &format!("Saved to {}", p.to_string_lossy()));
    assert_eq!(got.len(), 1);
    assert_eq!((got[0].kind, got[0].size), ("image/png", 108));
}

#[test]
fn paths_outside_every_root_stay_plain_text() {
    let e = Env::new();
    let p = put(e.other.path(), "x.png", &png(10));
    assert!(listed(&e.files(), &format!("see {}", p.to_string_lossy())).is_empty());
    // `..` out of the cwd is canonicalised first.
    let up = format!(
        "{}/../{}/x.png",
        e.cwd(),
        e.other.path().file_name().unwrap().to_string_lossy()
    );
    assert!(listed(&e.files(), &up).is_empty());
}

#[test]
fn the_temp_and_pasted_roots_are_allowed() {
    let e = Env::new();
    let a = put(e.temp.path(), "t.png", &png(10));
    let b = put(e.paste.path(), "p.png", &png(10));
    let text = format!("{} and {}", a.to_string_lossy(), b.to_string_lossy());
    assert_eq!(listed(&e.files(), &text).len(), 2);
}

#[test]
fn a_relative_path_means_the_live_cwd() {
    let e = Env::new();
    put(e.cwd.path(), "out/plot.png", &png(10));
    assert_eq!(listed(&e.files(), "wrote ./out/plot.png.").len(), 1);
    assert_eq!(listed(&e.files(), "wrote out/plot.png").len(), 1);
    // Another cwd resolves it elsewhere (nothing there).
    let f = Files::with_roots(
        &e.other.path().to_string_lossy(),
        e.temp.path(),
        e.paste.path(),
    );
    assert!(listed(&f, "wrote ./out/plot.png").is_empty());
    // No cwd: a relative path is nothing.
    let f = Files::with_roots("", e.temp.path(), e.paste.path());
    assert!(listed(&f, "wrote ./out/plot.png").is_empty());
}

#[cfg(unix)]
#[test]
fn a_link_pointing_outside_a_root_is_refused() {
    let e = Env::new();
    let real = put(e.other.path(), "secret.png", &png(10));
    std::os::unix::fs::symlink(&real, e.cwd.path().join("link.png")).unwrap();
    assert!(listed(&e.files(), "see link.png").is_empty());
    std::os::unix::fs::symlink(e.other.path(), e.cwd.path().join("dir")).unwrap();
    assert!(listed(&e.files(), "see dir/secret.png").is_empty());
}

#[test]
fn a_file_that_is_not_a_picture_or_is_too_big_is_not_listed() {
    let e = Env::new();
    put(e.cwd.path(), "fake.png", b"just text, not a picture");
    assert!(listed(&e.files(), "fake.png").is_empty());
    put(e.cwd.path(), "empty.png", b"");
    assert!(listed(&e.files(), "empty.png").is_empty());
    put(
        e.cwd.path(),
        "big.png",
        &png(pics::IMAGE_MAX as usize - 8 + 1),
    );
    assert!(listed(&e.files(), "big.png").is_empty());
    put(e.cwd.path(), "max.png", &png(pics::IMAGE_MAX as usize - 8));
    assert_eq!(listed(&e.files(), "max.png").len(), 1);
    // A folder with a picture's name.
    std::fs::create_dir_all(e.cwd.path().join("d.png")).unwrap();
    assert!(listed(&e.files(), "d.png").is_empty());
}

#[test]
fn the_probe_budget_bounds_the_files_a_request_touches() {
    let e = Env::new();
    let text: String = (0..fileimg::LINE_MAX)
        .map(|i| format!("missing{i}.png "))
        .collect();
    let f = e.files();
    let mut items = vec![text_item(&text)];
    attach_files(&mut items, &f);
    assert!(items[0].images.is_empty());
    // The same names again cost nothing more, and a new one is past the budget.
    put(e.cwd.path(), "late.png", &png(10));
    assert!(listed(&f, "late.png").is_empty());
    assert_eq!(listed(&e.files(), "late.png").len(), 1);
}

#[test]
fn mentions_find_paths_in_running_text() {
    let m = fileimg::mentions_in(
        "Saved to C:\\proj\\shots\\home.png. Also ![c](./out/a.JPG), \"C:\\my shots\\b c.png\" \
         http://x.test/y.png ~/h.png 'q r.webp' notes.txt",
    );
    assert_eq!(
        m,
        [
            "C:\\proj\\shots\\home.png",
            "./out/a.JPG",
            "C:\\my shots\\b c.png",
            "q r.webp"
        ]
    );
    // Distinct paths, in order; at most LINE_MAX.
    let c = fileimg::collect(["a.png b.png", "a.png c.gif"].into_iter());
    assert_eq!(
        c,
        [
            (0, "a.png".into()),
            (0, "b.png".into()),
            (1, "c.gif".into())
        ]
    );
}

// ------------------------------------------------------------- end to end

fn agy_session(root: &Path, text: &str) -> PathBuf {
    let line = json!({"step_index":1,"source":"MODEL","type":"PLANNER_RESPONSE",
        "status":"DONE","created_at":"2026-12-09T10:00:00Z","content":text})
    .to_string();
    let p = crate::agent_scan_disk::agy_transcript_path(root, SID);
    std::fs::create_dir_all(p.parent().unwrap()).unwrap();
    std::fs::write(&p, format!("{line}\n")).unwrap();
    p
}

fn opened(root: &Path, p: &Path) -> Opened {
    let b = Binding {
        agent: AgentKind::Agy,
        session_id: SID,
        record_cwd: "",
        source: IdSource::Hook,
    };
    open(&b, root, p, "/w").unwrap()
}

fn list(root: &Path, p: &Path, files: Option<Files>) -> Value {
    let rd = Rd {
        agent: AgentKind::Agy,
        images: true,
        big: true,
    };
    read_opened_with(rd, SID, opened(root, p), "", None, &mut 0, files).unwrap()
}

fn fetch(
    root: &Path,
    p: &Path,
    files: &Files,
    conv: &str,
    id: &str,
    cache: &mut PicCache,
) -> Value {
    image_opened_in(
        files,
        AgentKind::Agy,
        SID,
        opened(root, p),
        "pane",
        conv,
        id,
        0,
        true,
        cache,
        &mut 0,
    )
    .unwrap()
}

#[test]
fn listing_and_serving_a_named_file_revet_every_time() {
    let e = Env::new();
    let root = TempDir::new().unwrap();
    let shot = put(e.cwd.path(), "home.png", &png(1000));
    let t = agy_session(root.path(), &format!("Saved to {}", shot.to_string_lossy()));

    // Sharing off (no `Files`): nothing is listed.
    let off = list(root.path(), &t, None);
    assert!(off["items"][0].get("images").is_none());

    let v = list(root.path(), &t, Some(e.files()));
    let conv = v["conv"].as_str().unwrap().to_string();
    let img = &v["items"][0]["images"][0];
    let id = img["id"].as_str().unwrap().to_string();
    assert!(id.ends_with(".1000"), "{id}");
    assert_eq!(
        (img["type"].as_str(), img["size"].as_u64()),
        (Some("image/png"), Some(1008))
    );

    // Ids are the same on every listing and never meet embedded ones.
    assert_eq!(list(root.path(), &t, Some(e.files()))["items"], v["items"]);
    assert!(pics::parse_id(&id).is_none());
    assert!(fileimg::parse_id("5.100").is_none() && fileimg::parse_id(&id).is_some());

    let mut cache = PicCache::default();
    let r = fetch(root.path(), &t, &e.files(), &conv, &id, &mut cache);
    assert_eq!(
        (r["type"].as_str(), r["size"].as_u64(), r["parts"].as_u64()),
        (Some("image/png"), Some(1008), Some(1))
    );
    // A wrong conv, or an embedded id on an agy pane, is gone.
    assert_eq!(
        fetch(root.path(), &t, &e.files(), "zz", &id, &mut cache),
        gone()
    );
    let off_id = id.replace(".1000", ".100");
    assert_eq!(
        fetch(root.path(), &t, &e.files(), &conv, &off_id, &mut cache),
        gone()
    );
    // An id past the line's paths is gone.
    let past = id.replace(".1000", ".1001");
    assert_eq!(
        fetch(root.path(), &t, &e.files(), &conv, &past, &mut cache),
        gone()
    );

    // Replaced by a different file: the cache is not served stale.
    std::fs::write(&shot, png(3000)).unwrap();
    let r = fetch(root.path(), &t, &e.files(), &conv, &id, &mut cache);
    assert_eq!(r["size"].as_u64(), Some(3008));

    // Moved outside every root between listing and fetch: gone, and dropped.
    let moved = e.other.path().join("home.png");
    std::fs::rename(&shot, &moved).unwrap();
    assert_eq!(
        fetch(root.path(), &t, &e.files(), &conv, &id, &mut cache),
        gone()
    );
    assert!(cache.is_empty());
    // Deleted: gone.
    std::fs::remove_file(&moved).unwrap();
    assert_eq!(
        fetch(root.path(), &t, &e.files(), &conv, &id, &mut cache),
        gone()
    );
}
