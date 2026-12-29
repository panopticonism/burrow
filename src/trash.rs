//! Trash. A deleted item lives at `.burrow/trash/<id>`, where the id is
//! `<unix secs>-<name>` (or `<secs>-<n>-<name>` when that is taken). Next to it:
//! - `<id>.json`, a record of where it came from (`Record`), written before the
//!   item moves, so an item never sits in the trash without one;
//! - `<id>.history`, its version history (see `history::trashed`).
//!
//! Items deleted before records existed have no `.json`: they are listed with
//! their name at the top level as their path, and `legacy: true`.
//!
//! A user's deletes inside their private space go to their own trash,
//! `.burrow/spaces-trash/<user id>/`, laid out the same way.
//!
//! Everyone sees their own trash whole. Whoever may delete in a folder shared
//! with them also sees, and can restore, what was deleted there since it was
//! shared (and whatever they deleted themselves), wherever it's kept; only the
//! folder's owner deletes it for good. See `may_see`.

use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use axum::Json;
use axum::extract::State;
use axum::http::HeaderMap;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::AppState;
use crate::api::blocking;
use crate::error::{ApiError, ApiResult, J, Q};
use crate::history::{self, Writer, trash_sibling};
use crate::shares::Scope;
use crate::util::now_ms;
use crate::notes::{self, atomic_write, basename, clean, is_md, parent, resolve};

type St = State<Arc<AppState>>;

pub const DAY_MS: u64 = 86_400_000;
const MAX_ID: usize = 400;
const OWNER: &str = "owner";
/// Records are tiny; anything bigger is not one.
const MAX_RECORD: u64 = 64 * 1024;

/// `<id>.json`: where a trashed item came from.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct Record {
    /// Original real path.
    pub path: String,
    /// Unix ms.
    pub deleted_at: u64,
    /// `"owner"` or `"share:<first 8 chars of the token>"`.
    pub by: String,
    pub is_dir: bool,
    /// Bytes; the total of all files for a folder.
    pub size: u64,
    /// Only for the trash's owner and whoever deleted it: it was (or held) a password-locked
    /// folder, or its folder has since moved to where others can see it.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub private: bool,
}

fn with_suffix(p: &Path, suffix: &str) -> PathBuf {
    let mut s = p.as_os_str().to_owned();
    s.push(suffix);
    PathBuf::from(s)
}

/// The record sibling of trash entry `entry`.
pub fn record_path(entry: &Path) -> PathBuf {
    with_suffix(entry, ".json")
}

fn exists(p: &Path) -> bool {
    fs::symlink_metadata(p).is_ok()
}

fn read_record(entry: &Path) -> Option<Record> {
    let p = record_path(entry);
    let m = fs::symlink_metadata(&p).ok()?;
    if !m.is_file() || m.len() > MAX_RECORD {
        return None;
    }
    serde_json::from_slice(&fs::read(p).ok()?).ok()
}

/// (bytes, visible files) under `p`, without following symlinks.
pub fn usage(p: &Path) -> (u64, u64) {
    let Ok(m) = fs::symlink_metadata(p) else { return (0, 0) };
    if m.is_file() {
        return (m.len(), 1);
    }
    if !m.is_dir() {
        return (0, 0);
    }
    let (mut bytes, mut files) = (0, 0);
    for e in fs::read_dir(p).into_iter().flatten().flatten() {
        let (b, f) = usage(&e.path());
        bytes += b;
        if !e.file_name().to_string_lossy().starts_with('.') {
            files += f;
        }
    }
    (bytes, files)
}

/// `"<secs>-<rest>"` → (secs, rest).
fn stamp_of(id: &str) -> Option<(u64, &str)> {
    let (s, rest) = id.split_once('-')?;
    if s.is_empty() || s.len() > 20 || !s.bytes().all(|b| b.is_ascii_digit()) || rest.is_empty() {
        return None;
    }
    Some((s.parse().ok()?, rest))
}

/// A trash id from a client: `<digits>-<name>`, a single path segment.
pub fn valid_id(id: &str) -> bool {
    id.len() <= MAX_ID && !id.contains(['/', '\\', '\0']) && !id.chars().any(char::is_control) && stamp_of(id).is_some()
}

/// `name` in the trash is the record or history of another entry (or a record
/// left behind by an interrupted delete or restore).
fn is_aux(trash: &Path, name: &str) -> bool {
    if let Some(stem) = name.strip_suffix(".json") {
        if exists(&trash.join(stem)) {
            return true;
        }
        let p = trash.join(name);
        let rec = fs::symlink_metadata(&p)
            .ok()
            .filter(|m| m.is_file() && m.len() <= MAX_RECORD)
            .and_then(|_| serde_json::from_slice::<Record>(&fs::read(&p).ok()?).ok());
        return rec.is_some_and(|r| stamp_of(stem).is_some_and(|(_, rest)| rest.ends_with(basename(&r.path))));
    }
    if let Some(stem) = name.strip_suffix(".history") {
        let item = trash.join(stem);
        return exists(&item) || exists(&record_path(&item));
    }
    false
}

/// A trash name is free when neither it nor its siblings exist, and it can't
/// be read as the record or history of another entry.
fn free(trash: &Path, name: &str) -> bool {
    let p = trash.join(name);
    if exists(&p) || exists(&record_path(&p)) || exists(&trash_sibling(&p)) {
        return false;
    }
    for suffix in [".json", ".history"] {
        if let Some(stem) = name.strip_suffix(suffix) {
            let item = trash.join(stem);
            if exists(&item) || exists(&record_path(&item)) {
                return false;
            }
        }
    }
    true
}

/// Part of a delete (under the write lock): move `abs` (real path `real`) into
/// the trash, writing its record first. Returns the trash entry.
pub fn move_in(trash: &Path, real: &str, abs: &Path, by: &str, private: bool) -> ApiResult<PathBuf> {
    let meta = fs::symlink_metadata(abs).map_err(|_| ApiError::not_found("not found"))?;
    fs::create_dir_all(trash)?;
    let now = now_ms();
    let stamp = now / 1000;
    let name = basename(real);
    let mut id = format!("{stamp}-{name}");
    let mut n = 2;
    while !free(trash, &id) {
        id = format!("{stamp}-{n}-{name}");
        n += 1;
    }
    let dest = trash.join(&id);
    let is_dir = meta.is_dir();
    let size = if is_dir { usage(abs).0 } else { meta.len() };
    let rec = Record { path: real.into(), deleted_at: now, by: by.into(), is_dir, size, private };
    let side = record_path(&dest);
    atomic_write(&side, &serde_json::to_vec(&rec).map_err(io::Error::other)?)?;
    if let Err(e) = fs::rename(abs, &dest) {
        let _ = fs::remove_file(&side);
        return Err(e.into());
    }
    Ok(dest)
}

/// Original name of a legacy entry: the id without its stamp (and without the
/// `<n>-` an old same-second collision added, when the first one is there too).
fn legacy_path(trash: &Path, id: &str) -> String {
    let Some((stamp, rest)) = stamp_of(id) else { return id.into() };
    if let Some((n, tail)) = rest.split_once('-')
        && !tail.is_empty()
        && n.len() <= 3
        && n.bytes().all(|b| b.is_ascii_digit())
        && n.parse::<u32>().is_ok_and(|n| n >= 2)
    {
        let first = trash.join(format!("{stamp}-{tail}"));
        if exists(&first) || exists(&trash_sibling(&first)) {
            return tail.into();
        }
    }
    rest.into()
}

/// Ids of the items in the trash (no records, histories or temp files).
fn ids(trash: &Path) -> Vec<String> {
    let Ok(rd) = fs::read_dir(trash) else { return Vec::new() };
    rd.flatten()
        .filter(|e| e.file_type().is_ok_and(|t| !t.is_symlink()))
        .filter_map(|e| e.file_name().into_string().ok())
        .filter(|n| !n.starts_with('.') && valid_id(n) && !is_aux(trash, n))
        .collect()
}

/// Where `id` came from and when: (path, deleted_at ms, record).
fn origin(trash: &Path, id: &str) -> (String, u64, Option<Record>) {
    match read_record(&trash.join(id)) {
        Some(r) => (r.path.clone(), r.deleted_at, Some(r)),
        None => (legacy_path(trash, id), stamp_of(id).map_or(0, |(s, _)| s.saturating_mul(1000)), None),
    }
}

/// One trash item as listed by `GET /api/trash`.
fn describe(trash: &Path, id: &str) -> Option<(u64, Value)> {
    let abs = trash.join(id);
    let m = fs::symlink_metadata(&abs).ok()?;
    let is_dir = m.is_dir();
    let (path, deleted_at, rec) = origin(trash, id);
    let (bytes, files) = if is_dir { usage(&abs) } else { (m.len(), 1) };
    let by = rec.as_ref().map(|r| r.by.clone());
    let label = by.as_deref().map(|b| if b == OWNER { "You" } else { "Shared link" });
    let mut v = json!({
        "id": id,
        "name": basename(&path),
        "path": path,
        "deleted_at": deleted_at,
        "by": by,
        "label": label,
        "is_dir": is_dir,
        "size": rec.as_ref().map_or(bytes, |r| r.size),
        "legacy": rec.is_none(),
    });
    if is_dir {
        v["items"] = json!(files);
    }
    Some((deleted_at, v))
}

/// Who asks: their scope, how their own deletes are recorded, and the names of the others.
pub struct Viewer {
    scope: Scope,
    by: String,
    users: crate::users::Users,
}

impl Viewer {
    pub fn new(st: &AppState, scope: Scope) -> Self {
        Self { by: Writer::from_scope(&scope).by, users: st.users.lock().unwrap().clone(), scope }
    }

    fn own_trash(&self, st: &AppState) -> Option<PathBuf> {
        match &self.scope.user {
            Some(id) => Some(user_trash(st, id)),
            None => self.scope.is_owner().then(|| st.trash.clone()),
        }
    }

    /// Deleted by the viewer (a user's edits through a link they had before count as theirs).
    fn mine(&self, by: &str) -> bool {
        by == self.by || self.scope.user.as_deref().is_some_and(|id| self.users.user_of_writer(by).is_some_and(|u| u.id == id))
    }

    /// Whether an item of someone else's trash shows for the viewer: they may delete where it was,
    /// and it was deleted by them or since that folder was shared with them.
    fn may_see(&self, path: &str, rec: Option<&Record>) -> bool {
        let (Some(rec), Some(root)) = (rec, self.scope.root_of(path)) else { return false };
        self.scope.can_manage_at(path) && (self.mine(&rec.by) || (!rec.private && root.since.is_some_and(|t| rec.deleted_at >= t)))
    }

    /// Who deleted it, as the viewer sees them.
    fn label(&self, by: &str) -> String {
        if self.mine(by) {
            "You".into()
        } else if by == OWNER {
            format!("by {}", self.users.display_name(None))
        } else if let Some(u) = self.users.user_of_writer(by) {
            format!("by {}", u.name)
        } else if by.starts_with("user:") {
            "by a user".into()
        } else {
            "Shared link".into()
        }
    }
}

/// The trash of `by` (None: the owner).
fn trash_of(st: &AppState, by: Option<&str>) -> PathBuf {
    by.map_or_else(|| st.trash.clone(), |id| user_trash(st, id))
}

/// What the viewer sees, newest first. An item of their own trash keeps its plain id; one from a
/// shared folder is `<the shared folder's label>/<id>`.
pub fn list_for(st: &AppState, v: &Viewer) -> Vec<Value> {
    let mut all: Vec<(u64, String, Value)> = Vec::new();
    let mut add = |trash: &Path, id: String, client: String, path: String, by: Option<&str>, own: bool| {
        let Some((t, mut it)) = describe(trash, &id) else { return };
        it["id"] = json!(client);
        it["name"] = json!(basename(&path));
        it["path"] = json!(path);
        it["own"] = json!(own);
        it["label"] = json!(by.map(|b| v.label(b)));
        if !v.scope.is_owner() {
            it.as_object_mut().unwrap().remove("by"); // others' account ids
        }
        all.push((t, client, it));
    };
    if let Some(trash) = v.own_trash(st) {
        for id in ids(&trash) {
            let (path, _, rec) = origin(&trash, &id);
            if !v.scope.hidden(&path) {
                let shown = v.scope.to_client(&path).unwrap_or(path);
                add(&trash, id.clone(), id, shown, rec.as_ref().map(|r| r.by.as_str()), true);
            }
        }
    }
    let mut whose: Vec<Option<&str>> = v.scope.roots.iter().filter(|r| r.edit && !r.file && !r.vault && !r.own).map(|r| r.by.as_deref()).collect();
    whose.sort();
    whose.dedup();
    for by in whose {
        let trash = trash_of(st, by);
        for id in ids(&trash) {
            let (path, _, rec) = origin(&trash, &id);
            if v.may_see(&path, rec.as_ref())
                && !v.scope.hidden(&path)
                && let (Some(root), Some(shown)) = (v.scope.root_of(&path), v.scope.to_client(&path))
            {
                add(&trash, id.clone(), format!("{}/{id}", root.label), shown, rec.as_ref().map(|r| r.by.as_str()), false);
            }
        }
    }
    all.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| b.1.cmp(&a.1)));
    all.into_iter().map(|(_, _, v)| v).collect()
}

/// Entry `id` of `trash`.
fn entry(trash: &Path, id: &str) -> ApiResult<PathBuf> {
    if !valid_id(id) {
        return Err(ApiError::bad("invalid id"));
    }
    let abs = trash.join(id);
    let m = fs::symlink_metadata(&abs).map_err(|_| ApiError::not_found("not in trash"))?;
    if m.file_type().is_symlink() || is_aux(trash, id) {
        return Err(ApiError::not_found("not in trash"));
    }
    Ok(abs)
}

/// The trash and entry behind a client id of `list_for`, if the viewer may see it; `own`: only
/// their own trash.
fn find(st: &AppState, v: &Viewer, client: &str, own: bool) -> ApiResult<(PathBuf, String)> {
    let gone = || ApiError::not_found("not in trash");
    let (trash, id, theirs) = match client.rsplit_once('/') {
        None => (v.own_trash(st).ok_or_else(gone)?, client, false),
        Some(_) if own => return Err(ApiError::forbidden("not allowed")),
        Some((label, id)) => {
            let root = v.scope.roots.iter().find(|r| r.label == label && !r.vault && !r.own).ok_or_else(gone)?;
            (trash_of(st, root.by.as_deref()), id, true)
        }
    };
    entry(&trash, id)?;
    let (path, _, rec) = origin(&trash, id);
    if theirs && !v.may_see(&path, rec.as_ref()) {
        return Err(gone());
    }
    v.scope.lock_check(&path)?;
    Ok((trash, id.to_string()))
}

/// `a/Name.md`, n=2 → `a/Name (restored).md`, n=3 → `a/Name (restored 2).md`.
/// Folders and extension-less files get the suffix at the end.
pub fn restored_name(want: &str, n: u32, is_dir: bool) -> String {
    if n <= 1 {
        return want.to_string();
    }
    let suffix = if n == 2 { " (restored)".to_string() } else { format!(" (restored {})", n - 1) };
    let b = basename(want);
    let dir = &want[..want.len() - b.len()];
    let (stem, ext) = if is_dir {
        (b, "")
    } else if is_md(b) {
        (&b[..b.len() - 3], ".md")
    } else {
        match b.rfind('.') {
            Some(i) if i > 0 => (&b[..i], &b[i..]),
            _ => (b, ""),
        }
    };
    format!("{dir}{stem}{suffix}{ext}")
}

/// Move trash item `id` back to where it came from (or a "(restored)" name
/// next to it), recreating missing folders; its history follows. Returns the
/// real path it now has.
pub fn restore_real(st: &AppState, v: &Viewer, client: &str) -> ApiResult<String> {
    let _w = st.write_lock.lock().unwrap();
    let (trash, id) = find(st, v, client, false)?;
    let abs = entry(&trash, &id)?;
    let is_dir = fs::symlink_metadata(&abs)?.is_dir();
    let (want, _, _) = origin(&trash, &id);
    // a user's trash only goes back into their space, the owner's into the vault
    let bad = || ApiError::bad("invalid original path");
    let space = if trash == st.trash { String::new() } else { trash.file_name().and_then(|n| n.to_str()).map(crate::users::space_of).ok_or_else(bad)? + "/" };
    let rel = clean(want.strip_prefix(&space).ok_or_else(bad)?).map_err(|_| bad())?;
    if rel.is_empty() {
        return Err(bad());
    }
    let want = format!("{space}{rel}");
    let par = parent(&want);
    fs::create_dir_all(resolve(&st.root, par)?).map_err(|_| ApiError::conflict("a file is in the way of its folder"))?;
    // Checked again now that the folders exist: no symlink may lead outside.
    let par_abs = resolve(&st.root, par)?;
    if !par_abs.is_dir() {
        return Err(ApiError::conflict("a file is in the way of its folder"));
    }
    let mut target = None;
    for n in 1..=1000 {
        let cand = restored_name(&want, n, is_dir);
        if clean(&cand[space.len()..]).is_err() {
            break;
        }
        if !exists(&par_abs.join(basename(&cand))) {
            target = Some(cand);
            break;
        }
    }
    let target = target.ok_or_else(|| ApiError::conflict("exists"))?;
    fs::rename(&abs, par_abs.join(basename(&target)))?;
    history::untrashed(&st.root, &abs, &target);
    if let Err(e) = fs::remove_file(record_path(&abs))
        && e.kind() != io::ErrorKind::NotFound
    {
        eprintln!("trash: removing record of {id}: {e}");
    }
    Ok(target)
}

fn remove_any(p: &Path) -> io::Result<()> {
    match fs::symlink_metadata(p) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e),
        Ok(m) if m.is_dir() => fs::remove_dir_all(p),
        Ok(_) => fs::remove_file(p),
    }
}

/// Erase a trash entry with its history and record.
fn erase(entry: &Path) -> io::Result<()> {
    remove_any(entry)?;
    remove_any(&trash_sibling(entry))?;
    remove_any(&record_path(entry))
}

pub fn delete_forever(st: &AppState, v: &Viewer, id: &str) -> ApiResult<()> {
    let _w = st.write_lock.lock().unwrap();
    let (trash, id) = find(st, v, id, true)?;
    Ok(erase(&trash.join(id))?)
}

/// Erase everything in the viewer's own trash; returns how many items there were. What came from
/// a folder that's locked to them stays.
pub fn empty_real(st: &AppState, v: &Viewer) -> ApiResult<usize> {
    let trash = v.own_trash(st).ok_or_else(|| ApiError::forbidden("not allowed"))?;
    let _w = st.write_lock.lock().unwrap();
    let (mut n, mut kept) = (0, false);
    for id in ids(&trash) {
        if v.scope.hidden(&origin(&trash, &id).0) {
            kept = true;
        } else {
            erase(&trash.join(&id))?;
            n += 1;
        }
    }
    // leftovers of interrupted deletes
    if !kept {
        for e in fs::read_dir(&trash).into_iter().flatten().flatten() {
            remove_any(&e.path())?;
        }
    }
    Ok(n)
}

/// Folder `from` moved to `to` (write lock held): what was deleted inside it goes back there.
pub fn after_move(st: &AppState, from: &str, to: &str) {
    let trash = trash_of(st, crate::users::space_owner(from));
    // shared folders the move went into, apart from ones inside the folder itself
    let into = |p: &str| p != to && notes::is_at_or_under(to, p) && !notes::is_at_or_under(from, p);
    let newly = st.shares.lock().unwrap().iter().any(|s| s.items.iter().any(|i| into(&i.path)) || (s.is_dir && into(&s.path)))
        || st.grants.lock().unwrap().iter().any(|g| g.items.iter().any(|i| into(&i.path)));
    for id in ids(&trash) {
        let entry = trash.join(&id);
        let Some(mut rec) = read_record(&entry) else { continue };
        let Some(path) = crate::links::remap(&rec.path, from, to) else { continue };
        rec.path = path;
        rec.private |= newly;
        if let Err(e) = serde_json::to_vec(&rec).map_err(io::Error::other).and_then(|b| atomic_write(&record_path(&entry), &b)) {
            eprintln!("trash: updating {id}: {e}");
        }
    }
}

/// A user's own trash folder (for deletes inside their private space).
pub fn user_trash(st: &AppState, id: &str) -> PathBuf {
    st.root.join(crate::users::SPACES_TRASH).join(id)
}

/// Retention: erase items deleted more than `days` ago (0 = keep forever), and
/// leftover records and histories as old as that, in the owner's trash and in
/// every user's. Returns the items erased.
pub fn purge_older(st: &AppState, days: u64, now: u64) -> usize {
    if days == 0 {
        return 0;
    }
    let cutoff = now.saturating_sub(days.saturating_mul(DAY_MS));
    let _w = st.write_lock.lock().unwrap();
    let mut n = purge_dir(&st.trash, cutoff);
    let users = st.root.join(crate::users::SPACES_TRASH);
    for e in fs::read_dir(&users).into_iter().flatten().flatten() {
        let is_dir = e.file_type().is_ok_and(|t| t.is_dir());
        if is_dir && e.file_name().to_str().is_some_and(crate::users::valid_id) {
            n += purge_dir(&e.path(), cutoff);
        }
    }
    n
}

/// `purge_older` for one trash folder.
fn purge_dir(trash: &Path, cutoff: u64) -> usize {
    let mut n = 0;
    for id in ids(trash) {
        if origin(trash, &id).1 < cutoff {
            match erase(&trash.join(&id)) {
                Ok(()) => n += 1,
                Err(e) => eprintln!("trash: purging {id}: {e}"),
            }
        }
    }
    let Ok(rd) = fs::read_dir(trash) else { return n };
    for name in rd.flatten().filter_map(|e| e.file_name().into_string().ok()) {
        let stem = name.strip_suffix(".json").or_else(|| name.strip_suffix(".history"));
        let Some((stamp, _)) = stem.and_then(stamp_of) else { continue };
        if stem.is_some_and(|s| !exists(&trash.join(s))) && stamp.saturating_mul(1000) < cutoff {
            let _ = remove_any(&trash.join(&name));
        }
    }
    n
}

/// Text of a trashed note: the item itself, or note `inner` inside a trashed folder.
pub fn read_trashed(st: &AppState, v: &Viewer, client: &str, inner: Option<&str>) -> ApiResult<Vec<u8>> {
    let (trash, id) = find(st, v, client, false)?;
    let abs = entry(&trash, &id)?;
    let m = fs::symlink_metadata(&abs)?;
    let inner = inner.map(|s| s.trim_matches('/')).filter(|s| !s.is_empty());
    let file = match inner {
        None => {
            if !m.is_file() || !is_md(&origin(&trash, &id).0) {
                return Err(ApiError::bad("not a note"));
            }
            abs
        }
        Some(p) => {
            let p = clean(p)?;
            if !m.is_dir() || !is_md(&p) {
                return Err(ApiError::bad("not a note"));
            }
            let f = abs.join(&p);
            let canon = f.canonicalize().map_err(|_| ApiError::not_found("not found"))?;
            if !canon.starts_with(abs.canonicalize()?) {
                return Err(ApiError::forbidden("path escapes the trash item"));
            }
            if !fs::symlink_metadata(&f).is_ok_and(|m| m.is_file()) {
                return Err(ApiError::not_found("not found"));
            }
            f
        }
    };
    Ok(fs::read(file)?)
}

// ---------- API ----------

/// Everyone who can delete somewhere has a trash; a link that only reads has none.
fn viewer(st: &AppState, h: &HeaderMap) -> ApiResult<Viewer> {
    let scope = st.scope(h)?;
    if !scope.any_manage() {
        return Err(ApiError::forbidden("not allowed"));
    }
    Ok(Viewer::new(st, scope))
}

/// `{retention_days, items}`: `retention_days` is `BURROW_TRASH_DAYS` (0 = kept
/// until deleted forever); items are erased once `deleted_at` is that old.
pub async fn list(State(st): St, headers: HeaderMap) -> ApiResult<Json<Value>> {
    let v = viewer(&st, &headers)?;
    let days = st.trash_days;
    let items = blocking(move || Ok(list_for(&st, &v))).await?;
    Ok(Json(json!({ "retention_days": days, "items": items })))
}

#[derive(Deserialize)]
pub struct IdBody {
    id: String,
}

pub async fn restore(State(st): St, headers: HeaderMap, J(b): J<IdBody>) -> ApiResult<Json<Value>> {
    let v = viewer(&st, &headers)?;
    let path = blocking(move || {
        let real = restore_real(&st, &v, &b.id)?;
        v.scope.to_client(&real).ok_or_else(ApiError::internal)
    })
    .await?;
    Ok(Json(json!({ "path": path })))
}

pub async fn delete(State(st): St, headers: HeaderMap, J(b): J<IdBody>) -> ApiResult<Json<Value>> {
    let v = viewer(&st, &headers)?;
    blocking(move || delete_forever(&st, &v, &b.id)).await?;
    Ok(Json(json!({ "ok": true })))
}

/// Body `{}`: like every mutation, it must be a JSON request.
pub async fn empty(State(st): St, headers: HeaderMap, J(_): J<Value>) -> ApiResult<Json<Value>> {
    let v = viewer(&st, &headers)?;
    let n = blocking(move || empty_real(&st, &v)).await?;
    Ok(Json(json!({ "ok": true, "removed": n })))
}

#[derive(Deserialize)]
pub struct NoteQuery {
    id: String,
    #[serde(default)]
    path: Option<String>,
}

pub async fn note(State(st): St, headers: HeaderMap, Q(q): Q<NoteQuery>) -> ApiResult<Json<Value>> {
    let v = viewer(&st, &headers)?;
    let bytes = blocking(move || read_trashed(&st, &v, &q.id, q.path.as_deref())).await?;
    let content = String::from_utf8(bytes).unwrap_or_else(|e| String::from_utf8_lossy(e.as_bytes()).into_owned());
    Ok(Json(json!({ "content": content })))
}

#[derive(Deserialize)]
pub struct IdQuery {
    id: String,
}

/// Contents of a trashed folder, like `/api/tree?all=1` (paths inside the item).
pub async fn tree(State(st): St, headers: HeaderMap, Q(q): Q<IdQuery>) -> ApiResult<Json<Value>> {
    let v = viewer(&st, &headers)?;
    let nodes = blocking(move || {
        let (trash, id) = find(&st, &v, &q.id, false)?;
        let abs = trash.join(id);
        if !abs.is_dir() {
            return Err(ApiError::bad("not a folder"));
        }
        Ok(notes::tree(&abs, "", true)?)
    })
    .await?;
    Ok(Json(json!(nodes)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::api::{delete_real, write_versioned};
    use crate::auth::{self, SHARE_HEADER, SESSION_COOKIE, SessionKind};
    use crate::shares::{Perm, Share};

    fn vault(tag: &str) -> (PathBuf, AppState) {
        let d = std::env::temp_dir().join(format!("burrow-trash-{tag}-{}", auth::random_hex(6)));
        fs::create_dir_all(d.join("A/sub")).unwrap();
        let d = d.canonicalize().unwrap();
        fs::write(d.join("A/note.md"), "# note").unwrap();
        fs::write(d.join("A/sub/deep.md"), "deep").unwrap();
        fs::write(d.join("A/sub/pic.png"), b"\x89PNG....").unwrap();
        (d.clone(), crate::test_state(&d))
    }

    fn id_of(entry: &Path) -> String {
        entry.file_name().unwrap().to_str().unwrap().to_string()
    }

    fn listed(st: &AppState) -> Vec<Value> {
        list_for(st, &me(st))
    }

    fn me(st: &AppState) -> Viewer {
        Viewer::new(st, Scope::owner())
    }

    #[test]
    fn record_is_written() {
        let (d, st) = vault("rec");
        let before = now_ms();
        let t = delete_real(&st, "A/note.md", "owner").unwrap();
        let r = read_record(&t).unwrap();
        assert_eq!((r.path.as_str(), r.by.as_str(), r.is_dir, r.size), ("A/note.md", "owner", false, 6));
        assert!(r.deleted_at >= before && r.deleted_at <= now_ms());
        let t = delete_real(&st, "A/sub", "share:abcd1234").unwrap();
        let r = read_record(&t).unwrap();
        assert_eq!((r.path.as_str(), r.by.as_str(), r.is_dir, r.size), ("A/sub", "share:abcd1234", true, 4 + 8));
        // Listed newest first, without the records; folders count their files.
        let l = listed(&st);
        assert_eq!(l.len(), 2);
        assert_eq!(l[0]["path"], "A/sub");
        assert_eq!(l[0]["name"], "sub");
        assert_eq!(l[0]["items"], 2);
        assert_eq!(l[0]["label"], "Shared link");
        assert_eq!(l[0]["legacy"], false);
        assert_eq!(l[1]["path"], "A/note.md");
        assert_eq!(l[1]["label"], "You");
        assert!(l[1].get("items").is_none());
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn legacy_items() {
        let (d, st) = vault("legacy");
        fs::write(st.trash.join("1700000000-old.md"), "old").unwrap();
        fs::create_dir_all(st.trash.join("1700000000-old.md.history")).unwrap();
        fs::write(st.trash.join("1700000000-old.md.history/1.md"), "older").unwrap();
        fs::write(st.trash.join("1700000000-2-old.md"), "same second").unwrap();
        fs::create_dir_all(st.trash.join("1700000001-Folder/x")).unwrap();
        fs::write(st.trash.join("1700000001-Folder/x/a.md"), "aaaa").unwrap();
        fs::write(st.trash.join("1700000001-Folder/b.md"), "bb").unwrap();
        fs::write(st.trash.join("1700000002-2024-plans.md"), "p").unwrap();
        fs::write(st.trash.join(".tmp-file"), "").unwrap();
        fs::write(st.trash.join("not-an-id"), "").unwrap();
        let l = listed(&st);
        let got: Vec<_> = l.iter().map(|v| (v["id"].as_str().unwrap(), v["path"].as_str().unwrap(), v["legacy"].as_bool().unwrap())).collect();
        assert_eq!(
            got,
            [
                ("1700000002-2024-plans.md", "2024-plans.md", true),
                ("1700000001-Folder", "Folder", true),
                ("1700000000-old.md", "old.md", true),
                ("1700000000-2-old.md", "old.md", true),
            ]
        );
        assert_eq!(l[1]["deleted_at"], 1_700_000_001_000u64);
        assert_eq!((l[1]["size"].as_u64(), l[1]["items"].as_u64()), (Some(6), Some(2)));
        assert!(l[1]["by"].is_null() && l[1]["label"].is_null());
        // Restoring a legacy item puts it at the top level, with its history.
        assert_eq!(restore_real(&st, &me(&st), "1700000000-2-old.md").unwrap(), "old.md");
        assert_eq!(restore_real(&st, &me(&st), "1700000000-old.md").unwrap(), "old (restored).md");
        assert_eq!(fs::read_to_string(d.join("old (restored).md")).unwrap(), "old");
        assert!(history::dir(&d, "old (restored).md").join("1.md").is_file());
        assert_eq!(restore_real(&st, &me(&st), "1700000001-Folder").unwrap(), "Folder");
        assert!(d.join("Folder/x/a.md").is_file());
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn restore_recreates_parents() {
        let (d, st) = vault("parents");
        let sub = id_of(&delete_real(&st, "A/sub", "owner").unwrap());
        let a = id_of(&delete_real(&st, "A", "owner").unwrap());
        assert!(!d.join("A").exists());
        assert_eq!(restore_real(&st, &me(&st), &sub).unwrap(), "A/sub");
        assert!(d.join("A/sub/deep.md").is_file() && d.join("A/sub/pic.png").is_file());
        assert!(!st.trash.join(&sub).exists() && !record_path(&st.trash.join(&sub)).exists());
        // Now "A" exists again (holding only sub): restoring the old A gets a new name.
        assert_eq!(restore_real(&st, &me(&st), &a).unwrap(), "A (restored)");
        assert!(d.join("A (restored)/note.md").is_file());
        assert_eq!(restore_real(&st, &me(&st), &a).unwrap_err().status, 404);
        // A file sitting where a folder must be recreated: refused, item stays.
        let n = id_of(&delete_real(&st, "A/sub/deep.md", "owner").unwrap());
        fs::remove_dir_all(d.join("A")).unwrap();
        fs::write(d.join("A"), "file").unwrap();
        assert_eq!(restore_real(&st, &me(&st), &n).unwrap_err().status, 409);
        assert!(st.trash.join(&n).is_file());
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn name_clashes() {
        assert_eq!(restored_name("A/Note.md", 1, false), "A/Note.md");
        assert_eq!(restored_name("A/Note.md", 2, false), "A/Note (restored).md");
        assert_eq!(restored_name("A/Note.md", 3, false), "A/Note (restored 2).md");
        assert_eq!(restored_name("pic.png", 2, false), "pic (restored).png");
        assert_eq!(restored_name("A/v1.2", 2, true), "A/v1.2 (restored)");
        assert_eq!(restored_name("README", 3, false), "README (restored 2)");
        assert_eq!(restored_name(".x", 2, false), ".x (restored)");
        let (d, st) = vault("clash");
        let mut ids = Vec::new();
        for _ in 0..3 {
            fs::write(d.join("A/note.md"), "again").unwrap();
            ids.push(id_of(&delete_real(&st, "A/note.md", "owner").unwrap()));
        }
        // Same-second deletes get distinct ids.
        assert!(ids[0] != ids[1] && ids[1] != ids[2]);
        fs::write(d.join("A/note.md"), "new page").unwrap();
        let got: Vec<_> = ids.iter().map(|id| restore_real(&st, &me(&st), id).unwrap()).collect();
        assert_eq!(got, ["A/note (restored).md", "A/note (restored 2).md", "A/note (restored 3).md"]);
        assert_eq!(fs::read_to_string(d.join("A/note.md")).unwrap(), "new page");
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn history_comes_back() {
        let (d, st) = vault("hist");
        let o = Writer::owner();
        write_versioned(&st, "A/sub/deep.md", "deep v1", None, &o).unwrap();
        write_versioned(&st, "A/note.md", "note v1", None, &o).unwrap();
        let snaps = |real: &str| history::ids(&history::dir(&d, real)).len();
        assert_eq!((snaps("A/note.md"), snaps("A/sub/deep.md")), (1, 1));
        let n = id_of(&delete_real(&st, "A/note.md", "owner").unwrap());
        let a = id_of(&delete_real(&st, "A", "owner").unwrap());
        assert_eq!(snaps("A/sub/deep.md"), 0);
        // The .history siblings are not listed.
        assert_eq!(listed(&st).len(), 2);
        assert_eq!(restore_real(&st, &me(&st), &a).unwrap(), "A");
        assert_eq!(restore_real(&st, &me(&st), &n).unwrap(), "A/note.md");
        assert_eq!((snaps("A/note.md"), snaps("A/sub/deep.md")), (1, 1));
        assert!(!trash_sibling(&st.trash.join(&n)).exists());
        // Restored under another name: the history goes with it.
        let n = id_of(&delete_real(&st, "A/note.md", "owner").unwrap());
        fs::write(d.join("A/note.md"), "x").unwrap();
        assert_eq!(restore_real(&st, &me(&st), &n).unwrap(), "A/note (restored).md");
        assert_eq!(snaps("A/note (restored).md"), 1);
        assert!(fs::read_dir(&st.trash).unwrap().next().is_none());
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn delete_forever_and_empty() {
        let (d, st) = vault("erase");
        write_versioned(&st, "A/note.md", "v1", None, &Writer::owner()).unwrap();
        let n = id_of(&delete_real(&st, "A/note.md", "owner").unwrap());
        assert!(trash_sibling(&st.trash.join(&n)).is_dir());
        delete_forever(&st, &me(&st), &n).unwrap();
        assert!(fs::read_dir(&st.trash).unwrap().next().is_none());
        assert_eq!(delete_forever(&st, &me(&st), &n).unwrap_err().status, 404);
        delete_real(&st, "A/sub/pic.png", "owner").unwrap();
        delete_real(&st, "A", "owner").unwrap();
        fs::write(st.trash.join("1700000000-legacy.md"), "x").unwrap();
        assert_eq!(listed(&st).len(), 3);
        assert_eq!(empty_real(&st, &me(&st)).unwrap(), 3);
        assert!(fs::read_dir(&st.trash).unwrap().next().is_none());
        assert_eq!(empty_real(&st, &me(&st)).unwrap(), 0);
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn id_and_path_validation() {
        let (d, st) = vault("valid");
        let n = id_of(&delete_real(&st, "A/note.md", "owner").unwrap());
        let a = id_of(&delete_real(&st, "A", "owner").unwrap());
        fs::write(d.join("secret.md"), "secret").unwrap();
        for bad in ["", "..", "../x", "1-../../secret.md", "1/x", "1-a/b", "1-a\\b", "x-1", "-x", "1-", "abc", "1-\0", ".1-x", "1-x\n"] {
            assert_eq!(entry(&st.trash, bad).unwrap_err().status, 400, "{bad:?}");
        }
        // Records and histories are not items.
        assert_eq!(entry(&st.trash, &format!("{n}.json")).unwrap_err().status, 404);
        assert_eq!(restore_real(&st, &me(&st), &format!("{n}.json")).unwrap_err().status, 404);
        assert_eq!(delete_forever(&st, &me(&st), &format!("{n}.json")).unwrap_err().status, 404);
        assert_eq!(entry(&st.trash, "1-missing").unwrap_err().status, 404);
        // Notes: the item itself, or a note inside a trashed folder.
        assert_eq!(read_trashed(&st, &me(&st), &n, None).unwrap(), b"# note");
        assert_eq!(read_trashed(&st, &me(&st), &a, Some("sub/deep.md")).unwrap(), b"deep");
        assert_eq!(read_trashed(&st, &me(&st), &a, None).unwrap_err().status, 400);
        assert_eq!(read_trashed(&st, &me(&st), &n, Some("x.md")).unwrap_err().status, 400);
        assert_eq!(read_trashed(&st, &me(&st), &a, Some("sub/pic.png")).unwrap_err().status, 400);
        assert_eq!(read_trashed(&st, &me(&st), &a, Some("sub/nope.md")).unwrap_err().status, 404);
        for bad in ["../../../secret.md", "sub/../../x.md", ".burrow/x.md", "a\\b.md", "sub/.hidden.md"] {
            assert_eq!(read_trashed(&st, &me(&st), &a, Some(bad)).unwrap_err().status, 400, "{bad:?}");
        }
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(d.join("secret.md"), st.trash.join(&a).join("link.md")).unwrap();
            assert_eq!(read_trashed(&st, &me(&st), &a, Some("link.md")).unwrap_err().status, 403);
            std::os::unix::fs::symlink(d.join("secret.md"), st.trash.join("1-evil.md")).unwrap();
            assert_eq!(entry(&st.trash, "1-evil.md").unwrap_err().status, 404);
            assert!(listed(&st).iter().all(|v| v["id"] != "1-evil.md"));
        }
        // A tampered record can't send a restore outside the notes.
        let p = st.trash.join(&n);
        let mut r = read_record(&p).unwrap();
        for bad in ["../outside.md", ".burrow/x.md", "a/../../x.md", "a\\b.md", ""] {
            r.path = bad.into();
            fs::write(record_path(&p), serde_json::to_vec(&r).unwrap()).unwrap();
            assert_eq!(restore_real(&st, &me(&st), &n).unwrap_err().status, 400, "{bad:?}");
        }
        assert!(p.is_file());
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn retention() {
        let (d, st) = vault("keep");
        let now = now_ms();
        let fresh = id_of(&delete_real(&st, "A/note.md", "owner").unwrap());
        let old = id_of(&delete_real(&st, "A/sub", "owner").unwrap());
        let p = st.trash.join(&old);
        let mut r = read_record(&p).unwrap();
        r.deleted_at = now - 31 * DAY_MS;
        fs::write(record_path(&p), serde_json::to_vec(&r).unwrap()).unwrap();
        fs::create_dir_all(trash_sibling(&p)).unwrap();
        let legacy_old = format!("{}-old.md", (now - 40 * DAY_MS) / 1000);
        let legacy_new = format!("{}-new.md", (now - DAY_MS) / 1000);
        fs::write(st.trash.join(&legacy_old), "o").unwrap();
        fs::write(st.trash.join(&legacy_new), "n").unwrap();
        // A record and history left behind by an interrupted restore, as old as the cutoff.
        let gone = st.trash.join(format!("{}-gone.md", (now - 40 * DAY_MS) / 1000));
        let rec = Record { path: "gone.md".into(), deleted_at: now - 40 * DAY_MS, by: "owner".into(), is_dir: false, size: 1, private: false };
        fs::write(record_path(&gone), serde_json::to_vec(&rec).unwrap()).unwrap();
        fs::create_dir_all(trash_sibling(&gone)).unwrap();
        assert_eq!(purge_older(&st, 0, now), 0);
        assert_eq!(listed(&st).len(), 4);
        assert_eq!(purge_older(&st, 30, now), 2);
        let mut left: Vec<String> = fs::read_dir(&st.trash).unwrap().map(|e| e.unwrap().file_name().into_string().unwrap()).collect();
        left.sort();
        let mut want = vec![legacy_new.clone(), fresh.clone(), format!("{fresh}.json")];
        want.sort();
        assert_eq!(left, want);
        let _ = fs::remove_dir_all(&d);
    }

    fn headers(st: &AppState, share: Option<&str>) -> HeaderMap {
        let mut h = HeaderMap::new();
        match share {
            Some(t) => {
                h.insert(SHARE_HEADER, t.parse().unwrap());
            }
            None => {
                let tok = st.new_session(SessionKind::Owner);
                h.insert("cookie", format!("{SESSION_COOKIE}={tok}").parse().unwrap());
            }
        }
        h
    }

    #[test]
    fn who_has_a_trash() {
        let (d, st) = vault("acl");
        let tok = "editdir0000000000";
        *st.shares.lock().unwrap() =
            vec![Share { token: tok.into(), path: "A".into(), is_dir: true, perm: Perm::Edit, expires_at: None, password: None, created_at: 0, name: None, items: Vec::new(), by: None, claimed: None, to_remote: None, to_account: None, taken: None, invite: false }];
        delete_real(&st, "A/note.md", "owner").unwrap();
        fs::write(d.join("top.md"), "x").unwrap();
        delete_real(&st, "top.md", "owner").unwrap();
        let sees = |h: &HeaderMap| viewer(&st, h).map(|v| list_for(&st, &v).len());
        assert_eq!(sees(&headers(&st, None)).unwrap(), 2);
        // A link that may delete in A sees A's trash only, also in the owner's own browser.
        assert_eq!(sees(&headers(&st, Some(tok))).unwrap(), 1);
        let mut both = headers(&st, None);
        both.insert(SHARE_HEADER, tok.parse().unwrap());
        assert_eq!(sees(&both).unwrap(), 1);
        st.shares.lock().unwrap()[0].perm = Perm::Read;
        assert_eq!(sees(&both).unwrap_err().status, 403);
        assert_eq!(sees(&HeaderMap::new()).unwrap_err().status, 401);
        let _ = fs::remove_dir_all(&d);
    }
}
