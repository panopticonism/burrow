//! Connections: the tokens Claude uses, one per app an account connects, kept in `.burrow/mcp.json`,
//! and the Settings endpoints that list, rename and remove them.

use super::*;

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
    /// The address this request came to ("http://192.168.1.20:8080").
    #[serde(skip)]
    pub at: String,
}

#[derive(Serialize, Deserialize, Default)]
pub(super) struct Store {
    #[serde(default)]
    pub(super) conns: Vec<Conn>,
}

pub(super) fn lock() -> &'static Mutex<()> {
    static L: OnceLock<Mutex<()>> = OnceLock::new();
    L.get_or_init(|| Mutex::new(()))
}

pub(super) fn load(st: &AppState) -> Store {
    fs::read(st.root.join(FILE)).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
}

pub(super) fn save(st: &AppState, s: &Store) -> io::Result<()> {
    let p = st.root.join(FILE);
    if let Some(d) = p.parent() {
        fs::create_dir_all(d)?;
    }
    crate::users::write_private(&p, &serde_json::to_vec_pretty(s).map_err(io::Error::other)?)
}

pub(super) fn account_of(kind: &SessionKind) -> String {
    match kind {
        SessionKind::User(id) => id.clone(),
        _ => TO_OWNER.into(),
    }
}

pub(super) fn kind_of(to: &str) -> SessionKind {
    if to == TO_OWNER { SessionKind::Owner } else { SessionKind::User(to.to_string()) }
}

/// The connection a bearer token belongs to (its account must still exist).
pub(super) fn find(st: &AppState, token: &str) -> Option<Conn> {
    let token = token.strip_prefix(TOKEN_PREFIX)?;
    if token.len() != 48 || !token.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    let h = hex(&digest(token));
    let c = load(st).conns.into_iter().find(|c| ct_eq(c.hash.as_bytes(), h.as_bytes()))?;
    (c.to == TO_OWNER || st.users.lock().unwrap().find(&c.to).is_some()).then_some(c)
}

/// Remember when a connection was last used (at most every 10 minutes, to spare the disk).
pub(super) fn touch(st: &AppState, id: &str) {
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
pub(super) fn caller(st: &AppState, h: &HeaderMap) -> ApiResult<SessionKind> {
    if h.contains_key(crate::auth::SHARE_HEADER) {
        return Err(ApiError::forbidden("not allowed"));
    }
    match st.session_kind(h) {
        Some(SessionKind::Share(_)) => Err(ApiError::forbidden("not allowed")),
        Some(k) => Ok(k),
        None => Err(ApiError::unauthorized("login")),
    }
}

pub(super) fn conn_out(c: &Conn) -> Value {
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
    pub(super) op: String,
    #[serde(default)]
    pub(super) id: String,
    #[serde(default)]
    pub(super) name: String,
    #[serde(default)]
    pub(super) write: bool,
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
                let c = Conn { id: crate::auth::random_hex(6), to, name, hash: hex(&digest(&raw)), write: b.write, created: now(), used: None, at: String::new() };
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
