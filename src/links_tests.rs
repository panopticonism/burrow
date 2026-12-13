use super::*;

/// Vault with `files` (dirs inferred from paths); returns (old, new) sets for the move.
fn sets(files: &[&str], from: &str, to: &str) -> (Files, Files) {
    let mut all: Vec<(String, bool)> = Vec::new();
    for f in files {
        let mut acc = String::new();
        for seg in f.split('/').collect::<Vec<_>>().split_last().unwrap().1 {
            acc = notes::join(&acc, seg);
            if !all.iter().any(|(p, _)| *p == acc) {
                all.push((acc.clone(), true));
            }
        }
        all.push((f.to_string(), false));
    }
    let old = Files::from_paths(all.iter().map(|(p, d)| (p.as_str(), *d)));
    let moved: Vec<(String, bool)> = all.iter().map(|(p, d)| (remap(p, from, to).unwrap_or_else(|| p.clone()), *d)).collect();
    let new = Files::from_paths(moved.iter().map(|(p, d)| (p.as_str(), *d)));
    (old, new)
}

/// Rewrite `text` (note at `note` before the move) for a move in a vault of `files`.
fn rw(files: &[&str], from: &str, to: &str, note: &str, text: &str) -> String {
    let (old, new) = sets(files, from, to);
    let mv = Move { from, to };
    let new_note = mv.map(note);
    rewrite_note(text, note, &new_note, &mv, &old, &new).unwrap_or_else(|| text.to_string())
}

#[test]
fn base_folder_filters_follow_moves() {
    let t = "filters:\n  and:\n    - file.inFolder(\"Work/Projects\")\n    - file.inFolder('Work/Projects/Old') || file.inFolder(\"Other\")\n";
    assert_eq!(
        rewrite_base_folders(t, "Work", "Jobs").unwrap(),
        "filters:\n  and:\n    - file.inFolder(\"Jobs/Projects\")\n    - file.inFolder('Jobs/Projects/Old') || file.inFolder(\"Other\")\n"
    );
    assert_eq!(rewrite_base_folders(t, "Work/Projects", "Work/Clients").unwrap().matches("Work/Clients").count(), 2);
    assert_eq!(rewrite_base_folders(t, "Work/Proj", "X"), None); // whole segments only
    assert_eq!(rewrite_base_folders("file.inFolder(", "a", "b"), None);
}

#[test]
fn js_ports() {
    assert_eq!(rel_href("a/b.md", "a/c.md"), "c.md");
    assert_eq!(rel_href("a/b.md", "x/My note.md"), "../x/My%20note.md");
    assert_eq!(rel_href("b.md", "a/é (1).md"), "a/%C3%A9%20(1).md");
    assert_eq!(rel_href("a/b/c.md", "a/d.md"), "../d.md");
    assert_eq!(rel_href("a/b.md", "a"), "../a");
    assert_eq!(resolve_href("a/b.md", "../x/My%20note.md#h"), Some("x/My note.md".into()));
    assert_eq!(resolve_href("a/b.md", "../../x.md"), None);
    assert_eq!(resolve_href("a/b.md", "https://x"), None);
    assert_eq!(resolve_href("a/b.md", "%E0%A4%A.md"), Some("a/%E0%A4%A.md".into()));
    assert_eq!(dec_component("%zz"), None);
}

#[test]
fn moved_note_rerelativises_its_links() {
    let files = ["A/n.md", "A/sib.md", "top.md", "A/img/p.png"];
    let t = "[s](sib.md) [t](../top.md \"T\") ![i](img/p.png) [w](https://x.y) [h](#x)\n";
    let out = rw(&files, "A/n.md", "B/C/n.md", "A/n.md", t);
    assert_eq!(out, "[s](../../A/sib.md) [t](../../top.md \"T\") ![i](../../A/img/p.png) [w](https://x.y) [h](#x)\n");
    // A rename within the same folder changes nothing.
    assert_eq!(rw(&files, "A/n.md", "A/m.md", "A/n.md", t), t);
}

#[test]
fn renamed_target_with_space_and_fragment() {
    let files = ["A/My note.md", "B/x.md"];
    let t = "see [it](../A/My%20note.md#Some%20head) and <../A/My%20note.md> and [b](<../A/My note.md?q=1>)";
    let out = rw(&files, "A/My note.md", "A/Your note.md", "B/x.md", t);
    assert_eq!(out, "see [it](../A/Your%20note.md#Some%20head) and <../A/My%20note.md> and [b](<../A/Your%20note.md?q=1>)");
}

#[test]
fn folder_move_inside_and_outside() {
    let files = ["P/a.md", "P/b.md", "P/sub/c.md", "out.md", "Q/keep.md"];
    let mv = ("P", "Z/P2");
    let a = "[b](b.md) [c](sub/c.md) [o](../out.md) [[P/b]] [[b]]";
    assert_eq!(rw(&files, mv.0, mv.1, "P/a.md", a), "[b](b.md) [c](sub/c.md) [o](../../out.md) [[Z/P2/b]] [[b]]");
    let o = "[a](P/a.md) [c](P/sub/c.md) [k](Q/keep.md) [[sub/c]]";
    assert_eq!(rw(&files, mv.0, mv.1, "out.md", o), "[a](Z/P2/a.md) [c](Z/P2/sub/c.md) [k](Q/keep.md) [[sub/c]]");
}

#[test]
fn wikilink_bare_unique_and_ambiguous() {
    let files = ["A/Topic.md", "B/Other.md", "C/Topic2.md", "n.md"];
    let t = "[[Topic]] [[Topic|alias]] [[Topic#Head|al]] ![[Topic]] [[Missing]] [[#local]]";
    // Rename to a unique name.
    assert_eq!(
        rw(&files, "A/Topic.md", "A/Subject.md", "n.md", t),
        "[[Subject]] [[Subject|alias]] [[Subject#Head|al]] ![[Subject]] [[Missing]] [[#local]]"
    );
    // Rename to a name that already exists elsewhere (deeper path wins otherwise).
    let files = ["X/Y/Topic.md", "Other.md", "n.md"];
    let out = rw(&files, "X/Y/Topic.md", "X/Y/Other.md", "n.md", "[[Topic]] [[Other]]");
    assert_eq!(out, "[[Y/Other]] [[Other]]");
    // Moving a note to another folder keeps bare links bare.
    let files = ["A/Topic.md", "n.md"];
    assert_eq!(rw(&files, "A/Topic.md", "B/Topic.md", "n.md", "[[Topic]]"), "[[Topic]]");
}

#[test]
fn collateral_ambiguity_is_fixed() {
    // A move that would steal a bare link from an unmoved note re-points it.
    let files = ["deep/er/Name.md", "elsewhere/x.md", "n.md"];
    let out = rw(&files, "elsewhere/x.md", "Name.md", "n.md", "[[Name]] [[x]]");
    assert_eq!(out, "[[er/Name]] [[Name]]");
}

#[test]
fn wikilink_path_form_alias_heading_embed() {
    let files = ["Notes/Deep/Page.md", "att/pic.png", "Second brain.base", "n.md"];
    let t = "[[Notes/Deep/Page#H|Al]] [[Deep/Page]] ![[pic.png]] ![[att/pic.png|300]] [[Second brain.base]]";
    let out = rw(&files, "Notes/Deep/Page.md", "Archive/Page2.md", "n.md", t);
    assert_eq!(out, "[[Archive/Page2#H|Al]] [[Archive/Page2]] ![[pic.png]] ![[att/pic.png|300]] [[Second brain.base]]");
    let out = rw(&files, "att/pic.png", "media/photo.png", "n.md", t);
    assert_eq!(out, "[[Notes/Deep/Page#H|Al]] [[Deep/Page]] ![[photo.png]] ![[media/photo.png|300]] [[Second brain.base]]");
    // Table-escaped alias pipe.
    let out = rw(&files, "att/pic.png", "media/photo.png", "n.md", "| ![[pic.png\\|200]] |");
    assert_eq!(out, "| ![[photo.png\\|200]] |");
}

#[test]
fn front_matter_wikilinks() {
    let files = ["Second brain.base", "n.md"];
    let t = "---\nbase: \"[[Second brain.base]]\"\nrel: \"[x](Second%20brain.base)\"\n---\n\nbody\n";
    let out = rw(&files, "Second brain.base", "bases/Brain.base", "n.md", t);
    assert_eq!(out, "---\nbase: \"[[Brain.base]]\"\nrel: \"[x](bases/Brain.base)\"\n---\n\nbody\n");
}

#[test]
fn code_is_untouched() {
    let files = ["a.md", "n.md"];
    let t = "```\n[[a]] [x](a.md)\n```\n\n~~~~md\n[[a]]\n~~~~\n  ```js\n  [[a]]\n  ```\n> ```\n> [[a]]\n> ```\nuse `[[a]]` or ``[x](a.md)`` but [[a]] and [x](a.md)\n";
    let out = rw(&files, "a.md", "b.md", "n.md", t);
    let want = t.replacen("but [[a]] and [x](a.md)", "but [[b]] and [x](b.md)", 1);
    assert_eq!(out, want);
    // A lone backtick doesn't swallow the rest.
    assert_eq!(rw(&files, "a.md", "b.md", "n.md", "a ` b [[a]]"), "a ` b [[b]]");
}

#[test]
fn reference_definitions() {
    let files = ["docs/a b.md", "n.md"];
    let t = "See [the doc][d].\n\n[d]: docs/a%20b.md \"Title\"\n  [e]: <docs/a b.md#x>\n[^1]: docs/a%20b.md is a footnote\n";
    let out = rw(&files, "docs", "guides", "n.md", t);
    assert_eq!(out, "See [the doc][d].\n\n[d]: guides/a%20b.md \"Title\"\n  [e]: <guides/a%20b.md#x>\n[^1]: docs/a%20b.md is a footnote\n");
}

#[test]
fn case_only_rename() {
    let files = ["Note.md", "n.md"];
    let t = "[[Note]] [x](Note.md) [[Note|k]]";
    assert_eq!(rw(&files, "Note.md", "note.md", "n.md", t), "[[note]] [x](note.md) [[note|k]]");
}

#[test]
fn extensionless_and_escaped_hrefs() {
    let files = ["a(1).md", "n.md"];
    assert_eq!(rw(&files, "a(1).md", "b(.md", "n.md", "[x](a(1)) [y](a\\(1\\).md)"), "[x](b%28) [y](b%28.md)");
}

#[test]
fn idempotent() {
    let files = ["A/x.md", "A/y.md", "B/z.md", "pic.png"];
    let t = "[[x]] [[A/y]] [l](../A/x.md) ![[pic.png]]";
    let once = rw(&files, "A", "C/D", "B/z.md", t);
    assert_eq!(once, "[[x]] [[C/D/y]] [l](../C/D/x.md) ![[pic.png]]");
    // Rewriting the result for the same move again changes nothing.
    assert_eq!(rw(&files, "A", "C/D", "B/z.md", &once), once);
    // A path form that still resolves to the moved file is left as written.
    assert_eq!(rw(&files, "A", "C/A", "B/z.md", t), "[[x]] [[A/y]] [l](../C/A/x.md) ![[pic.png]]");
}

#[test]
fn vault_end_to_end() {
    let d = std::env::temp_dir().join(format!("burrow-links-{}", crate::auth::random_hex(6)));
    fs::create_dir_all(d.join("A")).unwrap();
    fs::create_dir_all(d.join(".obsidian")).unwrap();
    let d = d.canonicalize().unwrap();
    fs::write(d.join("A/t.md"), "x").unwrap();
    fs::write(d.join("n.md"), "[[t]] [a](A/t.md)\n").unwrap();
    fs::write(d.join("plain.md"), "nothing").unwrap();
    fs::write(d.join(".obsidian/hidden.md"), "[a](../A/t.md)").unwrap();
    fs::rename(d.join("A/t.md"), d.join("A/u.md")).unwrap();
    let up = after_move(&d, "A/t.md", "A/u.md", &[]);
    assert_eq!(up, ["n.md"]);
    assert_eq!(fs::read_to_string(d.join("n.md")).unwrap(), "[[u]] [a](A/u.md)\n");
    assert_eq!(fs::read_to_string(d.join(".obsidian/hidden.md")).unwrap(), "[a](../A/t.md)");
    assert!(after_move(&d, "A/t.md", "A/u.md", &[]).is_empty());
    let _ = fs::remove_dir_all(&d);
}

fn files_of(paths: &[&str]) -> Files {
    sets(paths, "\u{0}", "\u{0}").0
}

fn short(r: &[Ref]) -> Vec<(bool, &str, Target)> {
    r.iter().map(|r| (r.wiki, r.raw.as_str(), r.target.clone())).collect()
}

#[test]
fn refs_extraction() {
    use Target::*;
    let f = files_of(&["A/n.md", "A/pic.png", "att/My pic.png", "att/doc.pdf", "Topic.md", "X.base", "B/Other.md", "up.png"]);
    let t = "# t\n![[pic.png|300]] and ![[pic.png]] again [[Topic#Head|alias]] [[Topic]]\n\
             ![[X.base]] [[B/Other|o]] ![[nope.png]] [[ Gone ]]\n\
             ![a](../att/My%20pic.png \"title\") [d](<../att/doc.pdf#page=2>) [u](../up.png?x=1)\n\
             [web](https://x.y/a.png) [h](#local) [abs](/A/pic.png) [[#Self]] ![e](miss.png)\n\
             [esc](pic\\(1\\).png) [n](../Topic.md) [ne](../Topic)\n\
             ```\n![[up.png]] [c](code.png)\n```\nuse `![[up.png]]` here\n\n[r]: ../att/doc.pdf \"T\"\n";
    let r = refs(t, "A/n.md", &f);
    assert_eq!(
        short(&r),
        vec![
            (true, "pic.png", File("A/pic.png".into())),
            (true, "Topic", Note("Topic.md".into())),
            (true, "X.base", File("X.base".into())),
            (true, "B/Other", Note("B/Other.md".into())),
            (true, "nope.png", Missing),
            (true, "Gone", Missing),
            (false, "../att/My%20pic.png", File("att/My pic.png".into())),
            (false, "../att/doc.pdf", File("att/doc.pdf".into())),
            (false, "../up.png", File("up.png".into())),
            (false, "miss.png", Missing),
            (false, "pic(1).png", Missing),
            (false, "../Topic.md", Note("Topic.md".into())),
            (false, "../Topic", Note("Topic.md".into())),
        ]
    );
    // Nothing from code blocks or code spans, nothing external.
    assert!(!r.iter().any(|x| x.raw.contains("code") || x.raw.contains("http")));
    // Relative paths with `..` above the root are missing, not skipped.
    assert_eq!(short(&refs("![x](../../../a.png)", "A/n.md", &f)), vec![(false, "../../../a.png", Missing)]);
    // Table-escaped alias pipe.
    assert_eq!(short(&refs("| ![[pic.png\\|200]] |", "A/n.md", &f)), vec![(true, "pic.png", File("A/pic.png".into()))]);
    assert!(refs("no links", "A/n.md", &f).is_empty());
}

#[test]
fn refs_resolution_priority() {
    use Target::*;
    let f = files_of(&["pic.png", "a/pic.png", "a/b/pic.png", "z/Note.md", "Note.base", "q/Note.md", "r/s/Note.md", "Dup.md", "Dup.png"]);
    let w = |t: &str| f.resolve_ref("n.md", true, t);
    // Exact path, then shortest suffix match.
    assert_eq!(w("a/b/pic.png"), File("a/b/pic.png".into()));
    assert_eq!(w("b/pic.png"), File("a/b/pic.png".into()));
    assert_eq!(w("pic.png"), File("pic.png".into()));
    assert_eq!(w("PIC.png"), File("pic.png".into()));
    // Ambiguous basename: fewest segments, then alphabetical.
    assert_eq!(w("Note"), Note("q/Note.md".into()));
    assert_eq!(w("s/Note"), Note("r/s/Note.md".into()));
    // Notes win over files only when the extension is implied.
    assert_eq!(w("Dup"), Note("Dup.md".into()));
    assert_eq!(w("Dup.png"), File("Dup.png".into()));
    assert_eq!(w("Note.base"), File("Note.base".into()));
    // Hrefs are relative to the note, case-sensitive, extension optional for notes only.
    assert_eq!(f.resolve_ref("a/n.md", false, "pic.png"), File("a/pic.png".into()));
    assert_eq!(f.resolve_ref("a/n.md", false, "b/pic.png"), File("a/b/pic.png".into()));
    assert_eq!(f.resolve_ref("a/n.md", false, "../z/Note"), Note("z/Note.md".into()));
    assert_eq!(f.resolve_ref("a/n.md", false, "PIC.png"), Missing);
    assert_eq!(f.resolve_ref("a/n.md", false, "b"), Missing);
}

const SIBS: [&str; 8] = [
    "Projects/A/Resources.base",
    "Projects/B/Resources.base",
    "Projects/C/Resources.base",
    "Projects/A/a.md",
    "Projects/B/b.md",
    "Projects/B/sub/deep.md",
    "Projects/C/c.md",
    "n.md",
];

#[test]
fn same_named_bases_resolve_from_the_source_note() {
    use Target::*;
    let f = files_of(&SIBS);
    let w = |src: &str, t: &str| f.resolve_ref(src, true, t);
    assert_eq!(w("Projects/A/a.md", "Resources.base"), File("Projects/A/Resources.base".into()));
    assert_eq!(w("Projects/B/b.md", "Resources.base"), File("Projects/B/Resources.base".into()));
    assert_eq!(w("Projects/B/sub/deep.md", "resources.BASE"), File("Projects/B/Resources.base".into()));
    assert_eq!(w("Projects/C/c.md", "Resources.base"), File("Projects/C/Resources.base".into()));
    // No shared folder: shortest, then alphabetical.
    assert_eq!(w("n.md", "Resources.base"), File("Projects/A/Resources.base".into()));
    // An explicit path or folder suffix still wins over nearness.
    assert_eq!(w("Projects/A/a.md", "Projects/C/Resources.base"), File("Projects/C/Resources.base".into()));
    assert_eq!(w("Projects/A/a.md", "B/Resources.base"), File("Projects/B/Resources.base".into()));
    // refs() uses the note as the source.
    let r = refs("![[Resources.base]] ![[Resources.base#Table]]", "Projects/C/c.md", &f);
    assert_eq!(short(&r), vec![(true, "Resources.base", File("Projects/C/Resources.base".into()))]);
    // Notes too: the nearest wins over the shorter path.
    let f = files_of(&["V/Topic.md", "W/X/Topic.md", "W/X/Y/n.md", "Top.md", "W/Top.md"]);
    assert_eq!(f.resolve_ref("W/X/Y/n.md", true, "Topic"), Note("W/X/Topic.md".into()));
    assert_eq!(f.resolve_ref("n.md", true, "Topic"), Note("V/Topic.md".into()));
    // An exact vault path beats a nearer suffix match.
    assert_eq!(f.resolve_ref("W/X/Y/n.md", true, "Top"), Note("Top.md".into()));
}

#[test]
fn same_named_bases_rewrite_per_note() {
    let e = "![[Resources.base#Cards]]";
    // Renaming B's base touches only the notes that pointed at it.
    let (from, to) = ("Projects/B/Resources.base", "Projects/B/Links.base");
    assert_eq!(rw(&SIBS, from, to, "Projects/B/b.md", e), "![[Links.base#Cards]]");
    assert_eq!(rw(&SIBS, from, to, "Projects/B/sub/deep.md", e), "![[Links.base#Cards]]");
    assert_eq!(rw(&SIBS, from, to, "Projects/A/a.md", e), e);
    assert_eq!(rw(&SIBS, from, to, "Projects/C/c.md", e), e);
    assert_eq!(rw(&SIBS, from, to, "n.md", e), e);
    // Moving B's base away: from b.md a bare link would now pick A's, so it gains a folder.
    let (from, to) = ("Projects/B/Resources.base", "Shared/Resources.base");
    assert_eq!(rw(&SIBS, from, to, "Projects/B/b.md", e), "![[Shared/Resources.base#Cards]]");
    assert_eq!(rw(&SIBS, from, to, "Projects/A/a.md", e), e);
    // Moving a note next to another same-named base keeps it on its old target.
    let (from, to) = ("Projects/B/b.md", "Projects/C/b.md");
    assert_eq!(rw(&SIBS, from, to, "Projects/B/b.md", e), "![[B/Resources.base#Cards]]");
    // And moving it back makes the bare form enough again.
    let files = ["Projects/A/Resources.base", "Projects/B/Resources.base", "Projects/C/b.md"];
    assert_eq!(rw(&files, "Projects/C/b.md", "Projects/B/b.md", "Projects/C/b.md", "![[B/Resources.base]]"), "![[B/Resources.base]]");
    // Renaming A's base doesn't steal C's link even though C's note sorts after A.
    let (from, to) = ("Projects/A/Resources.base", "Projects/A/Old.base");
    assert_eq!(rw(&SIBS, from, to, "Projects/C/c.md", e), e);
    assert_eq!(rw(&SIBS, from, to, "n.md", e), "![[Old.base#Cards]]");
}

#[test]
fn heading_links_follow_a_rename() {
    let files = Files::from_paths([("Projects", true), ("Projects/Plan.md", false), ("Other.md", false)]);
    let t = "See [[Plan#Who to call]] and ![[Projects/Plan#Goals#who  TO call|them]].\n| [[Plan#Who to call\\|x]] |\n[[Other#Who to call]] [[Plan#^contact]] [[Plan#Who to call later]] `[[Plan#Who to call]]`\n";
    let out = rewrite_heading_links(t, "Notes.md", "Projects/Plan.md", "Who to call", "Contacts", &files).unwrap();
    assert_eq!(out, "See [[Plan#Contacts]] and ![[Projects/Plan#Goals#Contacts|them]].\n| [[Plan#Contacts\\|x]] |\n[[Other#Who to call]] [[Plan#^contact]] [[Plan#Who to call later]] `[[Plan#Who to call]]`\n");
    assert_eq!(rewrite_heading_links("[[Plan#Else]]", "Notes.md", "Projects/Plan.md", "Who to call", "X", &files), None);
}
