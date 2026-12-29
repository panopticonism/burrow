//! Share management: the links the owner and each user make to their pages, folders and files (person
//! links, links for anyone, and grants to accounts), their items and permissions, and looking people up.

use std::fs;
use std::sync::Arc;

use axum::Json;
use axum::extract::State;
use axum::http::HeaderMap;
use serde::Deserialize;
use serde_json::{Value, json};

use crate::AppState;
use crate::api::{St, blocking, ok, update_shares, update_users};
use crate::auth::{self, SessionKind};
use crate::error::{ApiError, ApiResult, J, Q};
use crate::notes::resolve;
use crate::shares::{self, Grant, Perm, Scope, Share};

/// Who manages shares: the owner, or a signed-in user (only their own shares).
pub(crate) enum Caller {
    Owner,
    User(Box<crate::users::User>),
}

impl Caller {
    /// `Share::by` / `Grant::by` of the caller's shares.
    fn by(&self) -> Option<&str> {
        match self {
            Caller::Owner => None,
            Caller::User(u) => Some(&u.id),
        }
    }

    /// The caller as a `Grant::to` value (and throttle key).
    fn key(&self) -> &str {
        self.by().unwrap_or(shares::TO_OWNER)
    }
}

/// The caller of a share-management request: the owner, or a user (never
/// through a share header). Link visitors get 401 as before.
pub(crate) fn caller(st: &AppState, h: &HeaderMap) -> ApiResult<Caller> {
    match st.session_kind(h) {
        Some(SessionKind::Owner) => Ok(Caller::Owner),
        Some(SessionKind::User(_)) => {
            if h.contains_key(auth::SHARE_HEADER) {
                return Err(ApiError::forbidden("not allowed"));
            }
            st.session_user(h).map(|u| Caller::User(Box::new(u))).ok_or_else(|| ApiError::unauthorized("login"))
        }
        _ => Err(ApiError::unauthorized("login")),
    }
}

fn caller_scope(st: &AppState, c: &Caller) -> ApiResult<Scope> {
    match c {
        Caller::Owner => Ok(st.owner_scope()),
        Caller::User(u) => st.user_scope(u),
    }
}

fn not_yours() -> ApiError {
    ApiError::forbidden("Only the owner can share this")
}

/// Real path of `client` if it is in the caller's OWN namespace (the owner's
/// vault, a user's "My notes"): nothing shared with them can be shared on.
fn own_real(scope: &Scope, client: &str) -> ApiResult<String> {
    let real = scope.to_real(client).map_err(|e| if e.status == 404 { not_yours() } else { e })?;
    if scope.owns(&real) { Ok(real) } else { Err(not_yours()) }
}

/// `own_real` for something being shared: a page or a folder, never all of the caller's notes
/// (the owner's whole vault, a user's whole My notes). Links made that way before stay as they are.
fn share_real(scope: &Scope, c: &Caller, client: &str) -> ApiResult<String> {
    let real = own_real(scope, client)?;
    let all = match c {
        Caller::Owner => real.is_empty(),
        Caller::User(u) => real == u.space,
    };
    if all { Err(ApiError::bad("Share a page or a folder, not all your notes.")) } else { Ok(real) }
}

fn link_json(st: &AppState, scope: &Scope, s: &Share) -> Value {
    let mut v = json!(s.out_with(|p| scope.own_client(p).unwrap_or_default()));
    if s.invite {
        v["invite"] = json!(true);
    }
    // shared with an account on a connected Burrow: shown like an account share, with its Burrow
    if let (Some(un), Some(pid)) = (&s.to_remote, &s.claimed) {
        let peer = st.fed.peer(pid);
        v["kind"] = json!("account");
        v["to"] = json!({
            "username": un, "name": s.name, "peer": pid,
            "burrow": peer.as_ref().map(|p| crate::fed::burrow_label(&p.name)),
            "connected": peer.is_some(),
        });
        return v;
    }
    // added to a connected Burrow (fed.rs): it works only there now. A Burrow since disconnected
    // has no name, and the link stays unusable.
    if let Some(pid) = &s.claimed {
        let peer = st.fed.peer(pid);
        v["added_to"] = json!({ "name": peer.as_ref().map(|p| p.name.clone()), "connected": peer.is_some() });
    }
    // made into an account here: the link is used up (auth.rs), the account logs in instead
    if let Some(u) = st.users.lock().unwrap().linked(&s.token) {
        v["used_by"] = json!({ "username": u.username, "name": u.name });
    }
    v
}

/// The recipient's live display name (the stored one if the account is gone).
fn grant_name(users: &crate::users::Users, g: &Grant) -> String {
    if g.to == shares::TO_OWNER {
        users.display_name(None)
    } else {
        users.find(&g.to).map_or_else(|| g.name.clone(), |u| u.name.clone())
    }
}

fn grant_json(users: &crate::users::Users, scope: &Scope, g: &Grant) -> Value {
    let items: Vec<Value> = shares::labeled(&g.items)
        .into_iter()
        .map(|(i, label)| json!({ "path": scope.own_client(&i.path).unwrap_or_default(), "is_dir": i.is_dir, "perm": i.perm, "label": label }))
        .collect();
    let name = grant_name(users, g);
    json!({
        "kind": "account",
        "token": g.id,
        "id": g.id,
        "to": { "username": users.username_of(&g.to), "name": name },
        "name": name,
        "perm": g.perm,
        "items": items,
        "path": null,
        "is_dir": false,
        "expires_at": null,
        "has_password": false,
        "created_at": g.created_at,
    })
}

/// Apply a change to the account shares and persist it; memory is updated only on success.
pub(crate) fn update_grants(st: &AppState, f: impl FnOnce(&mut Vec<Grant>) -> bool) -> ApiResult<bool> {
    let mut guard = st.grants.lock().unwrap();
    let mut next = guard.clone();
    if !f(&mut next) {
        return Ok(false);
    }
    shares::stamp_grants(&mut next, &guard, crate::util::now_ms());
    shares::save_grants(&st.grants_file, &next)?;
    *guard = next;
    Ok(true)
}

fn is_grant(token: &str) -> bool {
    token.starts_with(shares::GRANT_PREFIX)
}

/// `GET /api/shares`: the caller's own shares only (people first, then links).
/// The owner never sees what users share.
pub async fn list_shares(State(st): St, headers: HeaderMap) -> ApiResult<Json<Value>> {
    let c = caller(&st, &headers)?;
    let scope = caller_scope(&st, &c)?;
    let t = auth::now();
    let users = st.users.lock().unwrap().clone();
    let mut out: Vec<Value> = st.grants.lock().unwrap().iter().filter(|g| g.by.as_deref() == c.by()).map(|g| grant_json(&users, &scope, g)).collect();
    // a copy first: link_json takes the users lock, never under the shares lock
    let mine: Vec<Share> = st.shares.lock().unwrap().iter().filter(|s| !s.expired(t) && s.taken.is_none() && s.by.as_deref() == c.by()).cloned().collect();
    out.extend(mine.iter().map(|s| link_json(&st, &scope, s)));
    Ok(Json(json!(out)))
}

#[derive(Deserialize)]
pub struct RemoteTo {
    peer: String,
    username: String,
}

#[derive(Deserialize)]
pub struct ItemIn {
    path: String,
    #[serde(default)]
    perm: Option<Perm>,
}

#[derive(Deserialize)]
pub struct NewShare {
    /// Legacy link: the one shared path. Ignored for a person share.
    #[serde(default)]
    path: Option<String>,
    /// Person share: the person's name.
    #[serde(default)]
    name: Option<String>,
    /// Account share: the recipient's exact username.
    #[serde(default)]
    to_username: Option<String>,
    /// Share with an account on a connected Burrow: `{peer, username}` (and `name`, the name
    /// its lookup gave).
    #[serde(default)]
    to_remote: Option<RemoteTo>,
    perm: Perm,
    #[serde(default)]
    expires_at: Option<u64>,
    #[serde(default)]
    password: Option<String>,
    #[serde(default)]
    items: Vec<ItemIn>,
    /// Tests only: make an old-style personal link (it opens by itself, and can be linked to an
    /// account) instead of an invite, as made before people-and-links and kept until migrated.
    #[cfg(test)]
    #[serde(default)]
    legacy: bool,
}

/// A new item for real path `path` (clean), `is_dir` from disk.
pub(crate) fn new_item(st: &AppState, path: String, perm: Perm) -> ApiResult<shares::Item> {
    let abs = resolve(&st.root, &path)?;
    let meta = fs::metadata(&abs).map_err(|_| ApiError::not_found("not found"))?;
    let is_dir = meta.is_dir();
    if !is_dir && !meta.is_file() {
        return Err(ApiError::bad("only folders and files can be shared"));
    }
    // Plain files (images, PDFs…) can only be shared read-only.
    let perm = shares::item_perm(&path, is_dir, perm);
    Ok(shares::Item { path, is_dir, perm, since: None })
}

/// Add `item` to a person's items; an item already there gets the new perm.
pub(crate) fn add_item(items: &mut Vec<shares::Item>, item: shares::Item) {
    match items.iter_mut().find(|i| i.path == item.path) {
        Some(i) => i.perm = item.perm,
        None => items.push(item),
    }
}

/// Count a username check by the caller (lookups and shares by username).
fn throttle_lookup(st: &AppState, c: &Caller) -> ApiResult<()> {
    if st.lookup_limiter.allow(&format!("lookup|{}", c.key()), auth::now()) { Ok(()) } else { Err(crate::users::too_many()) }
}

pub async fn create_share(State(st): St, headers: HeaderMap, J(b): J<NewShare>) -> ApiResult<Json<Value>> {
    let c = caller(&st, &headers)?;
    let scope = caller_scope(&st, &c)?;
    if let Some(un) = b.to_username.clone() {
        return create_grant(st, c, scope, &un, b).await;
    }
    if b.to_remote.is_some() {
        return create_remote(st, c, scope, b).await;
    }
    let name = b.name.as_deref().map(shares::clean_name).transpose()?;
    #[cfg(test)]
    let legacy_in = b.legacy;
    #[cfg(not(test))]
    let legacy_in = false;
    if name.is_some() && !legacy_in && c.by().is_some() && !st.users.lock().unwrap().signup_user_links {
        return Err(ApiError::forbidden("Only the owner can send invites here."));
    }
    let path = match (&name, &b.path) {
        (None, Some(p)) => Some(share_real(&scope, &c, p)?),
        (None, None) => return Err(ApiError::bad("give path or name")),
        (Some(_), _) => None,
    };
    let items = b.items.iter().map(|i| Ok((share_real(&scope, &c, &i.path)?, i.perm.unwrap_or(b.perm)))).collect::<ApiResult<Vec<_>>>()?;
    let created_at = auth::now();
    if b.expires_at.is_some_and(|e| e <= created_at) {
        return Err(ApiError::bad("expiry is in the past"));
    }
    let by = c.by().map(str::to_string);
    #[cfg(test)]
    let legacy = b.legacy;
    #[cfg(not(test))]
    let legacy = false;
    let st2 = st.clone();
    let share = blocking(move || {
        let password = b.password.filter(|p| !p.is_empty()).map(|p| auth::new_share_password(&p));
        let share = match path {
            Some(path) => {
                let it = new_item(&st2, path, b.perm)?;
                Share { token: auth::new_token(), path: it.path, is_dir: it.is_dir, perm: it.perm, expires_at: b.expires_at, password, created_at, name: None, items: Vec::new(), by, claimed: None, to_remote: None, to_account: None, taken: None, invite: false }
            }
            None => {
                let mut list = Vec::new();
                for (p, perm) in items {
                    add_item(&mut list, new_item(&st2, p, perm)?);
                }
                // The top-level fields point at nothing for older binaries (see `Share`).
                Share { token: auth::new_token(), path: String::new(), is_dir: false, perm: b.perm, expires_at: b.expires_at, password, created_at, name, items: list, by, claimed: None, to_remote: None, to_account: None, taken: None, invite: !legacy }
            }
        };
        let s = share.clone();
        update_shares(&st2, move |v| {
            v.retain(|x| !x.expired(created_at));
            v.push(s);
            true
        })?;
        Ok(share)
    })
    .await?;
    Ok(Json(link_json(&st, &scope, &share)))
}

/// `POST /api/shares {to_username, items, perm}`: share with an account, or
/// add items to the caller's existing share with them.
async fn create_grant(st: Arc<AppState>, c: Caller, scope: Scope, username: &str, b: NewShare) -> ApiResult<Json<Value>> {
    throttle_lookup(&st, &c)?;
    let (to, name) = {
        let u = st.users.lock().unwrap();
        let to = u.account(username).ok_or_else(|| ApiError::not_found("No account with that username"))?;
        let name = u.display_name((to != shares::TO_OWNER).then_some(to.as_str()));
        (to, name)
    };
    if to == c.key() {
        return Err(ApiError::bad("You can't share with yourself"));
    }
    if b.expires_at.is_some() || b.password.as_deref().is_some_and(|p| !p.is_empty()) {
        return Err(ApiError::bad("sharing with an account has no expiry or password"));
    }
    let items = b.items.iter().map(|i| Ok((share_real(&scope, &c, &i.path)?, i.perm.unwrap_or(b.perm)))).collect::<ApiResult<Vec<_>>>()?;
    let by = c.by().map(str::to_string);
    let st2 = st.clone();
    let g = blocking(move || {
        let mut new_items = Vec::new();
        for (p, perm) in items {
            new_items.push(new_item(&st2, p, perm)?);
        }
        let mut out = None;
        update_grants(&st2, |v| {
            let g = match v.iter_mut().position(|g| g.by == by && g.to == to) {
                Some(i) => &mut v[i],
                None => {
                    let id = format!("{}{}", shares::GRANT_PREFIX, auth::random_hex(16));
                    v.push(Grant { id, by, to, name, perm: b.perm, items: Vec::new(), created_at: auth::now() });
                    v.last_mut().unwrap()
                }
            };
            for it in new_items {
                add_item(&mut g.items, it);
            }
            out = Some(g.clone());
            true
        })?;
        out.ok_or_else(ApiError::internal)
    })
    .await?;
    let users = st.users.lock().unwrap().clone();
    Ok(Json(grant_json(&users, &scope, &g)))
}

/// Share items with an account on a connected Burrow: one person share (no link anyone can open)
/// claimed for that Burrow, which puts it in their sidebar (`offer`). Sharing more with them adds
/// to it.
async fn create_remote(st: Arc<AppState>, c: Caller, scope: Scope, b: NewShare) -> ApiResult<Json<Value>> {
    throttle_lookup(&st, &c)?;
    let to = b.to_remote.as_ref().ok_or_else(|| ApiError::bad("to_remote"))?;
    let username = to.username.trim().to_ascii_lowercase();
    let peer = st.fed.peer(&to.peer).ok_or_else(|| ApiError::bad("That Burrow isn’t connected anymore."))?;
    if b.expires_at.is_some() || b.password.as_deref().is_some_and(|p| !p.is_empty()) {
        return Err(ApiError::bad("sharing with an account has no expiry or password"));
    }
    let name = b.name.as_deref().map(crate::fed::person_name).filter(|n| !n.is_empty()).unwrap_or_else(|| username.clone());
    let items = b.items.iter().map(|i| Ok((share_real(&scope, &c, &i.path)?, i.perm.unwrap_or(b.perm)))).collect::<ApiResult<Vec<_>>>()?;
    let by = c.by().map(str::to_string);
    let from = st.users.lock().unwrap().display_name(by.as_deref());
    let st2 = st.clone();
    let scope2 = scope.clone();
    let out = blocking(move || {
        let nobody = || ApiError::not_found(format!("No account with that username on {}.", crate::fed::burrow_label(&peer.name)));
        let failed = |e: crate::fed::CallErr| match e {
            crate::fed::CallErr::Remote(404, _) => nobody(),
            e => ApiError::new(axum::http::StatusCode::BAD_GATEWAY, e.message(&peer)),
        };
        let found = crate::fed::call(&st2, &peer, "lookup", json!({ "username": username })).map_err(failed)?;
        if found["exists"] != json!(true) {
            return Err(nobody());
        }
        let account = crate::fed::account_id(&found);
        let with_them = |s: &Share| match (&s.to_account, &account) {
            (Some(a), Some(b)) => a == b,
            _ => s.to_remote.as_deref() == Some(username.as_str()),
        };
        let mut new_items = Vec::new();
        for (p, perm) in items {
            new_items.push(new_item(&st2, p, perm)?);
        }
        let labels: Vec<String> = new_items.iter().map(|i| shares::path_label(&i.path).to_string()).collect();
        let (pid, un) = (peer.id.clone(), username.clone());
        let mut before = None;
        let mut out = None;
        update_shares(&st2, |v| {
            let s = match v.iter().position(|s| s.by == by && s.to_remote.is_some() && with_them(s) && s.claimed.as_deref() == Some(pid.as_str())) {
                Some(i) => {
                    before = Some(v[i].items.clone());
                    &mut v[i]
                }
                None => {
                    let created_at = auth::now();
                    v.push(Share { token: auth::new_token(), path: String::new(), is_dir: false, perm: b.perm, expires_at: None, password: None, created_at, name: Some(name.clone()), items: Vec::new(), by: by.clone(), claimed: Some(pid.clone()), to_remote: None, to_account: None, taken: None, invite: false });
                    v.last_mut().unwrap()
                }
            };
            s.to_remote = Some(un.clone());
            s.to_account = account.clone().or(s.to_account.take());
            for it in new_items {
                add_item(&mut s.items, it);
            }
            out = Some(s.clone());
            true
        })?;
        let s = out.ok_or_else(ApiError::internal)?;
        // their Burrow puts it in their sidebar, and tells them
        let offer = json!({ "token": s.token, "username": username, "account": s.to_account, "from": from, "items": labels, "perm": s.perm });
        if let Err(e) = crate::fed::call(&st2, &peer, "offer", offer) {
            update_shares(&st2, |v| {
                match before {
                    Some(items) => v.iter_mut().filter(|x| x.token == s.token).for_each(|x| x.items = items.clone()),
                    None => v.retain(|x| x.token != s.token),
                }
                true
            })?;
            return Err(failed(e));
        }
        Ok(link_json(&st2, &scope2, &s))
    })
    .await?;
    Ok(Json(out))
}

#[derive(Deserialize)]
pub struct ItemsBody {
    token: String,
    #[serde(default)]
    add: Vec<ItemIn>,
    #[serde(default)]
    remove: Vec<String>,
    #[serde(default)]
    set: Vec<ItemIn>,
}

/// `POST /api/shares/items`: add, remove or re-permission the items of one
/// of the caller's person links or account shares.
pub async fn share_items(State(st): St, headers: HeaderMap, J(b): J<ItemsBody>) -> ApiResult<Json<Value>> {
    let c = caller(&st, &headers)?;
    let scope = caller_scope(&st, &c)?;
    let add = b.add.iter().map(|i| Ok((share_real(&scope, &c, &i.path)?, i.perm))).collect::<ApiResult<Vec<_>>>()?;
    let remove = b.remove.iter().map(|p| scope.to_real(p)).collect::<ApiResult<Vec<_>>>()?;
    let set = b.set.iter().map(|i| Ok((scope.to_real(&i.path)?, i.perm.ok_or_else(|| ApiError::bad("set needs perm"))?))).collect::<ApiResult<Vec<_>>>()?;
    let by = c.by().map(str::to_string);
    let st2 = st.clone();
    let sc = scope.clone();
    let out = blocking(move || {
        let apply = |items: &mut Vec<shares::Item>, new_items: Vec<shares::Item>| {
            for it in new_items {
                add_item(items, it);
            }
            items.retain(|i| !remove.contains(&i.path));
            for (p, perm) in &set {
                if let Some(i) = items.iter_mut().find(|i| &i.path == p) {
                    i.perm = shares::item_perm(&i.path, i.is_dir, *perm);
                }
            }
        };
        if is_grant(&b.token) {
            let cur = st2.grants.lock().unwrap().iter().find(|g| g.id == b.token && g.by == by).cloned().ok_or_else(|| ApiError::not_found("share not found"))?;
            let mut new_items = Vec::new();
            for (p, perm) in add {
                new_items.push(new_item(&st2, p, perm.unwrap_or(cur.perm))?);
            }
            let mut out = None;
            update_grants(&st2, |v| {
                let Some(g) = v.iter_mut().find(|g| g.id == b.token && g.by == by) else { return false };
                apply(&mut g.items, new_items);
                out = Some(g.clone());
                true
            })?;
            let g = out.ok_or_else(|| ApiError::not_found("share not found"))?;
            let users = st2.users.lock().unwrap().clone();
            return Ok(grant_json(&users, &sc, &g));
        }
        let cur = st2.find_share(&b.token).filter(|s| s.is_person() && s.by == by).ok_or_else(|| ApiError::not_found("share not found"))?;
        let mut new_items = Vec::new();
        for (p, perm) in add {
            new_items.push(new_item(&st2, p, perm.unwrap_or(cur.perm))?);
        }
        let mut out = None;
        let added: Vec<String> = new_items.iter().map(|i| shares::path_label(&i.path).to_string()).collect();
        update_shares(&st2, |v| {
            let Some(s) = v.iter_mut().find(|s| s.token == b.token && s.is_person() && s.by == by) else { return false };
            apply(&mut s.items, new_items);
            out = Some(s.clone());
            true
        })?;
        // more for someone on a connected Burrow: they hear about it there
        if let Some(s) = out.as_ref().filter(|s| s.to_remote.is_some() && !added.is_empty())
            && let Some(p) = s.claimed.as_deref().and_then(|pid| st2.fed.peer(pid))
        {
            let from = st2.users.lock().unwrap().display_name(by.as_deref());
            crate::fed::tell(&st2, p, "offer", json!({ "token": s.token, "username": s.to_remote, "account": s.to_account, "from": from, "items": added, "perm": s.perm }));
        }
        out.map(|s| link_json(&st2, &sc, &s)).ok_or_else(|| ApiError::not_found("share not found"))
    })
    .await?;
    Ok(Json(out))
}

#[derive(Deserialize)]
pub struct UpdateShare {
    token: String,
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    perm: Option<Perm>,
    /// Absent: unchanged; null: never expires.
    #[serde(default, deserialize_with = "some")]
    expires_at: Option<Option<u64>>,
    /// Absent or null: unchanged; "": remove the password.
    #[serde(default)]
    password: Option<String>,
    /// A link added to a connected Burrow: let it be added again (it leaves that Burrow).
    #[serde(default)]
    release: bool,
}

fn some<'de, D: serde::Deserializer<'de>, T: Deserialize<'de>>(d: D) -> Result<Option<T>, D::Error> {
    T::deserialize(d).map(Some)
}

/// `POST /api/shares/update`: name (person shares only), default perm, expiry, password.
pub async fn update_share(State(st): St, headers: HeaderMap, J(b): J<UpdateShare>) -> ApiResult<Json<Value>> {
    let c = caller(&st, &headers)?;
    let scope = caller_scope(&st, &c)?;
    let name = b.name.as_deref().map(shares::clean_name).transpose()?;
    if let Some(Some(e)) = b.expires_at
        && e <= auth::now()
    {
        return Err(ApiError::bad("expiry is in the past"));
    }
    let by = c.by().map(str::to_string);
    let st2 = st.clone();
    let out = blocking(move || {
        if is_grant(&b.token) {
            if name.is_some() {
                return Err(ApiError::bad("only a person share has a name"));
            }
            if b.expires_at.is_some_and(|e| e.is_some()) || b.password.as_deref().is_some_and(|p| !p.is_empty()) {
                return Err(ApiError::bad("sharing with an account has no expiry or password"));
            }
            let mut out = None;
            update_grants(&st2, |v| {
                let Some(g) = v.iter_mut().find(|g| g.id == b.token && g.by == by) else { return false };
                if let Some(p) = b.perm {
                    g.perm = p;
                }
                out = Some(g.clone());
                true
            })?;
            let g = out.ok_or_else(|| ApiError::not_found("share not found"))?;
            let users = st2.users.lock().unwrap().clone();
            return Ok(grant_json(&users, &scope, &g));
        }
        let cur = st2.find_share(&b.token).filter(|s| s.by == by).ok_or_else(|| ApiError::not_found("share not found"))?;
        if name.is_some() && !cur.is_person() {
            return Err(ApiError::bad("only a person share has a name"));
        }
        let password = b.password.map(|p| (!p.is_empty()).then(|| auth::new_share_password(&p)));
        let mut out = None;
        let mut freed = None;
        update_shares(&st2, |v| {
            let Some(s) = v.iter_mut().find(|s| s.token == b.token && s.by == by) else { return false };
            if let Some(n) = name {
                s.name = Some(n);
            }
            if let Some(p) = b.perm {
                // A legacy link's perm is its item's; a person's is the default for new items.
                s.perm = if s.is_person() { p } else { shares::item_perm(&s.path, s.is_dir, p) };
            }
            if let Some(e) = b.expires_at {
                s.expires_at = e;
            }
            if let Some(pw) = password {
                s.password = pw;
            }
            // (with a person there it isn't a link to free)
            if b.release && s.to_remote.is_none() {
                freed = s.claimed.take();
            }
            out = Some(s.clone());
            true
        })?;
        if let Some(p) = freed.and_then(|pid| st2.fed.peer(&pid)) {
            crate::fed::tell(&st2, p, "release", json!({ "token": b.token }));
        }
        out.map(|s| link_json(&st2, &scope, &s)).ok_or_else(|| ApiError::not_found("share not found"))
    })
    .await?;
    Ok(Json(out))
}

#[derive(Deserialize)]
pub struct ForQuery {
    path: String,
}

/// `GET /api/shares/for?path=`: the caller's live shares (people and links)
/// that include their own `path` (an item at or above it).
pub async fn shares_for(State(st): St, headers: HeaderMap, Q(q): Q<ForQuery>) -> ApiResult<Json<Value>> {
    let c = caller(&st, &headers)?;
    let scope = caller_scope(&st, &c)?;
    let path = own_real(&scope, &q.path)?;
    let t = auth::now();
    let users = st.users.lock().unwrap().clone();
    let mut out: Vec<Value> = st.grants.lock().unwrap().iter().filter(|g| g.by.as_deref() == c.by() && g.covers(&path)).map(|g| grant_json(&users, &scope, g)).collect();
    let mine: Vec<Share> = st.shares.lock().unwrap().iter().filter(|s| !s.expired(t) && s.taken.is_none() && s.by.as_deref() == c.by() && s.covers(&path)).cloned().collect();
    out.extend(mine.iter().map(|s| link_json(&st, &scope, s)));
    Ok(Json(json!(out)))
}

#[derive(Deserialize)]
pub struct TokenBody {
    token: String,
}

pub async fn delete_share(State(st): St, headers: HeaderMap, J(b): J<TokenBody>) -> ApiResult<Json<Value>> {
    let c = caller(&st, &headers)?;
    let by = c.by().map(str::to_string);
    let st2 = st.clone();
    let removed = blocking(move || {
        if is_grant(&b.token) {
            return update_grants(&st2, |v| {
                let n = v.len();
                v.retain(|g| !(g.id == b.token && g.by == by));
                v.len() != n
            });
        }
        let claimed = st2.find_share(&b.token).filter(|s| s.by == by).and_then(|s| s.claimed);
        update_shares(&st2, |v| {
            let n = v.len();
            v.retain(|s| !(s.token == b.token && s.by == by));
            v.len() != n
        })
        .inspect(|&removed| {
            // a link added to a connected Burrow leaves it there too
            if let (true, Some(p)) = (removed, claimed.and_then(|pid| st2.fed.peer(&pid))) {
                crate::fed::tell(&st2, p, "release", json!({ "token": b.token }));
            }
        })
        .and_then(|removed| {
            // A revoked link no longer feeds anyone's account.
            if removed {
                update_users(&st2, |u| u.unlink(&b.token))?;
            }
            Ok(removed)
        })
    })
    .await?;
    if removed { Ok(ok()) } else { Err(ApiError::not_found("share not found")) }
}

#[derive(Deserialize)]
pub struct ClaimBody {
    token: String,
}

/// `POST /api/links/claim {token}` (signed in, no share header): "Add to your space". The link
/// becomes an account share for the caller, from whoever made it, with the same item and access;
/// the link itself opens nothing from then on (`Share::taken`).
pub async fn claim_link(State(st): St, headers: HeaderMap, J(b): J<ClaimBody>) -> ApiResult<Json<Value>> {
    let Caller::User(u) = caller(&st, &headers)? else {
        return Err(ApiError::forbidden("This link can’t be added to your space."));
    };
    let s = st.find_share_for(b.token.trim(), &headers)?;
    if !crate::api::can_claim(&st, &headers, &s) {
        return Err(ApiError::forbidden("This link can’t be added to your space."));
    }
    if !st.share_unlocked(&headers, &s) {
        return Err(ApiError::unauthorized("password"));
    }
    let st2 = st.clone();
    blocking(move || claim_for(&st2, &s, &u.id)).await?;
    Ok(Json(json!({ "ok": true })))
}

/// Turn link or invite `s` into an account share for user `uid`, from whoever made it, with its
/// items and access, and close the link (`taken`). First come, first served; nothing half-done.
pub(crate) fn claim_for(st: &AppState, s: &Share, uid: &str) -> ApiResult<()> {
    let items: Vec<shares::Item> = if s.is_person() { s.items.clone() } else { vec![new_item(st, s.path.clone(), s.perm)?] };
    let token = s.token.clone();
    let took = crate::api::update_shares(st, |v| match v.iter_mut().find(|x| x.token == token && x.taken.is_none()) {
        Some(x) => {
            x.taken = Some(uid.to_string());
            true
        }
        None => false,
    })?;
    if !took {
        return Err(ApiError::new(axum::http::StatusCode::GONE, "This link has already been claimed by an account."));
    }
    let name = st.users.lock().unwrap().display_name(Some(uid));
    let saved = update_grants(st, |v| {
        let g = match v.iter_mut().position(|g| g.by == s.by && g.to == uid) {
            Some(i) => &mut v[i],
            None => {
                let id = format!("{}{}", shares::GRANT_PREFIX, auth::random_hex(16));
                v.push(Grant { id, by: s.by.clone(), to: uid.to_string(), name, perm: s.perm, items: Vec::new(), created_at: auth::now() });
                v.last_mut().unwrap()
            }
        };
        for it in items {
            add_item(&mut g.items, it);
        }
        true
    });
    if let Err(e) = saved {
        let _ = crate::api::update_shares(st, |v| {
            v.iter_mut().filter(|x| x.token == token).for_each(|x| x.taken = None);
            true
        });
        return Err(e);
    }
    let who = st.users.lock().unwrap().display_name(Some(uid));
    crate::notify::claimed(st, s, &who);
    Ok(())
}

#[derive(Deserialize)]
pub struct LookupBody {
    username: String,
}

/// `POST /api/users/lookup {username}`: whether an account has exactly this
/// username, and its display name to confirm. Signed-in accounts only,
/// 20 a minute each; accounts are never listed.
pub async fn lookup(State(st): St, headers: HeaderMap, J(b): J<LookupBody>) -> ApiResult<Json<Value>> {
    let c = caller(&st, &headers)?;
    throttle_lookup(&st, &c)?;
    let typed = b.username.trim().to_ascii_lowercase();
    let mut v = {
        let u = st.users.lock().unwrap();
        match u.account(&typed) {
            Some(to) => json!({ "exists": true, "username": typed, "name": u.display_name((to != shares::TO_OWNER).then_some(to.as_str())) }),
            None => json!({ "exists": false }),
        }
    };
    // the same username on connected Burrows (each asked once; one that doesn't answer is left out)
    if st.fed.peers().is_empty() {
        return Ok(Json(v));
    }
    let st2 = st.clone();
    let t2 = typed.clone();
    v["remote"] = blocking(move || {
        let mut out = Vec::new();
        if crate::users::clean_username(&t2).is_ok_and(|u| u == t2) {
            for p in st2.fed.peers() {
                if let Ok(r) = crate::fed::call(&st2, &p, "lookup", json!({ "username": t2 }))
                    && r["exists"] == json!(true)
                {
                    let name = crate::fed::person_name(r["name"].as_str().unwrap_or(""));
                    out.push(json!({ "peer": p.id, "burrow": crate::fed::burrow_label(&p.name), "username": t2, "name": if name.is_empty() { t2.clone() } else { name } }));
                }
            }
        }
        Ok(json!(out))
    })
    .await?;
    Ok(Json(v))
}

/// `GET /api/people/recent`: people to suggest in Share: the accounts the caller shares with,
/// newest first, then the accounts made from the caller's personal links (they share with
/// those too, through the link). Nobody else: accounts are never listed.
pub async fn recent(State(st): St, headers: HeaderMap) -> ApiResult<Json<Value>> {
    let c = caller(&st, &headers)?;
    let users = st.users.lock().unwrap().clone();
    let grants = st.grants.lock().unwrap().clone();
    let mut mine: Vec<&Grant> = grants.iter().filter(|g| g.by.as_deref() == c.by()).collect();
    // newest first (later in the file wins a tie within one second)
    mine.reverse();
    mine.sort_by_key(|g| std::cmp::Reverse(g.created_at));
    let me = c.by().unwrap_or(shares::TO_OWNER).to_string();
    let mut seen = vec![me.clone()];
    let mut out = Vec::new();
    let mut push = |to: &str, name: String, out: &mut Vec<Value>| {
        if seen.iter().any(|s| s == to) {
            return;
        }
        seen.push(to.to_string());
        if let Some(username) = users.username_of(to) {
            out.push(json!({ "username": username, "name": name }));
        }
    };
    for g in &mine {
        push(&g.to, grant_name(&users, g), &mut out);
    }
    // personal links of the caller's that someone made an account with, newest first
    let mut links: Vec<Share> = st.shares.lock().unwrap().iter().filter(|s| s.is_person() && s.by.as_deref() == c.by()).cloned().collect();
    links.reverse();
    links.sort_by_key(|s| std::cmp::Reverse(s.created_at));
    for s in &links {
        if let Some(u) = users.linked(&s.token) {
            push(&u.id, u.name.clone(), &mut out);
        }
    }
    Ok(Json(json!(out)))
}
