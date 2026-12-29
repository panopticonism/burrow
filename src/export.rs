//! Folder export: `GET /api/export/zip?path=[&s=token][&check=1]` streams a folder (its notes,
//! attachments and subfolders, without dotfiles such as `.burrow` and without symlinks) as a ZIP.
//!
//! The archive uses the STORE method (no compression, so no extra crate) with a CRC-32 computed
//! here, UTF-8 names (general purpose flag bit 11) and each file's mtime as its DOS time (UTC) plus
//! an extended-timestamp field with the exact Unix time. Files are streamed in one pass: each local
//! header sets flag bit 3 and a data descriptor after the data carries the CRC and sizes.
//!
//! Limits: plain ZIP (no ZIP64). A folder whose archive would reach 4 GiB or hold more than 65,535
//! entries is refused with 413 before anything is sent. `check=1` answers the same checks as JSON
//! (`{name, files, folders, bytes}`) so the app can show an error instead of downloading one.

use std::fs;
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::Arc;
use std::task::{Context, Poll};
use std::time::UNIX_EPOCH;

use axum::Json;
use axum::body::{Body, Bytes};
use axum::extract::State;
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use http_body::Frame;
use serde::Deserialize;
use serde_json::json;
use tokio::sync::mpsc;

use crate::AppState;
use crate::api::blocking;
use crate::error::{ApiError, ApiResult, Q};
use crate::notes::{basename, clean, is_at_or_under, join, resolve, visible_entries};
use crate::shares::Scope;

type St = State<Arc<AppState>>;

pub const MAX_ENTRIES: usize = 65_535;
/// Every offset and size in a plain ZIP is 32 bits.
pub const MAX_BYTES: u64 = 0xFFFF_FFFF;
const CHUNK: usize = 64 * 1024;
/// Extended timestamp extra field (0x5455): tag, size, flags, mtime.
const EXTRA_LEN: usize = 9;

// ---------- CRC-32 (IEEE 802.3, reflected, as ZIP uses it) ----------

const fn crc_table() -> [u32; 256] {
    let mut t = [0u32; 256];
    let mut i = 0;
    while i < 256 {
        let mut c = i as u32;
        let mut k = 0;
        while k < 8 {
            c = if c & 1 != 0 { 0xEDB8_8320 ^ (c >> 1) } else { c >> 1 };
            k += 1;
        }
        t[i] = c;
        i += 1;
    }
    t
}
static CRC_TABLE: [u32; 256] = crc_table();

/// Running CRC-32: start from `0`, feed chunks, the result is the CRC of everything fed.
pub fn crc32_update(crc: u32, data: &[u8]) -> u32 {
    let mut c = !crc;
    for &b in data {
        c = CRC_TABLE[((c ^ b as u32) & 0xFF) as usize] ^ (c >> 8);
    }
    !c
}

#[cfg(test)]
pub fn crc32(data: &[u8]) -> u32 {
    crc32_update(0, data)
}

// ---------- DOS time ----------

/// Unix seconds → (DOS time, DOS date), in UTC, clamped to 1980-01-01 … 2107-12-31.
pub fn dos_time(secs: u64) -> (u16, u16) {
    let days = (secs / 86_400) as i64;
    let rem = secs % 86_400;
    // days since 1970-01-01 → civil date (Howard Hinnant's algorithm)
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + i64::from(m <= 2);
    if y < 1980 {
        return (0, (1 << 5) | 1);
    }
    if y > 2107 {
        return ((23 << 11) | (59 << 5) | 29, (127 << 9) | (12 << 5) | 31);
    }
    let (h, mi, s) = (rem / 3600, rem / 60 % 60, rem % 60);
    let time = (h << 11 | mi << 5 | (s / 2)) as u16;
    let date = (((y - 1980) as u64) << 9 | (m as u64) << 5 | d as u64) as u16;
    (time, date)
}

// ---------- the archive ----------

/// One archive member: a folder (`size` 0) or a file read from `abs`.
#[derive(Debug, Clone)]
pub struct Entry {
    /// Path inside the archive ("Folder/sub/note.md"; folders end in "/").
    pub name: String,
    pub abs: PathBuf,
    pub dir: bool,
    pub size: u64,
    pub mtime: u64,
}

fn mtime_of(meta: &fs::Metadata) -> u64 {
    meta.modified().ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map_or(0, |d| d.as_secs())
}

/// Everything visible under `dir` (as `visible_entries` sees it: no dotfiles, no symlinks), each
/// folder before its contents, with names under `prefix`.
pub fn collect(dir: &Path, prefix: &str, out: &mut Vec<Entry>) -> io::Result<()> {
    for (name, is_dir, path, _) in visible_entries(dir, true)? {
        let p = join(prefix, &name);
        // `visible_entries` used the entry's own type; read it again without following links.
        let Ok(meta) = fs::symlink_metadata(&path) else { continue };
        if meta.file_type().is_symlink() {
            continue;
        }
        if is_dir {
            out.push(Entry { name: format!("{p}/"), abs: path.clone(), dir: true, size: 0, mtime: mtime_of(&meta) });
            collect(&path, &p, out)?;
        } else {
            out.push(Entry { name: p, abs: path, dir: false, size: meta.len(), mtime: mtime_of(&meta) });
        }
        if out.len() > MAX_ENTRIES {
            break; // over the limit already; no need to walk the rest
        }
    }
    Ok(())
}

/// Bytes the archive of `entries` takes at most (files can only shrink while streaming: reads stop
/// at the size seen here).
pub fn archive_size(entries: &[Entry]) -> u64 {
    let mut n = 22u64; // end of central directory
    for e in entries {
        let name = e.name.len() as u64;
        n += 30 + name + EXTRA_LEN as u64 + 46 + name + EXTRA_LEN as u64;
        if !e.dir {
            n += e.size + 16;
        }
    }
    n
}

pub fn check_limits(entries: &[Entry]) -> ApiResult<u64> {
    let size = archive_size(entries);
    if entries.len() > MAX_ENTRIES || size > MAX_BYTES {
        return Err(ApiError::new(
            StatusCode::PAYLOAD_TOO_LARGE,
            "This folder is too large to export as a zip (over 4 GB or 65,535 files). Export a smaller folder.",
        ));
    }
    Ok(size)
}

/// Streaming ZIP writer (STORE). Offsets stay within 32 bits as long as `check_limits` passed.
pub struct ZipWriter<W: Write> {
    w: W,
    offset: u64,
    central: Vec<u8>,
    count: u32,
}

const FLAG_DESCRIPTOR: u16 = 1 << 3;
const FLAG_UTF8: u16 = 1 << 11;
/// Made by: Unix (3), spec 2.0; needed: 2.0 (folders and data descriptors).
const MADE_BY: u16 = (3 << 8) | 20;
const NEEDED: u16 = 20;

fn put16(v: &mut Vec<u8>, x: u16) {
    v.extend_from_slice(&x.to_le_bytes());
}
fn put32(v: &mut Vec<u8>, x: u32) {
    v.extend_from_slice(&x.to_le_bytes());
}
fn extra(mtime: u64) -> [u8; EXTRA_LEN] {
    let t = (mtime.min(u32::MAX as u64) as u32).to_le_bytes();
    [0x55, 0x54, 5, 0, 1, t[0], t[1], t[2], t[3]]
}

impl<W: Write> ZipWriter<W> {
    pub fn new(w: W) -> Self {
        Self { w, offset: 0, central: Vec::new(), count: 0 }
    }

    fn write(&mut self, b: &[u8]) -> io::Result<()> {
        self.w.write_all(b)?;
        self.offset += b.len() as u64;
        Ok(())
    }

    fn local_header(&mut self, name: &str, flags: u16, mtime: u64) -> io::Result<u32> {
        let at = self.offset as u32;
        let (t, d) = dos_time(mtime);
        let mut h = Vec::with_capacity(30 + name.len() + EXTRA_LEN);
        put32(&mut h, 0x0403_4b50);
        put16(&mut h, NEEDED);
        put16(&mut h, flags);
        put16(&mut h, 0); // STORE
        put16(&mut h, t);
        put16(&mut h, d);
        put32(&mut h, 0); // crc, sizes: zero here, in the data descriptor (flag bit 3) or none (folders)
        put32(&mut h, 0);
        put32(&mut h, 0);
        put16(&mut h, name.len() as u16);
        put16(&mut h, EXTRA_LEN as u16);
        h.extend_from_slice(name.as_bytes());
        h.extend_from_slice(&extra(mtime));
        self.write(&h)?;
        Ok(at)
    }

    #[allow(clippy::too_many_arguments)]
    fn central_record(&mut self, name: &str, flags: u16, mtime: u64, crc: u32, size: u32, at: u32, dir: bool) {
        let (t, d) = dos_time(mtime);
        let c = &mut self.central;
        put32(c, 0x0201_4b50);
        put16(c, MADE_BY);
        put16(c, NEEDED);
        put16(c, flags);
        put16(c, 0);
        put16(c, t);
        put16(c, d);
        put32(c, crc);
        put32(c, size);
        put32(c, size);
        put16(c, name.len() as u16);
        put16(c, EXTRA_LEN as u16);
        put16(c, 0); // comment
        put16(c, 0); // disk
        put16(c, 0); // internal attributes
        // external attributes: Unix mode in the high half, MS-DOS directory bit for folders
        put32(c, if dir { (0o040755 << 16) | 0x10 } else { 0o100644 << 16 });
        put32(c, at);
        c.extend_from_slice(name.as_bytes());
        c.extend_from_slice(&extra(mtime));
        self.count += 1;
    }

    pub fn add_dir(&mut self, name: &str, mtime: u64) -> io::Result<()> {
        let at = self.local_header(name, FLAG_UTF8, mtime)?;
        self.central_record(name, FLAG_UTF8, mtime, 0, 0, at, true);
        Ok(())
    }

    /// Stream at most `limit` bytes of `r` as a file entry.
    pub fn add_file(&mut self, name: &str, mtime: u64, r: &mut impl Read, limit: u64) -> io::Result<()> {
        let flags = FLAG_UTF8 | FLAG_DESCRIPTOR;
        let at = self.local_header(name, flags, mtime)?;
        let mut buf = vec![0u8; CHUNK];
        let (mut crc, mut size) = (0u32, 0u64);
        while size < limit {
            let want = (limit - size).min(CHUNK as u64) as usize;
            let n = match r.read(&mut buf[..want]) {
                Ok(0) => break,
                Ok(n) => n,
                Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
                Err(e) => return Err(e),
            };
            crc = crc32_update(crc, &buf[..n]);
            size += n as u64;
            self.write(&buf[..n])?;
        }
        let mut dd = Vec::with_capacity(16);
        put32(&mut dd, 0x0807_4b50);
        put32(&mut dd, crc);
        put32(&mut dd, size as u32);
        put32(&mut dd, size as u32);
        self.write(&dd)?;
        self.central_record(name, flags, mtime, crc, size as u32, at, false);
        Ok(())
    }

    pub fn finish(mut self) -> io::Result<W> {
        let start = self.offset as u32;
        let central = std::mem::take(&mut self.central);
        self.write(&central)?;
        let n = self.count.min(0xFFFF) as u16;
        let mut e = Vec::with_capacity(22);
        put32(&mut e, 0x0605_4b50);
        put16(&mut e, 0);
        put16(&mut e, 0);
        put16(&mut e, n);
        put16(&mut e, n);
        put32(&mut e, central.len() as u32);
        put32(&mut e, start);
        put16(&mut e, 0);
        self.write(&e)?;
        self.w.flush()?;
        Ok(self.w)
    }
}

/// Write `entries` as a ZIP to `w`. A file that went away since the walk is skipped; one that
/// grew is cut at the size the walk saw (so the archive stays within the checked limits).
pub fn write_zip<W: Write>(w: W, entries: &[Entry]) -> io::Result<W> {
    let mut z = ZipWriter::new(w);
    for e in entries {
        if e.dir {
            z.add_dir(&e.name, e.mtime)?;
            continue;
        }
        // Open without following a symlink swapped in since the walk.
        match fs::symlink_metadata(&e.abs) {
            Ok(m) if m.is_file() => {}
            _ => continue,
        }
        let mut f = match fs::File::open(&e.abs) {
            Ok(f) => f,
            Err(_) => continue,
        };
        z.add_file(&e.name, e.mtime, &mut f, e.size)?;
    }
    z.finish()
}

// ---------- scope ----------

/// Real path and archive name of the folder `client` asks for. The owner may export any folder
/// (the root as "Notes"); a folder share its folder and the folders inside it; a page share or a
/// shared file nothing. (A person share's whole set of items: see `zip_entries`.)
pub fn zip_target(st: &AppState, scope: &Scope, client: &str) -> ApiResult<(String, String)> {
    if scope.legacy_file() {
        return Err(ApiError::forbidden("Only folders can be exported as a zip."));
    }
    let real = scope.to_real(client)?;
    let abs = resolve(&st.root, &real)?;
    let meta = fs::symlink_metadata(&abs).map_err(|_| ApiError::not_found("not found"))?;
    if !meta.is_dir() {
        return Err(ApiError::bad("not a folder"));
    }
    // A person's item exports under its own label.
    let label = scope.root_of(&real).filter(|r| r.real == real && !r.label.is_empty()).map(|r| r.label.clone());
    let name = label.unwrap_or_else(|| if real.is_empty() { "Notes".to_string() } else { basename(&real).to_string() });
    Ok((real, name))
}

/// Name of the zip of a person's whole share.
pub const PERSON_ZIP: &str = "Shared with you";

/// Archive entries and name for `client`. For a person share's virtual root (""), every item:
/// each folder item a top-level folder, each file item a top-level file. A folder never takes
/// along the items nested inside it; those are entries of their own.
pub fn zip_entries(st: &AppState, scope: &Scope, client: &str) -> ApiResult<(Vec<Entry>, String)> {
    let mut entries = Vec::new();
    let one = |entries: &mut Vec<Entry>, abs: &Path, name: &str, real: &str| -> ApiResult<()> {
        let mtime = fs::metadata(abs).map(|m| mtime_of(&m)).unwrap_or(0);
        entries.push(Entry { name: format!("{name}/"), abs: abs.to_path_buf(), dir: true, size: 0, mtime });
        let start = entries.len();
        collect(abs, name, entries)?;
        // nothing from inside a folder still locked to this request
        let locked: Vec<PathBuf> = scope.locked.iter().filter_map(|l| resolve(&st.root, l).ok()).collect();
        if !locked.is_empty() {
            let tail = entries.split_off(start);
            entries.extend(tail.into_iter().filter(|e| !locked.iter().any(|l| e.abs.starts_with(l))));
        }
        // Skip what belongs to a deeper item.
        if let Some(i) = scope.root_idx(real) {
            let nested: Vec<PathBuf> = scope.nested_in(i).into_iter().filter(|n| is_at_or_under(n, real)).filter_map(|n| resolve(&st.root, n).ok()).collect();
            if !nested.is_empty() {
                let tail = entries.split_off(start);
                entries.extend(tail.into_iter().filter(|e| !nested.iter().any(|n| e.abs.starts_with(n))));
            }
        }
        Ok(())
    };
    if scope.is_virtual() && clean(client)?.is_empty() {
        for r in &scope.roots {
            let Ok(abs) = resolve(&st.root, &r.real) else { continue };
            let Ok(meta) = fs::symlink_metadata(&abs) else { continue };
            if r.file {
                if meta.is_file() {
                    entries.push(Entry { name: r.label.clone(), abs, dir: false, size: meta.len(), mtime: mtime_of(&meta) });
                }
            } else if meta.is_dir() {
                one(&mut entries, &abs, &r.label, &r.real)?;
            }
        }
        return Ok((entries, PERSON_ZIP.to_string()));
    }
    let (real, name) = zip_target(st, scope, client)?;
    let abs = resolve(&st.root, &real)?;
    one(&mut entries, &abs, &name, &real)?;
    Ok((entries, name))
}

// ---------- the response ----------

/// `Write` into a channel of body chunks; a closed channel (the client went away) is an error,
/// which stops the writer.
struct ChanWriter {
    tx: mpsc::Sender<io::Result<Bytes>>,
    buf: Vec<u8>,
}

impl ChanWriter {
    fn send(&mut self) -> io::Result<()> {
        if self.buf.is_empty() {
            return Ok(());
        }
        let chunk = Bytes::from(std::mem::replace(&mut self.buf, Vec::with_capacity(CHUNK)));
        self.tx.blocking_send(Ok(chunk)).map_err(|_| io::Error::from(io::ErrorKind::BrokenPipe))
    }
}

impl Write for ChanWriter {
    fn write(&mut self, b: &[u8]) -> io::Result<usize> {
        self.buf.extend_from_slice(b);
        if self.buf.len() >= CHUNK {
            self.send()?;
        }
        Ok(b.len())
    }
    fn flush(&mut self) -> io::Result<()> {
        self.send()
    }
}

struct ChanBody {
    rx: mpsc::Receiver<io::Result<Bytes>>,
}

impl http_body::Body for ChanBody {
    type Data = Bytes;
    type Error = io::Error;

    fn poll_frame(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Result<Frame<Bytes>, io::Error>>> {
        match self.rx.poll_recv(cx) {
            Poll::Ready(Some(Ok(b))) => Poll::Ready(Some(Ok(Frame::data(b)))),
            Poll::Ready(Some(Err(e))) => Poll::Ready(Some(Err(e))),
            Poll::Ready(None) => Poll::Ready(None),
            Poll::Pending => Poll::Pending,
        }
    }
}

#[derive(Deserialize)]
pub struct ZipQuery {
    #[serde(default)]
    path: String,
    /// Share token, for a plain download link (it can't send headers).
    #[serde(default)]
    s: Option<String>,
    #[serde(default)]
    check: Option<String>,
}

pub async fn get_zip(State(st): St, headers: HeaderMap, Q(q): Q<ZipQuery>) -> ApiResult<Response> {
    let scope = st.scope_with_token(&headers, q.s.as_deref())?;
    let st2 = st.clone();
    let (entries, name) = blocking(move || {
        zip_entries(&st2, &scope, &q.path)
    })
    .await?;
    let bytes = check_limits(&entries)?;
    if q.check.as_deref().is_some_and(|v| matches!(v, "1" | "true" | "yes")) {
        let files = entries.iter().filter(|e| !e.dir).count();
        return Ok(Json(json!({ "name": name, "files": files, "folders": entries.len() - files, "bytes": bytes })).into_response());
    }
    let disp = crate::files::disposition(false, &format!("{name}.zip"));
    let (tx, rx) = mpsc::channel::<io::Result<Bytes>>(8);
    tokio::task::spawn_blocking(move || {
        let w = ChanWriter { tx: tx.clone(), buf: Vec::with_capacity(CHUNK) };
        if let Err(e) = write_zip(w, &entries)
            && e.kind() != io::ErrorKind::BrokenPipe {
                eprintln!("export: zip of {name} failed: {e}");
                let _ = tx.blocking_send(Err(e));
            }
    });
    let mut h = HeaderMap::new();
    h.insert(header::CONTENT_TYPE, HeaderValue::from_static("application/zip"));
    h.insert(header::CONTENT_DISPOSITION, HeaderValue::from_str(&disp).unwrap_or_else(|_| HeaderValue::from_static("attachment")));
    Ok((StatusCode::OK, h, Body::new(ChanBody { rx })).into_response())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::shares::{Perm, Share};

    fn u16at(b: &[u8], i: usize) -> u16 {
        u16::from_le_bytes([b[i], b[i + 1]])
    }
    fn u32at(b: &[u8], i: usize) -> u32 {
        u32::from_le_bytes([b[i], b[i + 1], b[i + 2], b[i + 3]])
    }

    #[derive(Debug)]
    struct Parsed {
        name: String,
        flags: u16,
        crc: u32,
        data: Vec<u8>,
        dos: (u16, u16),
        ext_mtime: u32,
        attrs: u32,
    }

    /// Read an archive back through its central directory, checking every structure on the way.
    fn parse(z: &[u8]) -> Vec<Parsed> {
        let e = z.len() - 22;
        assert_eq!(u32at(z, e), 0x0605_4b50, "end of central directory");
        let (n, cd_len, cd_at) = (u16at(z, e + 10) as usize, u32at(z, e + 12) as usize, u32at(z, e + 16) as usize);
        assert_eq!(u16at(z, e + 8) as usize, n);
        assert_eq!(cd_at + cd_len, e, "central directory ends at the EOCD");
        let mut out = Vec::new();
        let mut p = cd_at;
        for _ in 0..n {
            assert_eq!(u32at(z, p), 0x0201_4b50, "central header");
            let flags = u16at(z, p + 8);
            assert_eq!(u16at(z, p + 10), 0, "STORE");
            let dos = (u16at(z, p + 12), u16at(z, p + 14));
            let (crc, csize, usize_) = (u32at(z, p + 16), u32at(z, p + 20), u32at(z, p + 24));
            assert_eq!(csize, usize_);
            let (nl, xl, cl) = (u16at(z, p + 28) as usize, u16at(z, p + 30) as usize, u16at(z, p + 32) as usize);
            let attrs = u32at(z, p + 38);
            let lo = u32at(z, p + 42) as usize;
            let name = std::str::from_utf8(&z[p + 46..p + 46 + nl]).expect("utf-8 name").to_string();
            let x = &z[p + 46 + nl..p + 46 + nl + xl];
            assert_eq!(u16at(x, 0), 0x5455);
            let ext_mtime = u32at(x, 5);
            // the local header agrees
            assert_eq!(u32at(z, lo), 0x0403_4b50, "local header of {name}");
            assert_eq!(u16at(z, lo + 6), flags);
            assert_eq!((u16at(z, lo + 10), u16at(z, lo + 12)), dos);
            let (lnl, lxl) = (u16at(z, lo + 26) as usize, u16at(z, lo + 28) as usize);
            assert_eq!(&z[lo + 30..lo + 30 + lnl], name.as_bytes());
            let start = lo + 30 + lnl + lxl;
            let data = z[start..start + csize as usize].to_vec();
            if flags & FLAG_DESCRIPTOR != 0 {
                let d = start + csize as usize;
                assert_eq!(u32at(z, d), 0x0807_4b50, "data descriptor of {name}");
                assert_eq!((u32at(z, d + 4), u32at(z, d + 8), u32at(z, d + 12)), (crc, csize, csize));
            }
            assert_eq!(crc32(&data), crc, "crc of {name}");
            out.push(Parsed { name, flags, crc, data, dos, ext_mtime, attrs });
            p += 46 + nl + xl + cl;
        }
        assert_eq!(p, e);
        out
    }

    #[test]
    fn crc_reference_values() {
        assert_eq!(crc32(b""), 0);
        assert_eq!(crc32(b"123456789"), 0xCBF4_3926);
        assert_eq!(crc32(b"The quick brown fox jumps over the lazy dog"), 0x414F_A339);
        // chunked = whole
        assert_eq!(crc32_update(crc32(b"12345"), b"6789"), 0xCBF4_3926);
    }

    #[test]
    fn dos_times() {
        // 2026-11-23 13:45:58 UTC
        let (t, d) = dos_time(1_795_441_558);
        assert_eq!((d >> 9, (d >> 5) & 15, d & 31), (46, 11, 23));
        assert_eq!((t >> 11, (t >> 5) & 63, (t & 31) * 2), (13, 45, 58));
        // 2000-02-29 00:00:00
        let (t, d) = dos_time(951_782_400);
        assert_eq!((d >> 9, (d >> 5) & 15, d & 31, t), (20, 2, 29, 0));
        // before 1980 clamps to 1980-01-01
        assert_eq!(dos_time(0), (0, (1 << 5) | 1));
    }

    fn vault(tag: &str) -> (PathBuf, AppState) {
        let d = std::env::temp_dir().join(format!("burrow-zip-{tag}-{}", crate::auth::random_hex(6)));
        for sub in ["Projects/Ünïcode 日本", "Projects/empty", "Other"] {
            fs::create_dir_all(d.join(sub)).unwrap();
        }
        let d = d.canonicalize().unwrap();
        fs::write(d.join("Projects/Plan.md"), "# Plan\n").unwrap();
        fs::write(d.join("Projects/Ünïcode 日本/Café.md"), "é").unwrap();
        fs::write(d.join("Projects/pic.png"), vec![7u8; 200_000]).unwrap();
        fs::write(d.join("Projects/.hidden.md"), "secret").unwrap();
        fs::create_dir_all(d.join("Projects/.obsidian")).unwrap();
        fs::write(d.join("Projects/.obsidian/x.json"), "{}").unwrap();
        fs::write(d.join("Other/Secret.md"), "secret").unwrap();
        fs::write(d.join("Top.md"), "top").unwrap();
        let st = crate::test_state(&d);
        (d, st)
    }

    fn zip_of(st: &AppState, scope: &Scope, client: &str) -> ApiResult<Vec<Parsed>> {
        let (real, name) = zip_target(st, scope, client)?;
        let abs = resolve(&st.root, &real)?;
        let mut entries = vec![Entry { name: format!("{name}/"), abs: abs.clone(), dir: true, size: 0, mtime: 0 }];
        collect(&abs, &name, &mut entries).unwrap();
        check_limits(&entries)?;
        let bytes = write_zip(Vec::new(), &entries).unwrap();
        assert!(bytes.len() as u64 <= archive_size(&entries));
        Ok(parse(&bytes))
    }

    fn share(path: &str, is_dir: bool, perm: Perm) -> Scope {
        Scope::for_share(&Share { token: "tok".into(), path: path.into(), is_dir, perm, expires_at: None, password: None, created_at: 0, name: None, items: Vec::new(), by: None, claimed: None, to_remote: None, to_account: None, taken: None, invite: false })
    }

    #[test]
    fn folder_archive_structure() {
        let (d, st) = vault("tree");
        let z = zip_of(&st, &Scope::owner(), "Projects").unwrap();
        let names: Vec<_> = z.iter().map(|p| p.name.as_str()).collect();
        assert_eq!(names, ["Projects/", "Projects/empty/", "Projects/Ünïcode 日本/", "Projects/Ünïcode 日本/Café.md", "Projects/pic.png", "Projects/Plan.md"]);
        for p in &z {
            assert!(p.flags & FLAG_UTF8 != 0, "utf-8 flag on {}", p.name);
            assert_eq!(p.name.ends_with('/'), p.attrs & 0x10 != 0);
        }
        let get = |n: &str| z.iter().find(|p| p.name == n).unwrap();
        assert_eq!(get("Projects/Ünïcode 日本/Café.md").data, "é".as_bytes());
        assert_eq!(get("Projects/pic.png").data, vec![7u8; 200_000]);
        assert_eq!(get("Projects/Plan.md").crc, crc32(b"# Plan\n"));
        // the mtime: DOS fields and the exact Unix time agree with the file's
        let m = mtime_of(&fs::metadata(d.join("Projects/Plan.md")).unwrap());
        assert_eq!(get("Projects/Plan.md").ext_mtime as u64, m);
        assert_eq!(get("Projects/Plan.md").dos, dos_time(m));
        // the root exports as "Notes", without .burrow and other dotfiles
        let all = zip_of(&st, &Scope::owner(), "").unwrap();
        assert_eq!(all[0].name, "Notes/");
        assert!(all.iter().any(|p| p.name == "Notes/Other/Secret.md") && all.iter().any(|p| p.name == "Notes/Top.md"));
        assert!(!all.iter().any(|p| p.name.contains("/.")), "dotfiles excluded");
        let _ = fs::remove_dir_all(&d);
    }

    #[cfg(unix)]
    #[test]
    fn symlinks_are_skipped() {
        let (d, st) = vault("link");
        let outside = std::env::temp_dir().join(format!("burrow-zip-out-{}", crate::auth::random_hex(6)));
        fs::create_dir_all(&outside).unwrap();
        fs::write(outside.join("passwd"), "root").unwrap();
        std::os::unix::fs::symlink(&outside, d.join("Projects/escape")).unwrap();
        std::os::unix::fs::symlink(outside.join("passwd"), d.join("Projects/file-link.md")).unwrap();
        std::os::unix::fs::symlink(d.join("Other"), d.join("Projects/inner-link")).unwrap();
        let z = zip_of(&st, &Scope::owner(), "Projects").unwrap();
        assert!(z.iter().all(|p| !p.name.contains("escape") && !p.name.contains("link")), "{:?}", z.iter().map(|p| &p.name).collect::<Vec<_>>());
        // a symlinked folder can't be the export target either
        assert!(zip_of(&st, &Scope::owner(), "Projects/escape").is_err());
        assert!(zip_of(&st, &Scope::owner(), "Projects/inner-link").is_err());
        let _ = fs::remove_dir_all(&d);
        let _ = fs::remove_dir_all(&outside);
    }

    #[test]
    fn scope_and_traversal() {
        let (d, st) = vault("scope");
        // folder shares (read or edit): their folder and below, nothing else
        for perm in [Perm::Read, Perm::Edit] {
            let s = share("Projects", true, perm);
            let z = zip_of(&st, &s, "").unwrap();
            assert_eq!(z[0].name, "Projects/");
            assert!(!z.iter().any(|p| p.name.contains("Secret")));
            assert_eq!(zip_of(&st, &s, "Ünïcode 日本").unwrap()[0].name, "Ünïcode 日本/");
            for bad in ["../Other", "..", "../../etc", ".obsidian", "Plan.md"] {
                assert!(zip_of(&st, &s, bad).is_err(), "{bad}");
            }
        }
        // page shares and shared files have no zip
        assert_eq!(zip_of(&st, &share("Projects/Plan.md", false, Perm::Edit), "").unwrap_err().status, 403);
        assert_eq!(zip_of(&st, &share("Projects/pic.png", false, Perm::Read), "").unwrap_err().status, 403);
        // the owner: anything but traversal, dotfolders and files
        for bad in ["../", "a/../../x", ".burrow", "Projects/.obsidian"] {
            assert!(zip_of(&st, &Scope::owner(), bad).is_err(), "{bad}");
        }
        assert_eq!(zip_of(&st, &Scope::owner(), "Top.md").unwrap_err().status, 400);
        assert_eq!(zip_of(&st, &Scope::owner(), "Missing").unwrap_err().status, 404);
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn limits() {
        let e = |n: usize, size: u64| (0..n).map(|i| Entry { name: format!("f{i}"), abs: PathBuf::new(), dir: false, size, mtime: 0 }).collect::<Vec<_>>();
        assert!(check_limits(&e(MAX_ENTRIES, 1)).is_ok());
        assert_eq!(check_limits(&e(MAX_ENTRIES + 1, 1)).unwrap_err().status, 413);
        assert_eq!(check_limits(&e(1, MAX_BYTES)).unwrap_err().status, 413);
        assert!(check_limits(&e(2, 1 << 31)).is_err());
        assert!(check_limits(&e(1, (1 << 31) - 1)).is_ok());
    }

    #[test]
    fn empty_archive() {
        let z = write_zip(Vec::new(), &[]).unwrap();
        assert_eq!(z.len(), 22);
        assert!(parse(&z).is_empty());
    }
}
