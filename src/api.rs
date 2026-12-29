//! JSON API handlers for notes, and what share visitors see. Share management is in `shares_api`,
//! accounts in `users_api`.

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
use crate::shares_api::update_grants;

pub(crate) type St = State<Arc<AppState>>;

pub(crate) fn ok() -> Json<Value> {
    Json(json!({ "ok": true }))
}

pub(crate) async fn blocking<T: Send + 'static>(f: impl FnOnce() -> ApiResult<T> + Send + 'static) -> ApiResult<T> {
    tokio::task::spawn_blocking(f).await.map_err(|_| ApiError::internal())?
}

pub(crate) fn client_path(scope: &Scope, real: &str) -> String {
    scope.to_client(real).unwrap_or_default()
}

/// Apply a change to the share list and persist it; memory is updated only on success.
pub(crate) fn update_shares(st: &AppState, f: impl FnOnce(&mut Vec<Share>) -> bool) -> ApiResult<bool> {
    let mut guard = st.shares.lock().unwrap();
    let mut next = guard.clone();
    if !f(&mut next) {
        return Ok(false);
    }
    shares::stamp_shares(&mut next, &guard, crate::util::now_ms());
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

// ---------- share visitors ----------

/// A personal link that became an account opens nothing (auth.rs). Opened while signed in as that
/// account, the page sends it to its notes (`yours`); everyone else gets the plain 410.
fn used_link(st: &AppState, h: &HeaderMap) -> Option<Value> {
    let token = h.get(crate::auth::SHARE_HEADER)?.to_str().ok()?.trim().to_string();
    let s = st.find_share(&token)?;
    let me = match st.session_kind(h)? {
        crate::auth::SessionKind::User(id) => id,
        crate::auth::SessionKind::Owner => crate::shares::TO_OWNER.to_string(),
        _ => return None,
    };
    let mine = s.taken.as_deref() == Some(me.as_str()) || st.users.lock().unwrap().linked(&s.token).is_some_and(|u| u.id == me);
    mine.then(|| json!({ "used": true, "yours": true }))
}

/// Whether the signed-in account opening link `s` may claim it ("Add to your space?"): a plain
/// link to a page, folder or file (not a person's, not all of someone's notes), still open,
/// made by someone else. The owner never claims: their own links are theirs already, and they
/// don't take over users' links.
pub(crate) fn can_claim(st: &AppState, h: &HeaderMap, s: &Share) -> bool {
    // an invite, or a plain link to a page, folder or file
    let kind_ok = if s.is_person() { s.invite } else { !s.path.is_empty() };
    if !kind_ok || s.to_remote.is_some() || s.claimed.is_some() || s.taken.is_some() {
        return false;
    }
    match st.session_kind(h) {
        Some(SessionKind::Owner) => false,
        Some(SessionKind::User(id)) => s.by.as_deref() != Some(id.as_str()) && st.users.lock().unwrap().find(&id).is_some(),
        _ => false,
    }
}

fn require_header_share(st: &AppState, h: &HeaderMap) -> ApiResult<Share> {
    st.header_share(h).unwrap_or_else(|| Err(ApiError::not_found("share not found")))
}

pub async fn share_info(State(st): St, headers: HeaderMap) -> ApiResult<Json<Value>> {
    if let Some(v) = used_link(&st, &headers) {
        return Ok(Json(v));
    }
    let s = require_header_share(&st, &headers)?;
    let locked = !st.share_unlocked(&headers, &s);
    if s.invite {
        // who it's from and what's on it (names only, once unlocked); never the name it was given
        let (from, signup) = {
            let u = st.users.lock().unwrap();
            // one switch for sign-up from invites; users' invites need users to be allowed to send them
            let on = u.signup && (s.by.is_none() || u.signup_user_links);
            (u.display_name(s.by.as_deref()), on && !locked)
        };
        let items: Vec<Value> = if locked { Vec::new() } else { Scope::for_share(&s).roots.iter().map(|r| json!({ "label": r.label, "is_dir": !r.file })).collect() };
        let me = st.session_kind(&headers);
        let signed_in = matches!(me, Some(SessionKind::Owner | SessionKind::User(_)));
        let mine = match &me {
            Some(SessionKind::Owner) => s.by.is_none(),
            Some(SessionKind::User(id)) => s.by.as_deref() == Some(id.as_str()),
            _ => false,
        };
        return Ok(Json(json!({
            "name": null, "kind": "invite", "from": from, "items": items, "locked": locked,
            "signup": signup && !signed_in, "signed_in": signed_in, "mine": mine,
            "claim": !locked && can_claim(&st, &headers, &s),
        })));
    }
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
            // the owner's links: `signup`; users' links: `signup_user_links`
            let on = if s.by.is_none() { u.signup } else { u.signup_user_links };
            (account, on && !account && !locked)
        };
        return Ok(Json(json!({ "name": null, "kind": "person", "items": items, "locked": locked, "account": account, "signup": signup })));
    }
    Ok(Json(json!({
        "name": s.label(),
        "kind": if s.is_dir { "dir" } else { "file" },
        "mime": if s.is_dir { None } else { Some(crate::files::mime_for(&s.path)) },
        "perm": s.perm,
        "locked": locked,
        "claim": !locked && can_claim(&st, &headers, &s),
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
    Ok(Json(blocking(move || tree_value(&st, &scope, all)).await?))
}

/// The tree of everything in `scope`, with locked folders marked (see `tree`).
pub(crate) fn tree_value(st: &AppState, scope: &Scope, all: bool) -> ApiResult<Value> {
    let nodes = tree_nodes(st, scope, all)?;
    let mut v = json!(nodes);
    mark_locks(scope, &mut v);
    Ok(v)
}

fn tree_nodes(st: &AppState, scope: &Scope, all: bool) -> ApiResult<Vec<notes::Node>> {
    if scope.is_virtual() {
        // Person share: the items themselves, a missing one left out.
        let mut out = Vec::new();
        for i in 0..scope.roots.len() {
            if let Ok(Some(n)) = root_node(st, scope, i, all) {
                out.push(n);
            }
        }
        return Ok(out);
    }
    let r = &scope.roots[0];
    if r.file {
        return Ok(root_node(st, scope, 0, all)?.into_iter().collect());
    }
    let abs = resolve(&st.root, &r.real)?;
    if !abs.is_dir() {
        return Err(ApiError::not_found("not found"));
    }
    let mut nodes = notes::tree(&abs, "", all)?;
    // The owner: what users shared with them, last, under `SHARED_ROOT`.
    if scope.is_owner() && scope.incoming().next().is_some() {
        let mut children = Vec::new();
        for i in (0..scope.roots.len()).filter(|&i| scope.roots[i].incoming) {
            if let Ok(Some(n)) = root_node(st, scope, i, all) {
                children.push(n);
            }
        }
        let name = shares::SHARED_ROOT.to_string();
        nodes.push(notes::Node { name: name.clone(), path: name, dir: true, kind: None, size: None, mime: None, children: Some(children), title: None });
    }
    Ok(nodes)
}


/// Password-locked folders in a tree: `lock: "locked"` (shown, its contents left out) or `"open"`.
fn mark_locks(scope: &Scope, v: &mut Value) {
    if scope.locked.is_empty() && scope.open.is_empty() {
        return;
    }
    let Some(nodes) = v.as_array_mut() else { return };
    for n in nodes {
        if n["dir"] != json!(true) {
            continue;
        }
        let state = n["path"].as_str().and_then(|p| scope.to_real_unlocked(p).ok()).and_then(|r| scope.lock_state(&r));
        if let Some(s) = state {
            n["lock"] = json!(s);
            if s == "locked" {
                n["children"] = json!([]);
                continue;
            }
        }
        if let Some(c) = n.get_mut("children") {
            mark_locks(scope, c);
        }
    }
}

/// Tree node of root `i` under its label (a legacy file link: under its name).
/// A folder root leaves out roots nested inside it, which are entries of their own.
fn root_node(st: &AppState, scope: &Scope, i: usize, all: bool) -> ApiResult<Option<notes::Node>> {
    let r = &scope.roots[i];
    let abs = resolve(&st.root, &r.real)?;
    let name = if r.label.is_empty() { basename(&r.real).to_string() } else { r.label.clone() };
    // The label, or `SHARED_ROOT/<label>` for the owner's incoming items.
    let path = if r.incoming { notes::join(shares::SHARED_ROOT, &name) } else { name.clone() };
    if !r.file {
        if !abs.is_dir() {
            // A user's own space shows empty until their first write creates it.
            return Ok(r.own.then(|| notes::Node { name: name.clone(), path, dir: true, kind: None, size: None, mime: None, children: Some(Vec::new()), title: None }));
        }
        let mut children = notes::tree(&abs, &path, all)?;
        let nested = scope.nested_in(i);
        if !nested.is_empty() {
            prune(&mut children, &r.real, &nested);
        }
        return Ok(Some(notes::Node { name, path, dir: true, kind: None, size: None, mime: None, children: Some(children), title: None }));
    }
    let Some(meta) = fs::metadata(&abs).ok().filter(|m| m.is_file()) else { return Ok(None) };
    if notes::is_md(&r.real) {
        return Ok(Some(notes::Node::note(name, path, all).titled(&abs)));
    }
    // A shared plain file; always described like `all=1`.
    let mime = crate::files::mime_for(&r.real);
    Ok(Some(notes::Node { name, path, dir: false, kind: Some("file"), size: Some(meta.len()), mime: Some(mime), children: None, title: None }))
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
        let now = crate::util::now_ms();
        if let Err(e) = history::before_write(&st.root, real, cur, content.as_bytes(), w, now, st.history_days) {
            eprintln!("history: snapshot of {real} failed: {e}");
        }
    }
    history::replace(&st.root, real, &abs, content.as_bytes())?;
    if let Err(e) = history::set_author(&st.root, real, w) {
        eprintln!("history: {real}: {e}");
    }
    // new @mentions notify, new reminders remember who set them
    crate::notify::on_write(st, real, cur.as_deref(), content, w);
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
    if scope.client_clean(&b.path)?.is_empty() {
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
    if scope.client_clean(&b.from)?.is_empty() {
        return Err(ApiError::forbidden("cannot move the root"));
    }
    if scope.client_clean(&b.to)?.is_empty() {
        return Err(ApiError::bad("invalid destination"));
    }
    // Items themselves stay put, and nothing moves to the virtual root.
    if scope.at_virtual_root(&b.from) || scope.at_virtual_root(&b.to) {
        return Err(ApiError::forbidden("not allowed"));
    }
    let from = scope.to_real(&b.from)?;
    let to = scope.to_real(&b.to)?;
    if !scope.can_manage_at(&from) || !scope.can_manage_at(&to) {
        return Err(ApiError::forbidden("not allowed"));
    }
    // Within one edit folder item, or from the account's own notes to one; what others share stays with them.
    if !scope.same_root(&from, &to) {
        if !scope.root_of(&from).is_some_and(|r| r.own || r.vault) {
            return Err(ApiError::forbidden("not allowed"));
        }
        let w = Writer::from_scope(&scope);
        blocking(move || hand_over(&st, &from, &to, &w)).await?;
        return Ok(Json(json!({ "ok": true, "updated": [], "updated_count": 0, "handed_over": true })));
    }
    let updated = blocking(move || move_real(&st, &from, &to)).await?;
    // Every rewritten note counts; only the ones inside the caller's scope are named.
    let visible: Vec<String> = updated.iter().filter(|p| !scope.hidden(p)).filter_map(|p| scope.to_client(p)).collect();
    Ok(Json(json!({ "ok": true, "updated": visible, "updated_count": updated.len() })))
}

/// Move `from`, a file or folder of the account's own, to `to` in a folder someone else shares: a copy
/// goes there, and the original, with its private history and comments, goes to the account's trash.
pub(crate) fn hand_over(st: &AppState, from: &str, to: &str, w: &Writer) -> ApiResult<()> {
    let _w = st.write_lock.lock().unwrap();
    let (af, at) = (resolve(&st.root, from)?, resolve(&st.root, to)?);
    let meta = fs::symlink_metadata(&af).map_err(|_| ApiError::not_found("not found"))?;
    if !meta.is_dir() && notes::is_md(from) && !notes::is_md(to) {
        return Err(ApiError::bad("notes must end in .md"));
    }
    if fs::symlink_metadata(&at).is_ok() {
        return Err(ApiError::conflict("exists"));
    }
    let Some(dir) = at.parent().filter(|p| p.is_dir()) else {
        return Err(ApiError::not_found("folder not found"));
    };
    if st.locks.all(st).iter().any(|l| notes::is_at_or_under(&l.path, from)) {
        return Err(ApiError::bad("A password-locked folder can't move to a shared one. Remove its password first."));
    }
    let tmp = dir.join(format!(".burrow-move-{}", auth::random_hex(8)));
    let mut files = Vec::new();
    if let Err(e) = copy_tree(&af, &tmp, "", &mut files).and_then(|_| Ok(fs::rename(&tmp, &at)?)) {
        let _ = if meta.is_dir() { fs::remove_dir_all(&tmp) } else { fs::remove_file(&tmp) };
        return Err(e);
    }
    // a base names its folder as its space's owner sees it
    let seen = |p: &str| match crate::users::space_owner(p) {
        Some(id) => p.strip_prefix(&format!("{}/", crate::users::space_of(id))).unwrap_or(p).to_string(),
        None => p.to_string(),
    };
    for rel in &files {
        let (real, abs) = if rel.is_empty() { (to.to_string(), at.clone()) } else { (format!("{to}/{rel}"), at.join(rel)) };
        if notes::is_md(&real) {
            let _ = history::set_author(&st.root, &real, w);
        } else if real.ends_with(".base")
            && let Ok(text) = fs::read_to_string(&abs)
            && let Some(new) = crate::links::rewrite_base_folders(&text, &seen(from), &seen(to))
        {
            notes::atomic_write(&abs, new.as_bytes())?;
        }
    }
    trash_real(st, from, &w.by)?;
    Ok(())
}

/// Copy `from` to `to`, hidden files left out; `files` gets each file's path under `from`.
fn copy_tree(from: &std::path::Path, to: &std::path::Path, rel: &str, files: &mut Vec<String>) -> ApiResult<()> {
    let meta = fs::symlink_metadata(from)?;
    if meta.is_dir() {
        fs::create_dir(to)?;
        for e in fs::read_dir(from)? {
            let name = e?.file_name();
            let Some(n) = name.to_str().filter(|n| !n.starts_with('.')) else { continue };
            copy_tree(&from.join(n), &to.join(n), &if rel.is_empty() { n.to_string() } else { format!("{rel}/{n}") }, files)?;
        }
        return Ok(());
    }
    if !meta.is_file() {
        return Err(ApiError::bad("Links to other files can't move to a shared folder."));
    }
    fs::copy(from, to)?;
    if let Ok(t) = meta.modified() {
        let _ = fs::File::options().write(true).open(to).and_then(|f| f.set_modified(t));
    }
    files.push(rel.to_string());
    Ok(())
}

/// Whether the move `from` → `to` went into a shared folder it wasn't in (not one inside what moved).
fn newly_shared(st: &AppState, from: &str, to: &str) -> bool {
    let into = |p: &str| p != to && notes::is_at_or_under(to, p) && !notes::is_at_or_under(from, p);
    st.shares.lock().unwrap().iter().any(|s| s.items.iter().any(|i| into(&i.path)) || (s.is_dir && into(&s.path)))
        || st.grants.lock().unwrap().iter().any(|g| g.items.iter().any(|i| into(&i.path)))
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
    update_grants(st, |v| shares::rewrite_moved_grants(v, from, to))?;
    crate::locks::after_move(st, from, to);
    let spaces: Vec<String> = st.users.lock().unwrap().users.iter().map(|u| crate::users::space_of(&u.id)).collect();
    let updated = crate::links::after_move(&st.root, from, to, &spaces);
    history::moved(&st.root, from, to);
    let newly = newly_shared(st, from, to);
    if newly {
        history::newly_shared(&st.root, to, crate::util::now_ms());
    }
    if meta.is_dir() {
        crate::trash::after_move(st, from, to, newly);
    }
    Ok(updated)
}

#[derive(Deserialize)]
pub struct HeadingRenamed {
    path: String,
    from: String,
    to: String,
    /// Notes open in the editor: they follow there (and would conflict if rewritten here).
    #[serde(default)]
    skip: Vec<String>,
}

/// A heading of a note was renamed: links to it (`[[Plan#Who to call]]`, synced
/// sections `![[Plan#Who to call]]`) follow in the notes the caller may edit.
pub async fn heading_renamed(State(st): St, headers: HeaderMap, J(b): J<HeadingRenamed>) -> ApiResult<Json<Value>> {
    let scope = st.scope(&headers)?;
    if !scope.any_edit() {
        return Err(ApiError::forbidden("read only"));
    }
    let real = note_real(&scope, &b.path)?;
    if !scope.can_edit_at(&real) {
        return Err(ApiError::forbidden("read only"));
    }
    let clean = |s: &str| s.chars().map(|c| if matches!(c, '[' | ']' | '#' | '|' | '^' | '\\' | '\n' | '\r') { ' ' } else { c }).collect::<String>().split_whitespace().collect::<Vec<_>>().join(" ");
    let (from, to) = (clean(&b.from), clean(&b.to));
    if from.is_empty() || to.is_empty() || from.len() > 500 || to.len() > 500 {
        return Err(ApiError::bad("invalid heading"));
    }
    let skip: Vec<String> = b.skip.iter().take(16).filter_map(|p| note_real(&scope, p).ok()).collect();
    let spaces: Vec<String> = st.users.lock().unwrap().users.iter().map(|u| crate::users::space_of(&u.id)).collect();
    let sc = scope.clone();
    let updated = blocking(move || {
        let _w = st.write_lock.lock().unwrap();
        Ok(crate::links::after_heading_rename(&st.root, &real, &from, &to, &spaces, &skip, &|p| sc.can_edit_at(p)))
    })
    .await?;
    let visible: Vec<String> = updated.iter().filter(|p| !scope.hidden(p)).filter_map(|p| scope.to_client(p)).collect();
    Ok(Json(json!({ "ok": true, "updated": visible })))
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
    if scope.client_clean(&b.path)?.is_empty() {
        return Err(ApiError::forbidden("cannot delete the root"));
    }
    if scope.at_virtual_root(&b.path) {
        return Err(ApiError::forbidden("not allowed"));
    }
    let real = scope.to_real(&b.path)?;
    if !scope.can_manage_at(&real) {
        return Err(ApiError::forbidden("not allowed"));
    }
    // a folder still locked inside it would lose its password in the trash
    if let Some(l) = scope.locked.iter().find(|l| notes::is_at_or_under(l, &real)) {
        return Err(ApiError::new(axum::http::StatusCode::LOCKED, format!("locked:{}", scope.to_client(l).unwrap_or_default())));
    }
    let by = Writer::from_scope(&scope).by;
    blocking(move || {
        // an empty folder or database has nothing worth keeping in the trash: it just goes
        let abs = resolve(&st.root, &real)?;
        if abs.is_dir() && std::fs::read_dir(&abs).is_ok_and(|mut d| d.next().is_none()) {
            let _w = st.write_lock.lock().unwrap();
            std::fs::remove_dir(&abs)?;
            update_shares(&st, |v| shares::drop_under(v, &real))?;
            update_grants(&st, |v| shares::drop_under_grants(v, &real))?;
            crate::locks::after_delete(&st, &real);
            return Ok(());
        }
        let gone = delete_real(&st, &real, &by)?;
        if notes::is_empty_database(&gone, &real) {
            crate::trash::erase(&gone)?;
        }
        Ok(())
    })
    .await?;
    Ok(ok())
}

/// Move real path (any file or folder) into the trash, with a record of where
/// it came from and who deleted it (`by`, a `Writer::by`); returns its trash entry.
pub(crate) fn delete_real(st: &AppState, real: &str, by: &str) -> ApiResult<std::path::PathBuf> {
    let _w = st.write_lock.lock().unwrap();
    trash_real(st, real, by)
}

/// `delete_real`, with the write lock held.
fn trash_real(st: &AppState, real: &str, by: &str) -> ApiResult<std::path::PathBuf> {
    let abs = resolve(&st.root, real)?;
    // A user's private deletes go to their own trash, never the owner's.
    let trash = match crate::users::space_owner(real) {
        Some(id) => crate::trash::user_trash(st, id),
        None => st.trash.clone(),
    };
    let private = st.locks.all(st).iter().any(|l| notes::is_at_or_under(&l.path, real) || notes::is_at_or_under(real, &l.path));
    let dest = crate::trash::move_in(&trash, real, &abs, by, private)?;
    history::trashed(&st.root, real, &dest);
    update_shares(st, |v| shares::drop_under(v, real))?;
    crate::locks::after_delete(st, real);
    update_grants(st, |v| shares::drop_under_grants(v, real))?;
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
