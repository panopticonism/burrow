//! Version history: snapshots of notes and text files, kept under
//! `.burrow/history/<real path>/<unix ms>.md`, with an optional `<ms>.json`
//! sidecar `{by, name}` for snapshots written by share links (absent = owner).
//! `head.json` in the same folder remembers who wrote the current text when
//! that was not the owner, so each snapshot is labelled with its author.
//! `created` holds when the page was made (unix ms): saving replaces the file, and its own date with it.

use crate::util::now_ms;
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
use crate::notes::{atomic_write, is_md, resolve, version};
use crate::shares::{Scope, Share};
use crate::users::Users;

type St = State<Arc<AppState>>;

const MIN: u64 = 60_000;
const HOUR: u64 = 60 * MIN;
const DAY: u64 = 24 * HOUR;
const WEEK: u64 = 7 * DAY;
/// A new snapshot is due once the newest one is this old.
pub const GAP: u64 = 5 * MIN;
/// Always kept, whatever their age.
const KEEP_NEWEST: usize = 20;
const OWNER: &str = "owner";
const HEAD: &str = "head.json";
const CREATED: &str = "created";
/// When the page moved to where others can see it (unix ms): older versions stay private.
const PRIVATE: &str = "private-before";


/// Who is writing: `"owner"` or `"share:<first 8 chars of token>"`, plus the
/// share root's name for labels.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct Writer {
    pub by: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    /// `name` is a person (a person share), shown as is.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub person: bool,
    /// A link's sharer (a user id); absent for the owner's links. Only the
    /// sharer ever sees the name they gave a link.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub of: Option<String>,
    /// Written through a Claude connection (MCP): its name. History always keeps the text from before
    /// such a write, and labels it "… · via <name>".
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub via: Option<String>,
    /// Written from a connected Burrow (fed.rs): that Burrow's name; `name` is the person there.
    /// Shown as "<name> · <their> Burrow".
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remote: Option<String>,
}

impl Writer {
    pub fn owner() -> Self {
        Self { by: OWNER.into(), name: None, person: false, of: None, via: None, remote: None }
    }

    pub fn from_scope(scope: &Scope) -> Self {
        if let Some(id) = &scope.user {
            return Self { by: format!("user:{id}"), name: Some(scope.label.clone()), person: true, of: None, via: None, remote: None };
        }
        match &scope.token {
            None => Self::owner(),
            Some(t) => Self {
                by: format!("share:{}", t.get(..8).unwrap_or(t)),
                name: Some(scope.remote.as_ref().map_or_else(|| scope.label.clone(), |r| r.0.clone())),
                person: scope.is_virtual() || scope.remote.is_some(),
                of: scope.link_by.clone(),
                via: None,
                remote: scope.remote.as_ref().map(|r| r.1.clone()),
            },
        }
    }
}

/// History folder of real path `real`: a clean vault path, or a path inside a
/// user's private space (`.burrow/history/.burrow/spaces/<id>/…`), which no
/// client path of the owner can name.
pub fn dir(root: &Path, real: &str) -> PathBuf {
    let h = root.join(".burrow").join("history");
    if real.is_empty() { h } else { h.join(real) }
}

/// When the page at `real` was made (unix ms): as remembered, or else the oldest sign of it.
pub fn created(root: &Path, real: &str, meta: &fs::Metadata) -> u64 {
    let d = dir(root, real);
    if let Some(t) = fs::read_to_string(d.join(CREATED)).ok().and_then(|s| s.trim().parse().ok()) {
        return t;
    }
    let ms = |t: io::Result<std::time::SystemTime>| t.ok()?.duration_since(std::time::UNIX_EPOCH).ok().map(|d| d.as_millis() as u64);
    [ms(meta.created()), ms(meta.modified()), ids(&d).first().copied()].into_iter().flatten().filter(|t| *t > 0).min().unwrap_or(0)
}

/// Replace the page at `real` (its file `abs`), remembering when it was made.
pub fn replace(root: &Path, real: &str, abs: &Path, bytes: &[u8]) -> io::Result<()> {
    let d = dir(root, real);
    if let Ok(meta) = fs::metadata(abs)
        && !d.join(CREATED).exists()
    {
        let t = created(root, real, &meta);
        if let Err(e) = fs::create_dir_all(&d).and_then(|_| atomic_write(&d.join(CREATED), t.to_string().as_bytes())) {
            eprintln!("history: when {real} was made: {e}");
        }
    }
    atomic_write(abs, bytes)
}

/// A snapshot id: digits only, as produced by `now_ms`.
pub fn parse_id(id: &str) -> ApiResult<u64> {
    if id.is_empty() || id.len() > 19 || !id.bytes().all(|b| b.is_ascii_digit()) {
        return Err(ApiError::bad("invalid id"));
    }
    id.parse().map_err(|_| ApiError::bad("invalid id"))
}

/// Snapshot ids in `d`, ascending.
pub fn ids(d: &Path) -> Vec<u64> {
    let Ok(rd) = fs::read_dir(d) else { return Vec::new() };
    let mut v: Vec<u64> = rd
        .filter_map(|e| e.ok()?.file_name().into_string().ok())
        .filter_map(|n| {
            let stem = n.strip_suffix(".md")?;
            (!stem.is_empty() && stem.len() <= 19 && stem.bytes().all(|b| b.is_ascii_digit())).then(|| stem.parse().ok())?
        })
        .collect();
    v.sort_unstable();
    v
}

fn read_writer(path: &Path) -> Writer {
    fs::read(path).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_else(Writer::owner)
}

fn write_writer(path: &Path, w: &Writer) -> io::Result<()> {
    atomic_write(path, &serde_json::to_vec(w).map_err(io::Error::other)?)
}

/// Time / writer part of the decision: (c) no snapshot yet, (a) the newest is
/// at least 5 minutes old, or (b) the writer differs from the author of the
/// text about to be replaced. Identical bytes are checked separately.
pub fn due(newest: Option<u64>, author: &str, writer: &str, now: u64) -> bool {
    match newest {
        None => true,
        Some(id) => now.saturating_sub(id) >= GAP || author != writer,
    }
}

/// Who wrote, for deciding on a snapshot: a Claude connection counts apart from its account, so the
/// text before its first write is always kept.
fn author_key(w: &Writer) -> String {
    match &w.via {
        Some(v) => format!("{}\u{0}{v}", w.by),
        None => w.by.clone(),
    }
}

/// Before replacing `cur` with `new` at `real`: snapshot `cur` if due.
/// Returns the new snapshot id, if one was written.
pub fn before_write(root: &Path, real: &str, cur: &[u8], new: &[u8], w: &Writer, now: u64, days: u64) -> io::Result<Option<u64>> {
    if cur == new || cur.is_empty() {
        return Ok(None);
    }
    let d = dir(root, real);
    let author = read_writer(&d.join(HEAD));
    let all = ids(&d);
    if !due(all.last().copied(), &author_key(&author), &author_key(w), now) {
        return Ok(None);
    }
    snapshot(&d, &all, cur, &author, now, days)
}

/// Write `cur` as a new snapshot unless it equals the newest one, then thin.
fn snapshot(d: &Path, all: &[u64], cur: &[u8], author: &Writer, now: u64, days: u64) -> io::Result<Option<u64>> {
    if let Some(&last) = all.last()
        && fs::read(d.join(format!("{last}.md"))).is_ok_and(|b| b == cur)
    {
        return Ok(None);
    }
    fs::create_dir_all(d)?;
    let id = all.last().map_or(now, |&l| now.max(l + 1));
    let side = d.join(format!("{id}.json"));
    if author.by != OWNER || author.via.is_some() {
        write_writer(&side, author)?;
    }
    if let Err(e) = atomic_write(&d.join(format!("{id}.md")), cur) {
        let _ = fs::remove_file(&side);
        return Err(e);
    }
    let mut next = all.to_vec();
    next.push(id);
    for old in thin(&next, now, days) {
        let _ = fs::remove_file(d.join(format!("{old}.md")));
        let _ = fs::remove_file(d.join(format!("{old}.json")));
    }
    Ok(Some(id))
}

/// After a successful write by `w`, remember it as the author of the text.
pub fn set_author(root: &Path, real: &str, w: &Writer) -> io::Result<()> {
    let d = dir(root, real);
    let head = d.join(HEAD);
    if read_writer(&head) == *w {
        return Ok(());
    }
    if w.by == OWNER && w.via.is_none() {
        return match fs::remove_file(&head) {
            Err(e) if e.kind() != io::ErrorKind::NotFound => Err(e),
            _ => Ok(()),
        };
    }
    fs::create_dir_all(&d)?;
    write_writer(&head, w)
}

/// Retention: ids to delete. Keeps the newest 20 and everything from the last
/// 24 h; then the newest per clock hour up to 7 days old, per day up to 90
/// days, per week beyond that, up to `days` old (0 = forever).
pub fn thin(ids: &[u64], now: u64, days: u64) -> Vec<u64> {
    let mut sorted = ids.to_vec();
    sorted.sort_unstable_by(|a, b| b.cmp(a));
    let mut seen = std::collections::HashSet::new();
    let mut drop = Vec::new();
    for (rank, &id) in sorted.iter().enumerate() {
        let age = now.saturating_sub(id);
        let bucket = if age < DAY {
            None
        } else if days != 0 && age >= days.saturating_mul(DAY) {
            Some((u8::MAX, 0))
        } else if age < 7 * DAY {
            Some((0, id / HOUR))
        } else if age < 90 * DAY {
            Some((1, id / DAY))
        } else {
            Some((2, id / WEEK))
        };
        let keep = match bucket {
            None => true,
            Some((u8::MAX, _)) => rank < KEEP_NEWEST,
            Some(b) => seen.insert(b) || rank < KEEP_NEWEST,
        };
        if !keep {
            drop.push(id);
        }
    }
    drop
}

/// Remove empty folders from `d` up to (not including) the history root.
fn prune(root: &Path, mut d: PathBuf) {
    let top = dir(root, "");
    while d.starts_with(&top) && d != top && fs::remove_dir(&d).is_ok() {
        d.pop();
    }
}

/// Move `src` into `dst`, merging folders that already exist there. What's kept once per page is
/// `src`'s: it's the page's own, the other was left behind.
fn merge(src: &Path, dst: &Path) -> io::Result<()> {
    if fs::symlink_metadata(dst).is_err() {
        if let Some(p) = dst.parent() {
            fs::create_dir_all(p)?;
        }
        return fs::rename(src, dst);
    }
    if src.is_file() && dst.is_file() && src.file_name().is_some_and(|n| n == HEAD || n == CREATED || n == PRIVATE) {
        return fs::rename(src, dst);
    }
    if !(src.is_dir() && dst.is_dir()) {
        return Err(io::Error::other(format!("{} exists", dst.display())));
    }
    for e in fs::read_dir(src)? {
        let e = e?;
        merge(&e.path(), &dst.join(e.file_name()))?;
    }
    fs::remove_dir(src)
}

/// Part of a move/rename of `from` → `to` (note, text file or folder): its
/// history follows. Failures are logged; the move itself already happened.
pub fn moved(root: &Path, from: &str, to: &str) {
    let (src, dst) = (dir(root, from), dir(root, to));
    if from.is_empty() || to.is_empty() || fs::symlink_metadata(&src).is_err() {
        return;
    }
    let case_only = from.to_lowercase() == to.to_lowercase();
    let res = if case_only || fs::symlink_metadata(&dst).is_err() {
        dst.parent().map_or(Ok(()), fs::create_dir_all).and_then(|_| fs::rename(&src, &dst)).or_else(|e| {
            if case_only { Err(e) } else { merge(&src, &dst) }
        })
    } else {
        merge(&src, &dst)
    };
    match res {
        Ok(()) => {
            if let Some(p) = src.parent() {
                prune(root, p.to_path_buf());
            }
        }
        Err(e) => eprintln!("history: moving {from} -> {to}: {e}"),
    }
}

/// What's at `real` came to where others can see it: the versions of its pages so far stay private.
pub fn newly_shared(root: &Path, real: &str, now: u64) {
    fn mark(d: &Path, now: u64) {
        if !ids(d).is_empty()
            && let Err(e) = atomic_write(&d.join(PRIVATE), now.to_string().as_bytes())
        {
            eprintln!("history: {}: {e}", d.display());
        }
        for e in fs::read_dir(d).into_iter().flatten().flatten() {
            if e.file_type().is_ok_and(|t| t.is_dir()) {
                mark(&e.path(), now);
            }
        }
    }
    mark(&dir(root, real), now);
}

/// Trash sibling that keeps the history of a deleted item.
pub fn trash_sibling(entry: &Path) -> PathBuf {
    let mut s = entry.as_os_str().to_owned();
    s.push(".history");
    PathBuf::from(s)
}

/// Part of a delete of `real` into trash entry `entry`: its history goes to
/// the entry's sibling `<entry>.history`. Failures are logged.
pub fn trashed(root: &Path, real: &str, entry: &Path) {
    let src = dir(root, real);
    if real.is_empty() || fs::symlink_metadata(&src).is_err() {
        return;
    }
    match fs::rename(&src, trash_sibling(entry)) {
        Ok(()) => {
            if let Some(p) = src.parent() {
                prune(root, p.to_path_buf());
            }
        }
        Err(e) => eprintln!("history: trashing {real}: {e}"),
    }
}

/// Part of a restore of trash entry `entry` to real path `real`: the entry's
/// `<entry>.history` sibling goes back to `real`'s history folder, merged into
/// one that already exists there. Failures are logged; the item is back already.
pub fn untrashed(root: &Path, entry: &Path, real: &str) {
    let src = trash_sibling(entry);
    if real.is_empty() || fs::symlink_metadata(&src).is_err() {
        return;
    }
    if let Err(e) = merge(&src, &dir(root, real)) {
        eprintln!("history: restoring {real}: {e}");
    }
}

// ---------- API ----------

/// History is for the owner and inside folders shared with edit permission.
/// Read items and pages get 403: visitors must not see removed text.
pub fn access(st: &AppState, h: &HeaderMap) -> ApiResult<Scope> {
    let s = st.scope(h)?;
    if !s.is_owner() && !s.any_manage() {
        return Err(ApiError::forbidden("history not available"));
    }
    Ok(s)
}

/// Client path → real path of a note or text file whose history the caller may see.
pub fn target(scope: &Scope, client: &str) -> ApiResult<String> {
    let real = scope.to_real(client)?;
    if real.is_empty() || !(is_md(&real) || crate::files::is_text_file(&real)) {
        return Err(ApiError::bad("no history for this file"));
    }
    if !scope.history_at(&real) {
        return Err(ApiError::forbidden("history not available"));
    }
    Ok(real)
}

/// Display label of a snapshot author, as seen by `viewer`.
pub(crate) fn label(w: &Writer, viewer: &Writer, shares: &[Share], users: &Users) -> (String, String) {
    let (by, l) = label_of(w, viewer, shares, users);
    match &w.via {
        Some(v) => (by, format!("{l} · via {v}")),
        None => (by, l),
    }
}

fn label_of(w: &Writer, viewer: &Writer, shares: &[Share], users: &Users) -> (String, String) {
    if let Some(b) = &w.remote {
        // someone on a connected Burrow: their name there, and which Burrow
        if viewer.by == w.by && viewer.remote.is_some() {
            return (w.by.clone(), "You".into());
        }
        return (w.by.clone(), format!("{} · {}", w.name.as_deref().unwrap_or("Someone"), crate::fed::burrow_label(b)));
    }
    if w.by == OWNER {
        let name = users.owner.name.trim();
        let l = if viewer.by == OWNER { "You" } else if name.is_empty() { "Owner" } else { name };
        return (w.by.clone(), l.into());
    }
    if viewer.by != OWNER && (viewer.by == w.by || same_user(users, &viewer.by, &w.by)) {
        // the visitor's own edits (or a user's, through their linked link): never the name the owner gave them
        return (w.by.clone(), "You".into());
    }
    if w.by.starts_with("user:") {
        // A user's edits show as their name; others never see the id.
        let name = users.user_of_writer(&w.by).map(|u| u.name.clone()).or_else(|| w.name.clone()).unwrap_or_else(|| "A user".into());
        let by = if viewer.by == OWNER { w.by.clone() } else { "user".into() };
        return (by, name);
    }
    let prefix = w.by.strip_prefix("share:").unwrap_or("");
    let live_share = shares.iter().find(|s| !prefix.is_empty() && s.token.starts_with(prefix));
    // Whose link it is: the live link's sharer, else the one recorded (None = the owner).
    let sharer = match live_share {
        Some(s) => s.by.clone(),
        None => w.of.clone(),
    };
    let is_sharer = match &sharer {
        None => viewer.by == OWNER,
        Some(id) => viewer.by == format!("user:{id}"),
    };
    if !is_sharer {
        // Other links' tokens and names stay hidden from everyone but the link's sharer.
        return ("share".into(), "Shared link (Can edit)".into());
    }
    let live = live_share.map(|s| (s.label().to_string(), s.is_person()));
    let label = match live.or_else(|| w.name.clone().map(|n| (n, w.person))) {
        // A person's edits show as their name.
        Some((n, true)) => n,
        Some((n, false)) => format!("Shared link (Can edit) · {n}"),
        None => "Shared link (Can edit)".into(),
    };
    (w.by.clone(), label)
}

/// Which versions of a page the caller sees: all of their own pages'. In a folder shared with them, what
/// was there since it was shared, and what they wrote themselves (as in the trash, `trash::may_see`).
struct Seen {
    from: u64,
    by: String,
    users: Users,
}

impl Seen {
    fn new(st: &AppState, scope: &Scope, real: &str, d: &Path) -> Self {
        let from = match scope.root_of(real) {
            Some(r) if r.own || r.vault => 0,
            r => {
                let moved = fs::read_to_string(d.join(PRIVATE)).ok().and_then(|s| s.trim().parse().ok()).unwrap_or(0);
                r.and_then(|r| r.since).unwrap_or(u64::MAX).max(moved)
            }
        };
        Seen { from, by: Writer::from_scope(scope).by, users: st.users.lock().unwrap().clone() }
    }

    fn has(&self, d: &Path, id: u64) -> bool {
        id >= self.from || {
            let w = read_writer(&d.join(format!("{id}.json")));
            w.by == self.by || same_user(&self.users, &w.by, &self.by)
        }
    }
}

fn same_user(users: &Users, a: &str, b: &str) -> bool {
    users.user_of_writer(a).zip(users.user_of_writer(b)).is_some_and(|(x, y)| x.id == y.id)
}

fn history_dir(st: &AppState, real: &str) -> ApiResult<PathBuf> {
    resolve(&st.root, &format!(".burrow/history/{real}"))
}

#[derive(Deserialize)]
pub struct ListQuery {
    path: String,
}

pub async fn list(State(st): St, headers: HeaderMap, Q(q): Q<ListQuery>) -> ApiResult<Json<Value>> {
    let scope = access(&st, &headers)?;
    let real = target(&scope, &q.path)?;
    let viewer = Writer::from_scope(&scope);
    let out = blocking(move || {
        let d = history_dir(&st, &real)?;
        let seen = Seen::new(&st, &scope, &real, &d);
        let shares = st.shares.lock().unwrap().clone();
        let users = st.users.lock().unwrap().clone();
        let mut out = Vec::new();
        for id in ids(&d).into_iter().rev().filter(|id| seen.has(&d, *id)) {
            let Ok(meta) = fs::metadata(d.join(format!("{id}.md"))) else { continue };
            let (by, label) = label(&read_writer(&d.join(format!("{id}.json"))), &viewer, &shares, &users);
            out.push(json!({ "id": id.to_string(), "ts": id, "size": meta.len(), "by": by, "label": label }));
        }
        Ok(out)
    })
    .await?;
    Ok(Json(json!(out)))
}

/// The versions of `real` that `scope` sees, newest first: (id, label of who made it, size).
pub(crate) fn versions(st: &AppState, scope: &Scope, real: &str) -> ApiResult<Vec<(u64, String, u64)>> {
    let d = history_dir(st, real)?;
    let (seen, viewer) = (Seen::new(st, scope, real, &d), Writer::from_scope(scope));
    let shares = st.shares.lock().unwrap().clone();
    let users = st.users.lock().unwrap().clone();
    let mut out = Vec::new();
    for id in ids(&d).into_iter().rev().filter(|id| seen.has(&d, *id)) {
        let Ok(meta) = fs::metadata(d.join(format!("{id}.md"))) else { continue };
        out.push((id, label(&read_writer(&d.join(format!("{id}.json"))), &viewer, &shares, &users).1, meta.len()));
    }
    Ok(out)
}

/// The text of version `id` of `real`, if `scope` sees it.
pub(crate) fn version_text(st: &AppState, scope: &Scope, real: &str, id: u64) -> ApiResult<Vec<u8>> {
    let d = history_dir(st, real)?;
    let text = fs::read(d.join(format!("{id}.md"))).ok().filter(|_| Seen::new(st, scope, real, &d).has(&d, id));
    text.ok_or_else(|| ApiError::not_found("version not found"))
}

#[derive(Deserialize)]
pub struct VersionQuery {
    path: String,
    id: String,
}

pub async fn get_version(State(st): St, headers: HeaderMap, Q(q): Q<VersionQuery>) -> ApiResult<Json<Value>> {
    let scope = access(&st, &headers)?;
    let real = target(&scope, &q.path)?;
    let id = parse_id(&q.id)?;
    let viewer = Writer::from_scope(&scope);
    let (bytes, by, label) = blocking(move || {
        let d = history_dir(&st, &real)?;
        let bytes = version_text(&st, &scope, &real, id)?;
        let shares = st.shares.lock().unwrap().clone();
        let users = st.users.lock().unwrap().clone();
        let (by, label) = label(&read_writer(&d.join(format!("{id}.json"))), &viewer, &shares, &users);
        Ok((bytes, by, label))
    })
    .await?;
    let content = String::from_utf8(bytes).unwrap_or_else(|e| String::from_utf8_lossy(e.as_bytes()).into_owned());
    Ok(Json(json!({ "id": id.to_string(), "ts": id, "content": content, "by": by, "label": label })))
}

#[derive(Deserialize)]
pub struct RestoreBody {
    path: String,
    id: String,
    version: String,
}

pub async fn restore(State(st): St, headers: HeaderMap, J(b): J<RestoreBody>) -> ApiResult<Json<Value>> {
    let scope = access(&st, &headers)?;
    let real = target(&scope, &b.path)?;
    let id = parse_id(&b.id)?;
    let w = Writer::from_scope(&scope);
    let v = blocking(move || {
        version_text(&st, &scope, &real, id)?;
        restore_real(&st, &real, id, &b.version, &w, now_ms())
    })
    .await?;
    Ok(Json(json!({ "version": v })))
}

/// Restore snapshot `id` over `real` if its current version is `expected`.
/// The current text is snapshotted first (unless identical to the newest
/// snapshot); if that fails the restore is refused, so nothing is lost.
pub fn restore_real(st: &AppState, real: &str, id: u64, expected: &str, w: &Writer, now: u64) -> ApiResult<String> {
    let _w = st.write_lock.lock().unwrap();
    let abs = resolve(&st.root, real)?;
    let cur = match fs::read(&abs) {
        Ok(c) => c,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Err(ApiError::conflict("deleted")),
        Err(e) => return Err(e.into()),
    };
    if version(&cur) != expected {
        return Err(ApiError::conflict("changed"));
    }
    let d = history_dir(st, real)?;
    let old = fs::read(d.join(format!("{id}.md"))).map_err(|_| ApiError::not_found("version not found"))?;
    if old == cur {
        return Ok(version(&cur));
    }
    if !cur.is_empty() {
        let author = read_writer(&d.join(HEAD));
        snapshot(&d, &ids(&d), &cur, &author, now, st.history_days)?;
    }
    replace(&st.root, real, &abs, &old)?;
    if let Err(e) = set_author(&st.root, real, w) {
        eprintln!("history: {real}: {e}");
    }
    Ok(version(&old))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::api::{delete_real, move_real, write_versioned};
    use crate::auth::{self, SESSION_COOKIE, SHARE_HEADER, SessionKind};
    use crate::shares::Perm;

    fn vault(tag: &str) -> (PathBuf, AppState) {
        let d = std::env::temp_dir().join(format!("burrow-hist-{tag}-{}", auth::random_hex(6)));
        fs::create_dir_all(d.join("A/sub")).unwrap();
        let d = d.canonicalize().unwrap();
        fs::write(d.join("A/note.md"), "v0").unwrap();
        fs::write(d.join("A/sub/deep.md"), "deep0").unwrap();
        (d.clone(), crate::test_state(&d))
    }

    fn share(token: &str, path: &str, is_dir: bool, perm: Perm) -> Share {
        Share { token: token.into(), path: path.into(), is_dir, perm, expires_at: None, password: None, created_at: 0, name: None, items: Vec::new(), by: None, claimed: None, to_remote: None, to_account: None, taken: None, invite: false }
    }

    fn snaps(root: &Path, real: &str) -> Vec<(u64, String, String)> {
        let d = dir(root, real);
        ids(&d)
            .into_iter()
            .map(|id| {
                let body = fs::read_to_string(d.join(format!("{id}.md"))).unwrap();
                (id, body, read_writer(&d.join(format!("{id}.json"))).by)
            })
            .collect()
    }

    #[test]
    fn decision_table() {
        let t = 1_000_000_000_000;
        // (newest, author, writer, now) → due
        let cases = [
            (None, "owner", "owner", t, true),                      // (c) first snapshot
            (Some(t), "owner", "owner", t + 4 * MIN, false),        // recent, same writer
            (Some(t), "owner", "owner", t + GAP - 1, false),        // just under 5 min
            (Some(t), "owner", "owner", t + GAP, true),             // (a) 5 min exactly
            (Some(t), "owner", "owner", t + HOUR, true),            // (a)
            (Some(t), "owner", "share:abcd1234", t + MIN, true),    // (b) writer change
            (Some(t), "share:abcd1234", "owner", t + MIN, true),    // (b) back to owner
            (Some(t), "share:abcd1234", "share:abcd1234", t + MIN, false),
            (Some(t), "share:abcd1234", "share:ffff0000", t + MIN, true), // another link
            (Some(t + MIN), "owner", "owner", t, false),            // clock went backwards
        ];
        for (i, (newest, author, writer, now, want)) in cases.into_iter().enumerate() {
            assert_eq!(due(newest, author, writer, now), want, "case {i}");
        }
    }

    #[test]
    fn snapshots_on_save() {
        let (d, _st) = vault("save");
        let o = Writer::owner();
        let s = Writer { by: "share:abcd1234".into(), name: Some("A".into()), person: false, of: None, via: None, remote: None };
        let t = 1_700_000_000_000;
        let f = |cur: &str, new: &str, w: &Writer, now| before_write(&d, "A/note.md", cur.as_bytes(), new.as_bytes(), w, now, 365).unwrap();
        assert_eq!(f("v0", "v1", &o, t), Some(t)); // (c)
        assert_eq!(f("v1", "v2", &o, t + MIN), None); // 1 min later
        assert_eq!(f("v2", "v2", &o, t + 10 * MIN), None); // unchanged save
        assert_eq!(f("", "x", &o, t + 10 * MIN), None); // empty note
        assert_eq!(f("v2", "v3", &o, t + 5 * MIN), Some(t + 5 * MIN)); // (a)
        // Dedupe: identical to the newest snapshot, even when due.
        fs::write(dir(&d, "A/note.md").join(format!("{}.md", t + 5 * MIN)), "v3").unwrap();
        assert_eq!(f("v3", "v4", &o, t + 20 * MIN), None);
        // (b): a share writes 1 minute later; the snapshot keeps the owner's text, by owner.
        assert_eq!(f("v4", "s1", &s, t + 21 * MIN), Some(t + 21 * MIN));
        set_author(&d, "A/note.md", &s).unwrap();
        assert_eq!(f("s1", "s2", &s, t + 22 * MIN), None);
        // Back to the owner: the share's text is kept, labelled with the share.
        assert_eq!(f("s2", "o1", &o, t + 23 * MIN), Some(t + 23 * MIN));
        set_author(&d, "A/note.md", &o).unwrap();
        assert!(!dir(&d, "A/note.md").join(HEAD).exists());
        let got: Vec<_> = snaps(&d, "A/note.md").into_iter().map(|(_, b, by)| (b, by)).collect();
        let want = [("v0", "owner"), ("v3", "owner"), ("v4", "owner"), ("s2", "share:abcd1234")];
        assert_eq!(got, want.map(|(a, b)| (a.to_string(), b.to_string())));
        // Same ms twice: ids stay unique and increasing.
        assert_eq!(f("o1", "o2", &s, t + 23 * MIN), Some(t + 23 * MIN + 1));
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn save_path_snapshots_and_keeps_bytes() {
        let (d, st) = vault("wv");
        let v0 = version(b"v0");
        let v1 = write_versioned(&st, "A/note.md", "v1", Some(&v0), &Writer::owner()).unwrap();
        assert_eq!(fs::read_to_string(d.join("A/note.md")).unwrap(), "v1");
        write_versioned(&st, "A/note.md", "v2", Some(&v1), &Writer::owner()).unwrap();
        let got: Vec<_> = snaps(&d, "A/note.md").into_iter().map(|(_, b, _)| b).collect();
        assert_eq!(got, ["v0"]);
        // A failed snapshot is logged and the save still happens.
        let hd = dir(&d, "A/note.md");
        fs::remove_dir_all(&hd).unwrap();
        fs::write(&hd, "not a folder").unwrap();
        let v3 = write_versioned(&st, "A/note.md", "v3", None, &Writer::owner()).unwrap();
        assert_eq!(v3, version(b"v3"));
        assert_eq!(fs::read_to_string(d.join("A/note.md")).unwrap(), "v3");
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn a_page_keeps_when_it_was_made() {
        let (d, st) = vault("created");
        let o = Writer::owner();
        let at = |real: &str| created(&d, real, &fs::metadata(d.join(real)).unwrap());
        let save = |real: &str, text: &str| write_versioned(&st, real, text, None, &o).unwrap();
        let made = at("A/note.md");
        std::thread::sleep(std::time::Duration::from_millis(30));
        save("A/note.md", "v1");
        save("A/note.md", "v2");
        assert_eq!(at("A/note.md"), made);
        // moved, also to where a page that's gone left its history
        fs::create_dir_all(dir(&d, "A/old.md")).unwrap();
        fs::write(dir(&d, "A/old.md").join(CREATED), "5").unwrap();
        move_real(&st, "A/note.md", "A/old.md").unwrap();
        assert_eq!((at("A/old.md"), snaps(&d, "A/old.md").len()), (made, 1));
        // a new page with the old name is new
        save("A/note.md", "new");
        assert!(at("A/note.md") > made);
        // saved by an older Burrow: its first kept version is the best sign there is
        let hd = dir(&d, "A/note.md");
        fs::create_dir_all(&hd).unwrap();
        fs::write(hd.join("1700000000000.md"), "first").unwrap();
        assert_eq!(at("A/note.md"), 1_700_000_000_000);
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn retention_two_years() {
        // now is aligned to a week (so also to a day and an hour); one
        // snapshot every 30 minutes for 730 days.
        let now = 2_900 * WEEK;
        let half = 30 * MIN;
        let all: Vec<u64> = (0..=730 * 48).map(|k| now - k * half).collect();
        let survivors = |days| {
            let drop: std::collections::HashSet<u64> = thin(&all, now, days).into_iter().collect();
            let mut ages: Vec<u64> = all.iter().filter(|id| !drop.contains(id)).map(|id| now - id).collect();
            ages.sort_unstable();
            ages
        };
        let mut want: Vec<u64> = (0..48).map(|k| k * half).collect(); // last 24 h: all 48
        want.push(DAY); // hourly: the newest in each clock hour
        want.extend((24..168).map(|h| h * HOUR + half));
        want.push(7 * DAY); // daily
        want.extend((7..90).map(|d| d * DAY + half));
        want.push(90 * DAY); // weekly
        let weekly_rest = |last_week: u64| (14..=last_week).map(|k| 7 * (k - 1) * DAY + half);
        let mut want365 = want.clone();
        want365.extend(weekly_rest(53)); // up to 365 days
        assert_eq!(want365.len(), 48 + 145 + 84 + 41);
        assert_eq!(survivors(365), want365);
        let mut forever = want.clone();
        forever.extend(weekly_rest(105)); // 0 = keep forever (to 730 days)
        assert_eq!(forever.len(), 370);
        assert_eq!(survivors(0), forever);
        // Shorter limit: nothing older than 30 days.
        let s30 = survivors(30);
        assert_eq!(*s30.last().unwrap(), 29 * DAY + half);
        assert_eq!(s30.len(), 48 + 145 + 1 + 23); // daily: 7d, then d·D+30m for d = 7..=29
        // The newest 20 survive whatever their age.
        let old: Vec<u64> = (0..30).map(|k| now - 800 * DAY - k * MIN).collect();
        let drop = thin(&old, now, 365);
        assert_eq!(drop, old[20..].to_vec());
    }

    #[test]
    fn history_follows_moves() {
        let (d, st) = vault("mv");
        let o = Writer::owner();
        write_versioned(&st, "A/note.md", "v1", None, &o).unwrap();
        write_versioned(&st, "A/sub/deep.md", "deep1", None, &o).unwrap();
        // Note move and rename.
        move_real(&st, "A/note.md", "A/sub/renamed.md").unwrap();
        assert_eq!(snaps(&d, "A/sub/renamed.md").len(), 1);
        assert!(!dir(&d, "A/note.md").exists());
        // Case-only rename.
        move_real(&st, "A/sub/renamed.md", "A/sub/Renamed.md").unwrap();
        let names: Vec<_> = fs::read_dir(dir(&d, "A/sub")).unwrap().map(|e| e.unwrap().file_name().into_string().unwrap()).collect();
        assert!(names.contains(&"Renamed.md".to_string()) && !names.contains(&"renamed.md".to_string()), "{names:?}");
        assert_eq!(snaps(&d, "A/sub/Renamed.md")[0].1, "v0");
        // Folder move: everything beneath follows; the empty old folder is pruned.
        fs::create_dir(d.join("B")).unwrap();
        move_real(&st, "A/sub", "B/moved").unwrap();
        assert_eq!(snaps(&d, "B/moved/Renamed.md")[0].1, "v0");
        assert_eq!(snaps(&d, "B/moved/deep.md")[0].1, "deep0");
        assert!(!dir(&d, "A").exists());
        // A stale history at the destination is merged, not lost.
        fs::create_dir_all(dir(&d, "C/x.md")).unwrap();
        fs::write(dir(&d, "C/x.md").join("5.md"), "stale").unwrap();
        fs::create_dir(d.join("C")).unwrap();
        move_real(&st, "B/moved/deep.md", "C/x.md").unwrap();
        assert_eq!(snaps(&d, "C/x.md").len(), 2);
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn delete_keeps_history_in_trash() {
        let (d, st) = vault("rm");
        write_versioned(&st, "A/note.md", "v1", None, &Writer::owner()).unwrap();
        write_versioned(&st, "A/sub/deep.md", "deep1", None, &Writer::owner()).unwrap();
        let t = delete_real(&st, "A/note.md", "owner").unwrap();
        let h = trash_sibling(&t);
        assert_eq!(ids(&h).len(), 1);
        assert!(!dir(&d, "A/note.md").exists() && dir(&d, "A/sub/deep.md").exists());
        let t = delete_real(&st, "A", "owner").unwrap();
        assert!(trash_sibling(&t).join("sub/deep.md").is_dir());
        assert!(!dir(&d, "A").exists());
        // Same-second deletes never share a history sibling.
        fs::write(d.join("x.history"), "a").unwrap();
        fs::write(d.join("x"), "b").unwrap();
        let a = delete_real(&st, "x.history", "owner").unwrap();
        let b = delete_real(&st, "x", "owner").unwrap();
        assert_ne!(trash_sibling(&b), a);
        let _ = fs::remove_dir_all(&d);
    }

    fn headers(st: &AppState, share_token: Option<&str>) -> HeaderMap {
        let mut h = HeaderMap::new();
        match share_token {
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
    fn access_rules() {
        let (d, st) = vault("acc");
        *st.shares.lock().unwrap() = vec![
            share("editdir0000000000", "A", true, Perm::Edit),
            share("readdir0000000000", "A", true, Perm::Read),
            share("editpage000000000", "A/note.md", false, Perm::Edit),
            share("readpage000000000", "A/note.md", false, Perm::Read),
        ];
        let owner = access(&st, &headers(&st, None)).unwrap();
        assert_eq!(target(&owner, "A/note.md").unwrap(), "A/note.md");
        let ed = access(&st, &headers(&st, Some("editdir0000000000"))).unwrap();
        assert_eq!(target(&ed, "note.md").unwrap(), "A/note.md"); // in scope
        assert_eq!(target(&ed, "sub/deep.md").unwrap(), "A/sub/deep.md");
        assert_eq!(target(&ed, "../B/x.md").unwrap_err().status, 400); // out of scope
        assert_eq!(Writer::from_scope(&ed), Writer { by: "share:editdir0".into(), name: Some("A".into()), person: false, of: None, via: None, remote: None });
        for t in ["readdir0000000000", "editpage000000000", "readpage000000000"] {
            assert_eq!(access(&st, &headers(&st, Some(t))).unwrap_err().status, 403, "{t}");
        }
        assert_eq!(access(&st, &HeaderMap::new()).unwrap_err().status, 401);
        // Labels, as seen by the owner and by visitors.
        let shares = st.shares.lock().unwrap().clone();
        let s = Writer::from_scope(&ed);
        let o = Writer::owner();
        assert_eq!(label(&o, &o, &shares, &Users::default()), ("owner".into(), "You".into()));
        assert_eq!(label(&s, &o, &shares, &Users::default()), ("share:editdir0".into(), "Shared link (Can edit) · A".into()));
        assert_eq!(label(&o, &s, &shares, &Users::default()).1, "Owner");
        assert_eq!(label(&s, &s, &shares, &Users::default()).1, "You"); // a visitor's own edits never show the owner's name for them
        let other = Writer { by: "share:zzzzzzzz".into(), name: Some("Secret".into()), person: false, of: None, via: None, remote: None };
        assert_eq!(label(&other, &s, &shares, &Users::default()), ("share".into(), "Shared link (Can edit)".into()));
        assert_eq!(label(&other, &o, &shares, &Users::default()).1, "Shared link (Can edit) · Secret"); // deleted link
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn path_and_id_validation() {
        let o = Scope::owner();
        for bad in ["../x.md", ".burrow/history/A/note.md", "A/.burrow/x.md", "a\\b.md", "A/../x.md", ""] {
            assert_eq!(target(&o, bad).unwrap_err().status, 400, "{bad:?}");
        }
        for bad in ["A/pic.png", "A", "A/x.pdf"] {
            assert_eq!(target(&o, bad).unwrap_err().status, 400, "{bad:?}");
        }
        for good in ["A/x.md", "A/Books.base", "a.csv", "b.TXT", "c.json"] {
            assert!(target(&o, good).is_ok(), "{good:?}");
        }
        assert_eq!(parse_id("1700000000000").unwrap(), 1_700_000_000_000);
        for bad in ["", "-1", "+1", "1.md", "12a", "../1", " 1", "1e3", "99999999999999999999", "１"] {
            assert!(parse_id(bad).is_err(), "{bad:?}");
        }
    }

    #[test]
    fn restore_with_conflict() {
        let (d, st) = vault("rs");
        let o = Writer::owner();
        let s = Writer { by: "share:abcd1234".into(), name: Some("A".into()), person: false, of: None, via: None, remote: None };
        let v1 = write_versioned(&st, "A/note.md", "v1", None, &o).unwrap();
        let id = ids(&dir(&d, "A/note.md"))[0];
        // Stale version → 409, nothing changes.
        let e = restore_real(&st, "A/note.md", id, &version(b"v0"), &s, now_ms()).unwrap_err();
        assert_eq!((e.status.as_u16(), e.msg.as_str()), (409, "changed"));
        assert_eq!(fs::read_to_string(d.join("A/note.md")).unwrap(), "v1");
        assert_eq!(restore_real(&st, "A/note.md", 42, &v1, &s, now_ms()).unwrap_err().status, 404);
        // Restore: the current text is snapshotted first, then replaced.
        let v = restore_real(&st, "A/note.md", id, &v1, &s, now_ms()).unwrap();
        assert_eq!(v, version(b"v0"));
        assert_eq!(fs::read_to_string(d.join("A/note.md")).unwrap(), "v0");
        let got: Vec<_> = snaps(&d, "A/note.md").into_iter().map(|(_, b, by)| (b, by)).collect();
        assert_eq!(got, [("v0".to_string(), "owner".to_string()), ("v1".into(), "owner".into())]);
        // The restorer is now the author of the text.
        assert_eq!(read_writer(&dir(&d, "A/note.md").join(HEAD)), s);
        // Restoring what is already there is a no-op.
        assert_eq!(restore_real(&st, "A/note.md", id, &v, &s, now_ms()).unwrap(), v);
        assert_eq!(snaps(&d, "A/note.md").len(), 2);
        fs::remove_file(d.join("A/note.md")).unwrap();
        assert_eq!(restore_real(&st, "A/note.md", id, &v, &s, now_ms()).unwrap_err().msg, "deleted");
        let _ = fs::remove_dir_all(&d);
    }
}
