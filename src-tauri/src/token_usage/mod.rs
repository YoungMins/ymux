mod aggregate;
mod agy_metadata;
// Run and cached by the desktop build only; parsed and tested everywhere.
#[cfg_attr(not(feature = "desktop"), allow(dead_code))]
mod agy_quota;
#[cfg(test)]
mod agy_tests;
mod background;
#[cfg(feature = "desktop")]
mod codex_quota;
mod collect;
mod disk;
#[cfg(test)]
mod final_tests;
#[cfg(test)]
mod harden2_tests;
#[cfg(test)]
mod harden_tests;
mod index;
#[cfg(test)]
mod index_tests;
mod login;
mod model;
mod parse;
#[cfg(feature = "desktop")]
pub mod quota;
#[cfg(feature = "desktop")]
mod quota_cache;
#[cfg(test)]
mod real_tests;
#[cfg(test)]
mod retire_tests;
mod retired;
#[cfg(test)]
mod storage_tests;
#[cfg(test)]
mod tests;

pub use background::{
    allowed as background_allowed, shutdown as shutdown_background, start as start_background,
    DEV_ENV as BACKGROUND_DEV_ENV,
};
pub use collect::{
    collect, collect_from, collect_from_roots, covers, refresh_after_delete, refresh_for_delete,
    scan_roots, ScanRoot,
};
pub use model::{HourBucket, ProviderUsage, Quota, TokenSnapshot, TokenTotals, UsageRow};
