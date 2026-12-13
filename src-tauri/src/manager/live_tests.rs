//! Live-check harness (ignored): serves the real [`McpServer`] with a stub
//! dispatcher so the real Claude Code / Codex CLIs can be pointed at it by
//! hand. Nothing here runs in a normal test pass.
//!
//! `cargo test --no-default-features --lib -p ymux -- --ignored serve_for_cli --nocapture`
//!
//! The file named by `YMUX_LIVE_OUT` (default: temp dir) receives
//! `<port>\n<token>\n`; a logging front proxy listens on the printed port
//! and records each request (method, path, JSON-RPC method, tool name, and
//! whether the token header matched). The token is never logged.

use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde_json::{json, Value};

use super::mcp_http::{Dispatch, McpServer, StopFlag, ToolOutcome};
use super::tools;
use crate::hook_http::new_token;

type Log = Arc<Mutex<Vec<String>>>;

fn say(log: &Log, line: String) {
    println!("{line}");
    if let Ok(mut l) = log.lock() {
        l.push(line);
    }
}

struct Stub {
    log: Log,
}

impl Dispatch for Stub {
    fn list_tools(&self) -> Value {
        let t = tools::catalog();
        let n = t.as_array().map_or(0, Vec::len);
        say(&self.log, format!("dispatch: list_tools -> {n} tools"));
        t
    }
    fn call(&self, name: &str, args: &Value, _stop: &StopFlag) -> ToolOutcome {
        say(&self.log, format!("dispatch: call {name} args={args}"));
        match name {
            "workspace_list" => ToolOutcome::Ok(json!({"workspaces": []})),
            _ => ToolOutcome::Err("unknown_tool".into()),
        }
    }
}

/// Read one HTTP request (head + Content-Length body) as raw bytes, and the
/// offset where the body starts.
fn read_request(s: &mut TcpStream) -> Option<(Vec<u8>, usize)> {
    let mut buf = Vec::new();
    let mut chunk = [0u8; 4096];
    loop {
        if let Some(i) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            let head = String::from_utf8_lossy(&buf[..i]).to_ascii_lowercase();
            let len = head
                .lines()
                .find_map(|l| l.strip_prefix("content-length:"))
                .and_then(|v| v.trim().parse::<usize>().ok())
                .unwrap_or(0);
            while buf.len() < i + 4 + len {
                let n = s.read(&mut chunk).ok()?;
                if n == 0 {
                    break;
                }
                buf.extend_from_slice(&chunk[..n]);
            }
            return Some((buf, i + 4));
        }
        let n = s.read(&mut chunk).ok()?;
        if n == 0 {
            return None;
        }
        buf.extend_from_slice(&chunk[..n]);
    }
}

fn describe(req: &[u8], body_at: usize, token: &str) -> String {
    let head = String::from_utf8_lossy(&req[..body_at.saturating_sub(4)]).into_owned();
    let mut lines = head.lines();
    let first = lines.next().unwrap_or("").to_string();
    let mut token_hdr = "absent";
    let mut origin = false;
    for l in lines {
        if let Some((k, v)) = l.split_once(':') {
            let k = k.trim().to_ascii_lowercase();
            if k == super::TOKEN_HEADER {
                token_hdr = if v.trim() == token {
                    "match"
                } else {
                    "MISMATCH"
                };
            } else if k == "origin" {
                origin = true;
            }
        }
    }
    let body: Value = serde_json::from_slice(&req[body_at.min(req.len())..]).unwrap_or(Value::Null);
    let method = body.get("method").and_then(Value::as_str).unwrap_or("-");
    let tool = body
        .pointer("/params/name")
        .and_then(Value::as_str)
        .unwrap_or("");
    format!("http: {first} | rpc={method} {tool} | token_header={token_hdr} origin={origin}")
}

fn proxy_conn(mut c: TcpStream, upstream: u16, token: &str, log: &Log) {
    let _ = c.set_read_timeout(Some(Duration::from_secs(10)));
    let Some((req, body_at)) = read_request(&mut c) else {
        return;
    };
    say(log, describe(&req, body_at, token));
    let Ok(mut u) = TcpStream::connect(("127.0.0.1", upstream)) else {
        return;
    };
    let _ = u.set_read_timeout(Some(Duration::from_secs(60)));
    if u.write_all(&req).is_err() {
        return;
    }
    let mut resp = Vec::new();
    let _ = u.read_to_end(&mut resp);
    let status = String::from_utf8_lossy(&resp)
        .lines()
        .next()
        .unwrap_or("")
        .to_string();
    say(log, format!("http: -> {status}"));
    let _ = c.write_all(&resp);
}

#[test]
#[ignore = "live harness: serves for 120 s so a real CLI can connect"]
fn serve_for_cli() {
    let log: Log = Arc::default();
    let token = new_token();
    let server = McpServer::start(token.clone(), Arc::new(Stub { log: log.clone() })).unwrap();
    let front = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = front.local_addr().unwrap().port();
    front.set_nonblocking(true).unwrap();

    let out = std::env::var_os("YMUX_LIVE_OUT")
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|| std::env::temp_dir().join("ymux-live-port.txt"));
    std::fs::write(&out, format!("{port}\n{token}\n")).unwrap();
    println!("serving on 127.0.0.1:{port}; info in {}", out.display());

    let secs = std::env::var("YMUX_LIVE_SECS")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(120u64);
    let end = Instant::now() + Duration::from_secs(secs);
    while Instant::now() < end {
        match front.accept() {
            Ok((c, _)) => {
                let (up, tok, lg) = (server.port(), token.clone(), log.clone());
                std::thread::spawn(move || proxy_conn(c, up, &tok, &lg));
            }
            Err(_) => std::thread::sleep(Duration::from_millis(20)),
        }
    }
    let _ = std::fs::remove_file(&out);
    server.stop();
}
