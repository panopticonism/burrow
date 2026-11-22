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

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct Share {
    pub token: String,
    pub path: String,
    pub is_dir: bool,
    pub perm: Perm,
    pub expires_at: Option<u64>,
    pub password: Option<SharePw>,
    pub created_at: u64,
}

#[derive(Serialize, Debug)]
pub struct ShareOut {
    pub token: String,
    pub path: String,
    pub is_dir: bool,
    pub perm: Perm,
    pub expires_at: Option<u64>,
    pub has_password: bool,
    pub created_at: u64,
}

impl Share {
    pub fn expired(&self, now: u64) -> bool {
        self.expires_at.is_some_and(|e| e <= now)
    }
    pub fn out(&self) -> ShareOut {
        ShareOut {
            token: self.token.clone(),
            path: self.path.clone(),
            is_dir: self.is_dir,
            perm: self.perm,
            expires_at: self.expires_at,
            has_password: self.password.is_some(),
            created_at: self.created_at,
        }
    }
    pub fn name(&self) -> &str {
        if self.path.is_empty() { "Notes" } else { basename(&self.path) }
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

/// After moving real path `from` → `to`, rewrite share paths at/under `from`.
pub fn rewrite_moved(shares: &mut [Share], from: &str, to: &str) -> bool {
    let mut changed = false;
    for s in shares.iter_mut() {
        if from.is_empty() || !is_at_or_under(&s.path, from) {
            continue;
        }
        s.path = format!("{to}{}", &s.path[from.len()..]);
        changed = true;
    }
    changed
}

/// After deleting real path `path`, drop shares at/under it.
pub fn drop_under(shares: &mut Vec<Share>, path: &str) -> bool {
    if path.is_empty() {
        return false;
    }
    let before = shares.len();
    shares.retain(|s| !is_at_or_under(&s.path, path));
    shares.len() != before
}

/// Access scope: maps client paths to real paths and carries permissions.
#[derive(Clone, Debug)]
pub struct Scope {
    /// Real path of the access root ("" = whole notes dir).
    pub base: String,
    /// File share: `base` is the single accessible file.
    pub file: bool,
    pub can_edit: bool,
    pub can_manage: bool,
    /// Share token (None for the owner), echoed into generated file URLs.
    pub token: Option<String>,
}

impl Scope {
    pub fn owner() -> Self {
        Self { base: String::new(), file: false, can_edit: true, can_manage: true, token: None }
    }

    pub fn for_share(s: &Share) -> Self {
        // A shared non-markdown file is always read-only.
        let edit = s.perm == Perm::Edit && (s.is_dir || is_md(&s.path));
        Self { base: s.path.clone(), file: !s.is_dir, can_edit: edit, can_manage: edit && s.is_dir, token: Some(s.token.clone()) }
    }

    /// Client path → real path.
    pub fn to_real(&self, client: &str) -> ApiResult<String> {
        let c = clean(client)?;
        if self.file {
            if c.is_empty() || c == basename(&self.base) {
                Ok(self.base.clone())
            } else {
                Err(ApiError::not_found("not found"))
            }
        } else {
            Ok(join(&self.base, &c))
        }
    }

    /// Page share of a note (not a shared folder or a shared plain file).
    pub fn is_page(&self) -> bool {
        self.file && is_md(&self.base)
    }

    /// Whether a page share may fetch the referenced file at real path `real`.
    /// Read-only page shares may fetch anything their note references. Edit
    /// page shares could add references at will, so they are also confined to
    /// the note's folder and its subfolders.
    pub fn page_can_fetch(&self, real: &str) -> bool {
        self.is_page() && (!self.can_edit || is_at_or_under(real, parent(&self.base)))
    }

    /// Real path → client path (None if outside the scope).
    pub fn to_client(&self, real: &str) -> Option<String> {
        if self.file {
            return (real == self.base).then(|| basename(&self.base).to_string());
        }
        if self.base.is_empty() {
            return Some(real.to_string());
        }
        if real == self.base {
            return Some(String::new());
        }
        real.strip_prefix(&self.base).and_then(|r| r.strip_prefix('/')).map(str::to_string)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn share(path: &str, is_dir: bool, perm: Perm) -> Share {
        Share {
            token: format!("t-{path}"),
            path: path.into(),
            is_dir,
            perm,
            expires_at: None,
            password: None,
            created_at: 0,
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
        assert!(s.can_edit && s.can_manage && !s.file);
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
        assert!(!s.can_edit && !s.can_manage);
        assert_eq!(s.to_real("a.md").unwrap(), "a.md");
        assert_eq!(s.to_client("a.md").unwrap(), "a.md");
    }

    #[test]
    fn file_share_scoping() {
        let s = Scope::for_share(&share("Work/plan.md", false, Perm::Edit));
        assert!(s.file && s.can_edit && !s.can_manage);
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
        assert!(s.file && !s.is_page() && !s.can_edit && !s.can_manage);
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
}
