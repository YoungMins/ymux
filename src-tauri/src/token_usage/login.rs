//! Whether a card's directory holds a usable login: file checks only (no
//! keychain, no process). Values are never logged or returned to the page.
use super::disk::read_bounded;
use serde::Deserialize;
use serde_json::Value;
use std::path::Path;

const MAX_BYTES: u64 = 1024 * 1024;
const PRESENT: &str = "credentials_present";
const ABSENT: &str = "not_detected";

#[derive(Deserialize)]
struct Credentials {
    #[serde(rename = "claudeAiOauth")]
    oauth: Option<OAuth>,
}

#[derive(Deserialize)]
struct OAuth {
    #[serde(rename = "accessToken")]
    access_token: String,
}

/// The OAuth token of a `.credentials.json` (or the keychain item of the same
/// shape). A file left after logout may hold `mcpOAuth` only.
pub(super) fn parse_claude_credentials(bytes: &[u8]) -> Option<String> {
    let token = serde_json::from_slice::<Credentials>(bytes)
        .ok()?
        .oauth?
        .access_token;
    (!token.trim().is_empty()).then_some(token)
}

/// ChatGPT tokens or an API key.
fn codex_logged_in(bytes: &[u8]) -> bool {
    let Ok(auth) = serde_json::from_slice::<Value>(bytes) else {
        return false;
    };
    let filled = |v: Option<&Value>| {
        v.and_then(Value::as_str)
            .is_some_and(|s| !s.trim().is_empty())
    };
    filled(auth.get("OPENAI_API_KEY"))
        || auth
            .get("tokens")
            .is_some_and(|t| filled(t.get("access_token")) || filled(t.get("refresh_token")))
}

/// The status of `provider`'s card from the files in `dir`. The desktop quota
/// step refines it (macOS keychain for Claude, `agy usage` for agy, which
/// keeps no login file).
pub(super) fn status(provider: &str, dir: &Path) -> &'static str {
    let file = |name: &str| read_bounded(&dir.join(name), MAX_BYTES);
    let present = match provider {
        "claude" => {
            file(".credentials.json").is_some_and(|b| parse_claude_credentials(&b).is_some())
        }
        "codex" => file("auth.json").is_some_and(|b| codex_logged_in(&b)),
        _ if dir.is_dir() => return "unknown",
        _ => false,
    };
    if present {
        PRESENT
    } else {
        ABSENT
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_card_is_logged_in_only_with_a_token_or_key() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        let write = |name: &str, text: &str| std::fs::write(dir.join(name), text).unwrap();
        assert_eq!(status("claude", dir), ABSENT);
        assert_eq!(status("codex", dir), ABSENT);
        for (text, want) in [
            (r#"{"mcpOAuth":{"x":{"accessToken":"t"}}}"#, ABSENT),
            (r#"{"claudeAiOauth":{"accessToken":" "}}"#, ABSENT),
            ("garbage", ABSENT),
            (r#"{"claudeAiOauth":{"accessToken":"example"}}"#, PRESENT),
        ] {
            write(".credentials.json", text);
            assert_eq!(status("claude", dir), want, "{text}");
        }
        for (text, want) in [
            (r#"{"OPENAI_API_KEY":null}"#, ABSENT),
            (
                r#"{"OPENAI_API_KEY":"","tokens":{"access_token":""}}"#,
                ABSENT,
            ),
            (
                r#"{"auth_mode":"apikey","OPENAI_API_KEY":"example"}"#,
                PRESENT,
            ),
            (
                r#"{"tokens":{"access_token":"example","account_id":"a"}}"#,
                PRESENT,
            ),
        ] {
            write("auth.json", text);
            assert_eq!(status("codex", dir), want, "{text}");
        }
        assert_eq!(status("agy", dir), "unknown");
        assert_eq!(status("agy", &dir.join("missing")), ABSENT);
    }
}
