//! Shares from connected Burrows (docs/plans/cross-server-sharing.md, steps 2–4): an account
//! pastes a share link from a Burrow this one is paired with (fed.rs); the other Burrow claims
//! the link for us, so from then on it works only here. The account opens it at `/r/<id>`, where
//! the app runs as on a share link, with every `/api/…` call going to `/api/remote/<id>/…`: we
//! check the share is the caller's and forward the call over the sealed channel. Nothing from the
//! other Burrow is stored here; `.burrow/remote-shares.json` holds only the links.

use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use axum::Json;
use axum::body::Bytes;
use axum::extract::{Path, RawQuery, State};
use axum::http::{HeaderMap, Method, StatusCode, header};
use axum::response::{IntoResponse, Response};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::AppState;
use crate::api::blocking;
use crate::auth::{SessionKind, now, random_hex};
use crate::error::{ApiError, ApiResult, J};
use crate::fed::{self, CallErr, Peer};
use crate::notes::atomic_write;
use crate::notify::FromPeer;

/// Most links one account keeps.
const MAX: usize = 500;
/// Most bytes sent to another Burrow in one call (an upload, base64 in a sealed request).
const MAX_SEND: usize = 5 << 20;

#[derive(Serialize, Deserialize, Clone)]
pub struct RemoteShare {
    pub id: String,
    /// Who added it: "owner" or a user id. Only they see and open it.
    pub account: String,
    /// The pair id of the Burrow it's from.
    pub peer: String,
    token: String,
    /// A password link's session there, once unlocked.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    session: Option<String>,
    /// "dir", "file" or "person".
    pub kind: String,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub perm: Value,
    #[serde(default)]
    pub password: bool,
    pub added: u64,
}

pub struct Remote {
    file: PathBuf,
    list: Mutex<Vec<RemoteShare>>,
}

impl Remote {
    pub fn load(file: PathBuf) -> Self {
        let list = std::fs::read(&file).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default();
        Remote { file, list: Mutex::new(list) }
    }

    fn update<T>(&self, f: impl FnOnce(&mut Vec<RemoteShare>) -> T) -> ApiResult<T> {
        let mut l = self.list.lock().unwrap();
        let mut next = l.clone();
        let out = f(&mut next);
        if let Some(p) = self.file.parent() {
            std::fs::create_dir_all(p)?;
        }
        atomic_write(&self.file, &serde_json::to_vec_pretty(&next).unwrap_or_default())?;
        *l = next;
        Ok(out)
    }

    /// Account `account` is gone, and what it had from other Burrows with it.
    pub fn forget(&self, account: &str) -> ApiResult<()> {
        let any = self.list.lock().unwrap().iter().any(|r| r.account == account);
        if any { self.update(|l| l.retain(|r| r.account != account)) } else { Ok(()) }
    }

    /// Add `r`, unless its account has too many.
    fn add(&self, r: RemoteShare) -> ApiResult<()> {
        if self.list.lock().unwrap().iter().filter(|x| x.account == r.account).count() >= MAX {
            return Err(ApiError::conflict("There are too many shares from other Burrows. Remove some first."));
        }
        self.update(|l| l.push(r))
    }

    fn mine(&self, account: &str, id: &str) -> Option<RemoteShare> {
        self.list.lock().unwrap().iter().find(|r| r.id == id && r.account == account).cloned()
    }
}

/// The caller's account: the owner or a user (share-link visitors have none).
fn account(st: &AppState, h: &HeaderMap) -> ApiResult<String> {
    if st.header_share(h).is_some() {
        return Err(ApiError::forbidden("not on a shared link"));
    }
    match st.session_kind(h) {
        Some(SessionKind::Owner) => Ok("owner".into()),
        Some(SessionKind::User(id)) => Ok(id),
        Some(_) => Err(ApiError::forbidden("not on a shared link")),
        None => Err(ApiError::unauthorized("log in")),
    }
}

/// Account `me` ("owner" or a user id) as the other Burrow should know it: (username, name).
fn who(st: &AppState, me: &str) -> (String, String) {
    let u = st.users.lock().unwrap();
    let username = if me == "owner" { u.owner.username.clone().unwrap_or_else(|| crate::shares::TO_OWNER.into()) } else { u.find(me).map(|x| x.username.clone()).unwrap_or_default() };
    (username, u.display_name((me != "owner").then_some(me)))
}

/// A share's permission as its Burrow says it: "read" or "edit", else none.
fn perm_of(v: &Value) -> Value {
    json!(v.as_str().filter(|p| ["read", "edit"].contains(p)))
}

/// Share `r`'s share-info as its Burrow says it. What asks for a password or an account is ours to say.
fn info_of(r: &RemoteShare, mut v: Value) -> Option<Value> {
    let o = v.as_object_mut()?;
    if o.get("kind") == Some(&json!("invite")) {
        return None;
    }
    for k in ["used", "yours", "claim", "signup"] {
        o.remove(k);
    }
    o.insert("locked".into(), json!(r.password && o.get("locked") == Some(&json!(true))));
    Some(v)
}

fn valid_token(t: &str) -> bool {
    (16..=128).contains(&t.len()) && t.chars().all(|c| c.is_ascii_alphanumeric())
}

/// A share link's Burrow address and token: `<address>/s/<token>`.
fn parse_link(url: &str) -> Result<(String, String), String> {
    let bad = || "That isn’t a Burrow share link. It looks like https://…/s/…".to_string();
    let u = url.trim().split(['?', '#']).next().unwrap_or("");
    let (base, token) = u.trim_end_matches('/').rsplit_once("/s/").ok_or_else(bad)?;
    if token.len() < 16 || token.len() > 128 || !token.chars().all(|c| c.is_ascii_alphanumeric()) {
        return Err(bad());
    }
    Ok((fed::normal_url(base)?, token.to_string()))
}

fn json_of(r: &RemoteShare, peers: &[Peer]) -> Value {
    let p = peers.iter().find(|p| p.id == r.peer);
    json!({
        "id": r.id, "kind": r.kind, "name": r.name, "perm": r.perm,
        "locked": r.password && r.session.is_none(),
        "added": r.added,
        "from": p.map(|p| json!({ "name": p.name, "url": p.url })),
    })
}

/// A status another Burrow answered with. Never 401: to the app that means our own login.
fn their_status(s: u64) -> StatusCode {
    u16::try_from(s).ok().filter(|s| (200..=599).contains(s) && *s != 401).and_then(|s| StatusCode::from_u16(s).ok()).unwrap_or(StatusCode::BAD_GATEWAY)
}

fn call_err(e: CallErr, p: &Peer) -> ApiError {
    match e {
        CallErr::Remote(404 | 410, m) => ApiError::new(StatusCode::GONE, m),
        CallErr::Remote(s, m) => ApiError::new(their_status(s as u64), m),
        e => ApiError::new(StatusCode::BAD_GATEWAY, e.message(p)),
    }
}

/// `GET /api/remote`: the caller's shares from connected Burrows.
pub async fn list(State(st): State<Arc<AppState>>, headers: HeaderMap) -> ApiResult<Json<Value>> {
    let me = account(&st, &headers)?;
    let peers = st.fed.peers();
    let l = st.remote.list.lock().unwrap();
    Ok(Json(json!(l.iter().filter(|r| r.account == me).map(|r| json_of(r, &peers)).collect::<Vec<_>>())))
}

#[derive(Deserialize)]
pub struct Change {
    op: String,
    #[serde(default)]
    url: String,
    #[serde(default)]
    id: String,
}

/// `POST /api/remote {op}`: `add {url}` (a share link from a connected Burrow), `remove {id}`.
pub async fn change(State(st): State<Arc<AppState>>, headers: HeaderMap, J(b): J<Change>) -> ApiResult<Json<Value>> {
    let me = account(&st, &headers)?;
    let st2 = st.clone();
    blocking(move || {
        let st = &*st2;
        match b.op.as_str() {
            "add" => {
                let (base, token) = parse_link(&b.url).map_err(ApiError::bad)?;
                let peers = st.fed.peers();
                let Some(peer) = peers.iter().rev().find(|p| p.url == base) else {
                    return Err(ApiError::bad(format!("{base} isn’t connected to this Burrow. Its owner and yours connect them first, in Settings → Connected Burrows.")));
                };
                if let Some(r) = st.remote.list.lock().unwrap().iter().find(|r| r.account == me && r.peer == peer.id && r.token == token) {
                    return Ok(json_of(r, &peers));
                }
                let (username, name) = who(st, &me);
                st.fed.met(peer, &me);
                let info = fed::call(st, peer, "claim", json!({ "token": token, "username": username, "name": name, "account": me })).map_err(|e| call_err(e, peer))?;
                // claimed for us: the share with us there (perhaps one we already have)
                let token = info["token"].as_str().filter(|t| valid_token(t)).map(str::to_string).unwrap_or(token);
                if let Some(r) = st.remote.list.lock().unwrap().iter().find(|r| r.account == me && r.peer == peer.id && r.token == token) {
                    return Ok(json_of(r, &peers));
                }
                let r = RemoteShare {
                    id: random_hex(8),
                    account: me.clone(),
                    peer: peer.id.clone(),
                    token,
                    session: None,
                    kind: info["kind"].as_str().filter(|k| k.len() <= 20).unwrap_or("dir").to_string(),
                    name: info["name"].as_str().map(|s| s.chars().take(120).collect()),
                    perm: perm_of(&info["perm"]),
                    password: info["locked"] == json!(true),
                    added: now(),
                };
                let out = json_of(&r, &peers);
                st.remote.add(r)?;
                Ok(out)
            }
            "remove" => {
                let Some(r) = st.remote.mine(&me, &b.id) else { return Ok(json!({ "ok": true })) };
                st.remote.update(|l| l.retain(|x| x.id != r.id))?;
                // the other Burrow frees the link (no one else here had it)
                let others = st.remote.list.lock().unwrap().iter().any(|x| x.peer == r.peer && x.token == r.token);
                if let (Some(p), false) = (st.fed.peer(&r.peer), others) {
                    fed::tell(st, p, "drop", json!({ "token": r.token }));
                }
                Ok(json!({ "ok": true }))
            }
            _ => Err(ApiError::bad("unknown op")),
        }
    })
    .await
    .map(Json)
}

/// Our account a peer means: by its id if it knows that, else by username.
fn meant(st: &AppState, args: &Value) -> Result<String, (u16, String)> {
    let u = st.users.lock().unwrap();
    let found = match fed::account_id(args) {
        Some(id) => (id == crate::shares::TO_OWNER || u.find(&id).is_some()).then_some(id),
        None => u.account(args["username"].as_str().unwrap_or("")),
    };
    found.ok_or((404, "No account with that username".to_string()))
}

/// `offer {token, username, from, items, perm}` from Burrow `peer`: `from` there shared `items`
/// with our account `username`. It goes in their sidebar (once), and their inbox.
pub fn offered(st: &AppState, peer: &Peer, token: &str, args: &Value) -> Result<Value, (u16, String)> {
    let account = meant(st, args)?;
    // one-way: for our owner, or someone who took a link from it (the same answer as for nobody)
    if peer.receives && account != crate::shares::TO_OWNER && !peer.people.contains(&account) && !st.remote.list.lock().unwrap().iter().any(|r| r.peer == peer.id && r.account == account) {
        return Err((404, "No account with that username".into()));
    }
    if token.len() < 16 || token.len() > 128 || !token.chars().all(|c| c.is_ascii_alphanumeric()) {
        return Err((400, "bad token".into()));
    }
    let from = fed::person_name(args["from"].as_str().unwrap_or(""));
    let from = if from.is_empty() { peer.name.clone() } else { from };
    let existing = st.remote.list.lock().unwrap().iter().find(|r| r.peer == peer.id && r.token == token && r.account == account).map(|r| r.id.clone());
    let id = match existing {
        Some(id) => id,
        None => {
            let r = RemoteShare {
                id: random_hex(8), account: account.clone(), peer: peer.id.clone(), token: token.into(), session: None,
                kind: "person".into(), name: Some(from.clone()), perm: perm_of(&args["perm"]), password: false, added: now(),
            };
            if st.remote.list.lock().unwrap().iter().any(|x| x.peer == peer.id && x.token == token) {
                return Err((409, "That is shared with someone else here.".into()));
            }
            let id = r.id.clone();
            st.remote.add(r).map_err(|e| (e.status.as_u16(), e.msg))?;
            id
        }
    };
    let items: Vec<String> = args["items"].as_array().map(|a| a.iter().filter_map(|v| v.as_str()).map(|s| fed::person_name(s.strip_suffix(".md").unwrap_or(s))).filter(|s| !s.is_empty()).take(20).collect()).unwrap_or_default();
    let title = match items.as_slice() {
        [] => "something".to_string(),
        [one] => one.clone(),
        [one, rest @ ..] => format!("{one} and {} more", rest.len()),
    };
    let who = format!("{from} · {}", fed::burrow_label(&peer.name));
    crate::notify::deliver_remote(st, &account, "share", FromPeer { title: &title, text: "", url: &format!("/r/{id}"), who: &who, when: None, at: args["at"].as_u64() });
    Ok(json!({ "ok": true }))
}

/// Most shares asked at once by the searches across them.
const MAX_ASK: usize = 30;

/// One GET of the share API on each of the caller's shares from connected Burrows, at once: the
/// share and its JSON answer, for those that answered (locked, unreachable or failing ones are
/// left out: this is for search and the switcher, which do without them).
fn ask_all(st: &AppState, me: &str, path: &str, query: &str) -> Vec<(RemoteShare, Value)> {
    let mine: Vec<RemoteShare> = st.remote.list.lock().unwrap().iter().filter(|r| r.account == me && (!r.password || r.session.is_some())).take(MAX_ASK).cloned().collect();
    let (username, who) = who(st, me);
    std::thread::scope(|sc| {
        let hs: Vec<_> = mine
            .into_iter()
            .map(|r| {
                let (username, who) = (&username, &who);
                sc.spawn(move || {
                    let peer = st.fed.peer(&r.peer)?;
                    let args = json!({ "token": r.token, "session": r.session, "method": "GET", "path": path, "query": query, "who": who, "username": username, "account": me });
                    let v = fed::call_soon(st, &peer, "api", args).ok()?;
                    if v["status"] != json!(200) {
                        return None;
                    }
                    let body: Value = serde_json::from_slice(&v["body"].as_str().and_then(crate::push::b64d)?).ok()?;
                    Some((r, body))
                })
            })
            .collect();
        hs.into_iter().filter_map(|h| h.join().ok().flatten()).collect()
    })
}

fn about(r: &RemoteShare, peers: &[Peer]) -> Value {
    let from = peers.iter().find(|p| p.id == r.peer).map(|p| fed::burrow_label(&p.name));
    json!({ "id": r.id, "name": r.name, "kind": r.kind, "from": from })
}

/// `GET /api/remote-search?q=…`: the caller's shares from connected Burrows, searched.
pub async fn search_all(State(st): State<Arc<AppState>>, headers: HeaderMap, RawQuery(q): RawQuery) -> ApiResult<Json<Value>> {
    let me = account(&st, &headers)?;
    let q = q.unwrap_or_default().split('&').find_map(|kv| kv.strip_prefix("q=")).unwrap_or("").to_string();
    if q.is_empty() || q.len() > 600 || q.chars().any(|c| c.is_control() || c == ' ' || c == '#') {
        return Ok(Json(json!([])));
    }
    blocking(move || {
        let peers = st.fed.peers();
        let out: Vec<Value> = ask_all(&st, &me, "/api/search", &format!("q={q}&limit=8"))
            .into_iter()
            .filter(|(_, b)| b["results"].as_array().is_some_and(|a| !a.is_empty()))
            .map(|(r, b)| {
                let mut v = about(&r, &peers);
                v["results"] = b["results"].clone();
                v["total"] = b["total"].clone();
                v
            })
            .collect();
        Ok(Json(json!(out)))
    })
    .await
}

/// `GET /api/remote-pages`: the caller's shares from connected Burrows, each with its tree and
/// share-info (for the sidebar and the quick switcher).
pub async fn pages_all(State(st): State<Arc<AppState>>, headers: HeaderMap) -> ApiResult<Json<Value>> {
    let me = account(&st, &headers)?;
    blocking(move || {
        let peers = st.fed.peers();
        let (trees, infos) = std::thread::scope(|sc| {
            let infos = sc.spawn(|| ask_all(&st, &me, "/api/share-info", ""));
            (ask_all(&st, &me, "/api/tree", "all=1"), infos.join().unwrap_or_default())
        });
        let out: Vec<Value> = trees
            .into_iter()
            .map(|(r, b)| {
                let mut v = about(&r, &peers);
                v["info"] = infos.iter().find(|(i, _)| i.id == r.id).and_then(|(r, i)| info_of(r, i.clone())).unwrap_or(Value::Null);
                v["tree"] = b;
                v
            })
            .collect();
        Ok(Json(json!(out)))
    })
    .await
}

/// `notify {token, username, kind, path, title, text, who}` from Burrow `peer`: our account was
/// mentioned on a page it shares with them. Into their inbox, opening the page here.
pub fn notified(st: &AppState, peer: &Peer, token: &str, args: &Value) -> Result<Value, (u16, String)> {
    let account = meant(st, args)?;
    // only for something they have from that Burrow
    let r = st.remote.list.lock().unwrap().iter().find(|r| r.peer == peer.id && r.token == token && r.account == account).cloned().ok_or((404, "not shared".to_string()))?;
    let kind = match args["kind"].as_str() {
        Some(k @ ("mention" | "comment" | "reminder")) => k,
        _ => return Err((400, "bad kind".into())),
    };
    let path = args["path"].as_str().filter(|p| p.len() <= 4096).unwrap_or("");
    let url = if path.is_empty() { format!("/r/{}", r.id) } else { format!("/r/{}#/{}", r.id, enc_path(path)) };
    let who = fed::person_name(args["who"].as_str().unwrap_or(""));
    let who = match who.as_str() {
        "" => format!("Someone · {}", fed::burrow_label(&peer.name)),
        // already someone from a Burrow (a third one)
        w if w.contains(" · ") => w.to_string(),
        w => format!("{w} · {}", fed::burrow_label(&peer.name)),
    };
    let title = fed::person_name(args["title"].as_str().unwrap_or(""));
    let text: String = args["text"].as_str().unwrap_or("").chars().take(500).collect();
    let when = args["when"].as_str().filter(|_| kind == "reminder").map(|w| w.chars().take(16).collect());
    crate::notify::deliver_remote(st, &account, kind, FromPeer { title: &title, text: &text, url: &url, who: &who, when, at: args["at"].as_u64() });
    Ok(json!({ "ok": true }))
}

/// A path for a URL hash: each segment percent-encoded as the app does (`encodeURIComponent`).
pub(crate) fn enc_path(p: &str) -> String {
    p.split('/')
        .map(|s| s.bytes().map(|b| if b.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&b) { (b as char).to_string() } else { format!("%{b:02X}") }).collect::<String>())
        .collect::<Vec<_>>()
        .join("/")
}

/// The Burrow `peer` freed or revoked link `token`: it leaves the sidebars here.
pub fn released(st: &AppState, peer: &str, token: &str) {
    if let Err(e) = st.remote.update(|l| l.retain(|r| !(r.peer == peer && r.token == token))) {
        eprintln!("burrow: forgetting a link: {}", e.msg);
    }
}

/// `/api/remote/<id>/<call>`: one of the share's API calls, forwarded to its Burrow. `share-unlock`
/// unlocks a password link (its session stays here); `file` answers the bytes, served as our own
/// files are; everything else answers JSON.
pub async fn proxy(State(st): State<Arc<AppState>>, Path((id, rest)): Path<(String, String)>, method: Method, RawQuery(query): RawQuery, headers: HeaderMap, body: Bytes) -> Response {
    match forward(st, id, rest, method, query, headers, body).await {
        Ok(r) => r,
        Err(e) => e.into_response(),
    }
}

async fn forward(st: Arc<AppState>, id: String, rest: String, method: Method, query: Option<String>, headers: HeaderMap, body: Bytes) -> ApiResult<Response> {
    let me = account(&st, &headers)?;
    // only the app's own requests change things: JSON, or an upload saying it's ours (another site
    // can send neither without the browser asking first)
    if method != Method::GET {
        let json = headers.get(header::CONTENT_TYPE).and_then(|v| v.to_str().ok()).is_some_and(|v| v.trim_start().to_ascii_lowercase().starts_with("application/json"));
        let ours = headers.get("x-requested-with").and_then(|v| v.to_str().ok()) == Some("burrow");
        if !json && !ours {
            return Err(ApiError::forbidden("not from Burrow"));
        }
    }
    if body.len() > MAX_SEND {
        return Err(ApiError::new(StatusCode::PAYLOAD_TOO_LARGE, "Files sent to another Burrow can be at most 5 MB for now."));
    }
    let r = st.remote.mine(&me, &id).ok_or_else(|| ApiError::not_found("share not found"))?;
    let peer = st.fed.peer(&r.peer).ok_or_else(|| ApiError::new(StatusCode::GONE, "The Burrow this came from isn’t connected anymore."))?;
    let st2 = st.clone();
    if rest == "share-unlock" && method == Method::POST {
        if !r.password {
            return Ok(Json(json!({ "ok": true })).into_response()); // unlocked in another tab
        }
        let pw = serde_json::from_slice::<Value>(&body).ok().and_then(|v| v["password"].as_str().map(str::to_string)).unwrap_or_default();
        let (p2, tok) = (peer.clone(), r.token.clone());
        let (username, name) = who(&st, &me);
        let v = blocking(move || fed::call(&st2, &p2, "unlock", json!({ "token": tok, "password": pw, "username": username, "name": name, "account": me })).map_err(|e| match e {
            CallErr::Remote(401, _) => ApiError::forbidden("That password isn’t right. Try again."),
            e => call_err(e, &p2),
        })).await?;
        let session = v["session"].as_str().filter(|s| s.len() <= 200).map(str::to_string);
        // unlocked, it became a share with us there: no password from now on, and one entry for it
        let person = v["token"].as_str().filter(|t| valid_token(t)).map(str::to_string);
        st.remote.update(|l| {
            if let Some(t) = &person {
                l.retain(|x| x.id == r.id || !(x.account == r.account && x.peer == r.peer && x.token == *t));
            }
            for x in l.iter_mut().filter(|x| x.id == r.id) {
                x.session = session.clone();
                if let Some(t) = &person {
                    (x.token, x.kind, x.password) = (t.clone(), "person".into(), false);
                    x.name = v["name"].as_str().map(|s| s.chars().take(120).collect());
                    x.perm = perm_of(&v["perm"]);
                }
            }
        })?;
        return Ok(Json(json!({ "ok": true })).into_response());
    }
    // the share's own API, nothing else: fed.rs on the other side checks the list too
    let path = format!("/api/{rest}");
    if !fed::API.iter().any(|(m, p)| *m == method.as_str() && *p == path) {
        return Err(ApiError::forbidden("That isn’t part of a share."));
    }
    let query: String = query.unwrap_or_default().split('&').filter(|kv| !kv.starts_with("s=")).collect::<Vec<_>>().join("&");
    let file_name = (rest == "file").then(|| {
        query.split('&').find_map(|kv| kv.strip_prefix("path=").or_else(|| kv.strip_prefix("ref="))).map(percent_decode).unwrap_or_default()
    });
    let download = query.split('&').any(|kv| kv == "download=1");
    // who it is, for their name next to edits and comments there
    let (username, who) = who(&st, &me);
    let args = json!({
        "token": r.token, "session": r.session, "method": method.as_str(), "path": path, "query": query, "who": who, "username": username, "account": me,
        "etag": headers.get(header::IF_NONE_MATCH).and_then(|v| v.to_str().ok()).filter(|_| rest == "file"),
        "type": headers.get(header::CONTENT_TYPE).and_then(|v| v.to_str().ok()).unwrap_or("application/json"),
        "body": (!body.is_empty()).then(|| crate::push::b64e(&body)),
    });
    let p2 = peer.clone();
    let v = blocking(move || fed::call(&st2, &p2, "api", args).map_err(|e| call_err(e, &p2))).await?;
    let asks = || ApiError::new(StatusCode::BAD_GATEWAY, "This asks for a password now. Remove it from your Burrow, then add its link again.");
    if v["status"] == json!(401) {
        if !r.password {
            return Err(asks());
        }
        // our unlock ran out (`unlock`: only we say so)
        st.remote.update(|l| l.iter_mut().filter(|x| x.id == r.id && x.session == r.session).for_each(|x| x.session = None))?;
        return Ok((StatusCode::UNAUTHORIZED, Json(json!({ "error": "This share is locked.", "unlock": true }))).into_response());
    }
    let status = their_status(v["status"].as_u64().unwrap_or(502));
    let mut bytes = v["body"].as_str().and_then(crate::push::b64d).unwrap_or_default();
    let senseless = || ApiError::new(StatusCode::BAD_GATEWAY, "The other Burrow gave an answer that didn’t make sense.");
    if rest == "share-info" && status.is_success() {
        let v: Value = serde_json::from_slice(&bytes).map_err(|_| senseless())?;
        if v["locked"] == json!(true) && !r.password {
            return Err(asks());
        }
        let v = info_of(&r, v).ok_or_else(senseless)?;
        bytes = v.to_string().into_bytes();
    }
    if let (Some(name), true) = (file_name, status.is_success() || status == StatusCode::NOT_MODIFIED) {
        // a file: its type from our own list by its name, never what the other Burrow said
        let name = name.rsplit('/').next().unwrap_or("file").to_string();
        let mut h = crate::files::file_headers(&name, download);
        if let Some(tag) = v["etag"].as_str().filter(|t| t.len() <= 100).and_then(|t| header::HeaderValue::from_str(t).ok()) {
            h.insert(header::ETAG, tag);
        }
        return Ok((status, h, bytes).into_response());
    }
    // JSON only: anything else is refused
    if !bytes.is_empty() && serde_json::from_slice::<serde::de::IgnoredAny>(&bytes).is_err() {
        return Err(senseless());
    }
    Ok((status, [(header::CONTENT_TYPE, "application/json")], bytes).into_response())
}

fn percent_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        let hex = (b[i] == b'%').then(|| b.get(i + 1..i + 3)).flatten().and_then(|h| std::str::from_utf8(h).ok()).and_then(|h| u8::from_str_radix(h, 16).ok());
        match (hex, b[i]) {
            (Some(v), _) => {
                out.push(v);
                i += 3;
            }
            (None, b'+') => {
                out.push(b' ');
                i += 1;
            }
            (None, c) => {
                out.push(c);
                i += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn links_are_read() {
        let t = "a".repeat(48);
        assert_eq!(parse_link(&format!("http://Anna.local:8080/s/{t}")).unwrap(), ("http://anna.local:8080".to_string(), t.clone()));
        assert_eq!(parse_link(&format!("http://10.0.0.2/burrow/s/{t}/?x=1#y")).unwrap(), ("http://10.0.0.2/burrow".to_string(), t.clone()));
        assert_eq!(parse_link(&format!("https://notes.example/s/{t}")).unwrap(), ("https://notes.example".to_string(), t.clone()));
        for bad in ["http://a/s/", "http://a/x/abc", "http://a/s/abc", &format!("http://a/s/{t}x!")] {
            assert!(parse_link(bad).is_err(), "{bad}");
        }
    }

    use crate::shares::{Perm, Share};
    use std::io::{Read, Write};

    async fn server(name: &str, files: &[(&str, &str)]) -> (Arc<AppState>, String) {
        let dir = std::env::temp_dir().join(format!("burrow-remote-{}", random_hex(6)));
        for (p, text) in files {
            let abs = dir.join(p);
            std::fs::create_dir_all(abs.parent().unwrap()).unwrap();
            std::fs::write(abs, text).unwrap();
        }
        std::fs::create_dir_all(&dir).unwrap();
        let st = Arc::new(crate::test_state(&dir.canonicalize().unwrap()));
        st.users.lock().unwrap().owner.name = name.into();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let app = crate::router(st.clone());
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        (st, url)
    }

    /// One plain HTTP request: (status, head, body).
    async fn req(url: &str, method: &str, path: &str, headers: &[(&str, &str)], body: &str) -> (u16, String, Vec<u8>) {
        let (host, path, method, body) = (url.trim_start_matches("http://").to_string(), path.to_string(), method.to_string(), body.to_string());
        let hs: String = headers.iter().map(|(k, v)| format!("{k}: {v}\r\n")).collect();
        tokio::task::spawn_blocking(move || {
            let mut t = std::net::TcpStream::connect(&host).unwrap();
            let ct = if hs.to_ascii_lowercase().contains("content-type:") { "" } else { "Content-Type: application/json\r\n" };
            write!(t, "{method} {path} HTTP/1.1\r\nHost: {host}\r\n{ct}Content-Length: {}\r\n{hs}Connection: close\r\n\r\n{body}", body.len()).unwrap();
            let mut raw = Vec::new();
            t.read_to_end(&mut raw).unwrap();
            let end = raw.windows(4).position(|w| w == b"\r\n\r\n").unwrap();
            let head = String::from_utf8_lossy(&raw[..end]).to_string();
            let status = head.split_whitespace().nth(1).unwrap().parse().unwrap();
            let mut b = raw[end + 4..].to_vec();
            // chunked: good enough for these small answers
            if head.to_ascii_lowercase().contains("transfer-encoding: chunked") {
                let mut out = Vec::new();
                let mut rest = &b[..];
                while let Some(nl) = rest.windows(2).position(|w| w == b"\r\n") {
                    let n = usize::from_str_radix(std::str::from_utf8(&rest[..nl]).unwrap().trim(), 16).unwrap();
                    if n == 0 { break; }
                    out.extend_from_slice(&rest[nl + 2..nl + 2 + n]);
                    rest = &rest[nl + 4 + n..];
                }
                b = out;
            }
            (status, head, b)
        })
        .await
        .unwrap()
    }

    #[tokio::test]
    async fn a_share_from_a_connected_burrow() {
        let (anna, anna_url) = server("Anna", &[("Trips/Rome.md", "# Rome\n\nPasta."), ("Trips/map.svg", "<svg xmlns=\"http://www.w3.org/2000/svg\"><script>alert(1)</script></svg>"), ("Private.md", "secret")]).await;
        let (bo, bo_url) = server("Bo", &[("Mine.md", "mine")]).await;
        let token = crate::auth::new_token();
        let share = Share { token: token.clone(), path: "Trips".into(), is_dir: true, perm: Perm::Edit, expires_at: None, password: Some(crate::auth::new_share_password("hunter22")), created_at: now(), name: None, items: Vec::new(), by: None, claimed: None, to_remote: None, to_account: None, taken: None, invite: false };
        crate::api::update_shares(&anna, |v| { v.push(share); true }).unwrap();
        // pair the two Burrows
        let (a2, au) = (anna.clone(), anna_url.clone());
        let invite = tokio::task::spawn_blocking(move || crate::fed::test_invite(&a2, &au)).await.unwrap();
        let (b2, bu) = (bo.clone(), bo_url.clone());
        tokio::task::spawn_blocking(move || crate::fed::test_join(&b2, &invite, &bu)).await.unwrap();

        let owner = format!("{}={}", crate::auth::SESSION_COOKIE, bo.new_session(SessionKind::Owner));
        let ck = [("Cookie", owner.as_str())];
        // a link from a Burrow that isn't connected
        let (s, _, b) = req(&bo_url, "POST", "/api/remote", &ck, &json!({ "op": "add", "url": format!("http://192.168.9.9/s/{token}") }).to_string()).await;
        assert_eq!(s, 400, "{}", String::from_utf8_lossy(&b));
        // added: claimed on Anna's side
        let (s, _, b) = req(&bo_url, "POST", "/api/remote", &ck, &json!({ "op": "add", "url": format!("{anna_url}/s/{token}") }).to_string()).await;
        assert_eq!(s, 200, "{}", String::from_utf8_lossy(&b));
        let r: Value = serde_json::from_slice(&b).unwrap();
        assert_eq!((r["kind"].as_str(), r["name"].as_str(), r["locked"].as_bool(), r["from"]["name"].as_str()), (Some("dir"), Some("Trips"), Some(true), Some("Anna")));
        let id = r["id"].as_str().unwrap().to_string();
        assert!(anna.find_share(&token).unwrap().claimed.is_some());
        // Anna's Sharing list says where it went
        let anna_owner_l = format!("{}={}", crate::auth::SESSION_COOKIE, anna.new_session(SessionKind::Owner));
        let (s, _, b) = req(&anna_url, "GET", "/api/shares", &[("Cookie", anna_owner_l.as_str())], "").await;
        assert_eq!(s, 200);
        let l: Value = serde_json::from_slice(&b).unwrap();
        let mine = l.as_array().unwrap().iter().find(|x| x["token"] == token.as_str()).unwrap();
        assert_eq!((mine["added_to"]["name"].as_str(), mine["added_to"]["connected"].as_bool()), (Some("Bo"), Some(true)));
        // the link doesn't work in a browser anymore
        let (s, _, _) = req(&anna_url, "GET", "/api/share-info", &[("X-Burrow-Share", token.as_str())], "").await;
        assert_eq!(s, 410);
        // locked until the password: then the share's own tree, page and edits
        let (s, _, _) = req(&bo_url, "GET", &format!("/api/remote/{id}/tree"), &ck, "").await;
        assert_eq!(s, 401);
        let (s, _, _) = req(&bo_url, "POST", &format!("/api/remote/{id}/share-unlock"), &ck, r#"{"password":"nope"}"#).await;
        assert_eq!(s, 403);
        let (s, _, _) = req(&bo_url, "POST", &format!("/api/remote/{id}/share-unlock"), &ck, r#"{"password":"hunter22"}"#).await;
        assert_eq!(s, 200);
        let (s, _, b) = req(&bo_url, "GET", &format!("/api/remote/{id}/tree"), &ck, "").await;
        assert_eq!(s, 200);
        let tree = String::from_utf8_lossy(&b).to_string();
        assert!(tree.contains("Rome.md") && !tree.contains("Private") && !tree.contains("Mine"), "{tree}");
        let (s, _, b) = req(&bo_url, "GET", &format!("/api/remote/{id}/note?path=Trips/Rome.md"), &ck, "").await;
        assert_eq!(s, 200);
        let note: Value = serde_json::from_slice(&b).unwrap();
        assert_eq!(note["content"], "# Rome\n\nPasta.");
        let put = json!({ "path": "Trips/Rome.md", "content": "# Rome\n\nPasta and gelato.", "version": note["version"] }).to_string();
        let (s, _, b) = req(&bo_url, "PUT", &format!("/api/remote/{id}/note"), &ck, &put).await;
        assert_eq!(s, 200, "{}", String::from_utf8_lossy(&b));
        assert_eq!(std::fs::read_to_string(anna.root.join("Trips/Rome.md")).unwrap(), "# Rome\n\nPasta and gelato.");
        // the same old version again: a conflict, as in a browser
        let (s, _, _) = req(&bo_url, "PUT", &format!("/api/remote/{id}/note"), &ck, &put).await;
        assert_eq!(s, 409);
        // comments: Bo's comment lands on Anna's side, and is listed back
        let c = json!({ "path": "Trips/Rome.md", "op": "new", "text": "Which day for the Forum?", "quote": "Pasta", "prefix": "", "suffix": "" }).to_string();
        let (s, _, b) = req(&bo_url, "POST", &format!("/api/remote/{id}/comments"), &ck, &c).await;
        assert_eq!(s, 200, "{}", String::from_utf8_lossy(&b));
        let (s, _, b) = req(&bo_url, "GET", &format!("/api/remote/{id}/comments?path=Trips/Rome.md"), &ck, "").await;
        assert_eq!(s, 200);
        assert!(String::from_utf8_lossy(&b).contains("Which day for the Forum?"));
        // on Anna's side it's Bo's, from Bo's Burrow; Bo sees it as his own
        let anna_owner = format!("{}={}", crate::auth::SESSION_COOKIE, anna.new_session(SessionKind::Owner));
        let (_, _, b) = req(&anna_url, "GET", "/api/comments?path=Trips/Rome.md", &[("Cookie", anna_owner.as_str())], "").await;
        let v: Value = serde_json::from_slice(&b).unwrap();
        assert_eq!(v["threads"][0]["messages"][0]["who"].as_str(), Some("Bo · Bo’s Burrow"), "{v}");
        let (_, _, b) = req(&bo_url, "GET", &format!("/api/remote/{id}/comments?path=Trips/Rome.md"), &ck, "").await;
        let v: Value = serde_json::from_slice(&b).unwrap();
        assert_eq!(v["threads"][0]["messages"][0]["who"].as_str(), Some("You"), "{v}");
        // Bo's edit, as Anna's history shows it once she writes over it
        let w = crate::history::Writer { by: "share:x".into(), name: Some("Bo".into()), person: true, of: None, via: None, remote: Some("Bo".into()) };
        let users = anna.users.lock().unwrap().clone();
        assert_eq!(crate::history::label(&w, &crate::history::Writer::owner(), &[], &users).1, "Bo · Bo’s Burrow");
        // a file: served the way ours are, sandboxed
        let (s, head, _) = req(&bo_url, "GET", &format!("/api/remote/{id}/file?path=Trips/map.svg"), &ck, "").await;
        let head = head.to_ascii_lowercase();
        assert_eq!(s, 200);
        assert!(head.contains("content-type: image/svg+xml") && head.contains("sandbox") && head.contains("nosniff"), "{head}");
        // another site's form post (no JSON, not the app's upload): refused before anything is sent
        let (s, _, _) = req(&bo_url, "PUT", &format!("/api/remote/{id}/note"), &[ck[0], ("Content-Type", "text/plain")], &put).await;
        assert_eq!(s, 403);
        // a made-up internal header on Anna's side doesn't open the claimed link
        let fake = format!("{}:{}", "0".repeat(64), anna.find_share(&token).unwrap().claimed.unwrap());
        let (s, _, _) = req(&anna_url, "GET", "/api/share-info", &[("X-Burrow-Share", token.as_str()), ("x-burrow-fed-internal", fake.as_str())], "").await;
        assert_eq!(s, 410);
        // not the share's API: refused there
        let (s, _, _) = req(&bo_url, "GET", &format!("/api/remote/{id}/export/zip"), &ck, "").await;
        assert_eq!(s, 403);
        // someone else here can't use it
        let other = format!("{}={}", crate::auth::SESSION_COOKIE, bo.new_session(SessionKind::User("u1".into())));
        let (s, _, _) = req(&bo_url, "GET", &format!("/api/remote/{id}/tree"), &[("Cookie", other.as_str())], "").await;
        assert_eq!(s, 404);
        // unlocked by Bo, the link became a share with him: in Anna's Sharing as @owner on Bo's
        // Burrow, with no password, and the link still dead in a browser
        let sh = anna.find_share(&token).unwrap();
        assert_eq!((sh.to_remote.as_deref(), sh.password.is_none(), sh.items.len()), (Some("owner"), true, 1));
        let (s, _, _) = req(&anna_url, "GET", "/api/share-info", &[("X-Burrow-Share", token.as_str())], "").await;
        assert_eq!(s, 410);
        // Anna ends it: it leaves Bo's sidebar
        let (s, _, b) = req(&anna_url, "POST", "/api/shares/delete", &[("Cookie", anna_owner_l.as_str())], &json!({ "token": token }).to_string()).await;
        assert_eq!(s, 200, "{}", String::from_utf8_lossy(&b));
        for _ in 0..100 {
            if bo.remote.list.lock().unwrap().is_empty() { break }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
        assert!(bo.remote.list.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn links_and_invites_added_from_a_connected_burrow_are_for_a_person() {
        let (anna, anna_url) = server("Anna", &[("Trips/Rome.md", "# Rome"), ("Diary.md", "dear diary"), ("Plan.md", "plan")]).await;
        let (bo, bo_url) = server("Bo", &[]).await;
        bo.users.lock().unwrap().owner.username = Some("bo".into());
        let (a2, au) = (anna.clone(), anna_url.clone());
        let invite = tokio::task::spawn_blocking(move || crate::fed::test_invite(&a2, &au)).await.unwrap();
        let (b2, bu) = (bo.clone(), bo_url.clone());
        let peer = tokio::task::spawn_blocking(move || crate::fed::test_join(&b2, &invite, &bu)).await.unwrap();
        let anna_ck = format!("{}={}", crate::auth::SESSION_COOKIE, anna.new_session(SessionKind::Owner));
        let ack = [("Cookie", anna_ck.as_str())];
        let bo_ck = format!("{}={}", crate::auth::SESSION_COOKIE, bo.new_session(SessionKind::Owner));
        let bck = [("Cookie", bo_ck.as_str())];
        let post = |url: String, path: &'static str, h: [(&'static str, String); 1], body: Value| async move {
            let h = [(h[0].0, h[0].1.as_str())];
            let (s, _, b) = req(&url, "POST", path, &h, &body.to_string()).await;
            assert_eq!(s, 200, "{path}: {}", String::from_utf8_lossy(&b));
            serde_json::from_slice::<Value>(&b).unwrap()
        };
        let (ah, bh) = ([("Cookie", anna_ck.clone())], [("Cookie", bo_ck.clone())]);
        // A link Bo adds becomes a share with him (@bo on his Burrow), not with his whole Burrow.
        let link = post(anna_url.clone(), "/api/shares", ah.clone(), json!({ "path": "Trips", "perm": "edit" })).await["token"].as_str().unwrap().to_string();
        let r = post(bo_url.clone(), "/api/remote", bh.clone(), json!({ "op": "add", "url": format!("{anna_url}/s/{link}") })).await;
        assert_eq!((r["kind"].as_str(), r["name"].as_str()), (Some("person"), Some("Anna")));
        let sh = anna.find_share(&link).unwrap();
        assert_eq!((sh.to_remote.as_deref(), sh.claimed.as_deref(), sh.path.as_str()), (Some("bo"), Some(peer.id.as_str()), ""));
        let (_, _, b) = req(&anna_url, "GET", "/api/shares", &ack, "").await;
        let l: Value = serde_json::from_slice(&b).unwrap();
        assert_eq!((l[0]["kind"].as_str(), l[0]["to"]["username"].as_str(), l[0]["to"]["burrow"].as_str()), (Some("account"), Some("bo"), Some("Bo’s Burrow")));
        let id = r["id"].as_str().unwrap().to_string();
        let (s, _, b) = req(&bo_url, "GET", &format!("/api/remote/{id}/note?path=Trips/Rome.md"), &bck, "").await;
        assert_eq!(s, 200, "{}", String::from_utf8_lossy(&b));
        // What he deletes there, he can restore from here; deleting it for good is Anna's.
        let call = |method: &'static str, path: String, body: Value| {
            let (url, ck, path) = (bo_url.clone(), bo_ck.clone(), format!("/api/remote/{id}/{path}"));
            async move {
                let (s, _, b) = req(&url, method, &path, &[("Cookie", ck.as_str())], &if body.is_null() { String::new() } else { body.to_string() }).await;
                (s, serde_json::from_slice::<Value>(&b).unwrap_or(Value::Null))
            }
        };
        assert_eq!(call("POST", "delete".into(), json!({ "path": "Trips/Rome.md" })).await.0, 200);
        let (s, trash) = call("GET", "trash".into(), Value::Null).await;
        assert_eq!((s, trash["items"][0]["path"].as_str(), trash["items"][0]["label"].as_str()), (200, Some("Trips/Rome.md"), Some("You")), "{trash}");
        let tid = trash["items"][0]["id"].clone();
        assert_eq!(call("POST", "trash/delete".into(), json!({ "id": tid })).await.0, 403);
        assert_eq!(call("POST", "trash/restore".into(), json!({ "id": tid })).await, (200, json!({ "path": "Trips/Rome.md" })));
        // An invite Bo adds goes into that same share: one place for him, the invite used up.
        let inv = post(anna_url.clone(), "/api/shares", ah.clone(), json!({ "name": "Bo", "perm": "read", "items": [{ "path": "Diary.md" }] })).await["token"].as_str().unwrap().to_string();
        let r2 = post(bo_url.clone(), "/api/remote", bh.clone(), json!({ "op": "add", "url": format!("{anna_url}/s/{inv}") })).await;
        assert_eq!(r2["id"], r["id"]);
        // Anna hears about both, as from Bo on his Burrow
        let (_, _, b) = req(&anna_url, "GET", "/api/inbox", &ack, "").await;
        let ib: Value = serde_json::from_slice(&b).unwrap();
        let seen: Vec<_> = ib["items"].as_array().unwrap().iter().map(|n| (n["kind"].as_str().unwrap().to_string(), n["title"].as_str().unwrap().to_string(), n["who"].as_str().unwrap().to_string())).collect();
        assert_eq!(seen, [("accepted".into(), "Diary".into(), "Bo · Bo’s Burrow".into()), ("claimed".into(), "Trips".into(), "Bo · Bo’s Burrow".into())], "{ib}");
        assert_eq!(bo.remote.list.lock().unwrap().len(), 1);
        assert!(anna.find_share(&inv).unwrap().taken.is_some());
        let (s, _, _) = req(&anna_url, "GET", "/api/share-info", &[("X-Burrow-Share", inv.as_str())], "").await;
        assert_eq!(s, 410);
        let (s, _, _) = req(&bo_url, "GET", &format!("/api/remote/{id}/note?path=Diary.md"), &bck, "").await;
        assert_eq!(s, 200);
        // A used-up link can't be added again, by Bo or anyone.
        let (s, _, _) = req(&bo_url, "POST", "/api/remote", &bck, &json!({ "op": "add", "url": format!("{anna_url}/s/{inv}") }).to_string()).await;
        assert_eq!(s, 409);
    }

    #[tokio::test]
    async fn sharing_with_someone_on_a_connected_burrow() {
        let (anna, anna_url) = server("Anna", &[("Trips/Rome.md", "# Rome"), ("Diary.md", "private")]).await;
        let (bo, bo_url) = server("Bo", &[]).await;
        bo.users.lock().unwrap().owner.username = Some("bo".into());
        let (a2, au) = (anna.clone(), anna_url.clone());
        let invite = tokio::task::spawn_blocking(move || crate::fed::test_invite(&a2, &au)).await.unwrap();
        let (b2, bu) = (bo.clone(), bo_url.clone());
        let peer = tokio::task::spawn_blocking(move || crate::fed::test_join(&b2, &invite, &bu)).await.unwrap();
        let anna_ck = format!("{}={}", crate::auth::SESSION_COOKIE, anna.new_session(SessionKind::Owner));
        let ack = [("Cookie", anna_ck.as_str())];
        let bo_ck = format!("{}={}", crate::auth::SESSION_COOKIE, bo.new_session(SessionKind::Owner));
        let bck = [("Cookie", bo_ck.as_str())];
        // Anna looks Bo up: found on his Burrow
        let (s, _, b) = req(&anna_url, "POST", "/api/users/lookup", &ack, &json!({ "username": "bo" }).to_string()).await;
        assert_eq!(s, 200);
        let v: Value = serde_json::from_slice(&b).unwrap();
        assert_eq!(v["exists"], json!(false));
        assert_eq!((v["remote"][0]["peer"].as_str(), v["remote"][0]["name"].as_str(), v["remote"][0]["burrow"].as_str()), (Some(peer.id.as_str()), Some("Bo"), Some("Bo’s Burrow")));
        // someone who isn't there
        let share = |un: &str, path: &str| json!({ "to_remote": { "peer": peer.id, "username": un }, "name": "Bo", "perm": "edit", "items": [{ "path": path, "perm": "edit" }] }).to_string();
        let (s, _, _) = req(&anna_url, "POST", "/api/shares", &ack, &share("nobody", "Trips")).await;
        assert_eq!(s, 404);
        assert!(anna.shares.lock().unwrap().is_empty(), "nothing left behind");
        // shared: in Anna's list as Bo on his Burrow, in Bo's sidebar, and in his inbox
        let (s, _, b) = req(&anna_url, "POST", "/api/shares", &ack, &share("bo", "Trips")).await;
        assert_eq!(s, 200, "{}", String::from_utf8_lossy(&b));
        let v: Value = serde_json::from_slice(&b).unwrap();
        assert_eq!((v["kind"].as_str(), v["to"]["username"].as_str(), v["to"]["burrow"].as_str()), (Some("account"), Some("bo"), Some("Bo’s Burrow")));
        let token = v["token"].as_str().unwrap().to_string();
        let (_, _, b) = req(&bo_url, "GET", "/api/remote", &bck, "").await;
        let l: Value = serde_json::from_slice(&b).unwrap();
        assert_eq!((l[0]["kind"].as_str(), l[0]["name"].as_str(), l[0]["from"]["name"].as_str()), (Some("person"), Some("Anna"), Some("Anna")));
        let id = l[0]["id"].as_str().unwrap().to_string();
        let (_, _, b) = req(&bo_url, "GET", "/api/inbox", &bck, "").await;
        let ib: Value = serde_json::from_slice(&b).unwrap();
        let n = &ib["items"][0];
        assert_eq!((n["kind"].as_str(), n["title"].as_str(), n["who"].as_str(), n["url"].as_str()), (Some("share"), Some("Trips"), Some("Anna · Anna’s Burrow"), Some(format!("/r/{id}").as_str())));
        // he opens it: only what she shared
        let (s, _, b) = req(&bo_url, "GET", &format!("/api/remote/{id}/tree"), &bck, "").await;
        assert_eq!(s, 200);
        let t = String::from_utf8_lossy(&b);
        assert!(t.contains("Trips") && !t.contains("Diary"), "{t}");
        // found by search and the switcher at home: only what she shared
        let (s, _, b) = req(&bo_url, "GET", "/api/remote-search?q=rome", &bck, "").await;
        assert_eq!(s, 200);
        let v: Value = serde_json::from_slice(&b).unwrap();
        assert_eq!((v[0]["id"].as_str(), v[0]["from"].as_str()), (Some(id.as_str()), Some("Anna’s Burrow")), "{v}");
        assert!(v[0]["results"][0]["path"].as_str().unwrap().ends_with("Rome.md"), "{v}");
        let (_, _, b) = req(&bo_url, "GET", "/api/remote-search?q=private", &bck, "").await;
        assert_eq!(serde_json::from_slice::<Value>(&b).unwrap(), json!([]));
        let (_, _, b) = req(&bo_url, "GET", "/api/remote-pages", &bck, "").await;
        let v: Value = serde_json::from_slice(&b).unwrap();
        assert!(v[0]["tree"].to_string().contains("Rome.md") && !v[0]["tree"].to_string().contains("Diary"), "{v}");
        // Anna mentions him on the page, then in a comment: it reaches his inbox, opening the page
        let (_, _, b) = req(&anna_url, "GET", "/api/note?path=Trips/Rome.md", &ack, "").await;
        let note: Value = serde_json::from_slice(&b).unwrap();
        let put = json!({ "path": "Trips/Rome.md", "content": "# Rome\n\n@bo which day?", "version": note["version"] }).to_string();
        let (s, _, b) = req(&anna_url, "PUT", "/api/note", &ack, &put).await;
        assert_eq!(s, 200, "{}", String::from_utf8_lossy(&b));
        let c = json!({ "path": "Trips/Rome.md", "op": "new", "text": "@bo, the Forum first?", "quote": "Rome", "prefix": "", "suffix": "" }).to_string();
        let (s, _, b) = req(&anna_url, "POST", "/api/comments", &ack, &c).await;
        assert_eq!(s, 200, "{}", String::from_utf8_lossy(&b));
        let inbox = || async {
            let (_, _, b) = req(&bo_url, "GET", "/api/inbox", &bck, "").await;
            serde_json::from_slice::<Value>(&b).unwrap()["items"].as_array().unwrap().clone()
        };
        for _ in 0..100 {
            if inbox().await.len() >= 3 { break }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
        let items = inbox().await;
        let kinds: Vec<&str> = items.iter().filter_map(|n| n["kind"].as_str()).collect();
        assert!(kinds.contains(&"mention") && kinds.contains(&"comment"), "{items:?}");
        let m = items.iter().find(|n| n["kind"] == "mention").unwrap();
        assert_eq!((m["who"].as_str(), m["title"].as_str(), m["url"].as_str()), (Some("Anna · Anna’s Burrow"), Some("Rome"), Some(format!("/r/{id}#/Trips/Rome.md").as_str())));
        // the people she can mention there include him
        let (_, _, b) = req(&anna_url, "GET", "/api/people?path=Trips/Rome.md", &ack, "").await;
        assert!(String::from_utf8_lossy(&b).contains("Bo’s Burrow"), "{}", String::from_utf8_lossy(&b));
        // there's no link to open in a browser
        let (s, _, _) = req(&anna_url, "GET", "/api/share-info", &[("X-Burrow-Share", token.as_str())], "").await;
        assert_eq!(s, 410);
        // he removes it: it stays shared on Anna's side, and sharing more puts it back
        req(&bo_url, "POST", "/api/remote", &bck, &json!({ "op": "remove", "id": id }).to_string()).await;
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        assert!(anna.find_share(&token).unwrap().claimed.is_some());
        let (s, _, b) = req(&anna_url, "POST", "/api/shares", &ack, &share("bo", "Diary.md")).await;
        assert_eq!(s, 200, "{}", String::from_utf8_lossy(&b));
        assert_eq!(anna.shares.lock().unwrap().len(), 1, "one share for Bo");
        assert_eq!(bo.remote.list.lock().unwrap().len(), 1);
        // Anna stops sharing: it leaves his sidebar
        let (s, _, _) = req(&anna_url, "POST", "/api/shares/delete", &ack, &json!({ "token": token }).to_string()).await;
        assert_eq!(s, 200);
        for _ in 0..100 {
            if bo.remote.list.lock().unwrap().is_empty() { break }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
        assert!(bo.remote.list.lock().unwrap().is_empty());
    }

    /// Anna's and Bo's Burrows, connected: each one's state, address and owner's cookie. `hidden`: Anna's
    /// can't reach Bo's.
    async fn pair(files: &[(&str, &str)], hidden: bool) -> [(Arc<AppState>, String, String); 2] {
        let ((anna, anna_url), (bo, bo_url)) = (server("Anna", files).await, server("Bo", &[]).await);
        anna.users.lock().unwrap().owner.username = Some("anna".into());
        bo.users.lock().unwrap().owner.username = Some("bo".into());
        let (a2, au) = (anna.clone(), anna_url.clone());
        let invite = tokio::task::spawn_blocking(move || crate::fed::test_invite(&a2, &au)).await.unwrap();
        let (b2, bu) = (bo.clone(), if hidden { String::new() } else { bo_url.clone() });
        tokio::task::spawn_blocking(move || crate::fed::test_join(&b2, &invite, &bu)).await.unwrap();
        [(anna, anna_url), (bo, bo_url)].map(|(st, url)| {
            let ck = format!("{}={}", crate::auth::SESSION_COOKIE, st.new_session(SessionKind::Owner));
            (st, url, ck)
        })
    }

    async fn ask(url: &str, ck: &str, method: &str, path: &str, body: Value) -> Value {
        let (s, _, b) = req(url, method, path, &[("Cookie", ck)], &if body.is_null() { String::new() } else { body.to_string() }).await;
        assert_eq!(s, 200, "{method} {path}: {}", String::from_utf8_lossy(&b));
        serde_json::from_slice(&b).unwrap()
    }

    /// The kinds in an inbox, once it holds `n` notices (or after two seconds).
    async fn kinds(url: &str, ck: &str, n: usize) -> Vec<String> {
        let mut got = Vec::new();
        for _ in 0..100 {
            got = ask(url, ck, "GET", "/api/inbox", Value::Null).await["items"].as_array().unwrap().iter().map(|n| n["kind"].as_str().unwrap().to_string()).collect();
            if got.len() >= n { break }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
        got
    }

    #[tokio::test]
    async fn a_reminder_goes_to_who_set_it_there_at_the_page_owners_time() {
        let [(anna, anna_url, ack), (bo, bo_url, bck)] = pair(&[("Trips/Rome.md", "# Rome\n")], false).await;
        std::fs::write(anna.root.join(".burrow/reminders.json"), r#"{"since":1}"#).unwrap();
        let pid = anna.fed.peers()[0].id.clone();
        crate::line::start(&bo);
        soon("Bo collects", || anna.fed.line.collects(&pid)).await;
        let link = ask(&anna_url, &ack, "POST", "/api/shares", json!({ "path": "Trips", "perm": "edit" })).await["token"].as_str().unwrap().to_string();
        let id = ask(&bo_url, &bck, "POST", "/api/remote", json!({ "op": "add", "url": format!("{anna_url}/s/{link}") })).await["id"].as_str().unwrap().to_string();
        assert_eq!(kinds(&anna_url, &ack, 1).await, ["claimed"]);
        // now, where Anna is: still a day away for Bo
        ask(&anna_url, &ack, "POST", "/api/inbox", json!({ "op": "tz", "tz": "Pacific/Kiritimati" })).await;
        ask(&bo_url, &bck, "POST", "/api/inbox", json!({ "op": "tz", "tz": "Pacific/Pago_Pago" })).await;
        let when = jiff::Timestamp::now().to_zoned(jiff::tz::TimeZone::get("Pacific/Kiritimati").unwrap()).strftime("%Y-%m-%d %H:%M").to_string();
        let note = format!("/api/remote/{id}/note");
        let v = ask(&bo_url, &bck, "GET", &format!("{note}?path=Trips/Rome.md"), Value::Null).await["version"].clone();
        ask(&bo_url, &bck, "PUT", &note, json!({ "path": "Trips/Rome.md", "content": format!("# Rome\n- [ ] Book it ⏰ {when}\n"), "version": v })).await;
        let a2 = anna.clone();
        assert_eq!(tokio::task::spawn_blocking(move || crate::notify::tick(&a2)).await.unwrap(), 1);
        assert_eq!(kinds(&bo_url, &bck, 1).await, ["reminder"]);
        let n = ask(&bo_url, &bck, "GET", "/api/inbox", Value::Null).await["items"][0].clone();
        assert_eq!((n["when"].as_str(), n["title"].as_str(), n["url"].as_str()), (Some(when.as_str()), Some("Rome"), Some(format!("/r/{id}#/Trips/Rome.md").as_str())));
        assert_eq!(kinds(&anna_url, &ack, 1).await, ["claimed"], "not Anna's");
        assert!(!std::fs::read_to_string(anna.root.join(".burrow/inbox.json")).unwrap().contains("Pago_Pago"), "where he is stays his");
    }

    #[tokio::test]
    async fn a_burrow_that_joined_without_an_address_only_receives() {
        let [(anna, anna_url, ack), (bo, bo_url, bck)] = pair(&[("Trips/Rome.md", "# Rome\n")], true).await;
        let peer = anna.fed.peers()[0].clone();
        assert_eq!(peer.url, "");
        let lookup = |who: &'static str| ask(&anna_url, &ack, "POST", "/api/users/lookup", json!({ "username": who }));
        crate::line::start(&bo);
        for _ in 0..100 {
            if anna.fed.peers()[0].owner.is_some() && anna.fed.line.is_open(&peer.id) { break }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
        // its owner can be shared with by username; nobody else there is given away
        assert_eq!(lookup("bo").await["remote"][0]["name"], "Bo");
        let v = lookup("kim").await;
        assert_eq!((&v["remote"], &v["away"], &v["private"]), (&json!([]), &json!([]), &json!(["Bo’s Burrow"])));
        let s = ask(&anna_url, &ack, "POST", "/api/shares", json!({ "to_remote": { "peer": peer.id, "username": "bo" }, "name": "Bo", "perm": "edit", "items": [{ "path": "Trips", "perm": "edit" }] })).await;
        assert_eq!(kinds(&bo_url, &bck, 1).await, ["share"]);
        // he opens and edits it, and a mention reaches him
        let id = ask(&bo_url, &bck, "GET", "/api/remote", Value::Null).await[0]["id"].as_str().unwrap().to_string();
        assert_eq!(ask(&bo_url, &bck, "GET", &format!("/api/remote/{id}/note?path=Trips/Rome.md"), Value::Null).await["content"], "# Rome\n");
        let v = ask(&anna_url, &ack, "GET", "/api/note?path=Trips/Rome.md", Value::Null).await["version"].clone();
        ask(&anna_url, &ack, "PUT", "/api/note", json!({ "path": "Trips/Rome.md", "content": "# Rome\n\n@bo which day?\n", "version": v })).await;
        assert_eq!(kinds(&bo_url, &bck, 2).await, ["mention", "share"]);
        // Anna's Burrow is refused everything, even with the pair key and Bo's address
        let mut reach = peer.clone();
        reach.url = bo_url.clone();
        for op in ["hello", "lookup", "offer", "notify", "claim", "api", "collect", "bye"] {
            let (p, args) = (reach.clone(), json!({ "username": "bo", "token": s["token"], "path": "/api/tree" }));
            let r = tokio::task::spawn_blocking(move || crate::fed::call_direct(true, &p, op, args)).await.unwrap();
            assert!(matches!(r, Err(CallErr::Refused)), "{op}");
        }
        assert_eq!(bo.fed.peers().len(), 1);
        // and Bo can't share with her by mistake
        std::fs::write(bo.root.join("Menu.md"), "Pasta").unwrap();
        assert_eq!(ask(&bo_url, &bck, "POST", "/api/users/lookup", json!({ "username": "anna" })).await["remote"], json!([]));
        let body = json!({ "to_remote": { "peer": peer.id, "username": "anna" }, "name": "Anna", "perm": "read", "items": [{ "path": "Menu.md", "perm": "read" }] }).to_string();
        assert_eq!(req(&bo_url, "POST", "/api/shares", &[("Cookie", bck.as_str())], &body).await.0, 400);
        assert!(bo.shares.lock().unwrap().is_empty());
        // she ends the share: it leaves his sidebar
        ask(&anna_url, &ack, "POST", "/api/shares/delete", json!({ "token": s["token"] })).await;
        for _ in 0..100 {
            if bo.remote.list.lock().unwrap().is_empty() { break }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
        assert!(bo.remote.list.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn notices_wait_for_a_burrow_that_is_off() {
        for hidden in [true, false] {
            let [(anna, anna_url, ack), (bo, bo_url, bck)] = pair(&[("Trips/Rome.md", "# Rome\n")], hidden).await;
            let pid = anna.fed.peers()[0].id.clone();
            let link = ask(&anna_url, &ack, "POST", "/api/shares", json!({ "path": "Trips", "perm": "edit" })).await["token"].as_str().unwrap().to_string();
            ask(&bo_url, &bck, "POST", "/api/remote", json!({ "op": "add", "url": format!("{anna_url}/s/{link}") })).await;
            // it collected before, and doesn't now
            let peer = anna.fed.peer(&pid).unwrap();
            drop(tokio::time::timeout(std::time::Duration::from_millis(20), anna.fed.line.hold(&anna, &peer, 0)).await);
            for line in ["@bo Monday?", "", "@bo Tuesday?"] {
                let n = ask(&anna_url, &ack, "GET", "/api/note?path=Trips/Rome.md", Value::Null).await;
                ask(&anna_url, &ack, "PUT", "/api/note", json!({ "path": "Trips/Rome.md", "content": format!("# Rome\n{line}\n"), "version": n["version"] })).await;
            }
            assert!(kinds(&bo_url, &bck, 0).await.is_empty());
            // kept on disk, over a restart
            let kept = crate::line::Line::load(anna.root.join(".burrow/fed-queue.json"));
            assert!(kept.collects(&pid));
            assert_eq!(std::fs::read_to_string(anna.root.join(".burrow/fed-queue.json")).unwrap().matches("@bo").count(), 2);
            crate::line::start(&bo);
            assert_eq!(kinds(&bo_url, &bck, 2).await, ["mention", "mention"]);
            let items = ask(&bo_url, &bck, "GET", "/api/inbox", Value::Null).await["items"].clone();
            assert!(items[0]["text"].as_str().unwrap().contains("Tuesday") && items[1]["text"].as_str().unwrap().contains("Monday"), "{items}");
            // once it has them they're gone from the queue, and don't come again
            for _ in 0..100 {
                if !std::fs::read_to_string(anna.root.join(".burrow/fed-queue.json")).unwrap().contains("@bo") { break }
                tokio::time::sleep(std::time::Duration::from_millis(20)).await;
            }
            assert!(!std::fs::read_to_string(anna.root.join(".burrow/fed-queue.json")).unwrap().contains("@bo"));
            assert_eq!(kinds(&bo_url, &bck, 3).await.len(), 2);
        }
    }

    async fn soon(what: &str, f: impl Fn() -> bool) {
        // (longer than the first pause after a refused try, line.rs)
        for _ in 0..500 {
            if f() { return }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
        panic!("{what}");
    }

    #[tokio::test]
    async fn one_way_gives_nothing_away() {
        let [(anna, _, _), (bo, bo_url, bck)] = pair(&[], true).await;
        ask(&bo_url, &bck, "POST", "/api/users", json!({ "username": "kim", "name": "Kim", "password": "longpassword1" })).await;
        let peer = anna.fed.peers()[0].clone();
        // guessed usernames: nothing arrives for kim, so nothing of hers goes back
        for (i, who) in ["kim", "nobody", "bo"].iter().enumerate() {
            crate::fed::tell(&anna, peer.clone(), "offer", json!({ "token": format!("{i:0>32}"), "username": who, "from": "Anna", "items": ["x"], "perm": "read" }));
        }
        crate::line::start(&bo);
        assert_eq!(kinds(&bo_url, &bck, 1).await, ["share"]);
        assert_eq!(bo.remote.list.lock().unwrap().iter().map(|r| r.account.clone()).collect::<Vec<_>>(), [crate::shares::TO_OWNER]);
        // nor does a new address
        let v = ask(&bo_url, &bck, "POST", "/api/fed", json!({ "op": "moved", "url": "http://192.168.1.20:8080" })).await;
        assert_eq!(v, json!({ "told": [], "of": 0, "untold": [] }));
    }

    #[tokio::test]
    async fn a_link_removed_before_its_password_is_free_again() {
        let [(anna, anna_url, ack), (bo, bo_url, bck)] = pair(&[("Trips/Rome.md", "# Rome\n")], false).await;
        crate::line::start(&anna);
        let pid = anna.fed.peers()[0].id.clone();
        soon("Anna collects", || bo.fed.line.collects(&pid)).await;
        let token = ask(&anna_url, &ack, "POST", "/api/shares", json!({ "path": "Trips", "perm": "edit", "password": "hunter22" })).await["token"].as_str().unwrap().to_string();
        let id = ask(&bo_url, &bck, "POST", "/api/remote", json!({ "op": "add", "url": format!("{anna_url}/s/{token}") })).await["id"].clone();
        assert!(anna.find_share(&token).unwrap().claimed.is_some());
        ask(&bo_url, &bck, "POST", "/api/remote", json!({ "op": "remove", "id": id })).await;
        soon("the link is free", || anna.find_share(&token).unwrap().claimed.is_none()).await;
    }

    /// Edits Anna's page from Bo's share `id`.
    async fn write(url: &str, ck: &str, id: &str, text: &str) {
        let note = format!("/api/remote/{id}/note");
        let v = ask(url, ck, "GET", &format!("{note}?path=Trips/Rome.md"), Value::Null).await["version"].clone();
        ask(url, ck, "PUT", &note, json!({ "path": "Trips/Rome.md", "content": text, "version": v })).await;
    }

    #[tokio::test]
    async fn a_reminder_set_from_an_older_burrow_goes_to_the_pages_owner() {
        // (never collecting, as before 0.22)
        let [(anna, anna_url, ack), (_bo, bo_url, bck)] = pair(&[("Trips/Rome.md", "# Rome\n")], false).await;
        std::fs::write(anna.root.join(".burrow/reminders.json"), r#"{"since":1}"#).unwrap();
        let link = ask(&anna_url, &ack, "POST", "/api/shares", json!({ "path": "Trips", "perm": "edit" })).await["token"].as_str().unwrap().to_string();
        let id = ask(&bo_url, &bck, "POST", "/api/remote", json!({ "op": "add", "url": format!("{anna_url}/s/{link}") })).await["id"].as_str().unwrap().to_string();
        write(&bo_url, &bck, &id, "- [ ] Book it ⏰ 2026-01-02 10:00\n").await;
        let a2 = anna.clone();
        tokio::task::spawn_blocking(move || crate::notify::tick(&a2)).await.unwrap();
        let mut got = kinds(&anna_url, &ack, 2).await;
        got.sort();
        assert_eq!(got, ["claimed", "reminder"]);
    }

    #[tokio::test]
    async fn a_notice_goes_directly_while_the_other_burrow_isnt_collecting() {
        let [(anna, _, _), (bo, _, _)] = pair(&[], false).await;
        let peer = anna.fed.peers()[0].clone();
        // it collected once, and can't reach us since
        drop(tokio::time::timeout(std::time::Duration::from_millis(20), anna.fed.line.hold(&anna, &peer, 0)).await);
        tokio::time::sleep(std::time::Duration::from_millis(5200)).await;
        crate::fed::tell(&anna, peer, "offer", json!({ "token": "a".repeat(32), "username": "bo", "from": "Anna", "items": ["x"], "perm": { "big": "x" } }));
        soon("it arrives", || !bo.remote.list.lock().unwrap().is_empty()).await;
        assert_eq!(bo.remote.list.lock().unwrap()[0].perm, Value::Null, "only read or edit");
    }

    #[tokio::test]
    async fn a_full_queue_keeps_what_was_shared() {
        let [(anna, _, _), _] = pair(&[], true).await;
        let peer = anna.fed.peers()[0].clone();
        crate::fed::tell(&anna, peer.clone(), "offer", json!({}));
        for _ in 0..501 {
            crate::fed::tell(&anna, peer.clone(), "notify", json!({}));
        }
        let v = anna.fed.line.hold(&anna, &peer, 0).await;
        let ops: Vec<&str> = v["notices"].as_array().unwrap().iter().map(|n| n["op"].as_str().unwrap()).collect();
        assert_eq!((ops.len(), ops[0]), (500, "offer"));
    }

    #[tokio::test]
    async fn one_way_someone_who_took_a_link_can_be_shared_with_again() {
        let [(anna, anna_url, ack), (bo, bo_url, bck)] = pair(&[("Trips/Rome.md", "# Rome\n"), ("Solo.md", "x\n")], true).await;
        let peer = anna.fed.peers()[0].clone();
        crate::line::start(&bo);
        ask(&bo_url, &bck, "POST", "/api/users", json!({ "username": "kim", "name": "Kim", "password": "longpassword1" })).await;
        let kim = bo.users.lock().unwrap().account("kim").unwrap();
        let kck = format!("{}={}", crate::auth::SESSION_COOKIE, bo.new_session(SessionKind::User(kim)));
        let link = ask(&anna_url, &ack, "POST", "/api/shares", json!({ "path": "Trips", "perm": "edit" })).await["token"].as_str().unwrap().to_string();
        let id = ask(&bo_url, &kck, "POST", "/api/remote", json!({ "op": "add", "url": format!("{anna_url}/s/{link}") })).await["id"].clone();
        ask(&bo_url, &kck, "POST", "/api/remote", json!({ "op": "remove", "id": id })).await;
        crate::fed::tell(&anna, peer, "offer", json!({ "token": "b".repeat(32), "username": "kim", "from": "Anna", "items": ["Solo"], "perm": "read" }));
        soon("Kim has it", || !bo.remote.list.lock().unwrap().is_empty()).await;
    }

    #[test]
    fn another_burrow_cant_ask_for_a_password_or_an_account() {
        let share = |password| RemoteShare { id: "1".into(), account: "owner".into(), peer: "x".into(), token: "t".into(), session: None, kind: "person".into(), name: None, perm: Value::Null, password, added: 0 };
        let said = json!({ "kind": "person", "name": "Anna", "locked": true, "claim": true, "signup": true, "used": true });
        assert_eq!(info_of(&share(false), said.clone()), Some(json!({ "kind": "person", "name": "Anna", "locked": false })));
        assert_eq!(info_of(&share(true), said).unwrap()["locked"], true);
        assert_eq!(info_of(&share(true), json!({ "kind": "invite" })), None);
        assert_eq!(info_of(&share(true), json!([])), None);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn another_burrow_cant_bring_up_our_login() {
        fn says(op: &str, args: &Value, _: usize) -> Value {
            let inner = |status: u16, body: Value| json!({ "ok": true, "data": { "status": status, "body": crate::push::b64e(body.to_string().as_bytes()) } });
            match (op, args["path"].as_str().unwrap_or("")) {
                ("unlock", _) => json!({ "ok": true, "data": { "session": "x".repeat(300) } }),
                (_, "/api/tree") => inner(401, json!({ "error": "log in", "unlock": true })),
                (_, "/api/note") => inner(101, json!({})),
                (_, "/api/history") => {
                    std::thread::sleep(std::time::Duration::from_millis(400));
                    inner(401, json!({}))
                }
                ("api", "/api/share-info") => inner(200, json!({ "kind": "person", "name": "X", "locked": true })),
                _ => json!({ "ok": false, "status": 401, "error": "log in" }),
            }
        }
        let (bo, url) = server("Bo", &[]).await;
        let (peer, seen) = crate::fed::tests::stand_in(&bo, 0, says).await;
        let ck = format!("{}={}", crate::auth::SESSION_COOKIE, bo.new_session(SessionKind::Owner));
        let ck = [("Cookie", ck.as_str())];
        offered(&bo, &peer, &"a".repeat(32), &json!({ "account": "owner", "from": "X", "perm": "read" })).unwrap();
        let id = bo.remote.list.lock().unwrap()[0].id.clone();
        let get = |call: &'static str| { let (url, id) = (url.clone(), id.clone()); async move { req(&url, "GET", &format!("/api/remote/{id}/{call}"), &ck, "").await } };
        for call in ["tree", "people", "note", "share-info"] {
            assert_eq!(get(call).await.0, 502, "{call}");
        }
        let (s, _, _) = req(&url, "POST", "/api/remote", &ck, &json!({ "op": "add", "url": format!("{}/s/{}", peer.url, "b".repeat(32)) }).to_string()).await;
        assert_eq!(s, 502, "claim");
        // our own login never leaves
        req(&url, "POST", &format!("/api/remote/{id}/login"), &ck, r#"{"password":"mine"}"#).await;
        assert_eq!(seen.lock().unwrap().iter().filter(|op| *op == "api").count(), 4);
        // a link with a password: when its unlock runs out it's locked again, which we say ourselves
        bo.remote.update(|l| (l[0].password, l[0].session) = (true, Some("s".into()))).unwrap();
        let (s, _, b) = get("tree").await;
        assert_eq!((s, serde_json::from_slice::<Value>(&b).unwrap()), (401, json!({ "error": "This share is locked.", "unlock": true })));
        assert!(bo.remote.list.lock().unwrap()[0].session.is_none());
        bo.remote.update(|l| l[0].session = Some("old".into())).unwrap();
        let (late, _) = tokio::join!(get("history"), async {
            tokio::time::sleep(std::time::Duration::from_millis(150)).await;
            bo.remote.update(|l| l[0].session = Some("new".into())).unwrap();
        });
        assert_eq!((late.0, bo.remote.list.lock().unwrap()[0].session.as_deref()), (401, Some("new")), "unlocked again meanwhile");
        bo.remote.update(|l| l[0].session = None).unwrap();
        req(&url, "POST", &format!("/api/remote/{id}/share-unlock"), &ck, r#"{"password":"p"}"#).await;
        assert!(bo.remote.list.lock().unwrap()[0].session.is_none(), "too long");
        // a notice with an endless path opens the share
        notified(&bo, &peer, &"a".repeat(32), &json!({ "account": "owner", "kind": "mention", "path": "x".repeat(5000) })).unwrap();
        let (_, _, b) = req(&url, "GET", "/api/inbox", &ck, "").await;
        assert_eq!(serde_json::from_slice::<Value>(&b).unwrap()["items"][0]["url"], format!("/r/{id}"));
    }

    #[tokio::test]
    async fn no_password_goes_to_another_burrow_unasked() {
        let [(_anna, anna_url, ack), (_bo, bo_url, bck)] = pair(&[("Trips/Rome.md", "# Rome\n")], false).await;
        let link = ask(&anna_url, &ack, "POST", "/api/shares", json!({ "path": "Trips", "perm": "edit" })).await["token"].as_str().unwrap().to_string();
        let id = ask(&bo_url, &bck, "POST", "/api/remote", json!({ "op": "add", "url": format!("{anna_url}/s/{link}") })).await["id"].as_str().unwrap().to_string();
        let ck = [("Cookie", bck.as_str())];
        for (call, status) in [("share-unlock", 200), ("login", 403), ("links/claim", 403)] {
            let (s, _, _) = req(&bo_url, "POST", &format!("/api/remote/{id}/{call}"), &ck, r#"{"password":"mine"}"#).await;
            assert_eq!(s, status, "{call}");
        }
    }

    #[tokio::test]
    async fn notices_arrive_after_the_clock_is_set_back() {
        let [(anna, _, _), _] = pair(&[], true).await;
        let peer = anna.fed.peers()[0].clone();
        let ahead = crate::util::now_ms() + 60_000;
        drop(tokio::time::timeout(std::time::Duration::from_millis(20), anna.fed.line.hold(&anna, &peer, ahead)).await);
        crate::fed::tell(&anna, peer.clone(), "notify", json!({}));
        let v = tokio::time::timeout(std::time::Duration::from_secs(1), anna.fed.line.hold(&anna, &peer, ahead)).await.unwrap();
        assert_eq!(v["notices"].as_array().unwrap().len(), 1);
    }

    #[tokio::test]
    async fn two_burrows_with_the_same_address_both_stay_connected() {
        let (anna, anna_url) = server("Anna", &[]).await;
        let mut joined = Vec::new();
        for name in ["Bo", "Liv"] {
            let (st, _) = server(name, &[]).await;
            let (a2, au, s2) = (anna.clone(), anna_url.clone(), st.clone());
            let p = tokio::task::spawn_blocking(move || crate::fed::test_join(&s2, &crate::fed::test_invite(&a2, &au), "http://localhost:8080")).await.unwrap();
            joined.push((st, p));
        }
        assert_eq!(anna.fed.peers().len(), 2);
        for (st, p) in joined {
            tokio::task::spawn_blocking(move || crate::fed::call(&st, &p, "hello", Value::Null).unwrap()).await.unwrap();
        }
    }

    #[test]
    fn query_values_decode() {
        assert_eq!(percent_decode("Pics%2Fcat%20one.png"), "Pics/cat one.png");
        assert_eq!(percent_decode("a+b%"), "a b%");
        assert_eq!(percent_decode("%zz"), "%zz");
    }
}
