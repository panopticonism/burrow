//! Password-locked folders.
//!
//! A folder's owner (the owner for the vault, a user for their own space) can put a password on it.
//! Until this browser unlocks it, nothing inside is served to anyone, the owner included: the folder
//! shows in the tree without its contents, its pages and files answer 423, and searches, tables and
//! exports leave them out. Files on disk stay plain markdown (Obsidian and Syncthing are unaffected).
//!
//! `.burrow/locks.json` holds `[{path, pw, by}]` (real paths, PBKDF2 hashes, the namespace owner: None
//! for the owner, else a user id). Unlocks live in memory, per browser (`burrow_unlock` cookie), each
//! for 15 minutes after the last use of something inside (or until Lock now, or the browser closes).

use std::collections::HashMap;
use std::fs;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use axum::Json;
use axum::extract::State;
use axum::http::{HeaderMap, HeaderValue, header};
use axum::response::{IntoResponse, Response};
use serde::{Deserialize, Serialize};
use serde_json::json;

use crate::AppState;
use crate::api::blocking;
use crate::error::{ApiError, ApiResult, J};
use crate::notes::{self, is_at_or_under};
use crate::shares::Scope;
use crate::users::{ClientIp, PwHash};

pub const COOKIE: &str = "burrow_unlock";
/// An unlocked folder locks again this long after the last use of something inside it.
pub const IDLE_MS: u64 = 15 * 60 * 1000;

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct Lock {
    pub path: String,
    pub pw: PwHash,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub by: Option<String>,
}

/// An unlocked folder for one browser: its real path and when it locks again (unix ms), bumped on use.
pub type Open = (String, Arc<AtomicU64>);

#[derive(Default)]
pub struct Locks {
    list: Mutex<Option<Vec<Lock>>>,
    open: Mutex<HashMap<String, Vec<Open>>>,
    pub limiter: Option<crate::users::Limiter>,
}

pub fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

fn file(st: &AppState) -> std::path::PathBuf {
    st.root.join(".burrow").join("locks.json")
}

impl Locks {
    /// `limiter`: wrong passwords allowed per client and folder.
    pub fn new(limiter: crate::users::Limiter) -> Self {
        Self { limiter: Some(limiter), ..Default::default() }
    }

    /// The locks, read from disk the first time.
    pub fn all(&self, st: &AppState) -> Vec<Lock> {
        let mut g = self.list.lock().unwrap();
        g.get_or_insert_with(|| fs::read(file(st)).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()).clone()
    }

    fn save(&self, st: &AppState, v: Vec<Lock>) -> ApiResult<()> {
        let dir = st.root.join(".burrow");
        fs::create_dir_all(&dir)?;
        notes::atomic_write(&file(st), &serde_json::to_vec_pretty(&v).unwrap_or_default())?;
        *self.list.lock().unwrap() = Some(v);
        Ok(())
    }

    /// Change the locks (`f` returns whether anything changed); saved when it did.
    pub fn update(&self, st: &AppState, f: impl FnOnce(&mut Vec<Lock>) -> bool) -> ApiResult<()> {
        let mut v = self.all(st);
        if f(&mut v) {
            self.save(st, v)?;
        }
        Ok(())
    }

    /// For a request: the folders still locked to it, and those it has open (expired ones dropped).
    pub fn split(&self, st: &AppState, h: &HeaderMap) -> (Vec<String>, Vec<Open>) {
        let all = self.all(st);
        if all.is_empty() {
            return (Vec::new(), Vec::new());
        }
        let now = now_ms();
        let mut open = Vec::new();
        if let Some(id) = cookie(h) {
            let mut m = self.open.lock().unwrap();
            if let Some(v) = m.get_mut(&id) {
                v.retain(|(p, t)| t.load(Ordering::Relaxed) > now && all.iter().any(|l| &l.path == p));
                open = v.clone();
                if v.is_empty() {
                    m.remove(&id);
                }
            }
        }
        let locked = all.into_iter().map(|l| l.path).filter(|p| !open.iter().any(|(o, _)| o == p)).collect();
        (locked, open)
    }

    fn unlock(&self, id: &str, path: &str) {
        let mut m = self.open.lock().unwrap();
        if m.len() > 4096 {
            let now = now_ms();
            m.retain(|_, v| v.iter().any(|(_, t)| t.load(Ordering::Relaxed) > now));
        }
        let v = m.entry(id.to_string()).or_default();
        v.retain(|(p, _)| p != path);
        v.push((path.to_string(), Arc::new(AtomicU64::new(now_ms() + IDLE_MS))));
    }

    fn relock(&self, id: &str, path: Option<&str>) {
        let mut m = self.open.lock().unwrap();
        match path {
            Some(p) => {
                if let Some(v) = m.get_mut(id) {
                    v.retain(|(o, _)| o != p);
                }
            }
            None => {
                m.remove(id);
            }
        }
    }
}

fn cookie(h: &HeaderMap) -> Option<String> {
    crate::auth::cookie_get(h, COOKIE).filter(|v| v.len() == 32 && v.bytes().all(|b| b.is_ascii_hexdigit())).map(str::to_string)
}

/// Locks follow their folder when it moves; a deleted folder's lock goes with it.
pub fn after_move(st: &AppState, from: &str, to: &str) {
    let _ = st.locks.update(st, |v| {
        let mut changed = false;
        for l in v.iter_mut() {
            if let Some(p) = crate::links::remap(&l.path, from, to) {
                l.path = p;
                changed = true;
            }
        }
        changed
    });
}
pub fn after_delete(st: &AppState, path: &str) {
    let _ = st.locks.update(st, |v| {
        let n = v.len();
        v.retain(|l| !is_at_or_under(&l.path, path));
        v.len() != n
    });
}

// ---------- endpoints ----------

#[derive(Deserialize)]
pub struct LockBody {
    path: String,
    /// The new password; empty or absent removes the lock (with `old`).
    #[serde(default)]
    password: Option<String>,
    /// The current password, to change or remove an existing lock.
    #[serde(default)]
    old: Option<String>,
}

const MIN_PW: usize = 4;

/// The folder at client `path`, its real path, if the caller may lock it: their own namespace, a folder
/// they can manage, not a share link.
fn own_folder(st: &AppState, scope: &Scope, path: &str) -> ApiResult<String> {
    if scope.token.is_some() {
        return Err(ApiError::forbidden("not allowed"));
    }
    let real = scope.to_real_unlocked(path)?;
    if real.is_empty() || !scope.can_manage_at(&real) || !st.root.join(&real).is_dir() {
        return Err(ApiError::forbidden("only folders you own can have a password"));
    }
    let own = match &scope.user {
        Some(id) => crate::users::space_owner(&real) == Some(id.as_str()),
        None => crate::users::space_owner(&real).is_none() && !real.starts_with(".burrow"),
    };
    if !own {
        return Err(ApiError::forbidden("only folders you own can have a password"));
    }
    Ok(real)
}

fn check(st: &AppState, ip: &ClientIp, key: &str, lock: &Lock, pw: &str) -> ApiResult<()> {
    let k = format!("{}|lock|{key}", ip.0);
    let now = now_ms() / 1000;
    let lim = st.locks.limiter.as_ref().unwrap_or(&st.limiter);
    if lim.blocked(&k, now) {
        return Err(crate::users::too_many());
    }
    if !lock.pw.verify(pw) {
        lim.fail(&k, now);
        return Err(ApiError::forbidden("wrong password"));
    }
    Ok(())
}

/// `POST /api/lock {path, password, old?}`: put a password on a folder, change it (`old` = the current
/// one), or remove it (`old`, no `password`).
pub async fn set_lock(State(st): State<Arc<AppState>>, ip: ClientIp, headers: HeaderMap, J(b): J<LockBody>) -> ApiResult<Json<serde_json::Value>> {
    let scope = st.scope(&headers)?;
    let real = own_folder(&st, &scope, &b.path)?;
    let pw = b.password.unwrap_or_default();
    if !pw.is_empty() && pw.chars().count() < MIN_PW {
        return Err(ApiError::bad(format!("use at least {MIN_PW} characters")));
    }
    let existing = st.locks.all(&st).into_iter().find(|l| l.path == real);
    if let Some(l) = &existing {
        check(&st, &ip, &real, l, b.old.as_deref().unwrap_or(""))?;
    } else if pw.is_empty() {
        return Ok(Json(json!({ "locked": false })));
    }
    // a lock inside a locked folder, or around one, would be confusing: one per branch
    if existing.is_none() && st.locks.all(&st).iter().any(|l| is_at_or_under(&real, &l.path) || is_at_or_under(&l.path, &real)) {
        return Err(ApiError::conflict("a folder above or inside this one already has a password"));
    }
    let by = scope.user.clone();
    let hash = (!pw.is_empty()).then(|| PwHash::new(&pw));
    let st2 = st.clone();
    let r2 = real.clone();
    blocking(move || {
        st2.locks.update(&st2, |v| {
            v.retain(|l| l.path != r2);
            if let Some(pw) = hash {
                v.push(Lock { path: r2.clone(), pw, by });
            }
            true
        })
    })
    .await?;
    // setting it leaves this browser's own view open (for the usual 15 minutes); removing just removes
    if let Some(id) = cookie(&headers) {
        st.locks.relock(&id, Some(&real));
    }
    Ok(Json(json!({ "locked": !pw.is_empty() })))
}

#[derive(Deserialize)]
pub struct UnlockBody {
    path: String,
    password: String,
}

/// `POST /api/unlock {path, password}`: open a locked folder for this browser.
pub async fn unlock(State(st): State<Arc<AppState>>, ip: ClientIp, headers: HeaderMap, J(b): J<UnlockBody>) -> ApiResult<Response> {
    let scope = st.scope(&headers)?;
    let real = scope.to_real_unlocked(&b.path)?;
    let lock = st.locks.all(&st).into_iter().find(|l| l.path == real).ok_or_else(|| ApiError::not_found("not locked"))?;
    check(&st, &ip, &real, &lock, &b.password)?;
    let (id, fresh) = match cookie(&headers) {
        Some(id) => (id, false),
        None => (crate::auth::random_hex(16), true),
    };
    st.locks.unlock(&id, &real);
    let mut res = Json(json!({ "ok": true })).into_response();
    if fresh {
        let secure = if st.secure { "; Secure" } else { "" };
        if let Ok(v) = HeaderValue::from_str(&format!("{COOKIE}={id}; Path=/; HttpOnly; SameSite=Strict{secure}")) {
            res.headers_mut().insert(header::SET_COOKIE, v);
        }
    }
    Ok(res)
}

#[derive(Deserialize)]
pub struct TouchBody {
    path: String,
}

/// `POST /api/lock/touch {path}`: a page inside an open folder is on screen; keeps it open another
/// 15 minutes (423 if it has locked meanwhile).
pub async fn touch(State(st): State<Arc<AppState>>, headers: HeaderMap, J(b): J<TouchBody>) -> ApiResult<Json<serde_json::Value>> {
    st.scope(&headers)?.to_real(&b.path)?;
    Ok(Json(json!({ "ok": true })))
}

#[derive(Deserialize)]
pub struct RelockBody {
    #[serde(default)]
    path: Option<String>,
}

/// `POST /api/relock {path?}`: Lock now, one folder or all of this browser's.
pub async fn relock(State(st): State<Arc<AppState>>, headers: HeaderMap, J(b): J<RelockBody>) -> ApiResult<Json<serde_json::Value>> {
    let scope = st.scope(&headers)?;
    if let Some(id) = cookie(&headers) {
        let real = match b.path.as_deref() {
            Some(p) => Some(scope.to_real_unlocked(p)?),
            None => None,
        };
        st.locks.relock(&id, real.as_deref());
    }
    Ok(Json(json!({ "ok": true })))
}
