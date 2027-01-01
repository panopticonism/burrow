//! Multi-user sharing end to end, through the real router, with three
//! accounts (the owner, Maja, Sam): account shares in every direction, users'
//! own links, the owner's `.shared` namespace, escapes on every endpoint
//! family, the owner's privacy over user-to-user shares, no re-sharing,
//! account shares never usable as links, throttled username lookups, trash
//! routing, moves and deletes by the sharer, account deletion and the two
//! sign-up switches.

use std::fs;
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::Arc;

use serde_json::{Value, json};

use crate::auth::{self, SESSION_COOKIE, SessionKind};
use crate::{AppState, router, test_state};

const VAULT_SECRET: &str = "topsecret";
const MAJA_SECRET: &str = "majasecret";
const SAM_SECRET: &str = "samsecret";

struct T {
    addr: SocketAddr,
    st: Arc<AppState>,
    dir: PathBuf,
    owner: String,
    maja: String,
    sam: String,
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
    fn o(&self) -> H {
        ck(&self.owner)
    }
    fn m(&self) -> H {
        ck(&self.maja)
    }
    fn s(&self) -> H {
        ck(&self.sam)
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

    /// Share `items` (client paths, each with a perm) with `username`; the share object.
    async fn share(&self, h: &H, username: &str, items: &[(&str, &str)]) -> R {
        let items: Vec<Value> = items.iter().map(|(p, perm)| json!({ "path": p, "perm": perm })).collect();
        self.post("/api/shares", h, json!({ "to_username": username, "perm": "read", "items": items })).await
    }

    fn uid(&self, username: &str) -> String {
        self.st.users.lock().unwrap().by_username(username).unwrap().id.clone()
    }

    fn space(&self, username: &str) -> PathBuf {
        self.dir.join(crate::users::space_of(&self.uid(username)))
    }

    fn top(r: &R) -> Vec<String> {
        r.v.as_array().unwrap().iter().map(|n| n["name"].as_str().unwrap().to_string()).collect()
    }
}

async fn setup(tag: &str) -> T {
    let d = std::env::temp_dir().join(format!("burrow-mu-{tag}-{}", auth::random_hex(6)));
    let files: &[(&str, &str)] = &[
        ("Recipes/Pancakes.md", "# Pancakes\nshared word\n"),
        ("Private/Secret.md", "topsecret shared word"),
        ("att/far.png", "FAR"),
        ("Secret.md", "topsecret too"),
    ];
    for (p, text) in files {
        let abs = d.join(p);
        fs::create_dir_all(abs.parent().unwrap()).unwrap();
        fs::write(abs, text).unwrap();
    }
    let d = d.canonicalize().unwrap();
    let st = Arc::new(test_state(&d));
    let owner = st.new_session(SessionKind::Owner);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let app = router(st.clone());
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let mut t = T { addr, st, dir: d, owner, maja: String::new(), sam: String::new() };
    for (un, name, pw) in [("maja", "Maja", "maja-pass-1"), ("sam", "Sam", "sam-pass-12")] {
        let r = t.post("/api/users", &t.o(), json!({ "username": un, "name": name, "password": pw })).await;
        assert_eq!(r.s, 200, "{}", r.body);
    }
    // Maja's space: a folder with a page and an image, a diary, a page
    // referencing the vault, and a base embedded in a page.
    let m = t.space("maja");
    for (p, text) in [
        ("Garden/Spring.md", "spring shared word"),
        ("Garden/img/g.png", "GPNG"),
        ("Diary.md", "majasecret shared word"),
        ("Page.md", "maja page shared word ![[g.png]] ![[far.png]] [[Secret]] ![[B.base]]"),
        ("B.base", "views:\n  - type: table\n    name: All\n"),
    ] {
        let abs = m.join(p);
        fs::create_dir_all(abs.parent().unwrap()).unwrap();
        fs::write(abs, text).unwrap();
    }
    let s = t.space("sam");
    for (p, text) in [("Recipes/Soup.md", "soup shared word"), ("Secret.md", "samsecret shared word")] {
        let abs = s.join(p);
        fs::create_dir_all(abs.parent().unwrap()).unwrap();
        fs::write(abs, text).unwrap();
    }
    for who in ["maja", "sam"] {
        let pw = if who == "maja" { "maja-pass-1" } else { "sam-pass-12" };
        let r = t.post("/api/login", &anon(), json!({ "username": who, "password": pw })).await;
        assert_eq!(r.s, 200);
        let c = r.cookie.unwrap();
        if who == "maja" {
            t.maja = c;
        } else {
            t.sam = c;
        }
    }
    t
}

/// The standard shares: owner → Maja (Recipes, edit), Maja → Sam (Garden,
/// edit; Page.md, read), Maja → owner (Page.md, read; Garden, edit),
/// Sam → Maja (his Recipes, read). Returns the four share objects.
async fn standard(t: &T) -> [Value; 4] {
    let a = t.share(&t.o(), "maja", &[("Recipes", "edit")]).await;
    assert_eq!(a.s, 200, "{}", a.body);
    let b = t.share(&t.m(), "sam", &[("My notes/Garden", "edit"), ("My notes/Page.md", "read")]).await;
    assert_eq!(b.s, 200, "{}", b.body);
    let c = t.share(&t.m(), "owner", &[("My notes/Page.md", "read"), ("My notes/Garden", "edit")]).await;
    assert_eq!(c.s, 200, "{}", c.body);
    let d = t.share(&t.s(), "maja", &[("My notes/Recipes", "read")]).await;
    assert_eq!(d.s, 200, "{}", d.body);
    [a.v, b.v, c.v, d.v]
}

fn no(body: &str, bad: &[&str]) {
    for b in bad {
        assert!(!body.contains(b), "leaked {b:?} in {body}");
    }
}

#[tokio::test]
async fn shares_in_every_direction() {
    let t = setup("dirs").await;
    let before = t.get("/api/tree", &t.o()).await.body;
    let [a, b, c, _] = standard(&t).await;
    // The share objects: account shares, client paths in the sharer's namespace.
    assert_eq!((a["kind"].as_str(), a["to"]["username"].as_str(), a["name"].as_str(), a["items"][0]["path"].as_str()), (Some("account"), Some("maja"), Some("Maja"), Some("Recipes")));
    assert!(a["token"].as_str().unwrap().starts_with("acct_") && a["token"] == a["id"]);
    assert_eq!(b["items"][0]["path"], "My notes/Garden");
    assert_eq!((c["to"]["username"].as_str(), c["to"]["name"].as_str()), (Some("owner"), Some("Owner")));
    no(&b.body_str(), &[".burrow", "spaces"]);
    // A second share with the same person extends the first.
    let again = t.share(&t.o(), "maja", &[("Private/Secret.md", "read")]).await;
    assert_eq!((again.s, again.v["token"].as_str(), again.v["items"].as_array().unwrap().len()), (200, a["token"].as_str(), 2));
    assert_eq!(t.post("/api/shares/items", &t.o(), json!({ "token": a["token"], "remove": ["Private/Secret.md"] })).await.v["items"].as_array().unwrap().len(), 1);

    // Maja: My notes, then the owner's Recipes and Sam's Recipes (labels deduped), each with `from`.
    let me = t.get("/api/me", &t.m()).await.v;
    let items: Vec<_> = me["items"].as_array().unwrap().iter().map(|i| (i["label"].as_str().unwrap(), i["perm"].as_str().unwrap(), i["own"].as_bool().unwrap(), i["from"].as_str().unwrap())).collect();
    assert_eq!(items, [("My notes", "edit", true, "you"), ("Recipes", "edit", false, "Owner"), ("Recipes (2)", "read", false, "Sam")]);
    assert_eq!(t.note("Recipes (2)/Soup.md", &t.m()).await.v["content"], "soup shared word");
    assert_eq!(t.put_note("Recipes (2)/Soup.md", &t.m(), "x").await, 403);
    assert_eq!(t.put_note("Recipes/Pancakes.md", &t.m(), "maja edit").await, 200);
    // Sam: Maja's Garden (edit) and Page.md (read).
    let me = t.get("/api/me", &t.s()).await.v;
    let items: Vec<_> = me["items"].as_array().unwrap().iter().map(|i| (i["label"].as_str().unwrap(), i["perm"].as_str().unwrap(), i["from"].as_str().unwrap())).collect();
    assert_eq!(items, [("My notes", "edit", "you"), ("Garden", "edit", "Maja"), ("Page.md", "read", "Maja")]);
    let tree = t.get("/api/tree", &t.s()).await;
    assert_eq!(T::top(&tree), ["My notes", "Garden", "Page.md"]);
    no(&tree.body, &[MAJA_SECRET, "Diary", ".burrow", "spaces", "Pancakes"]);
    assert_eq!(t.put_note("Garden/Spring.md", &t.s(), "sam was here").await, 200);
    assert_eq!(fs::read_to_string(t.space("maja").join("Garden/Spring.md")).unwrap(), "sam was here");
    assert_eq!(t.post("/api/note", &t.s(), json!({ "path": "Garden/New.md" })).await.s, 200);
    assert_eq!(t.put_note("Page.md", &t.s(), "x").await, 403);

    // The owner: the vault exactly as before, then `.shared` last.
    let tree = t.get("/api/tree", &t.o()).await;
    let nodes = tree.v.as_array().unwrap();
    let vault: Vec<Value> = nodes[..nodes.len() - 1].to_vec();
    assert_eq!(serde_json::to_string(&vault).unwrap(), before);
    let shared = nodes.last().unwrap();
    assert_eq!((shared["name"].as_str(), shared["path"].as_str(), shared["dir"].as_bool()), (Some(".shared"), Some(".shared"), Some(true)));
    let kids: Vec<_> = shared["children"].as_array().unwrap().iter().map(|n| n["path"].as_str().unwrap()).collect();
    assert_eq!(kids, [".shared/Page.md", ".shared/Garden"]);
    assert_eq!(shared["children"][1]["children"][0]["path"].as_str().unwrap().split('/').take(2).collect::<Vec<_>>(), [".shared", "Garden"]);
    no(&tree.body, &[MAJA_SECRET, "Diary", "spaces", SAM_SECRET]);
    let me = t.get("/api/me", &t.o()).await.v;
    assert_eq!(me["shared_root"], ".shared");
    let items: Vec<_> = me["items"].as_array().unwrap().iter().map(|i| (i["label"].as_str().unwrap(), i["perm"].as_str().unwrap(), i["from"].as_str().unwrap(), i["path"].as_str().unwrap())).collect();
    assert_eq!(items, [("Page.md", "read", "Maja", ".shared/Page.md"), ("Garden", "edit", "Maja", ".shared/Garden")]);
    // Owner client paths are untouched; the shared items behave like a user's.
    assert_eq!(t.note("Recipes/Pancakes.md", &t.o()).await.v["path"], "Recipes/Pancakes.md");
    assert_eq!(t.note(".shared/Page.md", &t.o()).await.v["path"], ".shared/Page.md");
    assert_eq!(t.put_note(".shared/Page.md", &t.o(), "x").await, 403);
    assert_eq!(t.put_note(".shared/Garden/Spring.md", &t.o(), "owner edit").await, 200);
    assert_eq!(t.post("/api/note", &t.o(), json!({ "path": ".shared/Garden/Owner.md" })).await.v["path"], ".shared/Garden/Owner.md");
    assert!(t.space("maja").join("Garden/Owner.md").is_file());
    assert_eq!(t.post("/api/move", &t.o(), json!({ "from": ".shared/Garden/Owner.md", "to": ".shared/Garden/img/Owner.md" })).await.s, 200);
    assert_eq!(t.post("/api/move", &t.o(), json!({ "from": ".shared/Garden/img/Owner.md", "to": "Owner.md" })).await.s, 403);
    assert_eq!(t.post("/api/move", &t.o(), json!({ "from": "Secret.md", "to": ".shared/Nowhere/Secret.md" })).await.s, 404);
    assert!(t.get("/api/history?path=.shared%2FGarden%2FSpring.md", &t.o()).await.s == 200);
    assert_eq!(t.get("/api/history?path=.shared%2FPage.md", &t.o()).await.s, 403);
    // Search and props cover the owner's shared items under `.shared`.
    let r = t.get("/api/search?q=spring", &t.o()).await;
    assert!(r.body.contains(".shared/Garden/Spring.md"), "{}", r.body);
    assert_eq!(t.get("/api/props?under=.shared%2FGarden", &t.o()).await.s, 200);
    // History labels: each person's name; "You" for yourself.
    assert_eq!(t.get("/api/history?path=Garden%2FSpring.md", &t.m()).await.s, 404); // not a path in Maja's namespace
    let h = t.get("/api/history?path=My%20notes%2FGarden%2FSpring.md", &t.m()).await.v;
    let labels: Vec<String> = h.as_array().unwrap().iter().map(|x| x["label"].as_str().unwrap().to_string()).collect();
    assert!(labels.contains(&"Sam".to_string()), "{labels:?}");
    let hs = t.get("/api/history?path=Garden%2FSpring.md", &t.s()).await.v;
    assert!(hs.as_array().unwrap().iter().any(|x| x["label"] == "You"), "{hs}");
    assert!(!hs.to_string().contains(&t.uid("maja")), "{hs}");
}

trait BodyStr {
    fn body_str(&self) -> String;
}
impl BodyStr for Value {
    fn body_str(&self) -> String {
        self.to_string()
    }
}

#[tokio::test]
async fn escapes_on_every_endpoint() {
    let t = setup("esc").await;
    let [_, b, c, _] = standard(&t).await;
    let maja_id = t.uid("maja");
    let sam_id = t.uid("sam");
    let bad_for_sam: Vec<String> = [
        "Diary.md",
        "Garden/../Diary.md",
        "Page.md/../Diary.md",
        "My notes/../Diary.md",
        &format!("../.burrow/spaces/{maja_id}/Diary.md"),
        &format!(".burrow/spaces/{maja_id}/Diary.md"),
        "Garden/../../Private/Secret.md",
        "Private/Secret.md",
        "Recipes/Pancakes.md",
        ".shared/Page.md",
        ".shared/Garden/Spring.md",
        "Notes/Private/Secret.md",
    ]
    .iter()
    .map(|s| s.to_string())
    .collect();
    let bad_for_owner: Vec<String> = [
        ".shared/Diary.md",
        ".shared/../Private/Secret.md",
        ".shared/Garden/../Diary.md",
        ".shared/Garden/../../Diary.md",
        ".shared/Page.md/../Diary.md",
        &format!(".shared/{maja_id}/Diary.md"),
        &format!(".burrow/spaces/{maja_id}/Diary.md"),
        &format!(".burrow/spaces/{sam_id}/Secret.md"),
        ".shared/Recipes/Soup.md",
        ".shared/My notes/Diary.md",
        ".Shared/Page.md",
        ".shared/.burrow/users.json",
    ]
    .iter()
    .map(|s| s.to_string())
    .collect();
    let secrets = [VAULT_SECRET, MAJA_SECRET, SAM_SECRET, "Diary"];
    for (h, list) in [(t.s(), &bad_for_sam), (t.o(), &bad_for_owner)] {
        for bad in list.iter() {
            let r = t.note(bad, &h).await;
            assert!(r.s >= 400, "note {bad:?} → {} {}", r.s, r.body);
            no(&r.body, &secrets);
            let r = t.get(&format!("/api/file?path={}", enc(bad)), &h).await;
            assert!(r.s >= 400, "file {bad:?}");
            no(&r.body, &secrets);
            assert!(t.get(&format!("/api/text?path={}", enc(bad)), &h).await.s >= 400, "text {bad:?}");
            assert!(t.get(&format!("/api/history?path={}", enc(bad)), &h).await.s >= 400, "history {bad:?}");
            assert!(t.get(&format!("/api/refs?path={}", enc(bad)), &h).await.s >= 400, "refs {bad:?}");
            assert!(t.put_note(bad, &h, "pwned").await >= 400, "put {bad:?}");
            assert!(t.post("/api/note", &h, json!({ "path": format!("{bad}/x.md") })).await.s >= 400, "create {bad:?}");
            assert!(t.post("/api/folder", &h, json!({ "path": bad })).await.s >= 400, "folder {bad:?}");
            assert!(t.post("/api/delete", &h, json!({ "path": bad })).await.s >= 400, "delete {bad:?}");
            assert!(t.put("/api/text", &h, json!({ "path": bad, "content": "x" })).await.s >= 400, "put text {bad:?}");
            assert!(t.upload(bad, &h).await.s >= 400, "upload {bad:?}");
            assert!(t.get(&format!("/api/export/zip?check=1&path={}", enc(bad)), &h).await.s >= 400, "zip {bad:?}");
            assert!(t.get(&format!("/api/props?under={}", enc(bad)), &h).await.s >= 400, "props {bad:?}");
        }
    }
    assert_eq!(fs::read_to_string(t.space("maja").join("Diary.md")).unwrap(), "majasecret shared word");
    assert_eq!(fs::read_to_string(t.dir.join("Private/Secret.md")).unwrap(), "topsecret shared word");
    // The virtual tops are read-only: `.shared` itself, the items themselves.
    for (h, p) in [(t.o(), ".shared"), (t.o(), ".shared/Garden"), (t.o(), ".shared/New.md"), (t.s(), "Garden"), (t.s(), "New.md")] {
        assert!(t.post("/api/delete", &h, json!({ "path": p })).await.s >= 400, "delete {p}");
        assert!(t.post("/api/note", &h, json!({ "path": format!("{p}.md") })).await.s >= 400, "create {p}");
        assert!(t.post("/api/move", &h, json!({ "from": p, "to": format!("{p} 2") })).await.s >= 400, "move {p}");
    }
    assert!(t.post("/api/folder", &t.o(), json!({ "path": ".shared" })).await.s >= 400);
    assert!(t.post("/api/folder", &t.o(), json!({ "path": ".shared/x" })).await.s >= 400);
    assert!(!t.dir.join(".shared").exists());

    // A page from a user's space never fetches the vault, even read-only.
    let r = t.get("/api/refs?path=Page.md", &t.s()).await;
    assert_eq!(r.s, 200);
    no(&r.body, &["att/", "Private", VAULT_SECRET]);
    let kinds: Vec<_> = r.v.as_array().unwrap().iter().map(|x| (x["raw"].as_str().unwrap(), x["kind"].as_str().unwrap(), x["url"].as_str().map(str::to_string))).collect();
    // g.png is inside Garden, which Sam has too: by path.
    assert_eq!(kinds[0], ("g.png", "file", Some("/api/file?path=Garden%2Fimg%2Fg.png".to_string())));
    assert_eq!((kinds[1].1, &kinds[1].2), ("missing", &None)); // far.png is the owner's
    assert_eq!(kinds[2].1, "missing"); // [[Secret]] is the owner's (and Sam's own)
    assert_eq!(t.get("/api/file?ref=g.png&t=wiki&page=Page.md", &t.s()).await.body, "GPNG");
    assert_eq!(t.get("/api/file?ref=far.png&t=wiki&page=Page.md", &t.s()).await.s, 404);
    // The owner reads it the same way, through `.shared`.
    assert_eq!(t.get("/api/file?ref=g.png&t=wiki&page=.shared%2FPage.md", &t.o()).await.body, "GPNG");
    assert_eq!(t.get("/api/file?ref=far.png&t=wiki&page=.shared%2FPage.md", &t.o()).await.s, 404);
    // Its base lists only Maja's notes, never the vault's.
    let r = t.get("/api/base-rows?ref=B.base&page=Page.md", &t.s()).await;
    assert_eq!(r.s, 200, "{}", r.body);
    let names: Vec<_> = r.v["rows"].as_array().unwrap().iter().map(|x| x["name"].as_str().unwrap()).collect();
    assert!(names.contains(&"Diary.md") && !names.contains(&"Pancakes.md") && !names.contains(&"Secret.md"), "{names:?}");

    // Account shares are never links: not as a header, not as `?s=`.
    for tok in [b["token"].as_str().unwrap(), c["token"].as_str().unwrap()] {
        for p in ["/api/tree", "/api/share-info", "/api/note?path=Garden%2FSpring.md", "/api/search?q=shared"] {
            let r = t.get(p, &sh(tok)).await;
            assert_eq!(r.s, 404, "{p} with {tok}");
            no(&r.body, &secrets);
        }
        assert_eq!(t.get(&format!("/api/file?path=Garden%2Fimg%2Fg.png&s={tok}"), &anon()).await.s, 404);
        assert_eq!(t.get(&format!("/api/export/zip?path=Garden&s={tok}"), &anon()).await.s, 404);
        assert_eq!(t.post("/api/share-unlock", &sh(tok), json!({ "password": "" })).await.s, 404);
        assert_eq!(t.post("/api/signup", &sh(tok), json!({ "username": "evil", "password": "evil-pass-1" })).await.s, 404);
    }

    // No re-sharing: only the owner of an item shares it.
    t.st.users.lock().unwrap().signup_user_links = true;
    let reshare: [(H, Value); 9] = [
        (t.s(), json!({ "to_username": "owner", "perm": "edit", "items": [{ "path": "Garden" }] })),
        (t.s(), json!({ "to_username": "owner", "perm": "edit", "items": [{ "path": "Garden/Spring.md" }] })),
        (t.s(), json!({ "name": "x", "perm": "edit", "items": [{ "path": "Garden" }] })),
        (t.s(), json!({ "path": "Page.md", "perm": "read" })),
        (t.m(), json!({ "to_username": "sam", "perm": "edit", "items": [{ "path": "Recipes" }] })),
        (t.m(), json!({ "path": "Recipes (2)", "perm": "read" })),
        (t.o(), json!({ "to_username": "sam", "perm": "edit", "items": [{ "path": ".shared/Garden" }] })),
        (t.o(), json!({ "path": ".shared/Page.md", "perm": "read" })),
        (t.o(), json!({ "name": "x", "perm": "read", "items": [{ "path": ".shared/Garden/Spring.md" }] })),
    ];
    for (h, body) in &reshare {
        let r = t.post("/api/shares", h, body.clone()).await;
        assert_eq!((r.s, r.v["error"].as_str()), (403, Some("Only the owner can share this")), "{body}");
    }
    let sam_own = t.share(&t.s(), "owner", &[("My notes/Secret.md", "read")]).await.v;
    assert_eq!(t.post("/api/shares/items", &t.s(), json!({ "token": sam_own["token"], "add": [{ "path": "Garden" }] })).await.s, 403);
    assert_eq!(t.post("/api/shares/items", &t.o(), json!({ "token": c["token"], "add": [{ "path": "Recipes" }] })).await.s, 404);
    for p in ["Garden", "Page.md", "Recipes (2)"] {
        assert_eq!(t.get(&format!("/api/shares/for?path={}", enc(p)), &t.s()).await.s, 403, "{p}");
    }
    assert_eq!(t.get("/api/shares/for?path=.shared%2FGarden", &t.o()).await.s, 403);
    // Nobody manages anyone else's shares.
    for (h, tok) in [(t.o(), b["token"].clone()), (t.s(), b["token"].clone()), (t.s(), c["token"].clone()), (t.m(), sam_own["token"].clone())] {
        assert_eq!(t.post("/api/shares/delete", &h, json!({ "token": tok })).await.s, 404);
        assert_eq!(t.post("/api/shares/update", &h, json!({ "token": tok, "perm": "edit" })).await.s, 404);
        assert_eq!(t.post("/api/shares/items", &h, json!({ "token": tok, "remove": ["My notes/Garden"] })).await.s, 404);
    }
    assert_eq!(t.st.grants.lock().unwrap().len(), 5);
    // Self-shares and unknown accounts.
    assert_eq!(t.share(&t.m(), "maja", &[("My notes/Diary.md", "read")]).await.s, 400);
    assert_eq!(t.share(&t.o(), "owner", &[("Secret.md", "read")]).await.s, 400);
    let r = t.share(&t.m(), "nobody", &[("My notes/Diary.md", "read")]).await;
    assert_eq!((r.s, r.v["error"].as_str()), (404, Some("No account with that username")));
    // A link visitor can't manage shares or look anyone up.
    let link = t.post("/api/shares", &t.m(), json!({ "path": "My notes/Garden", "perm": "read" })).await.v["token"].as_str().unwrap().to_string();
    assert_eq!(t.post("/api/users/lookup", &sh(&link), json!({ "username": "sam" })).await.s, 401);
    assert_eq!(t.post("/api/shares", &sh(&link), json!({ "to_username": "sam", "perm": "read", "items": [] })).await.s, 401);
    let mut both = t.m();
    both.extend(sh(&link));
    assert_eq!(t.post("/api/users/lookup", &both, json!({ "username": "sam" })).await.s, 403);
    assert_eq!(t.get("/api/people/recent", &anon()).await.s, 401);
    // The owner can't give a user's invite to a new account.
    t.st.users.lock().unwrap().signup_user_links = true;
    let person = t.post("/api/shares", &t.m(), json!({ "name": "Kim", "perm": "read", "items": [{ "path": "My notes/Garden" }] })).await.v["token"].as_str().unwrap().to_string();
    assert_eq!(t.post("/api/users", &t.o(), json!({ "username": "kim", "password": "kim-pass-12", "share": person })).await.s, 400);
}

#[tokio::test]
async fn claiming_a_link() {
    let t = setup("claim").await;
    let tok = t.post("/api/shares", &t.o(), json!({ "path": "Recipes", "perm": "edit" })).await.v["token"].as_str().unwrap().to_string();
    let with = |c: H, tok: &str| -> H { c.into_iter().chain(sh(tok)).collect() };
    // Who's asked: a signed-in user, not the owner who made it, not a visitor.
    assert_eq!(t.get("/api/share-info", &with(t.m(), &tok)).await.v["claim"], true);
    assert_eq!(t.get("/api/share-info", &with(t.o(), &tok)).await.v["claim"], false);
    assert_eq!(t.get("/api/share-info", &sh(&tok)).await.v["claim"], false);
    // Not with the link header (that's the visitor), not the owner, not unknown links.
    assert_eq!(t.post("/api/links/claim", &with(t.m(), &tok), json!({ "token": tok })).await.s, 403);
    assert_eq!(t.post("/api/links/claim", &t.o(), json!({ "token": tok })).await.s, 403);
    assert_eq!(t.post("/api/links/claim", &t.m(), json!({ "token": "nope" })).await.s, 404);
    // Maja adds it: the owner's Recipes, Can edit, in her sidebar; the link opens nothing more.
    let r = t.post("/api/links/claim", &t.m(), json!({ "token": tok })).await;
    assert_eq!(r.s, 200, "{}", r.body);
    let me = t.get("/api/me", &t.m()).await.v;
    let items: Vec<_> = me["items"].as_array().unwrap().iter().map(|i| (i["label"].as_str().unwrap(), i["perm"].as_str().unwrap(), i["from"].as_str().unwrap())).collect();
    assert_eq!(items, [("My notes", "edit", "you"), ("Recipes", "edit", "Owner")]);
    assert_eq!(t.put_note("Recipes/Pancakes.md", &t.m(), "maja edit").await, 200);
    for who in [sh(&tok), with(t.s(), &tok), with(t.o(), &tok)] {
        let r = t.get("/api/share-info", &who).await;
        assert_eq!(r.s, 410, "{}", r.body);
        assert!(r.body.contains("claimed"), "{}", r.body);
    }
    // Her own browser on it goes to her notes; Sam can't claim it after her.
    assert_eq!(t.get("/api/share-info", &with(t.m(), &tok)).await.v, json!({ "used": true, "yours": true }));
    assert_eq!(t.post("/api/links/claim", &t.s(), json!({ "token": tok })).await.s, 410);
    // The owner's Sharing: Maja as a person, no link.
    let list = t.get("/api/shares", &t.o()).await.v;
    let kinds: Vec<_> = list.as_array().unwrap().iter().map(|s| (s["kind"].as_str().unwrap(), s["to"]["username"].as_str())).collect();
    assert_eq!(kinds, [("account", Some("maja"))]);
    // A user's link: another user can claim it, its maker can't, the owner isn't asked.
    let stok = t.post("/api/shares", &t.s(), json!({ "path": "My notes/Recipes", "perm": "read" })).await.v["token"].as_str().unwrap().to_string();
    assert_eq!(t.get("/api/share-info", &with(t.o(), &stok)).await.v["claim"], false);
    assert_eq!(t.post("/api/links/claim", &t.s(), json!({ "token": stok })).await.s, 403);
    assert_eq!(t.post("/api/links/claim", &t.m(), json!({ "token": stok })).await.s, 200);
    // A password link: only once it's unlocked.
    let p = t.post("/api/shares", &t.o(), json!({ "path": "Private", "perm": "read", "password": "hunter22" })).await.v["token"].as_str().unwrap().to_string();
    assert_eq!(t.get("/api/share-info", &with(t.s(), &p)).await.v["claim"], false);
    assert_eq!(t.post("/api/links/claim", &t.s(), json!({ "token": p })).await.s, 401);
}

#[tokio::test]
async fn invites() {
    let t = setup("invites").await;
    let body = |name: &str| json!({ "name": name, "perm": "edit", "items": [{ "path": "Recipes" }, { "path": "Secret.md", "perm": "read" }] });
    let with = |c: H, tok: &str| -> H { c.into_iter().chain(sh(tok)).collect() };
    let tok = t.post("/api/shares", &t.o(), body("Kim")).await.v["token"].as_str().unwrap().to_string();
    // A visitor sees who it's from and what's on it, never its name, and can't open anything.
    let i = t.get("/api/share-info", &sh(&tok)).await.v;
    assert_eq!((i["kind"].as_str(), i["from"].as_str(), i["signup"].as_bool(), i["claim"].as_bool(), i["mine"].as_bool()), (Some("invite"), Some("Owner"), Some(true), Some(false), Some(false)));
    assert_eq!(i["items"], json!([{ "label": "Recipes", "is_dir": true }, { "label": "Secret.md", "is_dir": false }]));
    assert!(!i.to_string().contains("Kim"));
    assert_eq!(t.get("/api/tree", &sh(&tok)).await.s, 403);
    assert_eq!(t.note("Recipes/Pancakes.md", &sh(&tok)).await.s, 403);
    // Its maker is told it's theirs; a signed-in user may accept it.
    assert_eq!(t.get("/api/share-info", &with(t.o(), &tok)).await.v["mine"], true);
    assert_eq!(t.get("/api/share-info", &with(t.m(), &tok)).await.v["claim"], true);
    // Maja accepts: the owner's Recipes (edit) and Secret.md (read) are hers; the invite is used up.
    assert_eq!(t.post("/api/links/claim", &t.m(), json!({ "token": tok })).await.s, 200);
    let me = t.get("/api/me", &t.m()).await.v;
    let items: Vec<_> = me["items"].as_array().unwrap().iter().map(|i| (i["label"].as_str().unwrap(), i["perm"].as_str().unwrap())).collect();
    assert_eq!(items, [("My notes", "edit"), ("Recipes", "edit"), ("Secret.md", "read")]);
    assert_eq!(t.get("/api/share-info", &sh(&tok)).await.s, 410);
    // the owner hears about it, opening the page on it
    let ib = t.get("/api/inbox", &t.o()).await.v;
    let n = &ib["items"][0];
    assert_eq!((n["kind"].as_str(), n["who"].as_str(), n["title"].as_str(), n["page"].as_str()), (Some("accepted"), Some("Maja"), Some("Recipes and Secret"), Some("Secret.md")), "{ib}");
    assert_eq!(t.post("/api/links/claim", &t.s(), json!({ "token": tok })).await.s, 410);
    // Making an account with an invite: the account gets what's on it, the invite is used up.
    let lee = t.post("/api/shares", &t.o(), body("Lee")).await.v["token"].as_str().unwrap().to_string();
    let r = t.post("/api/signup", &sh(&lee), json!({ "username": "lee", "password": "lee-pass-12" })).await;
    assert_eq!(r.s, 200, "{}", r.body);
    let lee_h: H = vec![("Cookie".into(), format!("{SESSION_COOKIE}={}", r.cookie.unwrap()))];
    let items = t.get("/api/me", &lee_h).await.v["items"].as_array().unwrap().iter().map(|i| i["label"].as_str().unwrap().to_string()).collect::<Vec<_>>();
    assert_eq!(items, ["My notes", "Recipes", "Secret.md"]);
    assert_eq!(t.get("/api/share-info", &sh(&lee)).await.s, 410);
    assert_eq!(t.post("/api/signup", &sh(&lee), json!({ "username": "lee2", "password": "lee-pass-12" })).await.s, 410);
    // In the owner's Sharing they're people now; no invites are left.
    let list = t.get("/api/shares", &t.o()).await.v;
    let kinds: Vec<_> = list.as_array().unwrap().iter().map(|s| (s["kind"].as_str().unwrap(), s["to"]["username"].as_str())).collect();
    assert_eq!(kinds, [("account", Some("maja")), ("account", Some("lee"))]);
    // Users send invites only when the owner lets them; then those invites offer sign-up too.
    let sam = json!({ "name": "Sam", "perm": "read", "items": [{ "path": "My notes/Garden" }] });
    assert_eq!(t.get("/api/me", &t.m()).await.v["invites"], false);
    assert_eq!(t.post("/api/shares", &t.m(), sam.clone()).await.s, 403);
    assert_eq!(t.post("/api/settings", &t.o(), json!({ "signup_user_links": true })).await.s, 200);
    assert_eq!(t.get("/api/me", &t.m()).await.v["invites"], true);
    let m = t.post("/api/shares", &t.m(), sam).await.v["token"].as_str().unwrap().to_string();
    assert_eq!(t.get("/api/share-info", &sh(&m)).await.v["signup"], true);
    assert_eq!(t.post("/api/settings", &t.o(), json!({ "signup": false })).await.s, 200);
    assert_eq!(t.get("/api/share-info", &sh(&m)).await.v["signup"], false);
    assert_eq!(t.post("/api/signup", &sh(&m), json!({ "username": "sam2", "password": "sam-pass-123" })).await.s, 403);
    // A user's invite: another user accepts it; the owner isn't asked.
    assert_eq!(t.get("/api/share-info", &with(t.o(), &m)).await.v["claim"], false);
    assert_eq!(t.post("/api/links/claim", &t.s(), json!({ "token": m })).await.s, 200);
}

#[tokio::test]
async fn nobody_shares_all_their_notes() {
    let t = setup("all").await;
    t.st.users.lock().unwrap().signup_user_links = true;
    // The owner's whole vault and a user's whole My notes: not as a link, an invite, an
    // account share or an added item. Their folders and pages still can be.
    for (who, all) in [(t.o(), ""), (t.m(), "My notes")] {
        assert_eq!(t.post("/api/shares", &who, json!({ "path": all, "perm": "read" })).await.s, 400);
        assert_eq!(t.post("/api/shares", &who, json!({ "name": "Kim", "perm": "read", "items": [{ "path": all }] })).await.s, 400);
        assert_eq!(t.post("/api/shares", &who, json!({ "to_username": "sam", "perm": "read", "items": [{ "path": all }] })).await.s, 400);
    }
    assert_eq!(t.post("/api/shares", &t.m(), json!({ "path": "My notes/Diary.md", "perm": "read" })).await.s, 200);
}

#[tokio::test]
async fn lookups_cannot_enumerate() {
    let t = setup("lookup").await;
    let r = t.post("/api/users/lookup", &t.m(), json!({ "username": " SAM " })).await;
    assert_eq!(r.v, json!({ "exists": true, "username": "sam", "name": "Sam" }));
    assert_eq!(t.post("/api/users/lookup", &t.m(), json!({ "username": "owner" })).await.v, json!({ "exists": true, "username": "owner", "name": "Owner" }));
    assert_eq!(t.post("/api/users/lookup", &t.m(), json!({ "username": "nobody" })).await.v, json!({ "exists": false }));
    assert_eq!(t.post("/api/users/lookup", &anon(), json!({ "username": "sam" })).await.s, 401);
    // The owner's username, once set, finds the owner; nothing else about them shows.
    assert_eq!(t.post("/api/me", &t.o(), json!({ "username": "ann", "current_password": "pw", "name": "Ann" })).await.s, 200);
    assert_eq!(t.post("/api/users/lookup", &t.m(), json!({ "username": "ann" })).await.v, json!({ "exists": true, "username": "ann", "name": "Ann" }));
    // 20 a minute per caller, counting shares by username too; others unaffected.
    for i in 4..20 {
        assert_eq!(t.post("/api/users/lookup", &t.m(), json!({ "username": format!("guess{i}") })).await.s, 200, "{i}");
    }
    let r = t.post("/api/users/lookup", &t.m(), json!({ "username": "sam" })).await;
    assert_eq!(r.s, 429);
    assert!(r.v["error"].is_string());
    assert_eq!(t.share(&t.m(), "sam", &[("My notes/Diary.md", "read")]).await.s, 429);
    assert_eq!(t.post("/api/users/lookup", &t.s(), json!({ "username": "maja" })).await.v["exists"], true);
    // No endpoint lists accounts to users.
    for p in ["/api/users", "/api/people/recent"] {
        let r = t.get(p, &t.s()).await;
        no(&r.body, &["maja", "Maja"]);
    }
}

#[tokio::test]
async fn owner_never_sees_user_to_user_shares() {
    let t0 = setup("privacy").await;
    let t = &t0;
    let [a, b, c, d] = standard(t).await;
    // Every caller lists only their own outgoing shares.
    let tokens = |h: H| async move { t.get("/api/shares", &h).await.v.as_array().unwrap().iter().map(|x| x["token"].as_str().unwrap().to_string()).collect::<Vec<_>>() };
    assert_eq!(tokens(t.o()).await, [a["token"].as_str().unwrap()]);
    assert_eq!(tokens(t.m()).await, [b["token"].as_str().unwrap(), c["token"].as_str().unwrap()]);
    assert_eq!(tokens(t.s()).await, [d["token"].as_str().unwrap()]);
    // Users' invites too, with their own names, stay out of the owner's lists.
    t.st.users.lock().unwrap().signup_user_links = true;
    let grandma = t.post("/api/shares", &t.m(), json!({ "name": "Grandma", "perm": "edit", "items": [{ "path": "My notes/Garden" }] })).await;
    assert_eq!(grandma.s, 200, "{}", grandma.body);
    assert_eq!((grandma.v["kind"].as_str(), grandma.v["items"][0]["path"].as_str()), (Some("person"), Some("My notes/Garden")));
    let gtok = grandma.v["token"].as_str().unwrap().to_string();
    let one = t.post("/api/shares", &t.m(), json!({ "path": "My notes/Page.md", "perm": "read", "password": "pw-123" })).await;
    assert_eq!((one.v["kind"].as_str(), one.v["path"].as_str(), one.v["has_password"].as_bool()), (Some("link"), Some("My notes/Page.md"), Some(true)));
    let o = t.get("/api/shares", &t.o()).await.body;
    no(&o, &["Grandma", &gtok, "Garden", "Page.md", "Sam", "sam"]);
    let o = t.get("/api/shares/for?path=Recipes", &t.o()).await.body;
    no(&o, &["Grandma", "sam"]);
    let mine = t.get("/api/shares/for?path=My%20notes%2FGarden%2FSpring.md", &t.m()).await.v;
    let kinds: Vec<_> = mine.as_array().unwrap().iter().map(|x| x["kind"].as_str().unwrap()).collect();
    assert_eq!(kinds, ["account", "account", "person"]);
    // Her link works for its visitor, inside her space only.
    let gl = t.post("/api/shares", &t.m(), json!({ "path": "My notes/Garden", "perm": "edit" })).await.v["token"].as_str().unwrap().to_string();
    let r = t.get("/api/tree", &sh(&gl)).await;
    assert_eq!(T::top(&r), ["img", "Spring.md"]);
    no(&r.body, &[MAJA_SECRET, "Diary", ".burrow"]);
    assert_eq!(t.put_note("Spring.md", &sh(&gl), "grandma edit").await, 200);
    assert_eq!(t.put_note("My notes/Garden/Spring.md", &t.m(), "maja after").await, 200);
    assert!(t.note("Diary.md", &sh(&gl)).await.s >= 400);
    // Which link an edit came through is hers alone to see: not the owner's, not Sam's.
    let label_of = |v: &Value| v.as_array().unwrap()[0]["label"].as_str().unwrap().to_string();
    assert_eq!(label_of(&t.get("/api/history?path=My%20notes%2FGarden%2FSpring.md", &t.m()).await.v), "Shared link (Can edit) · Garden");
    let h = t.get("/api/history?path=Garden%2FSpring.md", &t.s()).await;
    assert_eq!(label_of(&h.v), "Shared link (Can edit)");
    no(&h.body, &["· Garden", &gl[..8]]);
    let h = t.get("/api/history?path=.shared%2FGarden%2FSpring.md", &t.o()).await;
    assert_eq!(label_of(&h.v), "Shared link (Can edit)");
    no(&h.body, &["· Garden", &gl[..8]]);
    // Her invites never show up in the owner's list of accounts.
    let users = t.get("/api/users", &t.o()).await.body;
    no(&users, &["Grandma", &gtok]);
    // Recent people: the accounts the caller shares with, nobody else.
    assert_eq!(t.get("/api/people/recent", &t.m()).await.v, json!([{ "username": "owner", "name": "Owner" }, { "username": "sam", "name": "Sam" }]));
    assert_eq!(t.get("/api/people/recent", &t.o()).await.v, json!([{ "username": "maja", "name": "Maja" }]));
}

#[tokio::test]
async fn deletes_go_to_the_right_trash() {
    let t = setup("trash").await;
    standard(&t).await;
    let maja_trash = t.dir.join(crate::users::SPACES_TRASH).join(t.uid("maja"));
    let count = |p: &PathBuf| fs::read_dir(p).map(|r| r.filter(|e| e.as_ref().unwrap().file_name().to_string_lossy().ends_with(".json")).count()).unwrap_or(0);
    // Sam deletes inside Maja's edit folder: Maja's trash, with his id.
    assert_eq!(t.post("/api/delete", &t.s(), json!({ "path": "Garden/Spring.md" })).await.s, 200);
    assert_eq!(count(&maja_trash), 1);
    let rec = fs::read_dir(&maja_trash).unwrap().map(|e| e.unwrap().path()).find(|p| p.extension().is_some_and(|x| x == "json")).unwrap();
    assert!(fs::read_to_string(rec).unwrap().contains(&format!("user:{}", t.uid("sam"))));
    // The owner too, inside Maja's folder shared with them.
    assert_eq!(t.post("/api/delete", &t.o(), json!({ "path": ".shared/Garden/img/g.png" })).await.s, 200);
    assert_eq!(count(&maja_trash), 2);
    let own = |v: &Value| v["items"].as_array().unwrap().iter().filter(|i| i["own"] == true).count();
    assert_eq!(own(&t.get("/api/trash", &t.o()).await.v), 0);
    // Maja inside the owner's folder: the owner's trash, "by Maja".
    assert_eq!(t.post("/api/delete", &t.m(), json!({ "path": "Recipes/Pancakes.md" })).await.s, 200);
    let tr = t.get("/api/trash", &t.o()).await.v;
    // (two deleted in the same second come in either order)
    assert_eq!(tr["items"].as_array().unwrap().iter().filter(|i| i["label"] == "by Maja").count(), 1);
    assert_eq!(count(&maja_trash), 2);
    // Nobody deletes a read item or a shared item itself.
    assert_eq!(t.post("/api/delete", &t.s(), json!({ "path": "Page.md" })).await.s, 403);
    assert_eq!(t.post("/api/delete", &t.s(), json!({ "path": "Garden" })).await.s, 403);
    assert_eq!(t.post("/api/delete", &t.o(), json!({ "path": ".shared/Page.md" })).await.s, 403);
    assert!(t.space("maja").join("Page.md").is_file());
}

#[tokio::test]
async fn whoever_can_delete_can_restore() {
    let t = setup("restore").await;
    fs::write(t.dir.join("Recipes/Before.md"), "before it was shared").unwrap();
    assert_eq!(t.post("/api/delete", &t.o(), json!({ "path": "Recipes/Before.md" })).await.s, 200);
    std::thread::sleep(std::time::Duration::from_millis(5));
    standard(&t).await;
    let paths = |v: &Value| v["items"].as_array().unwrap().iter().map(|i| i["path"].as_str().unwrap().to_string()).collect::<Vec<_>>();
    let id = |v: &Value, path: &str| v["items"].as_array().unwrap().iter().find(|i| i["path"] == path).unwrap_or_else(|| panic!("no {path} in {v}"))["id"].as_str().unwrap().to_string();

    // Sam deletes in Maja's folder: Sam, Maja and the owner (all may edit it) see it, each as they know it.
    assert_eq!(t.post("/api/delete", &t.s(), json!({ "path": "Garden/Spring.md" })).await.s, 200);
    let (s, m, o) = (t.get("/api/trash", &t.s()).await, t.get("/api/trash", &t.m()).await, t.get("/api/trash", &t.o()).await);
    assert_eq!((paths(&s.v), paths(&m.v)), (vec!["Garden/Spring.md".into()], vec!["My notes/Garden/Spring.md".into()]));
    assert_eq!(paths(&o.v), [".shared/Garden/Spring.md", "Recipes/Before.md"]);
    let first = |r: &R| (r.v["items"][0]["label"].as_str().unwrap().to_string(), r.v["items"][0]["own"].as_bool().unwrap());
    assert_eq!((first(&s), first(&m), first(&o)), (("You".into(), false), ("by Sam".into(), true), ("by Sam".into(), false)));
    no(&s.body, &["u_", ".burrow"]);
    no(&m.body, &["u_", ".burrow"]);

    // Only the folder's owner deletes it for good; emptying your own trash leaves it alone.
    let sid = id(&s.v, "Garden/Spring.md");
    assert_eq!(t.post("/api/trash/delete", &t.s(), json!({ "id": sid })).await.s, 403);
    assert_eq!(t.post("/api/trash/empty", &t.s(), json!({})).await.v["removed"], 0);
    // An id is no way into someone's trash: neither Maja's plain id nor a folder that isn't shared.
    let mid = id(&m.v, "My notes/Garden/Spring.md");
    fs::write(t.space("maja").join("Diary.md"), MAJA_SECRET).unwrap();
    assert_eq!(t.post("/api/delete", &t.m(), json!({ "path": "My notes/Diary.md" })).await.s, 200);
    let diary = id(&t.get("/api/trash", &t.m()).await.v, "My notes/Diary.md");
    for bad in [mid.clone(), format!("My notes/{mid}"), format!("/{mid}"), format!("../{mid}"), diary.clone(), format!("Garden/{diary}"), format!("Page.md/{diary}")] {
        assert!(t.post("/api/trash/restore", &t.s(), json!({ "id": bad })).await.s >= 400, "{bad}");
        assert!(t.get(&format!("/api/trash/note?id={}", enc(&bad)), &t.s()).await.s >= 400, "{bad}");
    }
    assert_eq!(t.post("/api/trash/restore", &t.m(), json!({ "id": diary })).await.v["path"], "My notes/Diary.md");
    // Sam reads it and brings it back, where it was.
    assert_eq!(t.get(&format!("/api/trash/note?id={}", enc(&sid)), &t.s()).await.s, 200);
    assert_eq!(t.post("/api/trash/restore", &t.s(), json!({ "id": sid })).await.v["path"], "Garden/Spring.md");
    assert!(t.space("maja").join("Garden/Spring.md").is_file());

    // Maja never sees what the owner deleted before sharing, nor outside the folder.
    fs::write(t.dir.join("Private/Old.md"), "x").unwrap();
    for p in ["Private/Old.md", "Recipes/Pancakes.md"] {
        assert_eq!(t.post("/api/delete", &t.o(), json!({ "path": p })).await.s, 200);
    }
    let before = id(&t.get("/api/trash", &t.o()).await.v, "Recipes/Before.md");
    let m = t.get("/api/trash", &t.m()).await;
    assert_eq!((paths(&m.v), first(&m)), (vec!["Recipes/Pancakes.md".into()], ("by Owner".into(), false)));
    assert_eq!(t.post("/api/trash/restore", &t.m(), json!({ "id": format!("Recipes/{before}") })).await.s, 404);

    // A renamed folder keeps its trash; one moved in from elsewhere doesn't bring its own to view.
    assert_eq!(t.post("/api/move", &t.o(), json!({ "from": "Recipes", "to": "Food" })).await.s, 200);
    assert_eq!(paths(&t.get("/api/trash", &t.m()).await.v), ["Food/Pancakes.md"]);
    assert_eq!(t.post("/api/move", &t.o(), json!({ "from": "Private", "to": "Food/Private" })).await.s, 200);
    let o = t.get("/api/trash", &t.o()).await.v;
    assert!(paths(&o).contains(&"Food/Private/Old.md".to_string()), "{o}");
    let m = t.get("/api/trash", &t.m()).await.v;
    assert_eq!(paths(&m), ["Food/Pancakes.md"]);
    let pid = id(&m, "Food/Pancakes.md");

    // No longer shared: no longer there.
    let token = t.get("/api/shares", &t.o()).await.v[0]["token"].clone();
    assert_eq!(t.post("/api/shares/items", &t.o(), json!({ "token": token, "remove": ["Food"] })).await.s, 200);
    assert_eq!(paths(&t.get("/api/trash", &t.m()).await.v), Vec::<String>::new());
    assert_eq!(t.post("/api/trash/restore", &t.m(), json!({ "id": pid })).await.s, 404);

    // Maja's own trash: hers to empty.
    assert_eq!(t.post("/api/delete", &t.m(), json!({ "path": "My notes/Page.md" })).await.s, 200);
    assert_eq!(t.post("/api/trash/empty", &t.m(), json!({})).await.v["removed"], 1);
    assert!(paths(&t.get("/api/trash", &t.o()).await.v).len() >= 3);
}

#[tokio::test]
async fn trash_and_locked_folders() {
    let t = setup("lockedtrash").await;
    fs::create_dir_all(t.dir.join("Recipes/In/Safe")).unwrap();
    fs::write(t.dir.join("Recipes/In/Safe/S.md"), "safe words").unwrap();
    fs::write(t.dir.join("Recipes/In/Safe/T.md"), "safe words").unwrap();
    standard(&t).await;
    assert_eq!(t.post("/api/delete", &t.o(), json!({ "path": "Recipes/In/Safe/T.md" })).await.s, 200);
    let r = t.post("/api/lock", &t.o(), json!({ "path": "Recipes/In/Safe", "password": "safe-pass" })).await;
    assert_eq!(r.s, 200, "{}", r.body);
    // What was deleted inside a locked folder is as closed as the folder.
    for h in [t.m(), t.o()] {
        assert_eq!(t.get("/api/trash", &h).await.v["items"], json!([]));
    }
    assert_eq!(t.post("/api/trash/empty", &t.o(), json!({})).await.v["removed"], 0);
    // Deleting the folder around it would take the password off.
    assert_eq!(t.post("/api/delete", &t.m(), json!({ "path": "Recipes/In" })).await.s, 423);
    assert!(t.dir.join("Recipes/In/Safe/S.md").is_file());
}

/// Your own things move into a folder someone shares with you, and leave their past behind.
#[tokio::test]
async fn own_items_move_to_a_shared_folder() {
    let t = setup("hand").await;
    standard(&t).await;
    let sp = t.space("maja");
    let mv = |from: &str, to: &str| json!({ "from": from, "to": to });
    fs::create_dir_all(sp.join("Books/Extra")).unwrap();
    fs::write(sp.join("Books/Books.base"), "filters: file.inFolder(\"Books\")\n").unwrap();
    fs::write(sp.join("Books/Dune.md"), "sand").unwrap();
    fs::write(sp.join("Books/.hidden"), "h").unwrap();
    fs::write(sp.join("Books/Extra/map.png"), "PNG").unwrap();
    fs::write(sp.join("Note.md"), "first private text").unwrap();
    assert_eq!(t.put_note("My notes/Note.md", &t.m(), "final").await, 200);

    let r = t.post("/api/move", &t.m(), mv("My notes/Note.md", "Recipes/Note.md")).await;
    assert_eq!((r.s, r.v["handed_over"].as_bool()), (200, Some(true)));
    assert_eq!(t.post("/api/move", &t.m(), mv("My notes/Books", "Recipes/Books")).await.s, 200);
    let read = |p: &str| fs::read_to_string(t.dir.join("Recipes").join(p)).unwrap();
    assert_eq!((read("Note.md"), read("Books/Dune.md"), read("Books/Extra/map.png")), ("final".into(), "sand".into(), "PNG".into()));
    assert_eq!(read("Books/Books.base"), "filters: file.inFolder(\"Recipes/Books\")\n");
    assert!(!t.dir.join("Recipes/Books/.hidden").exists() && !sp.join("Note.md").exists() && !sp.join("Books").exists());
    let h = t.get("/api/history?path=Recipes%2FNote.md", &t.o()).await;
    no(&h.body, &["first private"]);
    assert!(!t.dir.join(".burrow/history/Recipes/Note.md").read_dir().is_ok_and(|mut d| d.any(|e| e.unwrap().path().extension().is_some_and(|x| x == "md"))));

    // Never over something, out of a shared folder, between two, or into one that's view only.
    fs::write(sp.join("Pancakes.md"), "mine").unwrap();
    for (from, to, s) in [
        ("My notes/Pancakes.md", "Recipes/Pancakes.md", 409),
        ("Recipes/Note.md", "My notes/Note.md", 403),
        ("My notes/Pancakes.md", "Recipes (2)/Pancakes.md", 403),
        ("My notes/Pancakes.md", "Recipes/Pancakes.txt", 400),
    ] {
        assert_eq!(t.post("/api/move", &t.m(), mv(from, to)).await.s, s, "{from} -> {to}");
    }
    assert_eq!(read("Pancakes.md"), "# Pancakes\nshared word\n");
    // The owner too, but not a locked folder.
    assert_eq!(t.post("/api/move", &t.o(), mv("Secret.md", ".shared/Garden/Secret.md")).await.s, 200);
    assert!(sp.join("Garden/Secret.md").is_file() && !t.dir.join("Secret.md").exists());
    fs::create_dir_all(t.dir.join("Safe/In")).unwrap();
    assert_eq!(t.post("/api/lock", &t.o(), json!({ "path": "Safe/In", "password": "in-pass-1" })).await.s, 200);
    assert_eq!(t.post("/api/move", &t.o(), mv("Safe", ".shared/Garden/Safe")).await.s, 400);
    assert!(t.dir.join("Safe/In").is_dir() && fs::read_dir(sp.join("Garden")).unwrap().all(|e| !e.unwrap().file_name().to_string_lossy().starts_with('.')));
}

#[tokio::test]
async fn sharer_moves_and_deletes_and_account_deletion() {
    let t = setup("moves").await;
    let [_, b, ..] = standard(&t).await;
    // Maja renames her shared folder: both shares follow it.
    assert_eq!(t.post("/api/move", &t.m(), json!({ "from": "My notes/Garden", "to": "My notes/Yard" })).await.s, 200);
    let labels = |v: &Value| v["items"].as_array().unwrap().iter().map(|i| i["label"].as_str().unwrap().to_string()).collect::<Vec<_>>();
    assert_eq!(labels(&t.get("/api/me", &t.s()).await.v), ["My notes", "Yard", "Page.md"]);
    assert_eq!(t.note("Yard/Spring.md", &t.s()).await.s, 200);
    assert_eq!(t.note(".shared/Yard/Spring.md", &t.o()).await.s, 200);
    let mine = t.get("/api/shares", &t.m()).await.v;
    assert_eq!(mine[0]["items"][0]["path"], "My notes/Yard");
    // Moves inside a shared folder by the recipient follow too.
    assert_eq!(t.post("/api/folder", &t.s(), json!({ "path": "Yard/Sub" })).await.s, 200);
    // She deletes a shared page: it leaves every share.
    assert_eq!(t.post("/api/delete", &t.m(), json!({ "path": "My notes/Page.md" })).await.s, 200);
    assert_eq!(labels(&t.get("/api/me", &t.s()).await.v), ["My notes", "Yard"]);
    let me = t.get("/api/me", &t.o()).await.v;
    assert_eq!(me["items"].as_array().unwrap().iter().map(|i| i["label"].as_str().unwrap()).collect::<Vec<_>>(), ["Yard"]);
    assert_eq!(t.get(&format!("/api/shares/for?path={}", enc("My notes/Yard")), &t.m()).await.v.as_array().unwrap().len(), 2);
    // A revoked share is gone for its recipient.
    assert_eq!(t.post("/api/shares/delete", &t.m(), json!({ "token": b["token"] })).await.s, 200);
    assert_eq!(labels(&t.get("/api/me", &t.s()).await.v), ["My notes"]);
    assert_eq!(t.note("Yard/Spring.md", &t.s()).await.s, 404);
    // Perm changes apply per item.
    let c = t.get("/api/shares", &t.m()).await.v[0].clone();
    assert_eq!(t.post("/api/shares/items", &t.m(), json!({ "token": c["token"], "set": [{ "path": "My notes/Yard", "perm": "read" }] })).await.s, 200);
    assert_eq!(t.put_note(".shared/Yard/Spring.md", &t.o(), "x").await, 403);
    assert_eq!(t.post("/api/shares/update", &t.m(), json!({ "token": c["token"], "expires_at": 9999999999u64 })).await.s, 400);
    // Deleting Maja: every share by her and to her goes, and her links.
    let link = t.post("/api/shares", &t.m(), json!({ "path": "My notes/Yard", "perm": "read" })).await.v["token"].as_str().unwrap().to_string();
    assert_eq!(t.get("/api/tree", &sh(&link)).await.s, 200);
    let id = t.uid("maja");
    assert_eq!(t.post("/api/users/delete", &t.o(), json!({ "id": id })).await.s, 200);
    assert!(t.st.grants.lock().unwrap().iter().all(|g| g.by.as_deref() != Some(id.as_str()) && g.to != id));
    assert!(t.st.grants.lock().unwrap().is_empty()); // the owner's and Sam's to her, and hers
    assert!(t.st.shares.lock().unwrap().iter().all(|s| s.by.as_deref() != Some(id.as_str())));
    assert_eq!(t.get("/api/tree", &sh(&link)).await.s, 404);
    let me = t.get("/api/me", &t.o()).await.v;
    assert!(me["items"].as_array().unwrap().is_empty());
    let tree = t.get("/api/tree", &t.o()).await;
    assert!(!tree.body.contains(".shared"), "{}", tree.body);
    assert_eq!(t.get("/api/shares", &t.s()).await.v.as_array().unwrap().len(), 0);
    assert_eq!(t.share(&t.s(), "maja", &[("My notes/Secret.md", "read")]).await.s, 404);
}

#[tokio::test]
async fn the_two_signup_switches() {
    let t0 = setup("signup").await;
    let t = &t0;
    let s = t.get("/api/settings", &t.o()).await.v;
    assert_eq!((s["signup"].as_bool(), s["signup_user_links"].as_bool()), (Some(true), Some(false)));
    // An invite Maja sent while she could.
    t.st.users.lock().unwrap().signup_user_links = true;
    let users_link = t.post("/api/shares", &t.m(), json!({ "name": "Kim", "perm": "read", "items": [{ "path": "My notes/Garden" }] })).await.v["token"].as_str().unwrap().to_string();
    t.st.users.lock().unwrap().signup_user_links = false;
    let owners_link = t.post("/api/shares", &t.o(), json!({ "name": "Lee", "perm": "read", "items": [{ "path": "Recipes" }] })).await.v["token"].as_str().unwrap().to_string();
    let su = |tok: String, un: &'static str| async move { t.post("/api/signup", &sh(&tok), json!({ "username": un, "password": "new-pass-12" })).await };
    // Off by default for users' invites; on for the owner's.
    assert_eq!(t.get("/api/share-info", &sh(&users_link)).await.v["signup"], false);
    assert_eq!(t.get("/api/share-info", &sh(&owners_link)).await.v["signup"], true);
    assert_eq!(su(users_link.clone(), "kim").await.s, 403);
    // Sign-up off: nobody's invite makes an account, whatever users may send.
    let r = t.post("/api/settings", &t.o(), json!({ "signup": false, "signup_user_links": true })).await.v;
    assert_eq!((r["signup"].as_bool(), r["signup_user_links"].as_bool()), (Some(false), Some(true)));
    assert_eq!(t.post("/api/settings", &t.m(), json!({ "signup_user_links": false })).await.s, 403);
    assert_eq!(t.get("/api/share-info", &sh(&owners_link)).await.v["signup"], false);
    assert_eq!(su(owners_link.clone(), "lee").await.s, 403);
    assert_eq!(t.get("/api/share-info", &sh(&users_link)).await.v["signup"], false);
    assert_eq!(su(users_link.clone(), "kim").await.s, 403);
    // Both on.
    t.post("/api/settings", &t.o(), json!({ "signup": true })).await;
    let r = su(users_link.clone(), "kim").await;
    assert_eq!(r.s, 200, "{}", r.body);
    // The new account sees what was on Maja's invite, from Maja.
    let kim = r.cookie.unwrap();
    let items: Vec<_> = t.get("/api/me", &ck(&kim)).await.v["items"].as_array().unwrap().iter().map(|i| (i["label"].as_str().unwrap().to_string(), i["from"].as_str().unwrap().to_string())).collect();
    assert_eq!(items, [("My notes".to_string(), "you".to_string()), ("Garden".to_string(), "Maja".to_string())]);
    assert_eq!(t.note("Garden/Spring.md", &ck(&kim)).await.s, 200);
    assert!(t.note("Diary.md", &ck(&kim)).await.s >= 400);
    // The owner's user list never shows Maja's invite.
    no(&t.get("/api/users", &t.o()).await.body, &["Kim\"", &users_link]);
    // And back: users' invites off, one sent before included.
    let other = t.post("/api/shares", &t.m(), json!({ "name": "Zoe", "perm": "read", "items": [] })).await.v["token"].as_str().unwrap().to_string();
    t.post("/api/settings", &t.o(), json!({ "signup": true, "signup_user_links": false })).await;
    assert_eq!(su(owners_link, "lee").await.s, 200);
    assert_eq!(su(other, "zoe").await.s, 403);
}

#[test]
fn old_files_read_unchanged() {
    let d = std::env::temp_dir().join(format!("burrow-mu-files-{}", auth::random_hex(6)));
    fs::create_dir_all(&d).unwrap();
    // A shares file from before: every link is the owner's, written back byte for byte.
    let old = "[\n  {\n    \"token\": \"t\",\n    \"path\": \"Work\",\n    \"is_dir\": true,\n    \"perm\": \"read\",\n    \"expires_at\": null,\n    \"password\": null,\n    \"created_at\": 1\n  }\n]";
    let f = d.join("shares.json");
    fs::write(&f, old).unwrap();
    let v = crate::shares::load(&f).unwrap();
    assert_eq!(v[0].by, None);
    crate::shares::save(&f, &v).unwrap();
    assert_eq!(fs::read_to_string(&f).unwrap(), old);
    // No grants file: no account shares. A users file from before: the new switch is off.
    assert!(crate::shares::load_grants(&d.join("grants.json")).unwrap().is_empty());
    let u: crate::users::Users = serde_json::from_str("{\"signup\": true, \"users\": []}").unwrap();
    assert!(u.signup && !u.signup_user_links);
    let _ = fs::remove_dir_all(&d);
}
