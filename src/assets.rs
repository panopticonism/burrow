//! Embedded frontend assets.

use std::sync::LazyLock;

use axum::extract::Path;
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};

use crate::notes::fnv1a64;

static INDEX: &str = include_str!("../web/index.html");

struct Asset {
    name: &'static str,
    body: &'static [u8],
    ctype: &'static str,
    gzip: bool,
    etag: HeaderValue,
}

fn asset(name: &'static str, body: &'static [u8], ctype: &'static str, gzip: bool) -> Asset {
    let etag = HeaderValue::from_str(&format!("\"{:016x}\"", fnv1a64(body))).unwrap();
    Asset { name, body, ctype, gzip, etag }
}

static ASSETS: LazyLock<[Asset; 52]> = LazyLock::new(|| {
    const JS: &str = "text/javascript; charset=utf-8";
    const CSS: &str = "text/css; charset=utf-8";
    const FONT: &str = "font/woff2";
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

pub async fn serve(Path(name): Path<String>, headers: HeaderMap) -> Response {
    let Some(a) = ASSETS.iter().find(|a| a.name == name) else {
        return (StatusCode::NOT_FOUND, "not found").into_response();
    };
    let not_modified = headers
        .get(header::IF_NONE_MATCH)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| etag_matches(v, a.etag.to_str().unwrap_or("")));
    let mut res = if not_modified {
        StatusCode::NOT_MODIFIED.into_response()
    } else {
        let mut r = a.body.into_response();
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

#[cfg(test)]
mod tests {
    #[test]
    fn etag_match() {
        assert!(super::etag_matches("\"abc\"", "\"abc\""));
        assert!(super::etag_matches("W/\"abc\", \"x\"", "\"abc\""));
        assert!(!super::etag_matches("\"abd\"", "\"abc\""));
    }
}
