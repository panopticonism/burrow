use super::*;

/// The old scope-wide view of a legacy scope, to keep the original assertions.
trait Old {
    fn can_edit(&self) -> bool;
    fn can_manage(&self) -> bool;
    fn file(&self) -> bool;
    fn is_page(&self) -> bool;
    fn page_can_fetch(&self, real: &str) -> bool;
}
impl Old for Scope {
    fn can_edit(&self) -> bool {
        self.any_edit()
    }
    fn can_manage(&self) -> bool {
        self.any_manage()
    }
    fn file(&self) -> bool {
        self.legacy_file()
    }
    fn is_page(&self) -> bool {
        self.legacy_page().is_some()
    }
    fn page_can_fetch(&self, real: &str) -> bool {
        self.legacy_page().is_some_and(|p| p.page_can_fetch(real))
    }
}

fn share(path: &str, is_dir: bool, perm: Perm) -> Share {
    Share {
        token: format!("t-{path}"),
        path: path.into(),
        is_dir,
        perm,
        expires_at: None,
        password: None,
        created_at: 0,
        name: None,
        items: Vec::new(),
        by: None,
        claimed: None, to_remote: None, to_account: None,
        taken: None,
        invite: false,
    }
}

#[test]
fn owner_scope_is_identity() {
    let s = Scope::owner();
    assert_eq!(s.to_real("a/b.md").unwrap(), "a/b.md");
    assert_eq!(s.to_real("").unwrap(), "");
    assert_eq!(s.to_client("a/b.md").unwrap(), "a/b.md");
    assert!(s.to_real("../etc/passwd").is_err());
    assert!(s.to_real(".burrow/shares.json").is_err());
}

#[test]
fn dir_share_scoping() {
    let s = Scope::for_share(&share("Work/Proj", true, Perm::Edit));
    assert!(s.can_edit() && s.can_manage() && !s.file());
    assert_eq!(s.to_real("").unwrap(), "Work/Proj");
    assert_eq!(s.to_real("x/y.md").unwrap(), "Work/Proj/x/y.md");
    assert_eq!(s.to_real("/x/y.md/").unwrap(), "Work/Proj/x/y.md");
    assert!(s.to_real("../secret.md").is_err());
    assert!(s.to_real("x/../../secret.md").is_err());
    assert!(s.to_real(".burrow/password").is_err());
    assert_eq!(s.to_client("Work/Proj/x/y.md").unwrap(), "x/y.md");
    assert_eq!(s.to_client("Work/Proj").unwrap(), "");
    assert_eq!(s.to_client("Work/Project/z.md"), None);
    assert_eq!(s.to_client("Other/z.md"), None);
    // Round trip
    for c in ["a.md", "deep/er/b.md", ""] {
        assert_eq!(s.to_client(&s.to_real(c).unwrap()).unwrap(), c);
    }
}

#[test]
fn root_dir_share_read() {
    let s = Scope::for_share(&share("", true, Perm::Read));
    assert!(!s.can_edit() && !s.can_manage());
    assert_eq!(s.to_real("a.md").unwrap(), "a.md");
    assert_eq!(s.to_client("a.md").unwrap(), "a.md");
}

#[test]
fn file_share_scoping() {
    let s = Scope::for_share(&share("Work/plan.md", false, Perm::Edit));
    assert!(s.file() && s.can_edit() && !s.can_manage());
    assert_eq!(s.to_real("plan.md").unwrap(), "Work/plan.md");
    assert_eq!(s.to_real("").unwrap(), "Work/plan.md");
    assert!(s.to_real("other.md").is_err());
    assert!(s.to_real("Work/plan.md").is_err());
    assert!(s.to_real("../plan.md").is_err());
    assert_eq!(s.to_client("Work/plan.md").unwrap(), "plan.md");
    assert_eq!(s.to_client("Work/other.md"), None);
}

#[test]
fn file_access_dir_share() {
    let s = Scope::for_share(&share("Vault/Shared", true, Perm::Read));
    assert_eq!(s.token.as_deref(), Some("t-Vault/Shared"));
    assert_eq!(s.to_real("img/pic.png").unwrap(), "Vault/Shared/img/pic.png");
    assert_eq!(s.to_real("Books.base").unwrap(), "Vault/Shared/Books.base");
    for bad in ["../x.png", "img/../../x.png", ".obsidian/app.json", "a/.hidden.png", "a\\b.png"] {
        assert!(s.to_real(bad).is_err(), "{bad:?}");
    }
    assert!(!s.is_page() && !s.page_can_fetch("Vault/Shared/img/pic.png"));
    assert_eq!(Scope::owner().to_real("Private/big.bin").unwrap(), "Private/big.bin");
    assert_eq!(Scope::owner().token, None);
}

#[test]
fn file_access_page_share() {
    let s = Scope::for_share(&share("Work/Proj/plan.md", false, Perm::Read));
    assert!(s.is_page());
    // By path, only the note itself: the folder subtree is no longer exposed.
    assert_eq!(s.to_real("plan.md").unwrap(), "Work/Proj/plan.md");
    assert_eq!(s.to_real("").unwrap(), "Work/Proj/plan.md");
    for bad in ["pic.png", "assets/a/pic.png", "other.md", "../x.png", "Work/Proj/pic.png", ".hidden.png"] {
        assert!(s.to_real(bad).is_err(), "{bad:?}");
    }
    // Referenced files may live anywhere for a read-only page share…
    assert!(s.page_can_fetch("attachments/pic.png") && s.page_can_fetch("Work/Proj/a/pic.png"));
    // …but an edit page share stays inside the note's folder.
    let e = Scope::for_share(&share("Work/Proj/plan.md", false, Perm::Edit));
    assert!(e.page_can_fetch("Work/Proj/a/pic.png"));
    assert!(!e.page_can_fetch("attachments/pic.png") && !e.page_can_fetch("Work/Projx/p.png"));
}

#[test]
fn plain_file_share() {
    let s = Scope::for_share(&share("media/clip.pdf", false, Perm::Edit));
    assert!(s.file() && !s.is_page() && !s.can_edit() && !s.can_manage());
    assert_eq!(s.to_real("clip.pdf").unwrap(), "media/clip.pdf");
    assert_eq!(s.to_real("").unwrap(), "media/clip.pdf");
    assert!(s.to_real("other.pdf").is_err() && s.to_real("media/clip.pdf").is_err());
    assert!(!s.page_can_fetch("media/clip.pdf"));
    let mut v = vec![share("media/clip.pdf", false, Perm::Read)];
    assert!(rewrite_moved(&mut v, "media", "m2"));
    assert_eq!(v[0].path, "m2/clip.pdf");
    assert!(drop_under(&mut v, "m2/clip.pdf") && v.is_empty());
}

#[test]
fn rewrite_on_move() {
    let mut v = vec![
        share("a", true, Perm::Read),
        share("a/b.md", false, Perm::Read),
        share("a/sub", true, Perm::Edit),
        share("ab.md", false, Perm::Read),
        share("", true, Perm::Read),
    ];
    assert!(rewrite_moved(&mut v, "a", "x/y"));
    let paths: Vec<_> = v.iter().map(|s| s.path.as_str()).collect();
    assert_eq!(paths, ["x/y", "x/y/b.md", "x/y/sub", "ab.md", ""]);
    assert!(!rewrite_moved(&mut v, "nope", "z"));
    assert!(rewrite_moved(&mut v, "x/y/b.md", "c.md"));
    assert_eq!(v[1].path, "c.md");
    // Case-only rename
    assert!(rewrite_moved(&mut v, "ab.md", "AB.md"));
    assert_eq!(v[3].path, "AB.md");
}

#[test]
fn drop_on_delete() {
    let mut v = vec![
        share("a", true, Perm::Read),
        share("a/b.md", false, Perm::Read),
        share("ab.md", false, Perm::Read),
        share("", true, Perm::Read),
    ];
    assert!(drop_under(&mut v, "a"));
    let paths: Vec<_> = v.iter().map(|s| s.path.as_str()).collect();
    assert_eq!(paths, ["ab.md", ""]);
    assert!(!drop_under(&mut v, "zzz"));
    assert!(!drop_under(&mut v, ""));
}

#[test]
fn expiry() {
    let mut s = share("a", true, Perm::Read);
    assert!(!s.expired(100));
    s.expires_at = Some(100);
    assert!(s.expired(100));
    assert!(!s.expired(99));
}

#[test]
fn share_out_hides_hash() {
    let mut s = share("a", true, Perm::Read);
    s.password = Some(SharePw { salt: "s".into(), hash: "h".into() });
    let j = serde_json::to_string(&s.out()).unwrap();
    assert!(j.contains("\"has_password\":true"));
    assert!(!j.contains("\"hash\""));
    assert!(!j.contains("salt"));
}

fn person(items: &[(&str, bool, Perm)]) -> Share {
    Share {
        token: "person-token".into(),
        path: String::new(),
        is_dir: false,
        perm: Perm::Read,
        expires_at: None,
        password: None,
        created_at: 0,
        name: Some("Maja".into()),
        items: items.iter().map(|&(p, d, perm)| Item { path: p.into(), is_dir: d, perm, since: None }).collect(),
        by: None,
        claimed: None, to_remote: None, to_account: None,
        taken: None,
        invite: false,
    }
}

#[test]
fn labels_and_clashes() {
    let s = person(&[
        ("A/Recipes", true, Perm::Read),
        ("B/Recipes", true, Perm::Read),
        ("", true, Perm::Read),
        ("A/Plan.md", false, Perm::Read),
        ("B/Plan.md", false, Perm::Read),
        ("C/Recipes", true, Perm::Read),
        ("A/Recipes", true, Perm::Edit), // duplicate: first wins
        ("D/Recipes (2)", true, Perm::Read),
        ("E/.x", false, Perm::Read),
        ("F/.x", false, Perm::Read),
    ]);
    let l: Vec<_> = labeled(&s.items).into_iter().map(|(_, l)| l).collect();
    assert_eq!(l, ["Recipes", "Recipes (2)", "Notes", "Plan.md", "Plan (2).md", "Recipes (3)", "Recipes (2) (2)", ".x", ".x (2)"]);
    let sc = Scope::for_share(&s);
    assert_eq!(sc.roots.len(), 9);
    assert_eq!(sc.to_real("Recipes (2)/x.md").unwrap(), "B/Recipes/x.md");
    assert_eq!(sc.to_real("Plan (2).md").unwrap(), "B/Plan.md");
    assert_eq!(sc.to_real("Notes/Z/z.md").unwrap(), "Z/z.md");
    let out = s.out();
    assert_eq!(out.items.len(), 9);
    assert_eq!((out.path, out.name.as_deref()), (None, Some("Maja")));
}

#[test]
fn many_roots_and_nesting() {
    let s = person(&[
        ("Work", true, Perm::Edit),
        ("Work/Locked", true, Perm::Read),
        ("Home/plan.md", false, Perm::Edit),
        ("Home/read.md", false, Perm::Read),
        ("media/clip.pdf", false, Perm::Edit),
    ]);
    let sc = Scope::for_share(&s);
    assert!(sc.is_virtual() && !sc.is_owner() && sc.legacy().is_none() && !sc.legacy_file());
    assert_eq!(sc.label, "Maja");
    // Client → real.
    assert_eq!(sc.to_real("Work/a/b.md").unwrap(), "Work/a/b.md");
    assert_eq!(sc.to_real("Locked/x.md").unwrap(), "Work/Locked/x.md");
    assert_eq!(sc.to_real("plan.md").unwrap(), "Home/plan.md");
    assert_eq!(sc.to_real("clip.pdf").unwrap(), "media/clip.pdf");
    for bad in ["", "Home", "Home/plan.md", "plan.md/x", "../Work", "Work/../Home/read.md", "work/a.md", "Notes", "Locked/../../x.md", ".burrow/shares.json", "clip.pdf/.."] {
        assert!(sc.to_real(bad).is_err(), "{bad:?}");
    }
    // Real → client: the deepest item.
    assert_eq!(sc.to_client("Work/a.md").as_deref(), Some("Work/a.md"));
    assert_eq!(sc.to_client("Work").as_deref(), Some("Work"));
    assert_eq!(sc.to_client("Work/Locked/x.md").as_deref(), Some("Locked/x.md"));
    assert_eq!(sc.to_client("Home/plan.md").as_deref(), Some("plan.md"));
    for out in ["Home/other.md", "Home", "Workshop/a.md", "", "Private/x.md", "media"] {
        assert_eq!(sc.to_client(out), None, "{out:?}");
    }
    // Per-path perms: nested read wins inside the edit folder.
    assert!(sc.can_edit_at("Work/a.md") && !sc.can_edit_at("Work/Locked/x.md"));
    assert!(sc.can_edit_at("Home/plan.md") && !sc.can_edit_at("Home/read.md") && !sc.can_edit_at("media/clip.pdf"));
    assert!(!sc.can_edit_at("Private/x.md") && !sc.can_edit_at(""));
    assert!(sc.can_manage_at("Work/new.md") && sc.can_manage_at("Work/sub/new.md"));
    for no in ["Work", "Work/Locked", "Work/Locked/x.md", "Home/plan.md", "Home/new.md", "", "media/clip.pdf"] {
        assert!(!sc.can_manage_at(no), "{no:?}");
    }
    assert!(sc.same_root("Work/a.md", "Work/b/c.md") && !sc.same_root("Work/a.md", "Work/Locked/a.md") && !sc.same_root("Private/a", "Private/b"));
    assert!(sc.history_at("Work/a.md") && !sc.history_at("Work/Locked/x.md") && !sc.history_at("Home/plan.md"));
    // The virtual root is read-only.
    for top in ["x.md", "Work", "plan.md", "/New/"] {
        assert!(sc.at_virtual_root(top), "{top}");
    }
    assert!(!sc.at_virtual_root("Work/x.md") && !Scope::owner().at_virtual_root("x.md"));
    // Page rules per page item.
    let p = sc.page(Some("plan.md")).unwrap();
    assert!(p.page_can_fetch("Home/img/a.png") && !p.page_can_fetch("att/a.png"));
    let r = sc.page(Some("read.md")).unwrap();
    assert!(r.page_can_fetch("att/a.png"));
    assert_eq!(sc.page(None).unwrap_err().status, 400); // two pages: which?
    assert!(sc.page(Some("Work/a.md")).is_err() && sc.page(Some("clip.pdf")).is_err() && sc.page(Some("../Home/plan.md")).is_err());
    assert_eq!(sc.nested_in(0), ["Work/Locked"]);
    assert!(sc.nested_in(1).is_empty());
    // One page item: implied.
    let one = Scope::for_share(&person(&[("Home/plan.md", false, Perm::Read), ("Work", true, Perm::Read)]));
    assert_eq!(one.page(None).unwrap().real, "Home/plan.md");
    // The legacy views see nothing of a person share.
    assert!(sc.legacy_page().is_none());
}

#[test]
fn vault_root_item() {
    let sc = Scope::for_share(&person(&[("", true, Perm::Read), ("Work", true, Perm::Edit)]));
    assert_eq!(sc.to_real("Notes/a.md").unwrap(), "a.md");
    assert_eq!(sc.to_client("a.md").as_deref(), Some("Notes/a.md"));
    assert_eq!(sc.to_client("Work/a.md").as_deref(), Some("Work/a.md"));
    assert!(sc.can_edit_at("Work/a.md") && !sc.can_edit_at("a.md"));
    assert!(sc.to_real("Notes/.burrow/shares.json").is_err());
}

#[test]
fn person_items_follow_owner_moves_and_deletes() {
    let mut v = vec![
        person(&[("a", true, Perm::Read), ("a/b.md", false, Perm::Edit), ("ab.md", false, Perm::Read)]),
        share("a/sub", true, Perm::Edit),
    ];
    assert!(rewrite_moved(&mut v, "a", "x/y"));
    let p: Vec<_> = v[0].items.iter().map(|i| i.path.as_str()).collect();
    assert_eq!(p, ["x/y", "x/y/b.md", "ab.md"]);
    assert_eq!((v[0].path.as_str(), v[1].path.as_str()), ("", "x/y/sub"));
    assert!(drop_under(&mut v, "x/y/b.md"));
    assert_eq!(v[0].items.len(), 2);
    assert!(drop_under(&mut v, "x"));
    assert_eq!(v.len(), 1); // the legacy link went; the person stays
    assert!(drop_under(&mut v, "ab.md"));
    assert!(v[0].items.is_empty() && v[0].is_person());
    assert!(!drop_under(&mut v, "ab.md"));
    let empty = Scope::for_share(&v[0]);
    assert!(empty.roots.is_empty() && empty.to_real("x").is_err() && empty.to_client("x").is_none() && !empty.any_edit());
}

#[test]
fn covers_and_names() {
    let p = person(&[("Work", true, Perm::Read)]);
    assert!(p.covers("Work") && p.covers("Work/a.md") && !p.covers("") && !p.covers("Workshop"));
    assert!(share("Work", true, Perm::Read).covers("Work/x") && !share("Work/x", true, Perm::Read).covers("Work"));
    assert_eq!(clean_name("  Maja  ").unwrap(), "Maja");
    assert_eq!(clean_name(&"é".repeat(60)).unwrap().chars().count(), 60);
    for bad in ["", "   ", "a\nb"] {
        assert!(clean_name(bad).is_err(), "{bad:?}");
    }
    assert!(clean_name(&"é".repeat(61)).is_err());
    assert_eq!(p.label(), "Maja");
    assert_eq!(share("", true, Perm::Read).label(), "Notes");
    assert_eq!(item_perm("a.png", false, Perm::Edit), Perm::Read);
}

#[test]
fn user_scope() {
    let sp = ".burrow/spaces/u_1";
    let a = person(&[("Work", true, Perm::Edit), ("People/maja", true, Perm::Read), ("Home/My notes", true, Perm::Read)]);
    let b = person(&[("Work", true, Perm::Read), ("Other/Work", true, Perm::Read), ("att/x.png", false, Perm::Edit)]);
    let sc = Scope::for_user_with("u_1", "Maja", sp, &[Source { by: None, from: "Owner", items: &a.items }, Source { by: None, from: "Owner", items: &b.items }]);
    let l: Vec<_> = sc.roots.iter().map(|r| (r.label.as_str(), r.edit, r.own)).collect();
    // "My notes" is never reused; first item wins.
    assert_eq!(l, [("My notes", true, true), ("Work", true, false), ("maja", false, false), ("My notes (2)", false, false), ("Work (2)", false, false), ("x.png", false, false)]);
    assert!(sc.is_virtual() && !sc.is_owner() && sc.token.is_none() && sc.legacy().is_none());
    // The internal real paths live under .burrow; client paths still can't name dot folders.
    assert_eq!(sc.to_real("My notes/a.md").unwrap(), ".burrow/spaces/u_1/a.md");
    assert_eq!(sc.to_real("My notes").unwrap(), sp);
    assert_eq!(sc.to_client(".burrow/spaces/u_1/x/y.md").as_deref(), Some("My notes/x/y.md"));
    for bad in ["", ".burrow/spaces/u_1/a.md", "My notes/../x.md", "my notes/a.md", "u_1/a.md", "../.burrow/spaces/u_2/a.md", "My notes/.burrow/x", "My notes/../u_2/a.md", "My notes/.history/a.md"] {
        assert!(sc.to_real(bad).is_err(), "{bad:?}");
    }
    assert_eq!(sc.to_client(".burrow/spaces/u_2/a.md"), None);
    assert_eq!(sc.to_client(".burrow/spaces/u_10/a.md"), None);
    assert_eq!(sc.to_client(".burrow/users.json"), None);
    assert!(sc.can_manage_at(".burrow/spaces/u_1/a.md") && sc.can_manage_at(".burrow/spaces/u_1/sub/b.md") && sc.can_edit_at(".burrow/spaces/u_1/a.md"));
    assert!(!sc.can_manage_at(sp) && !sc.can_manage_at(".burrow/spaces") && !sc.can_manage_at(".burrow") && !sc.can_manage_at("Work"));
    assert!(sc.history_at(".burrow/spaces/u_1/a.md") && !sc.history_at("Other/Work/a.md"));
    assert!(sc.at_virtual_root("My notes") && sc.at_virtual_root("new.md"));
    assert_eq!((sc.own_root().unwrap().real.as_str(), sc.private_space()), (sp, Some(sp)));
    assert!(!sc.same_root(".burrow/spaces/u_1/a.md", "Work/a.md"));
    assert!(Scope::owner().own_root().is_none() && Scope::owner().private_space().is_none());
    // The owner's identity scope never maps a client path into .burrow.
    let o = Scope::owner();
    for bad in [".burrow/spaces/u_1/a.md", ".burrow", "a/../.burrow/spaces", "%2Eburrow/spaces"] {
        assert!(o.to_real(bad).map_or(true, |r| !r.starts_with(".burrow")), "{bad:?}");
    }
}

#[test]
fn legacy_scope_unchanged() {
    // A legacy link maps at the client root, with no extra segment.
    let s = Scope::for_share(&share("Work/Proj", true, Perm::Edit));
    assert!(!s.is_virtual() && s.legacy().is_some() && s.roots[0].label.is_empty());
    assert_eq!(s.to_client("Work/Proj/x.md").as_deref(), Some("x.md"));
    assert!(!s.at_virtual_root("x.md"));
    assert!(s.can_manage_at("Work/Proj/x.md") && !s.can_manage_at("Work/Proj"));
    let f = Scope::for_share(&share("Work/plan.md", false, Perm::Edit));
    assert_eq!(f.page(None).unwrap().real, "Work/plan.md");
    assert_eq!(f.page(Some("whatever")).unwrap().real, "Work/plan.md");
    assert!(Scope::owner().page(None).is_err());
}
