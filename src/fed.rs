//! Connected Burrows: two people who each run a Burrow pair their servers once, and from then on
//! the servers talk over a sealed channel (docs/plans/cross-server-sharing.md, step 1).
//!
//! Pairing (owners only):
//! 1. Anna's owner makes an invite, `burrow-pair:<her url>#<secret>` (one use, 24 hours). Her
//!    server keeps only keys derived from the secret.
//! 2. Our owner pastes it. Our server checks the address and sends `POST /api/fed/pair` with a
//!    nonce, MAC'd under the invite key; hers burns the invite and answers its own nonce, MAC'd too.
//! 3. Both derive the pair key from the invite key and the two nonces (the secret never crosses
//!    the network) and keep the peer in `.burrow/peers.json`.
//!
//! Every later request is `POST /api/fed/call` with `X-Burrow-Peer: <pair id>` and a body sealed
//! with XChaCha20-Poly1305 under the pair key, holding a timestamp and a one-time id (replays and
//! old requests are refused). The answer is sealed too, bound to that request; anything else is
//! dropped unread. An https address adds TLS around that; any certificate will do (`AnyCert`).
//! Joining without an address makes the connection one-way: only the other Burrow shares
//! (`Peer::receives`).
//! Our server only connects to addresses an owner approved, re-checks the address
//! on every request, follows no redirects and caps what it reads.

use std::collections::HashMap;
use std::io::{self, Read, Write};
use std::net::{IpAddr, SocketAddr, TcpStream, ToSocketAddrs};
use std::path::PathBuf;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use axum::Json;
use axum::body::Bytes;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{IntoResponse, Response};
use graviola::aead::XChaCha20Poly1305;
use graviola::hashing::Sha256;
use graviola::hashing::hmac::Hmac;
use rustls::DigitallySignedStruct;
use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::crypto::CryptoProvider;
use rustls::pki_types::{CertificateDer, ServerName, UnixTime};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::AppState;
use crate::api::blocking;
use crate::auth::{hex, now};
use crate::error::{ApiError, ApiResult, J};
use crate::line::{self, Line};
use crate::notes::atomic_write;
use crate::users::{ClientIp, Limiter};

/// An invite works once, for this long.
const INVITE_TTL: u64 = 24 * 3600;
/// A sealed request older (or newer) than this is refused.
const SKEW: u64 = 300;
/// Most bytes read from a peer's answer.
const MAX_ANSWER: usize = 8 << 20;
/// Most peers and open invites kept.
const MAX_PEERS: usize = 50;
const MAX_INVITES: usize = 20;
const PREFIX: &str = "burrow-pair:";

#[derive(Serialize, Deserialize, Clone)]
pub struct Peer {
    /// The pair id, the same on both servers.
    pub id: String,
    /// What the other Burrow calls itself (its owner's name).
    pub name: String,
    /// Its address as the owners approved it: `http[s]://host[:port][/prefix]`. Empty: one-way.
    pub url: String,
    /// The pair key, hex.
    key: String,
    pub created: u64,
    /// A new address it told us it moved to: used once our owner says so (`address`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub moved: Option<String>,
    /// The last of its notices we have (line.rs).
    #[serde(default)]
    pub got: u64,
    /// One-way: it shares with us, and its requests are refused.
    #[serde(default)]
    pub receives: bool,
    /// One-way: who we can share with there by username.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owner: Option<Owner>,
    /// One-way: accounts here that added a link from it, so it can share with them by username.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub people: Vec<String>,
}

#[derive(Serialize, Deserialize, Clone, PartialEq)]
pub struct Owner {
    pub username: String,
    pub name: String,
}

// no key in logs or test output
impl std::fmt::Debug for Peer {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "Peer {{ id: {}, name: {:?}, url: {} }}", self.id, self.name, self.url)
    }
}

#[derive(Serialize, Deserialize, Clone)]
struct Invite {
    id: String,
    /// The key the handshake is MAC'd under, hex (derived from the secret, which isn't kept).
    key: String,
    created: u64,
    expires: u64,
}

#[derive(Serialize, Deserialize, Default)]
struct Data {
    #[serde(default)]
    peers: Vec<Peer>,
    #[serde(default)]
    invites: Vec<Invite>,
}

pub struct Fed {
    file: PathBuf,
    data: Mutex<Data>,
    /// One-time ids of sealed requests seen lately -> when.
    seen: Mutex<HashMap<String, u64>>,
    /// Pairing attempts per client.
    limiter: Limiter,
    /// Peers (by address) that couldn't be reached -> when.
    down: Mutex<HashMap<String, u64>>,
    /// `BURROW_FED_LOOPBACK=1`: allow peers on this machine (two test servers side by side).
    pub loopback: bool,
    /// Notices for peers.
    pub line: Arc<Line>,
    /// Marks a peer's request as it runs through our router (`INTERNAL` header): made anew at
    /// every start and never sent anywhere, so no outside request can carry it.
    internal: String,
}

/// The header a peer's request carries inside this server: `<internal secret>:<pair id>`.
const INTERNAL: &str = "x-burrow-fed-internal";

impl Fed {
    pub fn load(file: PathBuf, loopback: bool) -> Self {
        let data = std::fs::read(&file).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default();
        let line = Arc::new(Line::load(file.with_file_name("fed-queue.json")));
        Fed { line, file, data: Mutex::new(data), seen: Mutex::new(HashMap::new()), down: Mutex::new(HashMap::new()), limiter: Limiter::new(10, 60), loopback, internal: hex(&random::<32>()) }
    }

    fn save(&self, d: &Data) -> io::Result<()> {
        if let Some(p) = self.file.parent() {
            std::fs::create_dir_all(p)?;
        }
        atomic_write(&self.file, &serde_json::to_vec_pretty(d).unwrap_or_default())
    }

    /// Change the data and write it, all under the lock.
    fn update<T>(&self, f: impl FnOnce(&mut Data) -> T) -> io::Result<T> {
        let mut d = self.data.lock().unwrap();
        let t = now();
        d.invites.retain(|i| i.expires > t);
        let out = f(&mut d);
        self.save(&d)?;
        Ok(out)
    }

    pub fn peer(&self, id: &str) -> Option<Peer> {
        self.data.lock().unwrap().peers.iter().find(|p| p.id == id).cloned()
    }

    /// Forget peer `id`, and what was waiting for it.
    pub fn drop_peer(&self, id: &str) {
        if let Err(e) = self.update(|d| d.peers.retain(|p| p.id != id)) {
            eprintln!("burrow: forgetting a connected Burrow: {e}");
        }
        self.line.forget(id);
    }

    /// We have `peer`'s notices up to `n`.
    pub fn got(&self, peer: &str, n: u64) {
        if let Err(e) = self.update(|d| d.peers.iter_mut().filter(|p| p.id == peer).for_each(|p| p.got = p.got.max(n))) {
            eprintln!("burrow: saving what was collected: {e}");
        }
    }

    /// Our account `who` added a link from `peer`.
    pub fn met(&self, peer: &Peer, who: &str) {
        if peer.receives && !peer.people.iter().any(|p| p == who)
            && let Err(e) = self.update(|d| d.peers.iter_mut().filter(|p| p.id == peer.id).for_each(|p| p.people.push(who.into())))
        {
            eprintln!("burrow: saving who added a link: {e}");
        }
    }

    /// Whether a request is peer `peer`'s, run through our router by `api` below.
    pub fn internal_from(&self, h: &HeaderMap, peer: &str) -> bool {
        let want = format!("{}:{peer}", self.internal);
        h.get(INTERNAL).and_then(|v| v.to_str().ok()).is_some_and(|v| crate::auth::ct_eq(v.as_bytes(), want.as_bytes()))
    }

    /// The header that marks a request as `peer`'s.
    #[cfg(test)]
    pub fn internal_header(&self, peer: &str) -> String {
        format!("{INTERNAL}: {}:{peer}\r\n", self.internal)
    }

    pub fn peers(&self) -> Vec<Peer> {
        self.data.lock().unwrap().peers.clone()
    }

    /// Who is asking, for a request a peer runs through a link it claimed: (the person's name on
    /// their Burrow, its name). None for anything else.
    pub fn remote_who(&self, h: &HeaderMap, share: &crate::shares::Share) -> Option<(String, String)> {
        let pid = share.claimed.as_deref()?;
        if !self.internal_from(h, pid) {
            return None;
        }
        let peer = self.peer(pid)?;
        let who = h.get(WHO).and_then(|v| v.to_str().ok()).and_then(crate::push::b64d).and_then(|b| String::from_utf8(b).ok()).map(|s| person_name(&s)).filter(|s| !s.is_empty());
        Some((who.unwrap_or_else(|| "Someone".into()), peer.name))
    }
}

/// "Anna’s Burrow" (a Burrow still called "Burrow": "another Burrow").
pub fn burrow_label(name: &str) -> String {
    let n = name.trim();
    if n.is_empty() || n == "Burrow" { "another Burrow".into() } else { format!("{n}’s Burrow") }
}

/// A person's name from another Burrow: no control characters, at most 60 characters.
pub fn person_name(s: &str) -> String {
    s.chars().filter(|c| !c.is_control()).take(60).collect::<String>().trim().to_string()
}

/// The name of the person a peer's request is for, base64 (set by the peer: we only pass it on).
const WHO: &str = "x-burrow-fed-who";

// ---------------------------------------------------------------- crypto

/// HMAC-SHA256 over length-prefixed parts (no two different lists give the same bytes).
fn mac(key: &[u8], parts: &[&[u8]]) -> [u8; 32] {
    let mut h = Hmac::<Sha256>::new(key);
    for p in parts {
        h.update((p.len() as u32).to_be_bytes());
        h.update(p);
    }
    let out = h.finish();
    let mut k = [0u8; 32];
    k.copy_from_slice(out.as_ref());
    k
}

fn random<const N: usize>() -> [u8; N] {
    let mut b = [0u8; N];
    graviola::random::fill(&mut b).expect("system random");
    b
}

fn unhex(s: &str) -> Option<Vec<u8>> {
    if !s.len().is_multiple_of(2) {
        return None;
    }
    (0..s.len()).step_by(2).map(|i| u8::from_str_radix(s.get(i..i + 2)?, 16).ok()).collect()
}

fn key32(s: &str) -> Option<[u8; 32]> {
    unhex(s)?.try_into().ok()
}

/// nonce ‖ ciphertext ‖ tag
fn seal(key: &[u8; 32], aad: &[u8], plain: &[u8]) -> Vec<u8> {
    let nonce = random::<24>();
    let mut buf = plain.to_vec();
    let mut tag = [0u8; 16];
    XChaCha20Poly1305::new(*key).encrypt(&nonce, aad, &mut buf, &mut tag);
    let mut out = Vec::with_capacity(24 + buf.len() + 16);
    out.extend_from_slice(&nonce);
    out.extend_from_slice(&buf);
    out.extend_from_slice(&tag);
    out
}

fn open(key: &[u8; 32], aad: &[u8], sealed: &[u8]) -> Option<Vec<u8>> {
    if sealed.len() < 40 {
        return None;
    }
    let nonce: [u8; 24] = sealed[..24].try_into().ok()?;
    let (body, tag) = sealed[24..].split_at(sealed.len() - 40);
    let mut buf = body.to_vec();
    XChaCha20Poly1305::new(*key).decrypt(&nonce, aad, &mut buf, tag).ok()?;
    Some(buf)
}

fn aad(parts: &[&[u8]]) -> Vec<u8> {
    let mut v = Vec::new();
    for p in parts {
        v.extend_from_slice(&(p.len() as u32).to_be_bytes());
        v.extend_from_slice(p);
    }
    v
}

/// The invite's id and handshake key, from its secret.
fn invite_keys(secret: &[u8]) -> (String, [u8; 32]) {
    (hex(&mac(secret, &[b"burrow invite id"])[..16]), mac(secret, &[b"burrow invite key"]))
}

/// The pair key and pair id, from the invite key and both nonces.
fn pair_keys(ik: &[u8; 32], na: &[u8], nb: &[u8]) -> ([u8; 32], String) {
    let k = mac(ik, &[b"burrow pair key", na, nb]);
    let id = hex(&mac(&k, &[b"burrow pair id"])[..12]);
    (k, id)
}

// ---------------------------------------------------------------- addresses

/// Where a peer is: `http[s]://host[:port][/prefix]`.
#[derive(Debug, PartialEq)]
struct Addr {
    tls: bool,
    host: String,
    port: u16,
    prefix: String,
}

impl Addr {
    fn url(&self) -> String {
        format!("{}://{}{}", if self.tls { "https" } else { "http" }, self.host_port(), self.prefix)
    }

    /// `host[:port]`, without the scheme's own port.
    fn host_port(&self) -> String {
        let h = if self.host.contains(':') { format!("[{}]", self.host) } else { self.host.clone() };
        if self.port == default_port(self.tls) { h } else { format!("{h}:{}", self.port) }
    }
}

fn default_port(tls: bool) -> u16 {
    if tls { 443 } else { 80 }
}

/// An address an owner typed or an invite holds, checked and written one way.
fn parse_url(s: &str) -> Result<Addr, String> {
    let s = s.trim();
    let (tls, rest) = if let Some(r) = s.strip_prefix("https://") {
        (true, r)
    } else if let Some(r) = s.strip_prefix("http://") {
        (false, r)
    } else {
        return Err("The address should start with https:// or http://".into());
    };
    let (hostport, path) = rest.split_once('/').map_or((rest, ""), |(a, b)| (a, b));
    if hostport.contains('@') {
        return Err("The address can’t hold a user name or password.".into());
    }
    let (host, port) = if let Some(r) = hostport.strip_prefix('[') {
        let (h, after) = r.split_once(']').ok_or("That address isn’t valid.")?;
        (h.to_string(), after.strip_prefix(':'))
    } else {
        match hostport.rsplit_once(':') {
            Some((h, p)) => (h.to_string(), Some(p)),
            None => (hostport.to_string(), None),
        }
    };
    let port = match port {
        Some(p) => p.parse::<u16>().ok().filter(|p| *p > 0).ok_or("That port isn’t valid.")?,
        None => default_port(tls),
    };
    let host = host.to_ascii_lowercase();
    let ok = !host.is_empty()
        && host.len() <= 253
        && (host.parse::<IpAddr>().is_ok() || host.chars().all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '-'));
    if !ok {
        return Err("That address isn’t valid.".into());
    }
    let path = path.split(['?', '#']).next().unwrap_or("").trim_end_matches('/');
    if path.split('/').any(|p| p == "." || p == "..") || path.chars().any(|c| c.is_control() || c == ' ' || c == '\\') {
        return Err("That address isn’t valid.".into());
    }
    let prefix = if path.is_empty() { String::new() } else { format!("/{path}") };
    Ok(Addr { tls, host, port, prefix })
}

/// An address checked and written the one way peers are stored (`http[s]://host[:port][/prefix]`).
pub fn normal_url(s: &str) -> Result<String, String> {
    parse_url(s).map(|a| a.url())
}

/// Addresses a peer may be at: private networks and tailnets yes; this machine, link-local,
/// unspecified, broadcast and multicast no.
fn ip_ok(ip: IpAddr, loopback: bool) -> bool {
    match ip {
        IpAddr::V4(v) => {
            let o = v.octets();
            !(v.is_loopback() && !loopback) && !v.is_link_local() && !v.is_unspecified() && !v.is_multicast() && !v.is_broadcast() && o[0] != 0
        }
        IpAddr::V6(v) => {
            if let Some(m) = v.to_ipv4_mapped() {
                return ip_ok(IpAddr::V4(m), loopback);
            }
            !(v.is_loopback() && !loopback) && !v.is_unspecified() && !v.is_multicast() && (v.segments()[0] & 0xffc0) != 0xfe80
        }
    }
}

/// Look the host up now (every request); all its addresses have to be allowed ones.
fn resolve(a: &Addr, loopback: bool) -> Result<Vec<SocketAddr>, String> {
    let all: Vec<SocketAddr> = (a.host.as_str(), a.port).to_socket_addrs().map_err(|_| format!("Can’t find {}.", a.host))?.collect();
    if all.is_empty() {
        return Err(format!("Can’t find {}.", a.host));
    }
    if all.iter().any(|s| !ip_ok(s.ip(), loopback)) {
        return Err(format!("{} points to an address Burrow doesn’t connect to.", a.host));
    }
    Ok(all)
}

/// The first of the host's addresses that answers (it may have an IPv6 one we can't reach).
fn connect(a: &Addr, loopback: bool, wait: Duration, answer: Duration) -> Result<TcpStream, String> {
    let all = resolve(a, loopback)?;
    let tcp = all.iter().take(4).find_map(|s| TcpStream::connect_timeout(s, wait).ok()).ok_or_else(|| unreachable(a))?;
    tcp.set_nodelay(true).ok();
    tcp.set_read_timeout(Some(answer)).ok();
    tcp.set_write_timeout(Some(Duration::from_secs(20))).ok();
    Ok(tcp)
}

fn unreachable(a: &Addr) -> String {
    format!("{} can’t be reached right now.", a.url())
}

trait Wire: Read + Write + Send {}
impl<T: Read + Write + Send> Wire for T {}

/// How long a connection waits for another call to the same address.
const IDLE: Duration = Duration::from_secs(30);
const MAX_IDLE: usize = 32;

struct Idle {
    /// The address, and whether this machine was allowed (`Fed::loopback`).
    to: (String, bool),
    since: Instant,
    wire: Box<dyn Wire>,
}

static KEPT: Mutex<Vec<Idle>> = Mutex::new(Vec::new());

fn take_kept(to: &(String, bool)) -> Option<Box<dyn Wire>> {
    let mut k = KEPT.lock().unwrap();
    k.retain(|i| i.since.elapsed() < IDLE);
    k.iter().rposition(|i| i.to == *to).map(|i| k.remove(i).wire)
}

fn keep(to: (String, bool), wire: Box<dyn Wire>) {
    let mut k = KEPT.lock().unwrap();
    k.retain(|i| i.since.elapsed() < IDLE);
    if k.len() < MAX_IDLE {
        k.push(Idle { to, since: Instant::now(), wire });
    }
}

/// Accepts any certificate, a self-signed one too. TLS is only how an https address is reached: what
/// proves a peer is the pair key (or the invite's secret), inside, as it is over plain http.
#[derive(Debug)]
struct AnyCert(Arc<CryptoProvider>);

impl ServerCertVerifier for AnyCert {
    fn verify_server_cert(&self, _: &CertificateDer<'_>, _: &[CertificateDer<'_>], _: &ServerName<'_>, _: &[u8], _: UnixTime) -> Result<ServerCertVerified, rustls::Error> {
        Ok(ServerCertVerified::assertion())
    }

    fn verify_tls12_signature(&self, m: &[u8], c: &CertificateDer<'_>, d: &DigitallySignedStruct) -> Result<HandshakeSignatureValid, rustls::Error> {
        rustls::crypto::verify_tls12_signature(m, c, d, &self.0.signature_verification_algorithms)
    }

    fn verify_tls13_signature(&self, m: &[u8], c: &CertificateDer<'_>, d: &DigitallySignedStruct) -> Result<HandshakeSignatureValid, rustls::Error> {
        rustls::crypto::verify_tls13_signature(m, c, d, &self.0.signature_verification_algorithms)
    }

    fn supported_verify_schemes(&self) -> Vec<rustls::SignatureScheme> {
        self.0.signature_verification_algorithms.supported_schemes()
    }
}

fn tls() -> Arc<rustls::ClientConfig> {
    static C: OnceLock<Arc<rustls::ClientConfig>> = OnceLock::new();
    C.get_or_init(|| {
        let p = Arc::new(rustls_graviola::default_provider());
        let c = rustls::ClientConfig::builder_with_provider(p.clone())
            .with_safe_default_protocol_versions()
            .expect("TLS versions")
            .dangerous()
            .with_custom_certificate_verifier(Arc::new(AnyCert(p)))
            .with_no_client_auth();
        Arc::new(c)
    })
    .clone()
}

/// `tcp`, or TLS over it for an https address.
fn wire(a: &Addr, mut tcp: TcpStream) -> Result<Box<dyn Wire>, String> {
    if !a.tls {
        return Ok(Box::new(tcp));
    }
    let name = ServerName::try_from(a.host.clone()).map_err(|_| "That address isn’t valid.".to_string())?;
    let mut conn = rustls::ClientConnection::new(tls(), name).map_err(|_| unreachable(a))?;
    // the handshake now, so a problem with it is told apart from the rest
    while conn.is_handshaking() {
        conn.complete_io(&mut tcp).map_err(|e| tls_error(a, &e))?;
    }
    Ok(Box::new(rustls::StreamOwned::new(conn, tcp)))
}

fn tls_error(a: &Addr, e: &io::Error) -> String {
    let url = a.url();
    match e.get_ref().and_then(|e| e.downcast_ref::<rustls::Error>()) {
        Some(rustls::Error::InvalidMessage(_)) => format!("{url} doesn’t answer over https. Its address may start with http://"),
        Some(_) => format!("Couldn’t set up a secure connection to {url}."),
        None => unreachable(a),
    }
}

// ---------------------------------------------------------------- http

/// One POST; the status and the body (no redirects followed, at most MAX_ANSWER bytes).
fn post(a: &Addr, path: &str, ctype: &str, extra: &[(&str, &str)], body: &[u8], loopback: bool, wait: Duration) -> Result<(u16, Vec<u8>), String> {
    post_held(a, path, ctype, extra, body, loopback, wait, Duration::ZERO)
}

/// `post`, to something that may take `hold` to answer (on a connection of its own).
#[allow(clippy::too_many_arguments)]
fn post_held(a: &Addr, path: &str, ctype: &str, extra: &[(&str, &str)], body: &[u8], loopback: bool, wait: Duration, hold: Duration) -> Result<(u16, Vec<u8>), String> {
    let mut head = format!(
        "POST {}{path} HTTP/1.1\r\nHost: {}\r\nContent-Type: {ctype}\r\nContent-Length: {}\r\nUser-Agent: burrow/{}\r\n",
        a.prefix,
        a.host_port(),
        body.len(),
        env!("CARGO_PKG_VERSION")
    );
    for (k, v) in extra {
        head.push_str(&format!("{k}: {v}\r\n"));
    }
    head.push_str("\r\n");
    let msg = [head.as_bytes(), body].concat();
    // the other side may have closed a kept connection meanwhile: then on a new one (a request it did
    // get after all is refused the second time, by its one-time id)
    let to = (if hold.is_zero() { a.url() } else { format!("{}#held", a.url()) }, loopback);
    let got = match take_kept(&to).map(|w| exchange(a, w, &msg, &to)) {
        Some(Ok(got)) => got,
        // (one that only stays silent isn't waited for twice)
        Some(Err(NoAnswer { closed: false, why })) => return Err(why),
        _ => exchange(a, wire(a, connect(a, loopback, wait, ANSWER + hold)?)?, &msg, &to).map_err(|e| e.why)?,
    };
    match parse_response(&got) {
        // most likely a proxy sending http to https; never followed, the owner has to approve the address
        Some((300..=399, _)) => Err(format!("{} sends us on to another address. {}", a.url(), if a.tls { "Use that one instead." } else { "Try it with https://" })),
        r => r.ok_or_else(|| format!("{} didn’t answer like a Burrow.", a.url())),
    }
}

struct NoAnswer {
    closed: bool,
    why: String,
}

/// Send `msg` and read the whole answer; the connection is kept for the next one if it can be.
fn exchange(a: &Addr, mut wire: Box<dyn Wire>, msg: &[u8], to: &(String, bool)) -> Result<Vec<u8>, NoAnswer> {
    let none = |closed| NoAnswer { closed, why: unreachable(a) };
    wire.write_all(msg).and_then(|_| wire.flush()).map_err(|_| none(true))?;
    let mut got = Vec::new();
    let mut buf = [0u8; 16 * 1024];
    loop {
        match wire.read(&mut buf) {
            Ok(0) if got.is_empty() => return Err(none(true)),
            Ok(0) => break,
            Ok(n) => {
                got.extend_from_slice(&buf[..n]);
                match whole(&got) {
                    Some(true) => {
                        keep(to.clone(), wire);
                        break;
                    }
                    Some(false) => break,
                    None => {}
                }
                if got.len() > MAX_ANSWER + 64 * 1024 {
                    return Err(NoAnswer { closed: false, why: "The answer was too big.".into() });
                }
            }
            Err(e) if got.is_empty() => return Err(none(!matches!(e.kind(), io::ErrorKind::WouldBlock | io::ErrorKind::TimedOut))),
            Err(_) => break,
        }
    }
    Ok(got)
}

/// Whether `raw` holds the whole answer yet, and then whether the connection can be used again.
fn whole(raw: &[u8]) -> Option<bool> {
    let end = raw.windows(4).position(|w| w == b"\r\n\r\n")?;
    let head = std::str::from_utf8(&raw[..end]).ok()?.to_ascii_lowercase();
    let field = |k: &str| head.split("\r\n").skip(1).filter_map(|l| l.split_once(':')).find(|(n, _)| n.trim() == k).map(|(_, v)| v.trim());
    let reusable = head.starts_with("http/1.1") && field("connection") != Some("close");
    if field("transfer-encoding").is_some_and(|v| v.contains("chunked")) {
        return (raw.ends_with(b"0\r\n\r\n") && parse_response(raw).is_some()).then_some(reusable);
    }
    let (have, want) = (raw.len() - end - 4, field("content-length")?.parse::<usize>().ok()?);
    (have >= want).then_some(reusable && have == want)
}

fn parse_response(raw: &[u8]) -> Option<(u16, Vec<u8>)> {
    let end = raw.windows(4).position(|w| w == b"\r\n\r\n")?;
    let head = std::str::from_utf8(&raw[..end]).ok()?;
    let mut lines = head.split("\r\n");
    let status: u16 = lines.next()?.split_whitespace().nth(1)?.parse().ok()?;
    let (mut len, mut chunked) = (None, false);
    for l in lines {
        let (k, v) = l.split_once(':')?;
        match k.trim().to_ascii_lowercase().as_str() {
            "content-length" => len = Some(v.trim().parse::<usize>().ok()?),
            "transfer-encoding" => chunked = v.to_ascii_lowercase().contains("chunked"),
            _ => {}
        }
    }
    let body = &raw[end + 4..];
    let body = if chunked {
        let mut out = Vec::new();
        let mut rest = body;
        loop {
            let nl = rest.windows(2).position(|w| w == b"\r\n")?;
            let size = usize::from_str_radix(std::str::from_utf8(&rest[..nl]).ok()?.split(';').next()?.trim(), 16).ok()?;
            rest = &rest[nl + 2..];
            if size == 0 {
                break;
            }
            out.extend_from_slice(rest.get(..size)?);
            rest = rest.get(size + 2..)?;
        }
        out
    } else if let Some(n) = len {
        body.get(..n)?.to_vec()
    } else {
        body.to_vec()
    };
    (body.len() <= MAX_ANSWER).then_some((status, body))
}

// ---------------------------------------------------------------- pairing

/// What this Burrow calls itself to a peer: its owner's name.
fn our_name(st: &AppState) -> String {
    let u = st.users.lock().unwrap();
    let n = u.owner.name.trim();
    if !n.is_empty() { n.to_string() } else { u.owner.username.clone().filter(|s| !s.is_empty()).unwrap_or_else(|| "Burrow".into()) }
}

fn clean_name(s: &str) -> String {
    let s: String = s.chars().filter(|c| !c.is_control()).take(60).collect();
    let s = s.trim();
    if s.is_empty() { "Burrow".into() } else { s.to_string() }
}

/// A new invite for another Burrow to join with: `burrow-pair:<our url>#<secret>`.
fn make_invite(st: &AppState, our_url: &str) -> Result<(String, u64), String> {
    let a = parse_url(our_url)?;
    let secret = random::<16>();
    let (id, key) = invite_keys(&secret);
    let t = now();
    st.fed
        .update(|d| {
            d.invites.push(Invite { id, key: hex(&key), created: t, expires: t + INVITE_TTL });
            let n = d.invites.len();
            if n > MAX_INVITES {
                d.invites.drain(..n - MAX_INVITES);
            }
        })
        .map_err(|e| e.to_string())?;
    Ok((format!("{PREFIX}{}#{}", a.url(), hex(&secret)), t + INVITE_TTL))
}

fn parse_invite(s: &str) -> Result<(Addr, Vec<u8>), String> {
    let bad = || "That isn’t an invite from a Burrow. It starts with burrow-pair:".to_string();
    let rest = s.trim().strip_prefix(PREFIX).ok_or_else(bad)?;
    let (url, secret) = rest.rsplit_once('#').ok_or_else(bad)?;
    let secret = unhex(secret.trim()).filter(|s| s.len() == 16).ok_or_else(bad)?;
    Ok((parse_url(url)?, secret))
}

#[derive(Serialize, Deserialize)]
struct PairReq {
    invite: String,
    url: String,
    name: String,
    nonce: String,
    mac: String,
}

#[derive(Serialize, Deserialize)]
struct PairResp {
    name: String,
    nonce: String,
    mac: String,
}

/// Join another Burrow with its invite; `our_url` is where it can reach us, if it can.
fn join(st: &AppState, invite: &str, our_url: &str) -> Result<Peer, String> {
    let (them, secret) = parse_invite(invite)?;
    let us = if our_url.trim().is_empty() { String::new() } else { normal_url(our_url)? };
    if let Some(p) = st.fed.peers().into_iter().find(|p| p.url == them.url())
        && call_direct(st.fed.loopback, &p, "hello", Value::Null).is_ok()
    {
        return Err(format!("You’re already connected to {}.", burrow_label(&p.name)));
    }
    let (id, ik) = invite_keys(&secret);
    let na = random::<16>();
    let (name, url) = (our_name(st), us);
    let m = mac(&ik, &[b"pair-req", id.as_bytes(), url.as_bytes(), name.as_bytes(), &na]);
    let hidden = url.is_empty();
    let req = PairReq { invite: id.clone(), url, name, nonce: hex(&na), mac: hex(&m) };
    let body = serde_json::to_vec(&req).unwrap_or_default();
    let (status, ans) = post(&them, "/api/fed/pair", "application/json", &[], &body, st.fed.loopback, PATIENT)?;
    if status == 404 {
        return Err(format!("{} doesn’t know about connecting Burrows. It may need an update.", them.url()));
    }
    if status != 200 && status != 403 && status != 429 {
        return Err(format!("{} didn’t answer like a Burrow.", them.url()));
    }
    if status != 200 {
        let old = if hidden { " If this one is new, their Burrow may need an update first." } else { "" };
        return Err(format!("The invite didn’t work: it may have been used already, or be more than a day old. Ask for a new one.{old}"));
    }
    let r: PairResp = serde_json::from_slice(&ans).map_err(|_| "The other Burrow gave an answer that didn’t make sense.".to_string())?;
    let nb = unhex(&r.nonce).filter(|n| n.len() == 16).ok_or("The other Burrow gave an answer that didn’t make sense.")?;
    let want = mac(&ik, &[b"pair-resp", id.as_bytes(), &na, &nb, r.name.as_bytes()]);
    if !crate::auth::ct_eq(&unhex(&r.mac).unwrap_or_default(), &want) {
        return Err("The answer wasn’t from the Burrow that made this invite.".into());
    }
    let (k, pid) = pair_keys(&ik, &na, &nb);
    let peer = Peer { id: pid, name: clean_name(&r.name), url: them.url(), key: hex(&k), created: now(), moved: None, got: 0, receives: hidden, owner: None, people: Vec::new() };
    for old in st.fed.peers().iter().filter(|x| x.url == peer.url) {
        st.fed.drop_peer(&old.id);
    }
    let p = peer.clone();
    st.fed
        .update(move |d| {
            d.peers.push(p);
        })
        .map_err(|e| e.to_string())?;
    Ok(peer)
}

/// `POST /api/fed/pair`: another Burrow joins with one of our invites.
pub async fn pair(State(st): State<Arc<AppState>>, ip: ClientIp, body: Bytes) -> ApiResult<Json<Value>> {
    if !st.fed.limiter.allow(&ip.0, now()) {
        return Err(crate::users::too_many());
    }
    let refused = || ApiError::forbidden("invite not valid");
    let req: PairReq = serde_json::from_slice(&body).map_err(|_| refused())?;
    // none: it can't be reached from here, and collects what we have for it
    let url = if req.url.is_empty() { String::new() } else { normal_url(&req.url).map_err(|_| refused())? };
    let na = unhex(&req.nonce).filter(|n| n.len() == 16).ok_or_else(refused)?;
    let st2 = st.clone();
    let out = blocking(move || {
        let ours = our_name(&st2);
        st2.fed
            .update(|d| {
                let i = d.invites.iter().position(|i| i.id == req.invite).ok_or_else(refused)?;
                let ik = key32(&d.invites[i].key).ok_or_else(refused)?;
                let want = mac(&ik, &[b"pair-req", req.invite.as_bytes(), req.url.as_bytes(), req.name.as_bytes(), &na]);
                if !crate::auth::ct_eq(&unhex(&req.mac).unwrap_or_default(), &want) {
                    return Err(refused());
                }
                if d.peers.len() >= MAX_PEERS {
                    return Err(ApiError::forbidden("too many connected Burrows"));
                }
                d.invites.remove(i); // used: burnt
                let nb = random::<16>();
                let (k, pid) = pair_keys(&ik, &na, &nb);
                // (another with this address stays: two Burrows may both say http://localhost:8080)
                d.peers.push(Peer { id: pid, name: clean_name(&req.name), url, key: hex(&k), created: now(), moved: None, got: 0, receives: false, owner: None, people: Vec::new() });
                let m = mac(&ik, &[b"pair-resp", req.invite.as_bytes(), &na, &nb, ours.as_bytes()]);
                Ok(json!(PairResp { name: ours.clone(), nonce: hex(&nb), mac: hex(&m) }))
            })
            .map_err(|_| ApiError::internal())?
    })
    .await?;
    line::start(&st);
    Ok(Json(out))
}

// ---------------------------------------------------------------- sealed calls

#[derive(Serialize, Deserialize)]
struct Call {
    ts: u64,
    /// One-time id; the answer is bound to it.
    n: String,
    op: String,
    #[serde(default)]
    args: Value,
}

/// Why a call to a peer didn't give an answer.
#[derive(Debug)]
pub enum CallErr {
    /// Not reachable, or not a Burrow answering.
    Unreachable(String),
    /// It doesn't take our requests anymore (it disconnected us, or the key is wrong).
    Refused,
    /// It answered with an error: its status (404/410 will mean "no longer shared" once
    /// shares go through here) and message.
    #[allow(dead_code)]
    Remote(u16, String),
}

impl CallErr {
    pub fn message(&self, peer: &Peer) -> String {
        match self {
            CallErr::Unreachable(m) => m.clone(),
            CallErr::Refused => format!("{}’s Burrow doesn’t accept this connection anymore. Connect again with a new invite.", peer.name),
            CallErr::Remote(_, m) => m.clone(),
        }
    }
}

/// One sealed request to a peer, and its answer's data.
pub fn call(st: &AppState, peer: &Peer, op: &str, args: Value) -> Result<Value, CallErr> {
    call_in(st, peer, op, args, PATIENT)
}

/// Longest wait for a connection: usually, and in `call_soon`.
const PATIENT: Duration = Duration::from_secs(5);
const SOON: Duration = Duration::from_secs(3);
/// How long `call_soon` leaves a peer alone that couldn't be reached (seconds).
const LEAVE: u64 = 30;
/// Longest wait for an answer, once connected.
const ANSWER: Duration = Duration::from_secs(20);

pub fn away(peer: &Peer) -> CallErr {
    CallErr::Unreachable(format!("{} can’t be reached right now.", if peer.name == "Burrow" { "The other Burrow".into() } else { burrow_label(&peer.name) }))
}

/// `call`, for what does without a peer that isn't there (search, the switcher, a name in Share).
pub fn call_soon(st: &AppState, peer: &Peer, op: &str, args: Value) -> Result<Value, CallErr> {
    if st.fed.down.lock().unwrap().get(&peer.url).is_some_and(|at| now().saturating_sub(*at) < LEAVE) {
        return Err(CallErr::Unreachable(format!("{} can’t be reached right now.", peer.url)));
    }
    call_in(st, peer, op, args, SOON)
}

fn call_in(st: &AppState, peer: &Peer, op: &str, args: Value, wait: Duration) -> Result<Value, CallErr> {
    let f = &st.fed;
    if peer.url.is_empty() {
        return Err(away(peer));
    }
    let r = call_as(f.loopback, peer, op, args, wait, Duration::ZERO);
    if !matches!(r, Err(CallErr::Unreachable(_))) {
        f.down.lock().unwrap().remove(&peer.url);
        f.line.reached(&peer.id);
        return r;
    }
    f.down.lock().unwrap().insert(peer.url.clone(), now());
    r
}

/// Ask every peer at once: each one's answer, in the peers' order.
pub fn ask_peers(st: &AppState, op: &str, args: &Value) -> Vec<(Peer, Result<Value, CallErr>)> {
    std::thread::scope(|sc| {
        let hs: Vec<_> = st.fed.peers().into_iter().filter(|p| !p.receives && !p.url.is_empty()).map(|p| sc.spawn(move || { let r = call_soon(st, &p, op, args.clone()); (p, r) })).collect();
        hs.into_iter().filter_map(|h| h.join().ok()).collect()
    })
}

pub use line::tell;

/// A call that doesn't count towards `down`.
pub fn call_direct(loopback: bool, peer: &Peer, op: &str, args: Value) -> Result<Value, CallErr> {
    call_as(loopback, peer, op, args, PATIENT, Duration::ZERO)
}

/// Collect what `peer` has for us; it may take `hold` to answer.
pub fn call_held(st: &AppState, peer: &Peer, args: Value, hold: Duration) -> Result<Value, CallErr> {
    call_as(st.fed.loopback, peer, "collect", args, PATIENT, hold)
}

fn call_as(loopback: bool, peer: &Peer, op: &str, args: Value, wait: Duration, hold: Duration) -> Result<Value, CallErr> {
    let key = key32(&peer.key).ok_or(CallErr::Refused)?;
    let addr = parse_url(&peer.url).map_err(CallErr::Unreachable)?;
    let n = hex(&random::<16>());
    let plain = serde_json::to_vec(&Call { ts: now(), n: n.clone(), op: op.into(), args }).unwrap_or_default();
    let body = seal(&key, &aad(&[b"req", peer.id.as_bytes()]), &plain);
    let (status, ans) = post_held(&addr, "/api/fed/call", "application/octet-stream", &[("X-Burrow-Peer", &peer.id)], &body, loopback, wait, hold).map_err(CallErr::Unreachable)?;
    if status == 401 || status == 403 {
        return Err(CallErr::Refused);
    }
    if status != 200 {
        return Err(CallErr::Unreachable(format!("{}’s Burrow didn’t answer like a Burrow.", peer.name)));
    }
    // only an answer sealed with our key, for this request, is read
    let plain = open(&key, &aad(&[b"resp", peer.id.as_bytes(), n.as_bytes()]), &ans).ok_or(CallErr::Refused)?;
    let v: Value = serde_json::from_slice(&plain).map_err(|_| CallErr::Refused)?;
    if v["ok"] == json!(true) {
        Ok(v["data"].clone())
    } else {
        let status = v["status"].as_u64().unwrap_or(500) as u16;
        Err(CallErr::Remote(status, v["error"].as_str().unwrap_or("Something went wrong on the other Burrow.").chars().take(300).collect()))
    }
}

/// `POST /api/fed/call`: a sealed request from a peer.
pub async fn incoming(State(st): State<Arc<AppState>>, headers: HeaderMap, body: Bytes) -> Response {
    let refused = || (StatusCode::UNAUTHORIZED, "refused").into_response();
    let Some(pid) = headers.get("x-burrow-peer").and_then(|v| v.to_str().ok()).map(str::to_string) else { return refused() };
    let Some(peer) = st.fed.peer(&pid) else { return refused() };
    if peer.receives {
        return refused();
    }
    let Some(key) = key32(&peer.key) else { return refused() };
    let Some(plain) = open(&key, &aad(&[b"req", pid.as_bytes()]), &body) else { return refused() };
    let Ok(c) = serde_json::from_slice::<Call>(&plain) else { return refused() };
    let t = now();
    if c.ts.abs_diff(t) > SKEW || c.n.len() != 32 {
        return refused();
    }
    {
        let mut seen = st.fed.seen.lock().unwrap();
        seen.retain(|_, at| t.saturating_sub(*at) <= 2 * SKEW);
        if seen.insert(format!("{pid}|{}", c.n), t).is_some() {
            return refused(); // a replay
        }
    }
    let answer = match c.op.as_str() {
        "collect" => {
            note_owner(&st, &peer, &c.args["owner"]);
            let data = st.fed.line.hold(&st, &peer, c.args["got"].as_u64().unwrap_or(0)).await;
            json!({ "ok": true, "data": data })
        }
        // a notice sent directly, which we may have collected already
        op => match c.args["n"].as_u64() {
            Some(n) if NOTICES.contains(&op) => take_notice(&st, &peer, n, op, c.args).await.unwrap_or_else(|| json!({ "ok": true })),
            _ => run(&st, &peer, op, c.args).await,
        },
    };
    let sealed = seal(&key, &aad(&[b"resp", pid.as_bytes(), c.n.as_bytes()]), &serde_json::to_vec(&answer).unwrap_or_default());
    if c.op == "bye" {
        st.fed.drop_peer(&pid);
    }
    ([(header::CONTENT_TYPE, "application/octet-stream")], sealed).into_response()
}

/// What a notice may ask for.
const NOTICES: [&str; 4] = ["offer", "notify", "release", "drop"];

/// Do what `peer`'s notice `n` asks, once. None: we had it.
pub async fn take_notice(st: &Arc<AppState>, peer: &Peer, n: u64, op: &str, args: Value) -> Option<Value> {
    let _one = st.fed.line.taking.lock().await;
    // (as it is now: `peer` may be from before a long wait)
    let peer = st.fed.peer(&peer.id).filter(|p| n > p.got)?;
    let a = if NOTICES.contains(&op) { run(st, &peer, op, args).await } else { json!({ "ok": false, "error": "unknown" }) };
    st.fed.got(&peer.id, n);
    Some(a)
}

type Answer = Result<Value, (u16, String)>;

/// Do what `peer` asks: `{ok, data}` or `{ok, status, error}`.
pub async fn run(st: &Arc<AppState>, peer: &Peer, op: &str, args: Value) -> Value {
    match dispatch(st, peer, op, args).await {
        Ok(data) => json!({ "ok": true, "data": data }),
        Err((status, error)) => json!({ "ok": false, "status": status, "error": error }),
    }
}

fn no(status: u16, msg: &str) -> (u16, String) {
    (status, msg.to_string())
}

/// What a peer may ask for: who we are, goodbye, and (for a share link one of its accounts added)
/// claiming it, unlocking it and the share's own API.
async fn dispatch(st: &Arc<AppState>, peer: &Peer, op: &str, args: Value) -> Answer {
    let token = args["token"].as_str().unwrap_or("").to_string();
    match op {
        "hello" => Ok(json!({ "name": our_name(st), "version": env!("CARGO_PKG_VERSION") })),
        "bye" => Ok(Value::Null),
        "moved" => moved(st, peer, args["url"].as_str().unwrap_or("")),
        "claim" => claim(st, peer, &token, &args),
        "unlock" => unlock(st, peer, &token, args["password"].as_str().unwrap_or(""), &args).await,
        "api" => api(st, peer, &token, &args).await,
        "drop" => drop_link(st, peer, &token),
        "lookup" => lookup(st, peer, args["username"].as_str().unwrap_or("")),
        "offer" => crate::remote::offered(st, peer, &token, &args),
        "notify" => crate::remote::notified(st, peer, &token, &args),
        "release" => {
            crate::remote::released(st, &peer.id, &token);
            Ok(Value::Null)
        }
        _ => Err(no(404, "This Burrow doesn’t know that request. It may need an update.")),
    }
}

/// `moved {url}`: the peer's new address. Kept as a suggestion: only our owner switches to it, so
/// a peer can't point this Burrow at some other address on our network by itself.
fn moved(st: &AppState, peer: &Peer, url: &str) -> Answer {
    let url = normal_url(url).map_err(|e| no(400, &e))?;
    let pid = peer.id.clone();
    st.fed
        .update(|d| d.peers.iter_mut().filter(|p| p.id == pid).for_each(|p| p.moved = (p.url != url && !p.url.is_empty()).then(|| url.clone())))
        .map_err(|_| no(500, "Couldn’t save that on the other Burrow."))?;
    Ok(Value::Null)
}

/// Switch peer `p` to address `url`, once a sealed hello there proves it's the same Burrow.
fn readdress(st: &AppState, p: &Peer, url: &str) -> Result<Peer, String> {
    let url = normal_url(url)?;
    parse_url(&url)?;
    if st.fed.peers().iter().any(|x| x.id != p.id && x.url == url) {
        return Err("Another connected Burrow has that address.".into());
    }
    let mut next = p.clone();
    next.url = url.clone();
    // only the Burrow holding our pair key can answer this, and it has to be at that address
    call_direct(st.fed.loopback, &next, "hello", Value::Null).map_err(|e| match e {
        CallErr::Refused => format!("Something answers at {url}, but it isn’t {}’s Burrow.", p.name),
        e => format!("{} isn’t answering at {url}: {}", p.name, e.message(&next)),
    })?;
    next.moved = None;
    st.fed.update(|d| d.peers.iter_mut().filter(|x| x.id == p.id).for_each(|x| (x.url, x.moved) = (url.clone(), None))).map_err(|e| e.to_string())?;
    Ok(next)
}

/// A share link, as long as it's this peer's (or nobody's yet, when claiming it).
fn share_of(st: &AppState, peer: &Peer, token: &str) -> Result<crate::shares::Share, (u16, String)> {
    let s = st.find_share(token).ok_or_else(|| no(404, "This link doesn’t work anymore. It may have been removed or have expired."))?;
    if s.taken.is_some() {
        return Err(no(409, "This link has already been claimed."));
    }
    match &s.claimed {
        Some(p) if *p != peer.id => Err(no(409, "This link has already been added to another Burrow.")),
        _ => Ok(s),
    }
}

/// An account on a peer.
struct Who {
    username: String,
    name: String,
    /// Its id there (Burrows before 0.22 don't say).
    account: Option<String>,
}

impl Who {
    /// Whether share `s` is with this account.
    fn has(&self, s: &crate::shares::Share) -> bool {
        match (&s.to_account, &self.account) {
            (Some(a), Some(b)) => a == b,
            // an owner without a username is "owner", and may have picked one since
            (_, Some(b)) if b == crate::shares::TO_OWNER && s.to_remote.as_deref() == Some(b.as_str()) => true,
            _ => s.to_remote.as_deref() == Some(self.username.as_str()),
        }
    }

    /// Note who share `s` is with, as they're called now.
    fn note(&self, s: &mut crate::shares::Share) {
        s.to_remote = Some(self.username.clone());
        if self.account.is_some() {
            s.to_account = self.account.clone();
        }
    }
}

/// An account's id, as another Burrow says it.
pub fn account_id(v: &Value) -> Option<String> {
    v["account"].as_str().filter(|a| *a == crate::shares::TO_OWNER || crate::users::valid_id(a)).map(str::to_string)
}

/// Who a peer's request is for, from its `{username, name, account?}`.
fn who_of(args: &Value) -> Option<Who> {
    let un = args["username"].as_str()?.trim().to_ascii_lowercase();
    if un.is_empty() || un.len() > 64 || !un.chars().all(|c| c.is_ascii_alphanumeric() || "._-".contains(c)) {
        return None;
    }
    let name = person_name(args["name"].as_str().unwrap_or(""));
    Some(Who { name: if name.is_empty() { un.clone() } else { name }, username: un, account: account_id(args) })
}

/// Link `s` becomes a share with account `who` on `peer`, as if shared by username: its items
/// go into the sharer's share with them if there is one (and the link is used up), or the link
/// itself becomes that share. No password or expiry, as for every account share. The token the
/// peer keeps, and what it says about it.
fn to_person(st: &AppState, peer: &Peer, s: &crate::shares::Share, who: &Who) -> Answer {
    let saving = |_| no(500, "Couldn’t save that on the other Burrow.");
    let items = if s.is_person() { s.items.clone() } else { vec![crate::shares_api::new_item(st, s.path.clone(), s.perm).map_err(|e| no(e.status.as_u16(), &e.msg))?] };
    let (t, pid) = (s.token.clone(), peer.id.clone());
    let mut kept = None;
    crate::api::update_shares(st, |v| {
        let them = v.iter().position(|x| x.token != t && x.by == s.by && x.to_remote.is_some() && who.has(x) && x.claimed.as_deref() == Some(pid.as_str()) && x.taken.is_none());
        match them {
            Some(i) => {
                for it in items.clone() {
                    crate::shares_api::add_item(&mut v[i].items, it);
                }
                who.note(&mut v[i]);
                kept = Some(v[i].token.clone());
                v.iter_mut().filter(|x| x.token == t).for_each(|x| x.taken = Some(format!("{}@{pid}", who.username)));
            }
            None => {
                for x in v.iter_mut().filter(|x| x.token == t) {
                    x.items = items.clone();
                    (x.path, x.is_dir, x.invite) = (String::new(), false, false);
                    (x.password, x.expires_at) = (None, None);
                    x.name = Some(who.name.clone());
                    who.note(x);
                    x.claimed = Some(pid.clone());
                    kept = Some(t.clone());
                }
            }
        }
        kept.is_some()
    })
    .map_err(saving)?;
    crate::notify::claimed(st, s, &format!("{} · {}", who.name, burrow_label(&peer.name)));
    let from = st.users.lock().unwrap().display_name(s.by.as_deref());
    Ok(json!({ "kind": "person", "name": from, "perm": s.perm, "locked": false, "token": kept }))
}

/// `claim {token, username?, name?}`: the link is for this peer from now on. With who is adding
/// it, it becomes a share with that account there (a password link: once it's unlocked); without
/// (an older Burrow), the link works only through this peer. What it is.
fn claim(st: &AppState, peer: &Peer, token: &str, args: &Value) -> Answer {
    let s = share_of(st, peer, token)?;
    if s.to_remote.is_some() {
        if who_of(args).is_some_and(|w| !w.has(&s)) {
            return Err(no(409, "This link has already been claimed."));
        }
        let from = st.users.lock().unwrap().display_name(s.by.as_deref());
        return Ok(json!({ "kind": "person", "name": from, "perm": s.perm, "locked": false, "token": s.token }));
    }
    if let Some(who) = who_of(args)
        && s.password.is_none()
        && (s.is_person() || !s.path.is_empty())
    {
        return to_person(st, peer, &s, &who);
    }
    if s.claimed.is_none() {
        let (t, pid) = (token.to_string(), peer.id.clone());
        crate::api::update_shares(st, |all| {
            all.iter_mut().filter(|x| x.token == t).for_each(|x| x.claimed = Some(pid.clone()));
            true
        })
        .map_err(|_| no(500, "Couldn’t save that on the other Burrow."))?;
    }
    Ok(json!({
        "kind": if s.is_person() { "person" } else if s.is_dir { "dir" } else { "file" },
        "name": if s.is_person() { None } else { Some(s.label()) },
        "perm": s.perm,
        "locked": s.password.is_some(),
    }))
}

/// `drop {token}`: the peer's account removed a link it added: it can be added again (by anyone
/// it was sent to), as before it was added.
fn drop_link(st: &AppState, peer: &Peer, token: &str) -> Answer {
    let (t, pid) = (token.to_string(), peer.id.clone());
    crate::api::update_shares(st, |all| {
        let mut changed = false;
        // (shared with one of its accounts: there's no link to free)
        for s in all.iter_mut().filter(|s| s.token == t && s.claimed.as_deref() == Some(pid.as_str()) && s.to_remote.is_none()) {
            s.claimed = None;
            changed = true;
        }
        changed
    })
    .map_err(|_| no(500, "Couldn’t save that on the other Burrow."))?;
    Ok(Value::Null)
}

/// Our owner, as a one-way peer may know them.
pub fn our_owner(st: &AppState, peer: &Peer) -> Option<Owner> {
    peer.receives.then(|| {
        let u = st.users.lock().unwrap();
        Owner { username: u.owner.username.clone().unwrap_or_else(|| crate::shares::TO_OWNER.into()), name: u.display_name(None) }
    })
}

fn note_owner(st: &AppState, peer: &Peer, v: &Value) {
    let Some(w) = who_of(v).filter(|_| peer.url.is_empty()) else { return };
    let owner = Some(Owner { username: w.username, name: w.name });
    if owner != peer.owner
        && let Err(e) = st.fed.update(|d| d.peers.iter_mut().filter(|p| p.id == peer.id).for_each(|p| p.owner = owner.clone()))
    {
        eprintln!("burrow: saving a connected Burrow: {e}");
    }
}

/// The account called `username` on `peer`: its id there and name. On a one-way peer only its owner
/// and those already shared with are known.
pub fn find_person(st: &AppState, peer: &Peer, username: &str, soon: bool) -> Result<Option<(Option<String>, String)>, CallErr> {
    let args = json!({ "username": username });
    let e = match if soon { call_soon(st, peer, "lookup", args) } else { call(st, peer, "lookup", args) } {
        Ok(v) => return Ok((v["exists"] == json!(true)).then(|| (account_id(&v), person_name(v["name"].as_str().unwrap_or(""))))),
        Err(e @ CallErr::Unreachable(_)) => e,
        Err(e) => return Err(e),
    };
    if let Some(o) = peer.owner.as_ref().filter(|o| o.username == username) {
        return Ok(Some((Some(crate::shares::TO_OWNER.into()), o.name.clone())));
    }
    let shares = st.shares.lock().unwrap();
    let s = shares.iter().find(|s| s.claimed.as_deref() == Some(peer.id.as_str()) && s.to_remote.as_deref() == Some(username) && s.taken.is_none());
    match s {
        Some(s) => Ok(Some((s.to_account.clone(), s.name.clone().unwrap_or_default()))),
        None => Err(e),
    }
}

/// `lookup {username}`: whether an account here has exactly this username, and its name, so the
/// peer's people can share with it. 20 a minute per peer, as for our own accounts.
fn lookup(st: &AppState, peer: &Peer, username: &str) -> Answer {
    if !st.lookup_limiter.allow(&format!("peer|{}", peer.id), now()) {
        return Err(no(429, "Too many lookups. Wait a minute, then try again."));
    }
    let u = st.users.lock().unwrap();
    Ok(match u.account(username) {
        Some(a) => json!({ "exists": true, "account": a, "name": u.display_name((a != crate::shares::TO_OWNER).then_some(a.as_str())) }),
        None => json!({ "exists": false }),
    })
}

/// `unlock {token, password}`: a password link's session, kept by the peer (no cookie).
async fn unlock(st: &AppState, peer: &Peer, token: &str, password: &str, args: &Value) -> Answer {
    let s = share_of(st, peer, token)?;
    let Some(pw) = s.password.clone() else { return Ok(json!({ "session": null })) };
    let _g = st.auth_lock.lock().await;
    let typed = password.to_string();
    let good = tokio::task::spawn_blocking(move || crate::auth::verify_share_password(&pw, &typed)).await.unwrap_or(false);
    if !good {
        tokio::time::sleep(Duration::from_secs(1)).await;
        return Err(no(401, "That password isn’t right."));
    }
    // unlocked by the account that added it: from now on it's a share with them
    if let Some(who) = who_of(args)
        && s.to_remote.is_none()
        && (s.is_person() || !s.path.is_empty())
    {
        let mut v = to_person(st, peer, &s, &who)?;
        v["session"] = Value::Null;
        return Ok(v);
    }
    Ok(json!({ "session": st.new_session(crate::auth::SessionKind::Share(s.token.clone())) }))
}

/// What a peer may call on a share's API: reading, and editing where the link allows it.
pub const API: &[(&str, &str)] = &[
    ("GET", "/api/share-info"),
    ("GET", "/api/tree"),
    ("GET", "/api/note"),
    ("GET", "/api/note/version"),
    ("GET", "/api/file"),
    ("GET", "/api/refs"),
    ("GET", "/api/text"),
    ("GET", "/api/props"),
    ("GET", "/api/base-rows"),
    ("GET", "/api/history"),
    ("GET", "/api/history/version"),
    ("GET", "/api/comments"),
    ("GET", "/api/people"),
    ("GET", "/api/search"),
    ("GET", "/api/search/facets"),
    ("POST", "/api/comments"),
    ("PUT", "/api/note"),
    ("PUT", "/api/text"),
    ("POST", "/api/note"),
    ("POST", "/api/folder"),
    ("POST", "/api/move"),
    ("POST", "/api/delete"),
    ("GET", "/api/trash"),
    ("GET", "/api/trash/note"),
    ("GET", "/api/trash/tree"),
    ("POST", "/api/trash/restore"),
    ("POST", "/api/heading-renamed"),
    ("POST", "/api/upload"),
];

/// `api {token, session?, method, path, query?, body?}`: one call to the share's API, run through
/// our own router as the link (its permissions, expiry and version checks apply as for a browser).
/// The answer: `{status, type, body}` (body base64).
async fn api(st: &Arc<AppState>, peer: &Peer, token: &str, args: &Value) -> Answer {
    let s = share_of(st, peer, token)?;
    if s.claimed.as_deref() != Some(peer.id.as_str()) {
        return Err(no(403, "Add the link first."));
    }
    if s.to_remote.is_some() && let Some(who) = who_of(args) {
        if !who.has(&s) {
            return Err(no(410, "This was shared with someone else."));
        }
        let mut now = s.clone();
        who.note(&mut now);
        if (&now.to_remote, &now.to_account) != (&s.to_remote, &s.to_account) {
            crate::api::update_shares(st, |v| {
                v.iter_mut().filter(|x| x.token == s.token).for_each(|x| who.note(x));
                true
            })
            .map_err(|_| no(500, "Couldn’t save that on the other Burrow."))?;
        }
    }
    let method = args["method"].as_str().unwrap_or("GET").to_ascii_uppercase();
    let path = args["path"].as_str().unwrap_or("");
    if !API.iter().any(|(m, p)| *m == method && *p == path) {
        return Err(no(403, "That isn’t something a connected Burrow can do."));
    }
    let query = args["query"].as_str().unwrap_or("");
    if query.chars().any(|c| c.is_control() || c == ' ' || c == '#') {
        return Err(no(400, "bad query"));
    }
    let body = match args["body"].as_str() {
        Some(b) => crate::push::b64d(b).ok_or_else(|| no(400, "bad body"))?,
        None => Vec::new(),
    };
    let uri = if query.is_empty() { path.to_string() } else { format!("{path}?{query}") };
    let mut req = axum::http::Request::builder()
        .method(method.as_str())
        .uri(uri)
        .header(crate::auth::SHARE_HEADER, &s.token)
        .header(INTERNAL, format!("{}:{}", st.fed.internal, peer.id))
        // checked as for a browser's upload; the peer's own account checked the request already
        .header("x-requested-with", "burrow")
        .header(WHO, crate::push::b64e(person_name(args["who"].as_str().unwrap_or("")).as_bytes()))
        .header(header::CONTENT_TYPE, args["type"].as_str().unwrap_or("application/json"));
    if let Some(tag) = args["etag"].as_str() {
        req = req.header(header::IF_NONE_MATCH, tag);
    }
    if let Some(sess) = args["session"].as_str().filter(|x| !x.is_empty()) {
        req = req.header(header::COOKIE, format!("{}={sess}", crate::auth::share_cookie_name(&s.token)));
    }
    let req = req.body(axum::body::Body::from(body)).map_err(|_| no(400, "bad request"))?;
    let mut svc = crate::router(st.clone());
    std::future::poll_fn(|cx| tower_service::Service::<axum::http::Request<axum::body::Body>>::poll_ready(&mut svc, cx)).await.map_err(|_| no(500, "busy"))?;
    let res = tower_service::Service::call(&mut svc, req).await.map_err(|_| no(500, "Something went wrong on the other Burrow."))?;
    let status = res.status().as_u16();
    let ctype = res.headers().get(header::CONTENT_TYPE).and_then(|v| v.to_str().ok()).unwrap_or("").to_string();
    let etag = res.headers().get(header::ETAG).and_then(|v| v.to_str().ok()).map(str::to_string);
    let bytes = axum::body::to_bytes(res.into_body(), MAX_ANSWER * 3 / 4).await.map_err(|_| no(413, "That is too big to send to another Burrow."))?;
    Ok(json!({ "status": status, "type": ctype, "etag": etag, "body": crate::push::b64e(&bytes) }))
}

// ---------------------------------------------------------------- the owner's API

/// `GET /api/fed`: connected Burrows and open invites (the owner).
pub async fn list(State(st): State<Arc<AppState>>, headers: HeaderMap) -> ApiResult<Json<Value>> {
    st.require_owner(&headers)?;
    let d = st.fed.data.lock().unwrap();
    let t = now();
    Ok(Json(json!({
        "peers": d.peers.iter().map(|p| json!({ "id": p.id, "name": p.name, "url": p.url, "created": p.created, "moved": p.moved, "receives": p.receives })).collect::<Vec<_>>(),
        "invites": d.invites.iter().filter(|i| i.expires > t).map(|i| json!({ "id": i.id, "created": i.created, "expires": i.expires })).collect::<Vec<_>>(),
    })))
}

#[derive(Deserialize)]
pub struct Change {
    op: String,
    #[serde(default)]
    url: String,
    #[serde(default)]
    invite: String,
    #[serde(default)]
    id: String,
}

/// `POST /api/fed {op}` (the owner): `invite {url}`, `join {invite, url?}`, `check {id}`,
/// `remove {id}`, `cancel {id}` (an invite), `address {id, url}` (a peer's new address, checked
/// there first), `ignore-move {id}`, `moved {url}` (tell every peer this Burrow's new address).
pub async fn change(State(st): State<Arc<AppState>>, headers: HeaderMap, J(b): J<Change>) -> ApiResult<Json<Value>> {
    st.require_owner(&headers)?;
    let st2 = st.clone();
    let out = blocking(move || {
        let st = &*st2;
        let peer = || st.fed.peer(&b.id).ok_or_else(|| ApiError::not_found("not connected"));
        let io = |e: io::Error| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, e.to_string());
        match b.op.as_str() {
            "invite" => {
                let (invite, expires) = make_invite(st, &b.url).map_err(ApiError::bad)?;
                Ok(json!({ "invite": invite, "expires": expires }))
            }
            "join" => {
                let p = join(st, &b.invite, &b.url).map_err(ApiError::bad)?;
                Ok(json!({ "id": p.id, "name": p.name, "url": p.url, "created": p.created }))
            }
            "check" => {
                let p = peer()?;
                if p.url.is_empty() {
                    return Ok(if st.fed.line.is_open(&p.id) { json!({ "ok": true, "name": p.name }) } else { json!({ "ok": false, "error": away(&p).message(&p) }) });
                }
                match call(st, &p, "hello", Value::Null) {
                    Ok(v) => {
                        let name = clean_name(v["name"].as_str().unwrap_or(&p.name));
                        if name != p.name {
                            let n2 = name.clone();
                            st.fed.update(|d| d.peers.iter_mut().filter(|x| x.id == p.id).for_each(|x| x.name = n2.clone())).map_err(io)?;
                        }
                        Ok(json!({ "ok": true, "name": name, "version": v["version"] }))
                    }
                    Err(e) => Ok(json!({ "ok": false, "error": e.message(&p) })),
                }
            }
            "remove" => {
                let p = peer()?;
                // tell the other side (if it can be reached); forgotten here either way
                let told = call(st, &p, "bye", Value::Null).is_ok();
                st.fed.drop_peer(&p.id);
                Ok(json!({ "ok": true, "told": told }))
            }
            "address" => {
                let p = peer()?;
                let n = readdress(st, &p, &b.url).map_err(ApiError::bad)?;
                Ok(json!({ "id": n.id, "name": n.name, "url": n.url }))
            }
            "ignore-move" => {
                let p = peer()?;
                st.fed.update(|d| d.peers.iter_mut().filter(|x| x.id == p.id).for_each(|x| x.moved = None)).map_err(io)?;
                Ok(json!({ "ok": true }))
            }
            "moved" => {
                let url = normal_url(&b.url).map_err(ApiError::bad)?;
                let all = ask_peers(st, "moved", &json!({ "url": url }));
                let told: Vec<&String> = all.iter().filter(|(_, r)| r.is_ok()).map(|(p, _)| &p.name).collect();
                // one-way: they know our address, and we can't reach them
                let untold: Vec<String> = st.fed.peers().into_iter().filter(|p| p.url.is_empty()).map(|p| p.name).collect();
                Ok(json!({ "told": told, "of": all.len(), "untold": untold }))
            }
            "cancel" => {
                st.fed.update(|d| d.invites.retain(|i| i.id != b.id)).map_err(io)?;
                Ok(json!({ "ok": true }))
            }
            _ => Err(ApiError::bad("unknown op")),
        }
    })
    .await?;
    line::start(&st);
    Ok(Json(out))
}

#[cfg(test)]
pub fn test_invite(st: &AppState, url: &str) -> String {
    make_invite(st, url).unwrap().0
}

#[cfg(test)]
pub fn test_join(st: &AppState, invite: &str, url: &str) -> Peer {
    join(st, invite, url).unwrap()
}

#[cfg(test)]
pub mod tests {
    use super::*;

    #[test]
    fn addresses_are_checked_and_written_one_way() {
        let a = parse_url("http://Anna.local:8080/burrow/").unwrap();
        assert_eq!(a, Addr { tls: false, host: "anna.local".into(), port: 8080, prefix: "/burrow".into() });
        assert_eq!(a.url(), "http://anna.local:8080/burrow");
        assert_eq!(parse_url("http://100.64.1.2").unwrap().url(), "http://100.64.1.2");
        assert_eq!(parse_url("http://[fd00::1]:9000").unwrap().url(), "http://[fd00::1]:9000");
        let a = parse_url("https://Notes.example:443/burrow/").unwrap();
        assert_eq!((a.tls, a.port, a.url().as_str(), a.host_port().as_str()), (true, 443, "https://notes.example/burrow", "notes.example"));
        assert_eq!(parse_url("https://notes.example:8443").unwrap().url(), "https://notes.example:8443");
        assert_eq!(parse_url("http://notes.example:443").unwrap().url(), "http://notes.example:443");
        for bad in ["https://", "https://u:p@a", "ftp://a", "http://u:p@a", "http://", "http://a:0", "http://a:99999", "http://a b", "http://a/../x", "a.example"] {
            assert!(parse_url(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn only_allowed_networks() {
        let ok = |s: &str| ip_ok(s.parse().unwrap(), false);
        for s in ["192.168.1.10", "10.0.0.2", "100.101.102.103", "172.16.0.1", "203.0.113.5", "fd00::1", "2001:db8::1"] {
            assert!(ok(s), "{s}");
        }
        for s in ["127.0.0.1", "169.254.1.1", "0.0.0.0", "0.1.2.3", "224.0.0.1", "255.255.255.255", "::1", "::", "fe80::1", "ff02::1", "::ffff:127.0.0.1"] {
            assert!(!ok(s), "{s}");
        }
        assert!(ip_ok("127.0.0.1".parse().unwrap(), true));
    }

    #[test]
    fn sealing_round_trips_and_binds() {
        let k = random::<32>();
        let s = seal(&k, b"a", b"hello");
        assert_eq!(open(&k, b"a", &s).unwrap(), b"hello");
        assert!(open(&k, b"b", &s).is_none(), "other aad");
        assert!(open(&random::<32>(), b"a", &s).is_none(), "other key");
        let mut t = s.clone();
        t[30] ^= 1;
        assert!(open(&k, b"a", &t).is_none(), "tampered");
        assert!(open(&k, b"a", &s[..20]).is_none(), "short");
    }

    #[test]
    fn both_sides_derive_the_same_pair() {
        let secret = random::<16>();
        let (id, ik) = invite_keys(&secret);
        let (na, nb) = (random::<16>(), random::<16>());
        assert_eq!(pair_keys(&ik, &na, &nb), pair_keys(&invite_keys(&secret).1, &na, &nb));
        assert_ne!(pair_keys(&ik, &na, &nb).0, pair_keys(&ik, &nb, &na).0);
        assert_eq!(id.len(), 32);
        let inv = format!("{PREFIX}http://anna.local:8080#{}", hex(&secret));
        let (a, s) = parse_invite(&inv).unwrap();
        assert_eq!((a.url(), s), ("http://anna.local:8080".to_string(), secret.to_vec()));
        assert!(parse_invite("burrow-pair:http://a#1234").is_err());
        assert!(parse_invite("http://a#00112233445566778899aabbccddeeff").is_err());
    }

    /// A Burrow on a free local port, with its owner's name.
    async fn server(name: &str) -> (Arc<AppState>, String) {
        let dir = std::env::temp_dir().join(format!("burrow-fed-{}", crate::auth::random_hex(6)));
        std::fs::create_dir_all(&dir).unwrap();
        let st = Arc::new(crate::test_state(&dir));
        st.users.lock().unwrap().owner.name = name.into();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let app = crate::router(st.clone());
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        (st, url)
    }

    async fn run<T: Send + 'static>(f: impl FnOnce() -> T + Send + 'static) -> T {
        tokio::task::spawn_blocking(f).await.unwrap()
    }

    #[tokio::test]
    async fn two_burrows_pair_talk_and_part() {
        let ((anna, anna_url), (bo, bo_url)) = (server("Anna").await, server("Bo").await);
        let (a2, u2) = (anna.clone(), anna_url.clone());
        let (invite, _) = run(move || make_invite(&a2, &u2)).await.unwrap();
        assert!(invite.starts_with(&format!("{PREFIX}{anna_url}#")));
        assert!(!std::fs::read_to_string(anna.root.join(".burrow/peers.json")).unwrap().contains(invite.rsplit('#').next().unwrap()), "the secret isn't kept");

        let (b2, i2, bu) = (bo.clone(), invite.clone(), bo_url.clone());
        let peer = run(move || join(&b2, &i2, &bu)).await.unwrap();
        assert_eq!((peer.name.as_str(), peer.url.as_str()), ("Anna", anna_url.as_str()));
        let theirs = anna.fed.peers();
        assert_eq!(theirs.len(), 1);
        assert_eq!((theirs[0].id.as_str(), theirs[0].key.as_str(), theirs[0].name.as_str(), theirs[0].url.as_str()), (peer.id.as_str(), peer.key.as_str(), "Bo", bo_url.as_str()));
        assert!(anna.fed.data.lock().unwrap().invites.is_empty(), "the invite is burnt");

        // a used invite doesn't work again
        let (b2, i2, bu) = (bo.clone(), invite.clone(), bo_url.clone());
        assert!(run(move || join(&b2, &i2, &bu)).await.unwrap_err().contains("already connected"));
        let (carl, carl_url) = server("Carl").await;
        assert!(run(move || join(&carl, &invite, &carl_url)).await.unwrap_err().contains("didn’t work"));

        // the sealed channel
        let (b2, p2) = (bo.clone(), peer.clone());
        let v = run(move || call(&b2, &p2, "hello", Value::Null)).await.unwrap();
        assert_eq!(v["name"], "Anna");
        let (b2, p2) = (bo.clone(), peer.clone());
        assert!(matches!(run(move || call(&b2, &p2, "nope", Value::Null)).await, Err(CallErr::Remote(404, _))));

        // a wrong key, a replay, an old request: refused
        let mut wrong = peer.clone();
        wrong.key = hex(&random::<32>());
        let b2 = bo.clone();
        assert!(matches!(run(move || call(&b2, &wrong, "hello", Value::Null)).await, Err(CallErr::Refused)));
        let key = key32(&peer.key).unwrap();
        let raw = |ts: u64, n: &str| seal(&key, &aad(&[b"req", peer.id.as_bytes()]), &serde_json::to_vec(&Call { ts, n: n.into(), op: "hello".into(), args: Value::Null }).unwrap());
        let a = parse_url(&anna_url).unwrap();
        let send = |body: Vec<u8>| {
            let (a, id) = (Addr { tls: false, host: a.host.clone(), port: a.port, prefix: String::new() }, peer.id.clone());
            async move { run(move || post(&a, "/api/fed/call", "application/octet-stream", &[("X-Burrow-Peer", &id)], &body, true, PATIENT).unwrap().0).await }
        };
        let n = hex(&random::<16>());
        assert_eq!(send(raw(now(), &n)).await, 200);
        assert_eq!(send(raw(now(), &n)).await, 401, "replay");
        assert_eq!(send(raw(now() - 2 * SKEW, &hex(&random::<16>()))).await, 401, "too old");

        // Bo disconnects: Anna forgets Bo too, and the key stops working
        let (b2, p2) = (bo.clone(), peer.clone());
        run(move || call(&b2, &p2, "bye", Value::Null)).await.unwrap();
        assert!(anna.fed.peers().is_empty());
        let (b2, p2) = (bo.clone(), peer.clone());
        assert!(matches!(run(move || call(&b2, &p2, "hello", Value::Null)).await, Err(CallErr::Refused)));
    }

    #[tokio::test]
    async fn a_burrow_moves_to_a_new_address() {
        let ((anna, anna_url), (bo, bo_url), (_carl, carl_url)) = (server("Anna").await, server("Bo").await, server("Carl").await);
        let (a2, u2) = (anna.clone(), anna_url.clone());
        let (invite, _) = run(move || make_invite(&a2, &u2)).await.unwrap();
        let (b2, bu) = (bo.clone(), bo_url.clone());
        let peer = run(move || join(&b2, &invite, &bu)).await.unwrap();
        // Anna's Burrow now also answers on a new port
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let new_url = format!("http://{}", listener.local_addr().unwrap());
        let app = crate::router(anna.clone());
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        // she tells Bo's Burrow: a suggestion there, not a switch
        let (a2, nu) = (anna.clone(), new_url.clone());
        let bo_peer = anna.fed.peers()[0].clone();
        run(move || call(&a2, &bo_peer, "moved", json!({ "url": nu }))).await.unwrap();
        let p = bo.fed.peer(&peer.id).unwrap();
        assert_eq!((p.url.as_str(), p.moved.as_deref()), (anna_url.as_str(), Some(new_url.as_str())));
        // another Burrow at an address: not hers, refused
        let (b2, p2, cu) = (bo.clone(), p.clone(), carl_url.clone());
        assert!(run(move || readdress(&b2, &p2, &cu)).await.unwrap_err().contains("isn’t Anna’s Burrow"));
        // nothing at all there
        let (b2, p2) = (bo.clone(), p.clone());
        assert!(run(move || readdress(&b2, &p2, "http://127.0.0.1:9")).await.unwrap_err().contains("isn’t answering"));
        // the new address: checked, then used
        let (b2, p2, nu) = (bo.clone(), p.clone(), new_url.clone());
        run(move || readdress(&b2, &p2, &nu)).await.unwrap();
        let p = bo.fed.peer(&peer.id).unwrap();
        assert_eq!((p.url.as_str(), p.moved.as_deref()), (new_url.as_str(), None));
        let (b2, p2) = (bo.clone(), p.clone());
        assert_eq!(run(move || call(&b2, &p2, "hello", Value::Null)).await.unwrap()["name"], "Anna");
    }

    /// A peer "x" of `st` whose server answers each call (op, args, how many came before) with `answer`.
    pub async fn stand_in(st: &Arc<AppState>, got: u64, answer: fn(&str, &Value, usize) -> Value) -> (Peer, Arc<Mutex<Vec<String>>>) {
        let (key, seen) = ([7u8; 32], Arc::new(Mutex::new(Vec::new())));
        let s2 = seen.clone();
        let app = axum::Router::new().route("/api/fed/call", axum::routing::post(move |body: Bytes| {
            let seen = s2.clone();
            async move {
                let c: Call = serde_json::from_slice(&open(&key, &aad(&[b"req", b"x"]), &body).unwrap()).unwrap();
                let i = { let mut s = seen.lock().unwrap(); s.push(c.op.clone()); s.len() - 1 };
                seal(&key, &aad(&[b"resp", b"x", c.n.as_bytes()]), &serde_json::to_vec(&answer(&c.op, &c.args, i)).unwrap())
            }
        }));
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", l.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(l, app).await.unwrap() });
        let p = Peer { id: "x".into(), name: "X".into(), url, key: hex(&key), created: 0, moved: None, got, receives: false, owner: None, people: Vec::new() };
        st.fed.update(|d| d.peers.push(p.clone())).unwrap();
        (p, seen)
    }

    #[tokio::test]
    async fn a_burrow_that_answers_at_once_every_time_is_asked_less() {
        for (answer, most) in [
            ((|_, _, _| json!({ "ok": true, "data": { "notices": [{ "n": 1, "op": "offer", "args": {} }] } })) as fn(&str, &Value, usize) -> Value, 1),
            (|_, _, i| json!({ "ok": true, "data": { "notices": [{ "n": 100 + i, "op": "offer", "args": {} }] } }), 21),
        ] {
            let (bo, _) = server("Bo").await;
            let (_, seen) = stand_in(&bo, 50, answer).await;
            line::start(&bo);
            tokio::time::sleep(Duration::from_millis(1500)).await;
            assert!((1..=most).contains(&seen.lock().unwrap().len()), "{}", seen.lock().unwrap().len());
            bo.fed.drop_peer("x");
        }
    }

    #[tokio::test]
    async fn an_older_burrow_gets_what_waited_once_its_back() {
        let (bo, _) = server("Bo").await;
        let (p, seen) = stand_in(&bo, 0, |op, _, _| if op == "collect" { json!({ "ok": false, "status": 404, "error": "?" }) } else { json!({ "ok": true }) }).await;
        // (queued while it was off)
        tell(&bo, Peer { url: String::new(), ..p }, "notify", json!({}));
        line::start(&bo);
        for _ in 0..100 {
            if seen.lock().unwrap().len() > 1 { break }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert_eq!(*seen.lock().unwrap(), ["collect", "notify"]);
        bo.fed.drop_peer("x");
    }

    #[tokio::test]
    async fn notices_are_taken_one_at_a_time() {
        let (bo, _) = server("Bo").await;
        let (p, _) = stand_in(&bo, 0, |_, _, _| json!({ "ok": true })).await;
        let one = bo.fed.line.taking.lock().await;
        let more = take_notice(&bo, &p, 1, "release", json!({}));
        tokio::pin!(more);
        assert!(tokio::time::timeout(Duration::from_millis(50), &mut more).await.is_err());
        drop(one);
        assert!(more.await.is_some());
        assert!(take_notice(&bo, &p, 1, "release", json!({})).await.is_none());
    }

    #[tokio::test]
    async fn a_refused_collect_is_tried_again_soon() {
        // (the one joining may not have saved the connection yet when the other first asks)
        let ((anna, _), (bo, bo_url)) = (server("Anna").await, server("Bo").await);
        let p = Peer { id: "x".into(), name: "Bo".into(), url: bo_url, key: hex(&[7u8; 32]), created: 0, moved: None, got: 0, receives: false, owner: None, people: Vec::new() };
        anna.fed.update(|d| d.peers.push(p.clone())).unwrap();
        line::start(&anna);
        tokio::time::sleep(Duration::from_millis(300)).await;
        bo.fed.update(|d| d.peers.push(Peer { url: String::new(), ..p })).unwrap();
        for _ in 0..400 {
            if bo.fed.line.is_open("x") { return }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        panic!("not asked again");
    }

    #[tokio::test]
    async fn a_notice_sent_directly_and_collected_counts_once() {
        let ((anna, anna_url), (bo, bo_url)) = (server("Anna").await, server("Bo").await);
        let (a2, b2) = (anna.clone(), bo.clone());
        run(move || join(&b2, &make_invite(&a2, &anna_url).unwrap().0, &bo_url)).await.unwrap();
        let p = anna.fed.peers()[0].clone();
        bo.fed.got(&p.id, 10);
        for (n, ok) in [(10, true), (11, false)] {
            let p = p.clone();
            // the offer itself is a bad one: only a known number is answered ok
            let r = run(move || call_direct(true, &p, "offer", json!({ "n": n, "username": "nobody" }))).await;
            assert_eq!(r.is_ok(), ok, "{n}");
        }
        assert_eq!(bo.fed.peers()[0].got, 11);
    }

    #[tokio::test]
    async fn pairing_refuses_bad_invites_and_addresses() {
        let ((anna, anna_url), (bo, _)) = (server("Anna").await, server("Bo").await);
        let (a2, u2) = (anna.clone(), anna_url.clone());
        let (invite, _) = run(move || make_invite(&a2, &u2)).await.unwrap();
        // the secret changed: its id is unknown
        let forged = format!("{}#{}", invite.rsplit_once('#').unwrap().0, hex(&random::<16>()));
        let b2 = bo.clone();
        assert!(run(move || join(&b2, &forged, "http://192.168.1.20")).await.unwrap_err().contains("didn’t work"));
        // a MAC that doesn't match: refused, and the invite still works afterwards
        let (_, secret) = parse_invite(&invite).unwrap();
        let (id, _) = invite_keys(&secret);
        let req = PairReq { invite: id, url: "http://192.168.1.20".into(), name: "Eve".into(), nonce: hex(&random::<16>()), mac: hex(&random::<32>()) };
        let a = parse_url(&anna_url).unwrap();
        let body = serde_json::to_vec(&req).unwrap();
        let code = run(move || post(&a, "/api/fed/pair", "application/json", &[], &body, true, PATIENT).unwrap().0).await;
        assert_eq!(code, 403);
        assert_eq!(anna.fed.data.lock().unwrap().invites.len(), 1);
        // an invite (or our own address) pointing at this machine, without the test switch
        let mut strict = crate::test_state(&anna.root);
        strict.fed.loopback = false;
        let i2 = invite.clone();
        let err = run(move || join(&strict, &i2, "http://192.168.1.20")).await.unwrap_err();
        assert!(err.contains("doesn’t connect to"), "{err}");
    }

    /// A self-signed certificate, for another name than we ask for. (path of cert, of key)
    fn cert() -> &'static (PathBuf, PathBuf) {
        static C: std::sync::OnceLock<(PathBuf, PathBuf)> = std::sync::OnceLock::new();
        C.get_or_init(|| {
            let dir = std::env::temp_dir().join(format!("burrow-cert-{}", crate::auth::random_hex(6)));
            std::fs::create_dir_all(&dir).unwrap();
            let (conf, cert, key) = (dir.join("conf"), dir.join("cert.pem"), dir.join("key.pem"));
            std::fs::write(&conf, "[req]\ndistinguished_name=dn\nx509_extensions=ext\nprompt=no\n[dn]\nCN=localhost\n[ext]\nbasicConstraints=critical,CA:FALSE\nsubjectAltName=DNS:burrow.internal\n").unwrap();
            let out = std::process::Command::new("openssl")
                .args(["req", "-x509", "-nodes", "-days", "2", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-config"])
                .arg(&conf).arg("-out").arg(&cert).arg("-keyout").arg(&key).output().expect("openssl");
            assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
            (cert, key)
        })
    }

    /// An https reverse proxy in front of `to`, as Caddy or nginx is. IPv4 only, though `localhost`
    /// may have an IPv6 address too. Its port.
    fn https_proxy(to: &str) -> u16 {
        use rustls::pki_types::{PrivateKeyDer, pem::PemObject};
        let conf = rustls::ServerConfig::builder_with_provider(Arc::new(rustls_graviola::default_provider()))
            .with_safe_default_protocol_versions().unwrap().with_no_client_auth()
            .with_single_cert(vec![CertificateDer::from_pem_file(&cert().0).unwrap()], PrivateKeyDer::from_pem_file(&cert().1).unwrap()).unwrap();
        let (conf, to) = (Arc::new(conf), to.trim_start_matches("http://").to_string());
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = l.local_addr().unwrap().port();
        std::thread::spawn(move || {
            for tcp in l.incoming() {
                let (conf, to) = (conf.clone(), to.clone());
                std::thread::spawn(move || -> io::Result<()> {
                    let mut t = rustls::StreamOwned::new(rustls::ServerConnection::new(conf).unwrap(), tcp?);
                    let (mut got, mut buf) = (Vec::new(), [0u8; 4096]);
                    let whole = |b: &[u8]| {
                        let end = b.windows(4).position(|w| w == b"\r\n\r\n")?;
                        let head = String::from_utf8_lossy(&b[..end]).to_ascii_lowercase();
                        let len: usize = head.split("content-length: ").nth(1)?.split("\r\n").next()?.parse().ok()?;
                        (b.len() >= end + 4 + len).then_some(())
                    };
                    while whole(&got).is_none() {
                        let n = t.read(&mut buf)?;
                        if n == 0 { return Ok(()); }
                        got.extend_from_slice(&buf[..n]);
                    }
                    let mut up = TcpStream::connect(to)?;
                    let end = got.windows(4).position(|w| w == b"\r\n\r\n").unwrap();
                    got.splice(end..end, *b"\r\nConnection: close");
                    up.write_all(&got)?;
                    let mut ans = Vec::new();
                    up.read_to_end(&mut ans)?;
                    t.write_all(&ans)?;
                    t.conn.send_close_notify();
                    t.flush()
                });
            }
        });
        port
    }

    #[tokio::test]
    async fn over_https() {
        let ((anna, anna_http), (bo, bo_http)) = (server("Anna").await, server("Bo").await);
        let (ap, bp) = (https_proxy(&anna_http), https_proxy(&bo_http));
        let (anna_url, bo_url) = (format!("https://localhost:{ap}"), format!("https://localhost:{bp}"));
        let (a2, u2) = (anna.clone(), anna_url.clone());
        let (invite, _) = run(move || make_invite(&a2, &u2)).await.unwrap();
        // another server there, whatever its certificate: it can't answer for Anna, and the invite still works
        let (_eve, eve_http) = server("Eve").await;
        let (b2, i2, bu) = (bo.clone(), invite.replace(&anna_url, &format!("https://localhost:{}", https_proxy(&eve_http))), bo_url.clone());
        assert!(run(move || join(&b2, &i2, &bu)).await.unwrap_err().contains("didn’t work"));
        // https to a port that speaks plain http
        let (b2, i2, bu) = (bo.clone(), invite.replace(&anna_url, &anna_http.replace("http://", "https://")), bo_url.clone());
        let err = run(move || join(&b2, &i2, &bu)).await.unwrap_err();
        assert!(err.contains("doesn’t answer over https"), "{err}");

        let (b2, bu) = (bo.clone(), bo_url.clone());
        let peer = run(move || join(&b2, &invite, &bu)).await.unwrap();
        assert_eq!((peer.url.as_str(), anna.fed.peers()[0].url.as_str()), (anna_url.as_str(), bo_url.as_str()));
        // both ways, with more than one TLS record each way
        let long = "x".repeat(200_000);
        let (b2, p2) = (bo.clone(), peer.clone());
        assert_eq!(run(move || call(&b2, &p2, "hello", json!({ "pad": long }))).await.unwrap()["name"], "Anna");
        let (a2, p2) = (anna.clone(), anna.fed.peers()[0].clone());
        assert_eq!(run(move || call(&a2, &p2, "hello", Value::Null)).await.unwrap()["name"], "Bo");
    }

    #[tokio::test]
    async fn a_redirect_is_told_not_followed() {
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let a = parse_url(&format!("http://{}", l.local_addr().unwrap())).unwrap();
        std::thread::spawn(move || {
            let mut t = l.accept().unwrap().0;
            let _ = t.read(&mut [0u8; 4096]);
            t.write_all(b"HTTP/1.1 308 Permanent Redirect\r\nLocation: https://elsewhere.example/\r\nContent-Length: 0\r\n\r\n").unwrap();
        });
        let err = run(move || post(&a, "/api/fed/pair", "application/json", &[], b"{}", true, PATIENT)).await.unwrap_err();
        assert!(err.contains("Try it with https://"), "{err}");
    }

    #[test]
    fn responses_parse() {
        assert_eq!(parse_response(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nhiXX").unwrap(), (200, b"hi".to_vec()));
        assert_eq!(parse_response(b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n2\r\nhi\r\n3\r\nyou\r\n0\r\n\r\n").unwrap(), (200, b"hiyou".to_vec()));
        assert_eq!(parse_response(b"HTTP/1.1 302 Found\r\nLocation: /x\r\n\r\n").unwrap().0, 302);
        assert!(parse_response(b"garbage").is_none());
        // the whole answer is known by its length; then whether the connection can be used again
        let whole = |s: &str| whole(s.as_bytes());
        assert_eq!(whole("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nh"), None);
        assert_eq!(whole("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nhi"), Some(true));
        assert_eq!(whole("HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: Close\r\n\r\nhi"), Some(false));
        assert_eq!(whole("HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n2\r\nhi\r\n"), None);
        assert_eq!(whole("HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n2\r\nhi\r\n0\r\n\r\n"), Some(true));
        assert_eq!(whole("HTTP/1.1 200 OK\r\n\r\nuntil it closes"), None);
    }

    #[tokio::test]
    async fn a_kept_connection_that_closed_is_replaced() {
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let a = parse_url(&format!("http://{}", l.local_addr().unwrap())).unwrap();
        std::thread::spawn(move || {
            // one answer to each connection, then it closes without a word
            for t in l.incoming() {
                let mut t = t.unwrap();
                let _ = t.read(&mut [0u8; 4096]);
                t.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nhi").unwrap();
            }
        });
        run(move || {
            for _ in 0..3 {
                assert_eq!(post(&a, "/x", "application/json", &[], b"{}", true, PATIENT).unwrap(), (200, b"hi".to_vec()));
            }
        })
        .await;
    }
}
