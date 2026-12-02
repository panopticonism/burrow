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

const JS: &str = "text/javascript; charset=utf-8";
const CSS: &str = "text/css; charset=utf-8";
const FONT: &str = "font/woff2";
const PNG: &str = "image/png";
const SVG: &str = "image/svg+xml";

struct Asset {
    name: &'static str,
    body: Bytes,
    ctype: &'static str,
    gzip: bool,
    etag: HeaderValue,
}

fn etag_of(body: &[u8]) -> HeaderValue {
    HeaderValue::from_str(&format!("\"{:016x}\"", fnv1a64(body))).unwrap()
}

fn asset(name: &'static str, body: &'static [u8], ctype: &'static str, gzip: bool) -> Asset {
    Asset { name, body: Bytes::from_static(body), ctype, gzip, etag: etag_of(body) }
}

static ASSETS: LazyLock<[Asset; 64]> = LazyLock::new(|| {
    [
        asset("app.js", include_bytes!("../web/app.js"), JS, false),
        asset("app.css", include_bytes!("../web/app.css"), CSS, false),
        asset("md.js", include_bytes!("../web/md.js"), JS, false),
        asset("editor.js", include_bytes!("../web/editor.js"), JS, false),
        asset("editor.css", include_bytes!("../web/editor.css"), CSS, false),
        asset("slash.js", include_bytes!("../web/slash.js"), JS, false),
        asset("slash.css", include_bytes!("../web/slash.css"), CSS, false),
        asset("links.js", include_bytes!("../web/links.js"), JS, false),
        asset("links.css", include_bytes!("../web/links.css"), CSS, false),
        asset("bases.js", include_bytes!("../web/bases.js"), JS, false),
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
        asset("handle.js", include_bytes!("../web/handle.js"), JS, false),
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

pub async fn index() -> Response {
    (
        [(header::CONTENT_TYPE, "text/html; charset=utf-8"), (header::CACHE_CONTROL, "no-cache")],
        INDEX,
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
            v.push(format!("/assets/{}", a.name));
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
    Asset { name: "sw.js", body: Bytes::from(body), ctype: JS, gzip: false, etag }
});

static MANIFEST_ASSET: LazyLock<Asset> = LazyLock::new(|| asset("manifest.webmanifest", MANIFEST, "application/manifest+json", false));

fn respond(a: &Asset, headers: &HeaderMap) -> Response {
    let not_modified = headers
        .get(header::IF_NONE_MATCH)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| etag_matches(v, a.etag.to_str().unwrap_or("")));
    let mut res = if not_modified {
        StatusCode::NOT_MODIFIED.into_response()
    } else {
        let mut r = a.body.clone().into_response();
        r.headers_mut().insert(header::CONTENT_TYPE, HeaderValue::from_static(a.ctype));
        if a.gzip {
            r.headers_mut().insert(header::CONTENT_ENCODING, HeaderValue::from_static("gzip"));
        }
        r
    };
    let h = res.headers_mut();
    h.insert(header::ETAG, a.etag.clone());
    h.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-cache"));
    if a.gzip {
        h.insert(header::VARY, HeaderValue::from_static("Accept-Encoding"));
    }
    res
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
        assert!(shell.contains(&"/".to_string()) && shell.contains(&"/assets/app.js".to_string()));
        assert!(shell.contains(&"/assets/apple-touch-icon.png".to_string()));
        // The lazily loaded vendor bundles are cached when first used, not up front.
        assert!(!shell.iter().any(|u| u.contains("mermaid") || u.contains("katex") || u.contains("KaTeX")));
        for u in shell.iter().filter_map(|u| u.strip_prefix("/assets/")) {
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
        assert!(js.contains("\"/assets/editor.js\""));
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
