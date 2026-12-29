use super::*;
use crate::shares::{Perm, Share};

fn s(v: &[&str]) -> Vec<String> {
    v.iter().map(|x| x.to_string()).collect()
}

fn docs(notes: &[(&str, &str, u64)]) -> Vec<(String, Arc<Doc>)> {
    notes.iter().map(|(p, t, m)| (p.to_string(), Arc::new(build(t, *m)))).collect()
}

fn paths(hits: &[Hit]) -> Vec<&str> {
    hits.iter().map(|h| h.path.as_str()).collect()
}

const NOW: u64 = 1_800_000_000_000;

fn find(notes: &[(&str, &str, u64)], q: &str) -> Vec<Hit> {
    run(docs(notes), &parse(q), 50, NOW).0
}

// ---------- folding

#[test]
fn folding() {
    assert_eq!(fold("Blåbær SYLTETØY"), "blabaer syltetoy");
    assert_eq!(fold("Straße Über Ærlig"), "strasse uber aerlig");
    assert_eq!(fold("Crème brûlée, naïve, Øre"), "creme brulee, naive, ore");
    // Decomposed input folds the same as composed.
    assert_eq!(fold("e\u{301}te\u{301}"), "ete");
    assert_eq!(fold("İstanbul"), "istanbul");
    assert_eq!(fold("it’s"), "it's");
}

#[test]
fn fold_map_ranges_cover_original_chars() {
    let f = fold_map("Æble og blåbær");
    // "ae" is one source char; "bla" covers "blå".
    assert_eq!(f.ranges(&s(&["ae"])), vec![(0, 1), (12, 13)]);
    assert_eq!(f.ranges(&s(&["a"])), vec![(0, 1), (10, 11), (12, 13)]);
    assert_eq!(f.ranges(&s(&["bla"])), vec![(8, 11)]);
    // "s" inside "ß" highlights the whole ß.
    assert_eq!(fold_map("Straße").ranges(&s(&["s"])), vec![(0, 1), (4, 5)]);
    // A combining mark joins the char before it.
    assert_eq!(fold_map("cafe\u{301} x").ranges(&s(&["cafe"])), vec![(0, 5)]);
    // Overlapping and adjacent ranges merge.
    assert_eq!(fold_map("abcdef").ranges(&s(&["abc", "bcd", "ef"])), vec![(0, 6)]);
}

#[test]
fn utf16_ranges_with_emoji() {
    // 🦀 is two UTF-16 units; ø is one.
    let m = snippet("🦀 Krabbe på bøtte 🦀 bøtte", &s(&["botte"]));
    assert_eq!(m.text, "🦀 Krabbe på bøtte 🦀 bøtte");
    let u: Vec<u16> = m.text.encode_utf16().collect();
    for r in &m.ranges {
        assert_eq!(String::from_utf16(&u[r[0] as usize..r[1] as usize]).unwrap(), "bøtte");
    }
    assert_eq!(m.ranges, vec![[13, 18], [22, 27]]);
}

// ---------- parser

#[test]
fn parser() {
    let q = parse(r#"Blåbær "Exact Phrase" -skip -"not this" in:Work in:"Home/Sub folder" tag:#Proj/x status:"in progress" owner: due:2024 https://x.com mailto:a@b in: -tag:old"#);
    assert_eq!(q.terms, s(&["blabaer", "exact phrase", "https://x.com", "mailto:a@b"]));
    assert_eq!(q.not_terms, s(&["skip", "not this"]));
    assert_eq!(q.ins, s(&["work", "home/sub folder"]));
    assert_eq!(q.tags, s(&["proj/x"]));
    assert_eq!(q.not_tags, s(&["old"]));
    assert_eq!(q.props, vec![("status".into(), "in progress".into()), ("owner".into(), String::new()), ("due".into(), "2024".into())]);
    // Not a key (starts with a digit, contains '.'): plain words.
    assert_eq!(parse("12:30 a.b:c").terms, s(&["12:30", "a.b:c"]));
    // Lone dash and unterminated quotes.
    assert_eq!(parse(r#"- "open quote"#).terms, s(&["-", "open quote"]));
    assert!(parse("   ").is_empty());
    assert!(parse(r#""" -"""#).is_empty());
    assert!(!parse("tag:x").is_empty());
}

// ---------- cleaning and snippets

#[test]
fn line_cleaning() {
    assert_eq!(clean_line("## Heading here"), ("Heading here".into(), true));
    assert_eq!(clean_line("#notaheading"), ("#notaheading".into(), false));
    assert_eq!(clean_line("- [ ] buy [[Groceries|milk]]"), ("buy milk".into(), false));
    assert_eq!(clean_line("  * [x] done with [[Projects/Burrow]]"), ("done with Projects/Burrow".into(), false));
    assert_eq!(clean_line("12. twelfth"), ("twelfth".into(), false));
    assert_eq!(clean_line("> [!note]+ Callout title"), ("Callout title".into(), false));
    assert_eq!(clean_line("> > quoted ![[pic.png]]"), ("quoted pic.png".into(), false));
    assert_eq!(clean_line("-not a list"), ("-not a list".into(), false));
}

#[test]
fn long_snippet_is_centred_and_trimmed() {
    let line = "å".repeat(300) + " needle " + &"ü".repeat(300);
    let m = snippet(&line, &s(&["needle"]));
    assert!(m.text.chars().count() <= SNIPPET);
    assert!(m.text.starts_with('…') && m.text.ends_with('…'));
    let u: Vec<u16> = m.text.encode_utf16().collect();
    assert_eq!(m.ranges.len(), 1);
    let r = m.ranges[0];
    assert_eq!(String::from_utf16(&u[r[0] as usize..r[1] as usize]).unwrap(), "needle");
    let pos = r[0] as i64;
    assert!((pos - 80).abs() < 10, "not centred: {pos}");
    // Match at the very end: no trailing ellipsis, range intact.
    let m = snippet(&("x".repeat(400) + "tail"), &s(&["tail"]));
    assert!(m.text.starts_with('…') && m.text.ends_with("tail"));
    assert_eq!(m.text.chars().count(), SNIPPET - 1);
    assert_eq!(m.ranges, vec![[155, 159]]);
}

#[test]
fn matches_exclude_front_matter_and_markers() {
    let text = "---\ntitle: alpha\ntags: [one]\n---\n<!-- burrow:wide -->\n# Alpha heading\nplain alpha line\n- [ ] see [[Target|Alpha alias]]\n";
    let hits = find(&[("n.md", text, NOW)], "alpha");
    let h = &hits[0];
    assert_eq!(h.count, 3);
    let lines: Vec<_> = h.matches.iter().map(|m| (m.line, m.text.as_str())).collect();
    assert_eq!(lines, [(6, "Alpha heading"), (7, "plain alpha line"), (8, "see Alpha alias")]);
    assert_eq!(h.matches[2].ranges, vec![[4, 9]]);
    // The link target matches though only the alias is shown.
    let h = &find(&[("n.md", text, NOW)], "target")[0];
    assert_eq!((h.count, h.matches[0].text.as_str(), h.matches[0].ranges.len()), (1, "see Alpha alias", 0));
    // Markers and front matter lines are not body.
    assert!(find(&[("n.md", text, NOW)], "wide").is_empty());
    let h = &find(&[("n.md", text, NOW)], "one")[0];
    assert_eq!(h.count, 0);
    assert_eq!(h.matches, vec![Match { line: 3, text: "tags: one".into(), ranges: vec![[6, 9]] }]);
}

#[test]
fn crlf_bom_and_code() {
    let text = "\u{feff}---\r\nk: v\r\n---\r\nline one\r\n```\r\n#notatag in code\r\n# not a heading\r\n```\r\nafter #real\r\n";
    let d = build(text, 0);
    assert_eq!(d.tags, s(&["real"]));
    let l: Vec<_> = d.lines.iter().map(|l| (l.no, l.text.as_str(), l.heading)).collect();
    assert_eq!(l[0], (4, "line one", false));
    assert!(l.iter().any(|x| x == &(7, "# not a heading", false)));
    assert!(!d.lines.iter().any(|l| l.text.contains('\r')));
}

// ---------- tags and properties

#[test]
fn tags_from_front_matter_and_body() {
    let d = build("---\ntags: [Work, \"#Proj/Burrow\"]\n---\nText #inline and #Proj/burrow again, `#code`, url http://x.com/#frag, [[N#Head]], #123, #år\n", 0);
    assert_eq!(d.tags, s(&["Work", "Proj/Burrow", "inline", "år"]));
    let d = build("---\ntags: a, b c\n---\n", 0);
    assert_eq!(d.tags, s(&["a", "b", "c"]));
    let d = build("---\ntag: \"#solo\"\n---\n", 0);
    assert_eq!(d.tags, s(&["solo"]));
}

#[test]
fn filters() {
    let notes = [
        ("Work/Proj/a.md", "---\nstatus: In Progress\nowner: [Kari, Ola]\ntags: [proj/burrow]\n---\nbody", 1),
        ("Work/b.md", "---\nstatus: Done\n---\nbody #proj", 2),
        ("Workshop/c.md", "body #projx", 3),
        ("Home/d.md", "---\nStatus: done\nempty:\n---\nbody", 4),
    ];
    let p = |q: &str| find(&notes, q).iter().map(|h| h.path.clone()).collect::<Vec<_>>();
    // Filters only: newest first, no matches.
    assert_eq!(p("in:work"), ["Work/b.md", "Work/Proj/a.md"]);
    assert_eq!(p("in:Work/Proj in:home"), ["Home/d.md", "Work/Proj/a.md"]);
    assert_eq!(p(r#"in:"work/proj/""#), ["Work/Proj/a.md"]);
    assert_eq!(p("-in:work"), ["Home/d.md", "Workshop/c.md"]);
    assert_eq!(p("tag:proj"), ["Work/b.md", "Work/Proj/a.md"]);
    assert_eq!(p("tag:#proj/burrow"), ["Work/Proj/a.md"]);
    assert_eq!(p("tag:proj tag:proj/burrow"), ["Work/Proj/a.md"]);
    assert_eq!(p("tag:"), ["Workshop/c.md", "Work/b.md", "Work/Proj/a.md"]);
    assert_eq!(p("status:done"), ["Home/d.md", "Work/b.md"]);
    assert_eq!(p(r#"status:"in prog""#), ["Work/Proj/a.md"]);
    assert_eq!(p("owner:ola"), ["Work/Proj/a.md"]);
    assert_eq!(p("status:"), ["Home/d.md", "Work/b.md", "Work/Proj/a.md"]);
    assert_eq!(p("empty:"), ["Home/d.md"]);
    assert_eq!(p("-status:"), ["Workshop/c.md"]);
    assert_eq!(p("body status:done -in:home"), ["Work/b.md"]);
    let h = &find(&notes, "in:work")[0];
    assert!(h.matches.is_empty() && h.count == 0 && h.title_ranges.is_empty());
}

#[test]
fn words_and_exclusions() {
    let notes = [
        ("a.md", "Blåbærsyltetøy er godt\nmed vafler", 0),
        ("b.md", "blabaersyltetoy\nuten vafler", 0),
        ("c.md", "---\nkind: vafler\n---\nsyltetøy", 0),
    ];
    let p = |q: &str| {
        let mut v = find(&notes, q).iter().map(|h| h.path.clone()).collect::<Vec<_>>();
        v.sort();
        v
    };
    assert_eq!(p("SYLTETOY vafl"), ["a.md", "b.md", "c.md"]);
    assert_eq!(p("syltetøy -uten"), ["a.md", "c.md"]);
    assert_eq!(p(r#"-"med vafler" vafler"#), ["b.md", "c.md"]);
    assert_eq!(p(r#""godt med""#), Vec::<String>::new()); // phrases don't span lines
    assert_eq!(p("a.md"), ["a.md"]); // the path matches
    assert_eq!(p("vafler -kind"), ["a.md", "b.md", "c.md"]); // property keys aren't searched text
    assert_eq!(p("vafler -godt"), ["b.md", "c.md"]);
}

#[test]
fn ranking() {
    let old = NOW - 400 * 86_400_000;
    let notes = [
        ("Deep/body only.md", "burrow burrow\nburrow\nmore burrow", NOW),
        ("Has heading.md", "## About burrow\ntext", old),
        ("props.md", "---\nproject: Burrow\n---\nnothing", old),
        ("Burrow notes.md", "x", old),
        ("Burrow.md", "x", old),
        ("Old burrow plans.md", "x", old),
        ("x/Burrow.md", "x", old),
    ];
    let hits = find(&notes, "burrow");
    assert_eq!(paths(&hits), ["Burrow.md", "x/Burrow.md", "Burrow notes.md", "Old burrow plans.md", "Has heading.md", "props.md", "Deep/body only.md"]);
    assert_eq!(hits[0].title_ranges, vec![[0, 6]]);
    assert_eq!(hits[3].title_ranges, vec![[4, 10]]);
    // Within a tier, more matching lines win.
    let notes = [("one.md", "rust", old), ("three.md", "rust\nrust\nrust", old)];
    assert_eq!(paths(&find(&notes, "rust")), ["three.md", "one.md"]);
    // Ties: newer wins.
    let notes = [("aa.md", "rust", old), ("bb.md", "rust", NOW)];
    assert_eq!(paths(&find(&notes, "rust")), ["bb.md", "aa.md"]);
    // Multi-word: exact title beats one containing both words.
    let notes = [("Plan for trip.md", "x", 0), ("Trip plan.md", "x", 0), ("Plan.md", "trip", 0)];
    assert_eq!(paths(&find(&notes, "trip plan")), ["Trip plan.md", "Plan for trip.md", "Plan.md"]);
    // Prefix while typing.
    let notes = [("Norwegian.md", "x", 0), ("Norway trip.md", "x", 0), ("Snow.md", "norw", 0)];
    assert_eq!(paths(&find(&notes, "norw"))[2], "Snow.md");
}

#[test]
fn match_selection() {
    let mut text = String::new();
    for i in 0..10 {
        text.push_str(&format!("line {i} kiwi\n"));
    }
    text.push_str("### Kiwi heading\n");
    let h = &find(&[("n.md", &text, 0)], "kiwi")[0];
    assert_eq!(h.count, 11);
    let lines: Vec<u32> = h.matches.iter().map(|m| m.line).collect();
    assert_eq!(lines, [11, 1, 2]); // heading first, then body order
}

#[test]
fn limit_and_total() {
    let notes: Vec<(String, String)> = (0..20).map(|i| (format!("n{i:02}.md"), "common".to_string())).collect();
    let d: Vec<(String, Arc<Doc>)> = notes.iter().map(|(p, t)| (p.clone(), Arc::new(build(t, 0)))).collect();
    let (hits, total) = run(d, &parse("common"), 5, NOW);
    assert_eq!((hits.len(), total), (5, 20));
    let json = serde_json::to_value(&hits[0]).unwrap();
    for k in ["path", "title", "score", "titleRanges", "tags", "matches", "count"] {
        assert!(json.get(k).is_some(), "missing {k}");
    }
}

#[test]
fn facet_counts() {
    let mut notes = vec![
        ("a.md".to_string(), "---\nstatus: Done\ntags: [x, y]\nowner: [Kari, Ola]\n---\n#x".to_string()),
        ("b.md".to_string(), "---\nStatus: Todo\ntags: [X]\nowner: Kari\n---\n".to_string()),
        ("c.md".to_string(), "---\nstatus: Done\n---\n#z".to_string()),
    ];
    for i in 0..31 {
        notes.push((format!("u{i}.md"), format!("---\nid: {i}\n---\n")));
    }
    let d: Vec<(String, Arc<Doc>)> = notes.iter().map(|(p, t)| (p.clone(), Arc::new(build(t, 0)))).collect();
    let f = facets(&d);
    assert_eq!(f.tags, vec![TagFacet { tag: "x".into(), count: 2 }, TagFacet { tag: "y".into(), count: 1 }, TagFacet { tag: "z".into(), count: 1 }]);
    let keys: Vec<_> = f.props.iter().map(|p| (p.key.as_str(), p.count)).collect();
    assert_eq!(keys, [("id", 31), ("status", 3), ("owner", 2), ("tags", 2)]);
    assert_eq!(f.props[0].values, None); // 31 distinct values
    let status = f.props[1].values.as_ref().unwrap();
    assert_eq!(status, &vec![ValueFacet { value: "Done".into(), count: 2 }, ValueFacet { value: "Todo".into(), count: 1 }]);
    let owner = f.props[2].values.as_ref().unwrap();
    assert_eq!(owner, &vec![ValueFacet { value: "Kari".into(), count: 2 }, ValueFacet { value: "Ola".into(), count: 1 }]);
}

// ---------- files: scope and cache

fn tmp() -> PathBuf {
    let d = std::env::temp_dir().join(format!("burrow-search-{}", crate::auth::random_hex(6)));
    for dir in ["Work/Proj", "Home", ".burrow"] {
        fs::create_dir_all(d.join(dir)).unwrap();
    }
    d.canonicalize().unwrap()
}

fn share(path: &str, is_dir: bool) -> Share {
    Share { token: "t".into(), path: path.into(), is_dir, perm: Perm::Read, expires_at: None, password: None, created_at: 0, name: None, items: Vec::new(), by: None, claimed: None, to_remote: None, to_account: None, taken: None, invite: false }
}

#[test]
fn scope_rules() {
    let d = tmp();
    fs::write(d.join("Work/Proj/a.md"), "secret word").unwrap();
    fs::write(d.join("Work/b.md"), "secret word").unwrap();
    fs::write(d.join("Home/c.md"), "secret word").unwrap();
    fs::write(d.join("Home/c.txt"), "secret word").unwrap();
    fs::write(d.join(".burrow/x.md"), "secret word").unwrap();
    let st = crate::test_state(&d);
    let p = |scope: &Scope, q: &str| search(&st, scope, q, 50).unwrap().results.into_iter().map(|h| h.path).collect::<Vec<_>>();
    let mut all = p(&Scope::owner(), "secret");
    all.sort();
    assert_eq!(all, ["Home/c.md", "Work/Proj/a.md", "Work/b.md"]);
    // Folder share: only inside, paths relative, the folder name isn't searchable.
    let folder = Scope::for_share(&share("Work", true));
    let mut v = p(&folder, "secret");
    v.sort();
    assert_eq!(v, ["Proj/a.md", "b.md"]);
    assert!(p(&folder, "work").is_empty());
    assert_eq!(p(&folder, "in:proj"), ["Proj/a.md"]);
    // Page share: only that note.
    let page = Scope::for_share(&share("Home/c.md", false));
    assert_eq!(p(&page, "secret"), ["c.md"]);
    assert!(p(&page, "home").is_empty());
    let f = facets(&st.search_cache.docs(scope_files(&st.root, &page).unwrap()));
    assert!(f.tags.is_empty() && f.props.is_empty());
    // A shared non-markdown file searches nothing.
    assert!(p(&Scope::for_share(&share("Home/c.txt", false)), "secret").is_empty());
    let r = search(&st, &Scope::owner(), "", 50).unwrap();
    assert_eq!((r.total, r.truncated), (0, false));
    let _ = fs::remove_dir_all(&d);
}

#[test]
fn cache_invalidation() {
    let d = tmp();
    let f = d.join("Home/n.md");
    fs::write(&f, "first version").unwrap();
    let st = crate::test_state(&d);
    let hits = |q: &str| search(&st, &Scope::owner(), q, 50).unwrap().total;
    assert_eq!(hits("first"), 1);
    assert_eq!(st.search_cache.len(), 1);
    let a = st.search_cache.get(&f).unwrap();
    assert!(Arc::ptr_eq(&a, &st.search_cache.get(&f).unwrap()), "warm hit reuses the entry");
    // Same size, new content: an atomic write (new inode) or a new mtime invalidates.
    notes::atomic_write(&f, b"other version").unwrap();
    assert_eq!(hits("first"), 0);
    assert_eq!(hits("other"), 1);
    fs::write(&f, "third version, longer").unwrap();
    assert_eq!(hits("third"), 1);
    assert_eq!(st.search_cache.len(), 1);
    // Deleted files drop out of results.
    fs::remove_file(&f).unwrap();
    assert_eq!(hits("third"), 0);
    let _ = fs::remove_dir_all(&d);
}

#[test]
fn inline_markup_is_stripped() {
    assert_eq!(strip_inline("**bold** and __strong__ and *em* and _em_"), "bold and strong and em and em");
    assert_eq!(strip_inline("snake_case_name, 2*3*4 and a * b"), "snake_case_name, 2*3*4 and a * b");
    assert_eq!(strip_inline("run `cargo **test**` ~~old~~ ==hi=="), "run cargo **test** old hi");
    assert_eq!(strip_inline("see [the docs](https://x.com/a_b_c) and ![logo](i.png)"), "see the docs and logo");
    assert_eq!(strip_inline("***both*** [not a link] (x) a == b"), "both [not a link] (x) a == b");
    assert_eq!(clean_line("- [ ] read **[Guide](http://g)** _today_"), ("read Guide today".into(), false));
    // Ranges are on the cleaned text; the source still matches.
    let text = "Some **bold claim** and [docs](https://example.com/page)";
    let h = &find(&[("n.md", text, 0)], r#""bold claim""#)[0];
    assert_eq!(h.matches[0].text, "Some bold claim and docs");
    assert_eq!(h.matches[0].ranges, vec![[5, 15]]);
    assert_eq!(find(&[("n.md", text, 0)], "example.com").len(), 1);
    assert_eq!(find(&[("n.md", text, 0)], r#""**bold""#).len(), 1);
    // Fenced code stays verbatim.
    let d = build("```\nlet x = **y**;\n```\n", 0);
    assert_eq!(d.lines[1].text, "let x = **y**;");
}

#[test]
fn whole_words_beat_substrings() {
    assert_eq!(quality("the plan", "the"), Some(1.0));
    assert_eq!(quality("theory", "the"), Some(0.7));
    assert_eq!(quality("other them", "the"), Some(0.7));
    assert_eq!(quality("bother", "the"), Some(0.4));
    assert_eq!(quality("x", "the"), None);
    // More inside-word hits lose to fewer whole-word hits.
    let notes = [
        ("inside.md", "other\nbother\nmother\nanother\nsmother", 0),
        ("whole.md", "the end\nof the road", 0),
    ];
    assert_eq!(paths(&find(&notes, "the")), ["whole.md", "inside.md"]);
    // Titles: whole word, then word start, then inside a word.
    let notes = [("Other.md", "x", 0), ("Theory.md", "x", 0), ("The plan.md", "x", 0)];
    assert_eq!(paths(&find(&notes, "the")), ["The plan.md", "Theory.md", "Other.md"]);
    // Shown lines prefer whole-word hits, displayed in body order.
    let h = &find(&[("n.md", "other\nbother\nthe one\nmother\nand the two\nthemes", 0)], "the")[0];
    let lines: Vec<u32> = h.matches.iter().map(|m| m.line).collect();
    assert_eq!((lines, h.count), (vec![3, 5, 6], 6));
}
