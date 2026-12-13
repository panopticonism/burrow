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

use std::{
    env, fs,
    path::{Path, PathBuf},
    time::{SystemTime, UNIX_EPOCH},
};

use crate::notes::atomic_write;

struct Migration {
    name: &'static str,
    about: &'static str,
    /// The files it looks at: their extension ("md", "base").
    ext: &'static str,
    /// Returns the new file content, or None when the file needs no change.
    apply: fn(&str) -> Option<String>,
}

/// One-off migrations shipped with this build: a name, a sentence, the files' extension, and a pure
/// `fn(&str) -> Option<String>` over a file's text.
const MIGRATIONS: &[Migration] = &[Migration {
    name: "journal-months",
    about: "group journal databases' days by month, newest first",
    ext: "base",
    apply: crate::dbprops::journal_months,
}];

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
    if MIGRATIONS.is_empty() {
        println!("  (none right now)");
    }
    for m in MIGRATIONS {
        println!("  {:<18} {}", m.name, m.about);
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
                .and_then(|_| atomic_write(path, new.as_bytes()));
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
