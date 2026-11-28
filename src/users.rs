//! User accounts: `.burrow/users.json`, PBKDF2-HMAC-SHA256 password hashes,
//! name rules, and the per-IP attempt limiter for logins and sign-ups.
//!
//! A user is like a person share signed in with a password: their scope has a
//! "My notes" root (their private space) followed by the items of the person
//! shares linked to them.
//!
//! A space lives at `.burrow/spaces/<user id>/`: inside the notes directory
//! (so the volume and backups hold it) but in the state folder, which no
//! client path can name (`notes::clean` refuses dot segments) and no walk of
//! the vault enters (`visible_entries` skips dot entries). The owner never
//! sees it. It is keyed by the id, so a new username moves nothing.

use std::collections::HashMap;
use std::fs;
use std::io;
use std::net::{IpAddr, SocketAddr};
use std::path::Path;
use std::sync::Mutex;

use axum::extract::{ConnectInfo, FromRequestParts};
use axum::http::request::Parts;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use crate::auth::{ct_eq, hex, random_hex};
use crate::error::{ApiError, ApiResult};
use crate::shares::Share;

/// PBKDF2 iterations for new hashes (lower in tests, which hash a lot unoptimized).
pub const ITER: u32 = if cfg!(test) { 1000 } else { 120_000 };
/// Stored hashes with more iterations than this are refused (a broken file must not hang logins).
const MAX_ITER: u32 = 10_000_000;
pub const ALG: &str = "pbkdf2-sha256";
/// Folder (real path) that holds the users' private spaces, one per user id.
pub const SPACES: &str = ".burrow/spaces";
/// Folder (real path) of the users' own trash, one per user id.
pub const SPACES_TRASH: &str = ".burrow/spaces-trash";
/// Client label of a user's own space.
pub const MY_NOTES: &str = "My notes";
pub const MIN_PASSWORD: usize = 8;
pub const MAX_PASSWORD: usize = 1000;
const RESERVED: [&str; 3] = ["owner", "admin", "burrow"];

// ---------- HMAC-SHA256 and PBKDF2 (RFC 2104, RFC 8018) ----------

/// HMAC-SHA256 with the key's inner and outer pads absorbed once.
struct Hmac {
    inner: Sha256,
    outer: Sha256,
}

impl Hmac {
    fn new(key: &[u8]) -> Self {
        let mut k = [0u8; 64];
        if key.len() > 64 {
            k[..32].copy_from_slice(&Sha256::digest(key));
        } else {
            k[..key.len()].copy_from_slice(key);
        }
        let (mut ipad, mut opad) = ([0x36u8; 64], [0x5cu8; 64]);
        for i in 0..64 {
            ipad[i] ^= k[i];
            opad[i] ^= k[i];
        }
        Self { inner: Sha256::new().chain_update(ipad), outer: Sha256::new().chain_update(opad) }
    }

    fn mac(&self, parts: &[&[u8]]) -> [u8; 32] {
        let mut i = self.inner.clone();
        for p in parts {
            i.update(p);
        }
        self.outer.clone().chain_update(i.finalize()).finalize().into()
    }
}

#[cfg(test)]
pub fn hmac_sha256(key: &[u8], msg: &[u8]) -> [u8; 32] {
    Hmac::new(key).mac(&[msg])
}

/// PBKDF2-HMAC-SHA256 of `password` and `salt`, filling `out`.
pub fn pbkdf2_sha256(password: &[u8], salt: &[u8], iter: u32, out: &mut [u8]) {
    let h = Hmac::new(password);
    for (i, chunk) in out.chunks_mut(32).enumerate() {
        let mut u = h.mac(&[salt, &(i as u32 + 1).to_be_bytes()]);
        let mut t = u;
        for _ in 1..iter {
            u = h.mac(&[&u]);
            for (a, b) in t.iter_mut().zip(u) {
                *a ^= b;
            }
        }
        chunk.copy_from_slice(&t[..chunk.len()]);
    }
}

pub fn unhex(s: &str) -> Option<Vec<u8>> {
    if !s.len().is_multiple_of(2) {
        return None;
    }
    (0..s.len()).step_by(2).map(|i| u8::from_str_radix(s.get(i..i + 2)?, 16).ok()).collect()
}

/// A stored password hash. `salt` and `hash` are hex; the salt is used as raw bytes.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct PwHash {
    pub alg: String,
    pub iter: u32,
    pub salt: String,
    pub hash: String,
}

impl PwHash {
    pub fn new(password: &str) -> Self {
        Self::with(password, &random_hex(16), ITER)
    }

    fn with(password: &str, salt_hex: &str, iter: u32) -> Self {
        let mut out = [0u8; 32];
        pbkdf2_sha256(password.as_bytes(), &unhex(salt_hex).unwrap_or_default(), iter, &mut out);
        Self { alg: ALG.into(), iter, salt: salt_hex.into(), hash: hex(&out) }
    }

    /// Constant-time check; a malformed record never matches.
    pub fn verify(&self, password: &str) -> bool {
        let (Some(salt), Some(want)) = (unhex(&self.salt), unhex(&self.hash)) else { return false };
        if self.alg != ALG || self.iter == 0 || self.iter > MAX_ITER || want.len() != 32 || salt.is_empty() {
            return false;
        }
        let mut out = [0u8; 32];
        pbkdf2_sha256(password.as_bytes(), &salt, self.iter, &mut out);
        ct_eq(&out, &want)
    }
}

/// Spend the time of a real check (unknown usernames answer as slowly as known ones).
pub fn dummy_verify(password: &str) {
    let _ = PwHash::with(password, "00112233445566778899aabbccddeeff", ITER);
}

// ---------- the file ----------

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Default)]
pub struct OwnerInfo {
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub username: Option<String>,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct User {
    pub id: String,
    pub username: String,
    pub name: String,
    pub pw: PwHash,
    /// Real path of the user's private space: always `space_of(id)`.
    pub space: String,
    /// Linked person-share tokens, in order.
    #[serde(default)]
    pub shares: Vec<String>,
    #[serde(default)]
    pub created_at: u64,
}

fn yes() -> bool {
    true
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct Users {
    #[serde(default)]
    pub owner: OwnerInfo,
    /// Person-link visitors may turn their link into an account.
    #[serde(default = "yes")]
    pub signup: bool,
    /// Visitors of users' person links may turn them into accounts too.
    #[serde(default)]
    pub signup_user_links: bool,
    #[serde(default)]
    pub users: Vec<User>,
}

impl Default for Users {
    fn default() -> Self {
        Self { owner: OwnerInfo::default(), signup: true, signup_user_links: false, users: Vec::new() }
    }
}

impl Users {
    pub fn find(&self, id: &str) -> Option<&User> {
        self.users.iter().find(|u| u.id == id)
    }

    pub fn find_mut(&mut self, id: &str) -> Option<&mut User> {
        self.users.iter_mut().find(|u| u.id == id)
    }

    /// Display name of an account as others see it: the owner's name (or
    /// "Owner"), or the user's.
    pub fn display_name(&self, by: Option<&str>) -> String {
        match by {
            None => {
                let n = self.owner.name.trim();
                if n.is_empty() { "Owner".into() } else { n.into() }
            }
            Some(id) => self.find(id).map_or_else(|| "A user".into(), |u| u.name.clone()),
        }
    }

    /// The account a typed username names: `"owner"` (also the owner's
    /// username, if set) or a user id.
    pub fn account(&self, username: &str) -> Option<String> {
        let u = username.trim().to_ascii_lowercase();
        if u.is_empty() {
            return None;
        }
        if u == crate::shares::TO_OWNER || self.owner.username.as_deref() == Some(u.as_str()) {
            return Some(crate::shares::TO_OWNER.into());
        }
        self.by_username(&u).map(|x| x.id.clone())
    }

    /// The username others type for account `to` (the owner: their username, or "owner").
    pub fn username_of(&self, to: &str) -> Option<String> {
        if to == crate::shares::TO_OWNER {
            return Some(self.owner.username.clone().unwrap_or_else(|| crate::shares::TO_OWNER.into()));
        }
        self.find(to).map(|u| u.username.clone())
    }

    pub fn by_username(&self, username: &str) -> Option<&User> {
        self.users.iter().find(|u| u.username == username)
    }

    /// The owner or another user (not `except`) already has `username`.
    pub fn taken(&self, username: &str, except: Option<&str>) -> bool {
        self.owner.username.as_deref() == Some(username) || self.users.iter().any(|u| u.username == username && Some(u.id.as_str()) != except)
    }

    /// The user a share token is linked to.
    pub fn linked(&self, token: &str) -> Option<&User> {
        self.users.iter().find(|u| u.shares.iter().any(|t| t == token))
    }

    /// The user behind a history writer id: `user:<id>`, or `share:<prefix>` of a linked share.
    pub fn user_of_writer(&self, by: &str) -> Option<&User> {
        if let Some(id) = by.strip_prefix("user:") {
            return self.find(id);
        }
        let prefix = by.strip_prefix("share:").filter(|p| !p.is_empty())?;
        self.users.iter().find(|u| u.shares.iter().any(|t| t.starts_with(prefix)))
    }

    /// Drop a revoked share token from every user.
    pub fn unlink(&mut self, token: &str) -> bool {
        let mut changed = false;
        for u in &mut self.users {
            let n = u.shares.len();
            u.shares.retain(|t| t != token);
            changed |= u.shares.len() != n;
        }
        changed
    }

    /// `GET /api/users` entry: never the hash; linked shares that still exist.
    pub fn out(u: &User, shares: &[Share], now: u64) -> Value {
        let linked: Vec<Value> = u
            .shares
            .iter()
            // only the owner's own links: what users share stays theirs
            .filter_map(|t| shares.iter().find(|s| &s.token == t && s.is_person() && s.by.is_none() && !s.expired(now)))
            .map(|s| json!({ "token": s.token, "name": s.label() }))
            .collect();
        json!({ "id": u.id, "username": u.username, "name": u.name, "private": true, "shares": linked, "created_at": u.created_at })
    }
}

pub fn load(file: &Path) -> io::Result<Users> {
    match fs::read(file) {
        Ok(b) => serde_json::from_slice(&b).map_err(io::Error::other),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(Users::default()),
        Err(e) => Err(e),
    }
}

/// Written atomically, readable by the server's user only (it holds password hashes).
pub fn save(file: &Path, users: &Users) -> io::Result<()> {
    let json = serde_json::to_vec_pretty(users).map_err(io::Error::other)?;
    write_private(file, &json)
}

/// Atomic write of a file with mode 0600.
pub fn write_private(file: &Path, bytes: &[u8]) -> io::Result<()> {
    use std::io::Write;
    let dir = file.parent().ok_or_else(|| io::Error::other("no parent"))?;
    let name = file.file_name().and_then(|n| n.to_str()).unwrap_or("file");
    let tmp = dir.join(format!(".{name}.{}.tmp", random_hex(6)));
    let res = (|| {
        let mut opts = fs::OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let mut f = opts.open(&tmp)?;
        f.write_all(bytes)?;
        f.sync_all()?;
        fs::rename(&tmp, file)
    })();
    if res.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    res
}

// ---------- rules ----------

/// 2–32 of `[a-z0-9._-]`, starting with a letter or digit, not reserved.
/// Input is trimmed and lower-cased first.
pub fn clean_username(raw: &str) -> ApiResult<String> {
    let u = raw.trim().to_ascii_lowercase();
    let ok = (2..=32).contains(&u.len())
        && u.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'.' | b'_' | b'-'))
        && u.bytes().next().is_some_and(|b| b.is_ascii_alphanumeric());
    if !ok {
        return Err(ApiError::bad("username must be 2–32 characters: a–z, 0–9, dot, dash or underscore, starting with a letter or digit"));
    }
    if RESERVED.contains(&u.as_str()) {
        return Err(ApiError::bad("that username is reserved"));
    }
    Ok(u)
}

/// At least 8 characters (and a sane maximum).
pub fn check_password(p: &str) -> ApiResult<()> {
    let n = p.chars().count();
    if n < MIN_PASSWORD {
        return Err(ApiError::bad("password must be at least 8 characters"));
    }
    if n > MAX_PASSWORD {
        return Err(ApiError::bad("password is too long"));
    }
    Ok(())
}

/// The owner password also lives in `.burrow/password`, which is read trimmed.
pub fn check_owner_password(p: &str) -> ApiResult<()> {
    check_password(p)?;
    if p.trim() != p || p.chars().any(char::is_control) {
        return Err(ApiError::bad("the owner password can't start or end with spaces"));
    }
    Ok(())
}

pub fn new_id() -> String {
    format!("u_{}", random_hex(8))
}

/// A user id as `new_id` makes them: `u_` and 1–64 lowercase hex digits
/// (safe as a single path segment).
pub fn valid_id(id: &str) -> bool {
    id.strip_prefix("u_").is_some_and(|h| (1..=64).contains(&h.len()) && h.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)))
}

/// Real path of user `id`'s private space.
pub fn space_of(id: &str) -> String {
    format!("{SPACES}/{id}")
}

/// The user id whose private space holds real path `real`, if any.
pub fn space_owner(real: &str) -> Option<&str> {
    let rest = real.strip_prefix(SPACES)?.strip_prefix('/')?;
    let id = rest.split('/').next()?;
    valid_id(id).then_some(id)
}

// ---------- throttling ----------

/// Attempt counter per client key. A key's window starts at its first counted
/// attempt and lasts `window` seconds (not aligned to clock minutes, which would
/// allow a double burst around a boundary).
pub struct Limiter {
    pub max: u32,
    pub window: u64,
    hits: Mutex<HashMap<String, (u64, u32)>>,
}

impl Limiter {
    pub fn new(max: u32, window: u64) -> Self {
        Self { max, window, hits: Mutex::new(HashMap::new()) }
    }

    fn bump(&self, key: &str, now: u64, add: u32) -> u32 {
        let win = self.window.max(1);
        let mut h = self.hits.lock().unwrap();
        if h.len() > 4096 {
            h.retain(|_, (start, _)| now.saturating_sub(*start) < win);
        }
        let e = h.entry(key.to_string()).or_insert((now, 0));
        if now.saturating_sub(e.0) >= win {
            *e = (now, 0); // the window is over: start again from this attempt
        }
        if e.1 == 0 {
            e.0 = now; // a window starts at the first counted attempt
        }
        e.1 = e.1.saturating_add(add);
        e.1
    }

    /// Count an attempt by `key` at `now` (seconds); false once over the limit.
    pub fn allow(&self, key: &str, now: u64) -> bool {
        self.bump(key, now, 1) <= self.max
    }

    /// `key` has used up its failures in the current window.
    pub fn blocked(&self, key: &str, now: u64) -> bool {
        self.bump(key, now, 0) >= self.max
    }

    /// Count a failed attempt by `key`.
    pub fn fail(&self, key: &str, now: u64) {
        self.bump(key, now, 1);
    }
}

/// Limiter key for password checks against one account by one client:
/// failures for one account never block logins to another. The owner is
/// one account whether addressed by an empty username or their username.
pub fn pw_key(ip: &ClientIp, account: &str) -> String {
    format!("{}|pw|{account}", ip.0)
}

pub fn too_many() -> ApiError {
    ApiError::new(axum::http::StatusCode::TOO_MANY_REQUESTS, "too many attempts, try again in a minute")
}

/// The client's IP: the peer address. Only with `BURROW_TRUST_PROXY=1` (Burrow
/// behind a reverse proxy that sets them) the address the proxy appended to
/// X-Forwarded-For, or X-Real-IP, is used instead: otherwise any client could
/// pick its own. "unknown" without connection info (tests).
pub struct ClientIp(pub String);

impl FromRequestParts<std::sync::Arc<crate::AppState>> for ClientIp {
    type Rejection = std::convert::Infallible;

    async fn from_request_parts(parts: &mut Parts, st: &std::sync::Arc<crate::AppState>) -> Result<Self, Self::Rejection> {
        let peer = parts.extensions.get::<ConnectInfo<SocketAddr>>().map(|c| c.0.ip());
        let header = |name: &str| parts.headers.get(name).and_then(|v| v.to_str().ok()).map(str::to_string);
        let fwd = st
            .trust_proxy
            .then(|| {
                header("x-forwarded-for")
                    .and_then(|v| v.rsplit(',').next().map(|s| s.trim().to_string()))
                    .or_else(|| header("x-real-ip").map(|s| s.trim().to_string()))
            })
            .flatten()
            .filter(|s| s.parse::<IpAddr>().is_ok());
        Ok(ClientIp(fwd.or_else(|| peer.map(|p| p.to_string())).unwrap_or_else(|| "unknown".into())))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn dk(p: &[u8], s: &[u8], c: u32, len: usize) -> String {
        let mut out = vec![0u8; len];
        pbkdf2_sha256(p, s, c, &mut out);
        hex(&out)
    }

    #[test]
    fn hmac_rfc4231() {
        assert_eq!(hex(&hmac_sha256(&[0x0b; 20], b"Hi There")), "b0344c61d8db38535ca8afceaf0bf12b881dc200c9833da726e9376c2e32cff7");
        assert_eq!(hex(&hmac_sha256(b"Jefe", b"what do ya want for nothing?")), "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843");
        // A key longer than the block is hashed first.
        assert_eq!(
            hex(&hmac_sha256(&[0xaa; 131], b"Test Using Larger Than Block-Size Key - Hash Key First")),
            "60e431591ee0b67f0d8a26aacbf5b77f8e0bc6213728c5140546040f0ee37f54"
        );
    }

    #[test]
    fn pbkdf2_vectors() {
        // RFC 7914 §11.
        assert_eq!(
            dk(b"passwd", b"salt", 1, 64),
            "55ac046e56e3089fec1691c22544b605f94185216dde0465e68b9d57c20dacbc49ca9cccf179b645991664b39d77ef317c71b845b1e30bd509112041d3a19783"
        );
        // RFC 6070's inputs with SHA-256 (the widely published values).
        assert_eq!(dk(b"password", b"salt", 1, 32), "120fb6cffcf8b32c43e7225256c4f837a86548c92ccc35480805987cb70be17b");
        assert_eq!(dk(b"password", b"salt", 2, 32), "ae4d0c95af6b46d32d0adff928f06dd02a303f8ef3c251dfd6e2d85a95474c43");
        assert_eq!(dk(b"password", b"salt", 4096, 32), "c5e478d59288c841aa530db6845c4c8d962893a001ce4e11a4963873aa98134a");
        assert_eq!(
            dk(b"passwordPASSWORDpassword", b"saltSALTsaltSALTsaltSALTsaltSALTsalt", 4096, 40),
            "348c89dbcbd32b2f32d814b8116e84cf2b17347ebc1800181c4e2a1fb8dd53e1c635518c7dac47e9"
        );
        assert_eq!(dk(b"pass\0word", b"sa\0lt", 4096, 16), "89b69d0516f829893c696226650a8687");
    }

    #[test]
    #[ignore = "slow unoptimized; run with --ignored"]
    fn pbkdf2_rfc7914_80000() {
        assert_eq!(
            dk(b"Password", b"NaCl", 80000, 64),
            "4ddcd8f60b98be21830cee5ef22701f9641a4418d04c0414aeff08876b34ab56a1d425a1225833549adb841b51c9b3176a272bdebba1d078478f62b397f33c8d"
        );
    }

    #[test]
    fn hashes() {
        let h = PwHash::new("correct horse");
        assert_eq!((h.alg.as_str(), h.iter, h.salt.len(), h.hash.len()), (ALG, ITER, 32, 64));
        assert!(h.verify("correct horse") && !h.verify("correct horsE") && !h.verify(""));
        assert_ne!(PwHash::new("correct horse").hash, h.hash); // salted
        // Malformed records never match.
        for bad in [
            PwHash { alg: "md5".into(), ..h.clone() },
            PwHash { iter: 0, ..h.clone() },
            PwHash { iter: MAX_ITER + 1, ..h.clone() },
            PwHash { salt: "zz".into(), ..h.clone() },
            PwHash { salt: String::new(), ..h.clone() },
            PwHash { hash: h.hash[..62].into(), ..h.clone() },
        ] {
            assert!(!bad.verify("correct horse"), "{bad:?}");
        }
        assert_eq!(unhex("00ff10"), Some(vec![0, 255, 16]));
        assert_eq!(unhex("0"), None);
        assert_eq!(unhex("é0"), None);
    }

    #[test]
    fn username_rules() {
        assert_eq!(clean_username("  Maja ").unwrap(), "maja");
        for ok in ["ab", "a.b-c_d", "0x", &"a".repeat(32)] {
            assert!(clean_username(ok).is_ok(), "{ok}");
        }
        for bad in ["", "a", "..", ".x", "-x", "_x", "a b", "a/b", "ä1", "owner", "ADMIN", "burrow", &"a".repeat(33), "a\\b", "a\0"] {
            assert!(clean_username(bad).is_err(), "{bad:?}");
        }
        assert!(check_password("1234567").is_err() && check_password("12345678").is_ok() && check_password("éééééééé").is_ok());
        assert!(check_password(&"x".repeat(1001)).is_err());
        assert!(check_owner_password(" leading1").is_err() && check_owner_password("trailing1 ").is_err() && check_owner_password("in side ok").is_ok());
    }

    #[test]
    fn limiter_windows() {
        let l = Limiter::new(3, 60);
        assert!((0..3).all(|_| l.allow("a", 120)));
        assert!(!l.allow("a", 130) && l.allow("b", 130));
        assert!(l.allow("a", 180)); // next window
        // Failures only: checking doesn't count.
        let l = Limiter::new(2, 60);
        assert!(!l.blocked("k", 0) && !l.blocked("k", 1));
        l.fail("k", 2);
        assert!(!l.blocked("k", 3));
        l.fail("k", 4);
        assert!(l.blocked("k", 5) && !l.blocked("j", 5));
        // the window runs 60 s from the first failure (at 2), not to the next clock minute
        assert!(l.blocked("k", 60) && l.blocked("k", 61) && !l.blocked("k", 62));
    }

    #[test]
    fn file_defaults_and_spaces() {
        let u: Users = serde_json::from_str("{}").unwrap();
        assert!(u.signup && u.users.is_empty() && u.owner.username.is_none());
        let mut u: Users = serde_json::from_value(json!({ "owner": { "name": "Ann", "username": "ann" }, "signup": false, "users": [
            { "id": "u_1", "username": "maja", "name": "Maja", "pw": PwHash::new("pw123456"), "space": ".burrow/spaces/u_1", "shares": ["tok1"], "created_at": 1 },
            { "id": "u_2", "username": "ola", "name": "Ola", "pw": PwHash::new("pw123456"), "space": ".burrow/spaces/u_2" }
        ]})).unwrap();
        assert!(u.taken("ann", None) && u.taken("ola", Some("u_1")) && !u.taken("ola", Some("u_2")) && !u.taken("x", None));
        assert_eq!(u.linked("tok1").unwrap().id, "u_1");
        assert_eq!(u.user_of_writer("share:tok1").unwrap().id, "u_1");
        assert_eq!(u.user_of_writer("user:u_2").unwrap().id, "u_2");
        assert!(u.user_of_writer("share:").is_none() && u.user_of_writer("owner").is_none());
        assert!(u.unlink("tok1") && u.users[0].shares.is_empty() && !u.unlink("tok1"));
        // Owner-facing output: no path of the space at all.
        let out = Users::out(&u.users[0], &[], 0).to_string();
        assert!(!out.contains("spaces") && out.contains("\"private\":true"));
        // Ids and spaces.
        let id = new_id();
        assert!(valid_id(&id) && space_of(&id) == format!(".burrow/spaces/{id}"));
        for bad in ["", "u_", "x_1", "u_1/..", "u_..", "u_A", "u_1 ", &format!("u_{}", "a".repeat(65))] {
            assert!(!valid_id(bad), "{bad:?}");
        }
        assert_eq!(space_owner(".burrow/spaces/u_1/a/b.md"), Some("u_1"));
        assert_eq!(space_owner(".burrow/spaces/u_1"), Some("u_1"));
        for none in [".burrow/spaces", ".burrow/spacesx/u_1", "People/u_1", ".burrow/spaces/../u_1", ".burrow/spaces/x/a.md"] {
            assert_eq!(space_owner(none), None, "{none:?}");
        }
    }
}
