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
use crate::auth::{self, SESSION_COOKIE, SESSION_SECS, SessionKind};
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

// ---------- owner auth ----------

#[derive(Deserialize)]
pub struct PasswordBody {
    password: String,
}

pub async fn login(State(st): St, J(b): J<PasswordBody>) -> ApiResult<Response> {
    let _g = st.auth_lock.lock().await;
    if auth::ct_eq(&auth::digest(&b.password), &st.pw_digest) {
        let token = st.new_session(SessionKind::Owner);
        let cookie = auth::make_cookie(SESSION_COOKIE, &token, st.secure, SESSION_SECS);
        Ok(([(SET_COOKIE, cookie)], ok()).into_response())
    } else {
        tokio::time::sleep(Duration::from_secs(1)).await;
        Err(ApiError::unauthorized("wrong password"))
    }
}

pub async fn logout(State(st): St, headers: HeaderMap) -> Response {
    if let Some(t) = auth::cookie_get(&headers, SESSION_COOKIE) {
        st.end_session(t);
    }
    let cookie = auth::make_cookie(SESSION_COOKIE, "", st.secure, 0);
    ([(SET_COOKIE, cookie)], ok()).into_response()
}

pub async fn me(State(st): St, headers: HeaderMap) -> Json<Value> {
    Json(json!({ "owner": st.is_owner(&headers) }))
}

// ---------- share management (owner) ----------

pub async fn list_shares(State(st): St, headers: HeaderMap) -> ApiResult<Json<Value>> {
    st.require_owner(&headers)?;
    let t = auth::now();
    let out: Vec<_> = st.shares.lock().unwrap().iter().filter(|s| !s.expired(t)).map(Share::out).collect();
    Ok(Json(json!(out)))
}

#[derive(Deserialize)]
pub struct NewShare {
    path: String,
    perm: Perm,
    #[serde(default)]
    expires_at: Option<u64>,
    #[serde(default)]
    password: Option<String>,
}

pub async fn create_share(State(st): St, headers: HeaderMap, J(b): J<NewShare>) -> ApiResult<Json<Value>> {
    st.require_owner(&headers)?;
    let path = clean(&b.path)?;
    let created_at = auth::now();
    if b.expires_at.is_some_and(|e| e <= created_at) {
        return Err(ApiError::bad("expiry is in the past"));
    }
    let st2 = st.clone();
    let share = blocking(move || {
        let abs = resolve(&st2.root, &path)?;
        let meta = fs::metadata(&abs).map_err(|_| ApiError::not_found("not found"))?;
        let is_dir = meta.is_dir();
        if !is_dir && !meta.is_file() {
            return Err(ApiError::bad("only folders and files can be shared"));
        }
        // Plain files (images, PDFs…) can only be shared read-only.
        let perm = if is_dir || notes::is_md(&path) { b.perm } else { Perm::Read };
        let password = b.password.filter(|p| !p.is_empty()).map(|p| auth::new_share_password(&p));
        let share = Share {
            token: auth::new_token(),
            path,
            is_dir,
            perm,
            expires_at: b.expires_at,
            password,
            created_at,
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
    Ok(Json(json!({
        "name": s.name(),
        "kind": if s.is_dir { "dir" } else { "file" },
        "mime": if s.is_dir { None } else { Some(crate::files::mime_for(&s.path)) },
        "perm": s.perm,
        "locked": !st.share_unlocked(&headers, &s),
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
        let abs = resolve(&st.root, &scope.base)?;
        if scope.file {
            let meta = fs::metadata(&abs).ok().filter(|m| m.is_file());
            if let Some(meta) = meta {
                let name = basename(&scope.base).to_string();
                if notes::is_md(&name) {
                    return Ok(vec![notes::Node::note(name.clone(), name, all)]);
                }
                // A shared plain file; always described like `all=1`.
                let mime = crate::files::mime_for(&name);
                return Ok(vec![notes::Node {
                    name: name.clone(),
                    path: name,
                    dir: false,
                    kind: Some("file"),
                    size: Some(meta.len()),
                    mime: Some(mime),
                    children: None,
                }]);
            }
            return Ok(Vec::new());
        }
        if !abs.is_dir() {
            return Err(ApiError::not_found("not found"));
        }
        Ok(notes::tree(&abs, "", all)?)
    })
    .await?;
    Ok(Json(json!(nodes)))
}

#[derive(Deserialize)]
pub struct PathQuery {
    path: String,
}

pub(crate) fn note_real(scope: &Scope, client: &str) -> ApiResult<String> {
    let real = scope.to_real(client)?;
    if !real.ends_with(".md") {
        // A shared plain file has no notes.
        if scope.file {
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
    if !scope.can_edit {
        return Err(ApiError::forbidden("read only"));
    }
    let real = note_real(&scope, &b.path)?;
    let w = crate::history::Writer::from_scope(&scope);
    let v = blocking(move || write_versioned(&st, &real, &b.content, b.version.as_deref(), &w)).await?;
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
    if !scope.can_manage {
        return Err(ApiError::forbidden("not allowed"));
    }
    if clean(&b.path)?.is_empty() {
        return Err(ApiError::bad("invalid path"));
    }
    let real = scope.to_real(&b.path)?;
    if md && !real.ends_with(".md") {
        return Err(ApiError::bad("notes must end in .md"));
    }
    let created = blocking(move || {
        let _w = st.write_lock.lock().unwrap();
        let parent_abs = resolve(&st.root, parent(&real))?;
        if !parent_abs.is_dir() {
            return Err(ApiError::not_found("folder not found"));
        }
        let max = if b.unique { 1000 } else { 1 };
        for n in 1..=max {
            let cand = notes::numbered(&real, n, md);
            if clean(&cand).is_err() {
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
    if !scope.can_manage {
        return Err(ApiError::forbidden("not allowed"));
    }
    if clean(&b.from)?.is_empty() {
        return Err(ApiError::forbidden("cannot move the root"));
    }
    if clean(&b.to)?.is_empty() {
        return Err(ApiError::bad("invalid destination"));
    }
    let from = scope.to_real(&b.from)?;
    let to = scope.to_real(&b.to)?;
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
    let updated = crate::links::after_move(&st.root, from, to);
    history::moved(&st.root, from, to);
    Ok(updated)
}

#[derive(Deserialize)]
pub struct PathBody {
    path: String,
}

pub async fn delete_item(State(st): St, headers: HeaderMap, J(b): J<PathBody>) -> ApiResult<Json<Value>> {
    let scope = st.scope(&headers)?;
    if !scope.can_manage {
        return Err(ApiError::forbidden("not allowed"));
    }
    if clean(&b.path)?.is_empty() {
        return Err(ApiError::forbidden("cannot delete the root"));
    }
    let real = scope.to_real(&b.path)?;
    blocking(move || delete_real(&st, &real).map(drop)).await?;
    Ok(ok())
}

/// Move real path (any file or folder) into the trash; returns its trash path.
pub(crate) fn delete_real(st: &AppState, real: &str) -> ApiResult<std::path::PathBuf> {
    let _w = st.write_lock.lock().unwrap();
    let abs = resolve(&st.root, real)?;
    fs::symlink_metadata(&abs).map_err(|_| ApiError::not_found("not found"))?;
    fs::create_dir_all(&st.trash)?;
    let stamp = auth::now();
    let name = basename(real);
    let mut dest = st.trash.join(format!("{stamp}-{name}"));
    let mut n = 2;
    // The history goes to `<dest>.history`, so that name must be free too.
    while fs::symlink_metadata(&dest).is_ok() || fs::symlink_metadata(history::trash_sibling(&dest)).is_ok() {
        dest = st.trash.join(format!("{stamp}-{n}-{name}"));
        n += 1;
    }
    fs::rename(&abs, &dest)?;
    history::trashed(&st.root, real, &dest);
    update_shares(st, |v| shares::drop_under(v, real))?;
    Ok(dest)
}

#[derive(Deserialize)]
pub struct SearchQuery {
    #[serde(default)]
    q: String,
}

pub async fn search(State(st): St, headers: HeaderMap, Q(q): Q<SearchQuery>) -> ApiResult<Json<Value>> {
    let scope = st.scope(&headers)?;
    if q.q.len() > 512 {
        return Err(ApiError::bad("query too long"));
    }
    let hits = blocking(move || {
        let abs = resolve(&st.root, &scope.base)?;
        let mut files = Vec::new();
        if scope.file {
            if abs.is_file() && notes::is_md(&scope.base) {
                files.push((basename(&scope.base).to_string(), abs));
            }
        } else if abs.is_dir() {
            notes::md_files(&abs, "", &mut files);
        }
        Ok(notes::search(&files, &q.q, 50))
    })
    .await?;
    Ok(Json(json!(hits)))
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
        let t = delete_real(&st, "A/img/pic.png").unwrap();
        assert!(!d.join("A/img/pic.png").exists());
        assert!(t.starts_with(&st.trash) && fs::read(&t).unwrap() == b"\x89PNG");
        fs::write(d.join("A/img/again.png"), "x").unwrap();
        let t = delete_real(&st, "A").unwrap();
        assert!(!d.join("A").exists());
        assert!(t.join("img/again.png").is_file() && t.join("Books.base").is_file());
        assert_eq!(delete_real(&st, "A/missing.png").unwrap_err().status, 404);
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
