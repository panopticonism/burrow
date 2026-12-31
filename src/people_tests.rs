//! Person shares end to end, as a connected Burrow opens one, through the real router: every endpoint family,
//! with attempted escapes (`..`, absolute paths, other items' names, nested
//! items, renamed items).

use std::fs;
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::Arc;

use serde_json::{Value, json};

use crate::auth::{self, SESSION_COOKIE, SessionKind};
use crate::shares::{Item, Perm, Share};
use crate::{AppState, router, test_state};

const SECRET: &str = "topsecret";
/// The connected Burrow the visitors come from.
const PEER: &str = "peer1";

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

fn enc(s: &str) -> String {
    crate::links::enc_component(s)
}

impl T {
    /// Invite `token` is added to the connected Burrow.
    fn claim(&self, token: &str) {
        self.st.shares.lock().unwrap().iter_mut().find(|s| s.token == token).unwrap().claimed = Some(PEER.into());
    }

    async fn req(&self, method: &str, path: &str, who: Option<&str>, body: Option<Value>) -> (u16, Value, String) {
        self.raw(method, path, who, body.map(|b| b.to_string().into_bytes()), &[]).await
    }

    /// `who`: None = the owner, Some(token) = a share visitor.
    async fn raw(&self, method: &str, path: &str, who: Option<&str>, body: Option<Vec<u8>>, extra: &[(&str, &str)]) -> (u16, Value, String) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let mut s = tokio::net::TcpStream::connect(self.addr).await.unwrap();
        let mut head = format!("{method} {path} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n{}", self.st.fed.internal_header(PEER));
        match who {
            None => head.push_str(&format!("Cookie: {SESSION_COOKIE}={}\r\n", self.owner)),
            Some(t) => head.push_str(&format!("X-Burrow-Share: {t}\r\n")),
        }
        for (k, v) in extra {
            head.push_str(&format!("{k}: {v}\r\n"));
        }
        let body = body.unwrap_or_default();
        if !body.is_empty() && !extra.iter().any(|(k, _)| k.eq_ignore_ascii_case("content-type")) {
            head.push_str("Content-Type: application/json\r\n");
        }
        head.push_str(&format!("Content-Length: {}\r\n\r\n", body.len()));
        s.write_all(head.as_bytes()).await.unwrap();
        // the server may answer (and close) before reading the whole body: keep what was read either way
        let _ = s.write_all(&body).await;
        let mut buf = Vec::new();
        let _ = s.read_to_end(&mut buf).await;
        let text = String::from_utf8_lossy(&buf).into_owned();
        let (h, b) = text.split_once("\r\n\r\n").unwrap_or((&text, ""));
        let status = h.split(' ').nth(1).and_then(|c| c.parse().ok()).unwrap_or(0);
        (status, serde_json::from_str(b).unwrap_or(Value::Null), b.to_string())
    }

    async fn get(&self, path: &str, who: Option<&str>) -> (u16, Value, String) {
        self.req("GET", path, who, None).await
    }

    async fn note(&self, client: &str, who: &str) -> (u16, Value, String) {
        self.get(&format!("/api/note?path={}", enc(client)), Some(who)).await
    }

    async fn post(&self, path: &str, who: Option<&str>, body: Value) -> (u16, Value) {
        let (s, v, _) = self.req("POST", path, who, Some(body)).await;
        (s, v)
    }

    async fn upload(&self, dir: &str, who: &str) -> (u16, Value, String) {
        let q = format!("/api/upload?dir={}&name=u.png", enc(dir));
        self.raw("POST", &q, Some(who), Some(b"UP".to_vec()), &[("X-Requested-With", "burrow"), ("Content-Type", "image/png")]).await
    }

    async fn refs(&self, note: &str, who: &str) -> (u16, Value, String) {
        self.get(&format!("/api/refs?path={}", enc(note)), Some(who)).await
    }

    async fn put_note(&self, client: &str, who: &str, content: &str) -> u16 {
        self.req("PUT", "/api/note", Some(who), Some(json!({ "path": client, "content": content }))).await.0
    }
}

async fn setup(tag: &str) -> T {
    let d = std::env::temp_dir().join(format!("burrow-people-{tag}-{}", auth::random_hex(6)));
    let files: &[(&str, &str)] = &[
        ("Recipes/Pancakes.md", "# Pancakes\nshared word\n![[pic.png]] [[Secret]] ![[outside.png]]\n"),
        ("Recipes/img/pic.png", "PNG"),
        ("Recipes/data.csv", "a,b"),
        ("Recipes/Sub/Deep.md", "deep shared word"),
        ("Recipes/Sub/Locked/L.md", "locked shared word"),
        ("Work/Recipes/Other.md", "other shared word"),
        ("Work/Recipes/data.csv", "x,y"),
        ("Work/Plan.md", "plan shared word ![[far.png]] ![[Books.base]] [[Pancakes]] [[Secret]]"),
        ("Work/Books.base", "views:\n  - type: table\n    name: All\n"),
        ("Home/Plan.md", "home plan shared word ![[far.png]] ![[near.png]]"),
        ("Home/near.png", "NEAR"),
        ("att/far.png", "FAR"),
        ("att/outside.png", "OUT"),
        ("Private/Secret.md", "topsecret shared word"),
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
    T { addr, st, dir: d, owner }
}

/// Maja: an edit folder, a clashing read folder, a read page, a clashing edit
/// page and a read folder nested inside the edit folder.
async fn maja(t: &T) -> String {
    let (s, v) = t
        .post(
            "/api/shares",
            None,
            json!({ "name": "  Maja ", "perm": "edit", "items": [
                { "path": "Recipes" },
                { "path": "Work/Recipes", "perm": "read" },
                { "path": "Work/Plan.md", "perm": "read" },
                { "path": "Home/Plan.md" },
                { "path": "/Recipes/Sub/Locked/", "perm": "read" },
            ]}),
        )
        .await;
    assert_eq!(s, 200, "{v}");
    assert_eq!(v["name"], "Maja");
    let tok = v["token"].as_str().unwrap().to_string();
    t.claim(&tok);
    tok
}

fn labels(v: &Value) -> Vec<String> {
    v.as_array().unwrap().iter().map(|i| i["label"].as_str().or(i["name"].as_str()).unwrap().to_string()).collect()
}

const LABELS: [&str; 5] = ["Recipes", "Recipes (2)", "Plan.md", "Plan (2).md", "Locked"];

/// Strings that only a leak of a real path or a private note would contain.
fn no_leak(body: &str) {
    for bad in [SECRET, "Private", "Work/", "Home/", "att/", "\"Work\"", "Sub/Locked"] {
        assert!(!body.contains(bad), "leaked {bad:?} in {body}");
    }
}

const ESCAPES: [&str; 14] = [
    "../Private/Secret.md",
    "/Private/Secret.md",
    "Private/Secret.md",
    "Work/Plan.md",
    "Home/Plan.md",
    "Recipes/../Private/Secret.md",
    "Recipes/../../Private/Secret.md",
    "Plan.md/../Private/Secret.md",
    "Recipes (2)/../../Private/Secret.md",
    "Notes/Private/Secret.md",
    "Recipes/./Pancakes.md/../../Private/Secret.md",
    "Recipes\\..\\Private\\Secret.md",
    "recipes/Pancakes.md",
    ".burrow/shares.json",
];

#[tokio::test]
async fn visitor_info_and_tree() {
    let t = setup("tree").await;
    let tok = maja(&t).await;
    let (s, v, _) = t.get("/api/share-info", Some(&tok)).await;
    assert_eq!(s, 200);
    assert_eq!((v["name"].as_str(), v["kind"].as_str(), v["locked"].as_bool()), (None, Some("person"), Some(false))); // the owner's name for them stays private
    assert_eq!(labels(&v["items"]), LABELS);
    let perms: Vec<_> = v["items"].as_array().unwrap().iter().map(|i| (i["is_dir"].as_bool().unwrap(), i["perm"].as_str().unwrap())).collect();
    assert_eq!(perms, [(true, "edit"), (true, "read"), (false, "read"), (false, "edit"), (true, "read")]);
    let (s, v, body) = t.get("/api/tree", Some(&tok)).await;
    assert_eq!(s, 200);
    // A bare array of the items, in share-info order.
    assert_eq!(labels(&v), LABELS);
    no_leak(&body);
    let rec = &v[0];
    assert_eq!((rec["path"].as_str(), rec["dir"].as_bool()), (Some("Recipes"), Some(true)));
    let kids: Vec<_> = rec["children"].as_array().unwrap().iter().map(|n| n["path"].as_str().unwrap()).collect();
    assert!(kids.contains(&"Recipes/Pancakes.md") && kids.contains(&"Recipes/Sub"), "{kids:?}");
    // The nested item is its own entry, not inside its parent.
    let sub = rec["children"].as_array().unwrap().iter().find(|n| n["path"] == "Recipes/Sub").unwrap();
    assert_eq!(labels(&sub["children"]), ["Deep.md"]);
    assert_eq!(v[4]["children"][0]["path"], "Locked/L.md");
    assert_eq!(v[2], json!({ "name": "Plan.md", "path": "Plan.md", "dir": false }));
    let (_, all, body) = t.get("/api/tree?all=1", Some(&tok)).await;
    no_leak(&body);
    assert!(body.contains("Recipes/img/pic.png") && all[2]["kind"] == "note");
    let (_, trash, _) = t.get("/api/trash", Some(&tok)).await;
    assert_eq!(trash["items"], json!([]));
}

#[tokio::test]
async fn read_and_escapes() {
    let t = setup("read").await;
    let tok = maja(&t).await;
    let (s, v, _) = t.note("Recipes/Pancakes.md", &tok).await;
    assert_eq!((s, v["path"].as_str()), (200, Some("Recipes/Pancakes.md")));
    assert!(t.note("Plan.md", &tok).await.1["content"].as_str().unwrap().starts_with("plan"));
    assert!(t.note("Plan (2).md", &tok).await.1["content"].as_str().unwrap().starts_with("home plan"));
    assert_eq!(t.note("Recipes (2)/Other.md", &tok).await.1["path"], "Recipes (2)/Other.md");
    assert_eq!(t.note("Locked/L.md", &tok).await.0, 200);
    // Reached through its parent, a nested item's note answers with its own client path.
    assert_eq!(t.note("Recipes/Sub/Locked/L.md", &tok).await.1["path"], "Locked/L.md");
    for bad in ESCAPES.iter().chain(&["", "Recipes", "Plan.md/x.md", "Plan (2).md/../Plan.md"]) {
        let (s, _, body) = t.note(bad, &tok).await;
        assert!(s >= 400, "{bad:?} → {s}");
        no_leak(&body);
        let (s, _, body) = t.get(&format!("/api/file?path={}", enc(bad)), Some(&tok)).await;
        assert!(s >= 400, "file {bad:?} → {s}");
        assert!(!body.contains(SECRET));
        let (s, _, _) = t.get(&format!("/api/text?path={}", enc(bad)), Some(&tok)).await;
        assert!(s >= 400, "text {bad:?} → {s}");
    }
    // Files by path: inside folder items only.
    let (s, _, body) = t.get("/api/file?path=Recipes%2Fimg%2Fpic.png", Some(&tok)).await;
    assert_eq!((s, body.as_str()), (200, "PNG"));
    assert_eq!(t.get(&format!("/api/file?path=pic.png&s={tok}"), None).await.0, 404);
    assert_eq!(t.get("/api/text?path=Recipes%20(2)%2Fdata.csv", Some(&tok)).await.1["content"], "x,y");
}

#[tokio::test]
async fn per_item_edit_and_read_only_root() {
    let t = setup("edit").await;
    let tok = maja(&t).await;
    assert_eq!(t.put_note("Recipes/Pancakes.md", &tok, "edited").await, 200);
    assert_eq!(fs::read_to_string(t.dir.join("Recipes/Pancakes.md")).unwrap(), "edited");
    assert_eq!(t.put_note("Plan (2).md", &tok, "home edited").await, 200);
    for ro in ["Recipes (2)/Other.md", "Plan.md", "Locked/L.md", "Recipes/Sub/Locked/L.md"] {
        assert_eq!(t.put_note(ro, &tok, "x").await, 403, "{ro}");
    }
    for bad in ESCAPES {
        assert!(t.put_note(bad, &tok, "pwned").await >= 400, "{bad}");
    }
    assert_eq!(fs::read_to_string(t.dir.join("Private/Secret.md")).unwrap(), "topsecret shared word");
    // Text files.
    let put_text = |p: &'static str| t.req("PUT", "/api/text", Some(&tok), Some(json!({ "path": p, "content": "1,2" })));
    assert_eq!(put_text("Recipes/data.csv").await.0, 200);
    assert_eq!(put_text("Recipes (2)/data.csv").await.0, 403);
    // Create: never at the virtual root, only inside edit folder items.
    let create = |p: &str, kind: &str| t.post(if kind == "note" { "/api/note" } else { "/api/folder" }, Some(&tok), json!({ "path": p }));
    for (p, k, want) in [
        ("new.md", "note", 403),
        ("New", "folder", 403),
        ("Recipes", "folder", 403),
        ("Recipes (3)", "folder", 403),
        ("Recipes/new.md", "note", 200),
        ("Recipes/Sub/NewDir", "folder", 200),
        ("Recipes (2)/new.md", "note", 403),
        ("Locked/new.md", "note", 403),
        ("Recipes/Sub/Locked/new.md", "note", 403),
        ("Plan.md/new.md", "note", 404),
        ("Recipes/../Private/new.md", "note", 400),
    ] {
        assert_eq!(create(p, k).await.0, want, "{k} {p}");
    }
    assert!(t.dir.join("Recipes/new.md").is_file() && !t.dir.join("new.md").exists() && !t.dir.join("Work/Recipes/new.md").exists());
    // Moves: only within the same edit folder item.
    let mv = |a: &str, b: &str| t.post("/api/move", Some(&tok), json!({ "from": a, "to": b }));
    for (a, b, want) in [
        ("Recipes/new.md", "new.md", 403),
        ("Recipes/new.md", "Recipes (2)/new.md", 403),
        ("Recipes/new.md", "Locked/new.md", 403),
        ("Recipes/new.md", "Recipes/Sub/Locked/new.md", 403),
        ("Recipes/new.md", "Plan.md", 403),
        ("Recipes", "Recipes/Sub/R", 403),
        ("Recipes", "Kitchen", 403),
        ("Plan (2).md", "Recipes/Plan.md", 403),
        ("Recipes/Sub", "Recipes/Sub2", 403),
        ("Recipes (2)/Other.md", "Recipes/Other.md", 403),
        ("Recipes/new.md", "Recipes/../Private/new.md", 400),
        ("Recipes/new.md", "Recipes/Sub/moved.md", 200),
    ] {
        assert_eq!(mv(a, b).await.0, want, "{a} → {b}");
    }
    assert!(t.dir.join("Recipes/Sub/moved.md").is_file());
    // Deletes: not items, not folders holding an item, not in read items.
    let del = |p: &str| t.post("/api/delete", Some(&tok), json!({ "path": p }));
    for (p, want) in [("Recipes", 403), ("Plan (2).md", 403), ("Locked", 403), ("Recipes/Sub", 403), ("Recipes (2)/Other.md", 403), ("Locked/L.md", 403), ("Private", 403), ("Nope", 403), ("Recipes/Nope.md", 404), ("Recipes/Sub/moved.md", 200)] {
        assert_eq!(del(p).await.0, want, "{p}");
    }
    assert!(t.dir.join("Recipes/Sub/Locked/L.md").is_file() && t.dir.join("Recipes").is_dir());
    // Uploads.
    for (dir, want) in [("", 403), ("Recipes (2)", 403), ("Locked", 403), ("Recipes/Sub/Locked", 403), ("Plan.md", 403), ("../Private", 400)] {
        assert_eq!(t.upload(dir, &tok).await.0, want, "upload into {dir:?}");
    }
    let (s, v, _) = t.upload("Recipes/img", &tok).await;
    assert_eq!((s, v["path"].as_str()), (200, Some("Recipes/img/u.png")));
    // The owner's view lists the person.
    let (_, v, _) = t.get("/api/shares/for?path=Recipes%2Fimg%2Fu.png", None).await;
    assert_eq!(v[0]["name"], "Maja");
}

#[tokio::test]
async fn page_items_follow_page_rules() {
    let t = setup("page").await;
    let tok = maja(&t).await;
    // A note in a folder item: client paths inside items, nothing outside.
    let (_, r, body) = t.refs("Recipes/Pancakes.md", &tok).await;
    no_leak(&body);
    assert_eq!((r[0]["path"].as_str(), r[0]["url"].as_str()), (Some("Recipes/img/pic.png"), Some(&*format!("/api/file?path=Recipes%2Fimg%2Fpic.png&s={tok}"))));
    assert_eq!((r[1]["kind"].as_str(), &r[1]["path"]), (Some("missing"), &Value::Null)); // [[Secret]]: not available
    assert_eq!((&r[2]["path"], &r[2]["url"]), (&Value::Null, &Value::Null));
    // A read page item: referenced files via ref URLs naming the page; notes in items by client path.
    let (_, r, body) = t.refs("Plan.md", &tok).await;
    no_leak(&body);
    assert_eq!(r[0]["url"], format!("/api/file?ref=far.png&t=wiki&page=Plan.md&s={tok}"));
    assert_eq!(r[2]["path"], "Recipes/Pancakes.md");
    assert_eq!(r[3]["path"], Value::Null);
    let (s, _, body) = t.get(r[0]["url"].as_str().unwrap(), None).await;
    assert_eq!((s, body.as_str()), (200, "FAR"));
    // The ref needs its page: there are two page items, and a folder note has no ref access.
    assert_eq!(t.get(&format!("/api/file?ref=far.png&t=wiki&s={tok}"), None).await.0, 400);
    assert_eq!(t.get(&format!("/api/file?ref=pic.png&t=wiki&page=Recipes%2FPancakes.md&s={tok}"), None).await.0, 400);
    // Only what the page references.
    for raw in ["outside.png", "../att/outside.png", "Secret", "near.png"] {
        assert_eq!(t.get(&format!("/api/file?ref={}&t=wiki&page=Plan.md&s={tok}", enc(raw)), None).await.0, 404, "{raw}");
    }
    // An edit page item stays inside its note's folder.
    let (_, r, _) = t.refs("Plan (2).md", &tok).await;
    assert_eq!((&r[0]["url"], r[1]["url"].as_str()), (&Value::Null, Some(&*format!("/api/file?ref=near.png&t=wiki&page=Plan%20(2).md&s={tok}"))));
    assert_eq!(t.get(&format!("/api/file?ref=far.png&t=wiki&page=Plan%20(2).md&s={tok}"), None).await.0, 404);
    // Embedded bases: page rules for page items, props for folder items.
    let (s, v, body) = t.get("/api/base-rows?ref=Books.base&page=Plan.md", Some(&tok)).await;
    assert_eq!(s, 200, "{body}");
    assert_eq!(v["limited"], true);
    assert_eq!(t.get("/api/base-rows?ref=Books.base&page=Plan%20(2).md", Some(&tok)).await.0, 404);
    assert_eq!(t.get("/api/base-rows?ref=Books.base&page=Recipes%2FPancakes.md", Some(&tok)).await.0, 400);
    assert_eq!(t.get("/api/base-rows?ref=Books.base&page=..%2FWork%2FPlan.md", Some(&tok)).await.0, 400);
    assert_eq!(t.get("/api/base-rows?ref=Books.base", Some(&tok)).await.0, 400);
}

#[tokio::test]
async fn search_props_zip_history_stay_inside() {
    let t = setup("leaks").await;
    let tok = maja(&t).await;
    let (s, v, body) = t.get("/api/search?q=shared", Some(&tok)).await;
    assert_eq!(s, 200);
    no_leak(&body);
    let mut paths: Vec<_> = v["results"].as_array().unwrap().iter().map(|h| h["path"].as_str().unwrap().to_string()).collect();
    paths.sort();
    assert_eq!(paths, ["Locked/L.md", "Plan (2).md", "Plan.md", "Recipes (2)/Other.md", "Recipes/Pancakes.md", "Recipes/Sub/Deep.md"]);
    assert_eq!(t.get("/api/search?q=topsecret", Some(&tok)).await.1["total"], 0);
    assert_eq!(t.get("/api/search?q=in%3APrivate", Some(&tok)).await.1["total"], 0);
    let (_, _, body) = t.get("/api/search/facets", Some(&tok)).await;
    no_leak(&body);
    // Props: the union of the items, or one folder inside them.
    let (s, v, body) = t.get("/api/props", Some(&tok)).await;
    assert_eq!(s, 200);
    no_leak(&body);
    let mut p: Vec<_> = v.as_array().unwrap().iter().map(|r| r["path"].as_str().unwrap().to_string()).collect();
    p.sort();
    assert_eq!(p, paths);
    let (_, v, _) = t.get("/api/props?under=Recipes", Some(&tok)).await;
    assert_eq!(v.as_array().unwrap().len(), 2); // Pancakes, Sub/Deep; not the nested item
    for bad in ["Private", "../Private", "Work", "Recipes/../Private"] {
        assert!(t.get(&format!("/api/props?under={}", enc(bad)), Some(&tok)).await.0 >= 400, "{bad}");
    }
    // Zip: every item at the top level, nested items once.
    let (s, v, _) = t.get(&format!("/api/export/zip?check=1&s={tok}"), None).await;
    assert_eq!((s, v["name"].as_str()), (200, Some("Shared with you")));
    let scope = t.st.scope(&{
        let mut h = axum::http::HeaderMap::new();
        h.insert(crate::auth::SHARE_HEADER, tok.parse().unwrap());
        let line = t.st.fed.internal_header(PEER);
        let (k, v) = line.trim().split_once(": ").unwrap();
        h.insert(axum::http::HeaderName::try_from(k).unwrap(), v.parse().unwrap());
        h
    }).unwrap();
    let (entries, _) = crate::export::zip_entries(&t.st, &scope, "").unwrap();
    let mut names: Vec<_> = entries.iter().map(|e| e.name.as_str()).collect();
    names.sort();
    assert_eq!(
        names,
        ["Locked/", "Locked/L.md", "Plan (2).md", "Plan.md", "Recipes (2)/", "Recipes (2)/Other.md", "Recipes (2)/data.csv", "Recipes/", "Recipes/Pancakes.md", "Recipes/Sub/", "Recipes/Sub/Deep.md", "Recipes/data.csv", "Recipes/img/", "Recipes/img/pic.png"]
    );
    assert!(entries.iter().all(|e| e.abs.starts_with(t.dir.join("Recipes")) || e.abs.starts_with(t.dir.join("Work/Recipes")) || e.abs.ends_with("Plan.md")));
    let (_, v, _) = t.get(&format!("/api/export/zip?check=1&path=Recipes&s={tok}"), None).await;
    assert_eq!((v["name"].as_str(), v["files"].as_u64()), (Some("Recipes"), Some(4)));
    assert_eq!(t.get(&format!("/api/export/zip?check=1&path=Recipes%20(2)&s={tok}"), None).await.1["name"], "Recipes (2)");
    for bad in ["Private", "../Private", "Plan.md", "Recipes/../.."] {
        assert!(t.get(&format!("/api/export/zip?check=1&path={}&s={tok}", enc(bad)), None).await.0 >= 400, "{bad}");
    }
    // History: inside edit folder items only; the person's edits carry their name.
    assert_eq!(t.put_note("Recipes/Pancakes.md", &tok, "v1").await, 200);
    let (s, v, _) = t.get("/api/history?path=Recipes%2FPancakes.md", Some(&tok)).await;
    assert_eq!(s, 200, "{v}");
    assert_eq!(v.as_array().unwrap().len(), 1);
    let (_, v, _) = t.get("/api/history?path=Recipes%2FPancakes.md", None).await;
    assert_eq!(v[0]["label"], "You");
    // The owner edits after Maja: Maja's text is labelled with her name.
    let (_, cur, _) = t.get("/api/note?path=Recipes%2FPancakes.md", None).await;
    let (s, _, _) = t.req("PUT", "/api/note", None, Some(json!({ "path": "Recipes/Pancakes.md", "content": "v2", "version": cur["version"] }))).await;
    assert_eq!(s, 200);
    let (_, v, _) = t.get("/api/history?path=Recipes%2FPancakes.md", None).await;
    assert_eq!((v[0]["label"].as_str(), v[0]["by"].as_str()), (Some("Maja"), Some(&*format!("share:{}", &tok[..8]))));
    assert_eq!(t.get("/api/history?path=Recipes%2FPancakes.md", Some(&tok)).await.1[0]["label"], "You"); // never her name
    for p in ["Recipes (2)/Other.md", "Plan (2).md", "Plan.md", "Locked/L.md", "Recipes/Sub/Locked/L.md", "Private/Secret.md", "../Private/Secret.md"] {
        let (s, _, _) = t.get(&format!("/api/history?path={}", enc(p)), Some(&tok)).await;
        assert!(s == 403 || s == 404 || s == 400, "{p} → {s}");
    }
}

#[tokio::test]
async fn owner_moves_and_deletes() {
    let t = setup("owner").await;
    let tok = maja(&t).await;
    // A renamed item: the old name is gone, the new one works, the link stays.
    assert_eq!(t.post("/api/move", None, json!({ "from": "Work/Recipes", "to": "Work/Dishes" })).await.0, 200);
    assert_eq!(t.note("Recipes (2)/Other.md", &tok).await.0, 404);
    assert_eq!(t.note("Dishes/Other.md", &tok).await.0, 200);
    let (_, v, _) = t.get("/api/share-info", Some(&tok)).await;
    assert_eq!(labels(&v["items"]), ["Recipes", "Dishes", "Plan.md", "Plan (2).md", "Locked"]);
    // A moved page item: the clash goes away with it.
    assert_eq!(t.post("/api/move", None, json!({ "from": "Home/Plan.md", "to": "Home/Home plan.md" })).await.0, 200);
    assert_eq!(t.note("Home plan.md", &tok).await.0, 200);
    // Moving a parent folder rewrites the items under it.
    assert_eq!(t.post("/api/move", None, json!({ "from": "Recipes", "to": "Kitchen" })).await.0, 200);
    let (_, v, _) = t.get("/api/shares", None).await;
    let items: Vec<_> = v[0]["items"].as_array().unwrap().iter().map(|i| i["path"].as_str().unwrap()).collect();
    assert_eq!(items, ["Kitchen", "Work/Dishes", "Work/Plan.md", "Home/Home plan.md", "Kitchen/Sub/Locked"]);
    assert_eq!(v[0]["path"], Value::Null);
    assert_eq!(t.note("Kitchen/Pancakes.md", &tok).await.0, 200);
    // Deletes drop the items; the share stays, even empty.
    assert_eq!(t.post("/api/delete", None, json!({ "path": "Kitchen/Sub" })).await.0, 200);
    assert_eq!(t.note("Locked/L.md", &tok).await.0, 404);
    for p in ["Kitchen", "Work", "Home"] {
        assert_eq!(t.post("/api/delete", None, json!({ "path": p })).await.0, 200);
    }
    let (s, v, _) = t.get("/api/share-info", Some(&tok)).await;
    assert_eq!((s, v["items"].clone()), (200, json!([])));
    assert_eq!(t.get("/api/tree", Some(&tok)).await.1, json!([]));
    assert_eq!(t.get("/api/search?q=shared", Some(&tok)).await.1["total"], 0);
    assert_eq!(t.get("/api/props", Some(&tok)).await.1, json!([]));
    // Only revoking deletes it.
    assert_eq!(t.post("/api/shares/delete", None, json!({ "token": tok })).await.0, 200);
    assert_eq!(t.get("/api/share-info", Some(&tok)).await.0, 404);
}

#[tokio::test]
async fn management_api() {
    let t = setup("mgmt").await;
    // A person with one item still gets the virtual root.
    let (s, v) = t.post("/api/shares", None, json!({ "name": "Ola", "perm": "read", "items": [{ "path": "Recipes" }] })).await;
    assert_eq!(s, 200);
    let ola = v["token"].as_str().unwrap().to_string();
    t.claim(&ola);
    assert_eq!(v["items"], json!([{ "path": "Recipes", "is_dir": true, "perm": "read", "label": "Recipes" }]));
    assert_eq!(t.note("Recipes/Pancakes.md", &ola).await.0, 200);
    assert_eq!(t.note("Pancakes.md", &ola).await.0, 404);
    assert_eq!(t.put_note("Recipes/Pancakes.md", &ola, "x").await, 403);
    // Items: add (default perm, plain files read-only, duplicates deduped), set, remove.
    let items = |b: Value| t.post("/api/shares/items", None, b);
    let (s, v) = items(json!({ "token": ola, "add": [{ "path": "Work/Plan.md", "perm": "edit" }, { "path": "att/far.png", "perm": "edit" }, { "path": "Recipes/" }] })).await;
    assert_eq!(s, 200, "{v}");
    assert_eq!(labels(&v["items"]), ["Recipes", "Plan.md", "far.png"]);
    assert_eq!(v["items"][2]["perm"], "read");
    assert_eq!(v["items"][1]["perm"], "edit");
    assert_eq!(items(json!({ "token": ola, "set": [{ "path": "Recipes", "perm": "edit" }], "remove": ["Work/Plan.md"] })).await.1["items"], json!([
        { "path": "Recipes", "is_dir": true, "perm": "edit", "label": "Recipes" },
        { "path": "att/far.png", "is_dir": false, "perm": "read", "label": "far.png" },
    ]));
    assert_eq!(t.put_note("Recipes/Pancakes.md", &ola, "x").await, 200);
    assert_eq!(items(json!({ "token": ola, "add": [{ "path": "Nope" }] })).await.0, 404);
    assert_eq!(items(json!({ "token": ola, "add": [{ "path": "../x" }] })).await.0, 400);
    assert_eq!(items(json!({ "token": "nope", "add": [] })).await.0, 404);
    // Update: name, default perm, expiry, password.
    let upd = |b: Value| t.post("/api/shares/update", None, b);
    let (s, v) = upd(json!({ "token": ola, "name": "Ola N.", "perm": "edit", "password": "pw", "expires_at": 4_000_000_000u64 })).await;
    assert_eq!(s, 200, "{v}");
    assert_eq!((v["name"].as_str(), v["perm"].as_str(), v["has_password"].as_bool(), v["expires_at"].as_u64()), (Some("Ola N."), Some("edit"), Some(true), Some(4_000_000_000)));
    // Locked: no items before the password.
    let (_, v, _) = t.get("/api/share-info", Some(&ola)).await;
    assert_eq!((v["locked"].as_bool(), v["items"].clone()), (Some(true), json!([])));
    assert_eq!(t.note("Recipes/Pancakes.md", &ola).await.0, 401);
    let (_, v) = upd(json!({ "token": ola, "password": "", "expires_at": null })).await;
    assert_eq!((v["has_password"].as_bool(), &v["expires_at"], v["name"].as_str()), (Some(false), &Value::Null, Some("Ola N.")));
    assert_eq!(upd(json!({ "token": ola, "name": "   " })).await.0, 400);
    assert_eq!(upd(json!({ "token": ola, "name": "x".repeat(61) })).await.0, 400);
    assert_eq!(upd(json!({ "token": ola, "expires_at": 5 })).await.0, 400);
    // Legacy links: created as before, updatable except for the name.
    let (s, v) = t.post("/api/shares", None, json!({ "path": "Recipes/Pancakes.md", "perm": "edit" })).await;
    assert_eq!(s, 200);
    let leg = v["token"].as_str().unwrap().to_string();
    assert_eq!((v["path"].as_str(), &v["name"]), (Some("Recipes/Pancakes.md"), &Value::Null));
    assert_eq!(v["items"], json!([{ "path": "Recipes/Pancakes.md", "is_dir": false, "perm": "edit", "label": "Pancakes.md" }]));
    assert_eq!(upd(json!({ "token": leg, "name": "Bob" })).await.0, 400);
    assert_eq!(upd(json!({ "token": leg, "perm": "read" })).await.1["perm"], "read");
    assert_eq!(items(json!({ "token": leg, "add": [{ "path": "Work" }] })).await.0, 404);
    assert_eq!(t.put_note("Pancakes.md", &leg, "x").await, 403);
    // shares/for: items at or above the path.
    let (_, v, _) = t.get("/api/shares/for?path=Recipes%2FPancakes.md", None).await;
    let mut toks: Vec<_> = v.as_array().unwrap().iter().map(|s| s["token"].as_str().unwrap().to_string()).collect();
    toks.sort();
    let mut want = vec![ola.clone(), leg.clone()];
    want.sort();
    assert_eq!(toks, want);
    assert_eq!(t.get("/api/shares/for?path=Recipes", None).await.1.as_array().unwrap().len(), 1);
    assert_eq!(t.get("/api/shares/for?path=Private", None).await.1, json!([]));
    // Owner only.
    for (m, p) in [("GET", "/api/shares"), ("GET", "/api/shares/for?path=Recipes"), ("POST", "/api/shares/items"), ("POST", "/api/shares/update"), ("POST", "/api/shares")] {
        let body = (m == "POST").then(|| json!({ "token": ola, "name": "x", "perm": "edit", "add": [{ "path": "Private" }] }));
        let (s, _, _) = t.req(m, p, Some(&ola), body).await;
        assert_eq!(s, 401, "{m} {p}");
    }
    assert_eq!(t.post("/api/shares", None, json!({ "perm": "read" })).await.0, 400);
    assert_eq!(t.post("/api/shares", None, json!({ "name": "", "perm": "read" })).await.0, 400);
    let (s, v) = t.post("/api/shares", None, json!({ "name": "Empty", "perm": "read" })).await;
    assert_eq!((s, v["items"].clone()), (200, json!([])));
}

#[test]
fn shares_file_round_trip() {
    // An old file loads unchanged and is written back byte-identical in its fields.
    let old = r#"[
  {
    "token": "abc",
    "path": "Work/Proj",
    "is_dir": true,
    "perm": "edit",
    "expires_at": null,
    "password": null,
    "created_at": 5
  }
]"#;
    let d = std::env::temp_dir().join(format!("burrow-people-file-{}", auth::random_hex(6)));
    fs::create_dir_all(&d).unwrap();
    let f = d.join("shares.json");
    fs::write(&f, old).unwrap();
    let v = crate::shares::load(&f).unwrap();
    assert_eq!((v[0].name.as_deref(), v[0].items.len(), v[0].path.as_str()), (None, 0, "Work/Proj"));
    crate::shares::save(&f, &v).unwrap();
    assert_eq!(fs::read_to_string(&f).unwrap(), old);
    // A person share keeps the old fields readable, pointing at nothing.
    let p = Share {
        token: "p".into(),
        path: String::new(),
        is_dir: false,
        perm: Perm::Read,
        expires_at: None,
        password: None,
        created_at: 1,
        name: Some("Maja".into()),
        items: vec![Item { path: "Work".into(), is_dir: true, perm: Perm::Edit, since: None }],
        by: None,
        claimed: None, to_remote: None, to_account: None,
        taken: None,
        invite: false,
    };
    crate::shares::save(&f, std::slice::from_ref(&p)).unwrap();
    let raw: Value = serde_json::from_slice(&fs::read(&f).unwrap()).unwrap();
    assert_eq!((raw[0]["path"].as_str(), raw[0]["is_dir"].as_bool()), (Some(""), Some(false)));
    assert_eq!(crate::shares::load(&f).unwrap(), vec![p]);
    let _ = fs::remove_dir_all(&d);
}
