//! The Claude Desktop extension: its manifest and the small bridge it runs, built for this server.

use super::*;

pub(super) const BRIDGE_JS: &str = include_str!("bridge.js");

#[derive(Deserialize)]
pub struct ExtQuery {
    #[serde(default)]
    pub(super) url: String,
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
        "long_description": "Connects Claude to your Burrow server. Claude can search and read your notes, create pages, append to them, replace text in them, set their properties, move them, add attachments, comment on them and restore earlier versions, and read, fill in and change your databases. It can't delete or share anything, and password-locked folders stay closed. Every change is kept in the page's history.",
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
pub(super) fn clean_url(u: &str) -> String {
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
