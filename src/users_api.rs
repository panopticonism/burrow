//! Accounts API: login and logout, the caller's profile (`/api/me`), sign-up
//! from a person link, user management and settings (owner only).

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
use crate::api::blocking;
use crate::auth::{self, SESSION_COOKIE, SESSION_SECS, SHARE_HEADER, SessionKind};
use crate::error::{ApiError, ApiResult, J};
use crate::notes::resolve;
use crate::shares::{self, Perm, Share};
use crate::users::{self, ClientIp, MY_NOTES, PwHash, User, Users};

type St = State<Arc<AppState>>;

const ENV_PASSWORD: &str = "The owner password is set by BURROW_PASSWORD in your docker-compose / .env. Change it there.";

fn ok() -> Json<Value> {
    Json(json!({ "ok": true }))
}

/// Validate and apply a change to the users file; memory is updated only once it is saved.
fn try_update_users<T>(st: &AppState, f: impl FnOnce(&mut Users) -> ApiResult<T>) -> ApiResult<T> {
    let mut guard = st.users.lock().unwrap();
    let mut next = guard.clone();
    let out = f(&mut next)?;
    users::save(&st.users_file, &next)?;
    *guard = next;
    Ok(out)
}

fn owner_pw_ok(st: &AppState, password: &str) -> bool {
    let want = *st.pw_digest.lock().unwrap();
    auth::ct_eq(&auth::digest(password), &want)
}

/// Sign-ups: every attempt counts, per client.
fn throttle_signup(st: &AppState, ip: &ClientIp) -> ApiResult<()> {
    if st.limiter.allow(&format!("{}|signup", ip.0), auth::now()) { Ok(()) } else { Err(users::too_many()) }
}

/// Password checks: only failures count, per client and account, so other
/// people's (or other accounts') failures never block a login.
fn pw_blocked(st: &AppState, key: &str) -> ApiResult<()> {
    if st.limiter.blocked(key, auth::now()) { Err(users::too_many()) } else { Ok(()) }
}

const OWNER_ACCOUNT: &str = "@owner";

fn session_cookie(st: &AppState, kind: SessionKind) -> String {
    let token = st.new_session(kind);
    auth::make_cookie(SESSION_COOKIE, &token, st.secure, SESSION_SECS)
}

/// Display name of a new or renamed account: trimmed, 1–60 characters.
fn clean_name(raw: &str) -> ApiResult<String> {
    shares::clean_name(raw)
}

// ---------- login ----------

#[derive(Deserialize)]
pub struct LoginBody {
    #[serde(default)]
    username: Option<String>,
    password: String,
}

/// `POST /api/login {username?, password}`: an empty username (or the
/// owner's username) is the owner; otherwise a user.
pub async fn login(State(st): St, ip: ClientIp, J(b): J<LoginBody>) -> ApiResult<Response> {
    let uname = b.username.as_deref().unwrap_or("").trim().to_ascii_lowercase();
    let (owner_un, user) = {
        let u = st.users.lock().unwrap();
        (u.owner.username.clone(), if uname.is_empty() { None } else { u.by_username(&uname).cloned() })
    };
    let is_owner = uname.is_empty() || owner_un.as_deref() == Some(uname.as_str());
    let key = users::pw_key(&ip, if is_owner { OWNER_ACCOUNT } else { &uname });
    pw_blocked(&st, &key)?;
    let _g = st.auth_lock.lock().await;
    let kind = if is_owner {
        owner_pw_ok(&st, &b.password).then_some(SessionKind::Owner)
    } else {
        let pw = b.password;
        blocking(move || {
            Ok(match user {
                Some(u) => u.pw.verify(&pw).then_some(SessionKind::User(u.id)),
                None => {
                    users::dummy_verify(&pw);
                    None
                }
            })
        })
        .await?
    };
    match kind {
        Some(k) => Ok(([(SET_COOKIE, session_cookie(&st, k))], ok()).into_response()),
        None => {
            st.limiter.fail(&key, auth::now());
            tokio::time::sleep(Duration::from_secs(1)).await;
            Err(ApiError::unauthorized(if uname.is_empty() { "wrong password" } else { "wrong username or password" }))
        }
    }
}

pub async fn logout(State(st): St, headers: HeaderMap) -> Response {
    if let Some(t) = auth::cookie_get(&headers, SESSION_COOKIE) {
        st.end_session(t);
    }
    let cookie = auth::make_cookie(SESSION_COOKIE, "", st.secure, 0);
    ([(SET_COOKIE, cookie)], ok()).into_response()
}

// ---------- me ----------

fn user_json(st: &AppState, u: &User) -> Value {
    let items: Vec<Value> = st
        .user_scope(u)
        .map(|s| s.roots.iter().map(|r| json!({ "label": r.label, "is_dir": !r.file, "perm": if r.edit { Perm::Edit } else { Perm::Read }, "own": r.own, "from": r.from })).collect())
        .unwrap_or_default();
    let invites = st.users.lock().unwrap().signup_user_links;
    json!({ "kind": "user", "owner": false, "name": u.name, "username": u.username, "space": MY_NOTES, "items": items, "invites": invites })
}

fn me_json(st: &AppState, h: &HeaderMap) -> Value {
    // nothing about the owner's account (not even whether a username is set) to anyone but the owner
    let owner = st.users.lock().unwrap().owner.clone();
    if let Some(Ok(_)) = st.header_share(h) {
        return json!({ "kind": "share", "owner": st.is_owner(h), "name": null, "username": null });
    }
    match st.session_kind(h) {
        Some(SessionKind::Owner) => {
            // What users shared with the owner, under `SHARED_ROOT`.
            let scope = st.owner_scope();
            let items: Vec<Value> = scope
                .incoming()
                .map(|r| json!({ "label": r.label, "is_dir": !r.file, "perm": if r.edit { Perm::Edit } else { Perm::Read }, "own": false, "from": r.from, "path": scope.to_client(&r.real) }))
                .collect();
            json!({ "kind": "owner", "owner": true, "name": owner.name, "username": owner.username, "shared_root": shares::SHARED_ROOT, "items": items, "invites": true })
        }
        Some(SessionKind::User(id)) => {
            let u = st.users.lock().unwrap().find(&id).cloned();
            match u {
                Some(u) => user_json(st, &u),
                None => json!({ "kind": null, "owner": false }),
            }
        }
        _ => json!({ "kind": null, "owner": false }),
    }
}

/// `GET /api/me`: who is asking.
pub async fn me(State(st): St, headers: HeaderMap) -> Json<Value> {
    Json(me_json(&st, &headers))
}

#[derive(Deserialize)]
pub struct MeBody {
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    username: Option<String>,
    #[serde(default)]
    password: Option<String>,
    #[serde(default)]
    current_password: Option<String>,
}

/// `POST /api/me`: the caller's own profile. A new username or password needs `current_password`.
pub async fn update_me(State(st): St, ip: ClientIp, headers: HeaderMap, J(b): J<MeBody>) -> ApiResult<Json<Value>> {
    if headers.contains_key(SHARE_HEADER) {
        return Err(ApiError::forbidden("not allowed"));
    }
    let user = match st.session_kind(&headers) {
        Some(SessionKind::Owner) => None,
        Some(SessionKind::User(_)) => Some(st.session_user(&headers).ok_or_else(|| ApiError::unauthorized("login"))?),
        _ => return Err(ApiError::unauthorized("login")),
    };
    let owner = st.users.lock().unwrap().owner.clone();
    // Validate everything first.
    let name = match (&b.name, &user) {
        (None, _) => None,
        (Some(n), None) if n.trim().is_empty() => Some(String::new()),
        (Some(n), _) => Some(clean_name(n)?),
    };
    let cur_un = user.as_ref().map_or(owner.username.clone(), |u| Some(u.username.clone()));
    let username: Option<Option<String>> = match (&b.username, &user) {
        (None, _) => None,
        (Some(u), None) if u.trim().is_empty() => Some(None),
        (Some(u), _) => Some(Some(users::clean_username(u)?)),
    };
    let username = username.filter(|u| *u != cur_un);
    if let Some(p) = &b.password {
        if user.is_none() {
            if st.pw_env {
                return Err(ApiError::conflict(ENV_PASSWORD));
            }
            users::check_owner_password(p)?;
        } else {
            users::check_password(p)?;
        }
    }
    if username.is_some() || b.password.is_some() {
        let key = users::pw_key(&ip, user.as_ref().map_or(OWNER_ACCOUNT, |u| u.username.as_str()));
        pw_blocked(&st, &key)?;
        let cur = b.current_password.clone().unwrap_or_default();
        let good = match &user {
            None => owner_pw_ok(&st, &cur),
            Some(u) => {
                let pw = u.pw.clone();
                blocking(move || Ok(pw.verify(&cur))).await?
            }
        };
        if !good {
            st.limiter.fail(&key, auth::now());
            tokio::time::sleep(Duration::from_secs(1)).await;
            return Err(ApiError::forbidden("current password is wrong"));
        }
    }
    let new_hash = match (&b.password, &user) {
        (Some(p), Some(_)) => {
            let p = p.clone();
            Some(blocking(move || Ok(PwHash::new(&p))).await?)
        }
        _ => None,
    };
    let keep = auth::cookie_get(&headers, SESSION_COOKIE).map(str::to_string);
    let st2 = st.clone();
    blocking(move || {
        if name.is_some() || username.is_some() || new_hash.is_some() {
            try_update_users(&st2, |u| {
                match &user {
                    None => {
                        if let Some(Some(un)) = &username
                            && u.users.iter().any(|x| &x.username == un)
                        {
                            return Err(ApiError::conflict("that username is taken"));
                        }
                        if let Some(n) = name {
                            u.owner.name = n;
                        }
                        if let Some(un) = username {
                            u.owner.username = un;
                        }
                    }
                    Some(me) => {
                        if let Some(Some(un)) = &username
                            && u.taken(un, Some(&me.id))
                        {
                            return Err(ApiError::conflict("that username is taken"));
                        }
                        let x = u.find_mut(&me.id).ok_or_else(|| ApiError::unauthorized("login"))?;
                        if let Some(n) = name {
                            x.name = n;
                        }
                        if let Some(Some(un)) = username {
                            x.username = un;
                        }
                        if let Some(h) = new_hash {
                            x.pw = h;
                        }
                    }
                }
                Ok(())
            })?;
        }
        if let Some(p) = &b.password {
            match &user {
                None => {
                    // Written where the server reads it at startup.
                    users::write_private(&st2.password_file, p.as_bytes())?;
                    *st2.pw_digest.lock().unwrap() = auth::digest(p);
                    st2.end_sessions_of(&SessionKind::Owner, keep.as_deref());
                }
                Some(me) => st2.end_sessions_of(&SessionKind::User(me.id.clone()), keep.as_deref()),
            }
        }
        Ok(())
    })
    .await?;
    Ok(Json(me_json(&st, &headers)))
}

// ---------- creating accounts ----------

/// Create a user, their private space `.burrow/spaces/<id>` and, optionally,
/// link a person share to them.
fn create_user(st: &AppState, username: String, name: String, password: &str, share: Option<String>, any_link: bool) -> ApiResult<User> {
    let pw = PwHash::new(password);
    if let Some(t) = &share {
        let s = st.find_share(t).ok_or_else(|| ApiError::not_found("share not found"))?;
        // the owner links only their own person links; sign-up checked its link already
        if !s.is_person() || (s.by.is_some() && !any_link) {
            return Err(ApiError::bad("only a person link can belong to an account"));
        }
    }
    let check = |u: &Users| -> ApiResult<()> {
        if u.taken(&username, None) {
            return Err(ApiError::conflict("that username is taken"));
        }
        if let Some(t) = &share
            && u.linked(t).is_some()
        {
            return Err(ApiError::conflict("this link already belongs to an account"));
        }
        Ok(())
    };
    check(&st.users.lock().unwrap())?;
    let _w = st.write_lock.lock().unwrap();
    fs::create_dir_all(resolve(&st.root, users::SPACES)?)?;
    // A fresh id whose folder doesn't exist yet (left over from a deleted account, say).
    let mut made = None;
    for _ in 0..16 {
        let id = users::new_id();
        let space = users::space_of(&id);
        match fs::create_dir(resolve(&st.root, &space)?) {
            Ok(()) => {
                made = Some((id, space));
                break;
            }
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(e.into()),
        }
    }
    let (id, space) = made.ok_or_else(|| ApiError::conflict("exists"))?;
    let user = User { id, username: username.clone(), name, pw, space: space.clone(), shares: share.iter().cloned().collect(), created_at: auth::now() };
    let u2 = user.clone();
    let res = try_update_users(st, |u| {
        check(u)?;
        u.users.push(u2);
        Ok(())
    });
    if let Err(e) = res {
        // Undo the (still empty) folder.
        if let Ok(abs) = resolve(&st.root, &space) {
            let _ = fs::remove_dir(abs);
        }
        return Err(e);
    }
    Ok(user)
}

#[derive(Deserialize)]
pub struct SignupBody {
    username: String,
    password: String,
    #[serde(default)]
    name: Option<String>,
}

/// `POST /api/signup` (share header): turn an unlocked person link into an account.
pub async fn signup(State(st): St, ip: ClientIp, headers: HeaderMap, J(b): J<SignupBody>) -> ApiResult<Response> {
    throttle_signup(&st, &ip)?;
    let share: Share = st.header_share(&headers).unwrap_or_else(|| Err(ApiError::not_found("share not found")))?;
    if !share.is_person() {
        return Err(ApiError::forbidden("only a personal link can become an account"));
    }
    if !st.share_unlocked(&headers, &share) {
        return Err(ApiError::forbidden("unlock the link first"));
    }
    {
        let u = st.users.lock().unwrap();
        // Owner's links: `signup`. Users' links: `signup_user_links`.
        let user_ok = |b: &str| u.signup_user_links && u.find(b).is_some();
        let on = match share.by.as_deref() {
            None => u.signup,
            // an invite from a user: sign-up from invites, and users may send them
            Some(b) if share.invite => u.signup && user_ok(b),
            Some(b) => user_ok(b),
        };
        if !on {
            return Err(ApiError::forbidden("creating accounts is switched off"));
        }
        if u.linked(&share.token).is_some() {
            return Err(ApiError::conflict("this link already belongs to an account"));
        }
    }
    let username = users::clean_username(&b.username)?;
    users::check_password(&b.password)?;
    let name = match b.name.as_deref().map(str::trim).filter(|n| !n.is_empty()) {
        Some(n) => clean_name(n)?,
        // not the owner's name for this person: that stays private to the owner
        None => username.clone(),
    };
    let st2 = st.clone();
    let token = share.token.clone();
    let user = blocking(move || {
        if !share.invite {
            return create_user(&st2, username, name, &b.password, Some(token), true);
        }
        // an invite: the new account gets what's on it, and the invite is used up
        let user = create_user(&st2, username, name, &b.password, None, true)?;
        crate::shares_api::claim_for(&st2, &share, &user.id)?;
        Ok(user)
    })
    .await?;
    let cookie = session_cookie(&st, SessionKind::User(user.id.clone()));
    Ok(([(SET_COOKIE, cookie)], Json(user_json(&st, &user))).into_response())
}

// ---------- user management (owner) ----------

fn user_out(st: &AppState, u: &User) -> Value {
    let shares = st.shares.lock().unwrap();
    Users::out(u, &shares, auth::now())
}

pub async fn list(State(st): St, headers: HeaderMap) -> ApiResult<Json<Value>> {
    st.require_owner(&headers)?;
    let u = st.users.lock().unwrap().clone();
    let shares = st.shares.lock().unwrap().clone();
    let t = auth::now();
    let list: Vec<Value> = u.users.iter().map(|x| Users::out(x, &shares, t)).collect();
    Ok(Json(json!({ "signup": u.signup, "users": list })))
}

#[derive(Deserialize)]
pub struct NewUser {
    username: String,
    #[serde(default)]
    name: Option<String>,
    password: String,
    #[serde(default)]
    share: Option<String>,
}

/// `POST /api/users`: create a user (and their space), optionally linking a person share.
pub async fn create(State(st): St, headers: HeaderMap, J(b): J<NewUser>) -> ApiResult<Json<Value>> {
    st.require_owner(&headers)?;
    let username = users::clean_username(&b.username)?;
    let name = match b.name.as_deref().map(str::trim).filter(|n| !n.is_empty()) {
        Some(n) => clean_name(n)?,
        None => username.clone(),
    };
    users::check_password(&b.password)?;
    let share = b.share.map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
    let st2 = st.clone();
    let user = blocking(move || create_user(&st2, username, name, &b.password, share, false)).await?;
    Ok(Json(user_out(&st, &user)))
}

#[derive(Deserialize)]
pub struct UpdateUser {
    id: String,
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    username: Option<String>,
    #[serde(default)]
    password: Option<String>,
}

/// `POST /api/users/update`: rename or reset a password (signs the user out everywhere).
pub async fn update(State(st): St, headers: HeaderMap, J(b): J<UpdateUser>) -> ApiResult<Json<Value>> {
    st.require_owner(&headers)?;
    let name = b.name.as_deref().map(clean_name).transpose()?;
    let username = b.username.as_deref().map(users::clean_username).transpose()?;
    if let Some(p) = &b.password {
        users::check_password(p)?;
    }
    let st2 = st.clone();
    let user = blocking(move || {
        let hash = b.password.as_deref().map(PwHash::new);
        let reset = hash.is_some();
        let user = try_update_users(&st2, |u| {
            if let Some(un) = &username
                && u.taken(un, Some(&b.id))
            {
                return Err(ApiError::conflict("that username is taken"));
            }
            let x = u.find_mut(&b.id).ok_or_else(|| ApiError::not_found("user not found"))?;
            if let Some(n) = name {
                x.name = n;
            }
            if let Some(un) = username {
                x.username = un;
            }
            if let Some(h) = hash {
                x.pw = h;
            }
            Ok(x.clone())
        })?;
        if reset {
            st2.end_sessions_of(&SessionKind::User(user.id.clone()), None);
        }
        Ok(user)
    })
    .await?;
    Ok(Json(user_out(&st, &user)))
}

#[derive(Deserialize)]
pub struct IdBody {
    id: String,
}

/// `POST /api/users/delete`: remove the account. Their private notes stay on
/// disk in `.burrow/spaces/<id>` (and their trash, if any), reachable by no one.
pub async fn delete(State(st): St, headers: HeaderMap, J(b): J<IdBody>) -> ApiResult<Json<Value>> {
    st.require_owner(&headers)?;
    let st2 = st.clone();
    blocking(move || {
        try_update_users(&st2, |u| {
            let n = u.users.len();
            u.users.retain(|x| x.id != b.id);
            if u.users.len() == n { Err(ApiError::not_found("user not found")) } else { Ok(()) }
        })?;
        st2.end_sessions_of(&SessionKind::User(b.id.clone()), None);
        // Everything they shared, and every account share to them, goes too.
        let mut gone: Vec<String> = Vec::new();
        crate::api::update_shares(&st2, |v| {
            gone = v.iter().filter(|s| s.by.as_deref() == Some(b.id.as_str())).map(|s| s.token.clone()).collect();
            v.retain(|s| s.by.as_deref() != Some(b.id.as_str()));
            !gone.is_empty()
        })?;
        crate::api::update_users(&st2, |u| gone.iter().fold(false, |c, t| u.unlink(t) | c))?;
        crate::shares_api::update_grants(&st2, |v| {
            let n = v.len();
            v.retain(|g| g.by.as_deref() != Some(b.id.as_str()) && g.to != b.id);
            v.len() != n
        })?;
        st2.remote.forget(&b.id)?;
        // their devices get no more notifications
        crate::push::forget(&st2, &b.id);
        // and their Claude connections stop working
        crate::mcp::forget(&st2, &b.id);
        Ok(())
    })
    .await?;
    Ok(ok())
}

// ---------- settings (owner) ----------

/// The `BURROW_*` variables in use; the password only as "set".
fn env_in_use(st: &AppState) -> Vec<Value> {
    let mut v: Vec<(String, String)> = std::env::vars()
        .filter(|(k, v)| k.starts_with("BURROW_") && !v.is_empty() && k != "BURROW_TRUST_PROXY")
        .map(|(k, v)| if k == "BURROW_PASSWORD" { (k, "set".into()) } else { (k, v) })
        .collect();
    // Always listed: whether client IPs come from the proxy's headers.
    v.push(("BURROW_TRUST_PROXY".into(), if st.trust_proxy { "1" } else { "0" }.into()));
    v.sort();
    v.into_iter().map(|(key, value)| json!({ "key": key, "value": value })).collect()
}

pub async fn get_settings(State(st): St, headers: HeaderMap) -> ApiResult<Json<Value>> {
    st.require_owner(&headers)?;
    Ok(Json(settings_json(&st)))
}

fn settings_json(st: &AppState) -> Value {
    let (signup, user_links) = {
        let u = st.users.lock().unwrap();
        (u.signup, u.signup_user_links)
    };
    json!({ "signup": signup, "signup_user_links": user_links, "version": env!("CARGO_PKG_VERSION"), "env": env_in_use(st), "password_from_env": st.pw_env })
}

#[derive(Deserialize)]
pub struct SettingsBody {
    #[serde(default)]
    signup: Option<bool>,
    #[serde(default)]
    signup_user_links: Option<bool>,
}

pub async fn set_settings(State(st): St, headers: HeaderMap, J(b): J<SettingsBody>) -> ApiResult<Json<Value>> {
    st.require_owner(&headers)?;
    let st2 = st.clone();
    blocking(move || {
        try_update_users(&st2, |u| {
            if let Some(s) = b.signup {
                u.signup = s;
            }
            if let Some(s) = b.signup_user_links {
                u.signup_user_links = s;
            }
            Ok(())
        })
    })
    .await?;
    Ok(Json(settings_json(&st)))
}
