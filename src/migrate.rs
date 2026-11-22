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
    /// Returns the new file content, or None when the file needs no change.
    apply: fn(&str) -> Option<String>,
}

const MIGRATIONS: &[Migration] = &[Migration {
    name: "dashboard-block",
    about: "Replace an earlier app's `<!-- finance-dashboard -->` marker (and any generated dashboard \
            saved in the file) with a live ```dashboard finance block.",
    apply: dashboard_block,
}];

const FIN_MARKER: &str = "<!-- finance-dashboard -->";
const FIN_START: &str = "<!-- finance-dashboard:start";
const FIN_END: &str = "<!-- finance-dashboard:end -->";

fn dashboard_block(text: &str) -> Option<String> {
    if !text.contains("finance-dashboard") {
        return None;
    }
    let eol = if text.contains("\r\n") { "\r\n" } else { "\n" };
    // A dashboard the plugin generated but never stripped: collapse it back to the marker.
    let mut t = text.to_string();
    while let Some(s) = t.find(FIN_START) {
        let Some(e) = t[s..].find(FIN_END) else { break };
        t.replace_range(s..s + e + FIN_END.len(), FIN_MARKER);
    }
    // Replace each marker line with the fenced block, keeping its indentation.
    let mut out = String::with_capacity(t.len() + 32);
    for line in t.split_inclusive('\n') {
        let body = line.trim_end_matches(['\n', '\r']);
        if body.trim() == FIN_MARKER {
            let indent = &body[..body.len() - body.trim_start().len()];
            let end = &line[body.len()..];
            out.push_str(&format!("{indent}```dashboard finance{eol}{indent}```{end}"));
        } else {
            out.push_str(line);
        }
    }
    (out != text).then_some(out)
}

fn notes_dir(arg: Option<&str>) -> PathBuf {
    let d = arg
        .map(str::to_string)
        .or_else(|| env::var("BURROW_NOTES_DIR").ok().filter(|s| !s.is_empty()))
        .unwrap_or_else(|| "./notes".into());
    PathBuf::from(d)
}

/// Every visible `.md` file under `root` (dot-entries and symlinks skipped), sorted.
fn markdown_files(root: &Path) -> Vec<PathBuf> {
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
            } else if ft.is_file() && name.to_string_lossy().ends_with(".md") {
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
    let files = markdown_files(&root);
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
        "\n{} of {} notes {}.{}",
        changed,
        files.len(),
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
    fn marker_becomes_block_and_is_idempotent() {
        let src = "# Money\n\n<!-- finance-dashboard -->\n\n## Data\n";
        let out = dashboard_block(src).unwrap();
        assert_eq!(out, "# Money\n\n```dashboard finance\n```\n\n## Data\n");
        assert_eq!(dashboard_block(&out), None);
    }

    #[test]
    fn keeps_crlf_indent_and_missing_final_newline() {
        assert_eq!(dashboard_block("a\r\n  <!-- finance-dashboard -->").unwrap(), "a\r\n  ```dashboard finance\r\n  ```");
    }

    #[test]
    fn collapses_a_saved_generated_dashboard() {
        let src = "x\n<!-- finance-dashboard:start (generated) -->\n\n| a |\n\n<!-- finance-dashboard:end -->\ny\n";
        assert_eq!(dashboard_block(src).unwrap(), "x\n```dashboard finance\n```\ny\n");
    }

    #[test]
    fn untouched_without_marker() {
        assert_eq!(dashboard_block("finance-dashboard is mentioned in text\n"), None);
        assert_eq!(dashboard_block("plain\n"), None);
    }
}
