//! Filesystem model: path validation, resolution, tree walk, atomic writes.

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
    /// A page whose file name carries an id because its name was taken in its folder
    /// (`Kickoff 7f3a.md` with `aliases: [Kickoff]`): the name to show, `Kickoff`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
}

impl Node {
    /// Leaf node for a note (`all` adds `kind:"note"`).
    pub fn note(name: String, path: String, all: bool) -> Self {
        Self { name, path, dir: false, kind: all.then_some("note"), size: None, mime: None, children: None, title: None }
    }
    /// With the name to show, for a page named `<name> <id>.md` (see `id_title`).
    pub fn titled(mut self, abs: &Path) -> Self {
        self.title = id_title(&self.name, abs);
        self
    }
}

/// Rows can share a name: when one is taken in a folder, the page is saved as `<name> <id>.md`
/// (four lowercase hex digits) with `<name>` in its `aliases`, which Obsidian understands too.
/// For such a file, the name to show. Both must hold, so an ordinary "Plan beef.md" stays as it is.
pub fn id_title(file_name: &str, abs: &Path) -> Option<String> {
    let base = id_base(file_name)?;
    let fm = crate::props::read_fm(fs::File::open(abs).ok()?).ok()??;
    crate::bases::fm_aliases(&fm).iter().any(|a| a == base).then(|| base.to_string())
}

/// `Kickoff 7f3a.md` → `Kickoff`: the name part of a file name ending in an id.
pub fn id_base(file_name: &str) -> Option<&str> {
    let (base, id) = file_name.strip_suffix(".md")?.rsplit_once(' ')?;
    (!base.trim().is_empty() && id.len() == 4 && id.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))).then_some(base)
}

/// Whether the folder at `abs`, called `real` in the vault, is a database without pages (Books/ with just Books.base).
pub fn is_empty_database(abs: &Path, real: &str) -> bool {
    let base = format!("{}.base", real.rsplit('/').next().unwrap_or(real));
    let Ok(rd) = fs::read_dir(abs) else { return false };
    let names: Vec<_> = rd.filter_map(|e| Some(e.ok()?.file_name())).filter(|n| n != ".DS_Store").collect();
    names.len() == 1 && names[0] == *base && abs.join(base).is_file()
}

pub fn is_md(name: &str) -> bool {
    name.ends_with(".md")
}

/// Visible entries of `dir`: (name, is_dir, path, size). Skips dotfiles and
/// symlinks; non-markdown files are included only when `all` is set.
pub(crate) fn visible_entries(dir: &Path, all: bool) -> io::Result<Vec<(String, bool, PathBuf, u64)>> {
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
            Node { name, path: p, dir: true, kind: None, size: None, mime: None, children, title: None }
        } else if is_md(&name) {
            Node::note(name, p, all).titled(&path)
        } else {
            let mime = crate::files::mime_for(&name);
            Node { name, path: p, dir: false, kind: Some("file"), size: Some(size), mime: Some(mime), children: None, title: None }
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

/// Write via a temp file in the same directory, then rename over the target. Burrow's own state
/// (what's right in `.burrow/`) can be read by nobody else on the machine.
pub fn atomic_write(path: &Path, bytes: &[u8]) -> io::Result<()> {
    let dir = path.parent().ok_or_else(|| io::Error::other("no parent"))?;
    let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("file");
    let tmp = dir.join(format!(".{name}.{}.tmp", crate::auth::random_hex(6)));
    let res = (|| {
        let mut opts = fs::OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        if dir.file_name().is_some_and(|d| d == ".burrow") {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let mut f = opts.open(&tmp)?;
        f.write_all(bytes)?;
        f.sync_all()?;
        fs::rename(&tmp, path)
    })();
    if res.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    res
}

/// State files written before `atomic_write` kept them private.
pub fn make_private(state_dir: &Path) {
    #[cfg(unix)]
    for e in fs::read_dir(state_dir).into_iter().flatten().flatten() {
        use std::os::unix::fs::PermissionsExt;
        if e.metadata().is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o077 != 0) {
            let _ = fs::set_permissions(e.path(), fs::Permissions::from_mode(0o600));
        }
    }
}

#[cfg(test)]
mod tests {
    #[cfg(unix)]
    #[test]
    fn burrows_own_files_are_private() {
        use std::os::unix::fs::PermissionsExt;
        let d = std::env::temp_dir().join(format!("burrow-mode-{}", crate::auth::random_hex(6)));
        let state = d.join(".burrow");
        fs::create_dir_all(&state).unwrap();
        let mode = |p: &Path| fs::metadata(p).unwrap().permissions().mode() & 0o777;
        fs::write(state.join("shares.json"), "[]").unwrap();
        fs::set_permissions(state.join("shares.json"), fs::Permissions::from_mode(0o644)).unwrap();
        make_private(&state);
        atomic_write(&state.join("push.json"), b"{}").unwrap();
        assert_eq!((mode(&state.join("shares.json")), mode(&state.join("push.json"))), (0o600, 0o600));
        // a page keeps the usual mode, so other programs can read it
        fs::write(d.join("plain.md"), "x").unwrap();
        atomic_write(&d.join("page.md"), b"x").unwrap();
        assert_eq!(mode(&d.join("page.md")), mode(&d.join("plain.md")));
        let _ = fs::remove_dir_all(&d);
    }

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
    fn tree_and_md_files() {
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
        let paths: Vec<_> = files.iter().map(|f| f.0.as_str()).collect();
        assert_eq!(paths, ["b dir/find.md", "apple.md", "Zed.md"]);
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

#[cfg(test)]
mod same_name_tests {
    use super::*;

    #[test]
    fn a_page_with_an_id_shows_the_name_in_its_aliases() {
        assert_eq!(id_base("Kickoff 7f3a.md"), Some("Kickoff"));
        assert_eq!(id_base("Q3 plan 00ff.md"), Some("Q3 plan"));
        for no in ["Kickoff.md", "Kickoff 7F3A.md", "Kickoff 7f3.md", "Kickoff 7f3ab.md", " 7f3a.md", "Kickoff 7f3g.md", "Kickoff 7f3a.base"] {
            assert_eq!(id_base(no), None, "{no}");
        }
        let d = std::env::temp_dir().join(format!("burrow-idtitle-{}", std::process::id()));
        fs::create_dir_all(&d).unwrap();
        let w = |n: &str, t: &str| { fs::write(d.join(n), t).unwrap(); d.join(n) };
        let a = w("Kickoff 7f3a.md", "---\naliases:\n  - Kick\n  - Kickoff\n---\nbody");
        assert_eq!(id_title("Kickoff 7f3a.md", &a).as_deref(), Some("Kickoff"));
        let b = w("Kickoff beef.md", "---\naliases: Kickoff\n---\n");
        assert_eq!(id_title("Kickoff beef.md", &b).as_deref(), Some("Kickoff"));
        // an id-looking name without the alias is just its file name
        let c = w("Plan beef.md", "---\naliases: [Other]\n---\n");
        assert_eq!(id_title("Plan beef.md", &c), None);
        let e = w("Plan cafe.md", "no front matter");
        assert_eq!(id_title("Plan cafe.md", &e), None);
        let tree = tree(&d, "", false).unwrap();
        let t: Vec<_> = tree.iter().map(|n| (n.name.as_str(), n.title.as_deref())).collect();
        assert_eq!(t, [("Kickoff 7f3a.md", Some("Kickoff")), ("Kickoff beef.md", Some("Kickoff")), ("Plan beef.md", None), ("Plan cafe.md", None)]);
        let _ = fs::remove_dir_all(&d);
    }
}
