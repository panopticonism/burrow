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
}

impl Scope {
    pub fn owner() -> Self {
        Self { base: String::new(), file: false, can_edit: true, can_manage: true }
    }

    pub fn for_share(s: &Share) -> Self {
        let edit = s.perm == Perm::Edit;
        Self { base: s.path.clone(), file: !s.is_dir, can_edit: edit, can_manage: edit && s.is_dir }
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

    /// Client path → real path for attachments (`/api/file`, `/api/text`).
    ///
    /// Folder shares and the owner use the normal mapping. A page share also
    /// exposes the files in the shared note's folder and its subfolders, with
    /// client paths relative to that folder (so the note itself is still its
    /// basename). Other notes in that folder stay hidden.
    pub fn file_real(&self, client: &str) -> ApiResult<String> {
        if !self.file {
            return self.to_real(client);
        }
        let c = clean(client)?;
        if c.is_empty() || c == basename(&self.base) {
            return Ok(self.base.clone());
        }
        if is_md(&c) {
            return Err(ApiError::not_found("not found"));
        }
        Ok(join(parent(&self.base), &c))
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
        assert_eq!(s.file_real("img/pic.png").unwrap(), "Vault/Shared/img/pic.png");
        assert_eq!(s.file_real("Books.base").unwrap(), "Vault/Shared/Books.base");
        assert_eq!(s.file_real("n.md").unwrap(), "Vault/Shared/n.md");
        for bad in ["../x.png", "img/../../x.png", ".obsidian/app.json", "a/.hidden.png", "a\\b.png"] {
            assert!(s.file_real(bad).is_err(), "{bad:?}");
        }
        assert_eq!(Scope::owner().file_real("Private/big.bin").unwrap(), "Private/big.bin");
    }

    #[test]
    fn file_access_page_share() {
        let s = Scope::for_share(&share("Work/Proj/plan.md", false, Perm::Read));
        // The note itself, by basename or "".
        assert_eq!(s.file_real("plan.md").unwrap(), "Work/Proj/plan.md");
        assert_eq!(s.file_real("").unwrap(), "Work/Proj/plan.md");
        // Attachments in the note's folder and below, relative to that folder.
        assert_eq!(s.file_real("pic.png").unwrap(), "Work/Proj/pic.png");
        assert_eq!(s.file_real("assets/a/pic.png").unwrap(), "Work/Proj/assets/a/pic.png");
        // Other notes, parents, siblings and hidden paths are not reachable.
        for bad in ["other.md", "sub/other.md", "../x.png", "../Proj2/x.png", "a/../../x.png", ".hidden.png"] {
            assert!(s.file_real(bad).is_err(), "{bad:?}");
        }
        // Note at the root: its folder is the root.
        let r = Scope::for_share(&share("top.md", false, Perm::Read));
        assert_eq!(r.file_real("img.png").unwrap(), "img.png");
        assert!(r.file_real("Private/x.md").is_err());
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
