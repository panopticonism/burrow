//! Filesystem model: path validation, resolution, tree walk, search, atomic writes.

use std::fs;
use std::io::{self, Write};
use std::path::{Path, PathBuf};

use serde::Serialize;

use crate::error::{ApiError, ApiResult};

const MAX_SEGMENT: usize = 255;
const MAX_PATH: usize = 1024;

/// Validate and normalise a client path. Returns "" for the root.
pub fn clean(p: &str) -> ApiResult<String> {
    let p = p.trim_matches('/');
    if p.len() > MAX_PATH {
        return Err(ApiError::bad("path too long"));
    }
    if p.is_empty() {
        return Ok(String::new());
    }
    for seg in p.split('/') {
        if seg.is_empty()
            || seg.starts_with('.')
            || seg.contains('\\')
            || seg.contains('\0')
            || seg.len() > MAX_SEGMENT
        {
            return Err(ApiError::bad("invalid path"));
        }
    }
    Ok(p.to_string())
}

/// Join two already-clean relative paths.
pub fn join(a: &str, b: &str) -> String {
    match (a.is_empty(), b.is_empty()) {
        (true, _) => b.to_string(),
        (_, true) => a.to_string(),
        _ => format!("{a}/{b}"),
    }
}

pub fn basename(p: &str) -> &str {
    p.rsplit('/').next().unwrap_or(p)
}

pub fn parent(p: &str) -> &str {
    p.rsplit_once('/').map(|(a, _)| a).unwrap_or("")
}

/// `p` equals `base` or lies under `base/`.
pub fn is_at_or_under(p: &str, base: &str) -> bool {
    base.is_empty() || p == base || (p.len() > base.len() && p.starts_with(base) && p.as_bytes()[base.len()] == b'/')
}

pub fn fnv1a64(bytes: &[u8]) -> u64 {
    let mut h: u64 = 0xcbf29ce484222325;
    for &b in bytes {
        h ^= b as u64;
        h = h.wrapping_mul(0x100000001b3);
    }
    h
}

/// Note version: 16-hex FNV-1a 64 of the file bytes.
pub fn version(bytes: &[u8]) -> String {
    format!("{:016x}", fnv1a64(bytes))
}

/// Resolve a clean real path under `root` (which must be canonical). Rejects
/// paths whose deepest existing ancestor canonicalizes outside the root.
pub fn resolve(root: &Path, real: &str) -> ApiResult<PathBuf> {
    let full = if real.is_empty() { root.to_path_buf() } else { root.join(real) };
    let mut probe = full.clone();
    loop {
        if probe.symlink_metadata().is_ok() {
            let canon = probe.canonicalize()?;
            if !canon.starts_with(root) {
                return Err(ApiError::forbidden("path escapes notes dir"));
            }
            return Ok(full);
        }
        if !probe.pop() || !probe.starts_with(root) {
            return Err(ApiError::forbidden("path escapes notes dir"));
        }
    }
}

/// `"a/Untitled.md"`, n=2 → `"a/Untitled 2.md"`; directories have no extension.
pub fn numbered(real: &str, n: u32, md: bool) -> String {
    if n <= 1 {
        return real.to_string();
    }
    if md {
        let stem = real.strip_suffix(".md").unwrap_or(real);
        format!("{stem} {n}.md")
    } else {
        format!("{real} {n}")
    }
}

#[derive(Serialize, Debug, Clone, PartialEq)]
pub struct Node {
    pub name: String,
    pub path: String,
    pub dir: bool,
    /// `all=1` mode only: "note" or "file".
    #[serde(skip_serializing_if = "Option::is_none")]
    pub kind: Option<&'static str>,
    /// `all=1` mode only, non-markdown files.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub size: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mime: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub children: Option<Vec<Node>>,
}

impl Node {
    /// Leaf node for a note (`all` adds `kind:"note"`).
    pub fn note(name: String, path: String, all: bool) -> Self {
        Self { name, path, dir: false, kind: all.then_some("note"), size: None, mime: None, children: None }
    }
}

pub fn is_md(name: &str) -> bool {
    name.ends_with(".md")
}

/// Visible entries of `dir`: (name, is_dir, path, size). Skips dotfiles and
/// symlinks; non-markdown files are included only when `all` is set.
fn visible_entries(dir: &Path, all: bool) -> io::Result<Vec<(String, bool, PathBuf, u64)>> {
    let mut out = Vec::new();
    for entry in fs::read_dir(dir)? {
        let Ok(entry) = entry else { continue };
        let Ok(name) = entry.file_name().into_string() else { continue };
        if name.starts_with('.') {
            continue;
        }
        let Ok(ft) = entry.file_type() else { continue };
        if ft.is_symlink() {
            continue;
        }
        if ft.is_dir() {
            out.push((name, true, entry.path(), 0));
        } else if ft.is_file() && (all || is_md(&name)) {
            let size = if all { entry.metadata().map(|m| m.len()).unwrap_or(0) } else { 0 };
            out.push((name, false, entry.path(), size));
        }
    }
    out.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.to_lowercase().cmp(&b.0.to_lowercase())).then_with(|| a.0.cmp(&b.0)));
    Ok(out)
}

/// Directory tree; `prefix` is the client path of `dir`. With `all`, non-markdown
/// files are listed too (`kind:"file"`, `size`, `mime`) and notes get `kind:"note"`.
pub fn tree(dir: &Path, prefix: &str, all: bool) -> io::Result<Vec<Node>> {
    let mut nodes = Vec::new();
    for (name, is_dir, path, size) in visible_entries(dir, all)? {
        let p = join(prefix, &name);
        let node = if is_dir {
            let children = Some(tree(&path, &p, all).unwrap_or_default());
            Node { name, path: p, dir: true, kind: None, size: None, mime: None, children }
        } else if is_md(&name) {
            Node::note(name, p, all)
        } else {
            let mime = crate::files::mime_for(&name);
            Node { name, path: p, dir: false, kind: Some("file"), size: Some(size), mime: Some(mime), children: None }
        };
        nodes.push(node);
    }
    Ok(nodes)
}

/// All visible `.md` files under `dir` as (client path, absolute path), in tree order.
pub fn md_files(dir: &Path, prefix: &str, out: &mut Vec<(String, PathBuf)>) {
    let Ok(entries) = visible_entries(dir, false) else { return };
    for (name, is_dir, path, _) in entries {
        let p = join(prefix, &name);
        if is_dir {
            md_files(&path, &p, out);
        } else {
            out.push((p, path));
        }
    }
}

#[derive(Serialize, Debug)]
pub struct Hit {
    pub path: String,
    pub title: String,
    pub snippet: String,
}

const SNIPPET: usize = 160;

/// Trim a line to ~160 chars around the match (char-boundary safe).
pub fn snippet(line: &str, q_lower: &str) -> String {
    let line = line.trim();
    let chars: Vec<char> = line.chars().collect();
    if chars.len() <= SNIPPET {
        return line.to_string();
    }
    let lower = line.to_lowercase();
    let at = if q_lower.is_empty() { None } else { lower.find(q_lower) };
    let at_char = at.map(|b| lower[..b].chars().count()).unwrap_or(0);
    let start = at_char.saturating_sub(60).min(chars.len().saturating_sub(SNIPPET));
    let end = (start + SNIPPET).min(chars.len());
    let mut s = String::new();
    if start > 0 {
        s.push('…');
    }
    s.extend(&chars[start..end]);
    if end < chars.len() {
        s.push('…');
    }
    s
}

/// Search files: filename matches first, then content matches; ≤ `limit` results.
pub fn search(files: &[(String, PathBuf)], q: &str, limit: usize) -> Vec<Hit> {
    let q = q.trim().to_lowercase();
    if q.is_empty() {
        return Vec::new();
    }
    let mut by_name = Vec::new();
    let mut by_content = Vec::new();
    for (path, abs) in files {
        if by_name.len() >= limit {
            break;
        }
        let name = basename(path);
        let title = name.strip_suffix(".md").unwrap_or(name).to_string();
        let name_hit = name.to_lowercase().contains(&q);
        if !name_hit && by_content.len() >= limit {
            continue;
        }
        let content = match fs::read(abs) {
            Ok(b) => String::from_utf8_lossy(&b).into_owned(),
            Err(_) => continue,
        };
        let line = content.lines().find(|l| l.to_lowercase().contains(&q));
        if name_hit {
            let line = line.or_else(|| content.lines().find(|l| !l.trim().is_empty())).unwrap_or("");
            by_name.push(Hit { path: path.clone(), title, snippet: snippet(line, &q) });
        } else if let Some(line) = line {
            by_content.push(Hit { path: path.clone(), title, snippet: snippet(line, &q) });
        }
    }
    by_name.extend(by_content);
    by_name.truncate(limit);
    by_name
}

/// Write via a temp file in the same directory, then rename over the target.
pub fn atomic_write(path: &Path, bytes: &[u8]) -> io::Result<()> {
    let dir = path.parent().ok_or_else(|| io::Error::other("no parent"))?;
    let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("file");
    let tmp = dir.join(format!(".{name}.{}.tmp", crate::auth::random_hex(6)));
    let res = (|| {
        let mut f = fs::OpenOptions::new().write(true).create_new(true).open(&tmp)?;
        f.write_all(bytes)?;
        f.sync_all()?;
        fs::rename(&tmp, path)
    })();
    if res.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    res
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clean_accepts_and_trims() {
        assert_eq!(clean("").unwrap(), "");
        assert_eq!(clean("/").unwrap(), "");
        assert_eq!(clean("/a/b.md/").unwrap(), "a/b.md");
        assert_eq!(clean("Notes/My note.md").unwrap(), "Notes/My note.md");
        assert_eq!(clean("ünï/cödé.md").unwrap(), "ünï/cödé.md");
        assert_eq!(clean("a..b/c.md").unwrap(), "a..b/c.md");
    }

    #[test]
    fn clean_rejects_bad() {
        for p in [
            "../x.md", "a/../b", "./a", "a/./b", ".burrow/password", "a/.hidden.md", "a//b", "a\\b",
            "a\0b", "..", ".", "x/..",
        ] {
            assert!(clean(p).is_err(), "{p:?} should be rejected");
        }
        assert!(clean(&"a".repeat(256)).is_err());
        assert!(clean(&"a".repeat(255)).is_ok());
        let long = vec!["abcd"; 205].join("/"); // 1024 bytes
        assert_eq!(long.len(), 1024);
        assert!(clean(&long).is_ok());
        assert!(clean(&format!("{long}x")).is_err());
    }

    #[test]
    fn under() {
        assert!(is_at_or_under("a", "a"));
        assert!(is_at_or_under("a/b", "a"));
        assert!(!is_at_or_under("ab", "a"));
        assert!(!is_at_or_under("b/a", "a"));
        assert!(is_at_or_under("anything", ""));
    }

    #[test]
    fn version_hash() {
        // Reference FNV-1a 64 values.
        assert_eq!(version(b""), "cbf29ce484222325");
        assert_eq!(version(b"a"), "af63dc4c8601ec8c");
        assert_eq!(version(b"foobar"), "85944171f73967e8");
        assert_eq!(version(b"hello").len(), 16);
        assert_ne!(version(b"hello"), version(b"hellp"));
    }

    #[test]
    fn numbering() {
        assert_eq!(numbered("a/Untitled.md", 1, true), "a/Untitled.md");
        assert_eq!(numbered("a/Untitled.md", 2, true), "a/Untitled 2.md");
        assert_eq!(numbered("New folder", 3, false), "New folder 3");
    }

    #[test]
    fn snippet_is_char_safe() {
        let line = "é".repeat(400) + "needle" + &"ü".repeat(400);
        let s = snippet(&line, "needle");
        assert!(s.contains("needle"));
        assert!(s.chars().count() <= SNIPPET + 2);
        assert_eq!(snippet("  short line ", "x"), "short line");
    }

    fn tmpdir(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("burrow-test-{tag}-{}", crate::auth::random_hex(6)));
        fs::create_dir_all(&d).unwrap();
        d.canonicalize().unwrap()
    }

    #[test]
    fn resolve_blocks_symlink_escape() {
        let root = tmpdir("root");
        let outside = tmpdir("out");
        fs::create_dir(root.join("ok")).unwrap();
        assert_eq!(resolve(&root, "ok/new.md").unwrap(), root.join("ok/new.md"));
        assert_eq!(resolve(&root, "missing/deep/x.md").unwrap(), root.join("missing/deep/x.md"));
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&outside, root.join("link")).unwrap();
            assert!(resolve(&root, "link").is_err());
            assert!(resolve(&root, "link/x.md").is_err());
        }
        let _ = fs::remove_dir_all(&root);
        let _ = fs::remove_dir_all(&outside);
    }

    #[test]
    fn tree_and_search() {
        let root = tmpdir("tree");
        fs::create_dir_all(root.join("b dir")).unwrap();
        fs::create_dir_all(root.join(".burrow")).unwrap();
        fs::write(root.join("Zed.md"), "hello world").unwrap();
        fs::write(root.join("apple.md"), "nothing\nfind me here").unwrap();
        fs::write(root.join("skip.txt"), "x").unwrap();
        fs::write(root.join(".hidden.md"), "x").unwrap();
        fs::write(root.join("b dir/find.md"), "content").unwrap();
        let t = tree(&root, "", false).unwrap();
        let names: Vec<_> = t.iter().map(|n| n.name.as_str()).collect();
        assert_eq!(names, ["b dir", "apple.md", "Zed.md"]);
        assert_eq!(t[0].children.as_ref().unwrap()[0].path, "b dir/find.md");
        let mut files = Vec::new();
        md_files(&root, "", &mut files);
        let hits = search(&files, "FIND", 50);
        assert_eq!(hits.len(), 2);
        assert_eq!(hits[0].path, "b dir/find.md"); // filename match first
        assert_eq!(hits[1].path, "apple.md");
        assert_eq!(hits[1].snippet, "find me here");
        // all=1 lists attachments; notes get kind "note"; dotfiles stay hidden.
        let t = tree(&root, "", true).unwrap();
        let names: Vec<_> = t.iter().map(|n| n.name.as_str()).collect();
        assert_eq!(names, ["b dir", "apple.md", "skip.txt", "Zed.md"]);
        assert_eq!(t[1].kind, Some("note"));
        assert_eq!((t[2].kind, t[2].size, t[2].mime), (Some("file"), Some(1), Some("text/plain")));
        assert_eq!(t[0].kind, None);
        let plain = serde_json::to_string(&tree(&root, "", false).unwrap()).unwrap();
        assert!(!plain.contains("kind") && !plain.contains("size") && !plain.contains("mime"));
        let _ = fs::remove_dir_all(&root);
    }
}
