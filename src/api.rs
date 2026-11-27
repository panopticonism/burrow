//! JSON API handlers.

use std::fs;
use std::io;
use std::sync::Arc;
use std::time::Duration;

use axum::Json;
use axum::extract::State;
use axum::http::{HeaderMap, header::SET_COOKIE};
use axum::response::{IntoResponse, Response};
use serde::Deserialize;
use serde_json::{Value, json};

use crate::AppState;
use crate::auth::{self, SESSION_SECS, SessionKind};
use crate::error::{ApiError, ApiResult, J, Q};
use crate::history::{self, Writer};
use crate::notes::{self, basename, clean, parent, resolve, version};
use crate::shares::{self, Perm, Scope, Share};

type St = State<Arc<AppState>>;

fn ok() -> Json<Value> {
    Json(json!({ "ok": true }))
}

pub(crate) async fn blocking<T: Send + 'static>(f: impl FnOnce() -> ApiResult<T> + Send + 'static) -> ApiResult<T> {
    tokio::task::spawn_blocking(f).await.map_err(|_| ApiError::internal())?
}

pub(crate) fn client_path(scope: &Scope, real: &str) -> String {
    scope.to_client(real).unwrap_or_default()
}

/// Apply a change to the share list and persist it; memory is updated only on success.
fn update_shares(st: &AppState, f: impl FnOnce(&mut Vec<Share>) -> bool) -> ApiResult<bool> {
    let mut guard = st.shares.lock().unwrap();
    let mut next = guard.clone();
    if !f(&mut next) {
        return Ok(false);
    }
    shares::save(&st.shares_file, &next)?;
    *guard = next;
    Ok(true)
}

/// Apply a change to the users file and persist it; memory is updated only on success.
pub(crate) fn update_users(st: &AppState, f: impl FnOnce(&mut crate::users::Users) -> bool) -> ApiResult<bool> {
    let mut guard = st.users.lock().unwrap();
    let mut next = guard.clone();
    if !f(&mut next) {
        return Ok(false);
    }
    crate::users::save(&st.users_file, &next)?;
    *guard = next;
    Ok(true)
}

#[derive(Deserialize)]
pub struct PasswordBody {
    password: String,
}

// ---------- share management (owner) ----------

pub async fn list_shares(State(st): St, headers: HeaderMap) -> ApiResult<Json<Value>> {
    st.require_owner(&headers)?;
    let t = auth::now();
    let out: Vec<_> = st.shares.lock().unwrap().iter().filter(|s| !s.expired(t)).map(Share::out).collect();
    Ok(Json(json!(out)))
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
    perm: Perm,
    #[serde(default)]
    expires_at: Option<u64>,
    #[serde(default)]
    password: Option<String>,
    #[serde(default)]
    items: Vec<ItemIn>,
}

/// A new item for real path `path` (clean), `is_dir` from disk.
fn new_item(st: &AppState, path: String, perm: Perm) -> ApiResult<shares::Item> {
    let abs = resolve(&st.root, &path)?;
    let meta = fs::metadata(&abs).map_err(|_| ApiError::not_found("not found"))?;
    let is_dir = meta.is_dir();
    if !is_dir && !meta.is_file() {
        return Err(ApiError::bad("only folders and files can be shared"));
    }
    // Plain files (images, PDFs…) can only be shared read-only.
    let perm = shares::item_perm(&path, is_dir, perm);
    Ok(shares::Item { path, is_dir, perm })
}

/// Add `item` to a person's items; an item already there gets the new perm.
fn add_item(items: &mut Vec<shares::Item>, item: shares::Item) {
    match items.iter_mut().find(|i| i.path == item.path) {
        Some(i) => i.perm = item.perm,
        None => items.push(item),
    }
}

pub async fn create_share(State(st): St, headers: HeaderMap, J(b): J<NewShare>) -> ApiResult<Json<Value>> {
    st.require_owner(&headers)?;
    let name = b.name.as_deref().map(shares::clean_name).transpose()?;
    let path = match (&name, &b.path) {
        (None, Some(p)) => Some(clean(p)?),
        (None, None) => return Err(ApiError::bad("give path or name")),
        (Some(_), _) => None,
    };
    let items = b.items.iter().map(|i| Ok((clean(&i.path)?, i.perm.unwrap_or(b.perm)))).collect::<ApiResult<Vec<_>>>()?;
    let created_at = auth::now();
    if b.expires_at.is_some_and(|e| e <= created_at) {
        return Err(ApiError::bad("expiry is in the past"));
    }
    let st2 = st.clone();
    let share = blocking(move || {
        let password = b.password.filter(|p| !p.is_empty()).map(|p| auth::new_share_password(&p));
        let share = match path {
            Some(path) => {
                let it = new_item(&st2, path, b.perm)?;
                Share { token: auth::new_token(), path: it.path, is_dir: it.is_dir, perm: it.perm, expires_at: b.expires_at, password, created_at, name: None, items: Vec::new() }
            }
            None => {
                let mut list = Vec::new();
                for (p, perm) in items {
                    add_item(&mut list, new_item(&st2, p, perm)?);
                }
                // The top-level fields point at nothing for older binaries (see `Share`).
                Share { token: auth::new_token(), path: String::new(), is_dir: false, perm: b.perm, expires_at: b.expires_at, password, created_at, name, items: list }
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
    Ok(Json(json!(share.out())))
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

/// `POST /api/shares/items`: add, remove or re-permission a person's items.
pub async fn share_items(State(st): St, headers: HeaderMap, J(b): J<ItemsBody>) -> ApiResult<Json<Value>> {
    st.require_owner(&headers)?;
    let add = b.add.iter().map(|i| Ok((clean(&i.path)?, i.perm))).collect::<ApiResult<Vec<_>>>()?;
    let remove = b.remove.iter().map(|p| clean(p)).collect::<ApiResult<Vec<_>>>()?;
    let set = b.set.iter().map(|i| Ok((clean(&i.path)?, i.perm.ok_or_else(|| ApiError::bad("set needs perm"))?))).collect::<ApiResult<Vec<_>>>()?;
    let st2 = st.clone();
    let out = blocking(move || {
        let cur = st2.find_share(&b.token).filter(Share::is_person).ok_or_else(|| ApiError::not_found("share not found"))?;
        let mut new_items = Vec::new();
        for (p, perm) in add {
            new_items.push(new_item(&st2, p, perm.unwrap_or(cur.perm))?);
        }
        let mut out = None;
        update_shares(&st2, |v| {
            let Some(s) = v.iter_mut().find(|s| s.token == b.token && s.is_person()) else { return false };
            for it in new_items {
                add_item(&mut s.items, it);
            }
            s.items.retain(|i| !remove.contains(&i.path));
            for (p, perm) in &set {
                if let Some(i) = s.items.iter_mut().find(|i| &i.path == p) {
                    i.perm = shares::item_perm(&i.path, i.is_dir, *perm);
                }
            }
            out = Some(s.out());
            true
        })?;
        out.ok_or_else(|| ApiError::not_found("share not found"))
    })
    .await?;
    Ok(Json(json!(out)))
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
}

fn some<'de, D: serde::Deserializer<'de>, T: Deserialize<'de>>(d: D) -> Result<Option<T>, D::Error> {
    T::deserialize(d).map(Some)
}

/// `POST /api/shares/update`: name (person shares only), default perm, expiry, password.
pub async fn update_share(State(st): St, headers: HeaderMap, J(b): J<UpdateShare>) -> ApiResult<Json<Value>> {
    st.require_owner(&headers)?;
    let name = b.name.as_deref().map(shares::clean_name).transpose()?;
    if let Some(Some(e)) = b.expires_at
        && e <= auth::now()
    {
        return Err(ApiError::bad("expiry is in the past"));
    }
    let st2 = st.clone();
    let out = blocking(move || {
        let cur = st2.find_share(&b.token).ok_or_else(|| ApiError::not_found("share not found"))?;
        if name.is_some() && !cur.is_person() {
            return Err(ApiError::bad("only a person share has a name"));
        }
        let password = b.password.map(|p| (!p.is_empty()).then(|| auth::new_share_password(&p)));
        let mut out = None;
        update_shares(&st2, |v| {
            let Some(s) = v.iter_mut().find(|s| s.token == b.token) else { return false };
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
            out = Some(s.out());
            true
        })?;
        out.ok_or_else(|| ApiError::not_found("share not found"))
    })
    .await?;
    Ok(Json(json!(out)))
}

#[derive(Deserialize)]
pub struct ForQuery {
    path: String,
}

/// `GET /api/shares/for?path=`: live shares that include `path` (an item at or above it).
pub async fn shares_for(State(st): St, headers: HeaderMap, Q(q): Q<ForQuery>) -> ApiResult<Json<Value>> {
    st.require_owner(&headers)?;
    let path = clean(&q.path)?;
    let t = auth::now();
    let out: Vec<_> = st.shares.lock().unwrap().iter().filter(|s| !s.expired(t) && s.covers(&path)).map(Share::out).collect();
    Ok(Json(json!(out)))
}

#[derive(Deserialize)]
pub struct TokenBody {
    token: String,
}

pub async fn delete_share(State(st): St, headers: HeaderMap, J(b): J<TokenBody>) -> ApiResult<Json<Value>> {
    st.require_owner(&headers)?;
    let st2 = st.clone();
    let removed = blocking(move || {
        update_shares(&st2, |v| {
            let n = v.len();
            v.retain(|s| s.token != b.token);
            v.len() != n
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

// ---------- share visitors ----------

fn require_header_share(st: &AppState, h: &HeaderMap) -> ApiResult<Share> {
    st.header_share(h).unwrap_or_else(|| Err(ApiError::not_found("share not found")))
}

pub async fn share_info(State(st): St, headers: HeaderMap) -> ApiResult<Json<Value>> {
    let s = require_header_share(&st, &headers)?;
    let locked = !st.share_unlocked(&headers, &s);
    if s.is_person() {
        // Item names only once unlocked; real paths never.
        let items: Vec<Value> = if locked {
            Vec::new()
        } else {
            Scope::for_share(&s).roots.iter().map(|r| json!({ "label": r.label, "is_dir": !r.file, "perm": if r.edit { Perm::Edit } else { Perm::Read } })).collect()
        };
        // the name is the owner's label for this person: never shown to them
        let (account, signup) = {
            let u = st.users.lock().unwrap();
            let account = u.linked(&s.token).is_some();
            (account, u.signup && !account && !locked)
        };
        return Ok(Json(json!({ "name": null, "kind": "person", "items": items, "locked": locked, "account": account, "signup": signup })));
    }
    Ok(Json(json!({
        "name": s.label(),
        "kind": if s.is_dir { "dir" } else { "file" },
        "mime": if s.is_dir { None } else { Some(crate::files::mime_for(&s.path)) },
        "perm": s.perm,
        "locked": locked,
    })))
}

pub async fn share_unlock(State(st): St, headers: HeaderMap, J(b): J<PasswordBody>) -> ApiResult<Response> {
    let s = require_header_share(&st, &headers)?;
    let Some(pw) = s.password.clone() else {
        return Ok(ok().into_response());
    };
    let _g = st.auth_lock.lock().await;
    let good = tokio::task::spawn_blocking(move || auth::verify_share_password(&pw, &b.password))
        .await
        .unwrap_or(false);
    if good {
        let token = st.new_session(SessionKind::Share(s.token.clone()));
        let cookie = auth::make_cookie(&auth::share_cookie_name(&s.token), &token, st.secure, SESSION_SECS);
        Ok(([(SET_COOKIE, cookie)], ok()).into_response())
    } else {
        tokio::time::sleep(Duration::from_secs(1)).await;
        Err(ApiError::unauthorized("wrong password"))
    }
}

// ---------- notes ----------

#[derive(Deserialize)]
pub struct TreeQuery {
    #[serde(default)]
    all: Option<String>,
}

pub async fn tree(State(st): St, headers: HeaderMap, Q(q): Q<TreeQuery>) -> ApiResult<Json<Value>> {
    let scope = st.scope(&headers)?;
    let all = q.all.as_deref().is_some_and(|v| matches!(v, "1" | "true" | "yes"));
    let nodes = blocking(move || {
        if scope.is_virtual() {
            // Person share: the items themselves, a missing one left out.
            let mut out = Vec::new();
            for i in 0..scope.roots.len() {
                if let Ok(Some(n)) = root_node(&st, &scope, i, all) {
                    out.push(n);
                }
            }
            return Ok(out);
        }
        let r = &scope.roots[0];
        if r.file {
            return Ok(root_node(&st, &scope, 0, all)?.into_iter().collect());
        }
        let abs = resolve(&st.root, &r.real)?;
        if !abs.is_dir() {
            return Err(ApiError::not_found("not found"));
        }
        Ok(notes::tree(&abs, "", all)?)
    })
    .await?;
    Ok(Json(json!(nodes)))
}

/// Tree node of root `i` under its label (a legacy file link: under its name).
/// A folder root leaves out roots nested inside it, which are entries of their own.
fn root_node(st: &AppState, scope: &Scope, i: usize, all: bool) -> ApiResult<Option<notes::Node>> {
    let r = &scope.roots[i];
    let abs = resolve(&st.root, &r.real)?;
    let name = if r.label.is_empty() { basename(&r.real).to_string() } else { r.label.clone() };
    if !r.file {
        if !abs.is_dir() {
            // A user's own space shows empty until their first write creates it.
            return Ok(r.own.then(|| notes::Node { name: name.clone(), path: name, dir: true, kind: None, size: None, mime: None, children: Some(Vec::new()) }));
        }
        let mut children = notes::tree(&abs, &name, all)?;
        let nested = scope.nested_in(i);
        if !nested.is_empty() {
            prune(&mut children, &r.real, &nested);
        }
        return Ok(Some(notes::Node { name: name.clone(), path: name, dir: true, kind: None, size: None, mime: None, children: Some(children) }));
    }
    let Some(meta) = fs::metadata(&abs).ok().filter(|m| m.is_file()) else { return Ok(None) };
    if notes::is_md(&r.real) {
        return Ok(Some(notes::Node::note(name.clone(), name, all)));
    }
    // A shared plain file; always described like `all=1`.
    let mime = crate::files::mime_for(&r.real);
    Ok(Some(notes::Node { name: name.clone(), path: name, dir: false, kind: Some("file"), size: Some(meta.len()), mime: Some(mime), children: None }))
}

/// Drop the nodes whose real path (`real_dir` + name) is one of `nested`.
fn prune(nodes: &mut Vec<notes::Node>, real_dir: &str, nested: &[&str]) {
    nodes.retain_mut(|n| {
        let real = notes::join(real_dir, &n.name);
        if nested.contains(&real.as_str()) {
            return false;
        }
        if let Some(c) = &mut n.children {
            prune(c, &real, nested);
        }
        true
    });
}

#[derive(Deserialize)]
pub struct PathQuery {
    path: String,
}

pub(crate) fn note_real(scope: &Scope, client: &str) -> ApiResult<String> {
    let real = scope.to_real(client)?;
    if !real.ends_with(".md") {
        // A shared plain file has no notes.
        if scope.root_of(&real).is_some_and(|r| r.file) {
            return Err(ApiError::not_found("not found"));
        }
        return Err(ApiError::bad("not a note"));
    }
    Ok(real)
}

pub(crate) fn read_note(st: &AppState, real: &str) -> ApiResult<Vec<u8>> {
    let abs = resolve(&st.root, real)?;
    if !abs.is_file() {
        return Err(ApiError::not_found("not found"));
    }
    Ok(fs::read(abs)?)
}

pub async fn get_note(State(st): St, headers: HeaderMap, Q(q): Q<PathQuery>) -> ApiResult<Json<Value>> {
    let scope = st.scope(&headers)?;
    let real = note_real(&scope, &q.path)?;
    let path = client_path(&scope, &real);
    let bytes = blocking(move || read_note(&st, &real)).await?;
    let v = version(&bytes);
    let content = String::from_utf8(bytes).unwrap_or_else(|e| String::from_utf8_lossy(e.as_bytes()).into_owned());
    Ok(Json(json!({ "path": path, "content": content, "version": v })))
}

pub async fn note_version(State(st): St, headers: HeaderMap, Q(q): Q<PathQuery>) -> ApiResult<Json<Value>> {
    let scope = st.scope(&headers)?;
    let real = note_real(&scope, &q.path)?;
    let bytes = blocking(move || read_note(&st, &real)).await?;
    Ok(Json(json!({ "version": version(&bytes) })))
}

#[derive(Deserialize)]
pub struct PutNote {
    path: String,
    content: String,
    #[serde(default)]
    version: Option<String>,
}

pub async fn put_note(State(st): St, headers: HeaderMap, J(b): J<PutNote>) -> ApiResult<Json<Value>> {
    let scope = st.scope(&headers)?;
    if !scope.any_edit() {
        return Err(ApiError::forbidden("read only"));
    }
    let real = note_real(&scope, &b.path)?;
    if !scope.can_edit_at(&real) {
        return Err(ApiError::forbidden("read only"));
    }
    let w = crate::history::Writer::from_scope(&scope);
    let v = blocking(move || {
        st.ensure_space(&scope, &real)?;
        write_versioned(&st, &real, &b.content, b.version.as_deref(), &w)
    })
    .await?;
    Ok(Json(json!({ "version": v })))
}

/// Atomic write with optimistic concurrency (shared by notes and text files):
/// `expected` = version the client last saw (409 "changed"/"deleted" on
/// mismatch); `None` = unconditional write, creating the file if its folder exists.
/// The current text is snapshotted into history first when due (see
/// `history::before_write`); a failed snapshot is logged and does not block the save.
pub(crate) fn write_versioned(st: &AppState, real: &str, content: &str, expected: Option<&str>, w: &Writer) -> ApiResult<String> {
    let _w = st.write_lock.lock().unwrap();
    let abs = resolve(&st.root, real)?;
    if abs.is_dir() {
        return Err(ApiError::bad("is a folder"));
    }
    let cur = match fs::read(&abs) {
        Ok(cur) => Some(cur),
        Err(e) if e.kind() == io::ErrorKind::NotFound => None,
        Err(e) => return Err(e.into()),
    };
    match (expected, &cur) {
        (Some(expected), Some(cur)) if version(cur) != expected => return Err(ApiError::conflict("changed")),
        (Some(_), None) => return Err(ApiError::conflict("deleted")),
        (None, None) if !abs.parent().is_some_and(|p| p.is_dir()) => return Err(ApiError::not_found("folder not found")),
        _ => {}
    }
    if let Some(cur) = &cur {
        let now = history::now_ms();
        if let Err(e) = history::before_write(&st.root, real, cur, content.as_bytes(), w, now, st.history_days) {
            eprintln!("history: snapshot of {real} failed: {e}");
        }
    }
    notes::atomic_write(&abs, content.as_bytes())?;
    if let Err(e) = history::set_author(&st.root, real, w) {
        eprintln!("history: {real}: {e}");
    }
    Ok(version(content.as_bytes()))
}

#[derive(Deserialize)]
pub struct CreateBody {
    path: String,
    #[serde(default)]
    unique: bool,
}

async fn create_item(st: Arc<AppState>, headers: HeaderMap, b: CreateBody, md: bool) -> ApiResult<Json<Value>> {
    let scope = st.scope(&headers)?;
    if !scope.any_manage() {
        return Err(ApiError::forbidden("not allowed"));
    }
    if clean(&b.path)?.is_empty() {
        return Err(ApiError::bad("invalid path"));
    }
    if scope.at_virtual_root(&b.path) {
        return Err(ApiError::forbidden("not allowed"));
    }
    let real = scope.to_real(&b.path)?;
    if !scope.can_manage_at(&real) {
        return Err(ApiError::forbidden("not allowed"));
    }
    if md && !real.ends_with(".md") {
        return Err(ApiError::bad("notes must end in .md"));
    }
    let sc = scope.clone();
    let created = blocking(move || {
        st.ensure_space(&sc, &real)?;
        let _w = st.write_lock.lock().unwrap();
        let parent_abs = resolve(&st.root, parent(&real))?;
        if !parent_abs.is_dir() {
            return Err(ApiError::not_found("folder not found"));
        }
        let max = if b.unique { 1000 } else { 1 };
        for n in 1..=max {
            let cand = notes::numbered(&real, n, md);
            // `cand` is a real path (maybe inside `.burrow/spaces/<id>`): check the new name.
            if clean(basename(&cand)).is_err() || cand.len() > 1024 {
                break;
            }
            let abs = parent_abs.join(basename(&cand));
            let res = if md {
                fs::OpenOptions::new().write(true).create_new(true).open(&abs).map(drop)
            } else {
                fs::create_dir(&abs)
            };
            match res {
                Ok(()) => return Ok(cand),
                Err(e) if e.kind() == io::ErrorKind::AlreadyExists => continue,
                Err(e) => return Err(e.into()),
            }
        }
        Err(ApiError::conflict("exists"))
    })
    .await?;
    Ok(Json(json!({ "path": client_path(&scope, &created) })))
}

pub async fn create_note(State(st): St, headers: HeaderMap, J(b): J<CreateBody>) -> ApiResult<Json<Value>> {
    create_item(st, headers, b, true).await
}

pub async fn create_folder(State(st): St, headers: HeaderMap, J(b): J<CreateBody>) -> ApiResult<Json<Value>> {
    create_item(st, headers, b, false).await
}

#[derive(Deserialize)]
pub struct MoveBody {
    from: String,
    to: String,
}

pub async fn move_item(State(st): St, headers: HeaderMap, J(b): J<MoveBody>) -> ApiResult<Json<Value>> {
    let scope = st.scope(&headers)?;
    if !scope.any_manage() {
        return Err(ApiError::forbidden("not allowed"));
    }
    if clean(&b.from)?.is_empty() {
        return Err(ApiError::forbidden("cannot move the root"));
    }
    if clean(&b.to)?.is_empty() {
        return Err(ApiError::bad("invalid destination"));
    }
    // Items themselves stay put, and nothing moves to the virtual root.
    if scope.at_virtual_root(&b.from) || scope.at_virtual_root(&b.to) {
        return Err(ApiError::forbidden("not allowed"));
    }
    let from = scope.to_real(&b.from)?;
    let to = scope.to_real(&b.to)?;
    // Only within one edit folder item.
    if !scope.can_manage_at(&from) || !scope.can_manage_at(&to) || !scope.same_root(&from, &to) {
        return Err(ApiError::forbidden("not allowed"));
    }
    let updated = blocking(move || move_real(&st, &from, &to)).await?;
    // Every rewritten note counts; only the ones inside the caller's scope are named.
    let visible: Vec<String> = updated.iter().filter_map(|p| scope.to_client(p)).collect();
    Ok(Json(json!({ "ok": true, "updated": visible, "updated_count": updated.len() })))
}

/// Move/rename real path `from` → `to` (folders, notes and other files).
/// Notes must keep a `.md` name; other files are moved with their name as given.
/// Links to the moved item are then rewritten across the whole vault; returns the
/// real paths of the notes that were rewritten.
pub(crate) fn move_real(st: &AppState, from: &str, to: &str) -> ApiResult<Vec<String>> {
    let _w = st.write_lock.lock().unwrap();
    let af = resolve(&st.root, from)?;
    let at = resolve(&st.root, to)?;
    let meta = fs::symlink_metadata(&af).map_err(|_| ApiError::not_found("not found"))?;
    let (fl, tl) = (from.to_lowercase(), to.to_lowercase());
    if meta.is_dir() {
        if tl.starts_with(&format!("{fl}/")) {
            return Err(ApiError::bad("cannot move a folder into itself"));
        }
    } else if notes::is_md(from) && !notes::is_md(to) {
        return Err(ApiError::bad("notes must end in .md"));
    }
    if from == to {
        return Ok(Vec::new());
    }
    if fs::symlink_metadata(&at).is_ok() && fl != tl {
        return Err(ApiError::conflict("exists"));
    }
    if !at.parent().is_some_and(|p| p.is_dir()) {
        return Err(ApiError::not_found("folder not found"));
    }
    fs::rename(&af, &at)?;
    update_shares(st, |v| shares::rewrite_moved(v, from, to))?;
    let spaces: Vec<String> = st.users.lock().unwrap().users.iter().map(|u| crate::users::space_of(&u.id)).collect();
    let updated = crate::links::after_move(&st.root, from, to, &spaces);
    history::moved(&st.root, from, to);
    Ok(updated)
}

#[derive(Deserialize)]
pub struct PathBody {
    path: String,
}

pub async fn delete_item(State(st): St, headers: HeaderMap, J(b): J<PathBody>) -> ApiResult<Json<Value>> {
    let scope = st.scope(&headers)?;
    if !scope.any_manage() {
        return Err(ApiError::forbidden("not allowed"));
    }
    if clean(&b.path)?.is_empty() {
        return Err(ApiError::forbidden("cannot delete the root"));
    }
    if scope.at_virtual_root(&b.path) {
        return Err(ApiError::forbidden("not allowed"));
    }
    let real = scope.to_real(&b.path)?;
    if !scope.can_manage_at(&real) {
        return Err(ApiError::forbidden("not allowed"));
    }
    let by = Writer::from_scope(&scope).by;
    blocking(move || delete_real(&st, &real, &by).map(drop)).await?;
    Ok(ok())
}

/// Move real path (any file or folder) into the trash, with a record of where
/// it came from and who deleted it (`by`, a `Writer::by`); returns its trash entry.
pub(crate) fn delete_real(st: &AppState, real: &str, by: &str) -> ApiResult<std::path::PathBuf> {
    let _w = st.write_lock.lock().unwrap();
    let abs = resolve(&st.root, real)?;
    // A user's private deletes go to their own trash, never the owner's.
    let trash = match crate::users::space_owner(real) {
        Some(id) => crate::trash::user_trash(st, id),
        None => st.trash.clone(),
    };
    let dest = crate::trash::move_in(&trash, real, &abs, by)?;
    history::trashed(&st.root, real, &dest);
    update_shares(st, |v| shares::drop_under(v, real))?;
    Ok(dest)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn vault(tag: &str) -> (std::path::PathBuf, AppState) {
        let d = std::env::temp_dir().join(format!("burrow-api-{tag}-{}", auth::random_hex(6)));
        fs::create_dir_all(d.join("A/img")).unwrap();
        fs::create_dir_all(d.join("B")).unwrap();
        let d = d.canonicalize().unwrap();
        fs::write(d.join("A/note.md"), "# n").unwrap();
        fs::write(d.join("A/img/pic.png"), b"\x89PNG").unwrap();
        fs::write(d.join("A/Books.base"), "views: []").unwrap();
        let st = crate::test_state(&d);
        (d, st)
    }

    #[test]
    fn move_non_md_files() {
        let (d, st) = vault("mv");
        // A png keeps its own name/extension; no forced .md.
        move_real(&st, "A/img/pic.png", "B/pic.png").unwrap();
        assert!(d.join("B/pic.png").is_file() && !d.join("A/img/pic.png").exists());
        move_real(&st, "B/pic.png", "B/renamed.jpeg").unwrap();
        assert!(d.join("B/renamed.jpeg").is_file());
        move_real(&st, "A/Books.base", "B/Books.base").unwrap();
        // Notes still have to stay notes.
        assert_eq!(move_real(&st, "A/note.md", "A/note.txt").unwrap_err().status, 400);
        // Collisions are refused.
        fs::write(d.join("B/x.png"), "x").unwrap();
        assert_eq!(move_real(&st, "B/renamed.jpeg", "B/x.png").unwrap_err().status, 409);
        // Folders containing attachments move as a whole.
        move_real(&st, "B", "A/B").unwrap();
        assert!(d.join("A/B/renamed.jpeg").is_file() && d.join("A/B/Books.base").is_file());
        assert_eq!(move_real(&st, "A", "A/B/A").unwrap_err().status, 400);
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn delete_files_and_folders_to_trash() {
        let (d, st) = vault("rm");
        let t = delete_real(&st, "A/img/pic.png", "owner").unwrap();
        assert!(!d.join("A/img/pic.png").exists());
        assert!(t.starts_with(&st.trash) && fs::read(&t).unwrap() == b"\x89PNG");
        fs::write(d.join("A/img/again.png"), "x").unwrap();
        let t = delete_real(&st, "A", "owner").unwrap();
        assert!(!d.join("A").exists());
        assert!(t.join("img/again.png").is_file() && t.join("Books.base").is_file());
        assert_eq!(delete_real(&st, "A/missing.png", "owner").unwrap_err().status, 404);
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn versioned_text_writes() {
        let (d, st) = vault("txt");
        let v0 = version(b"views: []");
        let v1 = write_versioned(&st, "A/Books.base", "views: [1]", Some(&v0), &Writer::owner()).unwrap();
        assert_eq!(fs::read_to_string(d.join("A/Books.base")).unwrap(), "views: [1]");
        assert_eq!(write_versioned(&st, "A/Books.base", "x", Some(&v0), &Writer::owner()).unwrap_err().msg, "changed");
        assert_eq!(write_versioned(&st, "A/gone.csv", "x", Some(&v1), &Writer::owner()).unwrap_err().msg, "deleted");
        write_versioned(&st, "A/new.csv", "a,b", None, &Writer::owner()).unwrap();
        assert_eq!(write_versioned(&st, "Z/new.csv", "a,b", None, &Writer::owner()).unwrap_err().status, 404);
        let _ = fs::remove_dir_all(&d);
    }
}
