//! What each connection made lately, as it last left it: only that may it put in the trash. Kept in
//! memory, so nothing is after a restart.

use super::*;

const LASTS_MS: u64 = 24 * 60 * 60 * 1000;

/// (notes directory, real path) -> (who made it, its version as they left it, when it was made)
type Made = HashMap<(PathBuf, String), (String, String, u64)>;

fn made() -> std::sync::MutexGuard<'static, Made> {
    static M: OnceLock<Mutex<Made>> = OnceLock::new();
    M.get_or_init(Default::default).lock().unwrap()
}

fn key(st: &AppState, real: &str) -> (PathBuf, String) {
    (st.root.clone(), real.to_string())
}

fn who_made(w: &Writer) -> String {
    format!("{}\n{}", w.by, w.via.as_deref().unwrap_or(""))
}

pub(super) fn created(st: &AppState, w: &Writer, real: &str, content: &[u8]) {
    let now = crate::util::now_ms();
    let mut m = made();
    m.retain(|_, v| now.saturating_sub(v.2) < LASTS_MS);
    m.insert(key(st, real), (who_made(w), version(content), now));
}

/// `w` changed `real` from `was` to `next`: still theirs if it was until now.
pub(super) fn changed(st: &AppState, w: &Writer, real: &str, was: &[u8], next: &[u8]) {
    if untouched(st, w, real, was)
        && let Some(v) = made().get_mut(&key(st, real))
    {
        v.1 = version(next);
    }
}

pub(super) fn forget_page(st: &AppState, real: &str) {
    made().remove(&key(st, real));
}

pub(super) fn moved(st: &AppState, from: &str, to: &str) {
    let mut m = made();
    let under: Vec<_> = m.keys().filter(|(r, p)| *r == st.root && crate::notes::is_at_or_under(p, from)).cloned().collect();
    for k in under {
        if let Some(v) = m.remove(&k) {
            m.insert(key(st, &format!("{to}{}", &k.1[from.len()..])), v);
        }
    }
}

/// Did `w` make `real` in the last day, and is `cur` just what it left there?
pub(super) fn untouched(st: &AppState, w: &Writer, real: &str, cur: &[u8]) -> bool {
    made().get(&key(st, real)).is_some_and(|(by, v, at)| *by == who_made(w) && *v == version(cur) && crate::util::now_ms().saturating_sub(*at) < LASTS_MS)
}

/// `trash_page`: into the trash with page `p`, if it's this connection's own.
pub(super) fn trash_page(st: &AppState, scope: &Scope, w: &Writer, p: &str) -> ApiResult<Out> {
    let real = note_real(scope, p)?;
    let cur = read_note(st, &real)?;
    if !scope.can_manage_at(&real) || !untouched(st, w, &real, &cur) {
        return Ok(fail(format!("{p} can't go to the trash from here: only a page this connection created in the last day, that nobody has changed since, can. Ask the user to delete it in Burrow.")));
    }
    crate::api::delete_real(st, &real, &w.by)?;
    forget_page(st, &real);
    Ok(ok(format!("Moved {p} to the trash. The user can put it back from there.")))
}
