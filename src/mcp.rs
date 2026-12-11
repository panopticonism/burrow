//! Claude connections: an MCP server at `POST /mcp` (Streamable HTTP), so Claude Code, Claude Desktop
//! (through the extension from `GET /api/claude/extension`) and other MCP clients can read and write
//! notes.
//!
//! A connection is an access token an account creates in Settings → Claude (`.burrow/mcp.json` keeps
//! only its SHA-256). It acts as that account, with two limits: password-locked folders stay locked,
//! and it can only read, search, create pages, append to them and replace exact text in them (never
//! delete, move, share or rewrite a page wholesale). A read-only connection gets the read tools only.
//! Every write goes through `write_versioned`, so history keeps the text from before it, labelled
//! "… · via <connection name>".
//!
//! Protocol: 2026-07-28 (stateless, per-request `_meta`), and the earlier `initialize`-based
//! revisions for older clients. Nothing is kept between requests: no sessions, no streams.

use std::fs;
use std::io;
use std::sync::{Arc, Mutex, OnceLock};

use axum::Json;
use axum::body::Bytes;
use axum::extract::{Query, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};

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
/// `list_notes` lines, at most.
const MAX_LIST: usize = 2000;
const TO_OWNER: &str = "owner";

// ---------- connections ----------

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct Conn {
    pub id: String,
    /// `"owner"` or a user id.
    pub to: String,
    pub name: String,
    /// Hex SHA-256 of the token.
    pub hash: String,
    /// May create and edit pages (otherwise read only).
    pub write: bool,
    /// Unix seconds.
    pub created: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub used: Option<u64>,
}

#[derive(Serialize, Deserialize, Default)]
struct Store {
    #[serde(default)]
    conns: Vec<Conn>,
}

fn lock() -> &'static Mutex<()> {
    static L: OnceLock<Mutex<()>> = OnceLock::new();
    L.get_or_init(|| Mutex::new(()))
}

fn load(st: &AppState) -> Store {
    fs::read(st.root.join(FILE)).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
}

fn save(st: &AppState, s: &Store) -> io::Result<()> {
    let p = st.root.join(FILE);
    if let Some(d) = p.parent() {
        fs::create_dir_all(d)?;
    }
    crate::users::write_private(&p, &serde_json::to_vec_pretty(s).map_err(io::Error::other)?)
}

fn account_of(kind: &SessionKind) -> String {
    match kind {
        SessionKind::User(id) => id.clone(),
        _ => TO_OWNER.into(),
    }
}

fn kind_of(to: &str) -> SessionKind {
    if to == TO_OWNER { SessionKind::Owner } else { SessionKind::User(to.to_string()) }
}

/// The connection a bearer token belongs to (its account must still exist).
fn find(st: &AppState, token: &str) -> Option<Conn> {
    let token = token.strip_prefix(TOKEN_PREFIX)?;
    if token.len() != 48 || !token.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    let h = hex(&digest(token));
    let c = load(st).conns.into_iter().find(|c| ct_eq(c.hash.as_bytes(), h.as_bytes()))?;
    (c.to == TO_OWNER || st.users.lock().unwrap().find(&c.to).is_some()).then_some(c)
}

/// Remember when a connection was last used (at most every 10 minutes, to spare the disk).
fn touch(st: &AppState, id: &str) {
    let t = now();
    let _g = lock().lock().unwrap();
    let mut s = load(st);
    let Some(c) = s.conns.iter_mut().find(|c| c.id == id) else { return };
    if c.used.is_some_and(|u| t.saturating_sub(u) < 600) {
        return;
    }
    c.used = Some(t);
    if let Err(e) = save(st, &s) {
        eprintln!("mcp: {e}");
    }
}

/// A deleted account's connections stop working (and are forgotten).
pub fn forget(st: &AppState, to: &str) {
    let _g = lock().lock().unwrap();
    let mut s = load(st);
    let n = s.conns.len();
    s.conns.retain(|c| c.to != to);
    if s.conns.len() != n
        && let Err(e) = save(st, &s)
    {
        eprintln!("mcp: {e}");
    }
}

/// The signed-in account of a request (share visitors have none).
fn caller(st: &AppState, h: &HeaderMap) -> ApiResult<SessionKind> {
    if h.contains_key(crate::auth::SHARE_HEADER) {
        return Err(ApiError::forbidden("not allowed"));
    }
    match st.session_kind(h) {
        Some(SessionKind::Share(_)) => Err(ApiError::forbidden("not allowed")),
        Some(k) => Ok(k),
        None => Err(ApiError::unauthorized("login")),
    }
}

fn conn_out(c: &Conn) -> Value {
    json!({ "id": c.id, "name": c.name, "write": c.write, "created": c.created, "used": c.used })
}

/// `GET /api/claude`: the caller's connections.
pub async fn list(State(st): St, headers: HeaderMap) -> ApiResult<Json<Value>> {
    let to = account_of(&caller(&st, &headers)?);
    let s = load(&st);
    let mut v: Vec<&Conn> = s.conns.iter().filter(|c| c.to == to).collect();
    v.sort_by_key(|c| std::cmp::Reverse(c.created));
    Ok(Json(json!({ "conns": v.into_iter().map(conn_out).collect::<Vec<_>>() })))
}

#[derive(Deserialize)]
pub struct Change {
    op: String,
    #[serde(default)]
    id: String,
    #[serde(default)]
    name: String,
    #[serde(default)]
    write: bool,
}

/// `POST /api/claude` `{op: "create", name, write}` → `{conn, token}` (the token is shown only now),
/// `{op: "update", id, name, write}`, `{op: "revoke", id}`.
pub async fn change(State(st): St, headers: HeaderMap, J(b): J<Change>) -> ApiResult<Json<Value>> {
    let to = account_of(&caller(&st, &headers)?);
    blocking(move || {
        let _g = lock().lock().unwrap();
        let mut s = load(&st);
        let name = b.name.split_whitespace().collect::<Vec<_>>().join(" ");
        let out = match b.op.as_str() {
            "create" => {
                if name.is_empty() || name.chars().count() > MAX_NAME {
                    return Err(ApiError::bad("Give the connection a name (up to 60 characters)."));
                }
                if s.conns.iter().filter(|c| c.to == to).count() >= MAX_PER_ACCOUNT {
                    return Err(ApiError::bad("You have 20 connections. Revoke one you no longer use first."));
                }
                let raw = new_token();
                let c = Conn { id: crate::auth::random_hex(6), to, name, hash: hex(&digest(&raw)), write: b.write, created: now(), used: None };
                let out = json!({ "conn": conn_out(&c), "token": format!("{TOKEN_PREFIX}{raw}") });
                s.conns.push(c);
                out
            }
            "update" => {
                let c = s.conns.iter_mut().find(|c| c.id == b.id && c.to == to).ok_or_else(|| ApiError::not_found("not found"))?;
                if name.is_empty() || name.chars().count() > MAX_NAME {
                    return Err(ApiError::bad("Give the connection a name (up to 60 characters)."));
                }
                c.name = name;
                c.write = b.write;
                json!({ "conn": conn_out(c) })
            }
            "revoke" => {
                let n = s.conns.len();
                s.conns.retain(|c| !(c.id == b.id && c.to == to));
                if s.conns.len() == n {
                    return Err(ApiError::not_found("not found"));
                }
                json!({ "ok": true })
            }
            _ => return Err(ApiError::bad("unknown op")),
        };
        save(&st, &s)?;
        Ok(Json(out))
    })
    .await
}

// ---------- Claude Desktop extension ----------

const BRIDGE_JS: &str = include_str!("mcp_bridge.js");

#[derive(Deserialize)]
pub struct ExtQuery {
    #[serde(default)]
    url: String,
}

/// The `.mcpb` manifest. `url` is the MCP endpoint offered as the default address.
pub fn manifest(url: &str) -> Value {
    let tools: Vec<Value> = TOOLS.iter().map(|t| json!({ "name": t.name, "description": t.short })).collect();
    json!({
        "manifest_version": "0.3",
        "name": "burrow",
        "display_name": "Burrow",
        "version": env!("CARGO_PKG_VERSION"),
        "description": "Read, search and write your Burrow notes.",
        "long_description": "Connects Claude to your Burrow server. Claude can search and read your notes, create pages, append to them and replace text in them. It can't delete, move or share anything, and password-locked folders stay closed. Every change is kept in the page's history.",
        "author": { "name": "Burrow" },
        "icon": "icon.png",
        "server": {
            "type": "node",
            "entry_point": "server/index.js",
            "mcp_config": {
                "command": "node",
                "args": ["${__dirname}/server/index.js"],
                "env": { "BURROW_URL": "${user_config.url}", "BURROW_TOKEN": "${user_config.token}" }
            }
        },
        "user_config": {
            "url": {
                "type": "string",
                "title": "Burrow address",
                "description": "Your server's MCP address, ending in /mcp.",
                "default": url,
                "required": true
            },
            "token": {
                "type": "string",
                "title": "Access token",
                "description": "Create one in Burrow under Settings → Claude.",
                "sensitive": true,
                "required": true
            }
        },
        "tools": tools,
        "compatibility": { "platforms": ["darwin", "win32", "linux"], "runtimes": { "node": ">=18.0.0" } }
    })
}

/// A plausible `http(s)://host[:port]/mcp` address, else the empty string.
fn clean_url(u: &str) -> String {
    let u = u.trim();
    let ok = (u.starts_with("http://") || u.starts_with("https://"))
        && u.len() <= 300
        && u.bytes().all(|b| b.is_ascii_graphic())
        && !u.contains(['"', '\'', '<', '>', '\\', '`', '?', '#']);
    if ok { u.to_string() } else { String::new() }
}

/// `GET /api/claude/extension?url=` → `burrow.mcpb`, the extension for Claude Desktop.
pub async fn extension(State(st): St, headers: HeaderMap, Query(q): Query<ExtQuery>) -> ApiResult<Response> {
    caller(&st, &headers)?;
    let man = serde_json::to_vec_pretty(&manifest(&clean_url(&q.url))).map_err(|_| ApiError::internal())?;
    let t = now();
    let mut z = crate::export::ZipWriter::new(Vec::new());
    z.add_file("manifest.json", t, &mut &man[..], man.len() as u64)?;
    z.add_file("icon.png", t, &mut &ICON_512[..], ICON_512.len() as u64)?;
    z.add_dir("server/", t)?;
    z.add_file("server/index.js", t, &mut BRIDGE_JS.as_bytes(), BRIDGE_JS.len() as u64)?;
    let bytes = z.finish()?;
    let mut h = HeaderMap::new();
    h.insert(header::CONTENT_TYPE, HeaderValue::from_static("application/zip"));
    h.insert(header::CONTENT_DISPOSITION, HeaderValue::from_static("attachment; filename=\"burrow.mcpb\""));
    Ok((h, bytes).into_response())
}

// ---------- tools ----------

struct Tool {
    name: &'static str,
    /// For the Desktop extension's listing.
    short: &'static str,
    write: bool,
    description: &'static str,
    schema: fn() -> Value,
}

const TOOLS: &[Tool] = &[
    Tool {
        name: "search_notes",
        short: "Search the notes",
        write: false,
        description: "Search the user's notes by words in titles and text. Returns matching pages with the matching lines. Quote a phrase (\"weekly review\"), exclude a word with -word, filter with tag:x or path:Folder.",
        schema: || {
            json!({ "type": "object", "properties": {
                "query": { "type": "string", "description": "What to look for." },
                "limit": { "type": "integer", "minimum": 1, "maximum": 30, "description": "Pages to return (default 10)." }
            }, "required": ["query"], "additionalProperties": false })
        },
    },
    Tool {
        name: "list_notes",
        short: "List pages and folders",
        write: false,
        description: "List the pages and folders, as paths. Give a folder to list only what's inside it.",
        schema: || {
            json!({ "type": "object", "properties": {
                "folder": { "type": "string", "description": "A folder path, e.g. \"Projects\". Leave out for everything." }
            }, "additionalProperties": false })
        },
    },
    Tool {
        name: "read_note",
        short: "Read a page",
        write: false,
        description: "Read a page's full Markdown.",
        schema: || {
            json!({ "type": "object", "properties": {
                "path": { "type": "string", "description": "The page's path, e.g. \"Projects/Plan.md\"." }
            }, "required": ["path"], "additionalProperties": false })
        },
    },
    Tool {
        name: "create_note",
        short: "Create a page",
        write: true,
        description: "Create a new page. Missing folders on the way are created. Fails if the page exists (use append_to_note or edit_note to change it).",
        schema: || {
            json!({ "type": "object", "properties": {
                "path": { "type": "string", "description": "Where, e.g. \"Projects/Launch plan.md\"." },
                "content": { "type": "string", "description": "The page's Markdown. Start with the text, not a # title: the file name is the title." }
            }, "required": ["path", "content"], "additionalProperties": false })
        },
    },
    Tool {
        name: "append_to_note",
        short: "Add to a page",
        write: true,
        description: "Add Markdown to the end of a page, or to the end of one of its sections.",
        schema: || {
            json!({ "type": "object", "properties": {
                "path": { "type": "string", "description": "The page's path." },
                "text": { "type": "string", "description": "Markdown to add." },
                "heading": { "type": "string", "description": "Add at the end of the section under this heading instead (its text, without the #)." }
            }, "required": ["path", "text"], "additionalProperties": false })
        },
    },
    Tool {
        name: "edit_note",
        short: "Change text in a page",
        write: true,
        description: "Replace an exact piece of a page's text. old_text must appear exactly once: read the page first and include enough around it to make it unique. An empty new_text deletes it.",
        schema: || {
            json!({ "type": "object", "properties": {
                "path": { "type": "string", "description": "The page's path." },
                "old_text": { "type": "string", "description": "The exact text to replace." },
                "new_text": { "type": "string", "description": "What to put there." }
            }, "required": ["path", "old_text", "new_text"], "additionalProperties": false })
        },
    },
];

const INSTRUCTIONS: &str = "Burrow is the user's notes app. Pages are Markdown files addressed by paths like \"Projects/Plan.md\"; the file name is the page's title. Find a page with search_notes or list_notes before reading or changing it. Change pages with edit_note or append_to_note rather than recreating them, and keep the user's formatting. Burrow understands Obsidian-style Markdown: [[Page]] links, #tags, - [ ] tasks, dates as 📅 2026-12-10, reminders as ⏰ 2026-12-10 09:00, and @username mentions (a mention notifies that person). Password-locked folders can't be opened from here.";

fn tool_list(write: bool) -> Vec<Value> {
    TOOLS
        .iter()
        .filter(|t| write || !t.write)
        .map(|t| {
            let title = t.short;
            json!({
                "name": t.name,
                "title": title,
                "description": t.description,
                "inputSchema": (t.schema)(),
                "annotations": {
                    "title": title,
                    "readOnlyHint": !t.write,
                    "destructiveHint": t.name == "edit_note",
                    "idempotentHint": !t.write,
                    "openWorldHint": false
                }
            })
        })
        .collect()
}

/// A tool's answer: text for the model, and whether it failed.
struct Out {
    text: String,
    error: bool,
}

fn ok(text: impl Into<String>) -> Out {
    Out { text: text.into(), error: false }
}

fn fail(text: impl Into<String>) -> Out {
    Out { text: text.into(), error: true }
}

/// An `ApiError` as something the model can act on.
fn explain(e: ApiError, path: &str) -> Out {
    let m = e.msg.as_str();
    fail(match (e.status, m) {
        (StatusCode::NOT_FOUND, _) => format!("{path} doesn't exist. Use search_notes or list_notes to find the right path."),
        (StatusCode::LOCKED, _) => format!("{path} is in a password-locked folder, which can't be opened from here."),
        (StatusCode::FORBIDDEN, _) => format!("This connection can't change {path}: the account can only read it."),
        (StatusCode::CONFLICT, "changed") => format!("{path} changed while you were editing it. Read it again and retry."),
        (StatusCode::CONFLICT, _) => format!("{path} already exists. Read it, then use append_to_note or edit_note."),
        _ if e.status.is_client_error() => format!("Can't do that with {path}: {m}"),
        _ => format!("Something went wrong with {path} on the server."),
    })
}

fn arg<'a>(a: &'a Map<String, Value>, k: &str) -> Option<&'a str> {
    a.get(k).and_then(Value::as_str)
}

/// A page path as Claude may write it: leading slashes off, `.md` added.
fn page_path(p: &str) -> String {
    let p = p.trim().trim_start_matches('/').trim_end_matches('/');
    if p.to_ascii_lowercase().ends_with(".md") { p.to_string() } else { format!("{p}.md") }
}

/// Run tool `name`. `Err` is a protocol error (unknown tool, bad arguments).
fn call(st: &AppState, c: &Conn, name: &str, a: &Map<String, Value>) -> Result<Out, String> {
    let tool = TOOLS.iter().find(|t| t.name == name && (c.write || !t.write)).ok_or_else(|| format!("Unknown tool: {name}"))?;
    let need = |k: &str| arg(a, k).ok_or_else(|| format!("{k} is required"));
    let scope = match st.connection_scope(&kind_of(&c.to)) {
        Ok(s) => s,
        Err(_) => return Ok(fail("This connection's account no longer exists.")),
    };
    let w = Writer { via: Some(c.name.clone()), ..Writer::from_scope(&scope) };
    Ok(match tool.name {
        "search_notes" => {
            let q = need("query")?;
            if q.len() > 500 {
                return Err("query is too long".into());
            }
            let limit = a.get("limit").and_then(Value::as_u64).unwrap_or(10).clamp(1, 30) as usize;
            search(st, &scope, q, limit)
        }
        "list_notes" => list_notes(st, &scope, arg(a, "folder").unwrap_or("")),
        "read_note" => {
            let p = page_path(need("path")?);
            match note_real(&scope, &p).and_then(|real| read_note(st, &real)) {
                Ok(b) if b.is_empty() => ok(format!("{p} is empty.")),
                Ok(b) => ok(String::from_utf8_lossy(&b).into_owned()),
                Err(e) => explain(e, &p),
            }
        }
        "create_note" => {
            let p = page_path(need("path")?);
            create(st, &scope, &w, &p, need("content")?).unwrap_or_else(|e| explain(e, &p))
        }
        "append_to_note" => {
            let p = page_path(need("path")?);
            let text = need("text")?;
            let heading = arg(a, "heading").map(str::trim).filter(|h| !h.is_empty());
            change_note(st, &scope, &w, &p, |cur| append(cur, text, heading)).unwrap_or_else(|e| explain(e, &p))
        }
        "edit_note" => {
            let p = page_path(need("path")?);
            let (old, new) = (need("old_text")?, need("new_text")?);
            change_note(st, &scope, &w, &p, |cur| replace_once(cur, old, new)).unwrap_or_else(|e| explain(e, &p))
        }
        _ => unreachable!(),
    })
}

fn search(st: &AppState, scope: &Scope, q: &str, limit: usize) -> Out {
    let r = match crate::search::search(st, scope, q, limit) {
        Ok(r) => r,
        Err(e) => return explain(e, "the notes"),
    };
    if r.results.is_empty() {
        return ok(format!("Nothing matches {q:?}."));
    }
    let mut s = format!("{} page{} match{}:\n", r.total, if r.total == 1 { "" } else { "s" }, if r.total == 1 { "es" } else { "" });
    for h in &r.results {
        s.push_str(&format!("\n{}\n", h.path));
        for m in h.matches.iter().take(3) {
            s.push_str(&format!("  line {}: {}\n", m.line, m.text));
        }
    }
    if r.truncated {
        s.push_str(&format!("\n({} more not shown: narrow the search, or raise limit.)\n", r.total - r.results.len()));
    }
    ok(s)
}

fn list_notes(st: &AppState, scope: &Scope, folder: &str) -> Out {
    let folder = folder.trim().trim_matches('/');
    let tree = match crate::api::tree_value(st, scope, false) {
        Ok(v) => v,
        Err(e) => return explain(e, "the notes"),
    };
    let mut nodes = tree.as_array().cloned().unwrap_or_default();
    if !folder.is_empty() {
        // walk down to the folder
        let mut cur: Option<Value> = None;
        let mut level = nodes.clone();
        for part in folder.split('/') {
            cur = level.iter().find(|n| n["dir"] == json!(true) && n["name"].as_str().is_some_and(|x| x.eq_ignore_ascii_case(part))).cloned();
            let Some(n) = &cur else { break };
            level = n["children"].as_array().cloned().unwrap_or_default();
        }
        match cur {
            None => return fail(format!("There's no folder {folder}. Use list_notes without a folder to see them all.")),
            Some(n) if n["lock"] == json!("locked") => return fail(format!("{folder} is a password-locked folder, which can't be opened from here.")),
            Some(n) => nodes = n["children"].as_array().cloned().unwrap_or_default(),
        }
    }
    let mut lines = Vec::new();
    fn walk(nodes: &[Value], lines: &mut Vec<String>) {
        for n in nodes {
            let Some(p) = n["path"].as_str() else { continue };
            if n["dir"] == json!(true) {
                if n["lock"] == json!("locked") {
                    lines.push(format!("{p}/ (password-locked)"));
                    continue;
                }
                lines.push(format!("{p}/"));
                if let Some(c) = n["children"].as_array() {
                    walk(c, lines);
                }
            } else if p.ends_with(".md") {
                lines.push(p.to_string());
            }
        }
    }
    walk(&nodes, &mut lines);
    if lines.is_empty() {
        return ok(if folder.is_empty() { "There are no pages yet." } else { "That folder is empty." });
    }
    let n = lines.len();
    lines.truncate(MAX_LIST);
    let mut s = lines.join("\n");
    if n > MAX_LIST {
        s.push_str(&format!("\n… and {} more. List a folder to see the rest.", n - MAX_LIST));
    }
    ok(s)
}

/// Create page `p` (and missing folders) with `content`.
fn create(st: &AppState, scope: &Scope, w: &Writer, p: &str, content: &str) -> ApiResult<Out> {
    if content.len() > MAX_NOTE {
        return Ok(fail("That's too long for one page (1 MB at most)."));
    }
    if scope.at_virtual_root(p) || scope.client_clean(p)?.is_empty() {
        let hint = if scope.is_owner() { String::new() } else { " Put it inside a folder you can edit, such as \"My notes/\".".into() };
        return Ok(fail(format!("Can't create a page at {p}.{hint}")));
    }
    let real = scope.to_real(p)?;
    if !scope.can_manage_at(&real) {
        return Err(ApiError::forbidden("not allowed"));
    }
    // the folder chain: each step must be a folder (or missing) inside what the account can manage
    let mut dirs = Vec::new();
    let mut d = parent(&real).to_string();
    while !d.is_empty() && scope.can_manage_at(&d) && scope.root_of(&d).is_some_and(|r| r.real != d) {
        dirs.push(d.clone());
        d = parent(&d).to_string();
    }
    st.ensure_space(scope, &real)?;
    {
        let _w = st.write_lock.lock().unwrap();
        for d in dirs.iter().rev() {
            crate::notes::clean(basename(d))?;
            let abs = resolve(&st.root, d)?;
            if abs.is_file() {
                return Ok(fail(format!("{} is a page, not a folder.", client_path(scope, d))));
            }
            if !abs.exists() {
                fs::create_dir(&abs)?;
            }
        }
        let abs = resolve(&st.root, &real)?;
        match fs::OpenOptions::new().write(true).create_new(true).open(&abs) {
            Ok(_) => {}
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => return Err(ApiError::conflict("exists")),
            Err(e) => return Err(e.into()),
        }
    }
    write_versioned(st, &real, content, Some(&version(b"")), w)?;
    Ok(ok(format!("Created {}.", client_path(scope, &real))))
}

/// Read page `p`, change its text with `f` (Err = a message for the model), write it back unless
/// someone changed it meanwhile (then once more from the new text).
fn change_note(st: &AppState, scope: &Scope, w: &Writer, p: &str, f: impl Fn(&str) -> Result<String, String>) -> ApiResult<Out> {
    let real = note_real(scope, p)?;
    if !scope.can_edit_at(&real) {
        return Err(ApiError::forbidden("read only"));
    }
    for _ in 0..2 {
        let cur = read_note(st, &real)?;
        let text = String::from_utf8_lossy(&cur);
        let next = match f(&text) {
            Ok(n) => n,
            Err(m) => return Ok(fail(m)),
        };
        if next.len() > MAX_NOTE {
            return Ok(fail("That would make the page too long (1 MB at most)."));
        }
        if next == text {
            return Ok(ok(format!("{p} already says that; nothing changed.")));
        }
        match write_versioned(st, &real, &next, Some(&version(&cur)), w) {
            Ok(_) => return Ok(ok(format!("Saved {}.", client_path(scope, &real)))),
            Err(e) if e.status == StatusCode::CONFLICT && e.msg == "changed" => continue,
            Err(e) => return Err(e),
        }
    }
    Err(ApiError::conflict("changed"))
}

/// `text` added at the end of `cur`, or at the end of the section under `heading`.
pub fn append(cur: &str, text: &str, heading: Option<&str>) -> Result<String, String> {
    let add = text.trim_matches('\n');
    if add.trim().is_empty() {
        return Err("text is empty.".into());
    }
    let nl = if cur.contains("\r\n") { "\r\n" } else { "\n" };
    let lines: Vec<&str> = cur.split_inclusive('\n').collect();
    // an ATX heading's level (0: not a heading)
    let hlevel = |l: &str| {
        let t = l.trim_end();
        let n = t.bytes().take_while(|&b| b == b'#').count();
        if (1..=6).contains(&n) && (t.len() == n || t.as_bytes()[n] == b' ') { n } else { 0 }
    };
    // fenced code isn't headings
    let mut in_fence = false;
    let mut heads: Vec<(usize, usize)> = Vec::new(); // (line index, level)
    for (i, l) in lines.iter().enumerate() {
        let t = l.trim_start();
        if t.starts_with("```") || t.starts_with("~~~") {
            in_fence = !in_fence;
            continue;
        }
        if !in_fence && hlevel(l) > 0 {
            heads.push((i, hlevel(l)));
        }
    }
    let end = match heading {
        None => lines.len(),
        Some(h) => {
            let want = h.trim_start_matches('#').trim().to_lowercase();
            let found: Vec<&(usize, usize)> = heads.iter().filter(|(i, lv)| lines[*i].trim_end()[*lv..].trim().to_lowercase() == want).collect();
            let &&(at, lv) = match found.as_slice() {
                [one] => one,
                [] => return Err(format!("There's no heading {h:?} in this page. Read it to see its headings, or leave heading out to add at the end.")),
                _ => return Err(format!("Several headings say {h:?}. Use edit_note to add the text in the right place.")),
            };
            heads.iter().find(|(i, l)| *i > at && *l <= lv).map_or(lines.len(), |(i, _)| *i)
        }
    };
    // insert after the section's last non-blank line
    let mut cut = end;
    while cut > 0 && lines[cut - 1].trim().is_empty() {
        cut -= 1;
    }
    let before: String = lines[..cut].concat();
    let after: String = lines[cut..].concat();
    let mut out = before.trim_end_matches(['\n', '\r']).to_string();
    let block = add.replace("\r\n", "\n").replace('\n', nl);
    if !out.is_empty() {
        out.push_str(nl);
        // a list item right after a list item: no blank line between them
        let last = out.trim_end().lines().last().unwrap_or("").trim_start();
        let is_item = |s: &str| s.starts_with("- ") || s.starts_with("* ") || s.starts_with("+ ") || s.split_once(". ").is_some_and(|(n, _)| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()));
        if !(is_item(last) && is_item(block.trim_start())) {
            out.push_str(nl);
        }
    }
    out.push_str(&block);
    out.push_str(nl);
    if !after.trim().is_empty() {
        // one blank line before what follows
        out.push_str(nl);
        out.push_str(after.trim_start_matches(['\r', '\n']));
    }
    Ok(out)
}

/// `cur` with the one occurrence of `old` replaced by `new`.
pub fn replace_once(cur: &str, old: &str, new: &str) -> Result<String, String> {
    if old.is_empty() {
        return Err("old_text is empty. To add text, use append_to_note.".into());
    }
    // the model writes \n; a page saved on Windows may have \r\n
    let (old, new) = if cur.contains("\r\n") && !old.contains("\r\n") { (old.replace('\n', "\r\n"), new.replace('\n', "\r\n")) } else { (old.to_string(), new.to_string()) };
    match cur.matches(old.as_str()).count() {
        1 => Ok(cur.replacen(old.as_str(), &new, 1)),
        0 => Err("old_text isn't in the page. Read it again and copy the text exactly, including spaces and line breaks.".into()),
        n => Err(format!("old_text appears {n} times. Include more of the text around it so it's unique.")),
    }
}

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
const ICON_512: &[u8] = include_bytes!("../web/icons/icon-512.png");
const ICON_192: &[u8] = include_bytes!("../web/icons/icon-192.png");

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
    let Some(conn) = tokio::task::spawn_blocking(move || find(&st2, &tok)).await.ok().flatten() else {
        return unauthorized("This access token is wrong or was revoked.");
    };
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
                Ok(Ok(o)) => Ok(json!({ "content": [{ "type": "text", "text": o.text }], "isError": o.error })),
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
    fn appends() {
        assert_eq!(append("a\n", "b", None).unwrap(), "a\n\nb\n");
        assert_eq!(append("", "b", None).unwrap(), "b\n");
        assert_eq!(append("- x\n", "- y", None).unwrap(), "- x\n- y\n");
        let page = "# Top\n\n## Todo\n- a\n\n## Done\n- z\n";
        assert_eq!(append(page, "- b", Some("Todo")).unwrap(), "# Top\n\n## Todo\n- a\n- b\n\n## Done\n- z\n");
        assert_eq!(append(page, "- y", Some("## done")).unwrap(), "# Top\n\n## Todo\n- a\n\n## Done\n- z\n- y\n");
        // a subsection belongs to its section
        assert_eq!(append("## A\nx\n### A1\ny\n## B\n", "z", Some("A")).unwrap(), "## A\nx\n### A1\ny\n\nz\n\n## B\n");
        assert!(append(page, "x", Some("Nope")).is_err());
        // a # line in code isn't a heading
        assert_eq!(append("## A\n```\n# no\n```\n## B\n", "z", Some("A")).unwrap(), "## A\n```\n# no\n```\n\nz\n\n## B\n");
        assert_eq!(append("a\r\n", "b\nc", None).unwrap(), "a\r\n\r\nb\r\nc\r\n");
        assert!(append("a", "  \n", None).is_err());
    }

    #[test]
    fn replaces() {
        assert_eq!(replace_once("one two three", "two", "2").unwrap(), "one 2 three");
        assert!(replace_once("a a", "a", "b").unwrap_err().contains("2 times"));
        assert!(replace_once("a", "z", "b").is_err());
        assert!(replace_once("a", "", "b").is_err());
        assert_eq!(replace_once("x\r\ny\r\n", "x\ny", "q\nr").unwrap(), "q\r\nr\r\n");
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
    fn read_only_tools() {
        let names = |w| tool_list(w).iter().map(|t| t["name"].as_str().unwrap().to_string()).collect::<Vec<_>>();
        assert_eq!(names(false), ["search_notes", "list_notes", "read_note"]);
        assert_eq!(names(true).len(), 6);
    }
}
