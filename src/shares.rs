//! Share links: persistence, scoping (client <-> real paths), path rewriting.

use std::fs;
use std::io;
use std::path::Path;

use serde::{Deserialize, Serialize};

use crate::error::{ApiError, ApiResult};
use crate::notes::{basename, clean, is_at_or_under, is_md, join, parent};

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Perm {
    Read,
    Edit,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct SharePw {
    pub salt: String,
    pub hash: String,
}

/// One shared page, folder or file of a person share.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct Item {
    pub path: String,
    pub is_dir: bool,
    pub perm: Perm,
}

/// A share link. Two kinds share one record, told apart by `name`:
///
/// - **Legacy link** (`name` absent): one item in `path`/`is_dir`/`perm`, mapped
///   at the client root exactly as before (no extra path segment). Serialized
///   byte-for-byte as before: `name` and `items` are never written.
/// - **Person share** (`name` set): any number of `items`, each its own top-level
///   entry under a virtual root. `perm` is the default for new items. The
///   top-level `path` is `""` and `is_dir` is `false`, so a binary that predates
///   person shares reads it as a share of a single file at the notes root, which
///   does not exist: the link resolves to nothing rather than to the whole vault.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct Share {
    pub token: String,
    pub path: String,
    pub is_dir: bool,
    pub perm: Perm,
    pub expires_at: Option<u64>,
    pub password: Option<SharePw>,
    pub created_at: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub items: Vec<Item>,
    /// Who made the link: absent for the owner (every link before accounts
    /// could share is the owner's), else the user id. Never sent to clients.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub by: Option<String>,
}

/// Client namespace of the items shared WITH the owner (they live in users'
/// private spaces). A dot segment: `notes::clean` refuses it and the vault
/// walk skips it, so it can never be the name of a real file or folder in the
/// vault, and the owner's vault paths are unchanged.
pub const SHARED_ROOT: &str = ".shared";
/// `Grant::to` for the owner.
pub const TO_OWNER: &str = "owner";
/// Prefix of account-share handles (link tokens are 48 hex digits).
pub const GRANT_PREFIX: &str = "acct_";

/// An account share ("share with Maja"): items of the sharer's own notes,
/// granted to another account. Kept apart from links (`.burrow/grants.json`)
/// and without a token, so it can never be opened as a link.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct Grant {
    /// Handle for the sharer's management calls (`acct_<hex>`); not a secret
    /// and never accepted as a link token.
    pub id: String,
    /// The sharer: absent for the owner, else a user id.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub by: Option<String>,
    /// The recipient: `"owner"` or a user id.
    pub to: String,
    /// The recipient's display name when shared (the live name wins).
    #[serde(default)]
    pub name: String,
    /// Default permission of new items.
    pub perm: Perm,
    #[serde(default)]
    pub items: Vec<Item>,
    #[serde(default)]
    pub created_at: u64,
}

impl Grant {
    pub fn covers(&self, real: &str) -> bool {
        self.items.iter().any(|i| is_at_or_under(real, &i.path))
    }
}

pub fn load_grants(file: &Path) -> io::Result<Vec<Grant>> {
    match fs::read(file) {
        Ok(b) => serde_json::from_slice(&b).map_err(io::Error::other),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(Vec::new()),
        Err(e) => Err(e),
    }
}

pub fn save_grants(file: &Path, grants: &[Grant]) -> io::Result<()> {
    let json = serde_json::to_vec_pretty(grants).map_err(io::Error::other)?;
    crate::notes::atomic_write(file, &json)
}

/// `rewrite_moved` for account shares.
pub fn rewrite_moved_grants(grants: &mut [Grant], from: &str, to: &str) -> bool {
    let mut changed = false;
    for g in grants.iter_mut() {
        for i in g.items.iter_mut() {
            changed |= moved(&mut i.path, from, to);
        }
    }
    changed
}

/// `drop_under` for account shares (the share itself stays, even empty).
pub fn drop_under_grants(grants: &mut [Grant], path: &str) -> bool {
    if path.is_empty() {
        return false;
    }
    let mut changed = false;
    for g in grants.iter_mut() {
        let n = g.items.len();
        g.items.retain(|i| !is_at_or_under(&i.path, path));
        changed |= g.items.len() != n;
    }
    changed
}

/// Whether real path `real` lies in the namespace of account `by` (None =
/// the owner's vault, which never includes dot folders; Some = that user's space).
pub fn in_namespace(by: Option<&str>, real: &str) -> bool {
    match by {
        None => !real.starts_with('.'),
        Some(id) => crate::users::valid_id(id) && is_at_or_under(real, &crate::users::space_of(id)),
    }
}

/// One source of shared items in a scope: who shares them and their display name.
pub struct Source<'a> {
    pub by: Option<&'a str>,
    pub from: &'a str,
    pub items: &'a [Item],
}

#[derive(Serialize, Debug)]
pub struct ItemOut {
    pub path: String,
    pub is_dir: bool,
    pub perm: Perm,
    pub label: String,
}

#[derive(Serialize, Debug)]
pub struct ShareOut {
    pub token: String,
    /// Legacy links only (null for person shares).
    pub path: Option<String>,
    pub is_dir: bool,
    pub perm: Perm,
    pub expires_at: Option<u64>,
    pub has_password: bool,
    pub created_at: u64,
    pub name: Option<String>,
    pub items: Vec<ItemOut>,
    /// "link" (one-off link) or "person" (person link).
    pub kind: &'static str,
}

/// Longest person name, in chars.
pub const MAX_NAME: usize = 60;

/// Validate a person's name: trimmed, 1–60 chars, no control characters.
pub fn clean_name(raw: &str) -> ApiResult<String> {
    let n = raw.trim();
    if n.is_empty() || n.chars().count() > MAX_NAME || n.chars().any(char::is_control) {
        return Err(ApiError::bad("name must be 1–60 characters"));
    }
    Ok(n.to_string())
}

/// Effective permission of a shared item: plain files are always read-only.
pub fn item_perm(path: &str, is_dir: bool, perm: Perm) -> Perm {
    if is_dir || is_md(path) { perm } else { Perm::Read }
}

/// Display name of a shared real path: its basename, or "Notes" for the root.
pub fn path_label(path: &str) -> &str {
    if path.is_empty() { "Notes" } else { basename(path) }
}

/// `name` with " (n)" added, before the extension for files ("Plan (2).md").
fn numbered_label(name: &str, is_dir: bool, n: usize) -> String {
    match name.rfind('.') {
        Some(i) if !is_dir && i > 0 => format!("{} ({n}){}", &name[..i], &name[i..]),
        _ => format!("{name} ({n})"),
    }
}

/// Top-level client names of `items` (deduplicated by path, first wins), in
/// item order: the basename, or " (2)", " (3)"… on a clash.
pub fn labeled(items: &[Item]) -> Vec<(&Item, String)> {
    labeled_after(&[], items)
}

/// Like `labeled`, after the `taken` entries (real path, label), whose paths
/// and labels the items then can't use.
pub fn labeled_after<'a>(taken: &[(&str, &str)], items: &'a [Item]) -> Vec<(&'a Item, String)> {
    label_indices(taken, items).into_iter().map(|(i, l)| (&items[i], l)).collect()
}

/// `labeled_after` by index into `items`.
fn label_indices(taken: &[(&str, &str)], items: &[Item]) -> Vec<(usize, String)> {
    let mut out: Vec<(usize, String)> = Vec::new();
    for (idx, it) in items.iter().enumerate() {
        if out.iter().any(|(o, _)| items[*o].path == it.path) || taken.iter().any(|(p, _)| *p == it.path) {
            continue;
        }
        let base = path_label(&it.path);
        let mut n = 1;
        let label = loop {
            let cand = if n == 1 { base.to_string() } else { numbered_label(base, it.is_dir, n) };
            if !out.iter().any(|(_, l)| *l == cand) && !taken.iter().any(|(_, l)| *l == cand) {
                break cand;
            }
            n += 1;
        };
        out.push((idx, label));
    }
    out
}

impl Share {
    pub fn expired(&self, now: u64) -> bool {
        self.expires_at.is_some_and(|e| e <= now)
    }
    pub fn is_person(&self) -> bool {
        self.name.is_some()
    }
    pub fn out(&self) -> ShareOut {
        self.out_with(|p| p.to_string())
    }
    /// `out` with real paths shown as `client` maps them (a user's "My notes/…").
    pub fn out_with(&self, client: impl Fn(&str) -> String) -> ShareOut {
        let items = if self.is_person() {
            labeled(&self.items)
                .into_iter()
                .map(|(i, label)| ItemOut { path: client(&i.path), is_dir: i.is_dir, perm: i.perm, label })
                .collect()
        } else {
            vec![ItemOut { path: client(&self.path), is_dir: self.is_dir, perm: self.perm, label: self.label().to_string() }]
        };
        ShareOut {
            kind: if self.is_person() { "person" } else { "link" },
            token: self.token.clone(),
            path: (!self.is_person()).then(|| client(&self.path)),
            is_dir: self.is_dir,
            perm: self.perm,
            expires_at: self.expires_at,
            has_password: self.password.is_some(),
            created_at: self.created_at,
            name: self.name.clone(),
            items,
        }
    }
    /// Display name: the person, or the shared item's name for a legacy link.
    pub fn label(&self) -> &str {
        match &self.name {
            Some(n) => n,
            None => path_label(&self.path),
        }
    }
    /// Whether this share gives access to real path `real` (an item at or above it).
    pub fn covers(&self, real: &str) -> bool {
        if self.is_person() {
            self.items.iter().any(|i| is_at_or_under(real, &i.path))
        } else {
            is_at_or_under(real, &self.path)
        }
    }
}

pub fn load(file: &Path) -> io::Result<Vec<Share>> {
    match fs::read(file) {
        Ok(b) => serde_json::from_slice(&b).map_err(io::Error::other),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(Vec::new()),
        Err(e) => Err(e),
    }
}

pub fn save(file: &Path, shares: &[Share]) -> io::Result<()> {
    let json = serde_json::to_vec_pretty(shares).map_err(io::Error::other)?;
    crate::notes::atomic_write(file, &json)
}

pub(crate) fn moved(path: &mut String, from: &str, to: &str) -> bool {
    if from.is_empty() || !is_at_or_under(path, from) {
        return false;
    }
    *path = format!("{to}{}", &path[from.len()..]);
    true
}

/// After moving real path `from` → `to`, rewrite share paths (and person-share
/// items) at/under `from`.
pub fn rewrite_moved(shares: &mut [Share], from: &str, to: &str) -> bool {
    let mut changed = false;
    for s in shares.iter_mut() {
        if s.is_person() {
            for i in s.items.iter_mut() {
                changed |= moved(&mut i.path, from, to);
            }
        } else {
            changed |= moved(&mut s.path, from, to);
        }
    }
    changed
}

/// After deleting real path `path`, drop legacy shares at/under it and the
/// matching items of person shares (a person share itself stays, even empty).
pub fn drop_under(shares: &mut Vec<Share>, path: &str) -> bool {
    if path.is_empty() {
        return false;
    }
    let mut changed = false;
    shares.retain_mut(|s| {
        if s.is_person() {
            let n = s.items.len();
            s.items.retain(|i| !is_at_or_under(&i.path, path));
            changed |= s.items.len() != n;
            true
        } else {
            let keep = !is_at_or_under(&s.path, path);
            changed |= !keep;
            keep
        }
    });
    changed
}

/// One access root of a scope.
#[derive(Clone, Debug, PartialEq)]
pub struct Root {
    /// Real path ("" = the whole notes dir).
    pub real: String,
    /// Top-level client name; "" for the owner and legacy links (mapped at the client root).
    pub label: String,
    /// A single file (page or plain file), not a folder.
    pub file: bool,
    /// Effective edit permission (never for plain files).
    pub edit: bool,
    /// A user's own space ("My notes").
    pub own: bool,
    /// The owner's whole vault (the owner scope's first root).
    pub vault: bool,
    /// Owner scope: an item shared with the owner, under `SHARED_ROOT`.
    pub incoming: bool,
    /// Whose notes these are: None = the owner's vault, Some = a user id.
    pub by: Option<String>,
    /// Display name of who shares it ("you" for your own), for the UI.
    pub from: String,
}

impl Root {
    fn new(real: &str, label: String, file: bool, edit: bool, by: Option<&str>) -> Self {
        Root { real: real.to_string(), label, file, edit, own: false, vault: false, incoming: false, by: by.map(str::to_string), from: String::new() }
    }

    /// The private space this root's notes live in (a user's), if any: what
    /// it references must stay inside it.
    pub fn space(&self) -> Option<String> {
        self.by.as_deref().map(crate::users::space_of)
    }

    /// A shared note ("page"), as opposed to a folder or a plain file.
    pub fn is_page(&self) -> bool {
        self.file && is_md(&self.real)
    }

    /// Whether this page may fetch the referenced file at real path `real`.
    /// Read-only pages may fetch anything their note references. Edit pages
    /// could add references at will, so they are also confined to the note's
    /// folder and its subfolders.
    /// A page from a user's space never fetches anything outside that space.
    pub fn page_can_fetch(&self, real: &str) -> bool {
        self.is_page() && in_namespace(self.by.as_deref(), real) && (!self.edit || is_at_or_under(real, parent(&self.real)))
    }

    /// The vault root (`""`) holds no dot folders (`.burrow`, the spaces).
    fn contains(&self, real: &str) -> bool {
        if self.file {
            real == self.real
        } else if self.real.is_empty() {
            !real.starts_with('.')
        } else {
            is_at_or_under(real, &self.real)
        }
    }
}

/// Access scope: maps client paths to real paths and answers permissions per path.
///
/// The owner and legacy links have exactly one root with an empty label, mapped
/// at the client root as before. A person share (`person` set) has a virtual,
/// read-only client root whose entries are its roots, each under its label.
/// Where roots nest, a real path belongs to the deepest one (its perm wins).
#[derive(Clone, Debug)]
pub struct Scope {
    pub roots: Vec<Root>,
    /// Person share: the person's name.
    pub person: Option<String>,
    /// Display name for history (`Writer::name`): the person, or a legacy link's item name.
    pub label: String,
    /// Share token (None for the owner and users), echoed into generated file URLs.
    pub token: Option<String>,
    /// Signed-in user: their id. The scope is then virtual like a person share's.
    pub user: Option<String>,
    /// A link's sharer (None for the owner's links and for accounts).
    pub link_by: Option<String>,
    /// Password-locked folders (real paths) this request hasn't unlocked: nothing inside is served.
    pub locked: Vec<String>,
    /// Locked folders this browser has open, each with when it locks again (bumped on use).
    pub open: Vec<crate::locks::Open>,
}

/// Roots of `sources`' items in order, labels deduplicated after `taken`;
/// an item outside its sharer's namespace is left out.
fn source_roots(taken: &[(&str, &str)], sources: &[Source]) -> Vec<Root> {
    let mut items: Vec<Item> = Vec::new();
    let mut whose: Vec<usize> = Vec::new();
    for (si, s) in sources.iter().enumerate() {
        for it in s.items.iter().filter(|i| in_namespace(s.by, &i.path)) {
            items.push(it.clone());
            whose.push(si);
        }
    }
    label_indices(taken, &items)
        .into_iter()
        .map(|(i, label)| {
            let it = &items[i];
            let s = &sources[whose[i]];
            let mut r = Root::new(&it.path, label, !it.is_dir, item_perm(&it.path, it.is_dir, it.perm) == Perm::Edit, s.by);
            r.from = s.from.to_string();
            r
        })
        .collect()
}

impl Scope {
    /// The owner's vault alone.
    pub fn owner() -> Self {
        Self::owner_with(&[])
    }

    /// The owner: the vault, mapped at the client root exactly as always,
    /// plus the items users shared with the owner, under `SHARED_ROOT`.
    pub fn owner_with(sources: &[Source]) -> Self {
        let mut vault = Root::new("", String::new(), false, true, None);
        vault.vault = true;
        vault.from = "you".into();
        let mut roots = vec![vault];
        roots.extend(source_roots(&[], sources).into_iter().map(|mut r| {
            r.incoming = true;
            r
        }));
        Self { roots, person: None, label: String::new(), token: None, user: None, link_by: None, locked: Vec::new(), open: Vec::new() }
    }

    pub fn for_share(s: &Share) -> Self {
        let by = s.by.as_deref();
        let root = |path: &str, is_dir: bool, perm: Perm, label: String| Root::new(path, label, !is_dir, item_perm(path, is_dir, perm) == Perm::Edit, by);
        let roots = if s.is_person() {
            labeled(&s.items).into_iter().filter(|(i, _)| in_namespace(by, &i.path)).map(|(i, l)| root(&i.path, i.is_dir, i.perm, l)).collect()
        } else {
            vec![root(&s.path, s.is_dir, s.perm, String::new())]
        };
        Self { roots, person: s.name.clone(), label: s.label().to_string(), token: Some(s.token.clone()), user: None, link_by: s.by.clone(), locked: Vec::new(), open: Vec::new() }
    }

    /// A signed-in user: "My notes" (their space, edit and manage) first, then
    /// the items of their linked person shares, in share order, labels
    /// deduplicated as in a person share ("My notes" is never reused).
    pub fn for_user(id: &str, name: &str, space: &str, linked: &[Share]) -> Self {
        let sources: Vec<Source> = linked.iter().filter(|s| s.is_person()).map(|s| Source { by: s.by.as_deref(), from: "", items: &s.items }).collect();
        Self::for_user_with(id, name, space, &sources)
    }

    /// `for_user` from item sources: linked person links, then account shares.
    pub fn for_user_with(id: &str, name: &str, space: &str, sources: &[Source]) -> Self {
        let mut mine = Root::new(space, crate::users::MY_NOTES.to_string(), false, true, Some(id));
        mine.own = true;
        mine.from = "you".into();
        let mut roots = vec![mine];
        // Nothing of the user's own space comes back as someone else's item.
        let theirs: Vec<Source> = sources.iter().filter(|s| s.by != Some(id)).map(|s| Source { by: s.by, from: s.from, items: s.items }).collect();
        roots.extend(source_roots(&[(space, crate::users::MY_NOTES)], &theirs));
        Self { roots, person: Some(name.to_string()), label: name.to_string(), token: None, user: Some(id.to_string()), link_by: None, locked: Vec::new(), open: Vec::new() }
    }

    /// The owner: neither a share nor a user.
    pub fn is_owner(&self) -> bool {
        self.token.is_none() && self.user.is_none()
    }

    /// A user's own space root.
    pub fn own_root(&self) -> Option<&Root> {
        self.roots.iter().find(|r| r.own)
    }

    /// Real path of the scope's private space (a user's "My notes" under
    /// `.burrow/spaces/`), which no other scope can reach.
    pub fn private_space(&self) -> Option<&str> {
        self.own_root().map(|r| r.real.as_str()).filter(|r| r.starts_with(".burrow/"))
    }

    /// Person share: the client root is virtual.
    pub fn is_virtual(&self) -> bool {
        self.person.is_some()
    }

    /// The single root of the owner or a legacy link.
    pub fn legacy(&self) -> Option<&Root> {
        if self.is_virtual() { None } else { self.roots.first() }
    }

    /// Legacy link of a single page or file (the old `scope.file`).
    pub fn legacy_file(&self) -> bool {
        self.legacy().is_some_and(|r| r.file)
    }

    /// Legacy page link (the old `scope.is_page()`).
    pub fn legacy_page(&self) -> Option<&Root> {
        self.legacy().filter(|r| r.is_page())
    }

    /// Index of the root real path `real` belongs to (the deepest match).
    pub fn root_idx(&self, real: &str) -> Option<usize> {
        self.roots.iter().enumerate().filter(|(_, r)| r.contains(real)).max_by_key(|(_, r)| r.real.len()).map(|(i, _)| i)
    }

    pub fn root_of(&self, real: &str) -> Option<&Root> {
        self.root_idx(real).map(|i| &self.roots[i])
    }

    /// The owner's path below `SHARED_ROOT` (uncleaned), if `client` is there.
    fn shared_rest<'a>(&self, client: &'a str) -> Option<&'a str> {
        if !self.is_owner() {
            return None;
        }
        let c = client.trim_matches('/');
        if c == SHARED_ROOT { Some("") } else { c.strip_prefix(SHARED_ROOT)?.strip_prefix('/') }
    }

    /// `notes::clean`, but also accepting the owner's `SHARED_ROOT` paths.
    pub fn client_clean(&self, client: &str) -> ApiResult<String> {
        match self.shared_rest(client) {
            Some(rest) => Ok(join(SHARED_ROOT, &clean(rest)?)),
            None => clean(client),
        }
    }

    /// Client path → real path.
    /// Client path → real path, refusing what's inside a locked folder (423 `locked:<its client path>`).
    /// Using something inside an open one keeps it open another 15 minutes.
    pub fn to_real(&self, client: &str) -> ApiResult<String> {
        let real = self.to_real_unlocked(client)?;
        self.lock_check(&real)?;
        Ok(real)
    }

    pub fn lock_check(&self, real: &str) -> ApiResult<()> {
        if let Some(l) = self.locked.iter().find(|l| crate::notes::is_at_or_under(real, l)) {
            return Err(ApiError::new(axum::http::StatusCode::LOCKED, format!("locked:{}", self.to_client(l).unwrap_or_default())));
        }
        for (p, t) in &self.open {
            if crate::notes::is_at_or_under(real, p) {
                t.store(crate::locks::now_ms() + crate::locks::IDLE_MS, std::sync::atomic::Ordering::Relaxed);
            }
        }
        Ok(())
    }

    /// Inside a folder still locked to this request: left out of listings.
    pub fn hidden(&self, real: &str) -> bool {
        self.locked.iter().any(|l| crate::notes::is_at_or_under(real, l))
    }

    /// A password-locked folder's state for this request: "locked" or "open" (None: not locked).
    pub fn lock_state(&self, real: &str) -> Option<&'static str> {
        if self.locked.iter().any(|l| l == real) {
            Some("locked")
        } else if self.open.iter().any(|(p, _)| p == real) {
            Some("open")
        } else {
            None
        }
    }

    /// Client path → real path without the lock check (for locking and unlocking themselves).
    pub fn to_real_unlocked(&self, client: &str) -> ApiResult<String> {
        let shared = self.shared_rest(client);
        let c = clean(shared.unwrap_or(client))?;
        let (root, rest, virt) = match self.legacy() {
            Some(r) if shared.is_none() => (r, c.as_str(), false),
            _ => {
                let (first, rest) = c.split_once('/').unwrap_or((c.as_str(), ""));
                let r = self.roots.iter().find(|r| !first.is_empty() && r.label == first && r.incoming == shared.is_some()).ok_or_else(|| ApiError::not_found("not found"))?;
                (r, rest, true)
            }
        };
        if root.file {
            // A legacy link also accepts "" and the file's own name; an item only its label.
            let ok = rest.is_empty() || (!virt && rest == basename(&root.real));
            if ok { Ok(root.real.clone()) } else { Err(ApiError::not_found("not found")) }
        } else {
            Ok(join(&root.real, rest))
        }
    }

    /// Real path → client path (None if outside the scope).
    pub fn to_client(&self, real: &str) -> Option<String> {
        let r = self.root_of(real)?;
        let rest = if r.file {
            if self.is_virtual() || r.incoming { "" } else { basename(&r.real) }
        } else if r.real.is_empty() {
            real
        } else if real == r.real {
            ""
        } else {
            real.strip_prefix(&r.real)?.strip_prefix('/')?
        };
        let path = join(&r.label, rest);
        Some(if r.incoming { join(SHARED_ROOT, &path) } else { path })
    }

    /// Whether `client` names something at the top level of a person share's
    /// virtual root (an item itself, or a new entry beside the items), or the
    /// owner's `SHARED_ROOT` or an entry right below it.
    pub fn at_virtual_root(&self, client: &str) -> bool {
        if let Some(rest) = self.shared_rest(client) {
            return clean(rest).is_ok_and(|c| !c.contains('/'));
        }
        self.is_virtual() && clean(client).is_ok_and(|c| !c.contains('/'))
    }

    /// Whether `real` is the caller's own (the owner's vault, a user's "My
    /// notes"): the only paths they may share.
    pub fn owns(&self, real: &str) -> bool {
        self.root_of(real).is_some_and(|r| r.vault || r.own)
    }

    /// Client path of `real` in the caller's own namespace.
    pub fn own_client(&self, real: &str) -> Option<String> {
        let r = self.roots.iter().find(|r| (r.vault || r.own) && r.contains(real))?;
        if r.vault {
            return Some(real.to_string());
        }
        let rest = if real == r.real { "" } else { real.strip_prefix(&r.real)?.strip_prefix('/')? };
        Some(join(&r.label, rest))
    }

    /// The owner's items from users (under `SHARED_ROOT`).
    pub fn incoming(&self) -> impl Iterator<Item = &Root> {
        self.roots.iter().filter(|r| r.incoming)
    }

    /// May the visitor write the file at `real`?
    pub fn can_edit_at(&self, real: &str) -> bool {
        self.root_of(real).is_some_and(|r| r.edit)
    }

    /// May the visitor create, rename or delete `real`? Only inside an edit
    /// folder root, and never a root itself or a path holding another root.
    pub fn can_manage_at(&self, real: &str) -> bool {
        self.root_of(real).is_some_and(|r| r.edit && !r.file) && !self.roots.iter().any(|r| is_at_or_under(&r.real, real))
    }

    /// Both paths belong to the same root (moves stay inside one folder item).
    pub fn same_root(&self, a: &str, b: &str) -> bool {
        self.root_idx(a).is_some() && self.root_idx(a) == self.root_idx(b)
    }

    /// Some root can be edited (cheap early 403 for read-only links).
    pub fn any_edit(&self) -> bool {
        self.roots.iter().any(|r| r.edit)
    }

    /// Some root is an edit folder.
    pub fn any_manage(&self) -> bool {
        self.roots.iter().any(|r| r.edit && !r.file)
    }

    /// History of `real` is visible: the owner's vault, or inside an edit folder root.
    pub fn history_at(&self, real: &str) -> bool {
        self.root_of(real).is_some_and(|r| r.vault || (r.edit && !r.file))
    }

    /// The page root whose note is `real`, if `real` is a shared page itself.
    pub fn page_at(&self, real: &str) -> Option<&Root> {
        self.root_of(real).filter(|r| r.is_page() && r.real == real)
    }

    /// The page whose rules apply to a page-only request (`/api/file?ref=`,
    /// `/api/base-rows`): a legacy page link's note, or the person share's
    /// page item named by `page` (a client path); with no `page`, the only
    /// page item if there is exactly one.
    pub fn page(&self, page: Option<&str>) -> ApiResult<&Root> {
        let not_page = || ApiError::bad("not a shared page");
        if let Some(r) = self.legacy()
            && !page.is_some_and(|p| self.shared_rest(p).is_some())
        {
            return if r.is_page() { Ok(r) } else { Err(not_page()) };
        }
        match page.map(str::trim).filter(|p| !p.is_empty()) {
            Some(p) => {
                let real = self.to_real(p)?;
                self.page_at(&real).ok_or_else(not_page)
            }
            None => {
                let mut pages = self.roots.iter().filter(|r| r.is_page());
                match (pages.next(), pages.next()) {
                    (Some(r), None) => Ok(r),
                    _ => Err(ApiError::bad("give page")),
                }
            }
        }
    }

    /// Roots in order, each with the real paths of the other roots nested
    /// strictly inside it (their content belongs to them, not to this root).
    pub fn nested_in(&self, i: usize) -> Vec<&str> {
        let r = &self.roots[i];
        if r.file {
            return Vec::new();
        }
        self.roots.iter().enumerate().filter(|(j, o)| *j != i && o.real != r.real && r.contains(&o.real)).map(|(_, o)| o.real.as_str()).collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The old scope-wide view of a legacy scope, to keep the original assertions.
    trait Old {
        fn can_edit(&self) -> bool;
        fn can_manage(&self) -> bool;
        fn file(&self) -> bool;
        fn is_page(&self) -> bool;
        fn page_can_fetch(&self, real: &str) -> bool;
    }
    impl Old for Scope {
        fn can_edit(&self) -> bool {
            self.any_edit()
        }
        fn can_manage(&self) -> bool {
            self.any_manage()
        }
        fn file(&self) -> bool {
            self.legacy_file()
        }
        fn is_page(&self) -> bool {
            self.legacy_page().is_some()
        }
        fn page_can_fetch(&self, real: &str) -> bool {
            self.legacy_page().is_some_and(|p| p.page_can_fetch(real))
        }
    }

    fn share(path: &str, is_dir: bool, perm: Perm) -> Share {
        Share {
            token: format!("t-{path}"),
            path: path.into(),
            is_dir,
            perm,
            expires_at: None,
            password: None,
            created_at: 0,
            name: None,
            items: Vec::new(),
            by: None,
        }
    }

    #[test]
    fn owner_scope_is_identity() {
        let s = Scope::owner();
        assert_eq!(s.to_real("a/b.md").unwrap(), "a/b.md");
        assert_eq!(s.to_real("").unwrap(), "");
        assert_eq!(s.to_client("a/b.md").unwrap(), "a/b.md");
        assert!(s.to_real("../etc/passwd").is_err());
        assert!(s.to_real(".burrow/shares.json").is_err());
    }

    #[test]
    fn dir_share_scoping() {
        let s = Scope::for_share(&share("Work/Proj", true, Perm::Edit));
        assert!(s.can_edit() && s.can_manage() && !s.file());
        assert_eq!(s.to_real("").unwrap(), "Work/Proj");
        assert_eq!(s.to_real("x/y.md").unwrap(), "Work/Proj/x/y.md");
        assert_eq!(s.to_real("/x/y.md/").unwrap(), "Work/Proj/x/y.md");
        assert!(s.to_real("../secret.md").is_err());
        assert!(s.to_real("x/../../secret.md").is_err());
        assert!(s.to_real(".burrow/password").is_err());
        assert_eq!(s.to_client("Work/Proj/x/y.md").unwrap(), "x/y.md");
        assert_eq!(s.to_client("Work/Proj").unwrap(), "");
        assert_eq!(s.to_client("Work/Project/z.md"), None);
        assert_eq!(s.to_client("Other/z.md"), None);
        // Round trip
        for c in ["a.md", "deep/er/b.md", ""] {
            assert_eq!(s.to_client(&s.to_real(c).unwrap()).unwrap(), c);
        }
    }

    #[test]
    fn root_dir_share_read() {
        let s = Scope::for_share(&share("", true, Perm::Read));
        assert!(!s.can_edit() && !s.can_manage());
        assert_eq!(s.to_real("a.md").unwrap(), "a.md");
        assert_eq!(s.to_client("a.md").unwrap(), "a.md");
    }

    #[test]
    fn file_share_scoping() {
        let s = Scope::for_share(&share("Work/plan.md", false, Perm::Edit));
        assert!(s.file() && s.can_edit() && !s.can_manage());
        assert_eq!(s.to_real("plan.md").unwrap(), "Work/plan.md");
        assert_eq!(s.to_real("").unwrap(), "Work/plan.md");
        assert!(s.to_real("other.md").is_err());
        assert!(s.to_real("Work/plan.md").is_err());
        assert!(s.to_real("../plan.md").is_err());
        assert_eq!(s.to_client("Work/plan.md").unwrap(), "plan.md");
        assert_eq!(s.to_client("Work/other.md"), None);
    }

    #[test]
    fn file_access_dir_share() {
        let s = Scope::for_share(&share("Vault/Shared", true, Perm::Read));
        assert_eq!(s.token.as_deref(), Some("t-Vault/Shared"));
        assert_eq!(s.to_real("img/pic.png").unwrap(), "Vault/Shared/img/pic.png");
        assert_eq!(s.to_real("Books.base").unwrap(), "Vault/Shared/Books.base");
        for bad in ["../x.png", "img/../../x.png", ".obsidian/app.json", "a/.hidden.png", "a\\b.png"] {
            assert!(s.to_real(bad).is_err(), "{bad:?}");
        }
        assert!(!s.is_page() && !s.page_can_fetch("Vault/Shared/img/pic.png"));
        assert_eq!(Scope::owner().to_real("Private/big.bin").unwrap(), "Private/big.bin");
        assert_eq!(Scope::owner().token, None);
    }

    #[test]
    fn file_access_page_share() {
        let s = Scope::for_share(&share("Work/Proj/plan.md", false, Perm::Read));
        assert!(s.is_page());
        // By path, only the note itself: the folder subtree is no longer exposed.
        assert_eq!(s.to_real("plan.md").unwrap(), "Work/Proj/plan.md");
        assert_eq!(s.to_real("").unwrap(), "Work/Proj/plan.md");
        for bad in ["pic.png", "assets/a/pic.png", "other.md", "../x.png", "Work/Proj/pic.png", ".hidden.png"] {
            assert!(s.to_real(bad).is_err(), "{bad:?}");
        }
        // Referenced files may live anywhere for a read-only page share…
        assert!(s.page_can_fetch("attachments/pic.png") && s.page_can_fetch("Work/Proj/a/pic.png"));
        // …but an edit page share stays inside the note's folder.
        let e = Scope::for_share(&share("Work/Proj/plan.md", false, Perm::Edit));
        assert!(e.page_can_fetch("Work/Proj/a/pic.png"));
        assert!(!e.page_can_fetch("attachments/pic.png") && !e.page_can_fetch("Work/Projx/p.png"));
    }

    #[test]
    fn plain_file_share() {
        let s = Scope::for_share(&share("media/clip.pdf", false, Perm::Edit));
        assert!(s.file() && !s.is_page() && !s.can_edit() && !s.can_manage());
        assert_eq!(s.to_real("clip.pdf").unwrap(), "media/clip.pdf");
        assert_eq!(s.to_real("").unwrap(), "media/clip.pdf");
        assert!(s.to_real("other.pdf").is_err() && s.to_real("media/clip.pdf").is_err());
        assert!(!s.page_can_fetch("media/clip.pdf"));
        let mut v = vec![share("media/clip.pdf", false, Perm::Read)];
        assert!(rewrite_moved(&mut v, "media", "m2"));
        assert_eq!(v[0].path, "m2/clip.pdf");
        assert!(drop_under(&mut v, "m2/clip.pdf") && v.is_empty());
    }

    #[test]
    fn rewrite_on_move() {
        let mut v = vec![
            share("a", true, Perm::Read),
            share("a/b.md", false, Perm::Read),
            share("a/sub", true, Perm::Edit),
            share("ab.md", false, Perm::Read),
            share("", true, Perm::Read),
        ];
        assert!(rewrite_moved(&mut v, "a", "x/y"));
        let paths: Vec<_> = v.iter().map(|s| s.path.as_str()).collect();
        assert_eq!(paths, ["x/y", "x/y/b.md", "x/y/sub", "ab.md", ""]);
        assert!(!rewrite_moved(&mut v, "nope", "z"));
        assert!(rewrite_moved(&mut v, "x/y/b.md", "c.md"));
        assert_eq!(v[1].path, "c.md");
        // Case-only rename
        assert!(rewrite_moved(&mut v, "ab.md", "AB.md"));
        assert_eq!(v[3].path, "AB.md");
    }

    #[test]
    fn drop_on_delete() {
        let mut v = vec![
            share("a", true, Perm::Read),
            share("a/b.md", false, Perm::Read),
            share("ab.md", false, Perm::Read),
            share("", true, Perm::Read),
        ];
        assert!(drop_under(&mut v, "a"));
        let paths: Vec<_> = v.iter().map(|s| s.path.as_str()).collect();
        assert_eq!(paths, ["ab.md", ""]);
        assert!(!drop_under(&mut v, "zzz"));
        assert!(!drop_under(&mut v, ""));
    }

    #[test]
    fn expiry() {
        let mut s = share("a", true, Perm::Read);
        assert!(!s.expired(100));
        s.expires_at = Some(100);
        assert!(s.expired(100));
        assert!(!s.expired(99));
    }

    #[test]
    fn share_out_hides_hash() {
        let mut s = share("a", true, Perm::Read);
        s.password = Some(SharePw { salt: "s".into(), hash: "h".into() });
        let j = serde_json::to_string(&s.out()).unwrap();
        assert!(j.contains("\"has_password\":true"));
        assert!(!j.contains("\"hash\""));
        assert!(!j.contains("salt"));
    }

    fn person(items: &[(&str, bool, Perm)]) -> Share {
        Share {
            token: "person-token".into(),
            path: String::new(),
            is_dir: false,
            perm: Perm::Read,
            expires_at: None,
            password: None,
            created_at: 0,
            name: Some("Maja".into()),
            items: items.iter().map(|&(p, d, perm)| Item { path: p.into(), is_dir: d, perm }).collect(),
            by: None,
        }
    }

    #[test]
    fn labels_and_clashes() {
        let s = person(&[
            ("A/Recipes", true, Perm::Read),
            ("B/Recipes", true, Perm::Read),
            ("", true, Perm::Read),
            ("A/Plan.md", false, Perm::Read),
            ("B/Plan.md", false, Perm::Read),
            ("C/Recipes", true, Perm::Read),
            ("A/Recipes", true, Perm::Edit), // duplicate: first wins
            ("D/Recipes (2)", true, Perm::Read),
            ("E/.x", false, Perm::Read),
            ("F/.x", false, Perm::Read),
        ]);
        let l: Vec<_> = labeled(&s.items).into_iter().map(|(_, l)| l).collect();
        assert_eq!(l, ["Recipes", "Recipes (2)", "Notes", "Plan.md", "Plan (2).md", "Recipes (3)", "Recipes (2) (2)", ".x", ".x (2)"]);
        let sc = Scope::for_share(&s);
        assert_eq!(sc.roots.len(), 9);
        assert_eq!(sc.to_real("Recipes (2)/x.md").unwrap(), "B/Recipes/x.md");
        assert_eq!(sc.to_real("Plan (2).md").unwrap(), "B/Plan.md");
        assert_eq!(sc.to_real("Notes/Z/z.md").unwrap(), "Z/z.md");
        let out = s.out();
        assert_eq!(out.items.len(), 9);
        assert_eq!((out.path, out.name.as_deref()), (None, Some("Maja")));
    }

    #[test]
    fn many_roots_and_nesting() {
        let s = person(&[
            ("Work", true, Perm::Edit),
            ("Work/Locked", true, Perm::Read),
            ("Home/plan.md", false, Perm::Edit),
            ("Home/read.md", false, Perm::Read),
            ("media/clip.pdf", false, Perm::Edit),
        ]);
        let sc = Scope::for_share(&s);
        assert!(sc.is_virtual() && !sc.is_owner() && sc.legacy().is_none() && !sc.legacy_file());
        assert_eq!(sc.label, "Maja");
        // Client → real.
        assert_eq!(sc.to_real("Work/a/b.md").unwrap(), "Work/a/b.md");
        assert_eq!(sc.to_real("Locked/x.md").unwrap(), "Work/Locked/x.md");
        assert_eq!(sc.to_real("plan.md").unwrap(), "Home/plan.md");
        assert_eq!(sc.to_real("clip.pdf").unwrap(), "media/clip.pdf");
        for bad in ["", "Home", "Home/plan.md", "plan.md/x", "../Work", "Work/../Home/read.md", "work/a.md", "Notes", "Locked/../../x.md", ".burrow/shares.json", "clip.pdf/.."] {
            assert!(sc.to_real(bad).is_err(), "{bad:?}");
        }
        // Real → client: the deepest item.
        assert_eq!(sc.to_client("Work/a.md").as_deref(), Some("Work/a.md"));
        assert_eq!(sc.to_client("Work").as_deref(), Some("Work"));
        assert_eq!(sc.to_client("Work/Locked/x.md").as_deref(), Some("Locked/x.md"));
        assert_eq!(sc.to_client("Home/plan.md").as_deref(), Some("plan.md"));
        for out in ["Home/other.md", "Home", "Workshop/a.md", "", "Private/x.md", "media"] {
            assert_eq!(sc.to_client(out), None, "{out:?}");
        }
        // Per-path perms: nested read wins inside the edit folder.
        assert!(sc.can_edit_at("Work/a.md") && !sc.can_edit_at("Work/Locked/x.md"));
        assert!(sc.can_edit_at("Home/plan.md") && !sc.can_edit_at("Home/read.md") && !sc.can_edit_at("media/clip.pdf"));
        assert!(!sc.can_edit_at("Private/x.md") && !sc.can_edit_at(""));
        assert!(sc.can_manage_at("Work/new.md") && sc.can_manage_at("Work/sub/new.md"));
        for no in ["Work", "Work/Locked", "Work/Locked/x.md", "Home/plan.md", "Home/new.md", "", "media/clip.pdf"] {
            assert!(!sc.can_manage_at(no), "{no:?}");
        }
        assert!(sc.same_root("Work/a.md", "Work/b/c.md") && !sc.same_root("Work/a.md", "Work/Locked/a.md") && !sc.same_root("Private/a", "Private/b"));
        assert!(sc.history_at("Work/a.md") && !sc.history_at("Work/Locked/x.md") && !sc.history_at("Home/plan.md"));
        // The virtual root is read-only.
        for top in ["x.md", "Work", "plan.md", "/New/"] {
            assert!(sc.at_virtual_root(top), "{top}");
        }
        assert!(!sc.at_virtual_root("Work/x.md") && !Scope::owner().at_virtual_root("x.md"));
        // Page rules per page item.
        let p = sc.page(Some("plan.md")).unwrap();
        assert!(p.page_can_fetch("Home/img/a.png") && !p.page_can_fetch("att/a.png"));
        let r = sc.page(Some("read.md")).unwrap();
        assert!(r.page_can_fetch("att/a.png"));
        assert_eq!(sc.page(None).unwrap_err().status, 400); // two pages: which?
        assert!(sc.page(Some("Work/a.md")).is_err() && sc.page(Some("clip.pdf")).is_err() && sc.page(Some("../Home/plan.md")).is_err());
        assert_eq!(sc.nested_in(0), ["Work/Locked"]);
        assert!(sc.nested_in(1).is_empty());
        // One page item: implied.
        let one = Scope::for_share(&person(&[("Home/plan.md", false, Perm::Read), ("Work", true, Perm::Read)]));
        assert_eq!(one.page(None).unwrap().real, "Home/plan.md");
        // The legacy views see nothing of a person share.
        assert!(sc.legacy_page().is_none());
    }

    #[test]
    fn vault_root_item() {
        let sc = Scope::for_share(&person(&[("", true, Perm::Read), ("Work", true, Perm::Edit)]));
        assert_eq!(sc.to_real("Notes/a.md").unwrap(), "a.md");
        assert_eq!(sc.to_client("a.md").as_deref(), Some("Notes/a.md"));
        assert_eq!(sc.to_client("Work/a.md").as_deref(), Some("Work/a.md"));
        assert!(sc.can_edit_at("Work/a.md") && !sc.can_edit_at("a.md"));
        assert!(sc.to_real("Notes/.burrow/shares.json").is_err());
    }

    #[test]
    fn person_items_follow_owner_moves_and_deletes() {
        let mut v = vec![
            person(&[("a", true, Perm::Read), ("a/b.md", false, Perm::Edit), ("ab.md", false, Perm::Read)]),
            share("a/sub", true, Perm::Edit),
        ];
        assert!(rewrite_moved(&mut v, "a", "x/y"));
        let p: Vec<_> = v[0].items.iter().map(|i| i.path.as_str()).collect();
        assert_eq!(p, ["x/y", "x/y/b.md", "ab.md"]);
        assert_eq!((v[0].path.as_str(), v[1].path.as_str()), ("", "x/y/sub"));
        assert!(drop_under(&mut v, "x/y/b.md"));
        assert_eq!(v[0].items.len(), 2);
        assert!(drop_under(&mut v, "x"));
        assert_eq!(v.len(), 1); // the legacy link went; the person stays
        assert!(drop_under(&mut v, "ab.md"));
        assert!(v[0].items.is_empty() && v[0].is_person());
        assert!(!drop_under(&mut v, "ab.md"));
        let empty = Scope::for_share(&v[0]);
        assert!(empty.roots.is_empty() && empty.to_real("x").is_err() && empty.to_client("x").is_none() && !empty.any_edit());
    }

    #[test]
    fn covers_and_names() {
        let p = person(&[("Work", true, Perm::Read)]);
        assert!(p.covers("Work") && p.covers("Work/a.md") && !p.covers("") && !p.covers("Workshop"));
        assert!(share("Work", true, Perm::Read).covers("Work/x") && !share("Work/x", true, Perm::Read).covers("Work"));
        assert_eq!(clean_name("  Maja  ").unwrap(), "Maja");
        assert_eq!(clean_name(&"é".repeat(60)).unwrap().chars().count(), 60);
        for bad in ["", "   ", "a\nb"] {
            assert!(clean_name(bad).is_err(), "{bad:?}");
        }
        assert!(clean_name(&"é".repeat(61)).is_err());
        assert_eq!(p.label(), "Maja");
        assert_eq!(share("", true, Perm::Read).label(), "Notes");
        assert_eq!(item_perm("a.png", false, Perm::Edit), Perm::Read);
    }

    #[test]
    fn user_scope() {
        let sp = ".burrow/spaces/u_1";
        let a = person(&[("Work", true, Perm::Edit), ("People/maja", true, Perm::Read), ("Home/My notes", true, Perm::Read)]);
        let mut b = person(&[("Work", true, Perm::Read), ("Other/Work", true, Perm::Read), ("att/x.png", false, Perm::Edit)]);
        b.token = "second".into();
        let sc = Scope::for_user("u_1", "Maja", sp, &[a, b, share("Legacy", true, Perm::Edit)]);
        let l: Vec<_> = sc.roots.iter().map(|r| (r.label.as_str(), r.edit, r.own)).collect();
        // "My notes" is never reused; first item wins; legacy links add nothing.
        assert_eq!(l, [("My notes", true, true), ("Work", true, false), ("maja", false, false), ("My notes (2)", false, false), ("Work (2)", false, false), ("x.png", false, false)]);
        assert!(sc.is_virtual() && !sc.is_owner() && sc.token.is_none() && sc.legacy().is_none());
        // The internal real paths live under .burrow; client paths still can't name dot folders.
        assert_eq!(sc.to_real("My notes/a.md").unwrap(), ".burrow/spaces/u_1/a.md");
        assert_eq!(sc.to_real("My notes").unwrap(), sp);
        assert_eq!(sc.to_client(".burrow/spaces/u_1/x/y.md").as_deref(), Some("My notes/x/y.md"));
        for bad in ["", ".burrow/spaces/u_1/a.md", "My notes/../x.md", "my notes/a.md", "u_1/a.md", "../.burrow/spaces/u_2/a.md", "My notes/.burrow/x", "My notes/../u_2/a.md", "My notes/.history/a.md"] {
            assert!(sc.to_real(bad).is_err(), "{bad:?}");
        }
        assert_eq!(sc.to_client(".burrow/spaces/u_2/a.md"), None);
        assert_eq!(sc.to_client(".burrow/spaces/u_10/a.md"), None);
        assert_eq!(sc.to_client(".burrow/users.json"), None);
        assert!(sc.can_manage_at(".burrow/spaces/u_1/a.md") && sc.can_manage_at(".burrow/spaces/u_1/sub/b.md") && sc.can_edit_at(".burrow/spaces/u_1/a.md"));
        assert!(!sc.can_manage_at(sp) && !sc.can_manage_at(".burrow/spaces") && !sc.can_manage_at(".burrow") && !sc.can_manage_at("Work"));
        assert!(sc.history_at(".burrow/spaces/u_1/a.md") && !sc.history_at("Other/Work/a.md"));
        assert!(sc.at_virtual_root("My notes") && sc.at_virtual_root("new.md"));
        assert_eq!((sc.own_root().unwrap().real.as_str(), sc.private_space()), (sp, Some(sp)));
        assert!(!sc.same_root(".burrow/spaces/u_1/a.md", "Work/a.md"));
        assert!(Scope::owner().own_root().is_none() && Scope::owner().private_space().is_none());
        // The owner's identity scope never maps a client path into .burrow.
        let o = Scope::owner();
        for bad in [".burrow/spaces/u_1/a.md", ".burrow", "a/../.burrow/spaces", "%2Eburrow/spaces"] {
            assert!(o.to_real(bad).map_or(true, |r| !r.starts_with(".burrow")), "{bad:?}");
        }
    }

    #[test]
    fn legacy_scope_unchanged() {
        // A legacy link maps at the client root, with no extra segment.
        let s = Scope::for_share(&share("Work/Proj", true, Perm::Edit));
        assert!(!s.is_virtual() && s.legacy().is_some() && s.roots[0].label.is_empty());
        assert_eq!(s.to_client("Work/Proj/x.md").as_deref(), Some("x.md"));
        assert!(!s.at_virtual_root("x.md"));
        assert!(s.can_manage_at("Work/Proj/x.md") && !s.can_manage_at("Work/Proj"));
        let f = Scope::for_share(&share("Work/plan.md", false, Perm::Edit));
        assert_eq!(f.page(None).unwrap().real, "Work/plan.md");
        assert_eq!(f.page(Some("whatever")).unwrap().real, "Work/plan.md");
        assert!(Scope::owner().page(None).is_err());
    }
}
