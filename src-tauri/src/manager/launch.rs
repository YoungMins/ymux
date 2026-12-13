//! Manager agent: the command line of the manager's CLI and the small state
//! file that remembers its conversation (pure).

use std::io;
use std::path::Path;

use serde::{Deserialize, Serialize};

/// The `--mcp-config` document. The token is never written here: the CLI
/// reads it from the pane's environment (`YMUX_MANAGER_TOKEN`) when it sends
/// the request.
pub fn mcp_config_json(port: u16) -> String {
    format!(
        "{{\"mcpServers\":{{\"ymux\":{{\"type\":\"http\",\"url\":\"http://127.0.0.1:{port}{path}\",\"headers\":{{\"X-Ymux-Manager-Token\":\"${{{env}}}\"}}}}}}}}",
        path = super::MCP_PATH,
        env = super::TOKEN_ENV,
    )
}

/// The argv that starts `agent` as the manager, or `None` for an agent the
/// manager cannot run on. `resume` is a conversation id already checked by
/// the caller; `flags` are the owner's extra flags, appended last.
pub fn argv(
    agent: &str,
    program: &str,
    port: u16,
    mcp_config: &Path,
    resume: Option<&str>,
    flags: &str,
) -> Option<Vec<String>> {
    let mut v = vec![program.to_string()];
    match agent {
        "claude" => {
            v.push("--dangerously-skip-permissions".into());
            if let Some(id) = resume {
                v.push("--resume".into());
                v.push(id.to_string());
            }
            v.push("--mcp-config".into());
            v.push(mcp_config.to_string_lossy().into_owned());
            v.push("--allowedTools".into());
            v.push("mcp__ymux".into());
        }
        "codex" => {
            if let Some(id) = resume {
                v.push("resume".into());
                v.push(id.to_string());
            }
            v.push("--dangerously-bypass-approvals-and-sandbox".into());
            for c in [
                format!(
                    "mcp_servers.ymux.url=\"http://127.0.0.1:{port}{}\"",
                    super::MCP_PATH
                ),
                format!(
                    "mcp_servers.ymux.env_http_headers={{\"X-Ymux-Manager-Token\"=\"{}\"}}",
                    super::TOKEN_ENV
                ),
                "mcp_servers.ymux.default_tools_approval_mode=\"approve\"".to_string(),
                "mcp_servers.ymux.tool_timeout_sec=45".to_string(),
            ] {
                v.push("-c".into());
                v.push(c);
            }
        }
        _ => return None,
    }
    v.extend(flags.split_whitespace().map(str::to_string));
    Some(v)
}

/// What `state.json` remembers: the manager's last conversation.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ManagerState {
    #[serde(default)]
    pub agent: String,
    #[serde(default)]
    pub session_id: String,
}

impl ManagerState {
    /// The saved state; a missing or unreadable file is the empty state.
    pub fn load(path: &Path) -> ManagerState {
        std::fs::read_to_string(path)
            .ok()
            .and_then(|t| serde_json::from_str(&t).ok())
            .unwrap_or_default()
    }

    pub fn save(&self, path: &Path) -> io::Result<()> {
        let text = serde_json::to_string_pretty(self).map_err(io::Error::other)?;
        crate::durable::write_atomic(path, text.as_bytes())
    }

    /// The id to resume: only for the same agent and a well-formed id.
    pub fn resume_id(&self, agent: &str) -> Option<&str> {
        (self.agent == agent && crate::agent_sessions::is_valid_session_id(&self.session_id))
            .then_some(self.session_id.as_str())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    const ID: &str = "123e4567-e89b-12d3-a456-426614174000";

    #[test]
    fn claude_argv_wires_mcp_and_bypass() {
        let cfg = PathBuf::from("/m/mcp.json");
        let v = argv("claude", "claude", 4000, &cfg, None, "--model x  --verbose").unwrap();
        assert_eq!(v[0], "claude");
        assert!(v.contains(&"--dangerously-skip-permissions".to_string()));
        let i = v.iter().position(|a| a == "--mcp-config").unwrap();
        assert_eq!(v[i + 1], cfg.to_string_lossy());
        let j = v.iter().position(|a| a == "--allowedTools").unwrap();
        assert_eq!(v[j + 1], "mcp__ymux");
        assert!(!v.contains(&"--resume".to_string()));
        assert_eq!(&v[v.len() - 3..], ["--model", "x", "--verbose"]);

        let r = argv("claude", "claude", 4000, &cfg, Some(ID), "").unwrap();
        let k = r.iter().position(|a| a == "--resume").unwrap();
        assert_eq!(r[k + 1], ID);
        assert_eq!(r.last().unwrap(), "mcp__ymux");
    }

    #[test]
    fn codex_argv_uses_env_header_and_approve() {
        let cfg = PathBuf::from("/m/mcp.json");
        let v = argv("codex", "/bin/codex", 4001, &cfg, Some(ID), "--x").unwrap();
        assert_eq!(&v[..3], ["/bin/codex", "resume", ID]);
        assert_eq!(v.last().unwrap(), "--x");
        let all = v.join("\n");
        assert!(all.contains("mcp_servers.ymux.url=\"http://127.0.0.1:4001/mcp\""));
        assert!(all.contains("env_http_headers={\"X-Ymux-Manager-Token\"=\"YMUX_MANAGER_TOKEN\"}"));
        assert!(all.contains("default_tools_approval_mode=\"approve\""));
        assert!(all.contains("tool_timeout_sec=45"));
        assert!(all.contains("--dangerously-bypass-approvals-and-sandbox"));
        let plain = argv("codex", "codex", 1, &cfg, None, "").unwrap();
        assert_eq!(plain[1], "--dangerously-bypass-approvals-and-sandbox");
        assert!(argv("agy", "agy", 1, &cfg, None, "").is_none());
        assert!(argv("gemini", "gemini", 1, &cfg, None, "").is_none());
    }

    #[test]
    fn mcp_config_has_env_placeholder_not_token() {
        let t = mcp_config_json(4242);
        let v: serde_json::Value = serde_json::from_str(&t).unwrap();
        let s = &v["mcpServers"]["ymux"];
        assert_eq!(s["type"], "http");
        assert_eq!(s["url"], "http://127.0.0.1:4242/mcp");
        assert_eq!(
            s["headers"]["X-Ymux-Manager-Token"],
            "${YMUX_MANAGER_TOKEN}"
        );
    }

    #[test]
    fn state_json_roundtrip() {
        let d = tempfile::tempdir().unwrap();
        let p = d.path().join("state.json");
        assert_eq!(ManagerState::load(&p), ManagerState::default());
        let st = ManagerState {
            agent: "claude".into(),
            session_id: ID.into(),
        };
        st.save(&p).unwrap();
        assert_eq!(ManagerState::load(&p), st);
        assert_eq!(st.resume_id("claude"), Some(ID));
        assert_eq!(st.resume_id("codex"), None);
        std::fs::write(&p, "{ not json").unwrap();
        assert_eq!(ManagerState::load(&p), ManagerState::default());
        let bad = ManagerState {
            agent: "claude".into(),
            session_id: "--x".into(),
        };
        assert_eq!(bad.resume_id("claude"), None);
    }
}
