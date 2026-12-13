//! Loopback MCP server for the manager agent (streamable HTTP, JSON-RPC,
//! plain `application/json` replies). Follows the hook receiver's pattern
//! (CLAUDE.md rule 13): `127.0.0.1` only, a per-run token compared in
//! constant time, any `Origin` refused, bounded in time and connections,
//! and nothing on the request path may panic.
//!
//! The tools are not here: a [`Dispatch`] supplies them.

use std::io::{self, Read, Write};
use std::net::{Ipv4Addr, SocketAddr, TcpListener, TcpStream};
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use serde_json::{json, Map, Value};

use super::{MCP_PATH, TOKEN_HEADER};
use crate::hook_http::{
    bind_loopback, parse_head, remaining, tokens_equal, ConnSlot, RequestHead, MAX_HEAD,
};

/// Largest request body accepted.
pub const MAX_BODY: usize = 1024 * 1024;
/// Time to receive the head and the body together.
const READ_BUDGET: Duration = Duration::from_secs(3);
/// Time to write a reply.
const WRITE_TIMEOUT: Duration = Duration::from_secs(5);
/// Connections served at once; more are closed on accept.
const MAX_CONNS: usize = 32;
const ACCEPT_ERROR_BACKOFF: Duration = Duration::from_millis(50);
/// Most unread request bytes swallowed after a refusal, so the reply is not
/// lost to a connection reset.
const DRAIN_MAX: usize = 4 * 1024 * 1024;

const SUPPORTED_VERSIONS: [&str; 3] = ["2025-11-25", "2025-06-18", "2025-03-26"];
const DEFAULT_VERSION: &str = "2025-06-18";
const INSTRUCTIONS: &str = "You are the yMux manager: use these tools to inspect and drive the \
other panes of this yMux window. Read the CLAUDE.md or AGENTS.md in your working folder first; \
it explains the tools, the work folder and the rules you must follow.";

/// Set when the server is shutting down; long waits poll it.
#[derive(Clone, Debug, Default)]
pub struct StopFlag(Arc<AtomicBool>);

impl StopFlag {
    pub(crate) fn new() -> Self {
        Self::default()
    }
    pub fn is_set(&self) -> bool {
        self.0.load(Ordering::SeqCst)
    }
    #[cfg(test)]
    pub(crate) fn set(&self) {
        self.0.store(true, Ordering::SeqCst);
    }
}

/// What a tool produced.
#[derive(Debug, Clone, PartialEq)]
pub enum ToolOutcome {
    Ok(Value),
    /// A stable error code such as `busy`.
    Err(String),
}

/// The tools behind the server.
pub trait Dispatch: Send + Sync + 'static {
    /// The `tools` array of `tools/list`.
    fn list_tools(&self) -> Value;
    /// Run one tool. May block; waits must poll `stop` in short slices and
    /// answer `Err("stopped")` once it is set.
    fn call(&self, name: &str, args: &Value, stop: &StopFlag) -> ToolOutcome;
}

/// What to do with a request, decided from its head alone.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Verdict {
    /// Read `len` body bytes and handle them as JSON-RPC.
    Accept { len: usize },
    /// Answer this status with an empty body.
    Reject(u16),
}

fn host_ok(host: &str) -> bool {
    let Some((name, port)) = host.rsplit_once(':') else {
        return false;
    };
    (name == "127.0.0.1" || name.eq_ignore_ascii_case("localhost"))
        && !port.is_empty()
        && port.len() <= 5
        && port.bytes().all(|b| b.is_ascii_digit())
}

/// The auth decision. In order: `Origin` present, non-loopback `Host`, wrong
/// path, wrong method, missing or wrong token, no usable length, too long.
pub fn authorize(head: &RequestHead, token: &str) -> Verdict {
    if head.header("origin").is_some() {
        return Verdict::Reject(403);
    }
    if !head.header("host").is_some_and(host_ok) {
        return Verdict::Reject(403);
    }
    if head.path != MCP_PATH {
        return Verdict::Reject(404);
    }
    if head.method != "POST" {
        return Verdict::Reject(405);
    }
    if !head
        .header(TOKEN_HEADER)
        .is_some_and(|t| !token.is_empty() && tokens_equal(t, token))
    {
        return Verdict::Reject(403);
    }
    if head.header("transfer-encoding").is_some() {
        return Verdict::Reject(411);
    }
    let Some(len) = head.header("content-length") else {
        return Verdict::Reject(411);
    };
    let Ok(len) = len.parse::<usize>() else {
        return Verdict::Reject(400);
    };
    if len > MAX_BODY {
        return Verdict::Reject(413);
    }
    Verdict::Accept { len }
}

/// The MCP listener. Stopping it (or dropping it) frees the port.
pub struct McpServer {
    port: u16,
    stop: StopFlag,
}

impl McpServer {
    /// Bind `127.0.0.1:0` and serve on background threads.
    pub fn start(token: String, dispatch: Arc<dyn Dispatch>) -> io::Result<McpServer> {
        let listener = bind_loopback(0)?;
        let port = listener.local_addr()?.port();
        let stop = StopFlag::new();
        let flag = stop.clone();
        std::thread::Builder::new()
            .name("ymux-manager-http".into())
            .spawn(move || accept_loop(listener, token, dispatch, flag))?;
        Ok(McpServer { port, stop })
    }

    pub fn port(&self) -> u16 {
        self.port
    }

    /// True once [`McpServer::stop`] was called.
    pub fn stopping(&self) -> bool {
        self.stop.is_set()
    }

    /// Stop accepting, free the port and let waiting calls see the flag.
    /// Idempotent.
    pub fn stop(&self) {
        if self.stop.0.swap(true, Ordering::SeqCst) {
            return;
        }
        // Wake the accept loop so it sees the flag and drops the listener.
        let _ = TcpStream::connect_timeout(
            &SocketAddr::from((Ipv4Addr::LOCALHOST, self.port)),
            Duration::from_millis(500),
        );
    }
}

impl Drop for McpServer {
    fn drop(&mut self) {
        self.stop();
    }
}

fn accept_loop(listener: TcpListener, token: String, dispatch: Arc<dyn Dispatch>, stop: StopFlag) {
    let live = Arc::new(AtomicUsize::new(0));
    let token: Arc<str> = token.into();
    for stream in listener.incoming() {
        if stop.is_set() {
            break;
        }
        let Ok(stream) = stream else {
            std::thread::sleep(ACCEPT_ERROR_BACKOFF);
            continue;
        };
        let Some(slot) = ConnSlot::acquire(&live, MAX_CONNS) else {
            continue;
        };
        let by = Instant::now()
            .checked_add(READ_BUDGET)
            .unwrap_or_else(Instant::now);
        let (token, dispatch, stop) = (token.clone(), dispatch.clone(), stop.clone());
        let _ = std::thread::Builder::new()
            .name("ymux-manager-conn".into())
            .spawn(move || {
                let _slot = slot;
                let _ = handle(stream, &token, dispatch.as_ref(), &stop, by);
            });
    }
}

type HeadRead = io::Result<Result<Option<(Vec<u8>, Vec<u8>)>, u16>>;

/// Read until `\r\n\r\n`; returns the head and any body bytes already read.
/// `Ok(Err(status))` for an oversized head, `Ok(Ok(None))` for a client that
/// closed first.
fn read_head(stream: &mut TcpStream, deadline: Instant) -> HeadRead {
    let mut buf = Vec::with_capacity(1024);
    let mut chunk = [0u8; 2048];
    loop {
        if let Some(i) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            if i > MAX_HEAD {
                return Ok(Err(431));
            }
            let rest = buf.split_off(i + 4);
            buf.truncate(i);
            return Ok(Ok(Some((buf, rest))));
        }
        if buf.len() > MAX_HEAD {
            return Ok(Err(431));
        }
        let n = read_by(stream, &mut chunk, deadline)?;
        if n == 0 {
            return Ok(Ok(None));
        }
        buf.extend_from_slice(&chunk[..n]);
    }
}

fn read_by(stream: &mut TcpStream, buf: &mut [u8], deadline: Instant) -> io::Result<usize> {
    let left = remaining(deadline, Instant::now()).ok_or(io::ErrorKind::TimedOut)?;
    stream.set_read_timeout(Some(left))?;
    stream.read(buf)
}

fn status_text(status: u16) -> &'static str {
    match status {
        200 => "OK",
        202 => "Accepted",
        400 => "Bad Request",
        403 => "Forbidden",
        404 => "Not Found",
        405 => "Method Not Allowed",
        411 => "Length Required",
        413 => "Payload Too Large",
        431 => "Request Header Fields Too Large",
        _ => "Error",
    }
}

fn reply(stream: &mut TcpStream, status: u16, body: Option<&str>) -> io::Result<()> {
    let body = body.unwrap_or("");
    let mut head = format!(
        "HTTP/1.1 {status} {}\r\nContent-Length: {}\r\nConnection: close\r\nCache-Control: no-store\r\n",
        status_text(status),
        body.len()
    );
    if !body.is_empty() {
        head.push_str("Content-Type: application/json\r\n");
    }
    if status == 405 {
        head.push_str("Allow: POST\r\n");
    }
    head.push_str("\r\n");
    stream.set_write_timeout(Some(WRITE_TIMEOUT))?;
    stream.write_all(head.as_bytes())?;
    stream.write_all(body.as_bytes())?;
    stream.flush()
}

/// After a refusal with the body unread: close our side, swallow what the
/// client still sends (bounded), so closing does not reset the reply away.
fn drain(stream: &mut TcpStream, deadline: Instant) {
    let _ = stream.shutdown(std::net::Shutdown::Write);
    let mut chunk = [0u8; 8192];
    let mut total = 0usize;
    while total < DRAIN_MAX {
        match read_by(stream, &mut chunk, deadline) {
            Ok(0) | Err(_) => break,
            Ok(n) => total += n,
        }
    }
}

fn refuse(stream: &mut TcpStream, status: u16, by: Instant) -> io::Result<()> {
    reply(stream, status, None)?;
    drain(stream, by);
    Ok(())
}

fn handle(
    mut stream: TcpStream,
    token: &str,
    dispatch: &dyn Dispatch,
    stop: &StopFlag,
    by: Instant,
) -> io::Result<()> {
    let (bytes, mut body) = match read_head(&mut stream, by)? {
        Ok(Some(hb)) => hb,
        Ok(None) => return Ok(()),
        Err(status) => return refuse(&mut stream, status, by),
    };
    let Some(head) = parse_head(&bytes) else {
        return refuse(&mut stream, 400, by);
    };
    let len = match authorize(&head, token) {
        Verdict::Accept { len } => len,
        Verdict::Reject(status) => return refuse(&mut stream, status, by),
    };
    body.truncate(len);
    let mut chunk = [0u8; 8192];
    while body.len() < len {
        let n = read_by(&mut stream, &mut chunk, by)?;
        if n == 0 {
            return Ok(());
        }
        let take = n.min(len - body.len());
        body.extend_from_slice(&chunk[..take]);
    }
    // The call itself is not under the read budget: the dispatcher owns its
    // deadline and watches the stop flag.
    match rpc(&body, dispatch, stop) {
        Some(out) => reply(&mut stream, 200, Some(&out.to_string())),
        None => reply(&mut stream, 202, None),
    }
}

fn rpc_error(id: Value, code: i64, message: &str) -> Value {
    json!({"jsonrpc": "2.0", "id": id, "error": {"code": code, "message": message}})
}

fn rpc_ok(id: Value, result: Value) -> Value {
    json!({"jsonrpc": "2.0", "id": id, "result": result})
}

/// One JSON-RPC message in, the reply out; `None` for a notification.
fn rpc(body: &[u8], dispatch: &dyn Dispatch, stop: &StopFlag) -> Option<Value> {
    let Ok(text) = std::str::from_utf8(body) else {
        return Some(rpc_error(Value::Null, -32700, "parse error"));
    };
    let Ok(msg) = serde_json::from_str::<Value>(text) else {
        return Some(rpc_error(Value::Null, -32700, "parse error"));
    };
    let Value::Object(msg) = msg else {
        return Some(rpc_error(Value::Null, -32600, "invalid request"));
    };
    let id = msg.get("id").cloned()?; // no id: a notification
    if !matches!(id, Value::String(_) | Value::Number(_) | Value::Null) {
        return Some(rpc_error(Value::Null, -32600, "invalid request"));
    }
    let Some(method) = msg.get("method").and_then(Value::as_str) else {
        return Some(rpc_error(id, -32600, "invalid request"));
    };
    let params = msg.get("params");
    if stop.is_set() {
        // No new work once the server is stopping.
        return Some(if method == "tools/call" {
            rpc_ok(id, render(ToolOutcome::Err("stopped".into())))
        } else {
            rpc_error(id, -32000, "server stopping")
        });
    }
    Some(match method {
        "initialize" => {
            let asked = params
                .and_then(|p| p.get("protocolVersion"))
                .and_then(Value::as_str)
                .filter(|v| SUPPORTED_VERSIONS.contains(v))
                .unwrap_or(DEFAULT_VERSION);
            rpc_ok(
                id,
                json!({
                    "protocolVersion": asked,
                    "capabilities": {"tools": {"listChanged": false}},
                    "serverInfo": {"name": "ymux", "version": env!("CARGO_PKG_VERSION")},
                    "instructions": INSTRUCTIONS,
                }),
            )
        }
        "ping" => rpc_ok(id, json!({})),
        "tools/list" => match catch_unwind(AssertUnwindSafe(|| dispatch.list_tools())) {
            Ok(tools) => rpc_ok(id, json!({"tools": tools})),
            Err(_) => rpc_error(id, -32603, "internal error"),
        },
        "tools/call" => tools_call(id, params, dispatch, stop),
        _ => rpc_error(id, -32601, "method not found"),
    })
}

fn tools_call(
    id: Value,
    params: Option<&Value>,
    dispatch: &dyn Dispatch,
    stop: &StopFlag,
) -> Value {
    let Some(name) = params.and_then(|p| p.get("name")).and_then(Value::as_str) else {
        return rpc_error(id, -32602, "invalid params");
    };
    let args = match params.and_then(|p| p.get("arguments")) {
        None | Some(Value::Null) => Value::Object(Map::new()),
        Some(v @ Value::Object(_)) => v.clone(),
        Some(_) => return rpc_error(id, -32602, "invalid params"),
    };
    let outcome = catch_unwind(AssertUnwindSafe(|| dispatch.call(name, &args, stop)))
        .unwrap_or_else(|_| ToolOutcome::Err("internal".into()));
    rpc_ok(id, render(outcome))
}

fn render(outcome: ToolOutcome) -> Value {
    match outcome {
        ToolOutcome::Ok(v) => json!({
            "content": [{"type": "text", "text": v.to_string()}],
            "structuredContent": v,
            "isError": false,
        }),
        ToolOutcome::Err(code) => json!({
            "content": [{"type": "text", "text": json!({"error": code}).to_string()}],
            "isError": true,
        }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::hook_http::{bind_loopback, new_token};
    use serde_json::{json, Value};
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::mpsc;
    use std::sync::Arc;
    use std::time::{Duration, Instant};

    struct Fake {
        entered: Arc<AtomicBool>,
    }

    impl Dispatch for Fake {
        fn list_tools(&self) -> Value {
            json!([{"name": "echo"}, {"name": "slow"}])
        }
        fn call(&self, name: &str, args: &Value, stop: &StopFlag) -> ToolOutcome {
            match name {
                "echo" => ToolOutcome::Ok(args.clone()),
                "slow" => {
                    self.entered.store(true, Ordering::SeqCst);
                    while !stop.is_set() {
                        std::thread::sleep(Duration::from_millis(20));
                    }
                    ToolOutcome::Err("stopped".into())
                }
                _ => ToolOutcome::Err("unknown_tool".into()),
            }
        }
    }

    fn start() -> (McpServer, String, Arc<AtomicBool>) {
        let token = new_token();
        let entered = Arc::new(AtomicBool::new(false));
        let s = McpServer::start(
            token.clone(),
            Arc::new(Fake {
                entered: entered.clone(),
            }),
        )
        .unwrap();
        (s, token, entered)
    }

    fn is_closed(r: io::Result<usize>) -> bool {
        match r {
            Ok(n) => n == 0,
            Err(e) => !matches!(
                e.kind(),
                io::ErrorKind::WouldBlock | io::ErrorKind::TimedOut
            ),
        }
    }

    struct Reply {
        status: u16,
        body: String,
    }

    fn read_reply(s: &mut TcpStream) -> Option<Reply> {
        let mut buf = Vec::new();
        let _ = s.read_to_end(&mut buf);
        let text = String::from_utf8_lossy(&buf).to_string();
        let (head, body) = text.split_once("\r\n\r\n")?;
        let status = head.split(' ').nth(1)?.parse().ok()?;
        Some(Reply {
            status,
            body: body.to_string(),
        })
    }

    fn raw(port: u16, bytes: &[u8]) -> Option<Reply> {
        let mut s = TcpStream::connect(("127.0.0.1", port)).unwrap();
        s.set_read_timeout(Some(Duration::from_secs(6))).unwrap();
        let _ = s.write_all(bytes);
        read_reply(&mut s)
    }

    fn request(
        method: &str,
        path: &str,
        extra: &[(&str, &str)],
        body: &[u8],
        port: u16,
    ) -> Vec<u8> {
        let mut h = format!("{method} {path} HTTP/1.1\r\n");
        if !extra.iter().any(|(k, _)| k.eq_ignore_ascii_case("host")) {
            h.push_str(&format!("Host: 127.0.0.1:{port}\r\n"));
        }
        for (k, v) in extra {
            h.push_str(&format!("{k}: {v}\r\n"));
        }
        if !extra.iter().any(|(k, _)| {
            k.eq_ignore_ascii_case("content-length") || k.eq_ignore_ascii_case("transfer-encoding")
        }) {
            h.push_str(&format!("Content-Length: {}\r\n", body.len()));
        }
        h.push_str("\r\n");
        let mut v = h.into_bytes();
        v.extend_from_slice(body);
        v
    }

    fn rpc(port: u16, token: &str, body: &Value) -> Reply {
        let req = request(
            "POST",
            "/mcp",
            &[
                ("X-Ymux-Manager-Token", token),
                ("Content-Type", "application/json"),
            ],
            body.to_string().as_bytes(),
            port,
        );
        raw(port, &req).expect("reply")
    }

    fn json_of(r: &Reply) -> Value {
        serde_json::from_str(&r.body).unwrap_or_else(|_| panic!("not json: {:?}", r.body))
    }

    #[test]
    fn initialize_then_list_then_call() {
        let (s, token, _) = start();
        let p = s.port();
        let r = rpc(
            p,
            &token,
            &json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26"}}),
        );
        assert_eq!(r.status, 200);
        let v = json_of(&r);
        assert_eq!(v["result"]["serverInfo"]["name"], "ymux");
        assert_eq!(v["result"]["protocolVersion"], "2025-03-26");
        assert_eq!(v["id"], 1);

        let r = rpc(
            p,
            &token,
            &json!({"jsonrpc":"2.0","method":"notifications/initialized"}),
        );
        assert_eq!(r.status, 202);
        assert!(r.body.is_empty());

        let r = rpc(
            p,
            &token,
            &json!({"jsonrpc":"2.0","id":2,"method":"tools/list"}),
        );
        assert!(json_of(&r)["result"]["tools"].to_string().contains("echo"));

        let r = rpc(
            p,
            &token,
            &json!({"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"echo","arguments":{"x":1}}}),
        );
        let v = json_of(&r);
        assert_eq!(v["result"]["structuredContent"], json!({"x":1}));
        assert_eq!(v["result"]["isError"], false);
        assert_eq!(v["result"]["content"][0]["text"], "{\"x\":1}");

        let r = rpc(
            p,
            &token,
            &json!({"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"nope"}}),
        );
        let v = json_of(&r);
        assert_eq!(v["result"]["isError"], true);
        assert_eq!(
            v["result"]["content"][0]["text"],
            "{\"error\":\"unknown_tool\"}"
        );

        let r = rpc(p, &token, &json!({"jsonrpc":"2.0","id":5,"method":"ping"}));
        assert_eq!(json_of(&r)["result"], json!({}));
        let r = rpc(p, &token, &json!({"jsonrpc":"2.0","id":6,"method":"bogus"}));
        assert_eq!(json_of(&r)["error"]["code"], -32601);
        let r = rpc(
            p,
            &token,
            &json!({"jsonrpc":"2.0","id":7,"method":"tools/call","params":{}}),
        );
        assert_eq!(json_of(&r)["error"]["code"], -32602);
    }

    fn head(method: &str, path: &str, hs: &[(&str, &str)]) -> RequestHead {
        RequestHead {
            method: method.into(),
            path: path.into(),
            headers: hs
                .iter()
                .map(|(k, v)| (k.to_ascii_lowercase(), v.to_string()))
                .collect(),
        }
    }

    #[test]
    fn authorize_combined_failures_follow_the_order() {
        let host = ("host", "127.0.0.1:1");
        let tok = ("x-ymux-manager-token", "right");
        let big = ("content-length", "2097152");
        let cases: Vec<(RequestHead, Verdict)> = vec![
            (
                head("POST", "/other", &[host, tok, ("origin", "http://e")]),
                Verdict::Reject(403),
            ),
            (
                head("GET", "/mcp", &[host, ("x-ymux-manager-token", "bad")]),
                Verdict::Reject(405),
            ),
            (
                head(
                    "POST",
                    "/mcp",
                    &[("host", "example.com"), ("x-ymux-manager-token", "bad")],
                ),
                Verdict::Reject(403),
            ),
            (head("POST", "/mcp", &[host, big]), Verdict::Reject(403)),
            (
                head("POST", "/mcp", &[host, tok, big]),
                Verdict::Reject(413),
            ),
            (
                head("POST", "/mcp", &[host, tok, ("content-length", "5")]),
                Verdict::Accept { len: 5 },
            ),
        ];
        for (h, want) in cases {
            assert_eq!(authorize(&h, "right"), want, "{h:?}");
        }
    }

    #[test]
    fn stopping_server_does_no_new_work_and_bad_ids_are_refused() {
        let stop = StopFlag::new();
        let d = Fake {
            entered: Arc::new(AtomicBool::new(false)),
        };
        let call = br#"{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"echo","arguments":{}}}"#;
        let v = super::rpc(call, &d, &stop).unwrap();
        assert_eq!(v["result"]["isError"], false);
        stop.set();
        let v = super::rpc(call, &d, &stop).unwrap();
        assert_eq!(v["result"]["isError"], true);
        assert!(v["result"]["content"][0]["text"]
            .as_str()
            .unwrap()
            .contains("stopped"));
        let v = super::rpc(br#"{"jsonrpc":"2.0","id":2,"method":"ping"}"#, &d, &stop).unwrap();
        assert!(v.get("error").is_some());
        let v = super::rpc(
            br#"{"jsonrpc":"2.0","id":{"a":1},"method":"ping"}"#,
            &d,
            &StopFlag::new(),
        )
        .unwrap();
        assert_eq!(v["error"]["code"], -32600);
    }

    struct Panicky;
    impl Dispatch for Panicky {
        fn list_tools(&self) -> Value {
            panic!("boom")
        }
        fn call(&self, _: &str, _: &Value, _: &StopFlag) -> ToolOutcome {
            panic!("boom")
        }
    }

    #[test]
    fn a_panicking_dispatcher_is_answered_not_fatal() {
        let stop = StopFlag::new();
        let v = super::rpc(br#"{"id":1,"method":"tools/list"}"#, &Panicky, &stop).unwrap();
        assert_eq!(v["error"]["code"], -32603);
        let v = super::rpc(
            br#"{"id":1,"method":"tools/call","params":{"name":"x"}}"#,
            &Panicky,
            &stop,
        )
        .unwrap();
        assert!(v["result"]["content"][0]["text"]
            .as_str()
            .unwrap()
            .contains("internal"));
    }

    #[test]
    fn auth_order() {
        let (s, token, _) = start();
        let p = s.port();
        let body = b"{}";
        let tok = ("X-Ymux-Manager-Token", token.as_str());
        let status = |path: &str, method: &str, extra: &[(&str, &str)]| {
            raw(p, &request(method, path, extra, body, p)).map(|r| r.status)
        };
        assert_eq!(
            status("/mcp", "POST", &[tok, ("Origin", "http://evil")]),
            Some(403)
        );
        assert_eq!(
            status("/mcp", "POST", &[("X-Ymux-Manager-Token", "wrong")]),
            Some(403)
        );
        assert_eq!(status("/mcp", "POST", &[]), Some(403));
        assert_eq!(
            status("/mcp", "POST", &[tok, ("Host", "example.com")]),
            Some(403)
        );
        assert_eq!(status("/mcp", "GET", &[tok]), Some(405));
        assert_eq!(status("/mcp", "DELETE", &[tok]), Some(405));
        assert_eq!(status("/other", "POST", &[tok]), Some(404));
    }

    #[test]
    fn shutdown_answers_waiting_calls_and_frees_port() {
        let (s, token, entered) = start();
        let p = s.port();
        let (tx, rx) = mpsc::channel();
        std::thread::spawn(move || {
            let r = rpc(
                p,
                &token,
                &json!({"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"slow"}}),
            );
            let _ = tx.send(r);
        });
        let t0 = Instant::now();
        while !entered.load(Ordering::SeqCst) {
            assert!(t0.elapsed() < Duration::from_secs(3), "call never started");
            std::thread::sleep(Duration::from_millis(10));
        }
        s.stop();
        assert!(s.stopping());
        let r = rx
            .recv_timeout(Duration::from_secs(2))
            .expect("reply in 2 s");
        let v = json_of(&r);
        assert_eq!(v["result"]["isError"], true);
        assert!(v["result"]["content"][0]["text"]
            .as_str()
            .unwrap()
            .contains("stopped"));
        s.stop(); // idempotent
        let t0 = Instant::now();
        loop {
            match bind_loopback(p) {
                Ok(_) => break,
                Err(e) => {
                    assert!(t0.elapsed() < Duration::from_secs(2), "port not freed: {e}");
                    std::thread::sleep(Duration::from_millis(50));
                }
            }
        }
    }

    #[test]
    fn hostile_requests_never_panic() {
        let (s, token, _) = start();
        let p = s.port();
        let tok = ("X-Ymux-Manager-Token", token.as_str());

        let r = rpc(
            p,
            &token,
            &json!([{"jsonrpc":"2.0","id":1,"method":"ping"}]),
        );
        assert_eq!(json_of(&r)["error"]["code"], -32600);

        let big = vec![b'a'; 2 * 1024 * 1024];
        let r = raw(p, &request("POST", "/mcp", &[tok], &big, p)).expect("413 reply");
        assert_eq!(r.status, 413);

        let r = raw(
            p,
            &request(
                "POST",
                "/mcp",
                &[tok, ("Transfer-Encoding", "chunked")],
                b"0\r\n\r\n",
                p,
            ),
        )
        .unwrap();
        assert_eq!(r.status, 411);
        let r = raw(
            p,
            format!("POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:{p}\r\nX-Ymux-Manager-Token: {token}\r\n\r\n")
                .as_bytes(),
        )
        .unwrap();
        assert_eq!(r.status, 411);

        let r = raw(p, &request("POST", "/mcp", &[tok], &[0xff, 0xfe, 0xfd], p)).unwrap();
        assert_eq!(json_of(&r)["error"]["code"], -32700);
        let r = raw(p, &request("POST", "/mcp", &[tok], b"{not json", p)).unwrap();
        assert_eq!(json_of(&r)["error"]["code"], -32700);
        let r = raw(p, b"garbage\r\n\r\n").unwrap();
        assert_eq!(r.status, 400);

        // Body shorter than Content-Length, then idle: closed by the deadline.
        let mut c = TcpStream::connect(("127.0.0.1", p)).unwrap();
        c.set_read_timeout(Some(Duration::from_secs(6))).unwrap();
        let t0 = Instant::now();
        c.write_all(&request(
            "POST",
            "/mcp",
            &[tok, ("Content-Length", "100")],
            b"short",
            p,
        ))
        .unwrap();
        let mut buf = [0u8; 64];
        assert!(is_closed(c.read(&mut buf)));
        assert!(
            t0.elapsed() < Duration::from_millis(4500),
            "{:?}",
            t0.elapsed()
        );

        // 40 idle connections: the 33rd and later are closed on accept.
        let idle: Vec<TcpStream> = (0..40)
            .map(|_| TcpStream::connect(("127.0.0.1", p)).unwrap())
            .collect();
        std::thread::sleep(Duration::from_millis(300));
        let mut closed_late = 0;
        for mut c in idle.iter().skip(32) {
            c.set_read_timeout(Some(Duration::from_millis(500)))
                .unwrap();
            if is_closed(c.read(&mut buf)) {
                closed_late += 1;
            }
        }
        // Connection 0 holds a slot and is still open: its read just times out.
        let mut first = &idle[0];
        first
            .set_read_timeout(Some(Duration::from_millis(200)))
            .unwrap();
        assert!(!is_closed(first.read(&mut buf)));
        // Err includes a timeout only if the read gave nothing; a timeout
        // would also take 500 ms, so require every one closed quickly.
        assert_eq!(closed_late, 8);
        drop(idle);

        // Still serving once the idle ones are gone.
        let t0 = Instant::now();
        loop {
            let ok = std::panic::catch_unwind(|| {
                rpc(
                    p,
                    &token,
                    &json!({"jsonrpc":"2.0","id":9,"method":"initialize"}),
                )
            });
            if let Ok(r) = ok {
                if r.status == 200 {
                    break;
                }
            }
            assert!(
                t0.elapsed() < Duration::from_secs(5),
                "server stopped answering"
            );
            std::thread::sleep(Duration::from_millis(100));
        }
    }
}
