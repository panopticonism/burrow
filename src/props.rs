//! `GET /api/props`: front matter and file stats of every note in scope (for Bases).

use std::fs;
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use axum::Json;
use axum::extract::State;
use axum::http::HeaderMap;
use serde::{Deserialize, Serialize};

use crate::api::blocking;
use crate::error::{ApiError, ApiResult, Q};
use crate::notes::{self, resolve};
use crate::shares::Scope;

/// Most bytes read from the head of a note while looking for the closing `---`.
pub const HEAD_CAP: usize = 64 * 1024;
const CHUNK: usize = 4096;

#[derive(Serialize, Debug, PartialEq)]
pub struct PropRow {
    /// Client-relative path.
    pub path: String,
    /// Raw front matter text between the `---` lines (verbatim, no BOM), or null.
    pub fm: Option<String>,
    pub size: u64,
    /// Unix ms.
    pub mtime: u64,
    /// Unix ms; the modification time where the platform has no birth time.
    pub ctime: u64,
}

enum Scan {
    Done(Option<usize>, Option<usize>),
    More,
}

/// Look for front matter in `buf` (BOM already stripped). `eof` says whether
/// `buf` holds the whole file. Mirrors md.js `splitFrontmatter`: line 1 is
/// `---`, and the block ends at the first `---` or `...` line (trailing
/// spaces/tabs and CR allowed; the closing line may end the file).
/// Done(Some(start), Some(end)) gives the inner byte range.
fn scan(buf: &[u8], eof: bool) -> Scan {
    let Some(nl) = buf.iter().position(|&b| b == b'\n') else {
        // No complete first line yet.
        return if eof || !b"---".starts_with(&buf[..buf.len().min(3)]) { Scan::Done(None, None) } else { Scan::More };
    };
    if !is_delim(&buf[..nl], false) {
        return Scan::Done(None, None);
    }
    let start = nl + 1;
    let mut i = start;
    loop {
        match buf[i..].iter().position(|&b| b == b'\n') {
            Some(off) => {
                if is_delim(&buf[i..i + off], true) {
                    return Scan::Done(Some(start), Some(i));
                }
                i += off + 1;
            }
            None => {
                if !eof {
                    return Scan::More;
                }
                return if is_delim(&buf[i..], true) { Scan::Done(Some(start), Some(i)) } else { Scan::Done(None, None) };
            }
        }
    }
}

/// `---` (or `...` when closing) followed only by spaces/tabs and an optional CR.
fn is_delim(line: &[u8], closing: bool) -> bool {
    let line = line.strip_suffix(b"\r").unwrap_or(line);
    let rest = if let Some(r) = line.strip_prefix(b"---") {
        r
    } else if let Some(r) = line.strip_prefix(b"...").filter(|_| closing) {
        r
    } else {
        return false;
    };
    rest.iter().all(|&b| b == b' ' || b == b'\t')
}

/// Front matter of a note read from `r`, reading no more than needed (and at
/// most `HEAD_CAP` bytes). Unterminated or over-long blocks give None.
pub fn read_fm(mut r: impl Read) -> io::Result<Option<String>> {
    let mut buf = Vec::with_capacity(CHUNK);
    let mut eof = false;
    let mut bom_checked = false;
    loop {
        if !eof && buf.len() < HEAD_CAP + 3 {
            let want = CHUNK.min(HEAD_CAP + 3 - buf.len());
            let old = buf.len();
            buf.resize(old + want, 0);
            let n = loop {
                match r.read(&mut buf[old..]) {
                    Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
                    other => break other?,
                }
            };
            buf.truncate(old + n);
            eof = n == 0;
        }
        let body_off = if buf.starts_with(b"\xEF\xBB\xBF") { 3 } else { 0 };
        if !bom_checked && (buf.len() >= 3 || eof) {
            bom_checked = true;
        }
        if !bom_checked {
            continue;
        }
        let body = &buf[body_off..];
        let capped = body.len() >= HEAD_CAP;
        let view = &body[..body.len().min(HEAD_CAP)];
        match scan(view, eof && !capped) {
            Scan::Done(Some(s), Some(e)) => return Ok(Some(String::from_utf8_lossy(&view[s..e]).into_owned())),
            Scan::Done(..) => return Ok(None),
            Scan::More if capped || eof => return Ok(None),
            Scan::More => {}
        }
    }
}

fn ms(t: io::Result<SystemTime>) -> Option<u64> {
    t.ok()?.duration_since(UNIX_EPOCH).ok().map(|d| d.as_millis() as u64)
}

fn row(root: &Path, path: String, abs: &Path) -> Option<PropRow> {
    let f = fs::File::open(abs).ok()?;
    let meta = f.metadata().ok()?;
    let mtime = ms(meta.modified()).unwrap_or(0);
    let ctime = crate::history::created(root, &abs.strip_prefix(root).unwrap_or(abs).to_string_lossy(), &meta);
    let fm = read_fm(&f).unwrap_or(None);
    Some(PropRow { path, fm, size: meta.len(), mtime, ctime })
}

/// Rows for `files`, read in parallel (they're independent and mostly I/O wait).
pub(crate) fn rows(root: &Path, files: Vec<(String, PathBuf)>) -> Vec<PropRow> {
    let threads = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(1).clamp(1, 8);
    if files.len() < 256 || threads == 1 {
        return files.into_iter().filter_map(|(p, a)| row(root, p, &a)).collect();
    }
    let per = files.len().div_ceil(threads);
    std::thread::scope(|s| {
        let handles: Vec<_> = files
            .chunks(per)
            .map(|c| s.spawn(move || c.iter().filter_map(|(p, a)| row(root, p.clone(), a)).collect::<Vec<_>>()))
            .collect();
        handles.into_iter().flat_map(|h| h.join().unwrap_or_default()).collect()
    })
}

/// All notes in `scope` (optionally only under the client folder `under`).
pub fn collect(root: &Path, scope: &Scope, under: Option<&str>) -> ApiResult<Vec<PropRow>> {
    if scope.legacy_file() {
        // Page and file links: rows would expose notes outside the share.
        return Err(ApiError::forbidden("not available in shares of a single note or file"));
    }
    let prefix = scope.client_clean(under.unwrap_or(""))?;
    if scope.is_virtual() && prefix.is_empty() {
        // A person's whole share: the notes of every item.
        return Ok(rows(root, crate::search::scope_files(root, scope)?));
    }
    let real = scope.to_real(&prefix)?;
    let abs = resolve(root, &real)?;
    let i = scope.root_idx(&real).filter(|_| abs.is_dir()).ok_or_else(|| ApiError::not_found("folder not found"))?;
    if scope.legacy().is_some() && !scope.roots[i].incoming {
        let mut files = Vec::new();
        notes::md_files(&abs, &prefix, &mut files);
        files.retain(|(c, _)| scope.to_real_unlocked(c).map_or(true, |r| !scope.hidden(&r)));
        return Ok(rows(root, files));
    }
    Ok(rows(root, crate::search::root_files(root, scope, i, Some(&real))?))
}

#[derive(Deserialize)]
pub struct PropsQuery {
    #[serde(default)]
    under: Option<String>,
}

pub async fn get_props(State(st): State<std::sync::Arc<crate::AppState>>, headers: HeaderMap, Q(q): Q<PropsQuery>) -> ApiResult<Json<Vec<PropRow>>> {
    let scope = st.scope(&headers)?;
    let rows = blocking(move || collect(&st.root, &scope, q.under.as_deref())).await?;
    Ok(Json(rows))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::shares::{Perm, Share};

    fn fm(s: &[u8]) -> Option<String> {
        read_fm(s).unwrap()
    }

    /// A reader that hands out one byte per call, to exercise chunk boundaries.
    struct Trickle<'a>(&'a [u8]);
    impl Read for Trickle<'_> {
        fn read(&mut self, out: &mut [u8]) -> io::Result<usize> {
            if self.0.is_empty() || out.is_empty() {
                return Ok(0);
            }
            out[0] = self.0[0];
            self.0 = &self.0[1..];
            Ok(1)
        }
    }

    #[test]
    fn extraction() {
        assert_eq!(fm(b"---\na: 1\nb: [x, y]\n---\n# Body\n"), Some("a: 1\nb: [x, y]\n".into()));
        assert_eq!(fm(b"# no front matter\n---\na: 1\n---\n"), None);
        assert_eq!(fm(b""), None);
        assert_eq!(fm(b"---"), None);
        assert_eq!(fm(b"---\n---\n"), Some(String::new()));
        // Closing line may end the file, use "...", or carry trailing blanks.
        assert_eq!(fm(b"---\na: 1\n---"), Some("a: 1\n".into()));
        assert_eq!(fm(b"---\na: 1\n...\nbody"), Some("a: 1\n".into()));
        assert_eq!(fm(b"--- \t\na: 1\n--- \nbody"), Some("a: 1\n".into()));
        // "----" and "--- x" are not delimiters; an opening "..." isn't either.
        assert_eq!(fm(b"----\na: 1\n---\n"), None);
        assert_eq!(fm(b"---\na: 1\n--- x\nb: 2\n---\n"), Some("a: 1\n--- x\nb: 2\n".into()));
        assert_eq!(fm(b"...\na: 1\n...\n"), None);
    }

    #[test]
    fn crlf_bom_unterminated() {
        assert_eq!(fm(b"---\r\na: 1\r\nb: 2\r\n---\r\nbody\r\n"), Some("a: 1\r\nb: 2\r\n".into()));
        assert_eq!(fm(b"\xEF\xBB\xBF---\na: 1\n---\n"), Some("a: 1\n".into()));
        assert_eq!(fm(b"\xEF\xBB\xBF---\r\na: 1\r\n---"), Some("a: 1\r\n".into()));
        assert_eq!(fm(b"\xEF\xBB\xBF# title"), None);
        assert_eq!(fm(b"---\na: 1\nb: 2\n"), None);
        assert_eq!(fm(b"---\na: 1\nb: 2"), None);
        // Same answers when bytes arrive one at a time.
        for s in [&b"\xEF\xBB\xBF---\r\na: 1\r\n---\r\nx"[..], b"---\na: 1\n---", b"---\na: 1\n", b"--", b"-x\n"] {
            assert_eq!(read_fm(Trickle(s)).unwrap(), fm(s), "{s:?}");
        }
    }

    #[test]
    fn huge_file_is_capped() {
        // Unterminated block much larger than the cap: None, and only ~64 KB read.
        let mut big = b"---\n".to_vec();
        while big.len() < 4 * 1024 * 1024 {
            big.extend_from_slice(b"key: some value that repeats\n");
        }
        let mut r = io::Cursor::new(&big);
        assert_eq!(read_fm(&mut r).unwrap(), None);
        assert!(r.position() as usize <= HEAD_CAP + 3, "read {} bytes", r.position());
        // A closing line past the cap doesn't count.
        let mut late = big[..HEAD_CAP + 100].to_vec();
        late.extend_from_slice(b"\n---\n");
        assert_eq!(fm(&late), None);
        // A small block followed by a huge body is found after one chunk.
        let mut body = b"---\ntitle: x\n---\n".to_vec();
        body.extend(std::iter::repeat_n(b'z', 1 << 20));
        let mut r = io::Cursor::new(&body);
        assert_eq!(read_fm(&mut r).unwrap(), Some("title: x\n".into()));
        assert!(r.position() as usize <= CHUNK);
        // Just under the cap still works.
        let mut fits = b"---\n".to_vec();
        fits.extend(std::iter::repeat_n(b'a', HEAD_CAP - 20));
        fits.extend_from_slice(b"\n---\n");
        assert!(fm(&fits).is_some());
    }

    fn share(path: &str, is_dir: bool) -> Share {
        Share { token: "t".into(), path: path.into(), is_dir, perm: Perm::Read, expires_at: None, password: None, created_at: 0, name: None, items: Vec::new(), by: None, claimed: None, to_remote: None, to_account: None, taken: None, invite: false }
    }

    #[test]
    fn scoping_and_under() {
        let d = std::env::temp_dir().join(format!("burrow-props-{}", crate::auth::random_hex(6)));
        for dir in ["Work/Proj/sub", "Home", ".burrow", "Work/.hidden"] {
            fs::create_dir_all(d.join(dir)).unwrap();
        }
        let d = d.canonicalize().unwrap();
        fs::write(d.join("top.md"), "---\nbase: \"[[X.base]]\"\n---\nhi").unwrap();
        fs::write(d.join("Home/plain.md"), "no fm").unwrap();
        fs::write(d.join("Work/Proj/a.md"), "---\nstatus: done\n---\n").unwrap();
        fs::write(d.join("Work/Proj/sub/b.md"), "\u{feff}---\r\nstatus: todo\r\n---\r\n").unwrap();
        fs::write(d.join("Work/Proj/X.base"), "views: []").unwrap();
        fs::write(d.join("Work/.hidden/h.md"), "x").unwrap();
        fs::write(d.join(".burrow/secret.md"), "x").unwrap();

        let paths = |rows: &[PropRow]| rows.iter().map(|r| r.path.clone()).collect::<Vec<_>>();
        let owner = Scope::owner();
        let all = collect(&d, &owner, None).unwrap();
        assert_eq!(paths(&all), ["Home/plain.md", "Work/Proj/sub/b.md", "Work/Proj/a.md", "top.md"]);
        let top = all.iter().find(|r| r.path == "top.md").unwrap();
        assert_eq!(top.fm.as_deref(), Some("base: \"[[X.base]]\"\n"));
        assert_eq!(top.size, 29);
        assert!(top.mtime > 1_600_000_000_000 && top.ctime > 1_600_000_000_000);
        assert_eq!(all[0].fm, None);
        assert_eq!(all[1].fm.as_deref(), Some("status: todo\r\n"));

        // ?under= narrows; paths stay client-relative.
        assert_eq!(paths(&collect(&d, &owner, Some("Work/Proj/")).unwrap()), ["Work/Proj/sub/b.md", "Work/Proj/a.md"]);
        assert_eq!(collect(&d, &owner, Some("Nope")).unwrap_err().status, 404);
        assert_eq!(collect(&d, &owner, Some("top.md")).unwrap_err().status, 404);
        assert_eq!(collect(&d, &owner, Some("../x")).unwrap_err().status, 400);
        assert_eq!(collect(&d, &owner, Some(".burrow")).unwrap_err().status, 400);

        // Folder share: only that folder, paths relative to it.
        let folder = Scope::for_share(&share("Work/Proj", true));
        assert_eq!(paths(&collect(&d, &folder, None).unwrap()), ["sub/b.md", "a.md"]);
        assert_eq!(paths(&collect(&d, &folder, Some("sub")).unwrap()), ["sub/b.md"]);
        assert_eq!(collect(&d, &folder, Some("../../Home")).unwrap_err().status, 400);

        // Page and file shares: 403.
        assert_eq!(collect(&d, &Scope::for_share(&share("Work/Proj/a.md", false)), None).unwrap_err().status, 403);
        assert_eq!(collect(&d, &Scope::for_share(&share("Work/Proj/X.base", false)), None).unwrap_err().status, 403);
        let _ = fs::remove_dir_all(&d);
    }
}
