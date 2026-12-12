//! Claude connections: an MCP server at `POST /mcp` (Streamable HTTP), so Claude Code, Claude Desktop
//! (through the extension from `GET /api/claude/extension`) and other MCP clients can read and write
//! notes.
//!
//! A connection is an access token an account creates in Settings → Claude (`.burrow/mcp.json` keeps
//! only its SHA-256). It acts as that account, with two limits: password-locked folders stay locked,
//! and it can read, search, create, append, replace exact text, move, comment and restore versions
//! (never delete, share or rewrite a page wholesale). A read-only connection gets the read tools only.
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
        "long_description": "Connects Claude to your Burrow server. Claude can search and read your notes, create pages, append to them, replace text in them, move them, comment on them and restore earlier versions. It can't delete or share anything, and password-locked folders stay closed. Every change is kept in the page's history.",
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
        description: "List the pages and folders, as paths. Databases are marked (database), with their base file and their templates folder (templates). Give a folder to list only what's inside it.",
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
        description: "Read a page's full Markdown, or a database's .base file (its filters, columns and views).",
        schema: || {
            json!({ "type": "object", "properties": {
                "path": { "type": "string", "description": "The page's path, e.g. \"Projects/Plan.md\", or a base file's, e.g. \"Projects/Projects.base\"." }
            }, "required": ["path"], "additionalProperties": false })
        },
    },
    Tool {
        name: "create_note",
        short: "Create a page",
        write: true,
        description: "Create a new page. Missing folders on the way are created. Fails if the page exists (use append_to_note or edit_note to change it). To add a row to a database, create the page in the database's folder, from one of its templates when it has them: Burrow fills in the template and the properties the database needs, as its New button does.",
        schema: || {
            json!({ "type": "object", "properties": {
                "path": { "type": "string", "description": "Where, e.g. \"Projects/Launch plan.md\"." },
                "content": { "type": "string", "description": "The page's Markdown. Start with the text, not a # title: the file name is the title. With a template, this is added after the template's text." },
                "template": { "type": "string", "description": "A template's name from the Templates folder beside the new page, e.g. \"Project brief\" for Projects/Templates/Project brief.md." }
            }, "required": ["path"], "additionalProperties": false })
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
    Tool {
        name: "create_database",
        short: "Create a database",
        write: true,
        description: "Make a folder a database: a table of the pages in it, one row each, with their properties as columns. Creates the folder if it's missing; the pages already in it become rows. Use this instead of linking pages to a base by hand.",
        schema: || {
            json!({ "type": "object", "properties": {
                "folder": { "type": "string", "description": "The folder, e.g. \"Reading/Books\"." },
                "columns": { "type": "array", "items": { "type": "string" }, "maxItems": 30, "description": "Properties to show as columns after the name, e.g. [\"status\", \"author\"]." }
            }, "required": ["folder"], "additionalProperties": false })
        },
    },
    Tool {
        name: "rename_property",
        short: "Rename a database property",
        write: true,
        description: "Rename a property of a database in every row and template and in its table (columns, sorting, grouping, filters, formulas), in one step. Always use this to rename a database's property; editing the pages one by one leaves the table on the old name.",
        schema: || {
            json!({ "type": "object", "properties": {
                "database": { "type": "string", "description": "The database's folder, e.g. \"Books\", or a .base file's path." },
                "from": { "type": "string", "description": "The property's current name, exactly." },
                "to": { "type": "string", "description": "Its new name." }
            }, "required": ["database", "from", "to"], "additionalProperties": false })
        },
    },
    Tool {
        name: "change_property_type",
        short: "Change a database property's type",
        write: true,
        description: "Set the type of a database's property (its table column) and convert the value in every row and template: \"a, b\" becomes two options for multiselect, \"yes\" becomes checked for checkbox, and so on. Values that don't convert are kept as they are.",
        schema: || {
            json!({ "type": "object", "properties": {
                "database": { "type": "string", "description": "The database's folder, e.g. \"Books\", or a .base file's path." },
                "property": { "type": "string", "description": "The property's name." },
                "type": { "type": "string", "enum": ["text", "number", "select", "multiselect", "checkbox", "date"] }
            }, "required": ["database", "property", "type"], "additionalProperties": false })
        },
    },
    Tool {
        name: "delete_property",
        short: "Delete a database property",
        write: true,
        description: "Delete a property from a database: from every row and template, and from its table. Only when the user asks for it; each page keeps the old value in its history.",
        schema: || {
            json!({ "type": "object", "properties": {
                "database": { "type": "string", "description": "The database's folder, e.g. \"Books\", or a .base file's path." },
                "property": { "type": "string", "description": "The property's name." }
            }, "required": ["database", "property"], "additionalProperties": false })
        },
    },
    Tool {
        name: "reorder_properties",
        short: "Reorder a database's properties",
        write: true,
        description: "Put a database's properties in a new order in every row and template (the order they show in at the top of each page). Properties left out keep their places.",
        schema: || {
            json!({ "type": "object", "properties": {
                "database": { "type": "string", "description": "The database's folder, e.g. \"Books\"." },
                "order": { "type": "array", "items": { "type": "string" }, "minItems": 2, "description": "Property names in the order they should go, e.g. [\"author\", \"status\", \"rating\"]." }
            }, "required": ["database", "order"], "additionalProperties": false })
        },
    },
    Tool {
        name: "query_database",
        short: "Read a database's table",
        write: false,
        description: "The rows of a database view, as its table shows them (its filters and sort), each with its properties. Use it to answer questions about a database (\"which books are still to read?\") instead of reading every page.",
        schema: || {
            json!({ "type": "object", "properties": {
                "database": { "type": "string", "description": "The database's folder, e.g. \"Books\", or a .base file's path." },
                "view": { "type": "string", "description": "A view's name (the first view when left out)." },
                "limit": { "type": "integer", "minimum": 1, "maximum": 500, "description": "Rows to return (default 100)." }
            }, "required": ["database"], "additionalProperties": false })
        },
    },
    Tool {
        name: "backlinks",
        short: "Find links to a page",
        write: false,
        description: "The pages that link to or embed a page or file ([[Page]], [[Page#Heading]], ![[photo.png]] or a Markdown link).",
        schema: || {
            json!({ "type": "object", "properties": {
                "path": { "type": "string", "description": "The page's or file's path." }
            }, "required": ["path"], "additionalProperties": false })
        },
    },
    Tool {
        name: "read_file",
        short: "Read an attachment",
        write: false,
        description: "Read an attachment: an image is shown, a text file (CSV, TXT, JSON) returned as text. Other files (PDFs, audio, video) are described but can't be read from here. list_notes lists attachments with their kind.",
        schema: || {
            json!({ "type": "object", "properties": {
                "path": { "type": "string", "description": "The file's path, e.g. \"Attachments/plan.png\"." }
            }, "required": ["path"], "additionalProperties": false })
        },
    },
    Tool {
        name: "read_comments",
        short: "Read a page's comments",
        write: false,
        description: "The comment threads on a page: the text each is about, its messages with who wrote them and when, and whether it's resolved.",
        schema: || {
            json!({ "type": "object", "properties": {
                "path": { "type": "string", "description": "The page's path." }
            }, "required": ["path"], "additionalProperties": false })
        },
    },
    Tool {
        name: "add_comment",
        short: "Comment on a page",
        write: true,
        description: "Start a comment thread on a piece of a page's text. The page doesn't change; comments sit beside it.",
        schema: || {
            json!({ "type": "object", "properties": {
                "path": { "type": "string", "description": "The page's path." },
                "quote": { "type": "string", "description": "The exact text of the page the comment is about (a few words to a sentence)." },
                "text": { "type": "string", "description": "The comment. @username mentions notify people." }
            }, "required": ["path", "quote", "text"], "additionalProperties": false })
        },
    },
    Tool {
        name: "reply_to_comment",
        short: "Reply to a comment",
        write: true,
        description: "Reply in a comment thread (from read_comments). A reply opens a resolved thread again.",
        schema: || {
            json!({ "type": "object", "properties": {
                "path": { "type": "string", "description": "The page's path." },
                "thread": { "type": "string", "description": "The thread's id." },
                "text": { "type": "string", "description": "The reply." }
            }, "required": ["path", "thread", "text"], "additionalProperties": false })
        },
    },
    Tool {
        name: "resolve_comment",
        short: "Resolve a comment",
        write: true,
        description: "Mark a comment thread resolved, or open it again.",
        schema: || {
            json!({ "type": "object", "properties": {
                "path": { "type": "string", "description": "The page's path." },
                "thread": { "type": "string", "description": "The thread's id." },
                "reopen": { "type": "boolean", "description": "Open it again instead." }
            }, "required": ["path", "thread"], "additionalProperties": false })
        },
    },
    Tool {
        name: "list_versions",
        short: "List a page's versions",
        write: false,
        description: "A page's earlier versions, newest first, with when and by whom. Read one with read_version.",
        schema: || {
            json!({ "type": "object", "properties": {
                "path": { "type": "string", "description": "The page's path (or a .base file's)." }
            }, "required": ["path"], "additionalProperties": false })
        },
    },
    Tool {
        name: "read_version",
        short: "Read an earlier version",
        write: false,
        description: "The text of one of a page's earlier versions (an id from list_versions).",
        schema: || {
            json!({ "type": "object", "properties": {
                "path": { "type": "string", "description": "The page's path." },
                "version": { "type": "string", "description": "The version's id." }
            }, "required": ["path", "version"], "additionalProperties": false })
        },
    },
    Tool {
        name: "restore_version",
        short: "Restore an earlier version",
        write: true,
        description: "Put an earlier version of a page back. The current text is kept as a version first, so this can be undone the same way.",
        schema: || {
            json!({ "type": "object", "properties": {
                "path": { "type": "string", "description": "The page's path." },
                "version": { "type": "string", "description": "The version's id." }
            }, "required": ["path", "version"], "additionalProperties": false })
        },
    },
    Tool {
        name: "move_page",
        short: "Move or rename a page",
        write: true,
        description: "Move or rename a page, a folder, a database or an attachment. Links to it everywhere follow, and its history and comments go with it. A page with pages inside (Ideas/Ideas.md) or a database moves and renames with its folder. Missing folders on the way are created.",
        schema: || {
            json!({ "type": "object", "properties": {
                "from": { "type": "string", "description": "What to move, e.g. \"Inbox/Idea.md\" or \"Books\"." },
                "to": { "type": "string", "description": "Its new path, e.g. \"Projects/Idea.md\" or \"Reading/Books\"." }
            }, "required": ["from", "to"], "additionalProperties": false })
        },
    },
];

const INSTRUCTIONS: &str = "Burrow is the user's notes app. Pages are Markdown files addressed by paths like \"Projects/Plan.md\"; the file name is the page's title. Find a page with search_notes or list_notes before reading or changing it. Change pages with edit_note or append_to_note rather than recreating them, and keep the user's formatting. Burrow understands Obsidian-style Markdown: [[Page]] links, #tags, - [ ] tasks, dates as 📅 2026-12-10, reminders as ⏰ 2026-12-10 09:00, and @username mentions (a mention notifies that person). Password-locked folders can't be opened from here.

Databases: a folder with a .base file of the same name (Books/Books.base) is a database, shown as a table. Its rows are the pages directly in the folder, and a row's properties are the page's front matter. Its templates are the pages in its Templates folder (Books/Templates/Book.md); they may hold {{title}}, {{date}} and {{time}}, filled in when a row is made from one. To add a row, use create_note in the database's folder with template set to one of them. To start a database, use create_database; to add a template, create a page in its Templates folder. A database property's name is in every row and in its table, so rename, retype, delete or reorder them with rename_property, change_property_type, delete_property or reorder_properties, never by editing the pages. Don't link pages to a base with a property, and don't make template pages anywhere else. To answer a question about a database, use query_database.

Also: backlinks finds what links to a page; read_file reads an attachment (images and text files); read_comments, add_comment, reply_to_comment and resolve_comment work with comments; list_versions, read_version and restore_version undo changes (yours too); move_page moves or renames, and links follow. Nothing can be deleted from here: ask the user to delete pages in Burrow.";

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
                    "destructiveHint": matches!(t.name, "edit_note" | "change_property_type" | "delete_property"),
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
    /// An image to show with the text: (mime type, standard base64).
    image: Option<(String, String)>,
}

fn ok(text: impl Into<String>) -> Out {
    Out { text: text.into(), error: false, image: None }
}

fn fail(text: impl Into<String>) -> Out {
    Out { text: text.into(), error: true, image: None }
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
    let l = p.to_ascii_lowercase();
    if l.ends_with(".md") || l.ends_with(".base") { p.to_string() } else { format!("{p}.md") }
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
            let real = if p.to_ascii_lowercase().ends_with(".base") { scope.to_real(&p) } else { note_real(&scope, &p) };
            match real.and_then(|real| read_note(st, &real)) {
                Ok(b) if b.is_empty() => ok(format!("{p} is empty.")),
                Ok(b) => ok(String::from_utf8_lossy(&b).into_owned()),
                Err(e) => explain(e, &p),
            }
        }
        "create_note" => {
            let p = page_path(need("path")?);
            if p.to_ascii_lowercase().ends_with(".base") {
                return Ok(fail("Use create_database to make a database."));
            }
            let template = arg(a, "template").map(str::trim).filter(|t| !t.is_empty());
            let content = arg(a, "content");
            if template.is_none() && content.is_none() {
                return Err("content is required (or a template)".into());
            }
            new_page(st, &scope, &w, &c.to, &p, template, content.unwrap_or("")).unwrap_or_else(|e| explain(e, &p))
        }
        "rename_property" | "change_property_type" | "delete_property" => {
            let db = need("database")?;
            let op = match tool.name {
                "rename_property" => {
                    let (from, to) = (need("from")?.trim(), need("to")?.trim());
                    PropOp::Rename(from.to_string(), to.to_string())
                }
                "change_property_type" => {
                    let ty = need("type")?;
                    if !["text", "number", "select", "multiselect", "checkbox", "date"].contains(&ty) {
                        return Err("type must be text, number, select, multiselect, checkbox or date".into());
                    }
                    PropOp::Retype(need("property")?.trim().to_string(), ty.to_string())
                }
                _ => PropOp::Delete(need("property")?.trim().to_string()),
            };
            db_property(st, &scope, &w, db, &op).unwrap_or_else(|e| explain(e, db))
        }
        "reorder_properties" => {
            let db = need("database")?;
            let order: Vec<String> = a.get("order").and_then(Value::as_array).map(|v| v.iter().filter_map(Value::as_str).map(|s| s.trim().to_string()).filter(|s| !s.is_empty()).collect()).unwrap_or_default();
            if order.len() < 2 {
                return Ok(fail("Give at least two property names, in the order they should go."));
            }
            reorder_properties(st, &scope, &w, db, &order).unwrap_or_else(|e| explain(e, db))
        }
        "query_database" => {
            let db = need("database")?;
            let limit = a.get("limit").and_then(Value::as_u64).unwrap_or(100).clamp(1, 500) as usize;
            query_database(st, &scope, db, arg(a, "view"), limit).unwrap_or_else(|e| explain(e, db))
        }
        "backlinks" => {
            // a page, or a file as it's named (Attachments/plan.png, Books/Books.base)
            let raw = need("path")?.trim().trim_matches('/').to_string();
            let is_file = scope.to_real(&raw).ok().and_then(|r| resolve(&st.root, &r).ok()).is_some_and(|a| a.is_file());
            let p = if is_file { raw } else { page_path(&raw) };
            backlinks(st, &scope, &p).unwrap_or_else(|e| explain(e, &p))
        }
        "read_file" => {
            let p = need("path")?.trim().trim_start_matches('/').to_string();
            read_file(st, &scope, &p).unwrap_or_else(|e| explain(e, &p))
        }
        "read_comments" | "add_comment" | "reply_to_comment" | "resolve_comment" => {
            let p = page_path(need("path")?);
            let change = match tool.name {
                "read_comments" => None,
                "add_comment" => Some(crate::comments::Change { op: "new".into(), quote: need("quote")?.to_string(), text: need("text")?.to_string(), ..Default::default() }),
                "reply_to_comment" => Some(crate::comments::Change { op: "reply".into(), thread: need("thread")?.to_string(), text: need("text")?.to_string(), ..Default::default() }),
                _ => {
                    let reopen = a.get("reopen").and_then(Value::as_bool).unwrap_or(false);
                    Some(crate::comments::Change { op: if reopen { "reopen" } else { "resolve" }.into(), thread: need("thread")?.to_string(), ..Default::default() })
                }
            };
            comments(st, &scope, &w, &c.to, &p, change).unwrap_or_else(|e| explain(e, &p))
        }
        "list_versions" | "read_version" | "restore_version" => {
            let p = page_path(need("path")?);
            let id = if tool.name == "list_versions" { None } else { Some(need("version")?) };
            versions(st, &scope, &w, &c.to, &p, tool.name, id).unwrap_or_else(|e| explain(e, &p))
        }
        "move_page" => {
            let (from, to) = (need("from")?, need("to")?);
            move_page(st, &scope, from, to).unwrap_or_else(|e| explain(e, from))
        }
        "create_database" => {
            let f = need("folder")?.trim().trim_matches('/').to_string();
            let cols: Vec<String> = match a.get("columns") {
                None | Some(Value::Null) => Vec::new(),
                Some(Value::Array(l)) => l.iter().filter_map(Value::as_str).map(|x| x.trim().to_string()).collect(),
                Some(_) => return Err("columns must be a list of property names".into()),
            };
            create_database(st, &scope, &w, &f, &cols).unwrap_or_else(|e| explain(e, &f))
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
            let before = note_real(&scope, &p).and_then(|r| read_note(st, &r)).ok();
            let mut out = change_note(st, &scope, &w, &p, |cur| replace_once(cur, old, new)).unwrap_or_else(|e| explain(e, &p));
            // a heading renamed: links to it on other pages follow, as when it's renamed in the editor
            if !out.error
                && let Some(b) = before
                && let Ok(real) = note_real(&scope, &p)
                && let Ok(a) = read_note(st, &real)
                && let Some((from, to)) = renamed_heading(&String::from_utf8_lossy(&b), &String::from_utf8_lossy(&a))
            {
                let spaces: Vec<String> = st.users.lock().unwrap().users.iter().map(|u| crate::users::space_of(&u.id)).collect();
                let updated = {
                    let _w = st.write_lock.lock().unwrap();
                    crate::links::after_heading_rename(&st.root, &real, &from, &to, &spaces, &[], &|x| scope.can_edit_at(x))
                };
                if !updated.is_empty() {
                    out.text.push_str(&format!(" Links to the heading \"{from}\" now point to \"{to}\" ({} updated).", rows_word(updated.len())));
                }
            }
            out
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
    let tree = match crate::api::tree_value(st, scope, true) {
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
            Some(n) => nodes = vec![n],
        }
    }
    let mut lines = Vec::new();
    let is_base = |n: &Value| n["dir"] != json!(true) && n["name"].as_str().is_some_and(|x| x.to_ascii_lowercase().ends_with(".base"));
    fn walk(nodes: &[Value], lines: &mut Vec<String>, beside_base: bool, is_base: &dyn Fn(&Value) -> bool) {
        for n in nodes {
            let Some(p) = n["path"].as_str() else { continue };
            if n["dir"] == json!(true) {
                if n["lock"] == json!("locked") {
                    lines.push(format!("{p}/ (password-locked)"));
                    continue;
                }
                let kids = n["children"].as_array().cloned().unwrap_or_default();
                let name = n["name"].as_str().unwrap_or("");
                let db = kids.iter().any(|k| is_base(k) && k["name"].as_str() == Some(&format!("{name}.base")));
                let note = if db {
                    " (database)"
                } else if beside_base && name == "Templates" {
                    " (templates)"
                } else {
                    ""
                };
                lines.push(format!("{p}/{note}"));
                walk(&kids, lines, kids.iter().any(is_base), is_base);
            } else if p.ends_with(".md") || is_base(n) {
                lines.push(p.to_string());
            } else {
                // an attachment: read_file reads images and text files
                let mime = crate::files::mime_for(p);
                let kind = mime.split('/').next().filter(|k| ["image", "audio", "video", "text"].contains(k)).unwrap_or(if mime == "application/pdf" { "pdf" } else { "file" });
                lines.push(format!("{p} ({kind})"));
            }
        }
    }
    let top_base = nodes.iter().any(is_base);
    walk(&nodes, &mut lines, top_base, &is_base);
    if lines.is_empty() || (!folder.is_empty() && lines.len() == 1) {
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

/// Create file `p` (a page or a base, and missing folders on the way) with `content`.
/// `Ok(Err(out))`: a refusal for the model.
fn create_file(st: &AppState, scope: &Scope, w: &Writer, p: &str, content: &str) -> ApiResult<Result<String, Out>> {
    if content.len() > MAX_NOTE {
        return Ok(Err(fail("That's too long for one page (1 MB at most).")));
    }
    if scope.at_virtual_root(p) || scope.client_clean(p)?.is_empty() {
        let hint = if scope.is_owner() { String::new() } else { " Put it inside a folder you can edit, such as \"My notes/\".".into() };
        return Ok(Err(fail(format!("Can't create {p} there.{hint}"))));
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
                return Ok(Err(fail(format!("{} is a page, not a folder.", client_path(scope, d)))));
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
    Ok(Ok(client_path(scope, &real)))
}

fn join(dir: &str, name: &str) -> String {
    if dir.is_empty() { name.to_string() } else { format!("{dir}/{name}") }
}

fn stem(path: &str) -> &str {
    let b = basename(path);
    b.rsplit_once('.').map_or(b, |(s, _)| s)
}

/// A text file at client path `p`, if it's there and readable.
fn read_text(st: &AppState, scope: &Scope, p: &str) -> Option<String> {
    let real = scope.to_real(p).ok()?;
    let b = read_note(st, &real).ok()?;
    Some(String::from_utf8_lossy(&b).into_owned())
}

/// The files directly in client folder `dir` (names), if it's readable.
fn names_in(st: &AppState, scope: &Scope, dir: &str) -> Vec<(String, bool)> {
    let Ok(real) = (if dir.is_empty() { Ok(String::new()) } else { scope.to_real(dir) }) else { return Vec::new() };
    let Ok(abs) = resolve(&st.root, &real) else { return Vec::new() };
    let Ok(rd) = fs::read_dir(abs) else { return Vec::new() };
    let mut v: Vec<(String, bool)> = rd
        .flatten()
        .filter_map(|e| Some((e.file_name().into_string().ok()?, e.file_type().ok()?.is_dir())))
        .filter(|(n, _)| !n.starts_with('.'))
        .collect();
    v.sort();
    v
}

/// The templates for new pages in client folder `dir`: the pages in `dir/Templates`.
fn templates_in(st: &AppState, scope: &Scope, dir: &str) -> Vec<String> {
    names_in(st, scope, &join(dir, "Templates")).into_iter().filter(|(n, d)| !d && n.ends_with(".md")).map(|(n, _)| stem(&n).to_string()).collect()
}

/// The base whose rows are made in client folder `dir`: the folder's database
/// (`Books/Books.base`), else the only base in it. `(path, text)`.
fn base_for(st: &AppState, scope: &Scope, dir: &str) -> Option<(String, String)> {
    if !dir.is_empty() {
        let p = join(dir, &format!("{}.base", basename(dir)));
        if let Some(t) = read_text(st, scope, &p) {
            return Some((p, t));
        }
    }
    let bases: Vec<String> = names_in(st, scope, dir).into_iter().filter(|(n, d)| !d && n.to_ascii_lowercase().ends_with(".base")).map(|(n, _)| n).collect();
    match bases.as_slice() {
        [one] => {
            let p = join(dir, one);
            read_text(st, scope, &p).map(|t| (p, t))
        }
        _ => None,
    }
}

/// `{{title}}`, `{{date}}` and `{{time}}` filled in (`fromTemplate` in app.js).
pub fn fill_template(text: &str, title: &str, date: &str, time: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(i) = rest.find("{{") {
        out.push_str(&rest[..i]);
        let after = &rest[i + 2..];
        let hit = after.find("}}").and_then(|j| {
            let v = match after[..j].trim().to_ascii_lowercase().as_str() {
                "title" => title,
                "date" => date,
                "time" => time,
                _ => return None,
            };
            Some((v, j))
        });
        match hit {
            Some((v, j)) => {
                out.push_str(v);
                rest = &after[j + 2..];
            }
            None => {
                out.push_str("{{");
                rest = after;
            }
        }
    }
    out.push_str(rest);
    out
}

/// `props` added to the front matter where it lacks them (`withProps` in app.js).
pub fn with_props(text: &str, props: &[(String, String)]) -> String {
    if props.is_empty() {
        return text.to_string();
    }
    let line = |(k, v): &(String, String)| format!("{}: {v}", crate::bases::yaml_str(k));
    let first = text.split_inclusive('\n').next().unwrap_or("");
    let fm_end = (first.trim_end() == "---").then(|| {
        let mut at = first.len();
        for l in text[first.len()..].split_inclusive('\n') {
            if l.trim_end() == "---" {
                return Some(at);
            }
            at += l.len();
        }
        None
    });
    let Some(Some(end)) = fm_end else {
        return format!("---\n{}\n---\n{text}", props.iter().map(line).collect::<Vec<_>>().join("\n"));
    };
    let have: Vec<&str> = text[first.len()..end]
        .lines()
        .filter(|l| l.chars().next().is_some_and(|c| !c.is_whitespace() && c != '#' && c != ':'))
        .filter_map(|l| l.split_once(':').map(|(k, _)| k.trim()))
        .collect();
    let add: Vec<String> = props.iter().filter(|(k, _)| !have.iter().any(|h| h == k || h.trim_matches('"') == k)).map(line).collect();
    if add.is_empty() {
        return text.to_string();
    }
    format!("{first}{}\n{}", add.join("\n"), &text[first.len()..])
}

/// A new page at `p`: from `template` (a page in the Templates folder beside it) and/or `content`,
/// with the properties the base it's a row of needs, as the web app's New does.
fn new_page(st: &AppState, scope: &Scope, w: &Writer, acct: &str, p: &str, template: Option<&str>, content: &str) -> ApiResult<Out> {
    let dir = parent(p).to_string();
    let in_templates = basename(&dir) == "Templates";
    let mut text = content.to_string();
    let mut used = None;
    if let Some(t) = template {
        let tp = if t.contains('/') { page_path(t) } else { join(&join(&dir, "Templates"), &page_path(t)) };
        let Some(body) = read_text(st, scope, &tp) else {
            let ts = templates_in(st, scope, &dir);
            return Ok(fail(if ts.is_empty() {
                format!("There's no template {t:?}: {} has no templates. Create the page without one, or add a template page in {}/.", if dir.is_empty() { "the top folder" } else { &dir }, join(&dir, "Templates"))
            } else {
                format!("There's no template {t:?} for {}. Its templates: {}.", if dir.is_empty() { "the top folder" } else { &dir }, ts.join(", "))
            }));
        };
        let now = jiff::Zoned::now().with_time_zone(crate::notify::zone_of(st, acct));
        let filled = fill_template(&body, stem(p), &now.strftime("%Y-%m-%d").to_string(), &now.strftime("%H:%M").to_string());
        text = match content.trim() {
            "" => filled,
            c if filled.ends_with('\n') => format!("{filled}\n{c}\n"),
            c => format!("{filled}\n\n{c}\n"),
        };
        used = Some(stem(&tp).to_string());
    }
    let base = if in_templates { None } else { base_for(st, scope, &dir) };
    if let Some((_, bt)) = &base {
        text = with_props(&text, &crate::bases::new_note_props(bt));
    }
    let path = match create_file(st, scope, w, p, &text)? {
        Ok(path) => path,
        Err(out) => return Ok(out),
    };
    let mut msg = format!("Created {path}");
    if let Some(t) = used {
        msg.push_str(&format!(" from the template {t}"));
    }
    if let Some((bp, _)) = base {
        msg.push_str(&format!(", a row of {bp}"));
    }
    msg.push('.');
    if template.is_none() && !in_templates {
        let ts = templates_in(st, scope, &dir);
        if !ts.is_empty() {
            msg.push_str(&format!(" (This folder has templates: {}. Next time, pass one as template.)", ts.join(", ")));
        }
    }
    Ok(ok(msg))
}

enum PropOp {
    Rename(String, String),
    Retype(String, String),
    Delete(String),
}

/// A database's folder and base from what Claude names it (`Books`, `Books/`, `Books/Books.base`).
fn database_of(st: &AppState, scope: &Scope, db: &str) -> Result<(String, String, String), Out> {
    let db = db.trim().trim_matches('/');
    let dir = if db.to_ascii_lowercase().ends_with(".base") { parent(db).to_string() } else { db.to_string() };
    let bp = join(&dir, &format!("{}.base", basename(&dir)));
    match read_text(st, scope, &bp) {
        Some(t) if !dir.is_empty() => Ok((dir, bp, t)),
        _ => Err(fail(format!("{db} isn't a database: a database is a folder with a base of the same name ({bp}). Use list_notes to find it."))),
    }
}

/// A database's rows (pages directly in its folder, and the main page of a row with pages inside)
/// and its templates.
fn db_pages(st: &AppState, scope: &Scope, dir: &str) -> Vec<String> {
    let mut out = Vec::new();
    for (n, is_dir) in names_in(st, scope, dir) {
        if !is_dir && n.to_ascii_lowercase().ends_with(".md") {
            out.push(join(dir, &n));
        } else if is_dir && n != "Templates" && names_in(st, scope, &join(dir, &n)).iter().any(|(m, d)| !d && *m == format!("{n}.md")) {
            out.push(join(&join(dir, &n), &format!("{n}.md")));
        }
    }
    out.extend(templates_in(st, scope, dir).into_iter().map(|t| join(&join(dir, "Templates"), &format!("{t}.md"))));
    out
}

/// Change pages' text with `f` (None: leave it), each from its latest text. (changed, failed)
fn change_pages(st: &AppState, scope: &Scope, w: &Writer, pages: &[String], f: &dyn Fn(&str) -> Option<String>) -> (usize, usize) {
    let (mut changed, mut failed) = (0, 0);
    for p in pages {
        let r = (|| -> ApiResult<bool> {
            let real = note_real(scope, p)?;
            if !scope.can_edit_at(&real) {
                return Err(ApiError::forbidden("read only"));
            }
            for _ in 0..3 {
                let cur = read_note(st, &real)?;
                let Some(next) = f(&String::from_utf8_lossy(&cur)) else { return Ok(false) };
                match write_versioned(st, &real, &next, Some(&version(&cur)), w) {
                    Ok(_) => return Ok(true),
                    Err(e) if e.status == StatusCode::CONFLICT && e.msg == "changed" => continue,
                    Err(e) => return Err(e),
                }
            }
            Err(ApiError::conflict("changed"))
        })();
        match r {
            Ok(true) => changed += 1,
            Ok(false) => {}
            Err(_) => failed += 1,
        }
    }
    (changed, failed)
}

fn rows_word(n: usize) -> String {
    format!("{n} {}", if n == 1 { "page" } else { "pages" })
}

/// The headings of a page, in order, as links write them (md.js `headingRef`): outside its front
/// matter and code blocks, without formatting.
fn headings(text: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut lines = text.lines().peekable();
    if lines.peek().is_some_and(|l| l.trim_end() == "---") {
        lines.next();
        for l in lines.by_ref() {
            if matches!(l.trim_end(), "---" | "...") {
                break;
            }
        }
    }
    let mut fence: Option<String> = None;
    for l in lines {
        let t = l.trim_start_matches(' ');
        if l.len() - t.len() > 3 {
            continue;
        }
        if t.starts_with("```") || t.starts_with("~~~") {
            let mark: String = t.chars().take_while(|c| *c == t.as_bytes()[0] as char).collect();
            match &fence {
                Some(f) if mark.len() >= f.len() && t[mark.len()..].trim().is_empty() && mark.starts_with(&f[..1]) => fence = None,
                None => fence = Some(mark),
                _ => {}
            }
            continue;
        }
        if fence.is_some() {
            continue;
        }
        let n = t.chars().take_while(|c| *c == '#').count();
        if !(1..=6).contains(&n) || !(t.len() == n || t[n..].starts_with([' ', '\t'])) {
            continue;
        }
        let h = t[n..].trim();
        let h = h.trim_end_matches('#').trim_end();
        let plain: String = h.replace("**", "").replace("__", "").replace("==", "").replace("~~", "").chars().filter(|c| !matches!(c, '`' | '*')).collect();
        let r: String = plain.chars().map(|c| if matches!(c, '[' | ']' | '#' | '|' | '^' | '\\') { ' ' } else { c }).collect();
        out.push(r.split_whitespace().collect::<Vec<_>>().join(" "));
    }
    out
}

/// The one heading an edit renamed (from, to), as the web app tells one apart: the same headings
/// but one, and no other heading still called by the old name.
pub fn renamed_heading(before: &str, after: &str) -> Option<(String, String)> {
    let (a, b) = (headings(before), headings(after));
    if a.len() != b.len() {
        return None;
    }
    let key = crate::links::heading_key;
    let diff: Vec<usize> = (0..a.len()).filter(|&i| a[i] != b[i]).collect();
    let [i] = diff[..] else { return None };
    let (from, to) = (&a[i], &b[i]);
    if from.is_empty() || to.is_empty() || key(from) == key(to) || b.iter().any(|t| key(t) == key(from)) {
        return None;
    }
    Some((from.clone(), to.clone()))
}

/// Rename, retype or delete a database's property everywhere: its base first, then every row and
/// template (as the web app does).
fn db_property(st: &AppState, scope: &Scope, w: &Writer, db: &str, op: &PropOp) -> ApiResult<Out> {
    use crate::dbprops as P;
    let (dir, bp, text) = match database_of(st, scope, db) {
        Ok(x) => x,
        Err(out) => return Ok(out),
    };
    let pages = db_pages(st, scope, &dir);
    let key = match op {
        PropOp::Rename(k, _) | PropOp::Retype(k, _) | PropOp::Delete(k) => k.as_str(),
    };
    let texts: Vec<String> = pages.iter().filter_map(|p| read_text(st, scope, p)).collect();
    let with_key = texts.iter().filter(|t| P::with_fm(t, |f| P::remove_fm(f, key)).is_some()).count();
    let in_base = P::remove_from_base(&text, key) != text || P::used_in_base(&text, key);
    if with_key == 0 && !in_base {
        return Ok(fail(format!("No page in {dir} has a property called {key:?}, and its table doesn't use one. Read a row to see the exact names (they're case-sensitive).")));
    }
    let next_base = match op {
        PropOp::Rename(_, to) => {
            if to.is_empty() || !P::key_ok(to) {
                return Ok(fail(format!("{to:?} can't be a property name.")));
            }
            if to == key {
                return Ok(ok("That's already its name."));
            }
            P::rename_in_base(&text, key, to)
        }
        PropOp::Retype(_, ty) => P::set_type_in_base(&text, key, ty),
        PropOp::Delete(_) => P::remove_from_base(&text, key),
    };
    if next_base != text {
        let real = scope.to_real(&bp)?;
        if !scope.can_edit_at(&real) {
            return Err(ApiError::forbidden("read only"));
        }
        write_versioned(st, &real, &next_base, Some(&version(text.as_bytes())), w)?;
    }
    let (changed, failed) = match op {
        PropOp::Rename(_, to) => change_pages(st, scope, w, &pages, &|t| P::with_fm(t, |f| P::rename_fm(f, key, to))),
        PropOp::Retype(_, ty) => change_pages(st, scope, w, &pages, &|t| P::with_fm(t, |f| P::retype_fm(f, key, ty))),
        PropOp::Delete(_) => change_pages(st, scope, w, &pages, &|t| P::with_fm(t, |f| P::remove_fm(f, key))),
    };
    let name = basename(&dir);
    let mut msg = match op {
        PropOp::Rename(_, to) => {
            let clash = texts.iter().filter(|t| P::with_fm(t, |f| P::remove_fm(f, to)).is_some() && P::with_fm(t, |f| P::remove_fm(f, key)).is_some()).count();
            let mut m = format!("Renamed {key:?} to {to:?} in {name}: in its table and in {}.", rows_word(changed));
            if clash > 0 {
                m.push_str(&format!(" {} already had {to:?} and kept both; merge them by hand.", rows_word(clash)));
            }
            m
        }
        PropOp::Retype(_, ty) => format!("{key:?} in {name} is now {ty}: its column is, and {} had a value converted. Values that don't convert were kept.", rows_word(changed)),
        PropOp::Delete(_) => {
            let mut m = format!("Deleted {key:?} from {name}: from its table and from {}. Each page keeps the old value in its history.", rows_word(changed));
            if P::used_in_base(&text, key) {
                m.push_str(" Its filters or formulas still use it and now see it as empty.");
            }
            m
        }
    };
    if failed > 0 {
        msg.push_str(&format!(" {} couldn't be changed (locked or read only).", rows_word(failed)));
    }
    Ok(ok(msg))
}

/// Put a database's properties in a new order in every row and template.
fn reorder_properties(st: &AppState, scope: &Scope, w: &Writer, db: &str, order: &[String]) -> ApiResult<Out> {
    use crate::dbprops as P;
    let (dir, _, _) = match database_of(st, scope, db) {
        Ok(x) => x,
        Err(out) => return Ok(out),
    };
    let pages = db_pages(st, scope, &dir);
    let texts: Vec<String> = pages.iter().filter_map(|p| read_text(st, scope, p)).collect();
    let unknown: Vec<&String> = order.iter().filter(|k| !texts.iter().any(|t| P::with_fm(t, |f| P::remove_fm(f, k)).is_some())).collect();
    if !unknown.is_empty() {
        let names: Vec<String> = unknown.iter().map(|k| format!("{k:?}")).collect();
        return Ok(fail(format!("No page in {dir} has {}. Read a row to see the exact names (they're case-sensitive).", names.join(", "))));
    }
    let (changed, failed) = change_pages(st, scope, w, &pages, &|t| P::with_fm(t, |f| P::order_fm(f, order)));
    let mut msg = if changed == 0 {
        format!("The properties of {} are already in that order.", basename(&dir))
    } else {
        format!("Put the properties of {} in that order in {}. The table's columns have their own order, in each view.", basename(&dir), rows_word(changed))
    };
    if failed > 0 {
        msg.push_str(&format!(" {} couldn't be changed (locked or read only).", rows_word(failed)));
    }
    Ok(ok(msg))
}

/// Who made a change or wrote a comment, for Claude: labels are written for the person reading
/// them ("You", "You · via <connection>").
fn who(label: &str) -> String {
    let (person, via) = match label.split_once(" · via ") {
        Some((p, v)) => (p, Some(v)),
        None => (label, None),
    };
    let person = if person == "You" { "the user" } else { person };
    match via {
        Some(v) => format!("Claude for {person} ({v} connection)"),
        None => person.to_string(),
    }
}

/// A time (unix ms) in the account's time zone, as "2026-12-12 14:05".
fn when(st: &AppState, acct: &str, ms: u64) -> String {
    jiff::Timestamp::from_millisecond(ms as i64).map(|t| t.to_zoned(crate::notify::zone_of(st, acct)).strftime("%Y-%m-%d %H:%M").to_string()).unwrap_or_default()
}

fn clip(s: &str, n: usize) -> String {
    if s.chars().count() <= n { s.to_string() } else { format!("{}…", s.chars().take(n).collect::<String>()) }
}

/// Whether the connection can see the note at real path `p` (inside its account, not locked).
fn visible(scope: &Scope, p: &str) -> Option<String> {
    let c = scope.to_client(p)?;
    scope.to_real(&c).ok().map(|_| c)
}

fn query_database(st: &AppState, scope: &Scope, db: &str, view: Option<&str>, limit: usize) -> ApiResult<Out> {
    // a database, or any base file (Projects/Meetings.base: a table of notes from anywhere)
    let plain = db.trim().trim_matches('/');
    let named = if plain.to_ascii_lowercase().ends_with(".base") { plain.to_string() } else { format!("{plain}.base") };
    let (dir, bp, text) = match database_of(st, scope, db) {
        Ok(x) => x,
        Err(out) => match read_text(st, scope, &named) {
            Some(t) => (named.trim_end_matches(".base").to_string(), named.clone(), t),
            None => return Ok(out),
        },
    };
    let base_real = scope.to_real(&bp)?;
    let q = match crate::bases::query(st, &text, &base_real, None, view)? {
        Ok(q) => q,
        Err(d) => return Ok(fail(format!("Burrow can't compute this view here ({d}). List {dir} with list_notes and read the pages instead."))),
    };
    let rows: Vec<(String, Vec<(String, String)>)> = q.rows.into_iter().filter_map(|(p, props)| visible(scope, &p).map(|c| (c, props))).collect();
    let mut s = format!("{} — view {:?} ({} of {}): {}.", basename(&dir), q.view, q.views.iter().position(|v| *v == q.view).unwrap_or(0) + 1, q.views.len(), rows_word(rows.len()).replace("page", "row"));
    if q.views.len() > 1 {
        s.push_str(&format!(" Views: {}.", q.views.join(", ")));
    }
    if !q.columns.is_empty() {
        s.push_str(&format!(" Columns: {}.", q.columns.join(", ")));
    }
    s.push('\n');
    for (p, props) in rows.iter().take(limit) {
        let ps: Vec<String> = props.iter().map(|(k, v)| format!("{k}: {}", clip(v, 200))).collect();
        s.push_str(&format!("\n- {p}{}{}", if ps.is_empty() { "" } else { " — " }, ps.join("; ")));
    }
    if rows.len() > limit {
        s.push_str(&format!("\n\n… and {} more (raise limit).", rows.len() - limit));
    }
    Ok(ok(s))
}

fn backlinks(st: &AppState, scope: &Scope, p: &str) -> ApiResult<Out> {
    let real = scope.to_real(p)?;
    if !resolve(&st.root, &real)?.is_file() {
        return Err(ApiError::not_found("not found"));
    }
    let files = crate::links::note_files(&st.root, scope, &real)?;
    let mut list = Vec::new();
    crate::notes::md_files(&st.root, "", &mut list);
    let mut hits = Vec::new();
    for (np, abs) in list {
        if np == real {
            continue;
        }
        let Some(c) = visible(scope, &np) else { continue };
        let Ok(text) = fs::read_to_string(abs) else { continue };
        if !text.contains("[[") && !text.contains("](") {
            continue;
        }
        let n = crate::links::refs(&text, &np, &files).iter().filter(|r| matches!(&r.target, crate::links::Target::Note(t) | crate::links::Target::File(t) if *t == real)).count();
        if n > 0 {
            hits.push(c);
        }
    }
    if hits.is_empty() {
        return Ok(ok(format!("No page links to {p}.")));
    }
    hits.sort();
    Ok(ok(format!("{} link to {p}:\n\n{}", rows_word(hits.len()), hits.iter().map(|h| format!("- {h}")).collect::<Vec<_>>().join("\n"))))
}

fn read_file(st: &AppState, scope: &Scope, p: &str) -> ApiResult<Out> {
    let real = scope.to_real(p)?;
    let abs = resolve(&st.root, &real)?;
    let meta = fs::metadata(&abs).map_err(|_| ApiError::not_found("not found"))?;
    if meta.is_dir() {
        return Ok(fail(format!("{p} is a folder. Use list_notes to see what's in it.")));
    }
    let size = meta.len();
    let kb = |n: u64| if n >= 1 << 20 { format!("{:.1} MB", n as f64 / 1048576.0) } else { format!("{} KB", n.div_ceil(1024)) };
    let mime = crate::files::mime_for(&real);
    if crate::notes::is_md(&real) || crate::files::is_text_file(&real) || mime.starts_with("text/") || mime == "image/svg+xml" {
        if size > MAX_NOTE as u64 {
            return Ok(fail(format!("{p} is too big to read here ({}).", kb(size))));
        }
        return Ok(ok(String::from_utf8_lossy(&fs::read(&abs)?).into_owned()));
    }
    if matches!(mime, "image/png" | "image/jpeg" | "image/gif" | "image/webp") {
        if size > 5 << 20 {
            return Ok(fail(format!("{p} is an image of {}, too big to show here (5 MB at most).", kb(size))));
        }
        let mut o = ok(format!("{p} (an image, {})", kb(size)));
        o.image = Some((mime.to_string(), b64_std(&fs::read(&abs)?)));
        return Ok(o);
    }
    let kind = match mime.split('/').next() {
        Some("audio") => "an audio file".to_string(),
        Some("video") => "a video".to_string(),
        _ if mime == "application/pdf" => "a PDF".to_string(),
        _ => format!("a file ({mime})"),
    };
    Ok(ok(format!("{p} is {kind} of {}. Its contents can't be read from here; the user can open it in Burrow.", kb(size))))
}

/// Read a page's comments, or make a change to them (then show them).
fn comments(st: &AppState, scope: &Scope, w: &Writer, acct: &str, p: &str, change: Option<crate::comments::Change>) -> ApiResult<Out> {
    let real = note_real(scope, p)?;
    let text = String::from_utf8_lossy(&read_note(st, &real)?).into_owned();
    let owner = scope.is_owner();
    let viewer = Writer::from_scope(scope);
    let mut done = String::new();
    if let Some(mut ch) = change {
        if ch.op == "new" {
            let q = ch.quote.trim_matches('\n');
            let Some(i) = text.find(q).filter(|_| !q.trim().is_empty()) else {
                return Ok(fail(format!("{p} doesn't contain that exact text. Read it and quote a piece of it as it's written.")));
            };
            let pre: Vec<char> = text[..i].chars().collect();
            ch.prefix = pre[pre.len().saturating_sub(64)..].iter().collect();
            ch.suffix = text[i + q.len()..].chars().take(64).collect();
            ch.quote = q.to_string();
        }
        ch.path = p.to_string();
        match crate::comments::apply(st, &real, w, owner, &ch) {
            Ok(v) => {
                done = match ch.op.as_str() {
                    "new" => format!("Added a comment (thread {}). ", v["thread"].as_str().unwrap_or("")),
                    "reply" => "Replied. ".into(),
                    "resolve" => "Resolved. ".into(),
                    _ => "Opened it again. ".into(),
                };
            }
            Err(e) => return Ok(fail(format!("Couldn't change the comments on {p}: {}.", e.msg))),
        }
    }
    let v = crate::comments::threads(st, &real, &viewer, owner);
    let ts = v["threads"].as_array().cloned().unwrap_or_default();
    if ts.is_empty() {
        return Ok(ok(format!("{done}{p} has no comments.")));
    }
    let mut s = format!("{done}{} on {p}:\n", if ts.len() == 1 { "1 thread".to_string() } else { format!("{} threads", ts.len()) });
    for t in &ts {
        let state = t["resolved"].as_object().map(|r| format!(" — resolved by {}", who(r.get("who").and_then(Value::as_str).unwrap_or("someone")))).unwrap_or_default();
        let found = if text.contains(t["quote"].as_str().unwrap_or("\u{0}")) { "" } else { " (that text is no longer in the page)" };
        s.push_str(&format!("\nThread {} on \"{}\"{found}{state}\n", t["id"].as_str().unwrap_or(""), clip(t["quote"].as_str().unwrap_or(""), 120)));
        for m in t["messages"].as_array().into_iter().flatten() {
            s.push_str(&format!("  - {} ({}): {}\n", who(m["who"].as_str().unwrap_or("")), when(st, acct, m["at"].as_u64().unwrap_or(0)), m["text"].as_str().unwrap_or("")));
        }
    }
    Ok(ok(s))
}

/// List a page's versions, read one, or restore one.
fn versions(st: &AppState, scope: &Scope, w: &Writer, acct: &str, p: &str, op: &str, id: Option<&str>) -> ApiResult<Out> {
    let p = if p.to_ascii_lowercase().ends_with(".base.md") { p.trim_end_matches(".md").to_string() } else { p.to_string() };
    let real = crate::history::target(scope, &p)?;
    let viewer = Writer::from_scope(scope);
    let Some(id) = id else {
        let vs = crate::history::versions(st, &real, &viewer)?;
        if vs.is_empty() {
            return Ok(ok(format!("{p} has no earlier versions yet.")));
        }
        let mut s = format!("Earlier versions of {p}, newest first:\n");
        for (id, by, size) in vs.iter().take(50) {
            s.push_str(&format!("\n- {id}: {} by {} ({size} bytes)", when(st, acct, *id), who(by)));
        }
        if vs.len() > 50 {
            s.push_str(&format!("\n… and {} older.", vs.len() - 50));
        }
        return Ok(ok(s));
    };
    let missing = || Ok(fail(format!("{p} has no version {id}. Use list_versions to see its versions.")));
    let Ok(n) = crate::history::parse_id(id.trim()) else { return missing() };
    let Ok(b) = crate::history::version_text(st, &real, n) else { return missing() };
    if op == "read_version" {
        return Ok(ok(format!("{p} as it was on {}:\n\n{}", when(st, acct, n), String::from_utf8_lossy(&b))));
    }
    if !scope.can_edit_at(&real) {
        return Err(ApiError::forbidden("read only"));
    }
    let cur = read_note(st, &real)?;
    crate::history::restore_real(st, &real, n, &version(&cur), w, crate::history::now_ms())?;
    Ok(ok(format!("Restored {p} to how it was on {}. The text it replaced is kept as a version too.", when(st, acct, n))))
}

/// Create the missing folders of real folder `d` (each inside what the account can manage).
fn make_dirs(st: &AppState, scope: &Scope, d: &str) -> ApiResult<Result<(), Out>> {
    let mut dirs = Vec::new();
    let mut d = d.to_string();
    while !d.is_empty() && scope.can_manage_at(&d) && scope.root_of(&d).is_some_and(|r| r.real != d) {
        dirs.push(d.clone());
        d = parent(&d).to_string();
    }
    let _w = st.write_lock.lock().unwrap();
    for d in dirs.iter().rev() {
        crate::notes::clean(basename(d))?;
        let abs = resolve(&st.root, d)?;
        if abs.is_file() {
            return Ok(Err(fail(format!("{} is a page, not a folder.", client_path(scope, d)))));
        }
        if !abs.exists() {
            fs::create_dir(&abs)?;
        }
    }
    Ok(Ok(()))
}

/// Move or rename `from` to `to`, as the web app does: links follow (the server rewrites them), and
/// a page with pages inside, or a database, goes with its folder.
fn move_page(st: &AppState, scope: &Scope, from: &str, to: &str) -> ApiResult<Out> {
    let clean = |p: &str| p.trim().trim_matches('/').to_string();
    let (mut from, mut to) = (clean(from), clean(to));
    if from.is_empty() || to.is_empty() || scope.client_clean(&from)?.is_empty() || scope.client_clean(&to)?.is_empty() {
        return Ok(fail("Give both where it is and where it goes."));
    }
    let exists = |p: &str| scope.to_real(p).ok().and_then(|r| resolve(&st.root, &r).ok()).is_some_and(|a| a.exists());
    if !exists(&from) && exists(&format!("{from}.md")) {
        from.push_str(".md");
    }
    let rf = scope.to_real(&from)?;
    let af = resolve(&st.root, &rf)?;
    if !af.exists() {
        return Err(ApiError::not_found("not found"));
    }
    let is_dir = af.is_dir();
    let ext = |p: &str| p.rsplit_once('.').map(|(_, e)| format!(".{}", e.to_ascii_lowercase())).unwrap_or_default();
    if !is_dir && !to.contains('.') || (!is_dir && ext(&to) != ext(&from) && matches!(ext(&from).as_str(), ".md" | ".base")) {
        to = format!("{to}{}", &from[from.rfind('.').unwrap_or(from.len())..]);
    }
    // a page with pages inside (Ideas/Ideas.md) or a database's base: its folder moves, renamed
    let lead_dir = {
        let d = parent(&from);
        (!is_dir && !d.is_empty() && basename(d) == stem(&from)).then(|| d.to_string())
    };
    let (src, dst, inner) = match &lead_dir {
        Some(d) => {
            let pt = parent(&to);
            let home = if pt == d.as_str() { parent(d).to_string() } else { pt.to_string() };
            let nd = join(&home, stem(&to));
            (d.clone(), nd.clone(), Some((join(&nd, basename(&from)), join(&nd, &format!("{}{}", stem(&to), ext(&from))))))
        }
        None if is_dir => {
            let lead = ["md", "base"].iter().map(|e| join(&from, &format!("{}.{e}", basename(&from)))).find(|p| exists(p));
            let inner = lead.filter(|_| basename(&from) != basename(&to)).map(|l| (join(&to, basename(&l)), join(&to, &format!("{}{}", basename(&to), ext(&l)))));
            (from.clone(), to.clone(), inner)
        }
        None => (from.clone(), to.clone(), None),
    };
    if src == dst && inner.is_none() {
        return Ok(ok("It's already there."));
    }
    if scope.at_virtual_root(&src) || scope.at_virtual_root(&dst) {
        return Err(ApiError::forbidden("not allowed"));
    }
    let rs = scope.to_real(&src)?;
    let rd = match scope.to_real(&dst) {
        Ok(r) => r,
        Err(e) => return Ok(explain(e, &dst)),
    };
    if !scope.can_manage_at(&rs) || !scope.can_manage_at(&rd) || !scope.same_root(&rs, &rd) {
        return Err(ApiError::forbidden("not allowed"));
    }
    if src != dst && resolve(&st.root, &rd)?.exists() {
        return Ok(fail(format!("{dst} already exists. Pick another name.")));
    }
    if let Err(out) = make_dirs(st, scope, parent(&rd))? {
        return Ok(out);
    }
    let mut updated = if src != dst { crate::api::move_real(st, &rs, &rd)? } else { Vec::new() };
    if let Some((a, b)) = &inner
        && a != b
    {
        let (ra, rb) = (scope.to_real(a)?, scope.to_real(b)?);
        updated.extend(crate::api::move_real(st, &ra, &rb)?);
    }
    updated.sort();
    updated.dedup();
    let where_now = inner.as_ref().map(|(_, b)| b.clone()).filter(|_| lead_dir.is_some()).unwrap_or_else(|| dst.clone());
    let mut s = format!("Moved {from} to {where_now}.");
    if !updated.is_empty() {
        s.push_str(&format!(" Links in {} were updated.", rows_word(updated.len())));
    }
    Ok(ok(s))
}

/// The base text of a new database in client folder `folder` (`dbText` in app.js), with `cols`.
pub fn db_text(folder: &str, cols: &[String]) -> String {
    let f = format!("file.inFolder({})", serde_json::to_string(folder).unwrap_or_default());
    let needs_quote = f.contains(": ") || f.contains(" #") || f.starts_with([' ', '\'', '"']) || f.ends_with(char::is_whitespace);
    let f = if needs_quote { format!("'{}'", f.replace('\'', "''")) } else { f };
    let mut s = format!("filters:\n  and:\n    - {f}\n    - file.ext == \"md\"\nviews:\n  - type: table\n    name: Table\n    order:\n      - file.name\n");
    for c in cols {
        s.push_str(&format!("      - {}\n", crate::bases::yaml_str(c)));
    }
    s
}

fn create_database(st: &AppState, scope: &Scope, w: &Writer, folder: &str, cols: &[String]) -> ApiResult<Out> {
    if folder.is_empty() {
        return Ok(fail("Name the folder, e.g. \"Books\"."));
    }
    if basename(folder) == "Templates" {
        return Ok(fail("A Templates folder holds a database's templates; it can't be a database itself."));
    }
    let name = basename(folder).to_string();
    let bp = join(folder, &format!("{name}.base"));
    if read_text(st, scope, &bp).is_some() {
        return Ok(fail(format!("{folder} is already a database ({bp}). Read that file to see its columns.")));
    }
    let mut seen: Vec<String> = Vec::new();
    for c in cols {
        let c = c.strip_prefix("note.").unwrap_or(c);
        if !c.is_empty() && c != "file.name" && c.len() <= 100 && !seen.iter().any(|x| x == c) {
            seen.push(c.to_string());
        }
    }
    let text = db_text(folder, &seen);
    let path = match create_file(st, scope, w, &bp, &text)? {
        Ok(path) => path,
        Err(out) => return Ok(out),
    };
    let entries = names_in(st, scope, folder);
    // pages directly in it, and the main page of a row with pages inside (Books/Dune/Dune.md)
    let rows = entries
        .iter()
        .filter(|(n, d)| match d {
            false => n.ends_with(".md"),
            true => n != "Templates" && names_in(st, scope, &join(folder, n)).iter().any(|(m, _)| *m == format!("{n}.md")),
        })
        .count();
    let ts = templates_in(st, scope, folder);
    let mut msg = format!("Created the {name} database ({path}). Its rows are the pages directly in {folder}/: {rows} so far.");
    if ts.is_empty() {
        msg.push_str(&format!(" To give it a template, create a page in {folder}/Templates/ (it may use {{{{title}}}}, {{{{date}}}} and {{{{time}}}})."));
    } else {
        msg.push_str(&format!(" Its templates: {}.", ts.join(", ")));
    }
    Ok(ok(msg))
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
    fn heading_renames() {
        let page = "---\ntitle: x\n---\n# Plan\n\n## Who to call\n\n```\n# not a heading\n```\n## Budget ##\n";
        assert_eq!(renamed_heading(page, &page.replace("Who to call", "Contacts")), Some(("Who to call".into(), "Contacts".into())));
        assert_eq!(renamed_heading(page, &page.replace("## Budget ##", "## **Money**")), Some(("Budget".into(), "Money".into())));
        // not a rename: text edits, case only, a heading added, two changed, code
        assert_eq!(renamed_heading(page, &page.replace("title: x", "title: y")), None);
        assert_eq!(renamed_heading(page, &page.replace("Who to call", "who to call")), None);
        assert_eq!(renamed_heading(page, &format!("{page}## New\n")), None);
        assert_eq!(renamed_heading(page, &page.replace("Plan", "P").replace("Budget", "B")), None);
        assert_eq!(renamed_heading(page, &page.replace("# not a heading", "# changed")), None);
        // another heading still has the old name: links to it stay right
        assert_eq!(renamed_heading("## A\n## A\n", "## A\n## B\n"), None);
    }

    #[test]
    fn templates_fill_in() {
        let f = |t: &str| fill_template(t, "Dune", "2026-12-12", "09:05");
        assert_eq!(f("# {{title}}\nRead {{ date }} at {{TIME}}"), "# Dune\nRead 2026-12-12 at 09:05");
        assert_eq!(f("{{other}} {{title"), "{{other}} {{title");
        assert_eq!(f("{{}}{{title}}}"), "{{}}Dune}");
    }

    #[test]
    fn props_join_the_front_matter() {
        let p = |k: &str, v: &str| (k.to_string(), v.to_string());
        let props = [p("status", "Planned"), p("tags", "[book]")];
        assert_eq!(with_props("Text\n", &props), "---\nstatus: Planned\ntags: [book]\n---\nText\n");
        assert_eq!(with_props("---\nstatus: Done\nauthor:\n---\nText\n", &props), "---\ntags: [book]\nstatus: Done\nauthor:\n---\nText\n");
        assert_eq!(with_props("---\nstatus: x\ntags: [a]\n---\n", &props), "---\nstatus: x\ntags: [a]\n---\n");
        assert_eq!(with_props("---\r\na: 1\r\n---\r\nT", &[p("b", "2")]), "---\r\nb: 2\na: 1\r\n---\r\nT");
        // no closing line: not front matter
        assert_eq!(with_props("---\nnot closed\n", &[p("b", "2")]), "---\nb: 2\n---\n---\nnot closed\n");
        assert_eq!(with_props("T", &[]), "T");
    }

    #[test]
    fn new_databases() {
        let t = db_text("Reading/Books", &["status".into(), "read on".into(), "yes".into()]);
        assert_eq!(
            t,
            "filters:\n  and:\n    - file.inFolder(\"Reading/Books\")\n    - file.ext == \"md\"\nviews:\n  - type: table\n    name: Table\n    order:\n      - file.name\n      - status\n      - read on\n      - \"yes\"\n"
        );
        assert!(db_text("A: b", &[]).contains("- 'file.inFolder(\"A: b\")'"));
        // the base it makes lists the folder's pages, and needs nothing of a new one
        assert!(crate::bases::new_note_props(&t).is_empty());
    }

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
    fn labels_for_claude() {
        assert_eq!(who("You"), "the user");
        assert_eq!(who("You · via Test"), "Claude for the user (Test connection)");
        assert_eq!(who("Sam · via Laptop"), "Claude for Sam (Laptop connection)");
        assert_eq!(who("Shared link (Can edit)"), "Shared link (Can edit)");
    }

    #[test]
    fn read_only_tools() {
        let names = |w| tool_list(w).iter().map(|t| t["name"].as_str().unwrap().to_string()).collect::<Vec<_>>();
        assert_eq!(names(false), ["search_notes", "list_notes", "read_note", "query_database", "backlinks", "read_file", "read_comments", "list_versions", "read_version"]);
        assert_eq!(names(true).len(), 22);
    }
}
