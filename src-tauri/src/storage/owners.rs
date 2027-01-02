//! Which session a shared temp folder (`<temp>/claude/s/<digits>/`) belongs
//! to: the ones whose transcript mentions the path. A mention is not proof of
//! ownership, so several owners all protect it.
use std::collections::{HashMap, HashSet};
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::OnceLock;

use memchr::memmem::Finder;

/// Larger transcripts are not fully searched.
const MAX_SEARCH: u64 = 1024 * 1024 * 1024;
const CHUNK: usize = 4 * 1024 * 1024;
/// Transcripts searched at once.
const WORKERS: usize = 8;
/// Carried between chunks, so a path on a boundary is still found.
const OVERLAP: usize = 128;

/// Every `[\\/]s[\\/]+<6..20 digits>` in `hay` (JSON writes `\` as `\\`, more
/// when nested). A number that reaches the end is skipped unless `last`.
fn scan_chunk(hay: &[u8], last: bool, found: &mut HashSet<String>) {
    static FINDERS: OnceLock<[Finder<'static>; 2]> = OnceLock::new();
    let finders = FINDERS.get_or_init(|| [Finder::new("s\\"), Finder::new("s/")]);
    let slash = |b: &u8| matches!(b, b'\\' | b'/');
    for finder in finders {
        for at in finder.find_iter(hay) {
            if at == 0 || !slash(&hay[at - 1]) {
                continue;
            }
            let rest = &hay[at + 1..];
            let start = rest.iter().take_while(|b| slash(b)).count();
            let digits = &rest[start..];
            let len = digits.iter().take_while(|b| b.is_ascii_digit()).count();
            // A number cut by the chunk's end is seen whole next time.
            let cut = len == digits.len() && !last;
            if (6..=20).contains(&len) && !cut {
                found.insert(String::from_utf8_lossy(&digits[..len]).into_owned());
            }
        }
    }
}

/// The digits mentioned in `path` from `from` on; `None` when it could not be
/// read in full.
fn search(path: &Path, from: u64) -> Option<HashSet<String>> {
    let mut file = File::open(path).ok()?;
    // Back far enough to see a path the old end cut in two.
    file.seek(SeekFrom::Start(from.saturating_sub(OVERLAP as u64)))
        .ok()?;
    let mut found = HashSet::new();
    let mut buf = vec![0u8; CHUNK + OVERLAP];
    let (mut kept, mut total) = (0, 0u64);
    loop {
        let n = file.read(&mut buf[kept..]).ok()?;
        let len = kept + n;
        scan_chunk(&buf[..len], n == 0, &mut found);
        if n == 0 {
            return Some(found);
        }
        total += n as u64;
        if total > MAX_SEARCH {
            return None;
        }
        kept = len.min(OVERLAP);
        buf.copy_within(len - kept..len, 0);
    }
}

#[derive(Default)]
pub struct OwnerCache {
    /// path -> (len, mtime, digits)
    files: HashMap<PathBuf, (u64, u64, HashSet<String>)>,
    /// path -> (len, mtime, conversation title)
    titles: HashMap<PathBuf, (u64, u64, Option<String>)>,
}

impl OwnerCache {
    /// Search the changed ones among `files` (path, len, mtime) side by side,
    /// so that [`OwnerCache::mentions`] finds them ready.
    pub fn warm(&mut self, files: &[(&Path, u64, u64)]) {
        let stale: Vec<_> = files
            .iter()
            .filter(|(path, len, mtime)| {
                !matches!(self.files.get(*path), Some((l, m, _)) if l == len && m == mtime)
            })
            .collect();
        let next = AtomicUsize::new(0);
        let cache = &*self;
        let found: Vec<_> = std::thread::scope(|scope| {
            let workers: Vec<_> = (0..WORKERS.min(stale.len()))
                .map(|_| {
                    scope.spawn(|| {
                        let mut out = Vec::new();
                        while let Some(&&(path, len, mtime)) =
                            stale.get(next.fetch_add(1, Ordering::Relaxed))
                        {
                            if let Some(digits) = cache.read(path, len) {
                                out.push((path.to_path_buf(), (len, mtime, digits)));
                            }
                        }
                        out
                    })
                })
                .collect();
            workers
                .into_iter()
                .filter_map(|w| w.join().ok())
                .flatten()
                .collect()
        });
        self.files.extend(found);
    }

    /// A transcript only grows, so a longer one is searched from where it
    /// ended; otherwise from the start.
    fn read(&self, path: &Path, len: u64) -> Option<HashSet<String>> {
        match self.files.get(path) {
            Some((old, _, digits)) if *old < len => {
                let mut all = search(path, *old)?;
                all.extend(digits.iter().cloned());
                Some(all)
            }
            _ => search(path, 0),
        }
    }

    /// The conversation's title, read again only when the file changed.
    pub fn title(&mut self, path: &Path, len: u64, mtime: u64) -> Option<String> {
        if let Some((l, m, title)) = self.titles.get(path) {
            if (*l, *m) == (len, mtime) {
                return title.clone();
            }
        }
        let title = crate::agent_resume_list::claude_session_title(path);
        self.titles
            .insert(path.to_path_buf(), (len, mtime, title.clone()));
        title
    }

    /// The digits `path` mentions. A transcript only grows, so a longer one is
    /// searched from where it ended; otherwise a changed one from the start.
    pub fn mentions(&mut self, path: &Path, len: u64, mtime: u64) -> Option<&HashSet<String>> {
        let fresh = matches!(self.files.get(path), Some((l, m, _)) if *l == len && *m == mtime);
        if !fresh {
            let digits = self.read(path, len)?;
            self.files.insert(path.to_path_buf(), (len, mtime, digits));
        }
        self.files.get(path).map(|(_, _, d)| d)
    }
}
