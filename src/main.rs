//! burrow: a lightweight self-hosted markdown notes server.

mod api;
mod assets;
mod auth;
mod backup;
mod bases;
mod comments;
mod notify;
mod push;
mod error;
mod export;
mod favorites;
mod fed;
mod files;
mod history;
mod line;
mod links;
mod locks;
mod dbprops;
mod mcp;
mod migrate;
mod notes;
mod props;
mod remote;
mod search;
mod shares;
mod shares_api;
mod trash;
mod users;
mod users_api;

use std::collections::HashMap;
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpStream, ToSocketAddrs};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use std::{env, fs, process};

use axum::Router;
use axum::extract::{DefaultBodyLimit, Request};
use axum::http::{HeaderValue, StatusCode, header};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};

use crate::auth::Session;
use crate::shares::Share;

const BODY_LIMIT: usize = 8 * 1024 * 1024;
pub const CSP: &str = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";

pub struct AppState {
    /// Canonical notes directory.
    pub root: PathBuf,
    pub trash: PathBuf,
    pub shares_file: PathBuf,
    /// SHA-256 of the owner password (changeable from Settings).
    pub pw_digest: Mutex<[u8; 32]>,
    /// The owner password comes from `BURROW_PASSWORD` (then it can't be changed here).
    pub pw_env: bool,
    /// `.burrow/password`.
    pub password_file: PathBuf,
    /// `.burrow/users.json` and its contents.
    pub users_file: PathBuf,
    pub users: Mutex<users::Users>,
    /// Login, sign-up and current-password attempts per client IP.
    pub limiter: users::Limiter,
    /// `BURROW_TRUST_PROXY`: take the client IP from X-Forwarded-For / X-Real-IP.
    pub trust_proxy: bool,
    pub secure: bool,
    pub sessions: Mutex<HashMap<String, Session>>,
    pub shares: Mutex<Vec<Share>>,
    /// `.burrow/grants.json` and its contents: account shares ("share with Maja").
    pub grants_file: PathBuf,
    pub grants: Mutex<Vec<shares::Grant>>,
    /// `POST /api/users/lookup` (and sharing by username) per caller account.
    pub lookup_limiter: users::Limiter,
    /// Serializes logins and share unlocks.
    pub auth_lock: tokio::sync::Mutex<()>,
    /// Serializes filesystem mutations.
    pub write_lock: Mutex<()>,
    /// Upload size limit in bytes (`BURROW_MAX_UPLOAD_MB`, default 25).
    pub max_upload: u64,
    /// History retention in days (`BURROW_HISTORY_DAYS`, default 365, 0 = forever).
    pub history_days: u64,
    /// Trash retention in days (`BURROW_TRASH_DAYS`, default 0 = forever).
    pub trash_days: u64,
    /// Parsed notes for `/api/search`.
    pub search_cache: search::Cache,
    /// Password-locked folders and what each browser has unlocked.
    pub locks: locks::Locks,
    /// Connected Burrows (`.burrow/peers.json`) and the sealed channel to them.
    pub fed: fed::Fed,
    /// Shares from connected Burrows that accounts here added (`.burrow/remote-shares.json`).
    pub remote: remote::Remote,
    /// Nightly backups.
    pub backup: backup::Backup,
}

fn max_upload_from_env() -> u64 {
    match env::var("BURROW_MAX_UPLOAD_MB") {
        Ok(v) if !v.trim().is_empty() => match v.trim().parse::<u64>() {
            Ok(mb) if mb > 0 => mb.saturating_mul(1024 * 1024),
            _ => fail(format!("invalid BURROW_MAX_UPLOAD_MB: {v}")),
        },
        _ => 25 * 1024 * 1024,
    }
}

fn history_days_from_env() -> u64 {
    match env::var("BURROW_HISTORY_DAYS") {
        Ok(v) if !v.trim().is_empty() => v.trim().parse().unwrap_or_else(|_| fail(format!("invalid BURROW_HISTORY_DAYS: {v}"))),
        _ => 365,
    }
}

fn trash_days_from_env() -> u64 {
    match env::var("BURROW_TRASH_DAYS") {
        Ok(v) if !v.trim().is_empty() => v.trim().parse().unwrap_or_else(|_| fail(format!("invalid BURROW_TRASH_DAYS: {v}"))),
        _ => 0,
    }
}

fn addr_from_env() -> String {
    env::var("BURROW_ADDR").ok().filter(|s| !s.trim().is_empty()).unwrap_or_else(|| "127.0.0.1:8080".into())
}

fn fail(msg: impl std::fmt::Display) -> ! {
    eprintln!("burrow: {msg}");
    process::exit(1)
}

/// The owner password, and whether it comes from `BURROW_PASSWORD`.
fn load_password(state_dir: &Path) -> (String, bool) {
    if let Ok(p) = env::var("BURROW_PASSWORD")
        && !p.is_empty() {
            return (p, true);
        }
    let file = state_dir.join("password");
    match fs::read_to_string(&file) {
        Ok(p) if !p.trim().is_empty() => return (p.trim().to_string(), false),
        Ok(_) => {}
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => fail(format!("reading {}: {e}", file.display())),
    }
    let pw = auth::random_password(20);
    let mut opts = fs::OpenOptions::new();
    opts.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let res = opts.open(&file).and_then(|mut f| f.write_all(pw.as_bytes()));
    if let Err(e) = res {
        fail(format!("writing {}: {e}", file.display()));
    }
    println!("burrow: generated owner password: {pw}");
    println!("burrow: (saved to {}; set BURROW_PASSWORD to override)", file.display());
    (pw, false)
}

fn build_state() -> AppState {
    let dir = env::var("BURROW_NOTES_DIR").ok().filter(|s| !s.is_empty()).unwrap_or_else(|| "./notes".into());
    fs::create_dir_all(&dir).unwrap_or_else(|e| fail(format!("creating {dir}: {e}")));
    let root = fs::canonicalize(&dir).unwrap_or_else(|e| fail(format!("resolving {dir}: {e}")));
    let backup = backup::Backup::new(env::var("BURROW_BACKUP_DIR").ok(), &root);
    let state_dir = root.join(".burrow");
    let trash = state_dir.join("trash");
    fs::create_dir_all(&trash).unwrap_or_else(|e| fail(format!("creating {}: {e}", trash.display())));
    notes::make_private(&state_dir);
    let (password, pw_env) = load_password(&state_dir);
    let users_file = state_dir.join("users.json");
    let users = users::load(&users_file).unwrap_or_else(|e| fail(format!("loading {}: {e}", users_file.display())));
    let shares_file = state_dir.join("shares.json");
    let mut shares = shares::load(&shares_file).unwrap_or_else(|e| fail(format!("loading {}: {e}", shares_file.display())));
    let grants_file = state_dir.join("grants.json");
    let mut grants = shares::load_grants(&grants_file).unwrap_or_else(|e| fail(format!("loading {}: {e}", grants_file.display())));
    // items shared before 0.20.0 have no date: they count from now
    let now = util::now_ms();
    if shares::stamp_shares(&mut shares, &[], now)
        && let Err(e) = shares::save(&shares_file, &shares)
    {
        fail(format!("writing {}: {e}", shares_file.display()));
    }
    if shares::stamp_grants(&mut grants, &[], now)
        && let Err(e) = shares::save_grants(&grants_file, &grants)
    {
        fail(format!("writing {}: {e}", grants_file.display()));
    }
    let secure = env::var("BURROW_SECURE_COOKIES").is_ok_and(|v| matches!(v.trim(), "true" | "1" | "yes"));
    AppState {
        root,
        trash,
        shares_file,
        pw_digest: Mutex::new(auth::digest(&password)),
        pw_env,
        password_file: state_dir.join("password"),
        users_file,
        users: Mutex::new(users),
        limiter: users::Limiter::new(10, 60),
        trust_proxy: env::var("BURROW_TRUST_PROXY").is_ok_and(|v| matches!(v.trim(), "true" | "1" | "yes")),
        secure,
        sessions: Mutex::new(auth::load_sessions(&state_dir)),
        shares: Mutex::new(shares),
        grants_file,
        grants: Mutex::new(grants),
        lookup_limiter: users::Limiter::new(20, 60),
        auth_lock: tokio::sync::Mutex::new(()),
        write_lock: Mutex::new(()),
        max_upload: max_upload_from_env(),
        history_days: history_days_from_env(),
        trash_days: trash_days_from_env(),
        search_cache: search::Cache::default(),
        // five wrong folder passwords a minute per client and folder
        locks: locks::Locks::new(users::Limiter::new(5, 60)),
        // BURROW_FED_LOOPBACK=1 lets two test servers on one machine connect
        fed: fed::Fed::load(state_dir.join("peers.json"), env::var("BURROW_FED_LOOPBACK").is_ok_and(|v| v.trim() == "1")),
        remote: remote::Remote::load(state_dir.join("remote-shares.json")),
        backup,
    }
}

#[cfg(test)]
pub fn test_state(root: &Path) -> AppState {
    let state_dir = root.join(".burrow");
    let trash = state_dir.join("trash");
    fs::create_dir_all(&trash).unwrap();
    AppState {
        root: root.to_path_buf(),
        trash,
        shares_file: state_dir.join("shares.json"),
        pw_digest: Mutex::new(auth::digest("pw")),
        pw_env: false,
        password_file: state_dir.join("password"),
        users_file: state_dir.join("users.json"),
        users: Mutex::new(users::Users::default()),
        limiter: users::Limiter::new(1000, 60),
        trust_proxy: false,
        secure: false,
        sessions: Mutex::new(HashMap::new()),
        shares: Mutex::new(Vec::new()),
        grants_file: state_dir.join("grants.json"),
        grants: Mutex::new(Vec::new()),
        lookup_limiter: users::Limiter::new(20, 60),
        auth_lock: tokio::sync::Mutex::new(()),
        write_lock: Mutex::new(()),
        max_upload: 1024,
        history_days: 365,
        trash_days: 0,
        search_cache: search::Cache::default(),
        locks: locks::Locks::new(users::Limiter::new(1000, 60)),
        fed: fed::Fed::load(state_dir.join("peers.json"), true),
        remote: remote::Remote::load(state_dir.join("remote-shares.json")),
        backup: backup::Backup::default(),
    }
}

async fn security_headers(req: Request, next: Next) -> Response {
    let api = req.uri().path().starts_with("/api/");
    let mut res = next.run(req).await;
    let h = res.headers_mut();
    h.insert(header::X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"));
    h.insert(header::REFERRER_POLICY, HeaderValue::from_static("no-referrer"));
    // Handlers may set stricter/looser framing, CSP or caching (e.g. /api/file).
    h.entry(header::X_FRAME_OPTIONS).or_insert(HeaderValue::from_static("DENY"));
    h.entry(header::CONTENT_SECURITY_POLICY).or_insert(HeaderValue::from_static(CSP));
    if api {
        h.entry(header::CACHE_CONTROL).or_insert(HeaderValue::from_static("no-store"));
    }
    res
}

async fn fallback(req: Request) -> Response {
    if req.uri().path().starts_with("/api/") {
        error::ApiError::not_found("not found").into_response()
    } else {
        (StatusCode::NOT_FOUND, "not found").into_response()
    }
}

fn router(state: Arc<AppState>) -> Router {
    Router::new()
        .route("/", get(assets::index))
        .route("/s/{token}", get(assets::index))
        .route("/r/{id}", get(assets::index))
        .route("/assets/{name}", get(assets::serve))
        .route("/assets/{ver}/{name}", get(assets::serve_versioned))
        .route("/manifest.webmanifest", get(assets::manifest))
        .route("/sw.js", get(assets::service_worker))
        .route("/apple-touch-icon.png", get(assets::apple_touch_icon))
        .route("/healthz", get(|| async { "ok" }))
        .route("/api/login", post(users_api::login))
        .route("/api/logout", post(users_api::logout))
        .route("/api/me", get(users_api::me).post(users_api::update_me))
        .route("/api/signup", post(users_api::signup))
        .route("/api/users", get(users_api::list).post(users_api::create))
        .route("/api/users/update", post(users_api::update))
        .route("/api/users/delete", post(users_api::delete))
        .route("/api/users/lookup", post(shares_api::lookup))
        .route("/api/people/recent", get(shares_api::recent))
        .route("/api/settings", get(users_api::get_settings).post(users_api::set_settings))
        .route("/api/backup", get(backup::get).post(backup::post))
        .route("/api/fed", get(fed::list).post(fed::change))
        .route("/api/fed/pair", post(fed::pair))
        .route("/api/fed/call", post(fed::incoming))
        .route("/api/remote", get(remote::list).post(remote::change))
        .route("/api/remote-search", get(remote::search_all))
        .route("/api/remote-pages", get(remote::pages_all))
        .route("/api/remote/{id}/{*rest}", get(remote::proxy).put(remote::proxy).post(remote::proxy).layer(DefaultBodyLimit::max(6 << 20)))
        .route("/api/favorites", get(favorites::get_favorites).put(favorites::put_favorites))
        .route("/api/lock", post(locks::set_lock))
        .route("/api/unlock", post(locks::unlock))
        .route("/api/relock", post(locks::relock))
        .route("/api/lock/touch", post(locks::touch))
        .route("/api/shares", get(shares_api::list_shares).post(shares_api::create_share))
        .route("/api/shares/delete", post(shares_api::delete_share))
        .route("/api/shares/items", post(shares_api::share_items))
        .route("/api/shares/update", post(shares_api::update_share))
        .route("/api/links/claim", post(shares_api::claim_link))
        .route("/api/shares/for", get(shares_api::shares_for))
        .route("/api/share-info", get(api::share_info))
        .route("/api/share-unlock", post(api::share_unlock))
        .route("/api/tree", get(api::tree))
        .route("/api/note", get(api::get_note).put(api::put_note).post(api::create_note))
        .route("/api/note/version", get(api::note_version))
        .route("/api/folder", post(api::create_folder))
        .route("/api/move", post(api::move_item))
        .route("/api/heading-renamed", post(api::heading_renamed))
        .route("/api/delete", post(api::delete_item))
        .route("/api/search", get(search::get_search))
        .route("/api/search/facets", get(search::get_facets))
        .route("/api/props", get(props::get_props))
        .route("/api/base-rows", get(bases::get_base_rows))
        .route("/api/file", get(files::get_file))
        .route("/api/refs", get(files::get_refs))
        .route("/api/upload", post(files::upload).layer(DefaultBodyLimit::disable()))
        .route("/api/text", get(files::get_text).put(files::put_text))
        .route("/api/export/zip", get(export::get_zip))
        .route("/api/history", get(history::list))
        .route("/api/comments", get(comments::list).post(comments::change))
        .route("/api/inbox", get(notify::list).post(notify::change))
        .route("/api/people", get(notify::people))
        .route("/api/mention", post(notify::mention))
        .route("/api/claude", get(mcp::list).post(mcp::change))
        .route("/api/claude/extension", get(mcp::extension))
        .route("/mcp", post(mcp::post).get(mcp::not_allowed).delete(mcp::not_allowed).layer(DefaultBodyLimit::max(8 << 20)))
        .route("/mcp/file/{secret}", axum::routing::put(mcp::put_file).get(mcp::get_file).layer(DefaultBodyLimit::disable()))
        .route("/api/history/version", get(history::get_version))
        .route("/api/history/restore", post(history::restore))
        .route("/api/trash", get(trash::list))
        .route("/api/trash/restore", post(trash::restore))
        .route("/api/trash/delete", post(trash::delete))
        .route("/api/trash/empty", post(trash::empty))
        .route("/api/trash/note", get(trash::note))
        .route("/api/trash/tree", get(trash::tree))
        .fallback(fallback)
        .layer(DefaultBodyLimit::max(BODY_LIMIT))
        .layer(middleware::from_fn(security_headers))
        .with_state(state)
}

async fn shutdown_signal() {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };
    #[cfg(unix)]
    let term = async {
        match tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()) {
            Ok(mut s) => {
                s.recv().await;
            }
            Err(_) => std::future::pending::<()>().await,
        }
    };
    #[cfg(not(unix))]
    let term = std::future::pending::<()>();
    tokio::select! {
        _ = ctrl_c => {},
        _ = term => {},
    }
    println!("burrow: shutting down");
}

/// `burrow healthcheck`: GET /healthz over a raw TCP connection.
fn healthcheck() -> i32 {
    let addr = addr_from_env();
    let addr = addr.replacen("0.0.0.0", "127.0.0.1", 1).replacen("[::]", "[::1]", 1);
    let Some(sock): Option<SocketAddr> = addr.to_socket_addrs().ok().and_then(|mut a| a.next()) else {
        return 1;
    };
    let run = || -> std::io::Result<bool> {
        let mut s = TcpStream::connect_timeout(&sock, Duration::from_secs(3))?;
        s.set_read_timeout(Some(Duration::from_secs(3)))?;
        s.set_write_timeout(Some(Duration::from_secs(3)))?;
        s.write_all(b"GET /healthz HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n")?;
        let mut buf = [0u8; 64];
        let mut n = 0;
        while n < 12 {
            let r = s.read(&mut buf[n..])?;
            if r == 0 {
                break;
            }
            n += r;
        }
        Ok(buf[..n].starts_with(b"HTTP/1.1 200") || buf[..n].starts_with(b"HTTP/1.0 200"))
    };
    if run().unwrap_or(false) { 0 } else { 1 }
}

fn main() {
    if env::args().nth(1).as_deref() == Some("healthcheck") {
        process::exit(healthcheck());
    }
    if env::args().nth(1).as_deref() == Some("migrate") {
        process::exit(migrate::run(&env::args().skip(2).collect::<Vec<_>>()));
    }
    let threads = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(1).min(4);
    let rt = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(threads)
        .max_blocking_threads(32)
        .enable_all()
        .build()
        .unwrap_or_else(|e| fail(format!("runtime: {e}")));
    rt.block_on(async {
        let state = Arc::new(build_state());
        if let Err(e) = shares_api::accept_tied(&state) {
            fail(format!("moving invites to the accounts made with them: {}", e.msg));
        }
        if state.trash_days > 0 {
            // Retention: at startup, then once a day.
            let st = state.clone();
            tokio::spawn(async move {
                loop {
                    let s = st.clone();
                    let n = tokio::task::spawn_blocking(move || trash::purge_older(&s, s.trash_days, crate::util::now_ms())).await.unwrap_or(0);
                    if n > 0 {
                        println!("burrow: removed {n} item(s) older than {} days from the trash", st.trash_days);
                    }
                    tokio::time::sleep(Duration::from_secs(24 * 3600)).await;
                }
            });
        }
        notify::start(state.clone());
        backup::start(state.clone());
        line::start(&state);
        let addr = addr_from_env();
        let listener = tokio::net::TcpListener::bind(&addr).await.unwrap_or_else(|e| fail(format!("binding {addr}: {e}")));
        println!("burrow: serving {} on http://{addr}", state.root.display());
        let st = state.clone();
        let stop = async move {
            shutdown_signal().await;
            st.fed.line.close();
        };
        if let Err(e) = axum::serve(listener, router(state).into_make_service_with_connect_info::<SocketAddr>()).with_graceful_shutdown(stop).await {
            fail(format!("server: {e}"));
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    /// GET `path` from the real router over a socket: status line and lower-cased headers.
    async fn fetch(addr: SocketAddr, path: &str) -> (String, Vec<(String, String)>) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let mut s = tokio::net::TcpStream::connect(addr).await.unwrap();
        s.write_all(format!("GET {path} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n").as_bytes()).await.unwrap();
        let mut buf = Vec::new();
        s.read_to_end(&mut buf).await.unwrap();
        let text = String::from_utf8_lossy(&buf);
        let head = text.split("\r\n\r\n").next().unwrap_or("");
        let mut lines = head.lines();
        let status = lines.next().unwrap_or("").to_string();
        let headers = lines.filter_map(|l| l.split_once(':')).map(|(k, v)| (k.trim().to_ascii_lowercase(), v.trim().to_string())).collect();
        (status, headers)
    }

    fn header<'a>(h: &'a [(String, String)], name: &str) -> Option<&'a str> {
        h.iter().find(|(k, _)| k == name).map(|(_, v)| v.as_str())
    }

    #[tokio::test]
    async fn pwa_routes() {
        let dir = std::env::temp_dir().join(format!("burrow-pwa-{}", auth::random_hex(6)));
        fs::create_dir_all(&dir).unwrap();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let app = router(Arc::new(test_state(&dir)));
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

        let (st, h) = fetch(addr, "/manifest.webmanifest").await;
        assert!(st.contains(" 200 "), "{st}");
        assert_eq!(header(&h, "content-type"), Some("application/manifest+json"));
        assert_eq!(header(&h, "x-content-type-options"), Some("nosniff"));

        let (st, h) = fetch(addr, "/sw.js").await;
        assert!(st.contains(" 200 "), "{st}");
        assert_eq!(header(&h, "content-type"), Some("text/javascript; charset=utf-8"));
        assert_eq!(header(&h, "cache-control"), Some("no-cache"));
        assert_eq!(header(&h, "service-worker-allowed"), Some("/"));
        assert!(header(&h, "etag").is_some());

        for p in ["/apple-touch-icon.png", "/assets/icon-192.png", "/assets/maskable-512.png", "/assets/favicon-32.png"] {
            let (st, h) = fetch(addr, p).await;
            assert!(st.contains(" 200 "), "{p}: {st}");
            assert_eq!(header(&h, "content-type"), Some("image/png"), "{p}");
        }
        let (_, h) = fetch(addr, "/assets/favicon.svg").await;
        assert_eq!(header(&h, "content-type"), Some("image/svg+xml"));
        let (st, _) = fetch(addr, "/assets/nope.png").await;
        assert!(st.contains(" 404 "), "{st}");
        // The page itself is never cached by the browser (the worker keeps its own copy).
        let (_, h) = fetch(addr, "/").await;
        assert_eq!(header(&h, "cache-control"), Some("no-cache"));
        let _ = fs::remove_dir_all(&dir);
    }
}

#[cfg(test)]
#[path = "people_tests.rs"]
mod people_tests;

#[cfg(test)]
#[path = "users_tests.rs"]
mod users_tests;

#[cfg(test)]
#[path = "multiuser_tests.rs"]
mod multiuser_tests;
mod pagetext;
mod util;
