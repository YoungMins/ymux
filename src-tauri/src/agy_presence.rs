//! agy keeps presence/<conversation UUID>.lock open in the interactive
//! client. Two clients can share a server and a log, even in the same cwd.

use std::collections::{HashMap, HashSet};
use std::path::Path;

use uuid::Uuid;

/// A stale lock filename says nothing. Require one live client per file
/// and one file per client, including during a conversation switch.
pub fn conversations(data: &Path) -> HashMap<u32, String> {
    collect(data, owner)
}

fn collect(data: &Path, probe: impl Fn(&Path) -> Option<u32>) -> HashMap<u32, String> {
    let mut found = HashMap::new();
    let mut ambiguous = HashSet::new();
    let dir = data.join("presence");
    if data.as_os_str().is_empty() || !dir.symlink_metadata().is_ok_and(|m| m.is_dir()) {
        return found;
    }
    let Ok(entries) = dir.read_dir() else {
        return found;
    };
    for (i, entry) in entries.enumerate() {
        if i >= crate::agent_scan_disk::MAX_DIR_ENTRIES {
            return HashMap::new();
        }
        let Ok(entry) = entry else {
            return HashMap::new();
        };
        let name = entry.file_name();
        let Some(id) = name.to_str().and_then(|s| s.strip_suffix(".lock")) else {
            continue;
        };
        if id.len() != 36
            || Uuid::parse_str(id).is_err()
            || !entry.file_type().is_ok_and(|t| t.is_file())
        {
            continue;
        }
        if let Some(pid) = probe(&entry.path()) {
            if found.insert(pid, id.to_owned()).is_some() {
                ambiguous.insert(pid);
            }
        }
    }
    found.retain(|pid, _| !ambiguous.contains(pid));
    found
}

#[cfg(windows)]
fn owner(path: &Path) -> Option<u32> {
    use std::os::windows::io::AsRawHandle;
    use windows::Wdk::Storage::FileSystem::{
        FileProcessIdsUsingFileInformation, NtQueryInformationFile,
    };
    use windows::Win32::Foundation::{ERROR_LOCK_VIOLATION, HANDLE};
    use windows::Win32::System::IO::IO_STATUS_BLOCK;

    let file = crate::attach::open_plain_leaf(path).ok()??;
    // The owner query costs ~40 ms a file and dead locks pile up. A live
    // client holds a byte-range lock, so reading its file is refused.
    let read = std::io::Read::read(&mut &file, &mut [0u8]);
    if read.err()?.raw_os_error() != Some(ERROR_LOCK_VIOLATION.0 as i32) {
        return None;
    }
    let mut status = IO_STATUS_BLOCK::default();
    // FILE_PROCESS_IDS_USING_FILE_INFORMATION: ULONG count, alignment
    // padding, then ULONG_PTR pids. Refuse overflow instead of truncating.
    #[repr(C)]
    struct Owners {
        count: u32,
        pids: [usize; 8],
    }
    let mut owners = Owners {
        count: 0,
        pids: [0; 8],
    };
    // SAFETY: the synchronous file stays open, both outputs are writable
    // for the call, and the byte count describes the entire aligned buffer.
    let result = unsafe {
        NtQueryInformationFile(
            HANDLE(file.as_raw_handle() as isize),
            &mut status,
            std::ptr::addr_of_mut!(owners).cast(),
            std::mem::size_of::<Owners>() as u32,
            FileProcessIdsUsingFileInformation,
        )
    };
    if result.0 != 0 {
        return None;
    }
    let mut pids = owners
        .pids
        .get(..owners.count as usize)?
        .iter()
        .copied()
        .filter(|p| *p != std::process::id() as usize);
    let pid = u32::try_from(pids.next()?).ok()?;
    pids.next().is_none().then_some(pid)
}

#[cfg(target_os = "macos")]
fn owner(path: &Path) -> Option<u32> {
    use std::os::unix::ffi::OsStrExt;
    use std::os::unix::fs::MetadataExt;
    extern "C" {
        fn proc_listpidspath(
            kind: u32,
            info: u32,
            path: *const libc::c_char,
            flags: u32,
            buf: *mut libc::c_void,
            size: libc::c_int,
        ) -> libc::c_int;
    }
    if path.symlink_metadata().ok()?.nlink() != 1 {
        return None;
    }
    const PROC_ALL_PIDS: u32 = 1;
    let name = std::ffi::CString::new(path.as_os_str().as_bytes()).ok()?;
    let mut pids = [0u32; 2];
    // SAFETY: name is NUL-terminated, pids is writable for the given byte
    // count. Exclude event-only references such as filesystem watchers.
    let bytes = unsafe {
        proc_listpidspath(
            PROC_ALL_PIDS,
            0,
            name.as_ptr(),
            2,
            pids.as_mut_ptr().cast(),
            std::mem::size_of_val(&pids) as i32,
        )
    };
    (bytes == 4).then_some(pids[0])
}

#[cfg(not(any(windows, target_os = "macos")))]
fn owner(_: &Path) -> Option<u32> {
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn agy_presence_distinguishes_clients_and_ignores_stale_and_ambiguous_locks() {
        let data = tempfile::tempdir().unwrap();
        let dir = data.path().join("presence");
        std::fs::create_dir(&dir).unwrap();
        let mut locks = HashMap::new();
        for (i, pid) in [Some(11), Some(12), None, Some(13), Some(13)]
            .into_iter()
            .enumerate()
        {
            let path = dir.join(format!("{}.lock", Uuid::from_u128(i as u128 + 1)));
            std::fs::write(&path, "").unwrap();
            locks.insert(path, pid);
        }
        std::fs::write(dir.join("other.lock"), "").unwrap();
        let ids = collect(data.path(), |path| locks[path]);
        assert_eq!(ids.len(), 2);
        assert_eq!(ids[&11], Uuid::from_u128(1).to_string());
        assert_eq!(ids[&12], Uuid::from_u128(2).to_string());
    }

    /// Reads the machine's real agy data while real clients run:
    /// `YMUX_LIVE_AGY="<pid>=<conversation id>,..."`. Each client must be tied
    /// to its own conversation and its last answer must be readable.
    #[test]
    #[ignore = "needs running agy clients (YMUX_LIVE_AGY)"]
    fn live_agy_clients_are_tied_to_their_conversations() {
        use crate::agent_sessions::{AgentKind, IdSource};
        use crate::remote::chat::{
            answer,
            last::{last_answer, LastAnswer},
            Binding,
        };
        let want = std::env::var("YMUX_LIVE_AGY").expect("YMUX_LIVE_AGY");
        let data = dirs::home_dir().unwrap().join(".gemini/antigravity-cli");
        let started = std::time::Instant::now();
        let found = conversations(&data);
        println!("{:?} for all locks", started.elapsed());
        let root = crate::agent_scan_disk::transcript_root(AgentKind::Agy, data.to_str().unwrap());
        for pair in want.split(',') {
            let (pid, id) = pair.split_once('=').unwrap();
            assert_eq!(found.get(&pid.parse().unwrap()).unwrap(), id);
            let binding = Binding {
                agent: AgentKind::Agy,
                session_id: id,
                record_cwd: "",
                source: IdSource::Process,
            };
            let reply = last_answer(&binding, &root, "", 0, &mut None);
            let LastAnswer::Answer { text, .. } = reply else {
                panic!("{id}: {reply:?}")
            };
            println!("{pid} {id} last line: {:?}", text.lines().last());
            // The phone's conversation view reads the same file.
            let page = answer(
                &binding, &root, "", "", None, None, false, true, &mut None, &mut 0,
            )
            .unwrap();
            assert_ne!(page["conv"], "");
            println!("  chat items: {}", page["items"].as_array().unwrap().len());
        }
    }
}
