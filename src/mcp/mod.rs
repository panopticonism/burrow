//! Claude connections: an MCP server at `POST /mcp` (Streamable HTTP), so Claude Code, Claude Desktop
//! (through the extension from `GET /api/claude/extension`) and other MCP clients can read and write
//! notes.
//!
//! A connection is an access token an account creates in Settings → Claude (`.burrow/mcp.json` keeps
//! only its SHA-256). It acts as that account, with two limits: password-locked folders stay locked,
//! and it can read, search, create, append, replace exact text, move, comment and restore versions
//! (never share or rewrite a page wholesale, nor delete, except to put in the trash a page it made
//! itself in the last day that nobody changed since) A read-only connection gets the read tools only.
//! Every write goes through `write_versioned`, so history keeps the text from before it, labelled
//! "… · via <connection name>".
//!
//! Protocol: 2026-07-28 (stateless, per-request `_meta`), and the earlier `initialize`-based
//! revisions for older clients. Nothing is kept between requests: no sessions, no streams.
//!
//! Beside this file: `conn` (connections and their tokens), `ext` (the Claude Desktop extension) and
//! `tools` (what each tool does), with `upload` and `made`. Here: the endpoint.

use std::collections::HashMap;
use std::fs;
use std::io;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, OnceLock};

use axum::Json;
use axum::body::Bytes;
use axum::extract::{Query, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};

use crate::pagetext::{append, db_text, fill_template, renamed_heading, replace_once, with_props};
use crate::AppState;
use crate::api::{blocking, client_path, note_real, read_note, write_versioned};
use crate::auth::{SessionKind, ct_eq, digest, hex, new_token, now};
use crate::error::{ApiError, ApiResult, J};
use crate::history::Writer;
use crate::notes::{basename, parent, resolve, version};
use crate::shares::Scope;

type St = State<Arc<AppState>>;

const FILE: &str = ".burrow/mcp.json";
pub const MODERN: &str = "2026-07-28";
const LEGACY: [&str; 3] = ["2025-11-25", "2025-06-18", "2025-03-26"];
const TOKEN_PREFIX: &str = "burrow_";
const MAX_PER_ACCOUNT: usize = 20;
const MAX_NAME: usize = 60;
/// A page Claude writes, at most.
const MAX_NOTE: usize = 1024 * 1024;
/// Text one answer holds, about (Claude Code takes 25,000 tokens and files away what's over 50,000
/// characters).
const MAX_TEXT: usize = 40_000;
/// `list_notes` lines, at most.
const MAX_LIST: usize = 2000;
const TO_OWNER: &str = "owner";

mod conn;
mod ext;
mod made;
mod tools;
mod upload;

pub(crate) use conn::*;
pub(crate) use ext::*;
pub(crate) use upload::{get_file, put_file};
use tools::*;


// ---------- the endpoint ----------

fn rpc_error(id: &Value, code: i64, message: &str, data: Option<Value>) -> Value {
    let mut e = json!({ "code": code, "message": message });
    if let Some(d) = data {
        e["data"] = d;
    }
    let mut v = json!({ "jsonrpc": "2.0", "error": e });
    if !id.is_null() {
        v["id"] = id.clone();
    }
    v
}

fn reply(status: StatusCode, body: Value) -> Response {
    (status, Json(body)).into_response()
}

fn unauthorized(why: &str) -> Response {
    let mut r = reply(StatusCode::UNAUTHORIZED, json!({ "error": why }));
    r.headers_mut().insert(header::WWW_AUTHENTICATE, HeaderValue::from_static("Bearer realm=\"Burrow\""));
    r
}

/// `Mcp-Name` and `Mcp-Param-*` values may be `=?base64?…?=`.
fn header_value(h: &HeaderMap, name: &str) -> Option<String> {
    let v = h.get(name)?.to_str().ok()?.trim();
    if let Some(b) = v.strip_prefix("=?base64?").and_then(|r| r.strip_suffix("?=")) {
        return crate::push::b64d(b).and_then(|b| String::from_utf8(b).ok());
    }
    Some(v.to_string())
}

/// A browser page must never drive this (DNS rebinding): an `Origin` is fine only if it's this server.
fn origin_ok(h: &HeaderMap) -> bool {
    let Some(o) = h.get(header::ORIGIN) else { return true };
    let host = h.get(header::HOST).and_then(|v| v.to_str().ok()).unwrap_or("");
    o.to_str().ok().and_then(|o| o.split_once("://")).is_some_and(|(_, rest)| !host.is_empty() && rest == host)
}

fn server_info() -> Value {
    json!({ "name": "Burrow", "version": env!("CARGO_PKG_VERSION") })
}

/// Burrow's app icon (web/icons, made by scripts/icons.mjs): 512 px in the Desktop extension, 192 px
/// as a data URI where the server describes itself (`initialize`, `server/discover`).
const ICON_512: &[u8] = include_bytes!("../../web/icons/icon-512.png");
const ICON_192: &[u8] = include_bytes!("../../web/icons/icon-192.png");

/// Standard, padded base64 (`push::b64e` is the unpadded URL-safe kind).
fn b64_std(b: &[u8]) -> String {
    let mut s: String = crate::push::b64e(b).chars().map(|c| match c { '-' => '+', '_' => '/', c => c }).collect();
    while !s.len().is_multiple_of(4) {
        s.push('=');
    }
    s
}

/// `server_info` with a title and the icon.
fn server_info_full() -> Value {
    let mut v = server_info();
    v["title"] = json!("Burrow");
    v["icons"] = json!([{ "src": format!("data:image/png;base64,{}", b64_std(ICON_192)), "mimeType": "image/png", "sizes": ["192x192"] }]);
    v
}

fn supported() -> Value {
    json!([MODERN, LEGACY[0], LEGACY[1], LEGACY[2]])
}

/// `GET` / `DELETE /mcp`: no streams, no sessions.
pub async fn not_allowed() -> Response {
    let mut r = StatusCode::METHOD_NOT_ALLOWED.into_response();
    r.headers_mut().insert(header::ALLOW, HeaderValue::from_static("POST"));
    r
}

/// `POST /mcp`.
pub async fn post(State(st): St, headers: HeaderMap, body: Bytes) -> Response {
    if !origin_ok(&headers) {
        return reply(StatusCode::FORBIDDEN, rpc_error(&Value::Null, -32600, "Origin not allowed", None));
    }
    let token = headers.get(header::AUTHORIZATION).and_then(|v| v.to_str().ok()).and_then(|v| v.strip_prefix("Bearer ")).map(str::trim);
    let Some(token) = token else { return unauthorized("Add an access token from Burrow (Settings → Claude) as: Authorization: Bearer <token>") };
    let st2 = st.clone();
    let tok = token.to_string();
    let Some(mut conn) = tokio::task::spawn_blocking(move || find(&st2, &tok)).await.ok().flatten() else {
        return unauthorized("This access token is wrong or was revoked.");
    };
    let https = st.secure || header_value(&headers, "x-forwarded-proto").is_some_and(|p| p.eq_ignore_ascii_case("https"));
    conn.at = format!("{}://{}", if https { "https" } else { "http" }, header_value(&headers, "host").filter(|h| h.bytes().all(|b| b.is_ascii_alphanumeric() || b".:-_[]".contains(&b))).unwrap_or_default());
    let msg: Value = match serde_json::from_slice(&body) {
        Ok(v) => v,
        Err(_) => return reply(StatusCode::BAD_REQUEST, rpc_error(&Value::Null, -32700, "Parse error", None)),
    };
    let Some(m) = msg.as_object() else {
        return reply(StatusCode::BAD_REQUEST, rpc_error(&Value::Null, -32600, "Send one JSON-RPC message per request", None));
    };
    let id = m.get("id").cloned().unwrap_or(Value::Null);
    let Some(method) = m.get("method").and_then(Value::as_str).map(str::to_string) else {
        // a response (we never ask anything) or junk
        return if m.contains_key("result") || m.contains_key("error") { StatusCode::ACCEPTED.into_response() } else { reply(StatusCode::BAD_REQUEST, rpc_error(&id, -32600, "Invalid request", None)) };
    };
    if id.is_null() {
        // notifications (initialized, cancelled…): nothing to do
        return StatusCode::ACCEPTED.into_response();
    }
    let params = m.get("params").and_then(Value::as_object).cloned().unwrap_or_default();
    let meta = params.get("_meta").and_then(Value::as_object);
    let modern_v = meta.and_then(|x| x.get("io.modelcontextprotocol/protocolVersion")).and_then(Value::as_str);
    let hdr_v = header_value(&headers, "mcp-protocol-version");

    let modern = match modern_v {
        Some(v) if v != MODERN => {
            return reply(StatusCode::BAD_REQUEST, rpc_error(&id, -32022, "Unsupported protocol version", Some(json!({ "supported": supported(), "requested": v }))));
        }
        Some(v) => {
            // the headers mirror the body
            let caps = meta.is_some_and(|x| x.get("io.modelcontextprotocol/clientCapabilities").is_some_and(Value::is_object));
            if !caps {
                return reply(StatusCode::BAD_REQUEST, rpc_error(&id, -32602, "Missing io.modelcontextprotocol/clientCapabilities in _meta", None));
            }
            let name = params.get("name").or_else(|| params.get("uri")).and_then(Value::as_str);
            let needs_name = matches!(method.as_str(), "tools/call" | "resources/read" | "prompts/get");
            let mismatch = if hdr_v.as_deref() != Some(v) {
                Some("MCP-Protocol-Version")
            } else if header_value(&headers, "mcp-method").as_deref() != Some(method.as_str()) {
                Some("Mcp-Method")
            } else if needs_name && header_value(&headers, "mcp-name").as_deref() != name {
                Some("Mcp-Name")
            } else {
                None
            };
            if let Some(hn) = mismatch {
                return reply(StatusCode::BAD_REQUEST, rpc_error(&id, -32020, &format!("Header mismatch: {hn} is missing or doesn't match the body"), None));
            }
            true
        }
        None => {
            if let Some(v) = &hdr_v
                && method != "initialize"
                && !LEGACY.contains(&v.as_str())
            {
                return reply(StatusCode::BAD_REQUEST, rpc_error(&id, -32022, "Unsupported protocol version", Some(json!({ "supported": supported(), "requested": v }))));
            }
            false
        }
    };

    let result: Result<Value, (i64, String)> = match method.as_str() {
        "initialize" if !modern => {
            let asked = params.get("protocolVersion").and_then(Value::as_str).unwrap_or("");
            let v = if LEGACY.contains(&asked) { asked } else { LEGACY[0] };
            Ok(json!({ "protocolVersion": v, "capabilities": { "tools": {} }, "serverInfo": server_info_full(), "instructions": INSTRUCTIONS }))
        }
        "server/discover" => Ok(json!({ "supportedVersions": supported(), "capabilities": { "tools": {} }, "instructions": INSTRUCTIONS })),
        "ping" => Ok(json!({})),
        "tools/list" => Ok(json!({ "tools": tool_list(conn.write) })),
        "tools/call" => {
            let name = params.get("name").and_then(Value::as_str).unwrap_or("").to_string();
            let args = params.get("arguments").and_then(Value::as_object).cloned().unwrap_or_default();
            let (st2, c2) = (st.clone(), conn.clone());
            match tokio::task::spawn_blocking(move || call(&st2, &c2, &name, &args)).await {
                Ok(Ok(o)) => {
                    let mut content = vec![json!({ "type": "text", "text": o.text })];
                    if let Some((mime, data)) = o.image {
                        content.push(json!({ "type": "image", "data": data, "mimeType": mime }));
                    }
                    Ok(json!({ "content": content, "isError": o.error }))
                }
                Ok(Err(m)) => Err((-32602, m)),
                Err(_) => Err((-32603, "Internal error".into())),
            }
        }
        _ => Err((-32601, format!("Method not found: {method}"))),
    };
    {
        let (st2, cid) = (st.clone(), conn.id.clone());
        tokio::task::spawn_blocking(move || touch(&st2, &cid));
    }
    match result {
        Ok(mut r) => {
            if modern {
                // caching hints, required on these results: discovery is the same for everyone; the tool
                // list depends on the connection (read only or not) and may change when it's switched
                match method.as_str() {
                    "server/discover" => {
                        r["ttlMs"] = json!(3_600_000);
                        r["cacheScope"] = json!("public");
                    }
                    "tools/list" => {
                        r["ttlMs"] = json!(60_000);
                        r["cacheScope"] = json!("private");
                    }
                    _ => {}
                }
                r["resultType"] = json!("complete");
                let info = if method == "server/discover" { server_info_full() } else { server_info() };
                r["_meta"] = json!({ "io.modelcontextprotocol/serverInfo": info });
            }
            reply(StatusCode::OK, json!({ "jsonrpc": "2.0", "id": id, "result": r }))
        }
        Err((code, m)) => {
            let status = if !modern {
                StatusCode::OK
            } else if code == -32601 {
                StatusCode::NOT_FOUND
            } else {
                StatusCode::BAD_REQUEST
            };
            reply(status, rpc_error(&id, code, &m, None))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rows_get_what_the_filters_need() {
        let b = "filters:\n  and:\n    - file.hasTag(\"#meeting\")\n    - status == \"Open\"\n    - note.done == false\n    - pinned\n    - '!archived'\n    - file.inFolder(\"X\")\nviews:\n  - type: table\n    filters: 'kind == \"call\" && tags.contains(\"work\")'\n";
        let got = crate::bases::new_note_props(b);
        let want: Vec<(String, String)> = [("tags", "[work]"), ("status", "Open"), ("done", "false"), ("pinned", "true"), ("archived", "false"), ("kind", "call")]
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect();
        assert_eq!(got, want);
        assert!(crate::bases::new_note_props("not: [valid").is_empty());
    }

    #[test]
    fn tools_by_access() {
        let names = |w: bool| tool_list(w).iter().map(|t| t["name"].as_str().unwrap().to_string()).collect::<Vec<_>>();
        assert!(names(true).contains(&"create_database".to_string()));
        assert!(!names(false).contains(&"create_database".to_string()));
        assert_eq!(page_path("Books/Books.base"), "Books/Books.base");
        assert_eq!(page_path("Books/Dune"), "Books/Dune.md");
    }

    #[test]
    fn paths() {
        assert_eq!(page_path("/Projects/Plan"), "Projects/Plan.md");
        assert_eq!(page_path("a.MD"), "a.MD");
    }

    #[test]
    fn origins() {
        let mut h = HeaderMap::new();
        assert!(origin_ok(&h));
        h.insert(header::HOST, HeaderValue::from_static("192.168.1.5:8080"));
        h.insert(header::ORIGIN, HeaderValue::from_static("http://192.168.1.5:8080"));
        assert!(origin_ok(&h));
        h.insert(header::ORIGIN, HeaderValue::from_static("http://evil.example"));
        assert!(!origin_ok(&h));
    }

    #[test]
    fn extension_url() {
        assert_eq!(clean_url("http://192.168.1.5:8080/mcp"), "http://192.168.1.5:8080/mcp");
        assert_eq!(clean_url("javascript:alert(1)"), "");
        assert_eq!(clean_url("http://x/\"y"), "");
        let m = manifest("http://h/mcp");
        assert_eq!(m["user_config"]["url"]["default"], "http://h/mcp");
        assert_eq!(m["tools"].as_array().unwrap().len(), TOOLS.len());
        assert_eq!(m["icon"], "icon.png");
    }

    #[test]
    fn icon() {
        assert_eq!(b64_std(b"ab"), "YWI=");
        assert_eq!(b64_std(&[0xfb, 0xff]), "+/8=");
        let src = server_info_full()["icons"][0]["src"].as_str().unwrap().to_string();
        let b = crate::push::b64d(src.strip_prefix("data:image/png;base64,").unwrap()).unwrap();
        assert_eq!(b, ICON_192);
    }

    #[test]
    fn labels_for_claude() {
        assert_eq!(who("You"), "the user");
        assert_eq!(who("You · via Test"), "Claude for the user (Test connection)");
        assert_eq!(who("Sam · via Laptop"), "Claude for Sam (Laptop connection)");
        assert_eq!(who("Shared link (Can edit)"), "Shared link (Can edit)");
    }

    #[test]
    fn read_only_tools() {
        let names = |w| tool_list(w).iter().map(|t| t["name"].as_str().unwrap().to_string()).collect::<Vec<_>>();
        assert_eq!(names(false), ["search_notes", "list_notes", "read_note", "query_database", "recent_notes", "list_tasks", "backlinks", "read_file", "read_comments", "list_versions", "read_version"]);
        assert_eq!(names(true).len(), 30);
    }
}
