//! User accounts end to end, through the real router: sign-up rules, logins,
//! profiles, owner-only endpoints, the user scope on every endpoint family
//! (with attempted escapes into other users' spaces and the owner's notes),
//! and owner moves of `People/<username>`.

use std::fs;
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::Arc;

use serde_json::{Value, json};

use crate::auth::{self, SESSION_COOKIE, SessionKind};
use crate::{AppState, router, test_state};

const SECRET: &str = "topsecret";
const OLA: &str = "olasecret";

struct T {
    addr: SocketAddr,
    st: Arc<AppState>,
    dir: PathBuf,
    owner: String,
}

impl Drop for T {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.dir);
    }
}

#[derive(Debug)]
struct R {
    s: u16,
    v: Value,
    body: String,
    /// `burrow_session` value set by the response, if any.
    cookie: Option<String>,
}

type H = Vec<(String, String)>;

fn ck(session: &str) -> H {
    vec![("Cookie".into(), format!("{SESSION_COOKIE}={session}"))]
}

fn sh(token: &str) -> H {
    vec![("X-Burrow-Share".into(), token.into())]
}

fn anon() -> H {
    Vec::new()
}

fn enc(s: &str) -> String {
    crate::links::enc_component(s)
}

impl T {
    fn own(&self) -> H {
        ck(&self.owner)
    }

    async fn raw(&self, method: &str, path: &str, h: &H, body: Option<Vec<u8>>, ctype: &str) -> R {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let mut s = tokio::net::TcpStream::connect(self.addr).await.unwrap();
        let mut head = format!("{method} {path} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n");
        for (k, v) in h {
            head.push_str(&format!("{k}: {v}\r\n"));
        }
        let body = body.unwrap_or_default();
        if !body.is_empty() {
            head.push_str(&format!("Content-Type: {ctype}\r\n"));
        }
        head.push_str(&format!("Content-Length: {}\r\n\r\n", body.len()));
        s.write_all(head.as_bytes()).await.unwrap();
        let _ = s.write_all(&body).await;
        let mut buf = Vec::new();
        let _ = s.read_to_end(&mut buf).await;
        let text = String::from_utf8_lossy(&buf).into_owned();
        let (hd, b) = text.split_once("\r\n\r\n").unwrap_or((&text, ""));
        let status = hd.split(' ').nth(1).and_then(|c| c.parse().ok()).unwrap_or(0);
        let cookie = hd
            .lines()
            .filter_map(|l| l.split_once(':'))
            .filter(|(k, _)| k.eq_ignore_ascii_case("set-cookie"))
            .filter_map(|(_, v)| v.trim().strip_prefix(&format!("{SESSION_COOKIE}=")).map(|r| r.split(';').next().unwrap_or("").to_string()))
            .find(|c| !c.is_empty());
        R { s: status, v: serde_json::from_str(b).unwrap_or(Value::Null), body: b.to_string(), cookie }
    }

    async fn get(&self, path: &str, h: &H) -> R {
        self.raw("GET", path, h, None, "").await
    }

    async fn post(&self, path: &str, h: &H, body: Value) -> R {
        self.raw("POST", path, h, Some(body.to_string().into_bytes()), "application/json").await
    }

    async fn put(&self, path: &str, h: &H, body: Value) -> R {
        self.raw("PUT", path, h, Some(body.to_string().into_bytes()), "application/json").await
    }

    async fn note(&self, client: &str, h: &H) -> R {
        self.get(&format!("/api/note?path={}", enc(client)), h).await
    }

    async fn put_note(&self, client: &str, h: &H, content: &str) -> u16 {
        self.put("/api/note", h, json!({ "path": client, "content": content })).await.s
    }

    async fn upload(&self, dir: &str, h: &H) -> R {
        let mut h = h.clone();
        h.push(("X-Requested-With".into(), "burrow".into()));
        self.raw("POST", &format!("/api/upload?dir={}&name=u.png", enc(dir)), &h, Some(b"UP".to_vec()), "image/png").await
    }

    /// Log in and return the session cookie value.
    async fn login(&self, username: &str, password: &str) -> String {
        let r = self.post("/api/login", &anon(), json!({ "username": username, "password": password })).await;
        assert_eq!(r.s, 200, "login {username}: {}", r.body);
        r.cookie.expect("session cookie")
    }
}

async fn setup_with(tag: &str, limit: u32) -> T {
    let d = std::env::temp_dir().join(format!("burrow-users-{tag}-{}", auth::random_hex(6)));
    let files: &[(&str, &str)] = &[
        ("Recipes/Pancakes.md", "# Pancakes\nshared word\n![[pic.png]] [[Secret]]\n"),
        ("Recipes/img/pic.png", "PNG"),
        ("Recipes/data.csv", "a,b"),
        ("Work/Recipes/Other.md", "other shared word"),
        ("Work/Plan.md", "plan shared word ![[far.png]] ![[Books.base]]"),
        ("Work/Books.base", "views:\n  - type: table\n    name: All\n"),
        ("att/far.png", "FAR"),
        ("Private/Secret.md", "topsecret shared word"),
        ("People/ola/Diary.md", "olasecret shared word"),
        ("People/ola/img/o.png", "OLAPNG"),
    ];
    for (p, text) in files {
        let abs = d.join(p);
        fs::create_dir_all(abs.parent().unwrap()).unwrap();
        fs::write(abs, text).unwrap();
    }
    let d = d.canonicalize().unwrap();
    let mut st = test_state(&d);
    st.limiter = crate::users::Limiter::new(limit, 60);
    let st = Arc::new(st);
    let owner = st.new_session(SessionKind::Owner);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let app = router(st.clone());
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    T { addr, st, dir: d, owner }
}

async fn setup(tag: &str) -> T {
    setup_with(tag, 1000).await
}

/// A person share for Maja: an edit folder, a clashing read folder, a read page.
async fn maja_share(t: &T) -> String {
    let r = t
        .post("/api/shares", &t.own(), json!({ "name": "Maja", "perm": "edit", "items": [
            { "path": "Recipes" }, { "path": "Work/Recipes", "perm": "read" }, { "path": "Work/Plan.md", "perm": "read" }
        ]}))
        .await;
    assert_eq!(r.s, 200, "{}", r.body);
    r.v["token"].as_str().unwrap().to_string()
}

/// Sign Maja up from her link; returns (share token, user session).
async fn maja(t: &T) -> (String, String) {
    let tok = maja_share(t).await;
    let r = t.post("/api/signup", &sh(&tok), json!({ "username": "Maja", "name": "Maja", "password": "maja-pass-1" })).await;
    assert_eq!(r.s, 200, "{}", r.body);
    (tok, r.cookie.expect("cookie"))
}

/// Ola: a user created by the owner whose space is the existing People/ola.
async fn ola(t: &T) -> Value {
    // People/ola exists with Ola's notes; adopt it as her space.
    let r = t.post("/api/users", &t.own(), json!({ "username": "ola", "name": "Ola", "password": "ola-pass-12" })).await;
    assert_eq!(r.s, 200, "{}", r.body);
    assert_eq!(r.v["space"], "People/ola (2)"); // an existing folder is never taken over
    let id = r.v["id"].as_str().unwrap().to_string();
    fs::remove_dir(t.dir.join("People/ola (2)")).unwrap();
    t.st.users.lock().unwrap().find_mut(&id).unwrap().space = "People/ola".into();
    r.v
}

fn no_leak(body: &str) {
    for bad in [SECRET, OLA, "OLAPNG", "Private", "People/", "Work/", "att/", "\"Work\""] {
        assert!(!body.contains(bad), "leaked {bad:?} in {body}");
    }
}

const ESCAPES: [&str; 16] = [
    "../People/ola/Diary.md",
    "/People/ola/Diary.md",
    "People/ola/Diary.md",
    "People/maja/a.md",
    "My notes/../People/ola/Diary.md",
    "My notes/../../People/ola/Diary.md",
    "My notes/../ola/Diary.md",
    "My notes/..\\ola\\Diary.md",
    "ola/Diary.md",
    "Notes/People/ola/Diary.md",
    "my notes/a.md",
    "Private/Secret.md",
    "Recipes/../Private/Secret.md",
    "Plan.md/../Private/Secret.md",
    "My notes/.burrow/users.json",
    ".burrow/users.json",
];

#[tokio::test]
async fn signup_rules() {
    let t0 = setup("signup").await;
    let t = &t0;
    let tok = maja_share(t).await;
    let info = t.get("/api/share-info", &sh(&tok)).await.v;
    assert_eq!((info["account"].as_bool(), info["signup"].as_bool()), (Some(false), Some(true)));
    let su = |h: H, b: Value| async move { t.post("/api/signup", &h, b).await };
    let good = json!({ "username": "maja", "password": "maja-pass-1" });
    // Legacy links, locked links, unknown links, no link.
    let leg = t.post("/api/shares", &t.own(), json!({ "path": "Recipes", "perm": "edit" })).await.v["token"].as_str().unwrap().to_string();
    assert_eq!(su(sh(&leg), good.clone()).await.s, 403);
    assert!(t.get("/api/share-info", &sh(&leg)).await.v.get("account").is_none()); // legacy share-info unchanged
    let locked = t.post("/api/shares", &t.own(), json!({ "name": "Lock", "perm": "read", "password": "pw", "items": [] })).await.v["token"].as_str().unwrap().to_string();
    assert_eq!(su(sh(&locked), good.clone()).await.s, 403);
    assert_eq!(t.get("/api/share-info", &sh(&locked)).await.v["signup"], false);
    assert_eq!(su(sh("nope"), good.clone()).await.s, 404);
    assert_eq!(su(anon(), good.clone()).await.s, 404);
    let exp = t.post("/api/shares", &t.own(), json!({ "name": "Exp", "perm": "read", "items": [], "expires_at": auth::now() + 1 })).await.v["token"].as_str().unwrap().to_string();
    // Switched off.
    assert_eq!(t.post("/api/settings", &t.own(), json!({ "signup": false })).await.v["signup"], false);
    assert_eq!(su(sh(&tok), good.clone()).await.s, 403);
    assert_eq!(t.get("/api/share-info", &sh(&tok)).await.v["signup"], false);
    assert_eq!(t.post("/api/settings", &t.own(), json!({ "signup": true })).await.s, 200);
    // Bad input.
    for b in [
        json!({ "username": "m", "password": "maja-pass-1" }),
        json!({ "username": "../x", "password": "maja-pass-1" }),
        json!({ "username": ".hidden", "password": "maja-pass-1" }),
        json!({ "username": "owner", "password": "maja-pass-1" }),
        json!({ "username": "Admin", "password": "maja-pass-1" }),
        json!({ "username": "maja", "password": "short" }),
        json!({ "username": "maja", "password": "maja-pass-1", "name": "x".repeat(61) }),
    ] {
        assert_eq!(su(sh(&tok), b.clone()).await.s, 400, "{b}");
    }
    assert!(!t.dir.join("People/maja").exists());
    // Success: the user, the space, the link, the session.
    let r = su(sh(&tok), json!({ "username": " MAJA ", "password": "maja-pass-1" })).await;
    assert_eq!(r.s, 200, "{}", r.body);
    assert_eq!((r.v["kind"].as_str(), r.v["username"].as_str(), r.v["name"].as_str(), r.v["space"].as_str()), (Some("user"), Some("maja"), Some("maja"), Some("My notes"))); // no name given: the username, never the owner's private name for them
    no_leak(&r.body);
    let sess = r.cookie.unwrap();
    assert!(t.dir.join("People/maja").is_dir());
    let me = t.get("/api/me", &ck(&sess)).await;
    assert_eq!(me.v["kind"], "user");
    let items: Vec<_> = me.v["items"].as_array().unwrap().iter().map(|i| (i["label"].as_str().unwrap(), i["own"].as_bool().unwrap(), i["perm"].as_str().unwrap())).collect();
    assert_eq!(items, [("My notes", true, "edit"), ("Recipes", false, "edit"), ("Recipes (2)", false, "read"), ("Plan.md", false, "read")]);
    // The link keeps working, now marked as belonging to an account.
    let info = t.get("/api/share-info", &sh(&tok)).await.v;
    assert_eq!((info["account"].as_bool(), info["signup"].as_bool(), info["items"].as_array().unwrap().len()), (Some(true), Some(false), 3));
    assert_eq!(t.note("Recipes/Pancakes.md", &sh(&tok)).await.s, 200);
    // Once per link; usernames are unique, also against the owner's.
    assert_eq!(su(sh(&tok), json!({ "username": "maja2", "password": "maja-pass-1" })).await.s, 409);
    let tok2 = maja_share(t).await;
    assert_eq!(su(sh(&tok2), json!({ "username": "maja", "password": "maja-pass-1" })).await.s, 409);
    assert_eq!(t.post("/api/me", &t.own(), json!({ "username": "ann", "current_password": "pw" })).await.s, 200);
    assert_eq!(su(sh(&tok2), json!({ "username": "ann", "password": "maja-pass-1" })).await.s, 409);
    // A taken folder name is numbered; a given name wins over the person's.
    fs::create_dir_all(t.dir.join("People/kim")).unwrap();
    let r = su(sh(&tok2), json!({ "username": "kim", "password": "kim-pass-12", "name": "  Kim K " })).await;
    assert_eq!((r.s, r.v["name"].as_str()), (200, Some("Kim K")));
    let list = t.get("/api/users", &t.own()).await.v;
    assert_eq!(list["users"][1]["space"], "People/kim (2)");
    assert_eq!(list["users"][0]["shares"], json!([{ "token": tok, "name": "Maja" }]));
    assert!(!t.get("/api/users", &t.own()).await.body.contains("hash"));
    // The file holds a PBKDF2 hash, never the password.
    let raw = fs::read_to_string(t.dir.join(".burrow/users.json")).unwrap();
    assert!(raw.contains("pbkdf2-sha256") && !raw.contains("maja-pass-1"));
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(fs::metadata(t.dir.join(".burrow/users.json")).unwrap().permissions().mode() & 0o777, 0o600);
    }
    // An expired link can't sign up.
    tokio::time::sleep(std::time::Duration::from_millis(1100)).await;
    assert_eq!(su(sh(&exp), json!({ "username": "exp", "password": "exp-pass-12" })).await.s, 404);
    // Revoking a link unlinks it; the account stays.
    assert_eq!(t.post("/api/shares/delete", &t.own(), json!({ "token": tok })).await.s, 200);
    let me = t.get("/api/me", &ck(&sess)).await.v;
    assert_eq!(me["items"].as_array().unwrap().len(), 1);
    assert_eq!(t.get("/api/users", &t.own()).await.v["users"][0]["shares"], json!([]));
}

#[tokio::test]
async fn logins() {
    let t = setup("login").await;
    let (_, _) = maja(&t).await;
    // The owner, as before: password only, or an empty username.
    let r = t.post("/api/login", &anon(), json!({ "password": "pw" })).await;
    assert_eq!(r.s, 200);
    let o = r.cookie.unwrap();
    assert_eq!(t.get("/api/me", &ck(&o)).await.v["kind"], "owner");
    assert_eq!(t.get("/api/me", &ck(&o)).await.v["owner"], true);
    assert_eq!(t.post("/api/login", &anon(), json!({ "username": "", "password": "pw" })).await.s, 200);
    let r = t.post("/api/login", &anon(), json!({ "password": "nope" })).await;
    assert_eq!((r.s, r.v["error"].as_str()), (401, Some("wrong password")));
    assert!(r.cookie.is_none());
    // Not logged in: only whether the owner has a username.
    let me = t.get("/api/me", &anon()).await;
    assert_eq!(me.v, json!({ "kind": null, "owner": false })); // nothing about the accounts
    // Users, case-insensitive.
    let u = t.login(" Maja", "maja-pass-1").await;
    assert_eq!(t.get("/api/me", &ck(&u)).await.v["username"], "maja");
    assert_eq!(t.get("/api/me", &ck(&u)).await.v["owner"], false);
    for (un, pw) in [("maja", "maja-pass-2"), ("maja", "pw"), ("nobody", "maja-pass-1"), ("owner", "pw")] {
        let r = t.post("/api/login", &anon(), json!({ "username": un, "password": pw })).await;
        assert_eq!((r.s, r.v["error"].as_str()), (401, Some("wrong username or password")), "{un}");
    }
    // A user's password never logs in the owner, and vice versa.
    assert_eq!(t.post("/api/login", &anon(), json!({ "password": "maja-pass-1" })).await.s, 401);
    // The owner chooses a username: it works, and so does the empty one.
    assert_eq!(t.post("/api/me", &t.own(), json!({ "username": "Ann", "name": "Ann", "current_password": "pw" })).await.v["username"], "ann");
    assert!(t.get("/api/me", &anon()).await.v.get("owner_username").is_none()); // never told
    let a = t.login("ann", "pw").await;
    assert_eq!(t.get("/api/me", &ck(&a)).await.v["kind"], "owner");
    t.login("", "pw").await;
    // A share visitor.
    let tok = maja_share(&t).await;
    let me = t.get("/api/me", &sh(&tok)).await.v;
    assert_eq!((me["kind"].as_str(), &me["name"]), (Some("share"), &Value::Null));
    // Logout ends the session.
    assert_eq!(t.post("/api/logout", &ck(&u), json!({})).await.s, 200);
    assert_eq!(t.get("/api/tree", &ck(&u)).await.s, 401);
    assert_eq!(t.get("/api/me", &ck(&u)).await.v["kind"], Value::Null);
}

#[tokio::test]
async fn throttled() {
    let t = setup_with("throttle", 3).await;
    let (tok, _) = maja(&t).await; // one sign-up of three
    let login = |h: H, b: &'static str| {
        let t = &t;
        async move { t.raw("POST", "/api/login", &h, Some(b.as_bytes().to_vec()), "application/json").await.s }
    };
    // Successes never count.
    for _ in 0..5 {
        assert_eq!(login(anon(), r#"{"password":"pw"}"#).await, 200);
    }
    for _ in 0..3 {
        assert_eq!(login(anon(), r#"{"password":"nope"}"#).await, 401);
    }
    // The owner's failures block the owner account (even by username), right password or not…
    assert_eq!(login(anon(), r#"{"password":"pw"}"#).await, 429);
    assert_eq!(t.post("/api/me", &t.own(), json!({ "password": "owner-pass-2", "current_password": "pw" })).await.s, 429);
    // …but not other accounts.
    assert_eq!(login(anon(), r#"{"username":"maja","password":"maja-pass-1"}"#).await, 200);
    for _ in 0..3 {
        assert_eq!(login(anon(), r#"{"username":"maja","password":"wrong-pass"}"#).await, 401);
    }
    assert_eq!(login(anon(), r#"{"username":"maja","password":"maja-pass-1"}"#).await, 429);
    // Sign-ups count every attempt.
    let shh = sh(&tok);
    let s = |b: Value| t.post("/api/signup", &shh, b);
    assert_eq!(s(json!({ "username": "x", "password": "maja-pass-1" })).await.s, 409); // already linked
    assert_eq!(s(json!({ "username": "x", "password": "maja-pass-1" })).await.s, 409); // already linked
    assert_eq!(s(json!({ "username": "x", "password": "maja-pass-1" })).await.s, 429);
    // Without BURROW_TRUST_PROXY, forwarded headers are ignored: no dodging by spoofing.
    for h in ["X-Forwarded-For", "X-Real-IP"] {
        assert_eq!(login(vec![(h.into(), "203.0.113.9".into())], r#"{"password":"pw"}"#).await, 429, "{h}");
    }
    assert_eq!(t.get("/api/settings", &t.own()).await.v["env"].as_array().unwrap().iter().find(|e| e["key"] == "BURROW_TRUST_PROXY").unwrap()["value"], "0");
}

#[tokio::test]
async fn throttled_behind_trusted_proxy() {
    let d = std::env::temp_dir().join(format!("burrow-users-proxy-{}", auth::random_hex(6)));
    fs::create_dir_all(&d).unwrap();
    let mut st = test_state(&d.canonicalize().unwrap());
    st.limiter = crate::users::Limiter::new(2, 60);
    st.trust_proxy = true;
    let st = Arc::new(st);
    let owner = st.new_session(SessionKind::Owner);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let app = router(st.clone());
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let t = T { addr, st, dir: d, owner };
    let login = |h: H, pw: &'static str| {
        let t = &t;
        async move { t.raw("POST", "/api/login", &h, Some(format!(r#"{{"password":"{pw}"}}"#).into_bytes()), "application/json").await.s }
    };
    let from = |ip: &str| -> H { vec![("X-Forwarded-For".into(), format!("198.51.100.1, {ip}"))] };
    for _ in 0..2 {
        assert_eq!(login(from("203.0.113.9"), "nope").await, 401);
    }
    assert_eq!(login(from("203.0.113.9"), "pw").await, 429);
    // The address the proxy appended (the last one) is the client; another client still gets in.
    assert_eq!(login(from("203.0.113.10"), "pw").await, 200);
    assert_eq!(login(vec![("X-Forwarded-For".into(), "203.0.113.9, 203.0.113.11".into())], "pw").await, 200);
    assert_eq!(login(vec![("X-Real-IP".into(), "203.0.113.9".into())], "pw").await, 429);
    // A malformed header falls back to the peer.
    assert_eq!(login(vec![("X-Forwarded-For".into(), "not an ip".into())], "pw").await, 200);
    assert_eq!(t.get("/api/settings", &t.own()).await.v["env"].as_array().unwrap().iter().find(|e| e["key"] == "BURROW_TRUST_PROXY").unwrap()["value"], "1");
}

#[tokio::test]
async fn owner_only_endpoints() {
    let t = setup("owneronly").await;
    let (tok, u) = maja(&t).await;
    let cases: [(&str, &str, Value); 14] = [
        ("GET", "/api/shares", Value::Null),
        ("POST", "/api/shares", json!({ "name": "x", "perm": "edit", "items": [{ "path": "Private" }] })),
        ("POST", "/api/shares/items", json!({ "token": tok, "add": [{ "path": "Private" }] })),
        ("POST", "/api/shares/update", json!({ "token": tok, "name": "x" })),
        ("POST", "/api/shares/delete", json!({ "token": tok })),
        ("GET", "/api/shares/for?path=Recipes", Value::Null),
        ("GET", "/api/users", Value::Null),
        ("POST", "/api/users", json!({ "username": "evil", "password": "evil-pass-1" })),
        ("POST", "/api/users/update", json!({ "id": "x", "password": "evil-pass-1" })),
        ("POST", "/api/users/delete", json!({ "id": "x" })),
        ("GET", "/api/settings", Value::Null),
        ("POST", "/api/settings", json!({ "signup": false })),
        ("GET", "/api/trash", Value::Null),
        ("POST", "/api/trash/empty", json!({})),
    ];
    for (m, p, b) in &cases {
        for (who, want) in [(ck(&u), 403), (sh(&tok), if p.contains("trash") { 403 } else { 401 }), (anon(), 401)] {
            let r = if *m == "GET" { t.get(p, &who).await } else { t.post(p, &who, b.clone()).await };
            assert_eq!(r.s, want, "{m} {p} as {who:?}");
            assert!(!r.body.contains("maja-pass") && !r.body.contains("pbkdf2"));
        }
    }
    assert!(t.st.users.lock().unwrap().signup && t.st.users.lock().unwrap().users.len() == 1);
    // A share visitor can't edit a profile.
    assert_eq!(t.post("/api/me", &sh(&tok), json!({ "name": "x" })).await.s, 403);
    assert_eq!(t.post("/api/me", &anon(), json!({ "name": "x" })).await.s, 401);
    // The owner's view: settings, users.
    let s = t.get("/api/settings", &t.own()).await.v;
    assert_eq!((s["signup"].as_bool(), s["version"].as_str()), (Some(true), Some(env!("CARGO_PKG_VERSION"))));
    assert!(s["env"].is_array());
    // Users can't create shares or users even with a share header naming their own link.
    let mut both = ck(&u);
    both.extend(sh(&tok));
    assert_eq!(t.post("/api/shares", &both, json!({ "name": "x", "perm": "edit", "items": [] })).await.s, 403);
}

#[tokio::test]
async fn owner_manages_users() {
    let t = setup("manage").await;
    let tok = maja_share(&t).await;
    let r = t.post("/api/users", &t.own(), json!({ "username": "maja", "name": "Maja M", "password": "maja-pass-1", "share": tok })).await;
    assert_eq!(r.s, 200, "{}", r.body);
    assert_eq!((r.v["space"].as_str(), r.v["shares"][0]["name"].as_str()), (Some("People/maja"), Some("Maja")));
    let id = r.v["id"].as_str().unwrap().to_string();
    assert!(id.starts_with("u_"));
    // The link is now taken; legacy links and unknown tokens can't be linked.
    let leg = t.post("/api/shares", &t.own(), json!({ "path": "Recipes", "perm": "edit" })).await.v["token"].as_str().unwrap().to_string();
    for (b, want) in [
        (json!({ "username": "kim", "password": "kim-pass-12", "share": tok }), 409),
        (json!({ "username": "kim", "password": "kim-pass-12", "share": leg }), 400),
        (json!({ "username": "kim", "password": "kim-pass-12", "share": "nope" }), 404),
        (json!({ "username": "maja", "password": "kim-pass-12" }), 409),
        (json!({ "username": "kim", "password": "short" }), 400),
        (json!({ "username": "k", "password": "kim-pass-12" }), 400),
    ] {
        assert_eq!(t.post("/api/users", &t.own(), b.clone()).await.s, want, "{b}");
    }
    assert!(!t.dir.join("People/kim").exists());
    assert_eq!(t.get("/api/share-info", &sh(&tok)).await.v["account"], true);
    // Reset a password: old sessions end, the new password works.
    let u = t.login("maja", "maja-pass-1").await;
    assert_eq!(t.get("/api/tree", &ck(&u)).await.s, 200);
    let r = t.post("/api/users/update", &t.own(), json!({ "id": id, "password": "new-pass-12", "name": "Maja N" })).await;
    assert_eq!((r.s, r.v["name"].as_str()), (200, Some("Maja N")));
    assert_eq!(t.get("/api/tree", &ck(&u)).await.s, 401);
    assert_eq!(t.post("/api/login", &anon(), json!({ "username": "maja", "password": "maja-pass-1" })).await.s, 401);
    let u = t.login("maja", "new-pass-12").await;
    assert_eq!(t.post("/api/users/update", &t.own(), json!({ "id": id, "password": "short" })).await.s, 400);
    assert_eq!(t.post("/api/users/update", &t.own(), json!({ "id": "u_nope", "name": "x" })).await.s, 404);
    assert_eq!(t.post("/api/users/update", &t.own(), json!({ "id": id, "username": "owner" })).await.s, 400);
    // Delete: the session ends, the folder stays, the link is free again.
    fs::write(t.dir.join("People/maja/keep.md"), "kept").unwrap();
    assert_eq!(t.post("/api/users/delete", &t.own(), json!({ "id": id })).await.s, 200);
    assert_eq!(t.post("/api/users/delete", &t.own(), json!({ "id": id })).await.s, 404);
    assert_eq!(t.get("/api/tree", &ck(&u)).await.s, 401);
    assert!(t.dir.join("People/maja/keep.md").is_file());
    assert_eq!(t.get("/api/users", &t.own()).await.v, json!({ "signup": true, "users": [] }));
    assert_eq!(t.get("/api/share-info", &sh(&tok)).await.v["signup"], true);
}

#[tokio::test]
async fn profiles() {
    let t0 = setup("profile").await;
    let t = &t0;
    let (_, u) = maja(t).await;
    let me = |h: H, b: Value| async move { t.post("/api/me", &h, b).await };
    // Name: no password needed.
    assert_eq!(me(ck(&u), json!({ "name": "  Maja K " })).await.v["name"], "Maja K");
    assert_eq!(me(ck(&u), json!({ "name": "" })).await.s, 400);
    // Username and password need the current one.
    assert_eq!(me(ck(&u), json!({ "username": "mk" })).await.s, 403);
    assert_eq!(me(ck(&u), json!({ "username": "mk", "current_password": "wrong-pass" })).await.s, 403);
    assert_eq!(me(ck(&u), json!({ "username": "owner", "current_password": "maja-pass-1" })).await.s, 400);
    // Sending the unchanged username needs nothing.
    assert_eq!(me(ck(&u), json!({ "username": "maja", "name": "Maja" })).await.s, 200);
    let r = me(ck(&u), json!({ "username": "MK", "current_password": "maja-pass-1" })).await;
    assert_eq!((r.s, r.v["username"].as_str()), (200, Some("mk")));
    let other = t.login("mk", "maja-pass-1").await;
    assert_eq!(me(ck(&u), json!({ "password": "short", "current_password": "maja-pass-1" })).await.s, 400);
    assert_eq!(me(ck(&u), json!({ "password": "maja-pass-2", "current_password": "maja-pass-1" })).await.s, 200);
    // Other sessions of that user end; this one stays.
    assert_eq!(t.get("/api/tree", &ck(&other)).await.s, 401);
    assert_eq!(t.get("/api/tree", &ck(&u)).await.s, 200);
    t.login("mk", "maja-pass-2").await;
    // The space keeps its folder name.
    assert_eq!(t.get("/api/users", &t.own()).await.v["users"][0]["space"], "People/maja");
    // The owner: name, username (unique against users), password (writes .burrow/password).
    assert_eq!(me(t.own(), json!({ "name": "Ann" })).await.v["name"], "Ann");
    assert_eq!(me(t.own(), json!({ "username": "mk", "current_password": "pw" })).await.s, 409);
    assert_eq!(me(t.own(), json!({ "username": "ann", "current_password": "pw" })).await.v["username"], "ann");
    let other = t.login("", "pw").await;
    assert_eq!(me(t.own(), json!({ "password": " spaced-out ", "current_password": "pw" })).await.s, 400);
    assert_eq!(me(t.own(), json!({ "password": "owner-pass-2", "current_password": "nope" })).await.s, 403);
    let r = me(t.own(), json!({ "password": "owner-pass-2", "current_password": "pw" })).await;
    assert_eq!(r.s, 200, "{}", r.body);
    assert_eq!(fs::read_to_string(t.dir.join(".burrow/password")).unwrap(), "owner-pass-2");
    assert_eq!(t.get("/api/tree", &ck(&other)).await.s, 401);
    assert_eq!(t.get("/api/tree", &t.own()).await.s, 200);
    assert_eq!(t.post("/api/login", &anon(), json!({ "password": "pw" })).await.s, 401);
    t.login("ann", "owner-pass-2").await;
    t.login("", "owner-pass-2").await;
    // Clearing the owner's username brings back the plain login hint.
    assert_eq!(me(t.own(), json!({ "username": "", "current_password": "owner-pass-2" })).await.v["username"], Value::Null);
    assert!(t.get("/api/me", &anon()).await.v.get("owner_username").is_none());
}

#[tokio::test]
async fn owner_password_from_env_is_refused() {
    let d = std::env::temp_dir().join(format!("burrow-users-env-{}", auth::random_hex(6)));
    fs::create_dir_all(&d).unwrap();
    let mut st = test_state(&d.canonicalize().unwrap());
    st.pw_env = true;
    let st = Arc::new(st);
    let owner = st.new_session(SessionKind::Owner);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let app = router(st.clone());
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let t = T { addr, st, dir: d, owner };
    let r = t.post("/api/me", &t.own(), json!({ "password": "owner-pass-2", "current_password": "pw" })).await;
    assert_eq!(r.s, 409);
    assert!(r.v["error"].as_str().unwrap().contains("BURROW_PASSWORD"));
    assert!(!t.dir.join(".burrow/password").exists());
    assert_eq!(t.get("/api/settings", &t.own()).await.v["password_from_env"], true);
}

#[tokio::test]
async fn user_scope_on_every_endpoint() {
    let t = setup("scope").await;
    let (tok, u) = maja(&t).await;
    let o = ola(&t).await;
    let h = ck(&u);
    fs::write(t.dir.join("People/maja/Mine.md"), "mine shared word ![[far.png]]").unwrap();
    // Tree: My notes first, then the shared items; nothing else.
    let r = t.get("/api/tree", &h).await;
    assert_eq!(r.s, 200);
    no_leak(&r.body);
    let top: Vec<_> = r.v.as_array().unwrap().iter().map(|n| n["name"].as_str().unwrap()).collect();
    assert_eq!(top, ["My notes", "Recipes", "Recipes (2)", "Plan.md"]);
    assert_eq!(r.v[0]["children"][0]["path"], "My notes/Mine.md");
    no_leak(&t.get("/api/tree?all=1", &h).await.body);
    // Reads.
    assert_eq!(t.note("My notes/Mine.md", &h).await.v["path"], "My notes/Mine.md");
    assert_eq!(t.note("Recipes/Pancakes.md", &h).await.s, 200);
    for bad in ESCAPES.iter().chain(&["", "My notes"]) {
        let r = t.note(bad, &h).await;
        assert!(r.s >= 400, "note {bad:?} → {}", r.s);
        no_leak(&r.body);
        let r = t.get(&format!("/api/file?path={}", enc(bad)), &h).await;
        assert!(r.s >= 400 && !r.body.contains(OLA) && !r.body.contains(SECRET), "file {bad:?} → {}", r.s);
        assert!(t.get(&format!("/api/text?path={}", enc(bad)), &h).await.s >= 400, "text {bad:?}");
        assert!(t.get(&format!("/api/history?path={}", enc(bad)), &h).await.s >= 400, "history {bad:?}");
        assert!(t.get(&format!("/api/refs?path={}", enc(bad)), &h).await.s >= 400, "refs {bad:?}");
        if bad.is_empty() || *bad == "My notes" {
            continue;
        }
        // Writes.
        assert!(t.put_note(bad, &h, "pwned").await >= 400, "put {bad:?}");
        assert!(t.post("/api/note", &h, json!({ "path": format!("{bad}/x.md") })).await.s >= 400, "create {bad:?}");
        assert!(t.post("/api/folder", &h, json!({ "path": bad })).await.s >= 400, "folder {bad:?}");
        assert!(t.post("/api/delete", &h, json!({ "path": bad })).await.s >= 400, "delete {bad:?}");
        assert!(t.post("/api/move", &h, json!({ "from": "My notes/Mine.md", "to": bad })).await.s >= 400, "move to {bad:?}");
        assert!(t.post("/api/move", &h, json!({ "from": bad, "to": "My notes/got.md" })).await.s >= 400, "move from {bad:?}");
        assert!(t.put("/api/text", &h, json!({ "path": bad, "content": "x" })).await.s >= 400, "put text {bad:?}");
        assert!(t.upload(bad, &h).await.s >= 400, "upload {bad:?}");
        assert!(t.get(&format!("/api/export/zip?check=1&path={}", enc(bad)), &h).await.s >= 400, "zip {bad:?}");
        assert!(t.get(&format!("/api/props?under={}", enc(bad)), &h).await.s >= 400, "props {bad:?}");
    }
    assert_eq!(fs::read_to_string(t.dir.join("People/ola/Diary.md")).unwrap(), "olasecret shared word");
    assert_eq!(fs::read_to_string(t.dir.join("Private/Secret.md")).unwrap(), "topsecret shared word");
    assert!(!t.dir.join("People/maja/got.md").exists());
    // Writes inside My notes: full rights.
    assert_eq!(t.put_note("My notes/Mine.md", &h, "mine v2 ![[far.png]]").await, 200);
    assert_eq!(t.post("/api/note", &h, json!({ "path": "My notes/New.md" })).await.v["path"], "My notes/New.md");
    assert_eq!(t.post("/api/folder", &h, json!({ "path": "My notes/Sub" })).await.s, 200);
    assert_eq!(t.post("/api/move", &h, json!({ "from": "My notes/New.md", "to": "My notes/Sub/New.md" })).await.s, 200);
    assert_eq!(t.upload("My notes/Sub", &h).await.v["path"], "My notes/Sub/u.png");
    assert_eq!(t.put("/api/text", &h, json!({ "path": "My notes/t.csv", "content": "1,2" })).await.s, 200);
    assert_eq!(t.post("/api/delete", &h, json!({ "path": "My notes/Sub/New.md" })).await.s, 200);
    assert!(t.dir.join("People/maja/Sub/u.png").is_file() && t.dir.join("People/maja/t.csv").is_file());
    // Root rules: no create or rename at the virtual root, no rename or delete of a root.
    for (m, b) in [
        ("/api/note", json!({ "path": "x.md" })),
        ("/api/folder", json!({ "path": "Mine" })),
        ("/api/move", json!({ "from": "My notes", "to": "Mine" })),
        ("/api/move", json!({ "from": "My notes/Mine.md", "to": "Mine.md" })),
        ("/api/move", json!({ "from": "My notes/Mine.md", "to": "Recipes/Mine.md" })),
        ("/api/move", json!({ "from": "Recipes/Pancakes.md", "to": "My notes/Pancakes.md" })),
        ("/api/delete", json!({ "path": "My notes" })),
        ("/api/delete", json!({ "path": "Recipes" })),
        ("/api/note", json!({ "path": "Recipes (2)/x.md" })),
    ] {
        assert_eq!(t.post(m, &h, b.clone()).await.s, 403, "{m} {b}");
    }
    assert_eq!(t.upload("", &h).await.s, 403);
    assert_eq!(t.put_note("Plan.md", &h, "x").await, 403);
    // Shared items keep the share's rules.
    assert_eq!(t.put_note("Recipes/Pancakes.md", &h, "by maja ![[pic.png]]").await, 200);
    assert_eq!(t.put_note("Recipes (2)/Other.md", &h, "x").await, 403);
    // Files, refs: no share token in URLs, the cookie is enough.
    let r = t.get("/api/refs?path=Recipes%2FPancakes.md", &h).await;
    no_leak(&r.body);
    assert_eq!(r.v[0]["url"], "/api/file?path=Recipes%2Fimg%2Fpic.png");
    assert_eq!(t.get("/api/file?path=Recipes%2Fimg%2Fpic.png", &h).await.body, "PNG");
    let r = t.get("/api/refs?path=Plan.md", &h).await;
    let url = r.v[0]["url"].as_str().unwrap().to_string();
    assert_eq!(url, "/api/file?ref=far.png&t=wiki&page=Plan.md");
    assert_eq!(t.get(&url, &h).await.body, "FAR");
    assert_eq!(t.get(&url, &anon()).await.s, 401);
    // My notes notes reference only what's inside the scope.
    let r = t.get("/api/refs?path=My%20notes%2FMine.md", &h).await;
    assert_eq!(r.v[0]["url"], Value::Null);
    assert!(t.get("/api/file?ref=far.png&t=wiki&page=My%20notes%2FMine.md", &h).await.s >= 400);
    assert_eq!(t.get("/api/base-rows?ref=Books.base&page=Plan.md", &h).await.s, 200);
    // Search, facets, props, zip, history: inside the scope only.
    let r = t.get("/api/search?q=shared", &h).await;
    no_leak(&r.body);
    let mut paths: Vec<_> = r.v["results"].as_array().unwrap().iter().map(|x| x["path"].as_str().unwrap().to_string()).collect();
    paths.sort();
    assert_eq!(paths, ["Plan.md", "Recipes (2)/Other.md"]);
    assert_eq!(t.get("/api/search?q=mine", &h).await.v["total"], 1);
    assert_eq!(t.get("/api/search?q=olasecret", &h).await.v["total"], 0);
    assert_eq!(t.get("/api/search?q=in%3APeople", &h).await.v["total"], 0);
    no_leak(&t.get("/api/search/facets", &h).await.body);
    let r = t.get("/api/props", &h).await;
    no_leak(&r.body);
    assert_eq!(t.get("/api/props?under=My%20notes", &h).await.v.as_array().unwrap().len(), 1);
    let r = t.get("/api/export/zip?check=1&path=My%20notes", &h).await;
    assert_eq!((r.s, r.v["name"].as_str()), (200, Some("My notes")));
    assert_eq!(t.get("/api/export/zip?check=1", &h).await.s, 200);
    let mut hh = axum::http::HeaderMap::new();
    hh.insert("cookie", format!("{SESSION_COOKIE}={u}").parse().unwrap());
    let scope = t.st.scope(&hh).unwrap();
    let (entries, _) = crate::export::zip_entries(&t.st, &scope, "").unwrap();
    assert!(entries.iter().all(|e| e.abs.starts_with(t.dir.join("People/maja")) || e.abs.starts_with(t.dir.join("Recipes")) || e.abs.starts_with(t.dir.join("Work/Recipes")) || e.abs.ends_with("Plan.md")));
    assert!(entries.iter().any(|e| e.name == "My notes/Mine.md"));
    assert_eq!(t.get("/api/history?path=My%20notes%2FMine.md", &h).await.s, 200);
    assert_eq!(t.get("/api/history?path=Recipes%20(2)%2FOther.md", &h).await.s, 403);
    // Trash is the owner's.
    assert_eq!(t.get("/api/trash", &h).await.s, 403);
    // Ola never sees Maja's space, and the other way round.
    let oh = ck(&t.login("ola", "ola-pass-12").await);
    let r = t.get("/api/tree", &oh).await;
    assert!(r.body.contains("Diary.md") && !r.body.contains("Mine.md") && !r.body.contains("Pancakes"));
    assert_eq!(t.note("My notes/Diary.md", &oh).await.s, 200);
    for bad in ["My notes/../maja/Mine.md", "../People/maja/Mine.md", "People/maja/Mine.md", "Recipes/Pancakes.md"] {
        assert!(t.note(bad, &oh).await.s >= 400, "{bad}");
    }
    assert_eq!(t.get("/api/search?q=mine", &oh).await.v["total"], 0);
    assert_eq!(o["shares"], json!([]));
    // The share link itself works exactly as before (no My notes).
    let r = t.get("/api/tree", &sh(&tok)).await;
    assert!(!r.body.contains("My notes") && !r.body.contains("Mine.md"));
}

#[tokio::test]
async fn history_and_trash_labels() {
    let t = setup("labels").await;
    let (tok, u) = maja(&t).await;
    let h = ck(&u);
    fs::write(t.dir.join("People/maja/Mine.md"), "v0").unwrap();
    // Maja, then the owner, then Maja through her link.
    assert_eq!(t.put_note("My notes/Mine.md", &h, "v1").await, 200);
    let cur = t.note("People/maja/Mine.md", &t.own()).await.v;
    assert_eq!(t.put("/api/note", &t.own(), json!({ "path": "People/maja/Mine.md", "content": "v2", "version": cur["version"] })).await.s, 200);
    assert_eq!(t.put_note("Recipes/Pancakes.md", &h, "p1").await, 200);
    assert_eq!(t.put_note("Recipes/Pancakes.md", &sh(&tok), "p2").await, 200);
    assert_eq!(t.put_note("Recipes/Pancakes.md", &t.own(), "p3").await, 200);
    let id = t.get("/api/users", &t.own()).await.v["users"][0]["id"].as_str().unwrap().to_string();
    let labels = |v: &Value| v.as_array().unwrap().iter().map(|x| (x["by"].as_str().unwrap().to_string(), x["label"].as_str().unwrap().to_string())).collect::<Vec<_>>();
    // Newest first: v1 by Maja (owner's v2 replaced it), v0 by the owner.
    let mine = t.get("/api/history?path=People%2Fmaja%2FMine.md", &t.own()).await.v;
    assert_eq!(labels(&mine), [(format!("user:{id}"), "Maja".to_string()), ("owner".into(), "You".into())]);
    let mine = t.get("/api/history?path=My%20notes%2FMine.md", &h).await;
    no_leak(&mine.body);
    assert_eq!(labels(&mine.v), [(format!("user:{id}"), "You".to_string()), ("owner".into(), "Owner".into())]);
    // With a name, the owner's edits show it.
    t.post("/api/me", &t.own(), json!({ "name": "Ann" })).await;
    assert_eq!(t.get("/api/history?path=My%20notes%2FMine.md", &h).await.v[1]["label"], "Ann");
    // Her link's edits are hers too.
    let pan = t.get("/api/history?path=Recipes%2FPancakes.md", &h).await;
    no_leak(&pan.body);
    let l = labels(&pan.v);
    assert_eq!(l[0].1, "You"); // p2, through the link
    assert_eq!(l[1].1, "You"); // p1, as the user
    // The link visitor sees the user's edits as theirs as well; others' only by name.
    let l = labels(&t.get("/api/history?path=Recipes%2FPancakes.md", &sh(&tok)).await.v);
    assert_eq!((l[0].1.as_str(), l[1].1.as_str()), ("You", "You"));
    let other = t.post("/api/shares", &t.own(), json!({ "name": "Kim", "perm": "edit", "items": [{ "path": "Recipes" }] })).await.v["token"].as_str().unwrap().to_string();
    let r = t.get("/api/history?path=Recipes%2FPancakes.md", &sh(&other)).await;
    assert!(!r.body.contains(&id) && !r.body.contains(&tok[..8]), "{}", r.body);
    assert_eq!(labels(&r.v)[1], ("user".to_string(), "Maja".to_string()));
    // Deletes by a user go to the owner's trash, labelled with their name.
    assert_eq!(t.post("/api/delete", &h, json!({ "path": "My notes/Mine.md" })).await.s, 200);
    let tr = t.get("/api/trash", &t.own()).await.v;
    assert_eq!((tr["items"][0]["by"].as_str(), tr["items"][0]["label"].as_str()), (Some(&*format!("user:{id}")), Some("by Maja")));
}

#[tokio::test]
async fn space_follows_owner_moves() {
    let t = setup("moves").await;
    let (_, u) = maja(&t).await;
    let h = ck(&u);
    fs::write(t.dir.join("People/maja/Mine.md"), "mine").unwrap();
    // Rename the space.
    assert_eq!(t.post("/api/move", &t.own(), json!({ "from": "People/maja", "to": "People/Maja M" })).await.s, 200);
    assert_eq!(t.get("/api/users", &t.own()).await.v["users"][0]["space"], "People/Maja M");
    assert_eq!(t.note("My notes/Mine.md", &h).await.s, 200);
    // Move its parent.
    assert_eq!(t.post("/api/move", &t.own(), json!({ "from": "People", "to": "Team" })).await.s, 200);
    assert_eq!(t.get("/api/users", &t.own()).await.v["users"][0]["space"], "Team/Maja M");
    assert_eq!(t.note("My notes/Mine.md", &h).await.s, 200);
    assert_eq!(t.put_note("My notes/Mine.md", &h, "moved").await, 200);
    assert_eq!(fs::read_to_string(t.dir.join("Team/Maja M/Mine.md")).unwrap(), "moved");
    // A sibling with a shared prefix is not the space.
    fs::create_dir_all(t.dir.join("Team/Maja Mx")).unwrap();
    assert_eq!(t.post("/api/move", &t.own(), json!({ "from": "Team/Maja Mx", "to": "Team/Other" })).await.s, 200);
    assert_eq!(t.get("/api/users", &t.own()).await.v["users"][0]["space"], "Team/Maja M");
    // Deleted: an empty My notes, recreated on the next write.
    assert_eq!(t.post("/api/delete", &t.own(), json!({ "path": "Team/Maja M" })).await.s, 200);
    let tree = t.get("/api/tree", &h).await.v;
    assert_eq!((tree[0]["name"].as_str(), tree[0]["children"].clone()), (Some("My notes"), json!([])));
    assert_eq!(t.note("My notes/Mine.md", &h).await.s, 404);
    assert_eq!(t.post("/api/note", &h, json!({ "path": "My notes/Again.md" })).await.s, 200);
    assert!(t.dir.join("Team/Maja M/Again.md").is_file());
    // And for uploads into a deleted space.
    assert_eq!(t.post("/api/delete", &t.own(), json!({ "path": "Team" })).await.s, 200);
    assert_eq!(t.upload("My notes", &h).await.s, 200);
    assert!(t.dir.join("Team/Maja M/u.png").is_file());
}
