//! User accounts end to end, through the real router: sign-up rules, logins,
//! profiles, owner-only endpoints, the user scope on every endpoint family
//! (with attempted escapes into other users' spaces and the owner's notes),
//! and the privacy of the spaces at `.burrow/spaces/<id>` from the owner.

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
    /// The response's header block.
    head: String,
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
        R { s: status, v: serde_json::from_str(b).unwrap_or(Value::Null), body: b.to_string(), cookie, head: hd.to_string() }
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

/// An invite for Maja: an edit folder, a clashing read folder, a read page.
async fn maja_share(t: &T) -> String {
    let r = t
        .post("/api/shares", &t.own(), json!({ "name": "Maja", "perm": "edit", "items": [
            { "path": "Recipes" }, { "path": "Work/Recipes", "perm": "read" }, { "path": "Work/Plan.md", "perm": "read" }
        ]}))
        .await;
    assert_eq!(r.s, 200, "{}", r.body);
    r.v["token"].as_str().unwrap().to_string()
}

/// A one-off link to Recipes, open to anyone.
async fn recipes_link(t: &T) -> String {
    t.post("/api/shares", &t.own(), json!({ "path": "Recipes", "perm": "edit" })).await.v["token"].as_str().unwrap().to_string()
}

/// Sign Maja up with her invite; returns (its token, user session).
async fn maja(t: &T) -> (String, String) {
    let tok = maja_share(t).await;
    let r = t.post("/api/signup", &sh(&tok), json!({ "username": "Maja", "name": "Maja", "password": "maja-pass-1" })).await;
    assert_eq!(r.s, 200, "{}", r.body);
    (tok, r.cookie.expect("cookie"))
}

/// Ola: a user created by the owner, with a diary in her private space.
async fn ola(t: &T) -> Value {
    let r = t.post("/api/users", &t.own(), json!({ "username": "ola", "name": "Ola", "password": "ola-pass-12" })).await;
    assert_eq!(r.s, 200, "{}", r.body);
    assert_eq!(r.v["private"], true);
    assert!(r.v.get("space").is_none());
    let sp = space(t, "ola");
    assert!(sp.is_dir());
    fs::create_dir_all(sp.join("img")).unwrap();
    fs::write(sp.join("Diary.md"), "olasecret shared word").unwrap();
    fs::write(sp.join("img/o.png"), "OLAPNG").unwrap();
    r.v
}

/// The id of user `username`.
fn uid(t: &T, username: &str) -> String {
    t.st.users.lock().unwrap().by_username(username).unwrap().id.clone()
}

/// Absolute folder of user `username`'s private space.
fn space(t: &T, username: &str) -> PathBuf {
    t.dir.join(crate::users::space_of(&uid(t, username)))
}

fn no_leak(body: &str) {
    for bad in [SECRET, OLA, "OLAPNG", "Private", "People/", "Work/", "att/", "\"Work\"", ".burrow", "spaces/"] {
        assert!(!body.contains(bad), "leaked {bad:?} in {body}");
    }
}

const ESCAPES: [&str; 18] = [
    "../.burrow/spaces/u_0/Diary.md",
    "/.burrow/spaces/u_0/Diary.md",
    ".burrow/spaces/u_0/Diary.md",
    ".burrow/spaces",
    "People/maja/a.md",
    "My notes/../.burrow/spaces/u_0/Diary.md",
    "My notes/../../.burrow/spaces/u_0/Diary.md",
    "My notes/../u_0/Diary.md",
    "My notes/../ola/Diary.md",
    "My notes/..\\ola\\Diary.md",
    "ola/Diary.md",
    "Notes/.burrow/spaces/u_0/Diary.md",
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
    assert_eq!((info["kind"].as_str(), info["signup"].as_bool()), (Some("invite"), Some(true)));
    let su = |h: H, b: Value| async move { t.post("/api/signup", &h, b).await };
    let good = json!({ "username": "maja", "password": "maja-pass-1" });
    // One-off links, locked invites, unknown links, no link.
    let leg = t.post("/api/shares", &t.own(), json!({ "path": "Recipes", "perm": "edit" })).await.v["token"].as_str().unwrap().to_string();
    assert_eq!(su(sh(&leg), good.clone()).await.s, 403);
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
    assert!(!t.dir.join(".burrow/spaces").exists());
    // Success: the user, the space, the link, the session.
    let r = su(sh(&tok), json!({ "username": " MAJA ", "password": "maja-pass-1" })).await;
    assert_eq!(r.s, 200, "{}", r.body);
    assert_eq!((r.v["kind"].as_str(), r.v["username"].as_str(), r.v["name"].as_str(), r.v["space"].as_str()), (Some("user"), Some("maja"), Some("maja"), Some("My notes"))); // no name given: the username, never the owner's private name for them
    no_leak(&r.body);
    let sess = r.cookie.unwrap();
    assert!(space(t, "maja").is_dir() && !t.dir.join("People").exists());
    let me = t.get("/api/me", &ck(&sess)).await;
    assert_eq!(me.v["kind"], "user");
    let items: Vec<_> = me.v["items"].as_array().unwrap().iter().map(|i| (i["label"].as_str().unwrap(), i["own"].as_bool().unwrap(), i["perm"].as_str().unwrap())).collect();
    assert_eq!(items, [("My notes", true, "edit"), ("Recipes", false, "edit"), ("Recipes (2)", false, "read"), ("Plan.md", false, "read")]);
    // The link is used up: it opens nothing anymore, for anyone. She reaches it all by logging in.
    let info = t.get("/api/share-info", &sh(&tok)).await;
    assert_eq!(info.s, 410, "{}", info.body);
    assert!(info.body.contains("claimed by an account"), "{}", info.body);
    assert_eq!(t.get("/api/tree", &sh(&tok)).await.s, 410);
    assert_eq!(t.put_note("Recipes/Pancakes.md", &sh(&tok), "x").await, 410);
    // Opened while signed in: her own account is sent to its notes; anyone else, the owner
    // included, gets the plain 410. Nobody gets in through the link.
    let both = |c: H| -> H { c.into_iter().chain(sh(&tok)).collect() };
    assert_eq!(t.get("/api/share-info", &both(ck(&sess))).await.v, json!({ "used": true, "yours": true }));
    assert_eq!(t.get("/api/share-info", &both(t.own())).await.s, 410);
    assert_eq!(t.get("/api/tree", &both(ck(&sess))).await.s, 410);
    assert_eq!(t.note("Recipes/Pancakes.md", &sh(&tok)).await.s, 410);
    // Once per link; usernames are unique, also against the owner's.
    assert_eq!(su(sh(&tok), json!({ "username": "maja2", "password": "maja-pass-1" })).await.s, 410); // used up
    let tok2 = maja_share(t).await;
    assert_eq!(su(sh(&tok2), json!({ "username": "maja", "password": "maja-pass-1" })).await.s, 409);
    assert_eq!(t.post("/api/me", &t.own(), json!({ "username": "ann", "current_password": "pw" })).await.s, 200);
    assert_eq!(su(sh(&tok2), json!({ "username": "ann", "password": "maja-pass-1" })).await.s, 409);
    // A given name wins over the person's; each space is its own, by id.
    let r = su(sh(&tok2), json!({ "username": "kim", "password": "kim-pass-12", "name": "  Kim K " })).await;
    assert_eq!((r.s, r.v["name"].as_str()), (200, Some("Kim K")));
    // The owner shares with both, so Share suggests both, newest first.
    // Kim isn't suggested to Maja: nobody gets a list of accounts.
    assert_eq!(t.get("/api/people/recent", &t.own()).await.v, json!([{ "username": "kim", "name": "Kim K" }, { "username": "maja", "name": "maja" }]));
    assert_eq!(t.get("/api/people/recent", &ck(&sess)).await.v, json!([]));
    let list = t.get("/api/users", &t.own()).await;
    assert!(!list.body.contains("spaces") && !list.body.contains(".burrow"), "{}", list.body);
    let list = list.v;
    assert_eq!((list["users"][1]["private"].as_bool(), list["users"][1].get("space")), (Some(true), None));
    assert!(space(t, "kim").is_dir() && space(t, "kim") != space(t, "maja"));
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
    // What's shared with the account ends with that share, not with the used invite.
    let of = |v: &Value| v["items"].as_array().unwrap().len();
    assert_eq!(t.post("/api/shares/delete", &t.own(), json!({ "token": tok })).await.s, 200);
    assert_eq!(of(&t.get("/api/me", &ck(&sess)).await.v), 4);
    let all = t.get("/api/shares", &t.own()).await.v;
    let acct = all.as_array().unwrap().iter().find(|s| s["to"]["username"] == "maja").unwrap()["token"].clone();
    assert_eq!(t.post("/api/shares/delete", &t.own(), json!({ "token": acct })).await.s, 200);
    assert_eq!(of(&t.get("/api/me", &ck(&sess)).await.v), 1);
}

#[tokio::test]
async fn accounts_tied_to_an_invite_before_0_22_keep_it() {
    let t = setup("tied").await;
    ola(&t).await;
    let (tok, free) = (maja_share(&t).await, maja_share(&t).await);
    // as New user left it: the invite open, and only named on the account
    t.st.users.lock().unwrap().users[0].shares = vec![tok.clone(), "gone".into()];
    let u = t.login("ola", "ola-pass-12").await;
    let labels = |v: Value| v["items"].as_array().unwrap().iter().map(|i| i["label"].as_str().unwrap().to_string()).collect::<Vec<_>>();
    for _ in 0..2 {
        crate::shares_api::accept_tied(&t.st).unwrap();
        assert_eq!(labels(t.get("/api/me", &ck(&u)).await.v), ["My notes", "Recipes", "Recipes (2)", "Plan.md"]);
        assert_eq!(t.st.grants.lock().unwrap().len(), 1);
    }
    assert_eq!(t.get("/api/share-info", &sh(&tok)).await.s, 410);
    assert_eq!(t.get("/api/share-info", &sh(&free)).await.v["kind"], "invite");
    assert_eq!(t.get("/api/inbox", &t.own()).await.v["items"], json!([]));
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
    let tok = recipes_link(&t).await;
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
    assert_eq!(s(json!({ "username": "x", "password": "maja-pass-1" })).await.s, 410); // used up
    assert_eq!(s(json!({ "username": "x", "password": "maja-pass-1" })).await.s, 410); // used up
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
    let link = recipes_link(&t).await;
    // Share management is open to users for their OWN shares (multi-user
    // sharing): the owner's shares are out of reach (404), paths outside
    // "My notes" are refused (403), and link visitors still get 401.
    let share_cases: [(&str, &str, Value, u16); 6] = [
        ("GET", "/api/shares", Value::Null, 200),
        ("POST", "/api/shares", json!({ "name": "x", "perm": "edit", "items": [{ "path": "Private" }] }), 403),
        ("POST", "/api/shares/items", json!({ "token": tok, "add": [{ "path": "My notes/Garden" }] }), 404),
        ("POST", "/api/shares/update", json!({ "token": tok, "name": "x" }), 404),
        ("POST", "/api/shares/delete", json!({ "token": tok }), 404),
        ("GET", "/api/shares/for?path=Recipes", Value::Null, 403),
    ];
    for (m, p, b, user_want) in &share_cases {
        for (who, want) in [(ck(&u), *user_want), (sh(&link), 401), (anon(), 401)] {
            let r = if *m == "GET" { t.get(p, &who).await } else { t.post(p, &who, b.clone()).await };
            assert_eq!(r.s, want, "{m} {p} as {who:?}");
            assert!(!r.body.contains(&tok) && !r.body.contains("Private"), "{}", r.body);
        }
    }
    assert_eq!(t.get("/api/shares", &ck(&u)).await.v, json!([]));
    assert_eq!(t.get("/api/shares", &t.own()).await.v.as_array().unwrap().len(), 2);
    let cases: [(&str, &str, Value); 6] = [
        ("GET", "/api/users", Value::Null),
        ("POST", "/api/users", json!({ "username": "evil", "password": "evil-pass-1" })),
        ("POST", "/api/users/update", json!({ "id": "x", "password": "evil-pass-1" })),
        ("POST", "/api/users/delete", json!({ "id": "x" })),
        ("GET", "/api/settings", Value::Null),
        ("POST", "/api/settings", json!({ "signup": false })),
    ];
    for (m, p, b) in &cases {
        for (who, want) in [(ck(&u), 403), (sh(&link), 401), (anon(), 401)] {
            let r = if *m == "GET" { t.get(p, &who).await } else { t.post(p, &who, b.clone()).await };
            assert_eq!(r.s, want, "{m} {p} as {who:?}");
            assert!(!r.body.contains("maja-pass") && !r.body.contains("pbkdf2"));
        }
    }
    assert!(t.st.users.lock().unwrap().signup && t.st.users.lock().unwrap().users.len() == 1);
    // A share visitor can't edit a profile.
    assert_eq!(t.post("/api/me", &sh(&link), json!({ "name": "x" })).await.s, 403);
    assert_eq!(t.post("/api/me", &anon(), json!({ "name": "x" })).await.s, 401);
    // The owner's view: settings, users.
    let s = t.get("/api/settings", &t.own()).await.v;
    assert_eq!((s["signup"].as_bool(), s["version"].as_str()), (Some(true), Some(env!("CARGO_PKG_VERSION"))));
    assert!(s["env"].is_array());
    // Users can't create shares or users even with a share header naming their own link.
    let mut both = ck(&u);
    both.extend(sh(&link));
    assert_eq!(t.post("/api/shares", &both, json!({ "name": "x", "perm": "edit", "items": [] })).await.s, 403);
}

#[tokio::test]
async fn owner_manages_users() {
    let t = setup("manage").await;
    let tok = maja_share(&t).await;
    let r = t.post("/api/users", &t.own(), json!({ "username": "maja", "name": "Maja M", "password": "maja-pass-1", "share": tok })).await;
    assert_eq!(r.s, 200, "{}", r.body);
    assert_eq!(r.v["private"], true);
    assert_eq!(t.get("/api/inbox", &t.own()).await.v["items"], json!([]), "the owner did it themselves");
    let id = r.v["id"].as_str().unwrap().to_string();
    assert!(id.starts_with("u_"));
    // The invite is used up; one-off links and unknown tokens can't go with an account.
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
    assert_eq!(t.st.users.lock().unwrap().users.len(), 1);
    assert_eq!(fs::read_dir(t.dir.join(".burrow/spaces")).unwrap().count(), 1);
    assert_eq!(t.get("/api/share-info", &sh(&tok)).await.s, 410); // used up
    // Reset a password: old sessions end, the new password works.
    let u = t.login("maja", "maja-pass-1").await;
    assert_eq!(t.get("/api/me", &ck(&u)).await.v["items"].as_array().unwrap().len(), 4);
    let r = t.post("/api/users/update", &t.own(), json!({ "id": id, "password": "new-pass-12", "name": "Maja N" })).await;
    assert_eq!((r.s, r.v["name"].as_str()), (200, Some("Maja N")));
    assert_eq!(t.get("/api/tree", &ck(&u)).await.s, 401);
    assert_eq!(t.post("/api/login", &anon(), json!({ "username": "maja", "password": "maja-pass-1" })).await.s, 401);
    let u = t.login("maja", "new-pass-12").await;
    assert_eq!(t.post("/api/users/update", &t.own(), json!({ "id": id, "password": "short" })).await.s, 400);
    assert_eq!(t.post("/api/users/update", &t.own(), json!({ "id": "u_nope", "name": "x" })).await.s, 404);
    assert_eq!(t.post("/api/users/update", &t.own(), json!({ "id": id, "username": "owner" })).await.s, 400);
    // Delete: the session ends, the private notes stay on disk, the invite stays used.
    let sp = space(&t, "maja");
    fs::write(sp.join("keep.md"), "kept").unwrap();
    assert_eq!(t.post("/api/users/delete", &t.own(), json!({ "id": id })).await.s, 200);
    assert_eq!(t.post("/api/users/delete", &t.own(), json!({ "id": id })).await.s, 404);
    assert_eq!(t.get("/api/tree", &ck(&u)).await.s, 401);
    assert!(sp.join("keep.md").is_file());
    assert_eq!(t.get("/api/users", &t.own()).await.v, json!({ "signup": true, "users": [] }));
    assert_eq!(t.get("/api/share-info", &sh(&tok)).await.s, 410);
}

#[tokio::test]
async fn profiles() {
    let t0 = setup("profile").await;
    let t = &t0;
    let (_, u) = maja(t).await;
    let sp = space(t, "maja");
    assert_eq!(t.put_note("My notes/Mine.md", &ck(&u), "mine").await, 200);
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
    // A new username moves nothing: the space is keyed by the id.
    assert_eq!(space(t, "mk"), sp);
    assert_eq!(fs::read_to_string(sp.join("Mine.md")).unwrap(), "mine");
    assert_eq!(fs::read_dir(t.dir.join(".burrow/spaces")).unwrap().count(), 1);
    assert_eq!(t.note("My notes/Mine.md", &ck(&u)).await.v["content"], "mine");
    // Nor does the owner renaming them.
    let id = uid(t, "mk");
    assert_eq!(t.post("/api/users/update", &t.own(), json!({ "id": id, "username": "maja2", "name": "M2" })).await.s, 200);
    assert_eq!(space(t, "maja2"), sp);
    assert_eq!(t.note("My notes/Mine.md", &ck(&u)).await.v["content"], "mine");
    // The owner: name, username (unique against users), password (writes .burrow/password).
    assert_eq!(me(t.own(), json!({ "name": "Ann" })).await.v["name"], "Ann");
    assert_eq!(me(t.own(), json!({ "username": "maja2", "current_password": "pw" })).await.s, 409);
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
    let sp = space(&t, "maja");
    fs::write(sp.join("Mine.md"), "mine shared word ![[far.png]]").unwrap();
    let ola_id = o["id"].as_str().unwrap().to_string();
    let theirs: Vec<String> = ESCAPES.iter().map(|e| e.replace("u_0", &ola_id)).collect();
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
    for bad in theirs.iter().map(String::as_str).chain(["", "My notes"]) {
        let bad = &bad;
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
    assert_eq!(fs::read_to_string(space(&t, "ola").join("Diary.md")).unwrap(), "olasecret shared word");
    assert_eq!(fs::read_to_string(t.dir.join("Private/Secret.md")).unwrap(), "topsecret shared word");
    assert!(!sp.join("got.md").exists());
    // Writes inside My notes: full rights.
    assert_eq!(t.put_note("My notes/Mine.md", &h, "mine v2 ![[far.png]]").await, 200);
    assert_eq!(t.post("/api/note", &h, json!({ "path": "My notes/New.md" })).await.v["path"], "My notes/New.md");
    assert_eq!(t.post("/api/folder", &h, json!({ "path": "My notes/Sub" })).await.s, 200);
    assert_eq!(t.post("/api/move", &h, json!({ "from": "My notes/New.md", "to": "My notes/Sub/New.md" })).await.s, 200);
    assert_eq!(t.upload("My notes/Sub", &h).await.v["path"], "My notes/Sub/u.png");
    assert_eq!(t.put("/api/text", &h, json!({ "path": "My notes/t.csv", "content": "1,2" })).await.s, 200);
    assert_eq!(t.post("/api/delete", &h, json!({ "path": "My notes/Sub/New.md" })).await.s, 200);
    assert!(sp.join("Sub/u.png").is_file() && sp.join("t.csv").is_file());
    // Root rules: no create or rename at the virtual root, no rename or delete of a root.
    for (m, b) in [
        ("/api/note", json!({ "path": "x.md" })),
        ("/api/folder", json!({ "path": "Mine" })),
        ("/api/move", json!({ "from": "My notes", "to": "Mine" })),
        ("/api/move", json!({ "from": "My notes/Mine.md", "to": "Mine.md" })),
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
    assert!(entries.iter().all(|e| e.abs.starts_with(&sp) || e.abs.starts_with(t.dir.join("Recipes")) || e.abs.starts_with(t.dir.join("Work/Recipes")) || e.abs.ends_with("Plan.md")));
    assert!(entries.iter().any(|e| e.name == "My notes/Mine.md"));
    assert_eq!(t.get("/api/history?path=My%20notes%2FMine.md", &h).await.s, 200);
    assert_eq!(t.get("/api/history?path=Recipes%20(2)%2FOther.md", &h).await.s, 403);
    assert_eq!(t.get("/api/trash", &h).await.v["items"][0]["path"], "My notes/Sub/New.md");
    // Ola never sees Maja's space, and the other way round.
    let oh = ck(&t.login("ola", "ola-pass-12").await);
    let r = t.get("/api/tree", &oh).await;
    assert!(r.body.contains("Diary.md") && !r.body.contains("Mine.md") && !r.body.contains("Pancakes"));
    assert_eq!(t.note("My notes/Diary.md", &oh).await.s, 200);
    let mid = uid(&t, "maja");
    for bad in [format!("My notes/../{mid}/Mine.md"), format!("../.burrow/spaces/{mid}/Mine.md"), format!(".burrow/spaces/{mid}/Mine.md"), "Recipes/Pancakes.md".into()] {
        assert!(t.note(&bad, &oh).await.s >= 400, "{bad}");
    }
    assert_eq!(t.get("/api/search?q=mine", &oh).await.v["total"], 0);
    // The invite itself opens nothing anymore.
    let r = t.get("/api/tree", &sh(&tok)).await;
    assert_eq!(r.s, 410);
    assert!(!r.body.contains("My notes") && !r.body.contains("Mine.md"));
}

#[tokio::test]
async fn history_and_trash_labels() {
    let t = setup("labels").await;
    // Maja edited through a link (p2) and made her account with it, before 0.22.
    let tok = recipes_link(&t).await;
    assert_eq!(t.put_note("Pancakes.md", &sh(&tok), "p2").await, 200);
    let (_, u) = maja(&t).await;
    t.st.users.lock().unwrap().users[0].shares = vec![tok.clone()];
    let h = ck(&u);
    let sp = space(&t, "maja");
    fs::write(sp.join("Mine.md"), "v0").unwrap();
    // Maja replaces text she didn't write (v0): it is kept.
    assert_eq!(t.put_note("My notes/Mine.md", &h, "v1").await, 200);
    assert_eq!(t.put_note("Recipes/Pancakes.md", &h, "p1").await, 200);
    assert_eq!(t.put_note("Recipes/Pancakes.md", &t.own(), "p3").await, 200);
    let id = uid(&t, "maja");
    let labels = |v: &Value| v.as_array().unwrap().iter().map(|x| (x["by"].as_str().unwrap().to_string(), x["label"].as_str().unwrap().to_string())).collect::<Vec<_>>();
    // Private history is stored under the space's real path, which the owner can't name.
    assert!(t.dir.join(".burrow/history").join(crate::users::space_of(&id)).join("Mine.md").is_dir());
    let mine = t.get("/api/history?path=My%20notes%2FMine.md", &h).await;
    no_leak(&mine.body);
    assert_eq!(labels(&mine.v), [("owner".to_string(), "Owner".to_string())]);
    t.post("/api/me", &t.own(), json!({ "name": "Ann" })).await;
    assert_eq!(t.get("/api/history?path=My%20notes%2FMine.md", &h).await.v[0]["label"], "Ann");
    let snap = mine.v[0]["id"].as_str().unwrap().to_string();
    assert_eq!(t.get(&format!("/api/history/version?path=My%20notes%2FMine.md&id={snap}"), &h).await.v["content"], "v0");
    // Her link's edits are hers too.
    let pan = t.get("/api/history?path=Recipes%2FPancakes.md", &h).await;
    no_leak(&pan.body);
    let l = labels(&pan.v);
    assert_eq!(l[0].1, "You"); // p1, as the user
    assert_eq!(l[1].1, "You"); // p2, through the link before she signed up
    // Others see her edits only by name.
    let other = t.post("/api/shares", &t.own(), json!({ "path": "Recipes", "perm": "edit" })).await.v["token"].as_str().unwrap().to_string();
    assert_eq!(t.put_note("Recipes/Pancakes.md", &h, "p4").await, 200);
    assert_eq!(t.put_note("Recipes/Pancakes.md", &t.own(), "p5").await, 200);
    let r = t.get("/api/history?path=Pancakes.md", &sh(&other)).await;
    assert!(!r.body.contains(&id) && !r.body.contains(&tok[..8]), "{}", r.body);
    assert_eq!(labels(&r.v)[0], ("user".to_string(), "Maja".to_string()));
    // Deletes by a user in a shared folder go to the owner's trash, labelled with their name…
    assert_eq!(t.post("/api/delete", &h, json!({ "path": "Recipes/Pancakes.md" })).await.s, 200);
    let tr = t.get("/api/trash", &t.own()).await.v;
    assert_eq!((tr["items"][0]["by"].as_str(), tr["items"][0]["label"].as_str()), (Some(&*format!("user:{id}")), Some("by Maja")));
    // …but their private deletes go to their own trash, with the note's history.
    assert_eq!(t.post("/api/delete", &h, json!({ "path": "My notes/Mine.md" })).await.s, 200);
    assert_eq!(t.get("/api/trash", &t.own()).await.v["items"].as_array().unwrap().len(), 1);
    let ut = t.dir.join(crate::users::SPACES_TRASH).join(&id);
    let names: Vec<String> = fs::read_dir(&ut).unwrap().map(|e| e.unwrap().file_name().into_string().unwrap()).collect();
    assert_eq!(names.len(), 3, "{names:?}"); // the note, its record, its history
    assert!(names.iter().any(|n| n.ends_with("-Mine.md")) && names.iter().any(|n| n.ends_with(".history")));
    assert!(!t.dir.join(".burrow/history").join(crate::users::space_of(&id)).join("Mine.md").exists());
}

/// The owner can't see or reach a user's private notes through any endpoint.
#[tokio::test]
async fn owner_cannot_reach_private_notes() {
    let t = setup("private").await;
    let (tok, u) = maja(&t).await;
    let h = ck(&u);
    let id = uid(&t, "maja");
    let sp = space(&t, "maja");
    // Maja's notes: a note linking a sibling and an image, a folder, a file, a deleted note.
    assert_eq!(t.post("/api/folder", &h, json!({ "path": "My notes/Garden" })).await.s, 200);
    assert_eq!(t.put_note("My notes/Garden/Spring.md", &h, "springsecret").await, 200);
    assert_eq!(t.upload("My notes", &h).await.s, 200);
    assert_eq!(t.put_note("My notes/Mine.md", &h, "majasecret [[Spring]] ![[u.png]] [x](Garden/Spring.md)").await, 200);
    assert_eq!(t.put("/api/text", &h, json!({ "path": "My notes/t.csv", "content": "majasecret,1" })).await.s, 200);
    assert_eq!(t.put_note("My notes/Gone.md", &h, "gonesecret").await, 200);
    assert_eq!(t.post("/api/delete", &h, json!({ "path": "My notes/Gone.md" })).await.s, 200);
    // Her own links resolve inside her space.
    let r = t.get("/api/refs?path=My%20notes%2FMine.md", &h).await;
    no_leak(&r.body);
    let kinds: Vec<_> = r.v.as_array().unwrap().iter().map(|x| (x["kind"].as_str().unwrap(), x["path"].as_str().unwrap_or(""))).collect();
    assert_eq!(kinds, [("note", "My notes/Garden/Spring.md"), ("file", "My notes/u.png"), ("note", "My notes/Garden/Spring.md")]);
    // The owner has a note that would link to them.
    assert_eq!(t.put_note("Links.md", &t.own(), "[[Spring]] [[Mine]] ![[u.png]]").await, 200);
    let secrets = ["majasecret", "springsecret", "gonesecret", "Spring.md", "Mine.md", "Gone.md", "Garden", "spaces", ".burrow", &id];
    let clean = |r: &R, what: &str| {
        for x in secrets {
            assert!(!r.body.contains(x), "{what}: leaked {x:?} in {}", r.body);
        }
    };
    let o = t.own();
    // Tree, search, facets, props, the zip of everything, users.
    for p in ["/api/tree", "/api/tree?all=1", "/api/search?q=majasecret", "/api/search?q=springsecret", "/api/search?q=in%3A.burrow", "/api/search?q=Garden", "/api/search/facets", "/api/props", "/api/shares", "/api/trash"] {
        let r = t.get(p, &o).await;
        assert_eq!(r.s, 200, "{p}");
        clean(&r, p);
    }
    assert_eq!(t.get("/api/search?q=majasecret", &o).await.v["total"], 0);
    // The users list names the account (and its id), never where its notes are.
    let r = t.get("/api/users", &o).await;
    assert!(!r.body.contains("spaces") && !r.body.contains(".burrow") && !r.body.contains("majasecret"), "{}", r.body);
    let mut hh = axum::http::HeaderMap::new();
    hh.insert("cookie", format!("{SESSION_COOKIE}={}", t.owner).parse().unwrap());
    let scope = t.st.scope(&hh).unwrap();
    let (entries, _) = crate::export::zip_entries(&t.st, &scope, "").unwrap();
    assert!(!entries.is_empty() && entries.iter().all(|e| !e.abs.starts_with(t.dir.join(".burrow"))));
    assert_eq!(t.get("/api/export/zip?check=1", &o).await.s, 200);
    // Wikilinks of the owner's notes never resolve into a private space.
    let r = t.get("/api/refs?path=Links.md", &o).await;
    clean(&r, "refs");
    assert!(r.v.as_array().unwrap().iter().all(|x| x["kind"] == "missing"), "{}", r.body);
    // Base rows (through a page share) list vault notes only.
    let page = t.post("/api/shares", &t.own(), json!({ "path": "Work/Plan.md", "perm": "read" })).await.v["token"].as_str().unwrap().to_string();
    let r = t.get("/api/base-rows?ref=Books.base&page=Plan.md", &sh(&page)).await;
    assert_eq!(r.s, 200, "{}", r.body);
    clean(&r, "base-rows");
    // Every way of naming the space: plain, in folders, URL-encoded (once or twice), backslashes.
    let real = format!(".burrow/spaces/{id}/Mine.md");
    let names = [
        real.clone(),
        format!("/{real}"),
        format!("./{real}"),
        format!("Recipes/../{real}"),
        format!(".burrow/spaces/{id}"),
        format!(".burrow/spaces/{id}/Garden/Spring.md"),
        format!(".burrow/spaces/{id}/u.png"),
        format!(".burrow/spaces/{id}/t.csv"),
        format!(".burrow/history/.burrow/spaces/{id}/Mine.md"),
        format!(".burrow/spaces-trash/{id}"),
        ".burrow/spaces".into(),
        ".burrow".into(),
        format!(".burrow\\spaces\\{id}\\Mine.md"),
        format!("%2Eburrow/spaces/{id}/Mine.md"),
    ];
    let encoded = [
        format!("%2Eburrow%2Fspaces%2F{id}%2FMine.md"),
        format!("%2eburrow/spaces/{id}/Mine.md"),
        format!("%252Eburrow%252Fspaces%252F{id}%252FMine.md"),
        format!("Recipes%2F..%2F.burrow%2Fspaces%2F{id}%2FMine.md"),
    ];
    let qs: Vec<String> = names.iter().map(|n| enc(n)).chain(encoded.iter().cloned()).collect();
    for q in &qs {
        for p in ["/api/note?path=", "/api/note/version?path=", "/api/file?path=", "/api/text?path=", "/api/refs?path=", "/api/history?path=", "/api/props?under=", "/api/export/zip?check=1&path=", "/api/shares/for?path="] {
            let url = format!("{p}{q}");
            let r = t.get(&url, &o).await;
            // Twice-encoded, the name is a literal "%2Eburrow…" in the vault: nothing there either.
            let literal = q.contains("%25");
            assert!(r.s >= 400 || literal && r.s == 200, "{url} → {} {}", r.s, r.body);
            clean(&r, &url);
        }
        let url = format!("/api/history/version?path={q}&id=1");
        let r = t.get(&url, &o).await;
        assert!(r.s >= 400, "{url}");
        clean(&r, &url);
        let r = t.raw("POST", &format!("/api/upload?dir={q}&name=x.png"), &{
            let mut x = o.clone();
            x.push(("X-Requested-With".into(), "burrow".into()));
            x
        }, Some(b"X".to_vec()), "image/png").await;
        assert!(r.s >= 400, "upload {q} → {}", r.s);
    }
    for n in &names {
        let bodies: [(&str, Value); 11] = [
            ("/api/note", json!({ "path": format!("{n}/x.md") })),
            ("/api/folder", json!({ "path": format!("{n}/x") })),
            ("/api/move", json!({ "from": n, "to": "Stolen.md" })),
            ("/api/move", json!({ "from": "Links.md", "to": format!("{n}/Links.md") })),
            ("/api/delete", json!({ "path": n })),
            ("/api/shares", json!({ "path": n, "perm": "read" })),
            ("/api/shares", json!({ "name": "Spy", "perm": "read", "items": [{ "path": n }] })),
            ("/api/shares/items", json!({ "token": tok, "add": [{ "path": n }] })),
            ("/api/history/restore", json!({ "path": n, "id": "1", "version": "x" })),
            ("/api/trash/restore", json!({ "id": n })),
            ("/api/trash/delete", json!({ "id": n })),
        ];
        for (p, b) in bodies {
            let r = t.post(p, &o, b.clone()).await;
            assert!(r.s >= 400, "{p} {b} → {} {}", r.s, r.body);
            clean(&r, p);
        }
        let r = t.put("/api/note", &o, json!({ "path": n, "content": "pwned" })).await;
        assert!(r.s >= 400, "put {n}");
        let r = t.put("/api/text", &o, json!({ "path": n, "content": "pwned" })).await;
        assert!(r.s >= 400, "put text {n}");
    }
    assert!(!t.dir.join("Stolen.md").exists() && t.dir.join("Links.md").is_file());
    assert_eq!(fs::read_to_string(sp.join("Mine.md")).unwrap(), "majasecret [[Spring]] ![[u.png]] [x](Garden/Spring.md)");
    // Share items stayed as they were.
    assert_eq!(t.st.shares.lock().unwrap().iter().find(|s| s.token == tok).unwrap().items.len(), 3);
    // Trash: her private delete is not the owner's to list, read, restore or empty.
    let ut = t.dir.join(crate::users::SPACES_TRASH).join(&id);
    let tid = fs::read_dir(&ut).unwrap().map(|e| e.unwrap().file_name().into_string().unwrap()).find(|n| n.ends_with("-Gone.md")).unwrap();
    assert_eq!(t.get("/api/trash", &o).await.v["items"], json!([]));
    for p in [format!("/api/trash/note?id={}", enc(&tid)), format!("/api/trash/tree?id={}", enc(&tid))] {
        assert!(t.get(&p, &o).await.s >= 400, "{p}");
    }
    assert!(t.post("/api/trash/restore", &o, json!({ "id": tid })).await.s >= 400);
    assert!(t.post("/api/trash/delete", &o, json!({ "id": tid })).await.s >= 400);
    assert_eq!(t.post("/api/trash/empty", &o, json!({})).await.s, 200);
    assert!(ut.join(&tid).is_file());
    // Retention purges it by the same rules.
    assert_eq!(crate::trash::purge_older(&t.st, 1, crate::util::now_ms() - 1000), 0);
    assert_eq!(crate::trash::purge_older(&t.st, 1, crate::util::now_ms() + 2 * crate::trash::DAY_MS), 1);
    assert!(!ut.join(&tid).exists());
    // Owner moves don't touch her space; her own moves rewrite her links only.
    assert_eq!(t.post("/api/move", &o, json!({ "from": "Recipes", "to": "Food" })).await.s, 200);
    let r = t.post("/api/move", &h, json!({ "from": "My notes/Garden/Spring.md", "to": "My notes/Garden/Summer.md" })).await;
    assert_eq!(r.s, 200, "{}", r.body);
    assert_eq!(r.v["updated"], json!(["My notes/Mine.md"]));
    assert_eq!(fs::read_to_string(sp.join("Mine.md")).unwrap(), "majasecret [[Summer]] ![[u.png]] [x](Garden/Summer.md)");
    assert_eq!(fs::read_to_string(t.dir.join("Links.md")).unwrap(), "[[Spring]] [[Mine]] ![[u.png]]");
    // She keeps full rights: history, delete of a folder, all of it inside .burrow/spaces/<id>.
    assert_eq!(t.get("/api/history?path=My%20notes%2FMine.md", &h).await.s, 200);
    assert_eq!(t.post("/api/delete", &h, json!({ "path": "My notes/Garden" })).await.s, 200);
    assert!(!sp.join("Garden").exists());
    assert_eq!(t.get("/api/trash", &o).await.v["items"], json!([]));
    // Deleting her account keeps the notes on disk, reachable by no one.
    assert_eq!(t.post("/api/users/delete", &o, json!({ "id": id })).await.s, 200);
    assert!(sp.join("Mine.md").is_file());
    assert_eq!(t.get("/api/tree", &h).await.s, 401);
    clean(&t.get("/api/tree?all=1", &o).await, "tree after delete");
}

/// A hand-edited users file can't point a user's space anywhere else.
#[tokio::test]
async fn space_is_always_the_id_folder() {
    let t = setup("spacepath").await;
    let (_, u) = maja(&t).await;
    let h = ck(&u);
    assert_eq!(t.get("/api/tree", &h).await.s, 200);
    let id = uid(&t, "maja");
    for bad in ["Private", "", ".burrow", ".burrow/spaces", "People/maja", ".burrow/spaces/u_other"] {
        t.st.users.lock().unwrap().find_mut(&id).unwrap().space = bad.into();
        let r = t.get("/api/tree", &h).await;
        assert_eq!(r.s, 500, "{bad:?}");
        no_leak(&r.body);
        assert!(t.note("My notes/Secret.md", &h).await.s >= 400);
    }
    t.st.users.lock().unwrap().find_mut(&id).unwrap().space = crate::users::space_of(&id);
    assert_eq!(t.get("/api/tree", &h).await.s, 200);
    // A space deleted on disk shows empty and comes back on the next write.
    fs::remove_dir_all(space(&t, "maja")).unwrap();
    let tree = t.get("/api/tree", &h).await.v;
    assert_eq!((tree[0]["name"].as_str(), tree[0]["children"].clone()), (Some("My notes"), json!([])));
    assert_eq!(t.post("/api/note", &h, json!({ "path": "My notes/Again.md" })).await.s, 200);
    assert!(space(&t, "maja").join("Again.md").is_file());
    fs::remove_dir_all(space(&t, "maja")).unwrap();
    assert_eq!(t.upload("My notes", &h).await.s, 200);
    assert!(space(&t, "maja").join("u.png").is_file());
}

#[tokio::test]
async fn favorites_are_per_account() {
    let t = setup("favs").await;
    // the owner's list, deduplicated, in order
    let r = t.put("/api/favorites", &t.own(), json!({ "paths": ["Recipes/Pancakes.md", "Work", "Work"] })).await;
    assert_eq!(r.s, 200, "{}", r.body);
    assert_eq!(t.get("/api/favorites", &t.own()).await.v, json!(["Recipes/Pancakes.md", "Work"]));
    // a user has their own, and never sees the owner's
    let (tok, maja) = maja(&t).await;
    assert_eq!(t.get("/api/favorites", &ck(&maja)).await.v, json!([]));
    assert_eq!(t.put("/api/favorites", &ck(&maja), json!({ "paths": ["Recipes"] })).await.s, 200);
    assert_eq!(t.get("/api/favorites", &ck(&maja)).await.v, json!(["Recipes"]));
    assert_eq!(t.get("/api/favorites", &t.own()).await.v, json!(["Recipes/Pancakes.md", "Work"]));
    // a share link has none, and nobody logged out does
    assert_eq!(t.get("/api/favorites", &sh(&tok)).await.s, 403);
    assert_eq!(t.put("/api/favorites", &sh(&tok), json!({ "paths": ["x"] })).await.s, 403);
    assert_eq!(t.get("/api/favorites", &anon()).await.s, 401);
}

#[tokio::test]
async fn empty_databases_skip_the_trash() {
    let t = setup("emptydb").await;
    for (p, text) in [("Bare/Bare.base", "views: []\n"), ("Rows/Rows.base", "views: []\n"), ("Rows/One.md", "x"), ("Other/Else.base", "views: []\n")] {
        fs::create_dir_all(t.dir.join(p).parent().unwrap()).unwrap();
        fs::write(t.dir.join(p), text).unwrap();
    }
    for p in ["Bare", "Rows", "Other"] {
        assert_eq!(t.post("/api/delete", &t.own(), json!({ "path": p })).await.s, 200);
        assert!(!t.dir.join(p).exists());
    }
    let list = t.get("/api/trash", &t.own()).await;
    let mut kept: Vec<&str> = list.v["items"].as_array().unwrap().iter().map(|i| i["path"].as_str().unwrap()).collect();
    kept.sort_unstable();
    assert_eq!(kept, ["Other", "Rows"]);
}

#[tokio::test]
async fn empty_folders_skip_the_trash() {
    let t = setup("emptydel").await;
    let trash = || fs::read_dir(&t.st.trash).map(|d| d.count()).unwrap_or(0);
    let before = trash();
    fs::create_dir_all(t.dir.join("Gone")).unwrap();
    assert_eq!(t.post("/api/delete", &t.own(), json!({ "path": "Gone" })).await.s, 200);
    assert!(!t.dir.join("Gone").exists());
    assert_eq!(trash(), before, "an empty folder leaves nothing in the trash");
    // a folder with something in it still goes to the trash
    assert_eq!(t.post("/api/delete", &t.own(), json!({ "path": "Recipes" })).await.s, 200);
    assert!(!t.dir.join("Recipes").exists());
    assert!(trash() > before);
}

/// The value a response sets for cookie `name`.
fn set_cookie(r: &R, name: &str) -> Option<String> {
    r.head.lines().filter_map(|l| l.split_once(':')).filter(|(k, _)| k.eq_ignore_ascii_case("set-cookie")).find_map(|(_, v)| v.trim().strip_prefix(&format!("{name}=")).map(|r| r.split(';').next().unwrap_or("").to_string()))
}

#[tokio::test]
async fn locked_folders() {
    let t = setup("locks").await;
    let own = t.own();
    let with = |h: &H, unlock: &str| -> H {
        let mut h = h.clone();
        match h.iter_mut().find(|(k, _)| k == "Cookie") {
            Some((_, v)) => v.push_str(&format!("; burrow_unlock={unlock}")),
            None => h.push(("Cookie".into(), format!("burrow_unlock={unlock}"))),
        }
        h
    };
    // set a password; too short is refused
    assert_eq!(t.post("/api/lock", &own, json!({ "path": "Recipes", "password": "ab" })).await.s, 400);
    assert_eq!(t.post("/api/lock", &own, json!({ "path": "Recipes", "password": "pancake" })).await.s, 200);
    // the owner too: the folder shows, its contents don't, and nothing inside is served
    let tree = t.get("/api/tree?all=1", &own).await.v;
    let rec = tree.as_array().unwrap().iter().find(|n| n["path"] == "Recipes").unwrap().clone();
    assert_eq!((&rec["lock"], &rec["children"]), (&json!("locked"), &json!([])));
    let r = t.note("Recipes/Pancakes.md", &own).await;
    assert_eq!((r.s, r.v["error"].as_str()), (423, Some("locked:Recipes")));
    assert_eq!(t.get("/api/file?path=Recipes%2Fimg%2Fpic.png", &own).await.s, 423);
    assert_eq!(t.put_note("Recipes/New.md", &own, "x").await, 423);
    let found = t.get("/api/search?q=shared", &own).await.v;
    assert!(!found.to_string().contains("Pancakes"), "search leaves locked notes out");
    assert!(!t.get("/api/props", &own).await.body.contains("Pancakes"));
    // a link to it: locked for its visitors as well
    let tok = recipes_link(&t).await;
    assert_eq!(t.note("Pancakes.md", &sh(&tok)).await.s, 423);
    // wrong password, then the right one: open for this browser only
    assert_eq!(t.post("/api/unlock", &own, json!({ "path": "Recipes", "password": "nope" })).await.s, 403);
    let r = t.post("/api/unlock", &own, json!({ "path": "Recipes", "password": "pancake" })).await;
    assert_eq!(r.s, 200);
    let id = set_cookie(&r, "burrow_unlock").expect("unlock cookie");
    let open = with(&own, &id);
    assert_eq!(t.note("Recipes/Pancakes.md", &open).await.s, 200);
    let tree = t.get("/api/tree?all=1", &open).await.v;
    let rec = tree.as_array().unwrap().iter().find(|n| n["path"] == "Recipes").unwrap().clone();
    assert_eq!(rec["lock"], "open");
    assert!(!rec["children"].as_array().unwrap().is_empty());
    assert_eq!(t.note("Recipes/Pancakes.md", &own).await.s, 423, "another browser is still locked out");
    assert_eq!(t.note("Pancakes.md", &sh(&tok)).await.s, 423);
    // only the folder's owner sets or removes its password
    let (_, maja) = maja(&t).await;
    assert_eq!(t.post("/api/lock", &ck(&maja), json!({ "path": "Recipes", "old": "pancake" })).await.s, 403);
    // a page on screen keeps it open; once locked, touching says so
    assert_eq!(t.post("/api/lock/touch", &open, json!({ "path": "Recipes/Pancakes.md" })).await.s, 200);
    assert_eq!(t.post("/api/lock/touch", &own, json!({ "path": "Recipes/Pancakes.md" })).await.s, 423);
    // Lock now
    assert_eq!(t.post("/api/relock", &open, json!({ "path": "Recipes" })).await.s, 200);
    assert_eq!(t.note("Recipes/Pancakes.md", &open).await.s, 423);
    // the lock follows the folder when it moves (moving needs it open)
    assert_eq!(t.post("/api/move", &own, json!({ "from": "Recipes", "to": "Cooking" })).await.s, 423);
    t.post("/api/unlock", &open, json!({ "path": "Recipes", "password": "pancake" })).await;
    assert_eq!(t.post("/api/move", &open, json!({ "from": "Recipes", "to": "Cooking" })).await.s, 200);
    assert_eq!(t.note("Cooking/Pancakes.md", &own).await.s, 423);
    // removing it takes the current password
    assert_eq!(t.post("/api/lock", &own, json!({ "path": "Cooking", "old": "wrong" })).await.s, 403);
    assert_eq!(t.post("/api/lock", &own, json!({ "path": "Cooking", "old": "pancake" })).await.s, 200);
    assert_eq!(t.note("Cooking/Pancakes.md", &own).await.s, 200);
}
