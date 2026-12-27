//! Nightly backups: everything in the notes folder, `.burrow` included, as one
//! `burrow-<date>-<time>.tar.gz` in `BURROW_BACKUP_DIR`, or else in `backups` next to the notes. It holds a `notes/` folder with owners, modes and
//! times, so it's restored as docs/self-hosting.md says.
//!
//! The copies themselves say when the last one was made, so nothing else is stored: one is due when
//! the newest is from before the last 3:00 at night, also when Burrow was off at the time.

use std::collections::HashSet;
use std::fs;
use std::io::{self, BufWriter, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, UNIX_EPOCH};

use axum::Json;
use axum::extract::State;
use axum::http::HeaderMap;
use flate2::Compression;
use flate2::write::GzEncoder;
use jiff::civil::DateTime;
use jiff::tz::TimeZone;
use serde_json::{Value, json};

use crate::api::{St, blocking};
use crate::AppState;
use crate::error::{ApiError, ApiResult};
use crate::shares::TO_OWNER;
use crate::util::now_ms;

const HOUR: i8 = 3;
/// The newest copy of each of the last 7 days that have one, and of the last 4 weeks.
const DAYS: usize = 7;
const WEEKS: usize = 4;
const RETRY: u64 = 60 * 60 * 1000;
const NAME: &str = "burrow-%Y-%m-%d-%H%M.tar.gz";

#[derive(Default)]
pub struct Backup {
    pub dir: Option<PathBuf>,
    now: Mutex<Now>,
}

#[derive(Default)]
struct Now {
    running: bool,
    /// What went wrong last time, and when.
    error: Option<(String, u64)>,
}

impl Backup {
    pub fn new(setting: Option<String>, root: &Path) -> Self {
        Self { dir: folder(setting.as_deref().map_or("", str::trim), root), ..Default::default() }
    }
}

fn folder(setting: &str, root: &Path) -> Option<PathBuf> {
    match setting {
        "off" => None,
        "" => {
            let parent = root.parent()?;
            let dir = parent.join("backups");
            // in Docker that's /backups: only there when it's a volume, and a folder made inside the
            // container would be gone with its next update
            if parent.parent().is_none() {
                return dir.is_dir().then_some(dir);
            }
            // one that can't be made is reported by the first backup
            let _ = fs::create_dir(&dir);
            Some(dir)
        }
        d => Some(d.into()),
    }
}

// ---------------------------------------------------------------- the archive

fn octal(field: &mut [u8], n: u64) {
    let width = field.len() - 1;
    let s = format!("{n:0width$o}");
    if s.len() <= width {
        field[..width].copy_from_slice(s.as_bytes());
    } else {
        // too big for octal digits (a file of 8 GB): a binary number, as GNU tar writes it
        field.fill(0);
        let at = field.len() - 8;
        field[at..].copy_from_slice(&n.to_be_bytes());
        field[0] = 0x80;
    }
}

struct Entry<'a> {
    name: &'a [u8],
    link: &'a [u8],
    kind: u8,
    size: u64,
    mtime: u64,
    mode: u32,
    ids: (u32, u32),
}

fn pad(w: &mut impl Write, size: u64) -> io::Result<()> {
    w.write_all(&[0; 512][..(size.next_multiple_of(512) - size) as usize])
}

fn header(w: &mut impl Write, e: &Entry) -> io::Result<()> {
    // a name that doesn't fit its field goes before the entry, as one of its own
    for (kind, long) in [(b'K', e.link), (b'L', e.name)] {
        if long.len() > 100 {
            let size = long.len() as u64 + 1;
            header(w, &Entry { name: b"././@LongLink", link: b"", kind, size, mtime: 0, mode: 0o644, ids: (0, 0) })?;
            w.write_all(long)?;
            w.write_all(&[0])?;
            pad(w, size)?;
        }
    }
    let mut h = [0u8; 512];
    let mut text = |at: usize, s: &[u8]| {
        let n = s.len().min(100);
        h[at..at + n].copy_from_slice(&s[..n]);
    };
    text(0, e.name);
    text(157, e.link);
    text(257, b"ustar  ");
    octal(&mut h[100..108], e.mode.into());
    octal(&mut h[108..116], e.ids.0.into());
    octal(&mut h[116..124], e.ids.1.into());
    octal(&mut h[124..136], e.size);
    octal(&mut h[136..148], e.mtime);
    h[156] = e.kind;
    h[148..156].fill(b' ');
    let sum: u32 = h.iter().map(|b| u32::from(*b)).sum();
    octal(&mut h[148..155], sum.into());
    w.write_all(&h)
}

#[cfg(unix)]
fn mode_and_ids(m: &fs::Metadata) -> (u32, (u32, u32)) {
    use std::os::unix::fs::MetadataExt;
    (m.mode() & 0o7777, (m.uid(), m.gid()))
}
#[cfg(not(unix))]
fn mode_and_ids(m: &fs::Metadata) -> (u32, (u32, u32)) {
    (if m.is_dir() { 0o755 } else { 0o644 }, (0, 0))
}

#[cfg(unix)]
fn bytes(p: &Path) -> Vec<u8> {
    use std::os::unix::ffi::OsStrExt;
    p.as_os_str().as_bytes().to_vec()
}
#[cfg(not(unix))]
fn bytes(p: &Path) -> Vec<u8> {
    p.to_string_lossy().replace('\\', "/").into_bytes()
}

/// An error about a note, not about the backup folder.
fn reading(p: &Path, e: io::Error) -> io::Error {
    io::Error::other(format!("Couldn’t read {}: {e}", p.display()))
}

/// Add `abs` to the archive as `name`, with everything in it. What's gone by the time it's read (a
/// page moved or saved meanwhile) isn't an error.
fn add<W: Write>(w: &mut W, abs: &Path, name: &Path) -> io::Result<()> {
    let gone = |e: &io::Error| e.kind() == io::ErrorKind::NotFound;
    let meta = match fs::symlink_metadata(abs) {
        Err(e) if gone(&e) => return Ok(()),
        r => r.map_err(|e| reading(abs, e))?,
    };
    let write = |w: &mut W, m: &fs::Metadata, name: &[u8], link: &[u8], kind: u8, size: u64| {
        let (mode, ids) = mode_and_ids(m);
        let mtime = m.modified().ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map_or(0, |d| d.as_secs());
        header(w, &Entry { name, link, kind, size, mtime, mode, ids })
    };
    let mut path = bytes(name);
    if meta.is_symlink() {
        let to = fs::read_link(abs).map_err(|e| reading(abs, e))?;
        return write(w, &meta, &path, &bytes(&to), b'2', 0);
    }
    if meta.is_dir() {
        path.push(b'/');
        write(w, &meta, &path, b"", b'5', 0)?;
        let list = match fs::read_dir(abs) {
            Err(e) if gone(&e) => return Ok(()),
            r => r.map_err(|e| reading(abs, e))?,
        };
        // in order: a page's kept versions next to each other compress to little more than one
        let mut names = list.map(|e| e.map(|e| e.file_name())).collect::<io::Result<Vec<_>>>().map_err(|e| reading(abs, e))?;
        names.sort_unstable();
        for n in names {
            add(w, &abs.join(&n), &name.join(&n))?;
        }
        return Ok(());
    }
    if !meta.is_file() {
        return Ok(());
    }
    let mut f = match fs::File::open(abs) {
        Err(e) if gone(&e) => return Ok(()),
        r => r.map_err(|e| reading(abs, e))?,
    };
    // the opened file's own size: the one of that name may have been replaced since
    let meta = f.metadata().map_err(|e| reading(abs, e))?;
    write(w, &meta, &path, b"", b'0', meta.len())?;
    let (mut left, mut buf) = (meta.len(), vec![0; 64 * 1024]);
    while left > 0 {
        let want = left.min(buf.len() as u64) as usize;
        let n = match f.read(&mut buf[..want]) {
            // another program made it shorter meanwhile: the header has already said how long it is
            Ok(0) => {
                buf.fill(0);
                want
            }
            Ok(n) => n,
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(reading(abs, e)),
        };
        w.write_all(&buf[..n])?;
        left -= n as u64;
    }
    pad(w, meta.len())
}

// ---------------------------------------------------------------- the folder of copies

/// When the copy called `name` was made. Nothing for any other file: those are never touched.
fn made(name: &str) -> Option<DateTime> {
    let t = DateTime::strptime(NAME, name).ok()?;
    (t.strftime(NAME).to_string() == name).then_some(t)
}

/// The copies in `dir`, newest first, with their sizes.
fn copies(dir: &Path) -> io::Result<Vec<(DateTime, u64)>> {
    let mut v = Vec::new();
    for e in fs::read_dir(dir)? {
        let e = e?;
        if let Some(t) = e.file_name().to_str().and_then(made)
            && let Ok(m) = e.metadata()
            && m.is_file()
        {
            v.push((t, m.len()));
        }
    }
    v.sort_unstable_by(|a, b| b.cmp(a));
    Ok(v)
}

/// Which of `all` (newest first) to delete.
fn thin(all: &[DateTime]) -> Vec<DateTime> {
    let (mut days, mut weeks) = (HashSet::new(), HashSet::new());
    all.iter()
        .filter(|t| {
            let w = t.date().iso_week_date();
            let day = days.len() < DAYS && days.insert(t.date());
            let week = weeks.len() < WEEKS && weeks.insert((w.year(), w.week()));
            !(day || week)
        })
        .copied()
        .collect()
}

/// Is a copy due at `now`, with `newest` as the last one?
fn due(newest: Option<DateTime>, now: DateTime) -> bool {
    let tonight = now.date().at(HOUR, 0, 0, 0);
    let last = if now >= tonight { tonight } else { tonight.saturating_sub(jiff::Span::new().days(1)) };
    newest.is_none_or(|t| t < last)
}

/// Copy `root` into `dir`, then delete the copies that are no longer kept.
fn make(root: &Path, dir: &Path, now: DateTime) -> io::Result<()> {
    if fs::canonicalize(dir)?.starts_with(root) {
        return Err(io::Error::other("The backup folder is inside the notes folder. Choose one outside it."));
    }
    let name = now.strftime(NAME).to_string();
    let part = |n: &str| format!(".{n}.part");
    // left by a run that was cut short
    for e in fs::read_dir(dir)?.flatten() {
        if e.file_name().to_str().and_then(|n| n.strip_prefix('.')?.strip_suffix(".part")).is_some_and(|n| made(n).is_some()) {
            let _ = fs::remove_file(e.path());
        }
    }
    let tmp = dir.join(part(&name));
    let res = (|| {
        let mut opts = fs::OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let mut w = GzEncoder::new(BufWriter::with_capacity(256 * 1024, opts.open(&tmp)?), Compression::default());
        add(&mut w, root, Path::new("notes"))?;
        w.write_all(&[0; 1024])?;
        w.finish()?.into_inner().map_err(|e| e.into_error())?.sync_all()?;
        fs::rename(&tmp, dir.join(&name))
    })();
    if res.is_err() {
        let _ = fs::remove_file(&tmp);
        return res;
    }
    let all: Vec<_> = copies(dir)?.into_iter().map(|c| c.0).collect();
    for old in thin(&all) {
        fs::remove_file(dir.join(old.strftime(NAME).to_string()))?;
    }
    Ok(())
}

/// `e` for the owner to read.
fn explain(e: &io::Error, dir: &Path, root: &Path) -> String {
    let d = dir.display();
    match e.kind() {
        io::ErrorKind::NotFound => format!("The folder {d} doesn’t exist."),
        io::ErrorKind::PermissionDenied => {
            let owner = fs::metadata(root).map(|m| mode_and_ids(&m).1).map(|(u, g)| format!(" ({u}:{g})")).unwrap_or_default();
            format!("Burrow isn’t allowed to write in {d}. Give that folder the same owner as your notes{owner}.")
        }
        io::ErrorKind::ReadOnlyFilesystem => format!("{d} is read-only."),
        io::ErrorKind::StorageFull | io::ErrorKind::QuotaExceeded => format!("There’s no space left in {d}."),
        _ => e.to_string(),
    }
}

// ---------------------------------------------------------------- when

fn here(zone: TimeZone) -> DateTime {
    jiff::Timestamp::now().to_zoned(zone).datetime()
}

/// Make a copy now, unless one is being made. The owner hears about it when backups stop working.
fn run(st: &AppState) {
    let Some(dir) = &st.backup.dir else { return };
    {
        let mut n = st.backup.now.lock().unwrap();
        if n.running {
            return;
        }
        n.running = true;
    }
    let error = make(&st.root, dir, here(crate::notify::zone_of(st, TO_OWNER))).err().map(|e| explain(&e, dir, &st.root));
    let worked_before = {
        let mut n = st.backup.now.lock().unwrap();
        n.running = false;
        std::mem::replace(&mut n.error, error.clone().map(|e| (e, now_ms()))).is_none()
    };
    if let Some(e) = error {
        eprintln!("backup: {e}");
        if worked_before {
            crate::notify::backup_failed(st, &e);
        }
    }
}

fn check(st: &AppState) {
    let Some(dir) = &st.backup.dir else { return };
    if st.backup.now.lock().unwrap().error.as_ref().is_some_and(|(_, at)| now_ms().saturating_sub(*at) < RETRY) {
        return;
    }
    let now = here(crate::notify::zone_of(st, TO_OWNER));
    // a folder that can't be read is due too, and `run` tells what's wrong with it
    let newest = copies(dir).ok().and_then(|v| v.into_iter().map(|c| c.0).find(|t| *t <= now));
    if due(newest, now) {
        run(st);
    }
}

/// On a thread of its own, which a restart doesn't wait for.
pub fn start(st: Arc<AppState>) {
    if st.backup.dir.is_some() {
        std::thread::spawn(move || {
            loop {
                check(&st);
                std::thread::sleep(Duration::from_secs(60));
            }
        });
    }
}

// ---------------------------------------------------------------- API (owner)

fn status(st: &AppState) -> Value {
    let Some(dir) = &st.backup.dir else { return json!({ "on": false }) };
    let zone = crate::notify::zone_of(st, TO_OWNER);
    let ms = |t: DateTime| t.to_zoned(zone.clone()).map_or(0, |z| z.timestamp().as_millisecond());
    let (list, unread) = match copies(dir) {
        Ok(v) => (v, None),
        Err(e) => (Vec::new(), Some(explain(&e, dir, &st.root))),
    };
    let n = st.backup.now.lock().unwrap();
    json!({
        "on": true, "dir": dir, "running": n.running, "count": list.len(),
        "last": list.first().map(|(t, size)| json!({ "at": ms(*t), "size": size })), "oldest": list.last().map(|(t, _)| ms(*t)),
        "error": n.error.as_ref().map(|e| e.0.clone()).or(unread),
    })
}

/// `GET /api/backup`: whether backups are on, the last one and what went wrong.
pub async fn get(State(st): St, headers: HeaderMap) -> ApiResult<Json<Value>> {
    st.require_owner(&headers)?;
    Ok(Json(blocking(move || Ok(status(&st))).await?))
}

/// `POST /api/backup`: make one now. Answers at once; `running` tells when it's done.
pub async fn post(State(st): St, headers: HeaderMap) -> ApiResult<Json<Value>> {
    st.require_owner(&headers)?;
    if st.backup.dir.is_none() {
        return Err(ApiError::bad("backups are off"));
    }
    let s = st.clone();
    std::thread::spawn(move || run(&s));
    // so that the answer already says it's running, or done
    tokio::time::sleep(Duration::from_millis(50)).await;
    Ok(Json(blocking(move || Ok(status(&st))).await?))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn at(s: &str) -> DateTime {
        s.parse().unwrap()
    }

    #[test]
    fn next_to_the_notes_unless_set() {
        let d = std::env::temp_dir().join(format!("burrow-bk-{}", crate::auth::random_hex(6)));
        fs::create_dir_all(d.join("notes")).unwrap();
        assert_eq!(folder("off", &d.join("notes")), None);
        assert_eq!(folder("/mnt/x", &d.join("notes")), Some("/mnt/x".into()));
        assert!(!d.join("backups").exists());
        assert_eq!(folder("", &d.join("notes")), Some(d.join("backups")));
        assert!(d.join("backups").is_dir());
        // Docker without the volume
        assert_eq!(folder("", Path::new("/notes")), None);
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn due_once_a_night_and_after_a_night_off() {
        assert!(due(None, at("2026-12-26T12:00")));
        assert!(!due(Some(at("2026-12-26T03:00")), at("2026-12-26T12:00")));
        assert!(!due(Some(at("2026-12-26T03:00")), at("2026-12-27T02:59")));
        assert!(due(Some(at("2026-12-26T03:00")), at("2026-12-27T03:00")));
        assert!(due(Some(at("2026-12-26T18:00")), at("2026-12-27T03:00")));
        assert!(due(Some(at("2026-12-24T03:00")), at("2026-12-27T01:00")));
    }

    #[test]
    fn a_week_of_days_and_a_month_of_weeks_are_kept() {
        // every night for 60 days, thinned each time as it happens, and a second copy on the last day
        let mut all: Vec<DateTime> = Vec::new();
        let first = at("2026-11-01T03:00");
        for d in 0..60 {
            all.insert(0, first.checked_add(jiff::Span::new().days(d)).unwrap());
            let gone = thin(&all);
            all.retain(|t| !gone.contains(t));
        }
        all.insert(0, at("2026-12-30T15:30"));
        let gone = thin(&all);
        assert_eq!(gone, [at("2026-12-30T03:00")]);
        all.retain(|t| !gone.contains(t));
        let days: Vec<String> = all.iter().map(|t| t.strftime("%m-%d").to_string()).collect();
        assert_eq!(days, ["12-30", "12-29", "12-28", "12-27", "12-26", "12-25", "12-24", "12-20", "12-13"]);
        // after a long time off, what's there stays
        assert!(thin(&[at("2026-12-30T03:00"), at("2026-03-01T03:00"), at("2025-01-01T03:00")]).is_empty());
    }

    #[test]
    fn only_its_own_files_are_its_own() {
        assert_eq!(made("burrow-2026-12-26-0300.tar.gz"), Some(at("2026-12-26T03:00")));
        for n in ["burrow-2026-12-26-0300.tar", "burrow-2026-12-26-300.tar.gz", "burrow-2026-13-26-0300.tar.gz", "burrow-backup.tar.gz", "my burrow-2026-12-26-0300.tar.gz"] {
            assert_eq!(made(n), None, "{n}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn tar_unpacks_it_as_it_was() {
        use std::os::unix::fs::{MetadataExt, PermissionsExt, symlink};
        let d = fs::canonicalize(std::env::temp_dir()).unwrap().join(format!("burrow-tar-{}", crate::auth::random_hex(6)));
        let (root, out, back) = (d.join("notes"), d.join("out"), d.join("back"));
        let deep = format!("{}/{}", "Æbler og pærer ".repeat(5), "long name ".repeat(20));
        for p in [&root.join(&deep), &root.join("Empty"), &out, &back] {
            fs::create_dir_all(p).unwrap();
        }
        let files = [("a.md".to_string(), 0), ("b.md".to_string(), 512), ("🍐.png".to_string(), 200_001), (format!("{deep}/deep.md"), 13)];
        for (n, size) in &files {
            fs::write(root.join(n), (0..*size).map(|i| (i % 251) as u8).collect::<Vec<_>>()).unwrap();
        }
        fs::set_permissions(root.join("a.md"), fs::Permissions::from_mode(0o600)).unwrap();
        fs::File::open(root.join("b.md")).unwrap().set_modified(UNIX_EPOCH + Duration::from_secs(1_700_000_000)).unwrap();
        symlink("../elsewhere/".repeat(12), root.join("link")).unwrap();
        fs::write(out.join("mine.txt"), "x").unwrap();
        fs::write(out.join(".burrow-2026-12-25-0300.tar.gz.part"), "cut short").unwrap();
        make(&root, &out, at("2026-12-26T03:00")).unwrap();
        let tar = out.join("burrow-2026-12-26-0300.tar.gz");
        assert_eq!(fs::metadata(&tar).unwrap().mode() & 0o777, 0o600);
        assert!(out.join("mine.txt").exists() && fs::read_dir(&out).unwrap().count() == 2);

        assert!(std::process::Command::new("tar").arg("-xzpf").arg(&tar).arg("-C").arg(&back).status().unwrap().success());
        for (n, _) in &files {
            let (a, b) = (root.join(n), back.join("notes").join(n));
            assert!(fs::read(&a).unwrap() == fs::read(&b).unwrap(), "{n}");
            let (a, b) = (fs::metadata(a).unwrap(), fs::metadata(b).unwrap());
            assert_eq!((a.mode(), a.uid(), a.mtime()), (b.mode(), b.uid(), b.mtime()), "{n}");
        }
        assert!(back.join("notes/Empty").is_dir());
        assert_eq!(fs::read_link(root.join("link")).unwrap(), fs::read_link(back.join("notes/link")).unwrap());

        // it never copies into itself, and a file it can't read is named, with nothing half done left behind
        assert!(make(&root, &root.join("Empty"), at("2026-12-27T03:00")).unwrap_err().to_string().contains("inside the notes folder"));
        fs::set_permissions(root.join("b.md"), fs::Permissions::from_mode(0o000)).unwrap();
        if fs::read(root.join("b.md")).is_err() {
            assert!(make(&root, &out, at("2026-12-27T03:00")).unwrap_err().to_string().contains("b.md"));
            assert_eq!(fs::read_dir(&out).unwrap().count(), 2);
        }
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn sizes_past_8_gb_fit() {
        let mut f = [0u8; 12];
        octal(&mut f, 0o77777777777);
        assert_eq!(&f, b"77777777777\0");
        octal(&mut f, 0o77777777777 + 1);
        assert_eq!(f, [0x80, 0, 0, 0, 0, 0, 0, 2, 0, 0, 0, 0]);
    }
}
