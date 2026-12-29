//! Attachments: serving files from disk, raw uploads and plain-text files.

use std::fs;
use std::io::{self, SeekFrom};
use std::path::PathBuf;
use std::pin::Pin;
use std::sync::Arc;
use std::task::{Context, Poll};
use std::time::UNIX_EPOCH;

use axum::Json;
use axum::body::{Body, Bytes};
use axum::extract::State;
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use http_body::{Body as _, Frame, SizeHint};
use serde::Deserialize;
use serde_json::{Value, json};
use tokio::io::{AsyncRead, AsyncSeekExt, AsyncWriteExt, ReadBuf};

use crate::AppState;
use crate::api::{blocking, client_path, note_real, read_note, write_versioned};
use crate::assets::etag_matches;
use crate::auth;
use crate::error::{ApiError, ApiResult, J, Q};
use crate::links::{self, Target, enc_component};
use crate::notes::{basename, clean, join, resolve, version};
use crate::shares::{Root, Scope};

type St = State<Arc<AppState>>;

const SVG_CSP: &str = "default-src 'none'; style-src 'unsafe-inline'; sandbox";
/// The app CSP, but frameable by the app itself (PDF viewer in an iframe).
const PDF_CSP: &str = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https:; connect-src 'self'; frame-ancestors 'self'; base-uri 'none'; form-action 'self'";
const FILE_CACHE: &str = "private, max-age=0, must-revalidate";
const CHUNK: usize = 64 * 1024;
/// Largest file `/api/text` will load into a JSON response.
const MAX_TEXT: u64 = 8 * 1024 * 1024;
const TEXT_EXTS: [&str; 4] = ["base", "txt", "csv", "json"];

fn ext_lower(name: &str) -> String {
    basename(name).rsplit_once('.').map(|(_, e)| e.to_ascii_lowercase()).unwrap_or_default()
}

/// Content type by extension (essence only; `charset` is added when serving).
pub fn mime_for(name: &str) -> &'static str {
    match ext_lower(name).as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "svg" => "image/svg+xml",
        "avif" => "image/avif",
        "pdf" => "application/pdf",
        "epub" => "application/epub+zip",
        "txt" => "text/plain",
        "md" => "text/markdown",
        "json" => "application/json",
        "excalidraw" => "application/vnd.excalidraw+json",
        "csv" => "text/csv",
        "mp3" => "audio/mpeg",
        "m4a" => "audio/mp4",
        "ogg" => "audio/ogg",
        "wav" => "audio/wav",
        "mp4" => "video/mp4",
        "webm" => "video/webm",
        "mov" => "video/quicktime",
        "zip" => "application/zip",
        "base" => "text/yaml",
        _ => "application/octet-stream",
    }
}

/// Images, PDF and plain text render inline; everything else downloads.
pub fn is_inline(mime: &str) -> bool {
    (mime.starts_with("image/") || mime == "application/pdf" || mime == "text/plain") && !mime.contains("html")
}

fn content_type(mime: &str) -> String {
    if mime.starts_with("text/") { format!("{mime}; charset=utf-8") } else { mime.to_string() }
}

/// `inline|attachment; filename="ascii"; filename*=UTF-8''pct-encoded`.
pub(crate) fn disposition(inline: bool, name: &str) -> String {
    let ascii: String =
        name.chars().map(|c| if c.is_ascii_graphic() && c != '"' && c != '\\' || c == ' ' { c } else { '_' }).collect();
    let mut enc = String::new();
    for b in name.bytes() {
        if b.is_ascii_alphanumeric() || b"!#$&+-.^_`|~".contains(&b) {
            enc.push(b as char);
        } else {
            enc.push_str(&format!("%{b:02X}"));
        }
    }
    let kind = if inline { "inline" } else { "attachment" };
    format!("{kind}; filename=\"{ascii}\"; filename*=UTF-8''{enc}")
}

#[derive(Debug, PartialEq, Eq)]
pub enum RangeReq {
    /// No (usable) Range header: send the whole file.
    Full,
    /// Inclusive byte range.
    Part(u64, u64),
    Unsatisfiable,
}

/// Parse a single-range `Range` header. Multiple ranges and malformed headers
/// are ignored (full response), as RFC 9110 allows.
pub fn parse_range(h: &str, size: u64) -> RangeReq {
    let Some(spec) = h.trim().strip_prefix("bytes=") else { return RangeReq::Full };
    if spec.contains(',') {
        return RangeReq::Full;
    }
    let Some((a, b)) = spec.trim().split_once('-') else { return RangeReq::Full };
    let (a, b) = (a.trim(), b.trim());
    let num = |s: &str| if s.bytes().all(|c| c.is_ascii_digit()) { s.parse::<u64>().ok() } else { None };
    if a.is_empty() {
        // Suffix range: last n bytes.
        return match num(b) {
            Some(0) => RangeReq::Unsatisfiable,
            Some(_) if size == 0 => RangeReq::Unsatisfiable,
            Some(n) => RangeReq::Part(size.saturating_sub(n), size - 1),
            None => RangeReq::Full,
        };
    }
    let Some(start) = num(a) else { return RangeReq::Full };
    let end = if b.is_empty() {
        u64::MAX
    } else {
        match num(b) {
            Some(e) if e >= start => e,
            _ => return RangeReq::Full,
        }
    };
    if start >= size {
        return RangeReq::Unsatisfiable;
    }
    RangeReq::Part(start, end.min(size - 1))
}

/// Streams `remaining` bytes from a file in 64 KiB frames.
struct FileBody {
    file: tokio::fs::File,
    remaining: u64,
    buf: Box<[u8]>,
}

impl http_body::Body for FileBody {
    type Data = Bytes;
    type Error = io::Error;

    fn poll_frame(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Result<Frame<Bytes>, io::Error>>> {
        let this = &mut *self;
        if this.remaining == 0 {
            return Poll::Ready(None);
        }
        let want = (this.buf.len() as u64).min(this.remaining) as usize;
        let mut rb = ReadBuf::new(&mut this.buf[..want]);
        match Pin::new(&mut this.file).poll_read(cx, &mut rb) {
            Poll::Pending => Poll::Pending,
            Poll::Ready(Err(e)) => Poll::Ready(Some(Err(e))),
            Poll::Ready(Ok(())) => {
                let got = rb.filled();
                if got.is_empty() {
                    // File shrank while streaming; abort rather than send a short body.
                    this.remaining = 0;
                    return Poll::Ready(Some(Err(io::ErrorKind::UnexpectedEof.into())));
                }
                this.remaining -= got.len() as u64;
                Poll::Ready(Some(Ok(Frame::data(Bytes::copy_from_slice(got)))))
            }
        }
    }

    fn is_end_stream(&self) -> bool {
        self.remaining == 0
    }

    fn size_hint(&self) -> SizeHint {
        SizeHint::with_exact(self.remaining)
    }
}

fn hv(s: &str) -> HeaderValue {
    HeaderValue::from_str(s).unwrap_or_else(|_| HeaderValue::from_static(""))
}

#[derive(Deserialize)]
pub struct FileQuery {
    #[serde(default)]
    path: Option<String>,
    /// Page shares: a reference of the shared note, as `/api/refs` returns it…
    #[serde(default, rename = "ref")]
    reference: Option<String>,
    /// …and its syntax: `wiki` (`[[raw]]`) or `href` (`[](raw)`).
    #[serde(default)]
    t: Option<String>,
    /// Person shares: the page item (client path) whose reference this is.
    #[serde(default)]
    page: Option<String>,
    /// Share token for `<img src>` style requests that can't send headers.
    #[serde(default)]
    s: Option<String>,
    /// `download=1`: always `Content-Disposition: attachment` (Export → Markdown).
    #[serde(default)]
    download: Option<String>,
}

fn ref_syntax(t: Option<&str>) -> ApiResult<bool> {
    match t {
        Some("wiki") => Ok(true),
        Some("href") => Ok(false),
        _ => Err(ApiError::bad("t must be wiki or href")),
    }
}

/// Real path of the file a shared page's note references as (`wiki`, `raw`),
/// resolved against the note's current content. None when the note doesn't
/// reference it (any more) or the page may not fetch it.
pub(crate) fn page_ref_real(st: &AppState, page: &Root, wiki: bool, raw: &str) -> ApiResult<Option<String>> {
    if !page.is_page() {
        return Ok(None);
    }
    let bytes = read_note(st, &page.real)?;
    let text = String::from_utf8_lossy(&bytes);
    let files = links::page_files(&st.root, page)?;
    let hit = links::refs(&text, &page.real, &files).into_iter().find(|r| r.wiki == wiki && r.raw == raw);
    Ok(match hit.map(|r| r.target) {
        Some(Target::File(p)) if page.page_can_fetch(&p) => Some(p),
        _ => None,
    })
}

/// `GET /api/file?path=[&s=token]` (owner, folder shares, a shared file or the
/// shared note itself) or `GET /api/file?ref=&t=&s=token` (files referenced by
/// a page-shared note): stream a file with Range/ETag support.
/// How a file named `name` is served, whatever its bytes are: the type from our own list by its
/// extension (never the sender's), nosniff, inline only for types safe to show, SVG and PDF
/// sandboxed. Also for files from connected Burrows (remote.rs).
pub(crate) fn file_headers(name: &str, download: bool) -> HeaderMap {
    let mime = mime_for(name);
    let mut h = HeaderMap::new();
    h.insert(header::CACHE_CONTROL, HeaderValue::from_static(FILE_CACHE));
    h.insert(header::X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"));
    h.insert(header::CONTENT_TYPE, hv(&content_type(mime)));
    h.insert(header::CONTENT_DISPOSITION, hv(&disposition(is_inline(mime) && !download, name)));
    if mime == "image/svg+xml" {
        h.insert(header::CONTENT_SECURITY_POLICY, HeaderValue::from_static(SVG_CSP));
    } else if mime == "application/pdf" {
        h.insert(header::CONTENT_SECURITY_POLICY, HeaderValue::from_static(PDF_CSP));
        h.insert(header::X_FRAME_OPTIONS, HeaderValue::from_static("SAMEORIGIN"));
    }
    h
}

pub async fn get_file(State(st): St, headers: HeaderMap, Q(q): Q<FileQuery>) -> ApiResult<Response> {
    let scope = st.scope_with_token(&headers, q.s.as_deref())?;
    let by_ref = match (&q.reference, &q.path) {
        (Some(r), None) => Some((ref_syntax(q.t.as_deref())?, r.clone())),
        (None, Some(_)) => None,
        _ => return Err(ApiError::bad("give path or ref")),
    };
    let page = match &by_ref {
        Some(_) => Some(scope.page(q.page.as_deref()).map_err(|_| ApiError::bad("ref is for page shares; use path"))?.clone()),
        None => None,
    };
    if let Some(pg) = &page {
        scope.lock_check(&pg.real)?;
    }
    let real = match &q.path {
        Some(p) => scope.to_real(p)?,
        None => String::new(),
    };
    let st2 = st.clone();
    let real = match (by_ref, page) {
        (Some((wiki, raw)), Some(pg)) => blocking(move || page_ref_real(&st2, &pg, wiki, &raw)).await?.ok_or_else(|| ApiError::not_found("not found"))?,
        _ => real,
    };
    if real.is_empty() || scope.hidden(&real) {
        return Err(ApiError::not_found("not found"));
    }
    let download = q.download.as_deref().is_some_and(|v| matches!(v, "1" | "true" | "yes"));
    send_file(st, real, &headers, download).await
}

/// The file at real path `real`, which the caller has checked may be read.
pub(crate) async fn send_file(st: std::sync::Arc<AppState>, real: String, headers: &HeaderMap, download: bool) -> ApiResult<Response> {
    let name = basename(&real).to_string();
    let (file, size, mtime) = blocking(move || {
        let abs = resolve(&st.root, &real)?;
        // Check before opening so directories, FIFOs etc. are never opened.
        let meta = fs::metadata(&abs).map_err(|_| ApiError::not_found("not found"))?;
        if !meta.is_file() {
            return Err(ApiError::not_found("not found"));
        }
        let f = fs::File::open(&abs)?;
        let meta = f.metadata()?;
        let mtime = meta.modified().ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map_or(0, |d| d.as_nanos());
        Ok((f, meta.len(), mtime))
    })
    .await?;

    let etag = format!("\"{size:x}-{mtime:x}\"");
    let mut h = file_headers(&name, download);
    h.insert(header::ETAG, hv(&etag));
    h.insert(header::ACCEPT_RANGES, HeaderValue::from_static("bytes"));

    let header_str = |n: header::HeaderName| headers.get(n).and_then(|v| v.to_str().ok());
    if header_str(header::IF_NONE_MATCH).is_some_and(|v| etag_matches(v, &etag)) {
        return Ok((StatusCode::NOT_MODIFIED, h).into_response());
    }
    let if_range_ok = header_str(header::IF_RANGE).is_none_or(|v| v.trim() == etag);
    let range = match header_str(header::RANGE) {
        Some(r) if if_range_ok => parse_range(r, size),
        _ => RangeReq::Full,
    };
    let (status, start, len) = match range {
        RangeReq::Full => (StatusCode::OK, 0, size),
        RangeReq::Part(a, b) => {
            h.insert(header::CONTENT_RANGE, hv(&format!("bytes {a}-{b}/{size}")));
            (StatusCode::PARTIAL_CONTENT, a, b - a + 1)
        }
        RangeReq::Unsatisfiable => {
            h.insert(header::CONTENT_RANGE, hv(&format!("bytes */{size}")));
            h.remove(header::CONTENT_TYPE);
            h.remove(header::CONTENT_DISPOSITION);
            return Ok((StatusCode::RANGE_NOT_SATISFIABLE, h).into_response());
        }
    };
    let mut file = tokio::fs::File::from_std(file);
    if start > 0 {
        file.seek(SeekFrom::Start(start)).await?;
    }
    h.insert(header::CONTENT_LENGTH, hv(&len.to_string()));
    let body = Body::new(FileBody { file, remaining: len, buf: vec![0u8; CHUNK].into_boxed_slice() });
    Ok((status, h, body).into_response())
}

// ---------- references (`/api/refs`) ----------

#[derive(Deserialize)]
pub struct RefsQuery {
    path: String,
    #[serde(default)]
    s: Option<String>,
}

/// `/api/refs` entry for one reference of the note at real path `note`, as seen by `scope`.
pub(crate) fn ref_json(st: &AppState, scope: &Scope, note: &str, r: &links::Ref) -> Value {
    let syntax = if r.wiki { "wiki" } else { "href" };
    let tok = scope.token.as_deref().map(|t| format!("&s={}", enc_component(t))).unwrap_or_default();
    let mut path = None;
    let mut url = None;
    let mut size = None;
    let ref_url = |page: &str| format!("/api/file?ref={}&t={syntax}{page}{tok}", enc_component(&r.raw));
    match &r.target {
        // locked to this caller, and not their own: as if it weren't there
        Target::Note(p) | Target::File(p) if scope.hidden(p) && !scope.owns(p) => {}
        // Legacy page links see no other notes; others see the ones in scope.
        Target::Note(p) if !scope.legacy_file() => path = scope.to_client(p),
        Target::File(p) if scope.legacy_page().is_some() => {
            if scope.legacy_page().is_some_and(|pg| pg.page_can_fetch(p)) {
                url = Some(ref_url(""));
            }
        }
        Target::File(p) if !scope.legacy_file() => {
            path = scope.to_client(p);
            url = path.as_ref().map(|c| format!("/api/file?path={}{tok}", enc_component(c)));
            // A person's page item may also fetch what it references, like a page link.
            if url.is_none()
                && let (Some(pg), Some(c)) = (scope.page_at(note), scope.to_client(note))
                && pg.page_can_fetch(p)
            {
                url = Some(ref_url(&format!("&page={}", enc_component(&c))));
            }
        }
        _ => {}
    }
    // what the caller can't open looks the same as what isn't there
    let (kind, real) = match &r.target {
        Target::Note(p) if path.is_some() => ("note", Some(p.as_str())),
        Target::File(p) if path.is_some() || url.is_some() => ("file", Some(p.as_str())),
        _ => ("missing", None),
    };
    let name = real.map_or_else(|| basename(r.raw.trim_end_matches('/')), basename);
    let name = if kind == "note" { name.strip_suffix(".md").unwrap_or(name) } else { name };
    if let (Some(_), Target::File(p)) = (&url, &r.target) {
        size = resolve(&st.root, p).ok().and_then(|a| fs::metadata(a).ok()).map(|m| m.len());
    }
    json!({
        "raw": r.raw,
        "target": syntax,
        "kind": kind,
        "path": path,
        "url": url,
        "name": name,
        "mime": if kind == "file" { Some(mime_for(name)) } else { None },
        "size": size,
    })
}

/// `GET /api/refs?path=<note>[&s=token]`: the note's distinct link and embed
/// targets in first-occurrence order, resolved like Obsidian.
pub async fn get_refs(State(st): St, headers: HeaderMap, Q(q): Q<RefsQuery>) -> ApiResult<Json<Value>> {
    let scope = st.scope_with_token(&headers, q.s.as_deref())?;
    let real = note_real(&scope, &q.path)?;
    let out = blocking(move || {
        let bytes = read_note(&st, &real)?;
        let text = String::from_utf8_lossy(&bytes);
        // The vault, plus the caller's own private space (never anyone else's).
        let files = links::note_files(&st.root, &scope, &real)?;
        let refs = links::refs(&text, &real, &files);
        Ok(refs.iter().map(|r| ref_json(&st, &scope, &real, r)).collect::<Vec<_>>())
    })
    .await?;
    Ok(Json(Value::Array(out)))
}

// ---------- uploads ----------

const MAX_NAME: usize = 255;

/// Truncate `s` to at most `max` bytes on a char boundary.
fn truncate(s: &str, max: usize) -> &str {
    if s.len() <= max {
        return s;
    }
    let mut i = max;
    while !s.is_char_boundary(i) {
        i -= 1;
    }
    &s[..i]
}

/// Split `name` into (stem, ".ext"); a leading dot never starts an extension.
fn split_ext(name: &str) -> (&str, &str) {
    match name.rfind('.') {
        Some(i) if i > 0 && name.len() - i <= 32 => name.split_at(i),
        _ => (name, ""),
    }
}

/// Make an uploaded filename safe: separators and control chars become `_`,
/// leading dots/spaces are stripped, length ≤ 255 bytes (extension kept).
pub fn sanitize_name(raw: &str) -> Option<String> {
    let s: String = raw.chars().map(|c| if c == '/' || c == '\\' || c.is_control() { '_' } else { c }).collect();
    let s = s.trim_start_matches(|c: char| c == '.' || c.is_whitespace()).trim_end();
    if s.is_empty() {
        return None;
    }
    let (stem, ext) = split_ext(s);
    let out = format!("{}{ext}", truncate(stem, MAX_NAME - ext.len()));
    clean(&out).ok().filter(|c| c == &out)
}

/// n-th candidate for a file name: `pic.png`, `pic 2.png`, `pic 3.png`… (≤ 255 bytes).
pub fn numbered_file(name: &str, n: u32) -> String {
    if n <= 1 {
        return name.to_string();
    }
    let (stem, ext) = split_ext(name);
    let suffix = format!(" {n}");
    let room = MAX_NAME.saturating_sub(ext.len() + suffix.len());
    format!("{}{suffix}{ext}", truncate(stem, room))
}

/// Removes the temp file unless the upload completed.
struct TmpGuard(Option<PathBuf>);

impl Drop for TmpGuard {
    fn drop(&mut self) {
        if let Some(p) = self.0.take() {
            let _ = fs::remove_file(p);
        }
    }
}

#[derive(Deserialize)]
pub struct UploadQuery {
    #[serde(default)]
    dir: String,
    name: String,
}

fn too_large() -> ApiError {
    ApiError::new(StatusCode::PAYLOAD_TOO_LARGE, "file too large")
}

/// `POST /api/upload?dir=&name=` with the raw file as body.
pub async fn upload(State(st): St, headers: HeaderMap, Q(q): Q<UploadQuery>, body: Body) -> ApiResult<Json<Value>> {
    // CSRF: a cross-site page can't add this header without a CORS preflight.
    if headers.get("x-requested-with").and_then(|v| v.to_str().ok()) != Some("burrow") {
        return Err(ApiError::forbidden("missing X-Requested-With"));
    }
    let ctype = headers.get(header::CONTENT_TYPE).and_then(|v| v.to_str().ok()).unwrap_or("").to_ascii_lowercase();
    if ctype.starts_with("application/x-www-form-urlencoded") || ctype.starts_with("multipart/form-data") {
        return Err(ApiError::new(StatusCode::UNSUPPORTED_MEDIA_TYPE, "send the raw file, not a form"));
    }
    let scope = st.scope(&headers)?;
    if !scope.any_manage() {
        return Err(ApiError::forbidden("not allowed"));
    }
    let name = sanitize_name(&q.name).ok_or_else(|| ApiError::bad("invalid file name"))?;
    if scope.is_virtual() && clean(&q.dir)?.is_empty() {
        return Err(ApiError::forbidden("not allowed"));
    }
    let dir_real = scope.to_real(&q.dir)?;
    if !scope.can_manage_at(&join(&dir_real, &name)) {
        return Err(ApiError::forbidden("not allowed"));
    }
    let (path, size) = receive(st, &scope, dir_real, name, &headers, body).await?;
    let name = basename(&path).to_string();
    Ok(Json(json!({ "path": path, "mime": mime_for(&name), "name": name, "size": size })))
}

/// Save a request's raw body as `name` (numbered if taken) in the existing real folder `dir_real`,
/// where the caller may create files. (its client path, its size)
pub(crate) async fn receive(st: Arc<AppState>, scope: &Scope, dir_real: String, name: String, headers: &HeaderMap, body: Body) -> ApiResult<(String, u64)> {
    let max = st.max_upload;
    let declared = headers.get(header::CONTENT_LENGTH).and_then(|v| v.to_str().ok()).and_then(|v| v.parse::<u64>().ok());
    if declared.is_some_and(|n| n > max) {
        return Err(too_large());
    }

    let st2 = st.clone();
    let dr = dir_real.clone();
    let sc = scope.clone();
    let dir_abs = blocking(move || {
        st2.ensure_space(&sc, &dr)?;
        let abs = resolve(&st2.root, &dr)?;
        if !abs.is_dir() {
            return Err(ApiError::not_found("folder not found"));
        }
        Ok(abs)
    })
    .await?;

    // Stream the body into a hidden temp file in the target folder.
    let tmp = dir_abs.join(format!(".upload-{}.tmp", auth::random_hex(8)));
    let mut guard = TmpGuard(Some(tmp.clone()));
    let mut file = tokio::fs::OpenOptions::new().write(true).create_new(true).open(&tmp).await?;
    let mut body = body;
    let mut size: u64 = 0;
    while let Some(frame) = std::future::poll_fn(|cx| Pin::new(&mut body).poll_frame(cx)).await {
        let frame = frame.map_err(|_| ApiError::bad("upload interrupted"))?;
        if let Ok(data) = frame.into_data() {
            size += data.len() as u64;
            if size > max {
                return Err(too_large());
            }
            file.write_all(&data).await?;
        }
    }
    file.flush().await?;
    file.sync_all().await?;
    drop(file);

    // Pick a free name and rename into place.
    let created = blocking(move || {
        let _w = st.write_lock.lock().unwrap();
        for n in 1..=1000 {
            let cand = join(&dir_real, &numbered_file(&name, n));
            let abs = resolve(&st.root, &cand)?;
            if fs::symlink_metadata(&abs).is_ok() {
                continue;
            }
            fs::rename(&tmp, &abs)?;
            return Ok(cand);
        }
        Err(ApiError::conflict("exists"))
    })
    .await?;
    guard.0 = None;
    Ok((client_path(scope, &created), size))
}

// ---------- plain-text files (.base, .txt, .csv, .json) ----------

pub(crate) fn is_text_file(real: &str) -> bool {
    TEXT_EXTS.contains(&ext_lower(real).as_str())
}

#[derive(Deserialize)]
pub struct TextQuery {
    path: String,
}

pub async fn get_text(State(st): St, headers: HeaderMap, Q(q): Q<TextQuery>) -> ApiResult<Json<Value>> {
    let scope = st.scope(&headers)?;
    let real = scope.to_real(&q.path)?;
    if !is_text_file(&real) {
        return Err(ApiError::bad("not a text file"));
    }
    let path = scope.client_clean(&q.path)?;
    let bytes = blocking(move || {
        let abs = resolve(&st.root, &real)?;
        let meta = fs::metadata(&abs).map_err(|_| ApiError::not_found("not found"))?;
        if !meta.is_file() {
            return Err(ApiError::not_found("not found"));
        }
        if meta.len() > MAX_TEXT {
            return Err(too_large());
        }
        Ok(fs::read(abs)?)
    })
    .await?;
    let v = version(&bytes);
    let content = String::from_utf8(bytes).unwrap_or_else(|e| String::from_utf8_lossy(e.as_bytes()).into_owned());
    Ok(Json(json!({ "path": path, "content": content, "version": v })))
}

#[derive(Deserialize)]
pub struct PutText {
    path: String,
    content: String,
    #[serde(default)]
    version: Option<String>,
}

pub async fn put_text(State(st): St, headers: HeaderMap, J(b): J<PutText>) -> ApiResult<Json<Value>> {
    let scope = st.scope(&headers)?;
    // Page shares can edit only their note; their attachments are read-only.
    if !scope.any_manage() {
        return Err(ApiError::forbidden("read only"));
    }
    let real = scope.to_real(&b.path)?;
    if !is_text_file(&real) {
        return Err(ApiError::bad("not a text file"));
    }
    // Text files are writable inside edit folders only (a shared file is read-only).
    if !scope.root_of(&real).is_some_and(|r| r.edit && !r.file) {
        return Err(ApiError::forbidden("read only"));
    }
    let w = crate::history::Writer::from_scope(&scope);
    let v = blocking(move || {
        st.ensure_space(&scope, &real)?;
        write_versioned(&st, &real, &b.content, b.version.as_deref(), &w)
    })
    .await?;
    Ok(Json(json!({ "version": v })))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mime_table() {
        for (n, m) in [
            ("a.png", "image/png"),
            ("A.JPG", "image/jpeg"),
            ("x/y.jpeg", "image/jpeg"),
            ("i.svg", "image/svg+xml"),
            ("d.pdf", "application/pdf"),
            ("b.epub", "application/epub+zip"),
            ("Books.base", "text/yaml"),
            ("n.md", "text/markdown"),
            ("v.mov", "video/quicktime"),
            ("Plan.excalidraw", "application/vnd.excalidraw+json"),
            ("s.m4a", "audio/mp4"),
            ("p.html", "application/octet-stream"),
            ("noext", "application/octet-stream"),
            ("dir.png/file", "application/octet-stream"),
        ] {
            assert_eq!(mime_for(n), m, "{n}");
        }
        assert!(is_inline("image/png") && is_inline("image/svg+xml") && is_inline("application/pdf"));
        assert!(is_inline("text/plain"));
        for m in ["text/markdown", "text/yaml", "application/json", "video/mp4", "application/octet-stream", "text/html"] {
            assert!(!is_inline(m), "{m}");
        }
        assert_eq!(content_type("text/csv"), "text/csv; charset=utf-8");
        assert_eq!(content_type("image/png"), "image/png");
    }

    #[test]
    fn disposition_header() {
        assert_eq!(disposition(true, "a b.png"), "inline; filename=\"a b.png\"; filename*=UTF-8''a%20b.png");
        let d = disposition(false, "é\"x.pdf");
        assert!(d.starts_with("attachment; filename=\"__x.pdf\"; filename*=UTF-8''%C3%A9%22x.pdf"), "{d}");
        assert!(HeaderValue::from_str(&disposition(false, "日本\r\n.txt")).is_ok());
    }

    #[test]
    fn ranges() {
        use RangeReq::*;
        assert_eq!(parse_range("bytes=0-99", 1000), Part(0, 99));
        assert_eq!(parse_range("bytes=900-", 1000), Part(900, 999));
        assert_eq!(parse_range("bytes=900-5000", 1000), Part(900, 999));
        assert_eq!(parse_range("bytes=-100", 1000), Part(900, 999));
        assert_eq!(parse_range("bytes=-5000", 1000), Part(0, 999));
        assert_eq!(parse_range("bytes= 5 - 9 ", 1000), Part(5, 9));
        assert_eq!(parse_range("bytes=1000-", 1000), Unsatisfiable);
        assert_eq!(parse_range("bytes=-0", 1000), Unsatisfiable);
        assert_eq!(parse_range("bytes=0-", 0), Unsatisfiable);
        assert_eq!(parse_range("bytes=-1", 0), Unsatisfiable);
        // Ignored: multi-range, bad units, malformed, reversed.
        for h in ["bytes=0-1,5-9", "items=0-1", "bytes=abc", "bytes=5-1", "bytes=+1-2", "bytes=-", "bytes=1"] {
            assert_eq!(parse_range(h, 1000), Full, "{h}");
        }
    }

    #[test]
    fn upload_names() {
        assert_eq!(sanitize_name("pic.png").unwrap(), "pic.png");
        assert_eq!(sanitize_name("../../etc/passwd").unwrap(), "_.._etc_passwd");
        assert_eq!(sanitize_name("a/b\\c.png").unwrap(), "a_b_c.png");
        assert_eq!(sanitize_name(".hidden.png").unwrap(), "hidden.png");
        assert_eq!(sanitize_name("  ..x ").unwrap(), "x");
        assert_eq!(sanitize_name("tab\there\n.md").unwrap(), "tab_here_.md");
        assert_eq!(sanitize_name("Über café.jpg").unwrap(), "Über café.jpg");
        for bad in ["", "...", " . ", "  "] {
            assert!(sanitize_name(bad).is_none(), "{bad:?}");
        }
        assert_eq!(sanitize_name("/").unwrap(), "_");
        let long = format!("{}.png", "é".repeat(300));
        let s = sanitize_name(&long).unwrap();
        assert!(s.len() <= 255 && s.ends_with(".png"), "{}", s.len());
    }

    #[test]
    fn upload_numbering() {
        assert_eq!(numbered_file("pic.png", 1), "pic.png");
        assert_eq!(numbered_file("pic.png", 2), "pic 2.png");
        assert_eq!(numbered_file("archive.tar.gz", 3), "archive.tar 3.gz");
        assert_eq!(numbered_file("README", 2), "README 2");
        let long = format!("{}.png", "a".repeat(251));
        assert_eq!(long.len(), 255);
        let n = numbered_file(&long, 12);
        assert!(n.len() <= 255 && n.ends_with(" 12.png"));
        assert!(clean(&n).is_ok());
    }

    fn vault(tag: &str) -> (PathBuf, AppState) {
        let d = std::env::temp_dir().join(format!("burrow-refs-{tag}-{}", auth::random_hex(6)));
        for sub in ["P/img", "att", "Other", "Share/sub"] {
            fs::create_dir_all(d.join(sub)).unwrap();
        }
        let d = d.canonicalize().unwrap();
        fs::write(d.join("P/page.md"), "![[pic.png|300]] ![b](../att/My%20doc.pdf) [[Secret]] ![[gone.png]]\n`![[inline.png]]`\n").unwrap();
        fs::write(d.join("P/img/pic.png"), b"\x89PNG").unwrap();
        fs::write(d.join("att/My doc.pdf"), b"%PDF").unwrap();
        fs::write(d.join("att/inline.png"), b"x").unwrap();
        fs::write(d.join("P/img/unref.png"), b"x").unwrap();
        fs::write(d.join("Other/Secret.md"), "s").unwrap();
        fs::write(d.join("Share/n.md"), "![[pic.png]] ![x](sub/s.png) [[Secret]]").unwrap();
        fs::write(d.join("Share/sub/s.png"), b"s").unwrap();
        let st = crate::test_state(&d);
        (d, st)
    }

    fn share(path: &str, is_dir: bool, perm: crate::shares::Perm) -> Scope {
        Scope::for_share(&crate::shares::Share {
            token: "tok".into(),
            path: path.into(),
            is_dir,
            perm,
            expires_at: None,
            password: None,
            created_at: 0,
            name: None,
            items: Vec::new(),
            by: None,
            claimed: None, to_remote: None, to_account: None,
            taken: None,
            invite: false,
        })
    }

    fn refs_for(st: &AppState, scope: &Scope, note: &str) -> Vec<Value> {
        let text = fs::read_to_string(st.root.join(note)).unwrap();
        let files = links::vault_files(&st.root).unwrap();
        links::refs(&text, note, &files).iter().map(|r| ref_json(st, scope, note, r)).collect()
    }

    #[test]
    fn refs_urls_per_caller() {
        use crate::shares::Perm::*;
        let (d, st) = vault("urls");
        let owner = refs_for(&st, &Scope::owner(), "P/page.md");
        assert_eq!(
            owner[0],
            json!({"raw":"pic.png","target":"wiki","kind":"file","path":"P/img/pic.png","url":"/api/file?path=P%2Fimg%2Fpic.png","name":"pic.png","mime":"image/png","size":4})
        );
        assert_eq!(owner[1]["url"], "/api/file?path=att%2FMy%20doc.pdf");
        assert_eq!(owner[2], json!({"raw":"Secret","target":"wiki","kind":"note","path":"Other/Secret.md","url":null,"name":"Secret","mime":null,"size":null}));
        assert_eq!(owner[3]["kind"], "missing");
        assert_eq!(owner.len(), 4);
        // Page share: ref URLs for files, nothing for notes.
        let page = refs_for(&st, &share("P/page.md", false, Read), "P/page.md");
        assert_eq!(page[0]["url"], "/api/file?ref=pic.png&t=wiki&s=tok");
        assert_eq!(page[0]["path"], Value::Null);
        assert_eq!(page[1]["url"], "/api/file?ref=..%2Fatt%2FMy%2520doc.pdf&t=href&s=tok");
        assert_eq!((&page[2]["kind"], &page[2]["path"], &page[2]["url"]), (&json!("missing"), &Value::Null, &Value::Null));
        // Edit page share: files outside the note's folder get no URL.
        let edit = refs_for(&st, &share("P/page.md", false, Edit), "P/page.md");
        assert_eq!(edit[0]["url"], "/api/file?ref=pic.png&t=wiki&s=tok");
        assert_eq!(edit[1]["url"], Value::Null);
        // Folder share: client paths inside, nothing outside.
        let fold = refs_for(&st, &share("Share", true, Read), "Share/n.md");
        assert_eq!((&fold[0]["kind"], &fold[0]["path"], &fold[0]["url"]), (&json!("missing"), &Value::Null, &Value::Null));
        assert_eq!(fold[1]["path"], "sub/s.png");
        assert_eq!(fold[1]["url"], "/api/file?path=sub%2Fs.png&s=tok");
        assert_eq!(fold[2]["path"], Value::Null);
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn page_share_file_access() {
        use crate::shares::Perm::*;
        let (d, st) = vault("page");
        let s = share("P/page.md", false, Read);
        let get = |sc: &Scope, wiki, raw: &str| sc.page(None).ok().and_then(|pg| page_ref_real(&st, pg, wiki, raw).unwrap());
        assert_eq!(get(&s, true, "pic.png").as_deref(), Some("P/img/pic.png"));
        assert_eq!(get(&s, false, "../att/My%20doc.pdf").as_deref(), Some("att/My doc.pdf"));
        // Wrong syntax, notes, missing, code-only and unreferenced targets are denied.
        for (w, raw) in [(false, "pic.png"), (true, "Secret"), (true, "gone.png"), (true, "inline.png"), (true, "unref.png"), (true, "img/unref.png"), (true, "../att/My doc.pdf")] {
            assert_eq!(get(&s, w, raw), None, "{raw}");
        }
        // By path only the note itself.
        assert_eq!(s.to_real("page.md").unwrap(), "P/page.md");
        assert!(s.to_real("img/pic.png").is_err() && s.to_real("P/img/pic.png").is_err());
        // Edit page share: in-folder ref yes, outside no.
        let e = share("P/page.md", false, Edit);
        assert!(get(&e, true, "pic.png").is_some() && get(&e, false, "../att/My%20doc.pdf").is_none());
        // Removing the embed revokes access on the next request.
        fs::write(d.join("P/page.md"), "![b](../att/My%20doc.pdf)\n```\n![[pic.png]]\n```\n").unwrap();
        assert_eq!(get(&s, true, "pic.png"), None);
        assert!(get(&s, false, "../att/My%20doc.pdf").is_some());
        // Not a page share: never via ref.
        assert_eq!(get(&Scope::owner(), true, "pic.png"), None);
        assert_eq!(get(&share("P", true, Read), true, "pic.png"), None);
        assert_eq!(get(&share("att/My doc.pdf", false, Read), true, "pic.png"), None);
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn folder_share_scoping() {
        use crate::shares::Perm::*;
        let (d, st) = vault("fold");
        let s = share("Share", true, Read);
        assert_eq!(s.to_real("sub/s.png").unwrap(), "Share/sub/s.png");
        assert!(s.to_real("../P/img/pic.png").is_err());
        assert!(note_real(&s, "n.md").is_ok());
        // Refs of notes outside the share are unreachable.
        assert_eq!(s.to_client("Other/Secret.md"), None);
        // A shared plain file: notes endpoints 404, the file maps by basename only.
        let f = share("att/My doc.pdf", false, Edit);
        assert!(!f.any_edit() && f.legacy_page().is_none());
        assert_eq!(note_real(&f, "My doc.pdf").unwrap_err().status, 404);
        assert_eq!(note_real(&f, "x.md").unwrap_err().status, 404);
        assert_eq!(f.to_real("My doc.pdf").unwrap(), "att/My doc.pdf");
        assert!(f.to_real("inline.png").is_err());
        let _ = fs::remove_dir_all(&d);
        let _ = st;
    }
}
