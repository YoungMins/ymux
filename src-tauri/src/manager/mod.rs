//! Manager agent: an agent CLI pane that drives the other panes through an
//! MCP server. This module holds the pure pieces shared by the rest.

pub mod dispatch;
pub mod fs_tools;
pub mod launch;
#[cfg(test)]
mod live_tests;
pub mod mcp_http;
pub mod reply;
pub mod tools;

#[cfg(feature = "desktop")]
pub mod runtime;

use std::path::{Path, PathBuf};

/// Env var carrying the per-run token, set only in the manager pane.
pub const TOKEN_ENV: &str = "YMUX_MANAGER_TOKEN";
/// Header the manager's MCP client sends the token in.
pub const TOKEN_HEADER: &str = "x-ymux-manager-token";
/// Path of the MCP endpoint.
pub const MCP_PATH: &str = "/mcp";
/// Deadline for one forwarded tool call.
pub const CALL_DEADLINE_MS: u64 = 10_000;
/// Deadline for `panel_spawn` and `recipe_apply`.
pub const LONG_DEADLINE_MS: u64 = 30_000;
/// Most open panels the manager may have created.
pub const MAX_MANAGER_PANELS: usize = 24;
/// Most active chains the manager may have started.
pub const MAX_MANAGER_CHAINS: usize = 8;
/// Tool calls allowed per [`RATE_WINDOW_MS`].
pub const RATE_CALLS: usize = 30;
/// Rolling window for the call rate limit.
pub const RATE_WINDOW_MS: u64 = 10_000;

/// Where the manager's files live: `<home>/.ymux/manager`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ManagerPaths {
    pub root: PathBuf,
    pub recipes: PathBuf,
    pub mcp_config: PathBuf,
    pub state: PathBuf,
    pub claude_md: PathBuf,
    pub agents_md: PathBuf,
}

impl ManagerPaths {
    pub fn under(home: &Path) -> ManagerPaths {
        let root = crate::accounts::managed_base(Some(home))
            .unwrap_or_else(|| home.join(".ymux"))
            .join("manager");
        ManagerPaths {
            recipes: root.join("recipes"),
            mcp_config: root.join("mcp.json"),
            state: root.join("state.json"),
            claude_md: root.join("CLAUDE.md"),
            agents_md: root.join("AGENTS.md"),
            root,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn paths_live_under_dot_ymux_manager() {
        let p = ManagerPaths::under(Path::new("/h"));
        assert_eq!(p.root, Path::new("/h").join(".ymux").join("manager"));
        assert_eq!(p.recipes, p.root.join("recipes"));
        assert_eq!(p.mcp_config.file_name().unwrap(), "mcp.json");
        assert_eq!(p.state.file_name().unwrap(), "state.json");
        assert_eq!(p.claude_md.file_name().unwrap(), "CLAUDE.md");
        assert_eq!(p.agents_md.file_name().unwrap(), "AGENTS.md");
    }
}
