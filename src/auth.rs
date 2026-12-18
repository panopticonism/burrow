//! Sessions, cookies, password hashing and access resolution.

use std::time::{SystemTime, UNIX_EPOCH};

use axum::http::HeaderMap;
use rand::RngCore;
use sha2::{Digest, Sha256};

use crate::AppState;
use crate::error::{ApiError, ApiResult};
use crate::shares::{Grant, Scope, Share, SharePw, Source, TO_OWNER};

pub const SESSION_COOKIE: &str = "burrow_session";
pub const SESSION_SECS: u64 = 30 * 24 * 3600;
pub const SHARE_HEADER: &str = "x-burrow-share";

pub fn now() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

pub fn hex(bytes: &[u8]) -> String {
    const H: &[u8; 16] = b"0123456789abcdef";
    let mut s = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        s.push(H[(b >> 4) as usize] as char);
        s.push(H[(b & 15) as usize] as char);
    }
    s
}

/// `n` random bytes as hex (2n chars).
pub fn random_hex(n: usize) -> String {
    let mut b = vec![0u8; n];
    rand::rng().fill_bytes(&mut b);
    hex(&b)
}

/// 48-hex random token.
pub fn new_token() -> String {
    random_hex(24)
}

pub fn random_password(len: usize) -> String {
    use rand::Rng;
    const CHARS: &[u8] = b"ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789";
    let mut rng = rand::rng();
    (0..len).map(|_| CHARS[rng.random_range(0..CHARS.len())] as char).collect()
}

pub fn ct_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let diff = a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y));
    std::hint::black_box(diff) == 0
}

pub fn digest(s: &str) -> [u8; 32] {
    Sha256::digest(s.as_bytes()).into()
}

/// hex(sha256 iterated 20000x over sha256(salt + password)).
pub fn hash_share_password(salt: &str, password: &str) -> String {
    let mut h: [u8; 32] = Sha256::new().chain_update(salt.as_bytes()).chain_update(password.as_bytes()).finalize().into();
    for _ in 0..20000 {
        h = Sha256::digest(h).into();
    }
    hex(&h)
}

pub fn new_share_password(password: &str) -> SharePw {
    let salt = random_hex(16);
    let hash = hash_share_password(&salt, password);
    SharePw { salt, hash }
}

pub fn verify_share_password(pw: &SharePw, password: &str) -> bool {
    ct_eq(hash_share_password(&pw.salt, password).as_bytes(), pw.hash.as_bytes())
}

pub fn cookie_get<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    headers
        .get_all(axum::http::header::COOKIE)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|v| v.split(';'))
        .filter_map(|kv| kv.trim().split_once('='))
        .find(|(k, _)| *k == name)
        .map(|(_, v)| v)
}

pub fn make_cookie(name: &str, value: &str, secure: bool, max_age: u64) -> String {
    let mut c = format!("{name}={value}; HttpOnly; SameSite=Strict; Path=/; Max-Age={max_age}");
    if secure {
        c.push_str("; Secure");
    }
    c
}

#[derive(Clone, Debug, PartialEq)]
pub enum SessionKind {
    Owner,
    Share(String),
    /// A signed-in user, by id.
    User(String),
}

#[derive(Clone, Debug)]
pub struct Session {
    pub kind: SessionKind,
    pub expires: u64,
}

pub fn share_cookie_name(token: &str) -> String {
    format!("bs_{token}")
}

impl AppState {
    pub fn new_session(&self, kind: SessionKind) -> String {
        let token = new_token();
        let t = now();
        let mut s = self.sessions.lock().unwrap();
        s.retain(|_, v| v.expires > t);
        s.insert(token.clone(), Session { kind, expires: t + SESSION_SECS });
        token
    }

    pub fn session(&self, token: &str) -> Option<SessionKind> {
        let s = self.sessions.lock().unwrap();
        s.get(token).filter(|v| v.expires > now()).map(|v| v.kind.clone())
    }

    pub fn end_session(&self, token: &str) {
        self.sessions.lock().unwrap().remove(token);
    }

    /// End every session of `kind` except the one with token `keep`.
    pub fn end_sessions_of(&self, kind: &SessionKind, keep: Option<&str>) {
        self.sessions.lock().unwrap().retain(|t, s| &s.kind != kind || Some(t.as_str()) == keep);
    }

    /// The kind of the request's `burrow_session` cookie, if live.
    pub fn session_kind(&self, h: &HeaderMap) -> Option<SessionKind> {
        cookie_get(h, SESSION_COOKIE).and_then(|t| self.session(t))
    }

    pub fn is_owner(&self, h: &HeaderMap) -> bool {
        self.session_kind(h) == Some(SessionKind::Owner)
    }

    /// Owner only: a signed-in user gets 403, anyone else 401 (as before).
    pub fn require_owner(&self, h: &HeaderMap) -> ApiResult<()> {
        match self.session_kind(h) {
            Some(SessionKind::Owner) => Ok(()),
            Some(SessionKind::User(_)) => Err(ApiError::forbidden("only the owner can do this")),
            _ => Err(ApiError::unauthorized("login")),
        }
    }

    /// The signed-in user of the request (a deleted account has none).
    pub fn session_user(&self, h: &HeaderMap) -> Option<crate::users::User> {
        match self.session_kind(h)? {
            SessionKind::User(id) => self.users.lock().unwrap().find(&id).cloned(),
            _ => None,
        }
    }

    /// Scope of user `u`: their space, then their live linked person shares.
    pub fn user_scope(&self, u: &crate::users::User) -> ApiResult<Scope> {
        // The space is always `.burrow/spaces/<id>`; refuse anything else (a hand-edited file).
        if !crate::users::valid_id(&u.id) || u.space != crate::users::space_of(&u.id) {
            return Err(ApiError::internal());
        }
        let t = now();
        let users = self.users.lock().unwrap().clone();
        let linked: Vec<Share> = {
            let shares = self.shares.lock().unwrap();
            u.shares.iter().filter_map(|tok| shares.iter().find(|s| &s.token == tok && s.is_person() && !s.expired(t)).cloned()).collect()
        };
        let grants = self.grants_to(&u.id);
        let names: Vec<String> = linked.iter().map(|s| s.by.as_deref()).chain(grants.iter().map(|g| g.by.as_deref())).map(|b| users.display_name(b)).collect();
        let mut sources: Vec<Source> = Vec::new();
        for (i, s) in linked.iter().enumerate() {
            // a link of a deleted account (left behind by hand) shares nothing
            if s.by.as_deref().is_none_or(|b| users.find(b).is_some()) {
                sources.push(Source { by: s.by.as_deref(), from: &names[i], items: &s.items });
            }
        }
        for (j, g) in grants.iter().enumerate() {
            if g.by.as_deref().is_none_or(|b| users.find(b).is_some()) {
                sources.push(Source { by: g.by.as_deref(), from: &names[linked.len() + j], items: &g.items });
            }
        }
        Ok(Scope::for_user_with(&u.id, &u.name, &u.space, &sources))
    }

    /// Account shares to `to` (`"owner"` or a user id), in share order.
    pub fn grants_to(&self, to: &str) -> Vec<Grant> {
        self.grants.lock().unwrap().iter().filter(|g| g.to == to).cloned().collect()
    }

    /// The owner's scope: the vault, plus what users shared with the owner.
    pub fn owner_scope(&self) -> Scope {
        let users = self.users.lock().unwrap().clone();
        let grants: Vec<Grant> = self.grants_to(TO_OWNER).into_iter().filter(|g| g.by.as_deref().is_some_and(|b| users.find(b).is_some())).collect();
        let names: Vec<String> = grants.iter().map(|g| users.display_name(g.by.as_deref())).collect();
        let sources: Vec<Source> = grants.iter().zip(&names).map(|(g, n)| Source { by: g.by.as_deref(), from: n, items: &g.items }).collect();
        Scope::owner_with(&sources)
    }

    /// Before a user writes inside "My notes": create the space if it is missing.
    pub fn ensure_space(&self, scope: &Scope, real: &str) -> ApiResult<()> {
        let Some(r) = scope.own_root() else { return Ok(()) };
        if !crate::notes::is_at_or_under(real, &r.real) {
            return Ok(());
        }
        let _w = self.write_lock.lock().unwrap();
        let abs = crate::notes::resolve(&self.root, &r.real)?;
        if !abs.is_dir() {
            std::fs::create_dir_all(&abs)?;
        }
        Ok(())
    }

    pub fn find_share(&self, token: &str) -> Option<Share> {
        let t = now();
        self.shares.lock().unwrap().iter().find(|s| s.token == token && !s.expired(t)).cloned()
    }

    /// The share a request uses: not expired, and a link a connected Burrow claimed only when the
    /// request comes from it (fed.rs runs those through here with its internal header). A link that
    /// became an account (sign-up, or the owner linked it) is used up: its account reaches what it
    /// shares by logging in (`user_scope`), and the link itself opens nothing anymore.
    pub fn find_share_for(&self, token: &str, h: &HeaderMap) -> ApiResult<Share> {
        let s = self.find_share(token).ok_or_else(|| ApiError::not_found("share not found"))?;
        match &s.claimed {
            Some(peer) if !self.fed.internal_from(h, peer) => {
                Err(ApiError::new(axum::http::StatusCode::GONE, "This link has been added to another Burrow, and works only there."))
            }
            _ if s.taken.is_some() => Err(ApiError::new(axum::http::StatusCode::GONE, "This link has already been claimed by an account.")),
            _ if self.users.lock().unwrap().linked(&s.token).is_some() => {
                Err(ApiError::new(axum::http::StatusCode::GONE, "This link belongs to an account now. Log in to open what it shares."))
            }
            _ => Ok(s),
        }
    }

    /// Share referenced by the request header, if any (Err if invalid/expired).
    pub fn header_share(&self, h: &HeaderMap) -> Option<ApiResult<Share>> {
        let v = h.get(SHARE_HEADER)?;
        Some(v.to_str().map_err(|_| ApiError::not_found("share not found")).and_then(|t| self.find_share_for(t.trim(), h)))
    }

    pub fn share_unlocked(&self, h: &HeaderMap, share: &Share) -> bool {
        share.password.is_none()
            || cookie_get(h, &share_cookie_name(&share.token)).and_then(|t| self.session(t))
                == Some(SessionKind::Share(share.token.clone()))
    }

    /// Resolve the access scope of a request: share header first, else owner cookie.
    /// The caller's scope, with the password-locked folders it hasn't unlocked (see locks.rs).
    pub fn scope(&self, h: &HeaderMap) -> ApiResult<Scope> {
        let mut s = self.scope_unlocked(h)?;
        (s.locked, s.open) = self.locks.split(self, h);
        Ok(s)
    }

    fn scope_unlocked(&self, h: &HeaderMap) -> ApiResult<Scope> {
        if let Some(share) = self.header_share(h) {
            let share = share?;
            if share.invite && share.claimed.is_none() {
                return Err(ApiError::forbidden("This is an invite: accept it to open what’s on it."));
            }
            if !self.share_unlocked(h, &share) {
                return Err(ApiError::unauthorized("password"));
            }
            let mut s = Scope::for_share(&share);
            s.remote = self.fed.remote_who(h, &share);
            return Ok(s);
        }
        match self.session_kind(h) {
            Some(k) => self.account_scope(&k),
            None => Err(ApiError::unauthorized("login")),
        }
    }

    /// Scope of an account (the owner or a user), without unlocking anything.
    fn account_scope(&self, kind: &SessionKind) -> ApiResult<Scope> {
        match kind {
            SessionKind::Owner => Ok(self.owner_scope()),
            SessionKind::User(id) => {
                let u = self.users.lock().unwrap().find(id).cloned().ok_or_else(|| ApiError::unauthorized("login"))?;
                self.user_scope(&u)
            }
            SessionKind::Share(_) => Err(ApiError::unauthorized("login")),
        }
    }

    /// What a Claude connection of an account sees: the account's scope with every password-locked
    /// folder locked (a connection never unlocks one).
    pub fn connection_scope(&self, kind: &SessionKind) -> ApiResult<Scope> {
        let mut s = self.account_scope(kind)?;
        (s.locked, s.open) = self.locks.split(self, &HeaderMap::new());
        Ok(s)
    }

    /// Like `scope`, but also accepts a share token from the query string
    /// (`?s=`, for `<img src>` which cannot send headers). The header wins.
    pub fn scope_with_token(&self, h: &HeaderMap, token: Option<&str>) -> ApiResult<Scope> {
        let token = token.map(str::trim).filter(|t| !t.is_empty());
        let (Some(token), false) = (token, h.contains_key(SHARE_HEADER)) else {
            return self.scope(h);
        };
        let share = self.find_share_for(token, h)?;
        if share.invite && share.claimed.is_none() {
            return Err(ApiError::forbidden("This is an invite: accept it to open what’s on it."));
        }
        if !self.share_unlocked(h, &share) {
            return Err(ApiError::unauthorized("password"));
        }
        let mut s = Scope::for_share(&share);
        (s.locked, s.open) = self.locks.split(self, h);
        Ok(s)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tokens() {
        let t = new_token();
        assert_eq!(t.len(), 48);
        assert!(t.bytes().all(|b| b.is_ascii_hexdigit()));
        assert_ne!(t, new_token());
        assert_eq!(random_password(20).len(), 20);
    }

    #[test]
    fn share_password() {
        let pw = new_share_password("hunter2");
        assert_eq!(pw.hash.len(), 64);
        assert!(verify_share_password(&pw, "hunter2"));
        assert!(!verify_share_password(&pw, "hunter3"));
        assert_eq!(hash_share_password("s", "p"), hash_share_password("s", "p"));
        assert_ne!(hash_share_password("s", "p"), hash_share_password("t", "p"));
    }

    #[test]
    fn cookies() {
        let mut h = HeaderMap::new();
        h.insert("cookie", "a=1; burrow_session=abc; bs_x=y".parse().unwrap());
        assert_eq!(cookie_get(&h, SESSION_COOKIE), Some("abc"));
        assert_eq!(cookie_get(&h, "bs_x"), Some("y"));
        assert_eq!(cookie_get(&h, "missing"), None);
        assert_eq!(
            make_cookie("n", "v", true, 5),
            "n=v; HttpOnly; SameSite=Strict; Path=/; Max-Age=5; Secure"
        );
        assert!(ct_eq(b"abc", b"abc"));
        assert!(!ct_eq(b"abc", b"abd"));
        assert!(!ct_eq(b"abc", b"ab"));
    }
}
