//! Embedded frontend assets.

use std::sync::LazyLock;

use axum::body::Bytes;
use axum::extract::Path;
use axum::http::{HeaderMap, HeaderName, HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};

use crate::notes::fnv1a64;

static INDEX: &str = include_str!("../web/index.html");
static MANIFEST: &[u8] = include_bytes!("../web/manifest.webmanifest");
/// The service worker; `__BUILD__` and `__SHELL__` are filled in at startup (see `SW`).
static SW_TEMPLATE: &str = include_str!("../web/sw.js");

/// The app's scripts and styles gzipped at build time (build.rs): `GZ`, by file name.
mod gz {
    include!(concat!(env!("OUT_DIR"), "/gz.rs"));
}

const JS: &str = "text/javascript; charset=utf-8";
const CSS: &str = "text/css; charset=utf-8";
const FONT: &str = "font/woff2";
const PNG: &str = "image/png";
const SVG: &str = "image/svg+xml";

struct Asset {
    name: &'static str,
    body: Bytes,
    ctype: &'static str,
    /// `body` itself is gzipped (the vendored files, stored that way).
    gzip: bool,
    etag: HeaderValue,
    /// A gzipped copy of a plain `body`, for browsers that accept it, with its own etag.
    gz: Option<(Bytes, HeaderValue)>,
}

fn etag_of(body: &[u8]) -> HeaderValue {
    HeaderValue::from_str(&format!("\"{:016x}\"", fnv1a64(body))).unwrap()
}

fn asset(name: &'static str, body: &'static [u8], ctype: &'static str, gzip: bool) -> Asset {
    let gz = gz::GZ.iter().find(|(n, _)| *n == name).map(|(_, b)| (Bytes::from_static(b), etag_of(b)));
    Asset { name, body: Bytes::from_static(body), ctype, gzip, etag: etag_of(body), gz }
}

static ASSETS: LazyLock<[Asset; 103]> = LazyLock::new(|| {
    [
        asset("app.js", include_bytes!("../web/app.js"), JS, false),
        asset("app.css", include_bytes!("../web/app.css"), CSS, false),
        asset("md.js", include_bytes!("../web/md.js"), JS, false),
        asset("fm.js", include_bytes!("../web/fm.js"), JS, false),
        asset("marks.js", include_bytes!("../web/marks.js"), JS, false),
        asset("state.js", include_bytes!("../web/state.js"), JS, false),
        asset("dom.js", include_bytes!("../web/dom.js"), JS, false),
        asset("treesel.js", include_bytes!("../web/treesel.js"), JS, false),
        asset("excalidraw.js", include_bytes!("../web/excalidraw.js"), JS, false),
        asset("paths.js", include_bytes!("../web/paths.js"), JS, false),
        asset("pagelinks.js", include_bytes!("../web/pagelinks.js"), JS, false),
        asset("accounts.js", include_bytes!("../web/accounts.js"), JS, false),
        asset("access.js", include_bytes!("../web/access.js"), JS, false),
        asset("api.js", include_bytes!("../web/api.js"), JS, false),
        asset("menus.js", include_bytes!("../web/menus.js"), JS, false),
        asset("offline.js", include_bytes!("../web/offline.js"), JS, false),
        asset("synced.js", include_bytes!("../web/synced.js"), JS, false),
        asset("databases.js", include_bytes!("../web/databases.js"), JS, false),
        asset("signup.js", include_bytes!("../web/signup.js"), JS, false),
        asset("icons.js", include_bytes!("../web/icons.js"), JS, false),
        asset("sidebar.js", include_bytes!("../web/sidebar.js"), JS, false),
        asset("theme.js", include_bytes!("../web/theme.js"), JS, false),
        asset("util.js", include_bytes!("../web/util.js"), JS, false),
        asset("scrollpos.js", include_bytes!("../web/scrollpos.js"), JS, false),
        asset("share.js", include_bytes!("../web/share.js"), JS, false),
        asset("dbcolumns.js", include_bytes!("../web/dbcolumns.js"), JS, false),
        asset("journal.js", include_bytes!("../web/journal.js"), JS, false),
        asset("editor.js", include_bytes!("../web/editor.js"), JS, false),
        asset("editor-props.js", include_bytes!("../web/editor-props.js"), JS, false),
        asset("editor-tables.js", include_bytes!("../web/editor-tables.js"), JS, false),
        asset("editor-cellsel.js", include_bytes!("../web/editor-cellsel.js"), JS, false),
        asset("editor.css", include_bytes!("../web/editor.css"), CSS, false),
        asset("slash.js", include_bytes!("../web/slash.js"), JS, false),
        asset("slash.css", include_bytes!("../web/slash.css"), CSS, false),
        asset("links.js", include_bytes!("../web/links.js"), JS, false),
        asset("links.css", include_bytes!("../web/links.css"), CSS, false),
        asset("bases.js", include_bytes!("../web/bases.js"), JS, false),
        asset("bases-pop.js", include_bytes!("../web/bases-pop.js"), JS, false),
        asset("bases-columns.js", include_bytes!("../web/bases-columns.js"), JS, false),
        asset("bases-tabs.js", include_bytes!("../web/bases-tabs.js"), JS, false),
        asset("bases-cells.js", include_bytes!("../web/bases-cells.js"), JS, false),
        asset("bases-layouts.js", include_bytes!("../web/bases-layouts.js"), JS, false),
        asset("bases-shared.js", include_bytes!("../web/bases-shared.js"), JS, false),
        asset("bases-view.js", include_bytes!("../web/bases-view.js"), JS, false),
        asset("bases.css", include_bytes!("../web/bases.css"), CSS, false),
        asset("dashboards.js", include_bytes!("../web/dashboards.js"), JS, false),
        asset("history.js", include_bytes!("../web/history.js"), JS, false),
        asset("history.css", include_bytes!("../web/history.css"), CSS, false),
        asset("highlight.js", include_bytes!("../web/highlight.js"), JS, false),
        asset("math.js", include_bytes!("../web/math.js"), JS, false),
        asset("trash.js", include_bytes!("../web/trash.js"), JS, false),
        asset("trash.css", include_bytes!("../web/trash.css"), CSS, false),
        asset("settings.js", include_bytes!("../web/settings.js"), JS, false),
        asset("settings.css", include_bytes!("../web/settings.css"), CSS, false),
        asset("switcher.js", include_bytes!("../web/switcher.js"), JS, false),
        asset("switcher.css", include_bytes!("../web/switcher.css"), CSS, false),
        asset("search.js", include_bytes!("../web/search.js"), JS, false),
        asset("search.css", include_bytes!("../web/search.css"), CSS, false),
        asset("dashboard-finance.js", include_bytes!("../web/dashboard-finance.js"), JS, false),
        asset("formulas.js", include_bytes!("../web/formulas.js"), JS, false),
        asset("tables.js", include_bytes!("../web/tables.js"), JS, false),
        asset("print.js", include_bytes!("../web/print.js"), JS, false),
        asset("print.css", include_bytes!("../web/print.css"), CSS, false),
        asset("export.js", include_bytes!("../web/export.js"), JS, false),
        asset("touch.js", include_bytes!("../web/touch.js"), JS, false),
        asset("kbbar.js", include_bytes!("../web/kbbar.js"), JS, false),
        asset("fmtbar.js", include_bytes!("../web/fmtbar.js"), JS, false),
        asset("comments.js", include_bytes!("../web/comments.js"), JS, false),
        asset("mention.js", include_bytes!("../web/mention.js"), JS, false),
        asset("inbox.js", include_bytes!("../web/inbox.js"), JS, false),
        asset("embedselect.js", include_bytes!("../web/embedselect.js"), JS, false),
        asset("handle.js", include_bytes!("../web/handle.js"), JS, false),
        asset("picker.js", include_bytes!("../web/picker.js"), JS, false),
        // App icons, made from web/icons/icon.svg by scripts/icons.mjs.
        asset("favicon.svg", include_bytes!("../web/icons/favicon.svg"), SVG, false),
        asset("favicon-32.png", include_bytes!("../web/icons/favicon-32.png"), PNG, false),
        asset("apple-touch-icon.png", include_bytes!("../web/icons/apple-touch-icon.png"), PNG, false),
        asset("icon-192.png", include_bytes!("../web/icons/icon-192.png"), PNG, false),
        asset("icon-512.png", include_bytes!("../web/icons/icon-512.png"), PNG, false),
        asset("maskable-512.png", include_bytes!("../web/icons/maskable-512.png"), PNG, false),
        asset("mask-icon.svg", include_bytes!("../web/icons/mask-icon.svg"), SVG, false),
        asset("mermaid.min.js", include_bytes!("../web/vendor/mermaid.min.js.gz"), "text/javascript", true),
        // KaTeX 0.19.1 (MIT, web/vendor/katex/LICENSE): loaded only by pages with math. The css points
        // its @font-face rules at the woff2 files below (/assets/KaTeX_*.woff2); woff2 is served as is.
        asset("katex.min.js", include_bytes!("../web/vendor/katex/katex.min.js.gz"), "text/javascript", true),
        asset("katex.min.css", include_bytes!("../web/vendor/katex/katex.min.css.gz"), "text/css", true),
        asset("KaTeX_AMS-Regular.woff2", include_bytes!("../web/vendor/katex/fonts/KaTeX_AMS-Regular.woff2"), FONT, false),
        asset("KaTeX_Caligraphic-Bold.woff2", include_bytes!("../web/vendor/katex/fonts/KaTeX_Caligraphic-Bold.woff2"), FONT, false),
        asset("KaTeX_Caligraphic-Regular.woff2", include_bytes!("../web/vendor/katex/fonts/KaTeX_Caligraphic-Regular.woff2"), FONT, false),
        asset("KaTeX_Fraktur-Bold.woff2", include_bytes!("../web/vendor/katex/fonts/KaTeX_Fraktur-Bold.woff2"), FONT, false),
        asset("KaTeX_Fraktur-Regular.woff2", include_bytes!("../web/vendor/katex/fonts/KaTeX_Fraktur-Regular.woff2"), FONT, false),
        asset("KaTeX_Main-Bold.woff2", include_bytes!("../web/vendor/katex/fonts/KaTeX_Main-Bold.woff2"), FONT, false),
        asset("KaTeX_Main-BoldItalic.woff2", include_bytes!("../web/vendor/katex/fonts/KaTeX_Main-BoldItalic.woff2"), FONT, false),
        asset("KaTeX_Main-Italic.woff2", include_bytes!("../web/vendor/katex/fonts/KaTeX_Main-Italic.woff2"), FONT, false),
        asset("KaTeX_Main-Regular.woff2", include_bytes!("../web/vendor/katex/fonts/KaTeX_Main-Regular.woff2"), FONT, false),
        asset("KaTeX_Math-BoldItalic.woff2", include_bytes!("../web/vendor/katex/fonts/KaTeX_Math-BoldItalic.woff2"), FONT, false),
        asset("KaTeX_Math-Italic.woff2", include_bytes!("../web/vendor/katex/fonts/KaTeX_Math-Italic.woff2"), FONT, false),
        asset("KaTeX_SansSerif-Bold.woff2", include_bytes!("../web/vendor/katex/fonts/KaTeX_SansSerif-Bold.woff2"), FONT, false),
        asset("KaTeX_SansSerif-Italic.woff2", include_bytes!("../web/vendor/katex/fonts/KaTeX_SansSerif-Italic.woff2"), FONT, false),
        asset("KaTeX_SansSerif-Regular.woff2", include_bytes!("../web/vendor/katex/fonts/KaTeX_SansSerif-Regular.woff2"), FONT, false),
        asset("KaTeX_Script-Regular.woff2", include_bytes!("../web/vendor/katex/fonts/KaTeX_Script-Regular.woff2"), FONT, false),
        asset("KaTeX_Size1-Regular.woff2", include_bytes!("../web/vendor/katex/fonts/KaTeX_Size1-Regular.woff2"), FONT, false),
        asset("KaTeX_Size2-Regular.woff2", include_bytes!("../web/vendor/katex/fonts/KaTeX_Size2-Regular.woff2"), FONT, false),
        asset("KaTeX_Size3-Regular.woff2", include_bytes!("../web/vendor/katex/fonts/KaTeX_Size3-Regular.woff2"), FONT, false),
        asset("KaTeX_Size4-Regular.woff2", include_bytes!("../web/vendor/katex/fonts/KaTeX_Size4-Regular.woff2"), FONT, false),
        asset("KaTeX_Typewriter-Regular.woff2", include_bytes!("../web/vendor/katex/fonts/KaTeX_Typewriter-Regular.woff2"), FONT, false),
    ]
});

/// Assets of this build live under `/assets/v-<build>/`, cached for good: a new build is a new path.
/// The page links them there; the scripts' relative imports follow.
static VERSION: LazyLock<String> = LazyLock::new(|| format!("v-{}", build_id()));
static INDEX_PAGE: LazyLock<String> = LazyLock::new(|| INDEX.replace("\"/assets/", &format!("\"/assets/{}/", *VERSION)));

pub async fn index() -> Response {
    (
        [(header::CONTENT_TYPE, "text/html; charset=utf-8"), (header::CACHE_CONTROL, "no-cache")],
        INDEX_PAGE.as_str(),
    )
        .into_response()
}

pub(crate) fn etag_matches(inm: &str, etag: &str) -> bool {
    inm.split(',').map(|t| t.trim()).any(|t| t == "*" || t == etag || t.strip_prefix("W/") == Some(etag))
}

/// What the service worker precaches: the page, the manifest, the shell's scripts and styles
/// (everything but the vendored, lazily loaded mermaid and KaTeX) and the icons the page links.
fn shell_urls() -> Vec<String> {
    let mut v = vec!["/".to_string(), "/manifest.webmanifest".to_string()];
    for a in ASSETS.iter() {
        let core = (a.ctype == JS || a.ctype == CSS) && !a.gzip;
        let icon = matches!(a.name, "favicon.svg" | "favicon-32.png" | "apple-touch-icon.png" | "icon-192.png");
        if core || icon {
            v.push(format!("/assets/{}/{}", *VERSION, a.name));
        }
    }
    v
}

/// One hash over everything the client can load: a new build changes `sw.js`, so browsers
/// install the new worker, which starts a fresh cache and deletes the old one.
fn build_id() -> String {
    let mut all = Vec::new();
    all.extend_from_slice(INDEX.as_bytes());
    all.extend_from_slice(MANIFEST);
    all.extend_from_slice(SW_TEMPLATE.as_bytes());
    for a in ASSETS.iter() {
        all.extend_from_slice(a.name.as_bytes());
        all.extend_from_slice(a.etag.as_bytes());
    }
    format!("{:016x}", fnv1a64(&all))
}

static SW: LazyLock<Asset> = LazyLock::new(|| {
    let shell = serde_json::to_string(&shell_urls()).unwrap();
    let body = SW_TEMPLATE.replacen("\"__BUILD__\"", &format!("\"{}\"", build_id()), 1).replacen("[/* __SHELL__ */]", &shell, 1);
    let etag = etag_of(body.as_bytes());
    Asset { name: "sw.js", body: Bytes::from(body), ctype: JS, gzip: false, etag, gz: None }
});

static MANIFEST_ASSET: LazyLock<Asset> = LazyLock::new(|| asset("manifest.webmanifest", MANIFEST, "application/manifest+json", false));

fn accepts_gzip(h: &HeaderMap) -> bool {
    h.get(header::ACCEPT_ENCODING).and_then(|v| v.to_str().ok()).is_some_and(|v| {
        v.split(',').any(|t| {
            let mut p = t.split(';');
            let name = p.next().unwrap_or("").trim();
            (name.eq_ignore_ascii_case("gzip") || name == "*") && !p.any(|q| q.trim().replace(' ', "") == "q=0")
        })
    })
}

fn respond(a: &Asset, headers: &HeaderMap) -> Response {
    respond_with(a, headers, false)
}

/// `forever`: a versioned path (`/assets/v-<build>/…`), whose content never changes.
fn respond_with(a: &Asset, headers: &HeaderMap, forever: bool) -> Response {
    let zipped = a.gz.as_ref().filter(|_| accepts_gzip(headers));
    let (body, etag) = match zipped {
        Some((b, e)) => (b, e),
        None => (&a.body, &a.etag),
    };
    let not_modified = headers
        .get(header::IF_NONE_MATCH)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| etag_matches(v, etag.to_str().unwrap_or("")));
    let mut res = if not_modified {
        StatusCode::NOT_MODIFIED.into_response()
    } else {
        let mut r = body.clone().into_response();
        r.headers_mut().insert(header::CONTENT_TYPE, HeaderValue::from_static(a.ctype));
        if a.gzip || zipped.is_some() {
            r.headers_mut().insert(header::CONTENT_ENCODING, HeaderValue::from_static("gzip"));
        }
        r
    };
    let h = res.headers_mut();
    h.insert(header::ETAG, etag.clone());
    h.insert(header::CACHE_CONTROL, HeaderValue::from_static(if forever { "public, max-age=31536000, immutable" } else { "no-cache" }));
    if a.gzip || a.gz.is_some() {
        h.insert(header::VARY, HeaderValue::from_static("Accept-Encoding"));
    }
    res
}

/// `/assets/{version}/{name}`: this build's assets, cached for good. An older version's path (a page
/// loaded before the server was updated) gets today's file, checked each time.
pub async fn serve_versioned(Path((ver, name)): Path<(String, String)>, headers: HeaderMap) -> Response {
    match ASSETS.iter().find(|a| a.name == name) {
        Some(a) => respond_with(a, &headers, ver == *VERSION),
        None => (StatusCode::NOT_FOUND, "not found").into_response(),
    }
}

pub async fn serve(Path(name): Path<String>, headers: HeaderMap) -> Response {
    match ASSETS.iter().find(|a| a.name == name) {
        Some(a) => respond(a, &headers),
        None => (StatusCode::NOT_FOUND, "not found").into_response(),
    }
}

/// `/apple-touch-icon.png`: where iOS looks when a page doesn't link one.
pub async fn apple_touch_icon(headers: HeaderMap) -> Response {
    serve(Path("apple-touch-icon.png".into()), headers).await
}

pub async fn manifest(headers: HeaderMap) -> Response {
    respond(&MANIFEST_ASSET, &headers)
}

/// `/sw.js`, at the root so its scope is the whole app. Always revalidated (`no-cache`).
pub async fn service_worker(headers: HeaderMap) -> Response {
    let mut res = respond(&SW, &headers);
    res.headers_mut().insert(HeaderName::from_static("service-worker-allowed"), HeaderValue::from_static("/"));
    res
}

#[cfg(test)]
mod tests {
    use super::*;

    async fn get(res: Response) -> (StatusCode, HeaderMap, Bytes) {
        let (parts, body) = res.into_parts();
        (parts.status, parts.headers, axum::body::to_bytes(body, usize::MAX).await.unwrap())
    }

    #[test]
    fn assets_are_unique_and_shell_exists() {
        let mut names: Vec<_> = ASSETS.iter().map(|a| a.name).collect();
        names.sort();
        names.dedup();
        assert_eq!(names.len(), ASSETS.len());
        let shell = shell_urls();
        assert!(shell.contains(&"/".to_string()) && shell.contains(&format!("/assets/{}/app.js", *VERSION)));
        assert!(shell.contains(&format!("/assets/{}/apple-touch-icon.png", *VERSION)));
        // The lazily loaded vendor bundles are cached when first used, not up front.
        assert!(!shell.iter().any(|u| u.contains("mermaid") || u.contains("katex") || u.contains("KaTeX")));
        for u in shell.iter().filter_map(|u| u.strip_prefix("/assets/")) {
            let u = u.strip_prefix(&format!("{}/", *VERSION)).expect("shell assets are versioned");
            assert!(ASSETS.iter().any(|a| a.name == u), "{u}");
        }
        // Every asset the page and the manifest reference is served.
        let manifest = std::str::from_utf8(MANIFEST).unwrap();
        for text in [INDEX, manifest] {
            for (i, _) in text.match_indices("/assets/") {
                let name: String = text[i + 8..].chars().take_while(|c| !matches!(c, '"' | '\'' | '?')).collect();
                assert!(ASSETS.iter().any(|a| a.name == name), "missing asset {name}");
            }
        }
    }

    #[tokio::test]
    async fn gzip_and_versioned_caching() {
        let gz = |v: &str| {
            let mut h = HeaderMap::new();
            h.insert(header::ACCEPT_ENCODING, HeaderValue::from_str(v).unwrap());
            h
        };
        // the app's own scripts: gzipped for browsers that take it (when the build had gzip), plain otherwise
        let (st, h, body) = get(serve(Path("app.js".into()), gz("gzip, deflate, br")).await).await;
        assert_eq!(st, StatusCode::OK);
        assert_eq!(h[header::VARY], "Accept-Encoding");
        if !gz::GZ.is_empty() {
            assert_eq!(h[header::CONTENT_ENCODING], "gzip");
            assert!(body.starts_with(b"\x1f\x8b") && body.len() < include_bytes!("../web/app.js").len() / 2);
        }
        let (_, h2, plain) = get(serve(Path("app.js".into()), gz("identity")).await).await;
        assert!(h2.get(header::CONTENT_ENCODING).is_none());
        assert_eq!(&plain[..], include_bytes!("../web/app.js"));
        assert_eq!(get(serve(Path("app.js".into()), gz("gzip;q=0")).await).await.1.get(header::CONTENT_ENCODING), None);
        // each encoding has its own etag
        assert!(gz::GZ.is_empty() || h[header::ETAG] != h2[header::ETAG]);
        // this build's path: cached for good; any other version: checked each time
        let (st, h, _) = get(serve_versioned(Path((VERSION.clone(), "app.css".into())), HeaderMap::new()).await).await;
        assert_eq!(st, StatusCode::OK);
        assert_eq!(h[header::CACHE_CONTROL], "public, max-age=31536000, immutable");
        assert_eq!(get(serve_versioned(Path(("v-old".into(), "app.css".into())), HeaderMap::new()).await).await.1[header::CACHE_CONTROL], "no-cache");
        // the page links this build's path
        let page = get(index().await).await.2;
        let page = std::str::from_utf8(&page).unwrap();
        assert!(page.contains(&format!("\"/assets/{}/app.js\"", *VERSION)) && !page.contains("\"/assets/app.js\""));
    }

    #[tokio::test]
    async fn icons_and_manifest() {
        let (st, h, body) = get(serve(Path("icon-512.png".into()), HeaderMap::new()).await).await;
        assert_eq!(st, StatusCode::OK);
        assert_eq!(h[header::CONTENT_TYPE], "image/png");
        assert!(body.starts_with(b"\x89PNG\r\n\x1a\n"));
        // IHDR: 512 x 512
        assert_eq!(&body[16..24], &[0, 0, 2, 0, 0, 0, 2, 0]);
        let (_, h, body) = get(apple_touch_icon(HeaderMap::new()).await).await;
        assert_eq!(&body[16..24], &[0, 0, 0, 180, 0, 0, 0, 180]);
        // iOS composites transparency onto black: the touch icon must be opaque (no alpha, no tRNS).
        assert!(body[25] == 2 || body[25] == 3, "colour type {}", body[25]);
        assert!(!body.windows(4).any(|w| w == b"tRNS"));
        let mut inm = HeaderMap::new();
        inm.insert(header::IF_NONE_MATCH, h[header::ETAG].clone());
        assert_eq!(apple_touch_icon(inm).await.status(), StatusCode::NOT_MODIFIED);
        let (_, h, _) = get(serve(Path("favicon.svg".into()), HeaderMap::new()).await).await;
        assert_eq!(h[header::CONTENT_TYPE], "image/svg+xml");

        let (st, h, body) = get(manifest(HeaderMap::new()).await).await;
        assert_eq!(st, StatusCode::OK);
        assert_eq!(h[header::CONTENT_TYPE], "application/manifest+json");
        assert_eq!(h[header::CACHE_CONTROL], "no-cache");
        let m: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(m["start_url"], "/");
        assert_eq!(m["scope"], "/");
        assert_eq!(m["display"], "standalone");
        let icons = m["icons"].as_array().unwrap();
        assert!(icons.iter().any(|i| i["purpose"] == "maskable" && i["sizes"] == "512x512"));
        for i in icons {
            let name = i["src"].as_str().unwrap().strip_prefix("/assets/").unwrap();
            assert!(ASSETS.iter().any(|a| a.name == name), "{name}");
        }
    }

    #[tokio::test]
    async fn service_worker_is_versioned() {
        let (st, h, body) = get(service_worker(HeaderMap::new()).await).await;
        assert_eq!(st, StatusCode::OK);
        assert_eq!(h[header::CONTENT_TYPE], "text/javascript; charset=utf-8");
        assert_eq!(h[header::CACHE_CONTROL], "no-cache");
        assert_eq!(h["service-worker-allowed"], "/");
        let js = std::str::from_utf8(&body).unwrap();
        assert!(js.contains(&format!("\"{}\"", build_id())));
        assert!(!js.contains("__BUILD__") && !js.contains("__SHELL__"));
        assert!(js.contains(&format!("\"/assets/{}/editor.js\"", *VERSION)));
        // The worker never touches the API or share pages.
        assert!(js.contains("'/api/'") && js.contains("'/s/'"));
        let mut inm = HeaderMap::new();
        inm.insert(header::IF_NONE_MATCH, h[header::ETAG].clone());
        assert_eq!(service_worker(inm).await.status(), StatusCode::NOT_MODIFIED);
    }

    #[test]
    fn etag_match() {
        assert!(super::etag_matches("\"abc\"", "\"abc\""));
        assert!(super::etag_matches("W/\"abc\", \"x\"", "\"abc\""));
        assert!(!super::etag_matches("\"abd\"", "\"abc\""));
    }
}
