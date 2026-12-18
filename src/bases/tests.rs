use std::fs;
use std::path::PathBuf;

use super::*;
use crate::shares::{Perm, Scope, Share};

fn vault(tag: &str, files: &[(&str, &str)]) -> (PathBuf, AppState) {
    let d = std::env::temp_dir().join(format!("burrow-bases-{tag}-{}", crate::auth::random_hex(6)));
    fs::create_dir_all(&d).unwrap();
    let d = d.canonicalize().unwrap();
    for (p, text) in files {
        let abs = d.join(p);
        fs::create_dir_all(abs.parent().unwrap()).unwrap();
        fs::write(abs, text).unwrap();
    }
    let st = crate::test_state(&d);
    (d, st)
}

fn page(path: &str, perm: Perm) -> Scope {
    Scope::for_share(&Share { token: "tok".into(), path: path.into(), is_dir: false, perm, expires_at: None, password: None, created_at: 0, name: None, items: Vec::new(), by: None, claimed: None, to_remote: None, taken: None, invite: false })
}

fn rows_of(st: &AppState, sc: &Scope, raw: &str, view: Option<&str>) -> Result<Value, (u16, String)> {
    // As the handler does: the page whose rules apply, else 400.
    let pg = sc.page(None).map_err(|e| (e.status.as_u16(), e.msg))?;
    match base_rows(st, pg, raw, view) {
        Ok(Outcome::Rows(v)) => Ok(v),
        Ok(Outcome::Unsupported(d)) => Err((422, d)),
        Err(e) => Err((e.status.as_u16(), e.msg)),
    }
}

fn names(v: &Value) -> Vec<String> {
    v["rows"].as_array().unwrap().iter().map(|r| r["name"].as_str().unwrap().to_string()).collect()
}

#[test]
fn views_with_the_same_name_are_picked_by_position() {
    let d = yaml("views:\n  - type: table\n    name: Table\n  - type: cards\n    name: Table\n  - type: list\n    name: '1'\n");
    let Some(Y::List(vs)) = d.v.get("views").cloned() else { panic!("views") };
    // a name picks the first of that name; "#n" picks the view at n, whatever it's called
    assert_eq!((super::pick_view(&vs, Some("Table")), super::pick_view(&vs, Some("#1")), super::pick_view(&vs, Some("#2"))), (0, 1, 2));
    // a view named "1" still wins over position 1, as before; "#9" and nothing fall back to the first
    assert_eq!((super::pick_view(&vs, Some("1")), super::pick_view(&vs, Some("#9")), super::pick_view(&vs, None)), (2, 0, 0));
}

// ---------------------------------------------------------------- YAML subset

#[test]
fn yaml_subset() {
    let text = "# comment\nfilters:\n  and:\n    - 'note[\"base\"] == link(\"X.base\")'\n    - \"a == 1\" # trailing\nformulas:\n  f: \"x + 1\"\nproperties:\n  status: { displayName: State, width: 3 }\n  note.tags:\n    displayName: \"Tags \\u00e9\"\nviews:\n  - type: table\n    name: Main view\n    order: [file.name, status, \"note.due\"]\n    sort:\n      - property: due\n        direction: DESC\n  - type: cards\n    name: 'It''s cards'\n    limit: 10\n    desc: |\n      line one\n      line two\n    folded: >-\n      a\n      b\n\n      c\n    flag: yes\n    t: TRUE\n    n: ~\n    e: -1.5e2\n";
    let d = yaml(text);
    assert!(d.errors.is_empty(), "{:?}", d.errors);
    let v = &d.v;
    let and = v.get("filters").unwrap().get("and").unwrap();
    assert_eq!(*and, Y::List(vec![Y::Str("note[\"base\"] == link(\"X.base\")".into()), Y::Str("a == 1".into())]));
    assert_eq!(v.get("formulas").unwrap().get("f"), Some(&Y::Str("x + 1".into())));
    let p = v.get("properties").unwrap();
    assert_eq!(p.get("status").unwrap().get("displayName"), Some(&Y::Str("State".into())));
    assert_eq!(p.get("status").unwrap().get("width"), Some(&Y::Num(3.0)));
    assert_eq!(p.get("note.tags").unwrap().get("displayName"), Some(&Y::Str("Tags é".into())));
    let Some(Y::List(views)) = v.get("views") else { panic!() };
    assert_eq!(views[0].get("name"), Some(&Y::Str("Main view".into())));
    assert_eq!(views[0].get("order"), Some(&Y::List(vec![Y::Str("file.name".into()), Y::Str("status".into()), Y::Str("note.due".into())])));
    let sort = views[0].get("sort").unwrap();
    assert_eq!(*sort, Y::List(vec![Y::Map(vec![("property".into(), Y::Str("due".into())), ("direction".into(), Y::Str("DESC".into()))])]));
    assert_eq!(views[1].get("name"), Some(&Y::Str("It's cards".into())));
    assert_eq!(views[1].get("limit"), Some(&Y::Num(10.0)));
    assert_eq!(views[1].get("desc"), Some(&Y::Str("line one\nline two\n".into())));
    assert_eq!(views[1].get("folded"), Some(&Y::Str("a b\nc".into())));
    assert_eq!(views[1].get("flag"), Some(&Y::Str("yes".into())));
    assert_eq!(views[1].get("t"), Some(&Y::Bool(true)));
    assert_eq!(views[1].get("n"), Some(&Y::Null));
    assert_eq!(views[1].get("e"), Some(&Y::Num(-150.0)));
    // Top-level entries keep their line spans (comments before them excluded).
    let spans: Vec<_> = d.entries.iter().map(|(k, a, z)| (k.as_str(), *a, *z)).collect();
    assert_eq!(spans[0], ("filters", 1, 5));
    assert_eq!(spans[1], ("formulas", 5, 7));
    // Errors don't throw; values survive around them.
    let bad = yaml("a: [1, 2\nb: \"open\nc: ok\n\td: x\n");
    assert!(!bad.errors.is_empty());
    assert_eq!(bad.v.get("c"), Some(&Y::Str("ok".into())));
    // Plain multi-line scalars, CRLF, keys with colons, inline maps in lists.
    let m = yaml("k: one\r\n  two\r\nurl:x: 1\r\nl:\r\n- {a: 1, b: [x, 'y']}\r\n-\r\n- - n\r\n");
    assert_eq!(m.v.get("k"), Some(&Y::Str("one two".into())));
    assert_eq!(m.v.get("url:x"), Some(&Y::Num(1.0)));
    let Some(Y::List(l)) = m.v.get("l") else { panic!() };
    assert_eq!(l[0].get("b"), Some(&Y::List(vec![Y::Str("x".into()), Y::Str("y".into())])));
    assert_eq!(l[1], Y::Null);
    assert_eq!(l[2], Y::List(vec![Y::Str("n".into())]));
}

#[test]
fn js_numbers() {
    for (x, s) in [(1.0, "1"), (-0.5, "-0.5"), (1e21, "1e+21"), (1.5e-7, "1.5e-7"), (123456.789, "123456.789"), (1e-6, "0.000001"), (0.1 + 0.2, "0.30000000000000004")] {
        assert_eq!(js_num(x), s);
    }
    assert_eq!(js_to_number(" 0x1F "), Some(31.0));
    assert_eq!(js_to_number("1e3"), Some(1000.0));
    assert_eq!(js_to_number("inf"), None);
    assert_eq!(js_to_number("12px"), None);
}

// ---------------------------------------------------------------- expressions over notes

/// Evaluate `expr` for every note in a scratch vault; the names it accepts.
fn matching(files: &[(&str, &str)], this: &str, base: &str, expr: &str) -> Unsup<Vec<String>> {
    let (d, st) = vault("ev", files);
    let f = links::vault_files(&st.root).unwrap();
    let mut list = Vec::new();
    notes::md_files(&st.root, "", &mut list);
    let notes: Vec<Note> = crate::props::rows(list).into_iter().map(to_note).collect();
    let this = notes.iter().find(|n| n.path == this).unwrap();
    let e = parse_expr(expr).expect("parses");
    let res = check(&e).and_then(|_| {
        let mut out = Vec::new();
        for n in &notes {
            let cx = Cx { cur: n, this, files: &f, base_path: base };
            if truthy(&ev(&e, &cx)?) {
                out.push(n.path.clone());
            }
        }
        Ok(out)
    });
    let _ = fs::remove_dir_all(d);
    res
}

const NOTES: &[(&str, &str)] = &[
    ("a.md", "---\nstatus: done\nprio: 3\nflag: true\ntags: [work, project/alpha]\ntitle: \"Hello World\"\ndue: 2024-05-01\nempty:\n---\nbody"),
    ("b.md", "---\nStatus: todo\nprio: \"10\"\nflag: false\ntags:\n  - '#Home'\nlist: [x, y]\ntitle: hello\ndue: 2024-06-01T10:00\n---\n"),
    ("Sub/c.md", "---\nprio: 1.5\nlink: \"[[a]]\"\nrefs: [\"[[b]]\", plain]\nmy key: v\n---\n"),
    ("Sub/Deep/d.md", "no front matter"),
    ("e.md", "---\nnested:\n  x: 1\nprio: 7\ntags: work\n---\n"),
];

fn m(expr: &str) -> Vec<String> {
    matching(NOTES, "a.md", "x.base", expr).unwrap_or_else(|e| panic!("{expr}: {e}"))
}

#[test]
fn comparisons_and_literals() {
    assert_eq!(m("status == \"done\""), ["a.md"]);
    // Bare names and note.x are case-insensitive fallbacks (b has `Status`).
    assert_eq!(m("note.status != \"done\""), ["Sub/Deep/d.md", "Sub/c.md", "b.md", "e.md"]);
    assert_eq!(m("status == \"todo\""), ["b.md"]);
    // Numbers and numeric strings compare as numbers; null comparisons are false.
    assert_eq!(m("prio > 2"), ["a.md", "b.md", "e.md"]);
    assert_eq!(m("prio <= 3"), ["Sub/c.md", "a.md"]);
    assert_eq!(m("prio >= 10"), ["b.md"]);
    assert_eq!(m("prio < 2"), ["Sub/c.md"]);
    assert_eq!(m("prio == \"3\""), ["a.md"]);
    assert_eq!(m("missing < 1 || missing > 1 || missing == 0"), Vec::<String>::new());
    assert_eq!(m("missing == null").len(), 5);
    assert_eq!(m("empty == null && file.hasProperty(\"empty\")"), ["a.md"]);
    // Booleans, &&, ||, !, parentheses.
    assert_eq!(m("flag == true"), ["a.md"]);
    assert_eq!(m("!flag && prio"), ["Sub/c.md", "b.md", "e.md"]);
    assert_eq!(m("(flag || prio == 7) && !(status == \"done\")"), ["e.md"]);
    assert_eq!(m("note[\"my key\"] == \"v\""), ["Sub/c.md"]);
    assert_eq!(m("true"), ["Sub/Deep/d.md", "Sub/c.md", "a.md", "b.md", "e.md"]);
    assert_eq!(m("null"), Vec::<String>::new());
    // Strings order with the collator (case-insensitive).
    assert_eq!(m("title > \"Hello\""), ["a.md"]);
    assert_eq!(m("title >= \"HELLO\""), ["a.md", "b.md"]);
    // Dates: local vs local compares; strings in DATE_RE form parse.
    assert_eq!(m("due > \"2024-05-15\""), ["b.md"]);
    assert_eq!(m("due == \"2024-05-01\""), ["a.md"]);
    // Arithmetic on numbers.
    assert_eq!(m("prio * 2 == 14 || prio + 1 == 2.5"), ["Sub/c.md", "e.md"]);
    assert_eq!(m("[1, 2].contains(prio - 1)"), ["a.md"]);
}

#[test]
fn file_fields_and_methods() {
    assert_eq!(m("file.name == \"c.md\""), ["Sub/c.md"]);
    assert_eq!(m("file.basename == \"d\" && file.ext == \"md\""), ["Sub/Deep/d.md"]);
    assert_eq!(m("file.folder == \"Sub\""), ["Sub/c.md"]);
    assert_eq!(m("file.path == \"Sub/Deep/d.md\""), ["Sub/Deep/d.md"]);
    assert_eq!(m("file.inFolder(\"Sub\")"), ["Sub/Deep/d.md", "Sub/c.md"]);
    assert_eq!(m("file.inFolder(\"/Sub/Deep/\")"), ["Sub/Deep/d.md"]);
    assert_eq!(m("file.inFolder(\"Su\")"), Vec::<String>::new());
    // Tags: lists or a string, `#` dropped, case-insensitive, subtags count.
    assert_eq!(m("file.hasTag(\"work\")"), ["a.md", "e.md"]);
    assert_eq!(m("file.hasTag(\"project\")"), ["a.md"]);
    assert_eq!(m("file.hasTag(\"#home\", \"nope\")"), ["b.md"]);
    assert_eq!(m("file.hasTag(\"proj\")"), Vec::<String>::new());
    assert_eq!(m("file.hasProperty(\"list\")"), ["b.md"]);
    assert_eq!(m("file.hasProperty(\"STATUS\")"), ["a.md", "b.md"]);
    // Strings and lists.
    assert_eq!(m("title.contains(\"World\")"), ["a.md"]);
    assert_eq!(m("title.startsWith(\"hel\")"), ["b.md"]);
    assert_eq!(m("title.lower().startsWith(\"hel\")"), ["a.md", "b.md"]);
    assert_eq!(m("title.endsWith(\"World\")"), ["a.md"]);
    assert_eq!(m("list.contains(\"y\")"), ["b.md"]);
    // A list contains an item; a string (e's `tags: work`) contains a substring.
    assert_eq!(m("tags.contains(\"work\")"), ["a.md", "e.md"]);
    assert_eq!(m("refs.contains(\"plain\")"), ["Sub/c.md"]);
    assert_eq!(m("title.length == 5"), ["b.md"]);
    // isEmpty: null, "" and [] are empty; methods on null are null.
    assert_eq!(m("file.hasProperty(\"empty\") && empty.isEmpty() && missing.isEmpty()"), ["a.md"]);
    assert_eq!(m("title.isEmpty()"), ["Sub/Deep/d.md", "Sub/c.md", "e.md"]);
    assert_eq!(m("!tags.isEmpty()"), ["a.md", "b.md", "e.md"]);
    assert_eq!(m("missing.contains(\"x\") == null"), ["Sub/Deep/d.md", "Sub/c.md", "a.md", "b.md", "e.md"]);
    // Unknown properties are null, not errors.
    assert_eq!(m("file.nope == null && nested.x == 1"), ["e.md"]);
    assert_eq!(m("if(flag, prio == 3, prio == 7)"), ["a.md", "e.md"]);
    assert_eq!(m("number(prio) == 10"), ["b.md"]);
}

#[test]
fn links_and_this() {
    // A link property equals link("a") and the note's own asLink().
    assert_eq!(m("link == link(\"a\")"), ["Sub/c.md"]);
    assert_eq!(m("link == link(\"a.md\")"), ["Sub/c.md"]);
    assert_eq!(m("link == \"[[a]]\""), ["Sub/c.md"]);
    assert_eq!(m("refs.contains(link(\"b\"))"), ["Sub/c.md"]);
    assert_eq!(m("file.hasLink(\"b\")"), ["Sub/c.md"]);
    assert_eq!(m("link == this.file.asLink()"), ["Sub/c.md"]);
    // this: the embedding note (a.md).
    assert_eq!(m("prio == this.prio"), ["a.md"]);
    assert_eq!(m("this.file.name == \"a.md\" && file.name == this.file.name"), ["a.md"]);
    assert_eq!(m("this.note.status == status"), ["a.md"]);
    let other = matching(NOTES, "Sub/c.md", "x.base", "file.folder == this.file.folder").unwrap();
    assert_eq!(other, ["Sub/c.md"]);
}

#[test]
fn unsupported_is_reported() {
    for e in [
        "formula.x == 1",
        "date(due) > now()",
        "today() == due",
        "foo(1)",
        "due.format(\"YYYY\") == \"2024\"",
        "title.reverse()",
    ] {
        let r = matching(NOTES, "a.md", "x.base", e);
        assert!(r.is_err(), "{e} should be unsupported, got {r:?}");
    }
    // Data-dependent: date arithmetic, local vs absolute dates, date members.
    for e in ["due + \"1d\" > due", "due < file.mtime", "due.year == 2024"] {
        assert!(matching(NOTES, "a.md", "x.base", e).is_err(), "{e}");
    }
    // Short-circuit: never evaluated, so fine (as in JS).
    assert_eq!(m("false && due.year == 2024"), Vec::<String>::new());
}

// ---------------------------------------------------------------- the endpoint

const BASE: &str = "filters:\n  and:\n    - 'note[\"base\"] == link(\"Proj.base\")'\nproperties:\n  status:\n    displayName: Status\nviews:\n  - type: table\n    name: All\n    order: [file.name, status, due]\n  - type: cards\n    name: Open\n    filters: 'status != \"done\"'\n    order: [file.name]\n    image: cover\n    sort:\n      - property: prio\n        direction: DESC\n    groupBy: { property: owner }\n";

fn proj_vault(tag: &str) -> (PathBuf, AppState) {
    let mut files: Vec<(String, String)> = Vec::new();
    for f in ["A", "B", "C"] {
        files.push((format!("{f}/Proj.base"), BASE.into()));
        files.push((format!("{f}/page.md"), format!("# {f}\n\n![[Proj.base#Open]]\n")));
        for i in 0..2 {
            files.push((
                format!("{f}/Rows/{f}{i}.md"),
                format!("---\nbase: \"[[Proj.base]]\"\nstatus: {}\nsecret: hidden-{f}{i}\nprio: {i}\ncover: \"[[pic.png]]\"\nowner: bob\ndue: 2024-01-0{}\ntags:\n  - x\n  - y\n---\nbody", if i == 0 { "done" } else { "open" }, i + 1),
            ));
        }
    }
    files.push(("A/linked.md".into(), "[[Proj.base]] only a link\n".into()));
    files.push(("A/code.md".into(), "`![[Proj.base]]`\n".into()));
    files.push(("Other/Proj.base".into(), BASE.into()));
    files.push(("A/far.md".into(), "![[Other/Proj.base]]\n".into()));
    let refs: Vec<(&str, &str)> = files.iter().map(|(a, b)| (a.as_str(), b.as_str())).collect();
    vault(tag, &refs)
}

#[test]
fn source_aware_rows_per_page() {
    let (d, st) = proj_vault("src");
    for f in ["A", "B", "C"] {
        let sc = page(&format!("{f}/page.md"), Perm::Read);
        let v = rows_of(&st, &sc, "Proj.base", None).unwrap();
        assert_eq!(names(&v), [format!("{f}0.md"), format!("{f}1.md")], "{f}");
        let open = rows_of(&st, &sc, "Proj.base", Some("Open")).unwrap();
        assert_eq!(names(&open), [format!("{f}1.md")]);
        // By index too.
        assert_eq!(names(&rows_of(&st, &sc, "Proj.base", Some("1")).unwrap()), [format!("{f}1.md")]);
        assert_eq!(v["base"], BASE);
        assert_eq!(v["limited"], true);
        assert!(v.get("truncated").is_none());
    }
    let _ = fs::remove_dir_all(d);
}

#[test]
fn only_displayed_keys_verbatim() {
    let (d, st) = proj_vault("keys");
    let sc = page("A/page.md", Perm::Read);
    let all = rows_of(&st, &sc, "Proj.base", Some("All")).unwrap();
    assert_eq!(all["rows"][0]["fm"], "status: done\ndue: 2024-01-01\n");
    let open = rows_of(&st, &sc, "Proj.base", Some("Open")).unwrap();
    // order file.name (computed client-side), image cover, sort prio, groupBy owner.
    assert_eq!(open["rows"][0]["fm"], "prio: 1\ncover: \"[[pic.png]]\"\nowner: bob\n");
    let r = &open["rows"][0];
    assert_eq!(r["id"], "r0");
    assert!(r["size"].as_u64().unwrap() > 0 && r["mtime"].as_u64().unwrap() > 0 && r["ctime"].as_u64().unwrap() > 0);
    let _ = fs::remove_dir_all(d);
    // List items, CRLF and the YAML fallback keep their lines byte for byte.
    let base = "views:\n  - name: T\n    order: [tags, 'note[\"my key\"]', Title]\n";
    let (d, st) = vault(
        "keys2",
        &[
            ("T.base", base),
            ("p.md", "![[T.base]]"),
            ("x.md", "---\r\ntitle: X\r\nsecret: s\r\ntags:\r\n  - a\r\n  - \"b c\"\r\nmy key: 1\r\n---\r\n"),
            ("y.md", "---\nsecret:\n  deep: 1\ntags: [q]\n# note\ntitle: >\n  folded\n  text\n---\n"),
            ("z.md", "plain"),
        ],
    );
    let v = rows_of(&st, &page("p.md", Perm::Read), "T.base", None).unwrap();
    let fm: Vec<Value> = v["rows"].as_array().unwrap().iter().map(|r| r["fm"].clone()).collect();
    assert_eq!(fm, [Value::Null, json!("title: X\r\ntags:\r\n  - a\r\n  - \"b c\"\r\nmy key: 1\r\n"), json!("tags: [q]\ntitle: >\n  folded\n  text\n"), Value::Null]);
    assert_eq!(names(&v), ["p.md", "x.md", "y.md", "z.md"]);
    let text = serde_json::to_string(&v).unwrap();
    assert!(!text.contains("secret") && !text.contains("deep"));
    let _ = fs::remove_dir_all(d);
}

#[test]
fn access_rules() {
    let (d, st) = proj_vault("acc");
    // Owner and folder shares: 400.
    assert_eq!(rows_of(&st, &Scope::owner(), "Proj.base", None).unwrap_err().0, 400);
    let folder = Scope::for_share(&Share { token: "t".into(), path: "A".into(), is_dir: true, perm: Perm::Read, expires_at: None, password: None, created_at: 0, name: None, items: Vec::new(), by: None, claimed: None, to_remote: None, taken: None, invite: false });
    assert_eq!(rows_of(&st, &folder, "Proj.base", None).unwrap_err().0, 400);
    let file = Scope::for_share(&Share { token: "t".into(), path: "A/Proj.base".into(), is_dir: false, perm: Perm::Read, expires_at: None, password: None, created_at: 0, name: None, items: Vec::new(), by: None, claimed: None, to_remote: None, taken: None, invite: false });
    assert_eq!(rows_of(&st, &file, "Proj.base", None).unwrap_err().0, 400);
    // Page shares: only bases the note embeds (not links, not code, not by path).
    assert_eq!(rows_of(&st, &page("A/linked.md", Perm::Read), "Proj.base", None).unwrap_err().0, 404);
    assert_eq!(rows_of(&st, &page("A/code.md", Perm::Read), "Proj.base", None).unwrap_err().0, 404);
    assert_eq!(rows_of(&st, &page("A/page.md", Perm::Read), "B/Proj.base", None).unwrap_err().0, 404);
    assert_eq!(rows_of(&st, &page("A/page.md", Perm::Read), "Proj.base#Open", None).unwrap_err().0, 404);
    assert!(rows_of(&st, &page("A/page.md", Perm::Edit), "Proj.base", None).is_ok());
    // A read page share may embed a base anywhere; an edit share only in its folder.
    assert!(rows_of(&st, &page("A/far.md", Perm::Read), "Other/Proj.base", None).is_ok());
    assert_eq!(rows_of(&st, &page("A/far.md", Perm::Edit), "Other/Proj.base", None).unwrap_err().0, 404);
    // Removing the embed revokes access on the next request.
    let sc = page("B/page.md", Perm::Read);
    assert!(rows_of(&st, &sc, "Proj.base", None).is_ok());
    fs::write(d.join("B/page.md"), "# gone\n").unwrap();
    assert_eq!(rows_of(&st, &sc, "Proj.base", None).unwrap_err().0, 404);
    let _ = fs::remove_dir_all(d);
}

#[test]
fn no_path_leakage() {
    let (d, st) = proj_vault("leak");
    let v = rows_of(&st, &page("A/page.md", Perm::Read), "Proj.base", Some("Open")).unwrap();
    let text = serde_json::to_string(&v["rows"]).unwrap();
    for bad in ["Rows/", "A/", "hidden-", d.to_str().unwrap()] {
        assert!(!text.contains(bad), "{bad} leaked: {text}");
    }
    let _ = fs::remove_dir_all(d);
}

#[test]
fn unsupported_base_is_422_and_cap() {
    let (d, st) = vault(
        "422",
        &[
            ("F.base", "formulas:\n  late: 'due < today()'\nfilters: 'formula.late'\n"),
            ("G.base", "views:\n  - name: V\n    filters:\n      or: ['file.ctime > now()']\n"),
            ("H.base", "views:\n  - name: V\n    order: [formula.f]\nformulas:\n  f: 'note[x] + 1'\n"),
            ("I.base", "views:\n  - name: V\n    order: [formula.f, file.tags]\nformulas:\n  f: 'prio * 2 + formula.g'\n  g: 'note[\"other key\"].length'\n"),
            ("J.base", "filters: 'due + \"1d\" > due'\n"),
            ("p.md", "![[F.base]] ![[G.base]] ![[H.base]] ![[I.base]] ![[J.base]]"),
            ("n.md", "---\nprio: 2\nother key: abc\ntags: [t]\nTag: u\nx: 1\ndue: 2024-01-01\n---\n"),
        ],
    );
    let sc = page("p.md", Perm::Read);
    for b in ["F.base", "G.base", "H.base", "J.base"] {
        assert_eq!(rows_of(&st, &sc, b, None).unwrap_err().0, 422, "{b}");
    }
    // Formulas in the displayed columns: the keys they read come along.
    let v = rows_of(&st, &sc, "I.base", None).unwrap();
    assert_eq!(v["rows"][0]["fm"], "prio: 2\nother key: abc\ntags: [t]\nTag: u\n");
    let _ = fs::remove_dir_all(d);

    let mut files = vec![("C.base".to_string(), "filters: 'true'\n".to_string()), ("p.md".into(), "![[C.base]]".into())];
    for i in 0..MAX_ROWS + 5 {
        files.push((format!("n/{i}.md"), String::new()));
    }
    let refs: Vec<(&str, &str)> = files.iter().map(|(a, b)| (a.as_str(), b.as_str())).collect();
    let (d, st) = vault("cap", &refs);
    let v = rows_of(&st, &page("p.md", Perm::Read), "C.base", None).unwrap();
    assert_eq!(v["rows"].as_array().unwrap().len(), MAX_ROWS);
    assert_eq!(v["truncated"], true);
    let _ = fs::remove_dir_all(d);
}
