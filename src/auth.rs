//! Sessions, cookies, password hashing and access resolution.

use std::time::{SystemTime, UNIX_EPOCH};

use axum::http::HeaderMap;
use rand::RngCore;
use sha2::{Digest, Sha256};

use crate::AppState;
use crate::error::{ApiError, ApiResult};
use crate::shares::{Scope, Share, SharePw};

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
        // The space is written only by the server; refuse anything that could widen it.
        if crate::notes::clean(&u.space).map_or(true, |s| s.is_empty() || s != u.space) {
            return Err(ApiError::internal());
        }
        let t = now();
        let shares = self.shares.lock().unwrap();
        let linked: Vec<Share> = u.shares.iter().filter_map(|tok| shares.iter().find(|s| &s.token == tok && s.is_person() && !s.expired(t)).cloned()).collect();
        Ok(Scope::for_user(&u.id, &u.name, &u.space, &linked))
    }

    /// Before a user writes inside "My notes": recreate the space if the owner deleted it.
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

    /// Share referenced by the request header, if any (Err if invalid/expired).
    pub fn header_share(&self, h: &HeaderMap) -> Option<ApiResult<Share>> {
        let v = h.get(SHARE_HEADER)?;
        Some(v.to_str().ok().and_then(|t| self.find_share(t.trim())).ok_or_else(|| ApiError::not_found("share not found")))
    }

    pub fn share_unlocked(&self, h: &HeaderMap, share: &Share) -> bool {
        share.password.is_none()
            || cookie_get(h, &share_cookie_name(&share.token)).and_then(|t| self.session(t))
                == Some(SessionKind::Share(share.token.clone()))
    }

    /// Resolve the access scope of a request: share header first, else owner cookie.
    pub fn scope(&self, h: &HeaderMap) -> ApiResult<Scope> {
        if let Some(share) = self.header_share(h) {
            let share = share?;
            if !self.share_unlocked(h, &share) {
                return Err(ApiError::unauthorized("password"));
            }
            return Ok(Scope::for_share(&share));
        }
        match self.session_kind(h) {
            Some(SessionKind::Owner) => Ok(Scope::owner()),
            Some(SessionKind::User(id)) => {
                let u = self.users.lock().unwrap().find(&id).cloned().ok_or_else(|| ApiError::unauthorized("login"))?;
                self.user_scope(&u)
            }
            _ => Err(ApiError::unauthorized("login")),
        }
    }

    /// Like `scope`, but also accepts a share token from the query string
    /// (`?s=`, for `<img src>` which cannot send headers). The header wins.
    pub fn scope_with_token(&self, h: &HeaderMap, token: Option<&str>) -> ApiResult<Scope> {
        let token = token.map(str::trim).filter(|t| !t.is_empty());
        let (Some(token), false) = (token, h.contains_key(SHARE_HEADER)) else {
            return self.scope(h);
        };
        let share = self.find_share(token).ok_or_else(|| ApiError::not_found("share not found"))?;
        if !self.share_unlocked(h, &share) {
            return Err(ApiError::unauthorized("password"));
        }
        Ok(Scope::for_share(&share))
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
