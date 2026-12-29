//! `burrow migrate`: one-off, opt-in changes to the notes folder.
//!
//! Runs offline against the folder (no server needed), so it works inside the
//! `FROM scratch` Docker image:
//!
//!   burrow migrate                          list migrations
//!   burrow migrate <name> [--dir <notes>]   dry run: show what would change
//!   burrow migrate <name> --apply           change files, backing up originals
//!
//! Originals go to `<notes>/.burrow/migrations/<unix time>-<name>/<path>`.
//! Every migration is idempotent: running it again changes nothing.
//!
//! Two kinds: note migrations (one file at a time, `MIGRATIONS`) and state migrations, which
//! rewrite Burrow's own files in `.burrow` as a whole (`STATE`). Stop Burrow before applying a
//! state migration: a running server would write its old copy back.

use std::{
    env, fs,
    path::{Path, PathBuf},
    time::{SystemTime, UNIX_EPOCH},
};

use crate::shares::{self, Grant, Share};
use crate::users::Users;

struct Migration {
    name: &'static str,
    about: &'static str,
    /// The files it looks at: their extension ("md", "base").
    ext: &'static str,
    /// Returns the new file content, or None when the file needs no change.
    apply: fn(&str) -> Option<String>,
}

/// One-off migrations shipped with this build. None are needed right now; add one here (a name,
/// a sentence, the files' extension ("md", "base") and a pure `fn(&str) -> Option<String>` over a
/// file's text) when a change to existing notes is.
const MIGRATIONS: &[Migration] = &[];

/// Migrations of Burrow's own state (whole files in `.burrow`): a name and a sentence.
const STATE: &[(&str, &str)] = &[("people-and-links", "personal links become invites, or shares with the account made from them")];

/// What `people-and-links` makes of the shares and account shares (docs/plans/people-and-links.md):
/// - a personal link an account was made from: a share with that account (same items and access,
///   added to one it already has), and the link answers "already claimed";
/// - a personal link no one has claimed: an invite, at the same address;
/// - a link held by a connected Burrow: left as it is (only that Burrow knows who added it);
/// - everything else: unchanged.
///
/// The new shares and grants, what happened line by line, and whether anything changed.
pub(crate) fn people_and_links(old: &[Share], grants: &[Grant], users: &Users, now: u64) -> (Vec<Share>, Vec<Grant>, Vec<String>, bool) {
    let (mut out, mut gs, mut said) = (old.to_vec(), grants.to_vec(), Vec::new());
    let who_by = |by: &Option<String>| match by {
        None => "the owner".to_string(),
        Some(id) => users.find(id).map_or_else(|| "a deleted account".into(), |u| format!("@{}", u.username)),
    };
    let what = |s: &Share| -> String {
        let n: Vec<&str> = s.items.iter().map(|i| shares::path_label(&i.path)).map(|l| l.strip_suffix(".md").unwrap_or(l)).collect();
        if n.is_empty() { "nothing".into() } else { n.join(", ") }
    };
    for s in out.iter_mut() {
        if !s.is_person() || s.invite || s.taken.is_some() || s.to_remote.is_some() {
            continue;
        }
        let label = s.name.clone().unwrap_or_default();
        if s.claimed.is_some() {
            said.push(format!("left as it is: {}’s link “{label}” ({}), added to a connected Burrow", who_by(&s.by), what(s)));
            continue;
        }
        if let Some(u) = users.linked(&s.token) {
            let g = match gs.iter().position(|g| g.by == s.by && g.to == u.id) {
                Some(i) => &mut gs[i],
                None => {
                    let id = format!("{}{}", shares::GRANT_PREFIX, crate::auth::random_hex(16));
                    gs.push(Grant { id, by: s.by.clone(), to: u.id.clone(), name: u.name.clone(), perm: s.perm, items: Vec::new(), created_at: now });
                    gs.last_mut().unwrap()
                }
            };
            for it in s.items.clone() {
                crate::shares_api::add_item(&mut g.items, it);
            }
            let dropped = if s.expires_at.is_some() { " (its expiry is dropped: account shares don’t expire)" } else { "" };
            said.push(format!("{}’s link “{label}” becomes a share with @{} ({}){dropped}", who_by(&s.by), u.username, what(s)));
            s.taken = Some(u.id.clone());
            continue;
        }
        said.push(format!("{}’s link “{label}” becomes an invite ({}), same address", who_by(&s.by), what(s)));
        s.invite = true;
    }
    let changed = !said.iter().all(|l| l.starts_with("left as it is"));
    (out, gs, said, changed)
}

/// `burrow migrate <state migration>`: read, show, and with `apply` write (originals backed up).
fn run_state(name: &str, root: &Path, apply: bool, backup: &Path) -> i32 {
    let dir = root.join(".burrow");
    let (sf, gf, uf) = (dir.join("shares.json"), dir.join("grants.json"), dir.join("users.json"));
    let loaded = (|| -> std::io::Result<_> { Ok((shares::load(&sf)?, shares::load_grants(&gf)?, crate::users::load(&uf)?)) })();
    let (old, grants, users) = match loaded {
        Ok(v) => v,
        Err(e) => {
            eprintln!("couldn’t read Burrow’s state in {}: {e}", dir.display());
            return 1;
        }
    };
    let now = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
    let (new, new_grants, said, changed) = match name {
        "people-and-links" => people_and_links(&old, &grants, &users, now),
        _ => return 2,
    };
    for l in &said {
        println!("{l}");
    }
    if !changed {
        println!("\nNothing to do.");
        return 0;
    }
    if !apply {
        println!("\nNothing written. Stop Burrow, then run again with --apply: burrow migrate {name} --apply");
        return 0;
    }
    let res = fs::create_dir_all(backup)
        .and_then(|_| if sf.exists() { fs::copy(&sf, backup.join("shares.json")).map(|_| ()) } else { Ok(()) })
        .and_then(|_| if gf.exists() { fs::copy(&gf, backup.join("grants.json")).map(|_| ()) } else { Ok(()) })
        .and_then(|_| shares::save_grants(&gf, &new_grants))
        .and_then(|_| shares::save(&sf, &new));
    if let Err(e) = res {
        eprintln!("failed: {e}. The originals are in {}", backup.display());
        return 1;
    }
    println!("\nDone. Originals saved in {}. Start Burrow again.", backup.display());
    0
}

fn notes_dir(arg: Option<&str>) -> PathBuf {
    let d = arg
        .map(str::to_string)
        .or_else(|| env::var("BURROW_NOTES_DIR").ok().filter(|s| !s.is_empty()))
        .unwrap_or_else(|| "./notes".into());
    PathBuf::from(d)
}

/// Every visible `.<ext>` file under `root` (dot-entries and symlinks skipped), sorted.
fn files_with(root: &Path, ext: &str) -> Vec<PathBuf> {
    let ext = format!(".{ext}");
    let mut out = Vec::new();
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let Ok(rd) = fs::read_dir(&dir) else { continue };
        for e in rd.flatten() {
            let name = e.file_name();
            if name.to_string_lossy().starts_with('.') {
                continue;
            }
            let Ok(ft) = e.file_type() else { continue };
            if ft.is_dir() {
                stack.push(e.path());
            } else if ft.is_file() && name.to_string_lossy().ends_with(&ext) {
                out.push(e.path());
            }
        }
    }
    out.sort();
    out
}

/// Changed lines only, for the dry-run report.
fn show_changes(old: &str, new: &str) {
    let (a, b): (Vec<&str>, Vec<&str>) = (old.lines().collect(), new.lines().collect());
    let pre = a.iter().zip(&b).take_while(|(x, y)| x == y).count();
    let suf = a[pre..].iter().rev().zip(b[pre..].iter().rev()).take_while(|(x, y)| x == y).count();
    for l in &a[pre..a.len() - suf] {
        println!("    - {l}");
    }
    for l in &b[pre..b.len() - suf] {
        println!("    + {l}");
    }
}

fn usage() -> i32 {
    println!("usage: burrow migrate <name> [--apply] [--dir <notes folder>]\n\nmigrations:");
    if MIGRATIONS.is_empty() && STATE.is_empty() {
        println!("  (none right now)");
    }
    for m in MIGRATIONS {
        println!("  {:<18} {}", m.name, m.about);
    }
    for (name, about) in STATE {
        println!("  {name:<18} {about}");
    }
    println!("\nWithout --apply nothing is written. The folder defaults to $BURROW_NOTES_DIR, then ./notes.");
    0
}

/// Entry point for `burrow migrate …`; `args` excludes the program name and "migrate".
pub fn run(args: &[String]) -> i32 {
    let mut name = None;
    let mut apply = false;
    let mut dir = None;
    let mut it = args.iter();
    while let Some(a) = it.next() {
        match a.as_str() {
            "--apply" => apply = true,
            "--dir" => dir = it.next().map(String::as_str),
            "-h" | "--help" | "list" => return usage(),
            s if s.starts_with('-') => {
                eprintln!("unknown option {s}");
                return 2;
            }
            s => name = Some(s),
        }
    }
    let Some(name) = name else { return usage() };
    if STATE.iter().any(|(n, _)| *n == name) {
        let root = notes_dir(dir);
        if !root.is_dir() {
            eprintln!("notes folder {} not found", root.display());
            return 2;
        }
        let stamp = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
        let backup = root.join(".burrow/migrations").join(format!("{stamp}-{name}"));
        return run_state(name, &root, apply, &backup);
    }
    let Some(m) = MIGRATIONS.iter().find(|m| m.name == name) else {
        eprintln!("no migration called {name:?}; run `burrow migrate` to list them");
        return 2;
    };
    let root = notes_dir(dir);
    if !root.is_dir() {
        eprintln!("notes folder {} not found", root.display());
        return 2;
    }
    let stamp = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
    let backup = root.join(".burrow/migrations").join(format!("{stamp}-{}", m.name));
    let files = files_with(&root, m.ext);
    let mut changed = 0;
    for path in &files {
        let Ok(old) = fs::read_to_string(path) else { continue };
        let Some(new) = (m.apply)(&old) else { continue };
        changed += 1;
        let rel = path.strip_prefix(&root).unwrap_or(path);
        println!("{} {}", if apply { "changed" } else { "would change" }, rel.display());
        show_changes(&old, &new);
        if apply {
            let saved = backup.join(rel);
            let res = saved
                .parent()
                .map_or(Ok(()), fs::create_dir_all)
                .and_then(|_| fs::write(&saved, &old))
                .and_then(|_| crate::history::replace(&root, &rel.to_string_lossy(), path, new.as_bytes()));
            if let Err(e) = res {
                eprintln!("  failed: {e} (file left unchanged)");
                return 1;
            }
        }
    }
    println!(
        "\n{} of {} {} {}.{}",
        changed,
        files.len(),
        if m.ext == "md" { "notes" } else { "databases" },
        if apply { "changed" } else { "would change" },
        match (apply, changed) {
            (_, 0) => " Nothing to do.".to_string(),
            (true, _) => format!(" Originals saved in {}", backup.display()),
            (false, _) => format!(" Run again with --apply to write: burrow migrate {} --apply", m.name),
        }
    );
    0
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lists_and_refuses_unknown_names() {
        assert_eq!(run(&[]), 0);
        assert_eq!(run(&["list".into()]), 0);
        assert_eq!(run(&["nope".into()]), 2);
        assert_eq!(run(&["--bogus".into()]), 2);
    }

    #[test]
    fn people_and_links_moves_personal_links() {
        use crate::shares::{Item, Perm};
        let item = |p: &str, perm| Item { path: p.into(), is_dir: !p.ends_with(".md"), perm, since: None };
        let person = |tok: &str, name: &str, items: Vec<Item>| Share {
            token: tok.into(), path: String::new(), is_dir: false, perm: Perm::Read, expires_at: None, password: None, created_at: 1,
            name: Some(name.into()), items, by: None, claimed: None, to_remote: None, to_account: None, taken: None, invite: false,
        };
        let mut users = Users::default();
        users.users.push(crate::users::User {
            id: "u_kim".into(), username: "kim".into(), name: "Kim".into(), pw: crate::users::PwHash::new("kim-pass-123"),
            space: "Users/u_kim".into(), shares: vec!["t_kim".into()], created_at: 1,
        });
        let mut kim = person("t_kim", "Kim", vec![item("Trips", Perm::Edit), item("Diary.md", Perm::Read)]);
        kim.expires_at = Some(9_999_999_999);
        let lea = person("t_lea", "Lea", vec![item("Rome.md", Perm::Read)]);
        let mut bo = person("t_bo", "Bo", vec![item("Oslo.md", Perm::Read)]);
        bo.claimed = Some("peer1".into());
        let link = Share { name: None, items: Vec::new(), path: "Welcome.md".into(), ..person("t_link", "", Vec::new()) };
        // Kim already has an account share from the owner: the link's items join it
        let had = Grant { id: "acct_1".into(), by: None, to: "u_kim".into(), name: "Kim".into(), perm: Perm::Read, items: vec![item("Diary.md", Perm::Read)], created_at: 1 };
        let old = vec![kim, lea, bo, link];
        let (new, grants, said, changed) = people_and_links(&old, &[had], &users, 5);
        assert!(changed);
        assert_eq!(said.len(), 3, "{said:?}");
        assert!(said[0].contains("becomes a share with @kim") && said[0].contains("expiry is dropped"), "{said:?}");
        assert!(said[1].contains("“Lea” becomes an invite"), "{said:?}");
        assert!(said[2].starts_with("left as it is") && said[2].contains("“Bo”"), "{said:?}");
        let by = |t: &str| new.iter().find(|s| s.token == t).unwrap();
        assert_eq!(by("t_kim").taken.as_deref(), Some("u_kim"));
        assert!(by("t_lea").invite && by("t_lea").taken.is_none());
        assert!(!by("t_bo").invite && by("t_bo").taken.is_none());
        assert!(!by("t_link").invite && by("t_link").taken.is_none());
        assert_eq!(grants.len(), 1);
        let paths: Vec<_> = grants[0].items.iter().map(|i| (i.path.as_str(), i.perm)).collect();
        assert_eq!(paths, [("Diary.md", Perm::Read), ("Trips", Perm::Edit)]);
        // again: nothing more to do
        let (again, g2, said2, changed2) = people_and_links(&new, &grants, &users, 6);
        assert!(!changed2 && said2.len() == 1);
        assert_eq!(serde_json::to_string(&again).unwrap(), serde_json::to_string(&new).unwrap());
        assert_eq!(g2.len(), 1);
    }

    #[test]
    fn files_with_skips_dot_entries() {
        let d = std::env::temp_dir().join(format!("burrow-mig-{}", std::process::id()));
        fs::create_dir_all(d.join("a")).unwrap();
        fs::create_dir_all(d.join(".burrow")).unwrap();
        fs::write(d.join("a/x.md"), "x").unwrap();
        fs::write(d.join(".burrow/y.md"), "y").unwrap();
        fs::write(d.join("z.txt"), "z").unwrap();
        assert_eq!(files_with(&d, "md"), vec![d.join("a/x.md")]);
        let _ = fs::remove_dir_all(&d);
    }
}
