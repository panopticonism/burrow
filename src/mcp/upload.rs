//! Attachments Claude adds or downloads. Small ones come in the tool call; otherwise it gets an address
//! that takes or gives that one file, once, so the bytes needn't pass through the model.

use super::*;
use crate::files::{receive, sanitize_name};
use axum::body::Body;
use axum::extract::Path;

/// How long an address waits for its file.
const WAITS_MS: u64 = 10 * 60 * 1000;

struct Ticket {
    conn: String,
    dir: String,
    name: String,
    /// To download the file, not to send it.
    get: bool,
    until: u64,
}

/// Unused addresses, by the root they're for and the SHA-256 of their secret.
type Tickets = HashMap<(PathBuf, String), Ticket>;

fn tickets() -> std::sync::MutexGuard<'static, Tickets> {
    static T: OnceLock<Mutex<Tickets>> = OnceLock::new();
    T.get_or_init(Default::default).lock().unwrap()
}

/// Client path `p` as a folder and a file name an attachment may have there.
fn place(scope: &Scope, p: &str) -> Result<(String, String), Out> {
    let p = p.trim().trim_matches('/');
    let (dir, name) = (parent(p), basename(p));
    let ext = name.rsplit_once('.').map(|(_, e)| e.to_ascii_lowercase()).unwrap_or_default();
    if ext.is_empty() || sanitize_name(name).as_deref() != Some(name) {
        return Err(fail(format!("{name:?} can't be a file's name. Give one with its ending, e.g. \"Attachments/plan.png\".")));
    }
    if matches!(ext.as_str(), "md" | "base") {
        return Err(fail("Pages are made with create_note, databases with create_database."));
    }
    match no_place(scope, p) {
        Ok(None) => Ok((dir.to_string(), name.to_string())),
        Ok(Some(why)) => Err(fail(why)),
        Err(e) => Err(explain(e, p)),
    }
}

fn embed(path: &str) -> String {
    format!("Show it in a page with ![[{}]].", basename(path))
}

/// An address for one file, good for one `PUT` (or, with `get`, one `GET`).
fn address(st: &AppState, c: &Conn, dir: String, name: String, get: bool) -> String {
    let secret = crate::auth::random_hex(24);
    let now = crate::util::now_ms();
    let mut t = tickets();
    t.retain(|_, x| x.until > now);
    t.insert((st.root.clone(), hex(&digest(&secret))), Ticket { conn: c.id.clone(), dir, name, get, until: now + WAITS_MS });
    format!("{}/mcp/file/{secret}", c.at)
}

/// The ticket for `secret`, used up; one for the other direction stays as it is.
fn take(st: &AppState, secret: &str, get: bool) -> Option<Ticket> {
    let (k, mut t) = ((st.root.clone(), hex(&digest(secret))), tickets());
    t.get(&k).filter(|x| x.get == get && x.until > crate::util::now_ms())?;
    t.remove(&k)
}

/// How to download the file at client path `p`, which the caller has found.
pub(super) fn download(st: &AppState, c: &Conn, p: &str) -> String {
    let url = address(st, c, parent(p).to_string(), basename(p).to_string(), true);
    format!("To download it, use this address within 10 minutes. It works once:\n\ncurl -f -o \"/path/to/save/it\" {url}")
}

/// `add_file`: with its content (`bytes`), or an address to send it to.
pub(super) fn add_file(st: &AppState, scope: &Scope, c: &Conn, p: &str, bytes: Option<Vec<u8>>) -> ApiResult<Out> {
    let (dir, name) = match place(scope, p) {
        Ok(x) => x,
        Err(out) => return Ok(out),
    };
    let Some(bytes) = bytes else {
        let url = address(st, c, dir, name, false);
        return Ok(ok(format!(
            "Send the file to this address within 10 minutes. It takes one file, once:\n\ncurl -T \"/path/to/the/file\" {url}\n\nThe answer has the path it was saved at."
        )));
    };
    if bytes.len() as u64 > st.max_upload {
        return Ok(fail(format!("That file is too large ({} MB at most).", st.max_upload >> 20)));
    }
    let real = scope.to_real(&join(&dir, &name))?;
    st.ensure_space(scope, &real)?;
    if let Err(out) = make_dirs(st, scope, parent(&real))? {
        return Ok(out);
    }
    let _w = st.write_lock.lock().unwrap();
    match fs::OpenOptions::new().write(true).create_new(true).open(resolve(&st.root, &real)?) {
        Ok(mut f) => io::Write::write_all(&mut f, &bytes)?,
        Err(e) if e.kind() == io::ErrorKind::AlreadyExists => return Ok(fail(format!("{} already exists. Pick another name.", client_path(scope, &real)))),
        Err(e) => return Err(e.into()),
    }
    let path = client_path(scope, &real);
    Ok(ok(format!("Added {path}. {}", embed(&path))))
}

/// `PUT /mcp/file/<secret>`: the file for an address `add_file` gave.
pub async fn put_file(State(st): St, Path(secret): Path<String>, headers: HeaderMap, body: Body) -> Response {
    let r = async {
        let gone = || ApiError::not_found("This address was used already, or its 10 minutes are over. Ask for a new one with add_file.");
        let t = take(&st, &secret, false).ok_or_else(gone)?;
        // the connection may have been revoked or made read only since
        let (st2, name) = (st.clone(), t.name.clone());
        let (scope, dir_real) = blocking(move || {
            let c = load(&st2).conns.into_iter().find(|c| c.id == t.conn && c.write).ok_or_else(gone)?;
            let scope = st2.connection_scope(&kind_of(&c.to))?;
            let real = scope.to_real(&join(&t.dir, &t.name))?;
            if !scope.can_manage_at(&real) {
                return Err(ApiError::forbidden("not allowed"));
            }
            st2.ensure_space(&scope, &real)?;
            let d = parent(&real).to_string();
            make_dirs(&st2, &scope, &d)?.map_err(|o| ApiError::bad(o.text))?;
            Ok((scope, d))
        })
        .await?;
        receive(st.clone(), &scope, dir_real, name, &headers, body).await
    }
    .await;
    match r {
        Ok((path, _)) => (StatusCode::OK, format!("Saved as {path}. {}\n", embed(&path))).into_response(),
        Err(e) => (e.status, format!("{}\n", e.msg)).into_response(),
    }
}

/// `GET /mcp/file/<secret>`: the file for an address `read_file` gave.
pub async fn get_file(State(st): St, Path(secret): Path<String>, headers: HeaderMap) -> Response {
    let r = async {
        let gone = || ApiError::not_found("This address was used already, or its 10 minutes are over. Ask for a new one with read_file.");
        let t = take(&st, &secret, true).ok_or_else(gone)?;
        // what the connection may see can have changed since
        let st2 = st.clone();
        let real = blocking(move || {
            let c = load(&st2).conns.into_iter().find(|c| c.id == t.conn).ok_or_else(gone)?;
            st2.connection_scope(&kind_of(&c.to))?.to_real(&join(&t.dir, &t.name))
        })
        .await?;
        crate::files::send_file(st.clone(), real, &headers, true).await
    }
    .await;
    r.unwrap_or_else(|e: ApiError| (e.status, format!("{}\n", e.msg)).into_response())
}
