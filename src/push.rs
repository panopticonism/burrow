//! Web Push: notifications that reach a browser while Burrow isn't open.
//!
//! A browser that turns them on gives us a subscription: an https endpoint at
//! its vendor's push service and two keys. A message to it is encrypted for
//! that browser alone (RFC 8291, `aes128gcm`), signed with this server's VAPID
//! key (RFC 8292) and POSTed to the endpoint (RFC 8030). The server's key pair
//! is made on first use and kept in `.burrow/push.json` with the subscriptions.
//!
//! Endpoints must be on a known push service (Google, Apple, Mozilla,
//! Microsoft): the server never POSTs to an address a client made up.
//! The crypto and TLS are graviola (pure Rust with inline assembly), so the
//! build needs no C toolchain.

use std::fs;
use std::io::{Read, Write};
use std::net::{TcpStream, ToSocketAddrs};
use std::path::Path;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use graviola::aead::AesGcm;
use graviola::hashing::Sha256;
use graviola::hashing::hmac::Hmac;
use graviola::key_agreement::p256 as ecdh;
use graviola::signing::ecdsa::{P256, SigningKey};
use serde::{Deserialize, Serialize};

use crate::AppState;
use crate::notes::atomic_write;

const FILE: &str = ".burrow/push.json";
/// Subscriptions per account (a person's browsers and phones).
const MAX_SUBS: usize = 20;
/// Push services, by host suffix. A subscription anywhere else is refused.
const SERVICES: &[&str] = &["fcm.googleapis.com", "android.googleapis.com", ".push.apple.com", ".push.services.mozilla.com", ".notify.windows.com"];

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
struct Store {
    /// VAPID private key: the P-256 scalar, base64url.
    #[serde(default)]
    key: String,
    #[serde(default)]
    subs: Vec<Sub>,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct Sub {
    /// The account: "owner" or a user id.
    pub to: String,
    pub endpoint: String,
    /// The browser's P-256 public key (65 bytes) and auth secret (16 bytes), base64url.
    pub p256dh: String,
    pub auth: String,
    /// The site the browser subscribed on (the VAPID contact: no e-mail address is ever sent).
    pub origin: String,
    pub at: u64,
}

fn lock() -> &'static Mutex<()> {
    static L: OnceLock<Mutex<()>> = OnceLock::new();
    L.get_or_init(|| Mutex::new(()))
}

fn load(st: &AppState) -> Store {
    load_at(&st.root)
}

fn load_at(root: &Path) -> Store {
    fs::read(root.join(FILE)).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
}

fn save(st: &AppState, s: &Store) {
    save_at(&st.root, s)
}

fn save_at(root: &Path, s: &Store) {
    let f = root.join(FILE);
    if let Some(p) = f.parent() {
        let _ = fs::create_dir_all(p);
    }
    if let Ok(b) = serde_json::to_vec_pretty(s)
        && let Err(e) = atomic_write(&f, &b)
    {
        eprintln!("push: saving {}: {e}", f.display());
    }
}

/// The server's VAPID key, made on first use.
fn signing_key(st: &AppState) -> Option<ecdh::StaticPrivateKey> {
    let _l = lock().lock().unwrap();
    let mut s = load(st);
    if let Some(k) = b64d(&s.key).and_then(|b| ecdh::StaticPrivateKey::from_bytes(&b).ok()) {
        return Some(k);
    }
    let k = ecdh::StaticPrivateKey::new_random().ok()?;
    s.key = b64e(&k.as_bytes());
    save(st, &s);
    Some(k)
}

/// The VAPID public key a browser subscribes with (base64url, 65 bytes uncompressed).
pub fn public_key(st: &AppState) -> Option<String> {
    signing_key(st).map(|k| b64e(&k.public_key_uncompressed()))
}

/// `https://host/…` on a known push service -> (host, port, path).
fn endpoint_parts(url: &str) -> Option<(String, u16, String)> {
    let rest = url.strip_prefix("https://")?;
    let (hostport, path) = match rest.find('/') {
        Some(i) => (&rest[..i], &rest[i..]),
        None => (rest, "/"),
    };
    let (host, port) = match hostport.rsplit_once(':') {
        Some((h, p)) => (h, p.parse().ok()?),
        None => (hostport, 443),
    };
    let host = host.to_ascii_lowercase();
    let known = SERVICES.iter().any(|s| if s.starts_with('.') { host.ends_with(s) } else { host == *s });
    if !known || port != 443 || host.is_empty() || path.contains(|c: char| c.is_whitespace() || c.is_control()) {
        return None;
    }
    Some((host, port, path.to_string()))
}

pub fn subscribe(st: &AppState, to: &str, endpoint: &str, p256dh: &str, auth: &str, origin: &str) -> Result<(), &'static str> {
    if endpoint.len() > 2048 || endpoint_parts(endpoint).is_none() {
        return Err("not a push service");
    }
    if b64d(p256dh).is_none_or(|k| k.len() != 65 || ecdh::PublicKey::from_x962_uncompressed(&k).is_err()) || b64d(auth).is_none_or(|a| a.len() != 16) {
        return Err("bad subscription keys");
    }
    let origin = clean_origin(origin).ok_or("bad origin")?;
    signing_key(st).ok_or("no key")?;
    let _l = lock().lock().unwrap();
    let mut s = load(st);
    s.subs.retain(|x| x.endpoint != endpoint);
    s.subs.push(Sub { to: to.into(), endpoint: endpoint.into(), p256dh: p256dh.into(), auth: auth.into(), origin, at: crate::history::now_ms() });
    // the newest few per account
    let mine: Vec<usize> = s.subs.iter().enumerate().filter(|(_, x)| x.to == to).map(|(i, _)| i).collect();
    if mine.len() > MAX_SUBS {
        let drop: Vec<usize> = mine[..mine.len() - MAX_SUBS].to_vec();
        let mut i = 0;
        s.subs.retain(|_| {
            let keep = !drop.contains(&i);
            i += 1;
            keep
        });
    }
    save(st, &s);
    Ok(())
}

pub fn unsubscribe(st: &AppState, to: &str, endpoint: &str) {
    let _l = lock().lock().unwrap();
    let mut s = load(st);
    let n = s.subs.len();
    s.subs.retain(|x| !(x.endpoint == endpoint && x.to == to));
    if s.subs.len() != n {
        save(st, &s);
    }
}

/// Every subscription of an account removed (the account was deleted).
pub fn forget(st: &AppState, to: &str) {
    let _l = lock().lock().unwrap();
    let mut s = load(st);
    let n = s.subs.len();
    s.subs.retain(|x| x.to != to);
    if s.subs.len() != n {
        save(st, &s);
    }
}

pub fn has(st: &AppState, to: &str, endpoint: &str) -> bool {
    load(st).subs.iter().any(|x| x.to == to && x.endpoint == endpoint)
}

/// `https://example.org` from an Origin header; the VAPID `sub` claim must be a URL or mailto.
fn clean_origin(o: &str) -> Option<String> {
    let o = o.trim().trim_end_matches('/');
    let rest = o.strip_prefix("https://").or_else(|| o.strip_prefix("http://"))?;
    (!rest.is_empty() && rest.len() < 256 && rest.chars().all(|c| c.is_ascii_alphanumeric() || ".-:[]".contains(c))).then(|| o.to_string())
}

/// A notification for an account: sent to each of its devices in the background. Subscriptions the push
/// service says are gone (404/410) are removed.
pub fn send(st: &AppState, to: &str, payload: serde_json::Value) {
    let subs: Vec<Sub> = load(st).subs.into_iter().filter(|s| s.to == to).collect();
    if subs.is_empty() {
        return;
    }
    let Some(key) = signing_key(st) else { return };
    let body = payload.to_string();
    let root = st.root.clone();
    std::thread::spawn(move || {
        for s in subs {
            match deliver(&key, &s, body.as_bytes()) {
                Ok(404 | 410) => {
                    let _l = lock().lock().unwrap();
                    let mut d = load_at(&root);
                    d.subs.retain(|x| x.endpoint != s.endpoint);
                    save_at(&root, &d);
                }
                Ok(c) if !(200..300).contains(&c) => eprintln!("push: {} answered {c}", host_of(&s.endpoint)),
                Ok(_) => {}
                Err(e) => eprintln!("push: {}: {e}", host_of(&s.endpoint)),
            }
        }
    });
}

fn host_of(url: &str) -> String {
    endpoint_parts(url).map(|p| p.0).unwrap_or_default()
}

// ---------------------------------------------------------------- message encryption (RFC 8291)

fn hmac(key: &[u8], parts: &[&[u8]]) -> [u8; 32] {
    let mut h = Hmac::<Sha256>::new(key);
    for p in parts {
        h.update(p);
    }
    let mut out = [0u8; 32];
    out.copy_from_slice(h.finish().as_ref());
    out
}

/// `plain` encrypted for a browser (its public key `ua`, auth secret `auth`), with the sender's ephemeral
/// key `eph` and `salt`: the whole `aes128gcm` body (header, one record).
fn encrypt_with(plain: &[u8], ua: &[u8], auth: &[u8], eph: &ecdh::StaticPrivateKey, salt: &[u8; 16]) -> Option<Vec<u8>> {
    let as_pub = eph.public_key_uncompressed();
    let peer = ecdh::PublicKey::from_x962_uncompressed(ua).ok()?;
    let secret = eph.diffie_hellman(&peer).ok()?.0;
    let prk_key = hmac(auth, &[&secret]);
    let ikm = hmac(&prk_key, &[b"WebPush: info\0", ua, &as_pub, &[1]]);
    let prk = hmac(salt, &[&ikm]);
    let cek = hmac(&prk, &[b"Content-Encoding: aes128gcm\0", &[1]]);
    let nonce_full = hmac(&prk, &[b"Content-Encoding: nonce\0", &[1]]);
    let mut nonce = [0u8; 12];
    nonce.copy_from_slice(&nonce_full[..12]);
    // one record: the message, then the last-record delimiter
    let mut data = plain.to_vec();
    data.push(2);
    let mut tag = [0u8; 16];
    AesGcm::new(&cek[..16]).encrypt(&nonce, &[], &mut data, &mut tag);
    let mut out = Vec::with_capacity(86 + data.len() + 16);
    out.extend_from_slice(salt);
    out.extend_from_slice(&4096u32.to_be_bytes());
    out.push(as_pub.len() as u8);
    out.extend_from_slice(&as_pub);
    out.extend_from_slice(&data);
    out.extend_from_slice(&tag);
    Some(out)
}

fn encrypt(plain: &[u8], ua: &[u8], auth: &[u8]) -> Option<Vec<u8>> {
    // a fresh key for every message (the tests pass a fixed one)
    let eph = ecdh::StaticPrivateKey::new_random().ok()?;
    let mut salt = [0u8; 16];
    rand::Rng::fill(&mut rand::rng(), &mut salt);
    encrypt_with(plain, ua, auth, &eph, &salt)
}

// ---------------------------------------------------------------- VAPID (RFC 8292)

fn vapid(key: &ecdh::StaticPrivateKey, aud: &str, sub: &str, exp: u64) -> Option<String> {
    let head = b64e(br#"{"typ":"JWT","alg":"ES256"}"#);
    let claims = b64e(serde_json::json!({ "aud": aud, "exp": exp, "sub": sub }).to_string().as_bytes());
    let input = format!("{head}.{claims}");
    let sk = SigningKey::<P256> { private_key: ecdh::StaticPrivateKey::from_bytes(&key.as_bytes()).ok()? };
    let mut sig = [0u8; 64];
    let sig = sk.sign::<Sha256>(&[input.as_bytes()], &mut sig).ok()?;
    Some(format!("{input}.{}", b64e(sig)))
}

// ---------------------------------------------------------------- sending

fn tls() -> Arc<rustls::ClientConfig> {
    static C: OnceLock<Arc<rustls::ClientConfig>> = OnceLock::new();
    C.get_or_init(|| {
        let roots = rustls::RootCertStore { roots: webpki_roots::TLS_SERVER_ROOTS.to_vec() };
        let c = rustls::ClientConfig::builder_with_provider(Arc::new(rustls_graviola::default_provider()))
            .with_safe_default_protocol_versions()
            .expect("TLS versions")
            .with_root_certificates(roots)
            .with_no_client_auth();
        Arc::new(c)
    })
    .clone()
}

/// POST one encrypted message; the push service's HTTP status.
fn deliver(key: &ecdh::StaticPrivateKey, s: &Sub, payload: &[u8]) -> Result<u16, String> {
    let (host, port, path) = endpoint_parts(&s.endpoint).ok_or("not a push service")?;
    let ua = b64d(&s.p256dh).ok_or("bad key")?;
    let auth = b64d(&s.auth).ok_or("bad auth")?;
    let body = encrypt(payload, &ua, &auth).ok_or("encryption failed")?;
    let exp = crate::auth::now() + 12 * 3600;
    let jwt = vapid(key, &format!("https://{host}"), &s.origin, exp).ok_or("signing failed")?;
    let k = b64e(&key.public_key_uncompressed());
    let head = format!(
        "POST {path} HTTP/1.1\r\nHost: {host}\r\nTTL: 86400\r\nUrgency: normal\r\nContent-Encoding: aes128gcm\r\nContent-Type: application/octet-stream\r\nContent-Length: {}\r\nAuthorization: vapid t={jwt}, k={k}\r\nConnection: close\r\n\r\n",
        body.len()
    );
    let addr = (host.as_str(), port).to_socket_addrs().map_err(|e| e.to_string())?.next().ok_or("no address")?;
    let tcp = TcpStream::connect_timeout(&addr, Duration::from_secs(10)).map_err(|e| e.to_string())?;
    tcp.set_read_timeout(Some(Duration::from_secs(15))).ok();
    tcp.set_write_timeout(Some(Duration::from_secs(15))).ok();
    let name = rustls::pki_types::ServerName::try_from(host.clone()).map_err(|e| e.to_string())?;
    let conn = rustls::ClientConnection::new(tls(), name).map_err(|e| e.to_string())?;
    let mut t = rustls::StreamOwned::new(conn, tcp);
    t.write_all(head.as_bytes()).map_err(|e| e.to_string())?;
    t.write_all(&body).map_err(|e| e.to_string())?;
    t.flush().map_err(|e| e.to_string())?;
    // the status line is all we need
    let mut buf = [0u8; 512];
    let mut got = Vec::new();
    while !got.windows(2).any(|w| w == b"\r\n") && got.len() < 4096 {
        match t.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => got.extend_from_slice(&buf[..n]),
            Err(e) if got.is_empty() => return Err(e.to_string()),
            Err(_) => break,
        }
    }
    let line = String::from_utf8_lossy(&got);
    line.split_whitespace().nth(1).and_then(|c| c.parse().ok()).ok_or_else(|| "no response".to_string())
}

// ---------------------------------------------------------------- base64url

const B64: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

pub fn b64e(b: &[u8]) -> String {
    let mut s = String::with_capacity(b.len().div_ceil(3) * 4);
    for c in b.chunks(3) {
        let n = (c[0] as u32) << 16 | (*c.get(1).unwrap_or(&0) as u32) << 8 | *c.get(2).unwrap_or(&0) as u32;
        for i in 0..=c.len() {
            s.push(B64[(n >> (18 - 6 * i) & 63) as usize] as char);
        }
    }
    s
}

/// base64url or standard base64, padded or not.
pub fn b64d(s: &str) -> Option<Vec<u8>> {
    let mut out = Vec::with_capacity(s.len() * 3 / 4);
    let (mut acc, mut bits) = (0u32, 0);
    for c in s.trim().trim_end_matches('=').bytes() {
        let v = match c {
            b'A'..=b'Z' => c - b'A',
            b'a'..=b'z' => c - b'a' + 26,
            b'0'..=b'9' => c - b'0' + 52,
            b'-' | b'+' => 62,
            b'_' | b'/' => 63,
            _ => return None,
        } as u32;
        acc = acc << 6 | v;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((acc >> bits) as u8);
        }
    }
    (!s.trim().is_empty()).then_some(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn base64url_round_trips() {
        for n in 0..40 {
            let b: Vec<u8> = (0..n).map(|i| (i * 37 + 11) as u8).collect();
            if n > 0 {
                assert_eq!(b64d(&b64e(&b)).unwrap(), b);
            }
        }
        assert_eq!(b64e(b"hi?"), "aGk_");
    }

    /// RFC 8291, appendix A: the worked example, byte for byte.
    #[test]
    fn encryption_matches_rfc_8291() {
        let plain = b"When I grow up, I want to be a watermelon";
        let ua = b64d("BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4").unwrap();
        let auth = b64d("BTBZMqHH6r4Tts7J_aSIgg").unwrap();
        let as_priv = b64d("yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw").unwrap();
        let salt: [u8; 16] = b64d("DGv6ra1nlYgDCS1FRnbzlw").unwrap().try_into().unwrap();
        let eph = ecdh::StaticPrivateKey::from_bytes(&as_priv).unwrap();
        let out = encrypt_with(plain, &ua, &auth, &eph, &salt).unwrap();
        assert_eq!(
            b64e(&out),
            "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN"
        );
    }

    #[test]
    fn only_push_services_are_reached() {
        assert!(endpoint_parts("https://fcm.googleapis.com/fcm/send/abc").is_some());
        assert!(endpoint_parts("https://web.push.apple.com/QGx").is_some());
        assert!(endpoint_parts("https://updates.push.services.mozilla.com/wpush/v2/x").is_some());
        assert!(endpoint_parts("https://wns2-db5p.notify.windows.com/w/?token=x").is_some());
        for bad in ["http://fcm.googleapis.com/x", "https://evil.example/fcm.googleapis.com", "https://fcm.googleapis.com.evil.example/x", "https://localhost/x", "https://fcm.googleapis.com:8443/x", "https://push.apple.com.example/x"] {
            assert!(endpoint_parts(bad).is_none(), "{bad}");
        }
    }

    #[test]
    fn vapid_tokens_verify() {
        let k = ecdh::StaticPrivateKey::new_random().unwrap();
        let t = vapid(&k, "https://fcm.googleapis.com", "https://notes.example", 1).unwrap();
        let (input, sig) = t.rsplit_once('.').unwrap();
        let vk = graviola::signing::ecdsa::VerifyingKey::<P256>::from_x962_uncompressed(&k.public_key_uncompressed()).unwrap();
        vk.verify::<Sha256>(&[input.as_bytes()], &b64d(sig).unwrap()).unwrap();
        let claims: serde_json::Value = serde_json::from_slice(&b64d(input.split('.').nth(1).unwrap()).unwrap()).unwrap();
        assert_eq!(claims["sub"], "https://notes.example");
    }
}
