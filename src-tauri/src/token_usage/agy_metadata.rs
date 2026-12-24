//! Which workspace each agy conversation belongs to. The transcripts record no
//! cwd; `<agy dir>/cache/conversation_metadata.json` does.
use serde_json::Value;
use std::collections::HashMap;

/// Conversation id -> first workspace path, for those that have one. `None`
/// when the file is not the expected JSON.
pub(super) fn projects(bytes: &[u8]) -> Option<HashMap<String, String>> {
    let root: Value = serde_json::from_slice(bytes).ok()?;
    let conversations = root.get("conversations")?.as_object()?;
    Some(
        conversations
            .iter()
            .filter_map(|(id, c)| {
                let uri = c.get("summary")?.get("WorkspaceURIs")?.get(0)?.as_str()?;
                Some((id.clone(), path_of(uri)?))
            })
            .collect(),
    )
}

/// A `file://` URI as a path label. The spelling follows the URI's own syntax
/// (a drive or a host is a Windows path), never the OS this runs on.
fn path_of(uri: &str) -> Option<String> {
    let rest = uri.strip_prefix("file://")?;
    let slash = rest.find('/')?;
    let (host, path) = rest.split_at(slash);
    let path = percent_decode(path)?;
    if path.len() > 4096 || path.chars().any(char::is_control) {
        return None;
    }
    if !host.is_empty() && host != "localhost" {
        return Some(format!(r"\\{host}{}", path.replace('/', r"\")));
    }
    let b = path.as_bytes();
    if b.len() >= 3 && b[0] == b'/' && b[1].is_ascii_alphabetic() && b[2] == b':' {
        return Some(path[1..].replace('/', r"\"));
    }
    Some(path)
}

/// `%HH` escapes to bytes; anything else (a lone `%` included) stays.
fn percent_decode(s: &str) -> Option<String> {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        let escaped = (bytes[i] == b'%')
            .then(|| bytes.get(i + 1..i + 3))
            .flatten()
            .filter(|h| h.iter().all(u8::is_ascii_hexdigit))
            .and_then(|h| u8::from_str_radix(std::str::from_utf8(h).ok()?, 16).ok());
        match escaped {
            Some(byte) => {
                out.push(byte);
                i += 3;
            }
            None => {
                out.push(bytes[i]);
                i += 1;
            }
        }
    }
    String::from_utf8(out).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn workspace_uris_become_paths_and_junk_is_ignored() {
        let json = br#"{"conversations":{
            "a":{"summary":{"WorkspaceURIs":["file:///C:/Git/Capy%20Spa","file:///x"]}},
            "b":{"summary":{"WorkspaceURIs":["file:///home/u/%ED%95%9C"]}},
            "c":{"summary":{"WorkspaceURIs":["file://wsl.localhost/U/home"]}},
            "d":{"summary":{}},
            "e":{"is_internal":true},
            "f":{"summary":{"WorkspaceURIs":["https://x/y"]}},
            "g":{"summary":{"WorkspaceURIs":[7]}}
        }}"#;
        let got = projects(json).expect("metadata");
        assert_eq!(got.len(), 3);
        assert_eq!(got["a"], r"C:\Git\Capy Spa");
        assert_eq!(got["b"], "/home/u/\u{d55c}");
        assert_eq!(got["c"], r"\\wsl.localhost\U\home");
        assert!(projects(b"not json").is_none());
        assert!(projects(b"{}").is_none());
    }
}
