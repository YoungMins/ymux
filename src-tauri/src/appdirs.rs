//! Where ymux keeps its own data. Debug builds honour `YMUX_DEV_CONFIG_DIR`
//! (see `scripts/dev-isolated.ps1`) so a dev build never touches an installed
//! ymux's folder; release builds ignore it. The decision lives in `ytheme`
//! (which also locates `theme.toml`); this is the crate's one entry point.

use std::path::PathBuf;

/// Replacement for `dirs::config_dir()` for ymux's own data.
pub fn config_dir() -> Option<PathBuf> {
    ytheme::base_config_dir()
}

/// Replacement for `dirs::cache_dir()` for ymux's own disposable data.
pub fn cache_dir() -> Option<PathBuf> {
    ytheme::base_cache_dir()
}
