//! System resource monitor that polls CPU, RAM, disks, network, and GPU
//! usage at a regular interval and emits the snapshot as a Tauri event.
//!
//! The heavy lifting is done by the `sysinfo` crate (cross-platform); GPU
//! load is Windows only, from the PDH `GPU Engine` counters.
//!
//! Architecture mirrors `updater.rs`: a single named thread, fire-and-forget
//! via `start_sysmonitor(app)`, all errors are non-fatal warnings.

use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::Serialize;
use tauri::{AppHandle, Emitter};

const POLL_INTERVAL: Duration = Duration::from_secs(2);
/// Disk space changes slowly: re-read it every this many polls (30 s).
const DISK_EVERY: u32 = 15;
pub const SYSMONITOR_EVENT: &str = "app:sysmonitor";

// ── Payload types ──────────────────────────────────────────────────────────

#[derive(Debug, Clone, Serialize, Default)]
pub struct SystemSnapshot {
    pub cpu_usage: f32,
    pub ram_total_mb: u64,
    pub ram_used_mb: u64,
    pub ram_usage: f32,
    pub gpus: Vec<GpuInfo>,
    pub disks: Vec<DiskInfo>,
    pub net: NetInfo,
}

#[derive(Debug, Clone, Serialize, Default)]
pub struct GpuInfo {
    pub name: String,
    pub usage: f32,
}

#[derive(Debug, Clone, Serialize, Default)]
pub struct DiskInfo {
    pub name: String,
    pub total_gb: f64,
    pub used_gb: f64,
    pub usage: f32,
}

#[derive(Debug, Clone, Serialize, Default)]
pub struct NetInfo {
    pub upload_bytes_sec: u64,
    pub download_bytes_sec: u64,
}

// ── Latest reading ─────────────────────────────────────────────────────────

/// Kept for a paired device's `system` read, which cannot wait for a poll.
static LATEST: Mutex<Option<(SystemSnapshot, u64, Instant)>> = Mutex::new(None);
/// A monitor that stopped must not pass for the load of now.
const LATEST_MAX_AGE: Duration = Duration::from_secs(10);

/// The last snapshot and the epoch ms it was read at, unless it is old.
pub fn latest() -> Option<(SystemSnapshot, u64)> {
    let last = LATEST.lock().unwrap_or_else(|e| e.into_inner());
    let (s, at_ms, read) = last.as_ref()?;
    (read.elapsed() <= LATEST_MAX_AGE).then(|| (s.clone(), *at_ms))
}

// ── Filters ─────────────────────────────────────────────────────────────────

/// A volume worth showing. macOS mounts the APFS system/data split as extra
/// volumes under `/System/Volumes` (Data, VM, Preboot, Update, …) that share
/// one container with `/`, so listing them shows the same disk several times.
/// `/` itself and user volumes (`/Volumes/…`) stay.
fn shown_disk(mount: &str) -> bool {
    !(mount == "/System/Volumes" || mount.starts_with("/System/Volumes/"))
}

/// A network interface whose traffic counts toward the totals. Loopback
/// (`lo0` on macOS, `lo` on Linux) never leaves the machine, and on macOS
/// any local IPC over it would dominate the up/down numbers.
fn counted_interface(name: &str) -> bool {
    let is_loopback = name
        .strip_prefix("lo")
        .is_some_and(|rest| rest.bytes().all(|b| b.is_ascii_digit()));
    !is_loopback
}

// ── Public entry point ─────────────────────────────────────────────────────

pub fn start_sysmonitor(app: AppHandle) {
    std::thread::Builder::new()
        .name("ymux-sysmonitor".into())
        .spawn(move || monitor_loop(app))
        .expect("spawn sysmonitor thread");
}

// ── Monitor loop ───────────────────────────────────────────────────────────

fn monitor_loop(app: AppHandle) {
    use sysinfo::{Disks, Networks, System};

    // Only CPU and memory are read, so no process table (`new_all` would
    // load every process with every field, and keep it).
    let mut sys = System::new();
    let mut networks = Networks::new_with_refreshed_list();
    let mut disks = Disks::new_with_refreshed_list();
    let mut polls: u32 = 0;

    // GPU poller (Windows only, no-op on other platforms).
    #[cfg(windows)]
    let mut gpu_poller = gpu::GpuPoller::new();

    // Give the system a moment to gather baseline data.
    std::thread::sleep(Duration::from_millis(500));
    sys.refresh_cpu_usage();
    sys.refresh_memory();

    loop {
        sys.refresh_cpu_usage();
        sys.refresh_memory();
        networks.refresh(true);
        // Used/free space was read once at start and never again before.
        polls = polls.wrapping_add(1);
        if polls % DISK_EVERY == 0 {
            disks.refresh(true);
            #[cfg(windows)]
            gpu_poller.refresh_adapters();
        }

        let cpu_usage = sys.global_cpu_usage();
        let ram_total_mb = sys.total_memory() / (1024 * 1024);
        let ram_used_mb = sys.used_memory() / (1024 * 1024);
        let ram_usage = if ram_total_mb > 0 {
            (ram_used_mb as f32 / ram_total_mb as f32) * 100.0
        } else {
            0.0
        };

        let disk_infos: Vec<DiskInfo> = disks
            .list()
            .iter()
            .filter(|d| d.total_space() > 0 && shown_disk(&d.mount_point().to_string_lossy()))
            .map(|d| {
                let total = d.total_space() as f64 / (1024.0 * 1024.0 * 1024.0);
                let available = d.available_space() as f64 / (1024.0 * 1024.0 * 1024.0);
                let used = total - available;
                let usage = if total > 0.0 {
                    (used / total * 100.0) as f32
                } else {
                    0.0
                };
                let mount = d.mount_point().to_string_lossy().to_string();
                DiskInfo {
                    name: if mount.is_empty() {
                        d.name().to_string_lossy().to_string()
                    } else {
                        mount
                    },
                    total_gb: (total * 10.0).round() / 10.0,
                    used_gb: (used * 10.0).round() / 10.0,
                    usage,
                }
            })
            .collect();

        // Network: sum across all interfaces, compute delta per second.
        let mut total_rx: u64 = 0;
        let mut total_tx: u64 = 0;
        for (name, data) in networks.iter() {
            if !counted_interface(name) {
                continue;
            }
            total_rx += data.received();
            total_tx += data.transmitted();
        }
        let interval_secs = POLL_INTERVAL.as_secs().max(1);
        let net = NetInfo {
            download_bytes_sec: total_rx / interval_secs,
            upload_bytes_sec: total_tx / interval_secs,
        };

        #[cfg(windows)]
        let gpus = gpu_poller.poll();
        #[cfg(not(windows))]
        let gpus: Vec<GpuInfo> = Vec::new();

        let snapshot = SystemSnapshot {
            cpu_usage,
            ram_total_mb,
            ram_used_mb,
            ram_usage,
            gpus,
            disks: disk_infos,
            net,
        };

        let at_ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |d| d.as_millis() as u64);
        *LATEST.lock().unwrap_or_else(|e| e.into_inner()) =
            Some((snapshot.clone(), at_ms, Instant::now()));

        if let Err(e) = app.emit(SYSMONITOR_EVENT, &snapshot) {
            tracing::warn!(error = %e, "emit sysmonitor snapshot failed");
        }

        std::thread::sleep(POLL_INTERVAL);
    }
}

// ── Windows GPU usage via PDH, named by DXGI ───────────────────────────────

#[cfg(windows)]
mod gpu {
    use windows::core::{w, PCWSTR};
    use windows::Win32::Graphics::Dxgi::{
        CreateDXGIFactory1, IDXGIFactory1, DXGI_ADAPTER_DESC1, DXGI_ADAPTER_FLAG_SOFTWARE,
        DXGI_ERROR_NOT_FOUND,
    };
    use windows::Win32::System::Performance::{
        PdhAddEnglishCounterW, PdhCloseQuery, PdhCollectQueryData, PdhGetFormattedCounterArrayW,
        PdhOpenQueryW, PDH_CSTATUS_NEW_DATA, PDH_CSTATUS_VALID_DATA, PDH_FMT_COUNTERVALUE_ITEM_W,
        PDH_FMT_DOUBLE, PDH_MORE_DATA,
    };

    use super::GpuInfo;
    use crate::gpu_usage::adapter_usage;

    /// GPU load as Task Manager counts it. Best effort: when PDH or DXGI
    /// fails the list is empty and the bar says N/A.
    pub struct GpuPoller {
        query: Option<Query>,
        adapters: Vec<(u64, String)>,
    }

    impl GpuPoller {
        pub fn new() -> Self {
            Self {
                query: Query::open(),
                adapters: adapters(),
            }
        }

        /// A card can come and go (a dock, a driver restart).
        pub fn refresh_adapters(&mut self) {
            if self.query.is_none() {
                self.query = Query::open();
            }
            self.adapters = adapters();
        }

        pub fn poll(&mut self) -> Vec<GpuInfo> {
            let Some(samples) = self.query.as_ref().and_then(Query::read) else {
                return Vec::new();
            };
            let usage = adapter_usage(&samples);
            self.adapters
                .iter()
                .map(|(luid, name)| GpuInfo {
                    name: name.clone(),
                    usage: usage.get(luid).copied().unwrap_or(0.0),
                })
                .collect()
        }
    }

    /// An open PDH query with its one wildcard counter.
    struct Query {
        query: isize,
        counter: isize,
    }

    impl Drop for Query {
        fn drop(&mut self) {
            // Closing the query frees its counters too.
            unsafe { PdhCloseQuery(self.query) };
        }
    }

    impl Query {
        fn open() -> Option<Self> {
            let mut query = 0;
            if unsafe { PdhOpenQueryW(PCWSTR::null(), 0, &mut query) } != 0 {
                return None;
            }
            let mut this = Self { query, counter: 0 };
            // "English": counter names are translated on a localised Windows.
            let path = w!("\\GPU Engine(*)\\Utilization Percentage");
            if unsafe { PdhAddEnglishCounterW(query, path, 0, &mut this.counter) } != 0 {
                return None;
            }
            // A utilisation is the difference of two samples: take the first.
            unsafe { PdhCollectQueryData(query) };
            Some(this)
        }

        /// Collect, then every instance as (name, percent).
        fn read(&self) -> Option<Vec<(String, f64)>> {
            if unsafe { PdhCollectQueryData(self.query) } != 0 {
                return None;
            }
            // Processes that start between sizing and reading make the
            // buffer too small again.
            let mut size = 0u32;
            let mut buf: Vec<u64> = Vec::new();
            for _ in 0..6 {
                let mut count = 0u32;
                // u64 for the items' alignment; the names follow them.
                let items = (!buf.is_empty()).then(|| buf.as_mut_ptr().cast());
                let status = unsafe {
                    PdhGetFormattedCounterArrayW(
                        self.counter,
                        PDH_FMT_DOUBLE,
                        &mut size,
                        &mut count,
                        items,
                    )
                };
                if status == PDH_MORE_DATA {
                    // The size is only to be trusted when none was given:
                    // after a buffer that was too small, ask again first.
                    if buf.is_empty() {
                        buf = vec![0; (size as usize).div_ceil(8)];
                        size = (buf.len() * 8) as u32;
                    } else {
                        buf.clear();
                        size = 0;
                    }
                    continue;
                }
                if status != 0 || buf.is_empty() {
                    return None;
                }
                // SAFETY: on success PDH filled `count` items at the start of
                // `buf`, their names pointing further into it.
                let items = unsafe {
                    std::slice::from_raw_parts(
                        buf.as_ptr().cast::<PDH_FMT_COUNTERVALUE_ITEM_W>(),
                        count as usize,
                    )
                };
                return Some(
                    items
                        .iter()
                        .filter(|i| {
                            matches!(
                                i.FmtValue.CStatus,
                                PDH_CSTATUS_VALID_DATA | PDH_CSTATUS_NEW_DATA
                            ) && !i.szName.is_null()
                        })
                        .filter_map(|i| {
                            let name = unsafe { i.szName.to_string() }.ok()?;
                            // SAFETY: the format asked for is the double.
                            Some((name, unsafe { i.FmtValue.Anonymous.doubleValue }))
                        })
                        .collect(),
                );
            }
            None
        }
    }

    /// The hardware adapters as (LUID, description), in DXGI's order; empty
    /// when DXGI fails.
    fn adapters() -> Vec<(u64, String)> {
        let mut out = Vec::new();
        let Ok(factory) = (unsafe { CreateDXGIFactory1::<IDXGIFactory1>() }) else {
            return out;
        };
        for index in 0..32 {
            let adapter = match unsafe { factory.EnumAdapters1(index) } {
                Ok(a) => a,
                Err(e) if e.code() == DXGI_ERROR_NOT_FOUND => break,
                Err(_) => return Vec::new(),
            };
            let mut desc = DXGI_ADAPTER_DESC1::default();
            if unsafe { adapter.GetDesc1(&mut desc) }.is_err()
                || desc.Flags & DXGI_ADAPTER_FLAG_SOFTWARE.0 as u32 != 0
            {
                continue;
            }
            let len = desc.Description.iter().position(|&c| c == 0);
            let name = String::from_utf16_lossy(&desc.Description[..len.unwrap_or(128)]);
            let luid = desc.AdapterLuid;
            let luid = (u64::from(luid.HighPart as u32) << 32) | u64::from(luid.LowPart);
            out.push((luid, name));
        }
        out
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn apfs_system_volumes_are_hidden_but_root_and_user_volumes_are_not() {
        for m in [
            "/System/Volumes/Data",
            "/System/Volumes/VM",
            "/System/Volumes/Preboot",
            "/System/Volumes/Update",
            "/System/Volumes/xarts",
            "/System/Volumes/Hardware",
        ] {
            assert!(!super::shown_disk(m), "{m}");
        }
        for m in [
            "/",
            "/Volumes/Backup",
            "/Volumes/USB Stick",
            "C:\\",
            "D:\\",
            "/home",
        ] {
            assert!(super::shown_disk(m), "{m}");
        }
        // A prefix lookalike is not the system tree.
        assert!(super::shown_disk("/System/VolumesX"));
    }

    #[test]
    fn loopback_interfaces_are_excluded_from_network_totals() {
        for n in ["lo0", "lo", "lo1"] {
            assert!(!super::counted_interface(n), "{n}");
        }
        for n in [
            "en0",
            "utun3",
            "bridge0",
            "Local Area Connection",
            "low0",
            "Ethernet",
        ] {
            assert!(super::counted_interface(n), "{n}");
        }
    }

    use super::*;

    #[test]
    fn snapshot_serialises_to_json() {
        let snap = SystemSnapshot {
            cpu_usage: 42.5,
            ram_total_mb: 16384,
            ram_used_mb: 8192,
            ram_usage: 50.0,
            gpus: vec![GpuInfo {
                name: "RTX 4090".into(),
                usage: 75.0,
            }],
            disks: vec![DiskInfo {
                name: "C:\\".into(),
                total_gb: 500.0,
                used_gb: 250.0,
                usage: 50.0,
            }],
            net: NetInfo {
                upload_bytes_sec: 1024,
                download_bytes_sec: 2048,
            },
        };
        let json = serde_json::to_string(&snap).unwrap();
        assert!(json.contains("42.5"));
        assert!(json.contains("RTX 4090"));
    }
}
