//! `GET /api/search` and `GET /api/search/facets`.
//!
//! Query syntax (parsed here): plain words (AND), `"phrases"`, `-word` /
//! `-"phrase"` exclusions, `in:Folder`, `tag:foo` and `key:value` filters.
//! Text is matched case- and diacritic-insensitively against the title, the
//! path, front matter values and the body. Parsed and folded notes are kept in
//! a [`Cache`] keyed by path and file stamp, so repeated keystrokes don't
//! re-read the vault.

use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Instant, SystemTime, UNIX_EPOCH};

use axum::Json;
use axum::extract::State;
use axum::http::HeaderMap;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::AppState;
use crate::api::blocking;
use crate::bases::{Y, yaml};
use crate::error::{ApiError, ApiResult, Q};
use crate::notes::{self, basename, resolve};
use crate::shares::Scope;

/// Longest accepted query, in bytes.
pub const MAX_QUERY: usize = 512;
const DEFAULT_LIMIT: usize = 50;
const MAX_LIMIT: usize = 200;
/// Snippet length in chars, ellipses included.
const SNIPPET: usize = 160;
const MAX_MATCHES: usize = 3;
/// Files larger than this are not searched.
const MAX_FILE: u64 = 8 * 1024 * 1024;
/// Rough cap on the cache's text size; when exceeded the cache starts over.
const CACHE_BYTES: usize = 64 * 1024 * 1024;
const MAX_TAGS: usize = 200;
const MAX_PROPS: usize = 100;
const MAX_FACET_VALUES: usize = 30;

// ============================================================ folding

/// Replacement for a lowercased char, or None to keep it as is.
fn fold_one(c: char) -> Option<&'static str> {
    Some(match c {
        'à' | 'á' | 'â' | 'ã' | 'ä' | 'å' | 'ā' | 'ă' | 'ą' | 'ǎ' | 'ạ' | 'ả' | 'ấ' | 'ầ' | 'ẩ' | 'ẫ' | 'ậ' | 'ắ' | 'ằ' | 'ẳ' | 'ẵ' | 'ặ' => "a",
        'æ' | 'ǽ' => "ae",
        'ç' | 'ć' | 'ĉ' | 'ċ' | 'č' => "c",
        'ď' | 'đ' | 'ð' => "d",
        'è' | 'é' | 'ê' | 'ë' | 'ē' | 'ĕ' | 'ė' | 'ę' | 'ě' | 'ẹ' | 'ẻ' | 'ẽ' | 'ế' | 'ề' | 'ể' | 'ễ' | 'ệ' => "e",
        'ĝ' | 'ğ' | 'ġ' | 'ģ' => "g",
        'ĥ' | 'ħ' => "h",
        'ì' | 'í' | 'î' | 'ï' | 'ĩ' | 'ī' | 'ĭ' | 'į' | 'ı' | 'ǐ' | 'ỉ' | 'ị' => "i",
        'ĵ' => "j",
        'ķ' => "k",
        'ĺ' | 'ļ' | 'ľ' | 'ŀ' | 'ł' => "l",
        'ñ' | 'ń' | 'ņ' | 'ň' | 'ŉ' => "n",
        'ò' | 'ó' | 'ô' | 'õ' | 'ö' | 'ø' | 'ō' | 'ŏ' | 'ő' | 'ơ' | 'ǒ' | 'ǿ' | 'ọ' | 'ỏ' | 'ố' | 'ồ' | 'ổ' | 'ỗ' | 'ộ' | 'ớ' | 'ờ' | 'ở' | 'ỡ'
        | 'ợ' => "o",
        'œ' => "oe",
        'ŕ' | 'ŗ' | 'ř' => "r",
        'ś' | 'ŝ' | 'ş' | 'š' | 'ș' => "s",
        'ß' => "ss",
        'ţ' | 'ť' | 'ŧ' | 'ț' => "t",
        'þ' => "th",
        'ù' | 'ú' | 'û' | 'ü' | 'ũ' | 'ū' | 'ŭ' | 'ů' | 'ű' | 'ų' | 'ư' | 'ǔ' | 'ụ' | 'ủ' | 'ứ' | 'ừ' | 'ử' | 'ữ' | 'ự' => "u",
        'ŵ' => "w",
        'ý' | 'ÿ' | 'ŷ' | 'ỳ' | 'ỵ' | 'ỷ' | 'ỹ' => "y",
        'ź' | 'ż' | 'ž' => "z",
        '‘' | '’' | 'ʼ' => "'",
        '“' | '”' | '„' => "\"",
        '\u{a0}' => " ",
        // Combining marks (decomposed input) vanish.
        '\u{300}'..='\u{36f}' => "",
        _ => return None,
    })
}

fn fold_into(c: char, out: &mut String) {
    for l in c.to_lowercase() {
        match fold_one(l) {
            Some(r) => out.push_str(r),
            None => out.push(l),
        }
    }
}

/// Lowercase and strip diacritics.
pub fn fold(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for c in s.chars() {
        fold_into(c, &mut out);
    }
    out
}

/// Folded text plus, for every folded byte, the source char range `[a, b)` it
/// came from (chars that fold to nothing join the previous char's range).
pub struct Folded {
    pub s: String,
    src: Vec<(u32, u32)>,
}

pub fn fold_map(text: &str) -> Folded {
    let mut s = String::with_capacity(text.len());
    let mut src: Vec<(u32, u32)> = Vec::with_capacity(text.len());
    let mut prev_start = 0;
    for (i, c) in text.chars().enumerate() {
        let i = i as u32;
        let before = s.len();
        fold_into(c, &mut s);
        if s.len() == before {
            for e in &mut src[prev_start..] {
                e.1 = i + 1;
            }
        } else {
            src.resize(s.len(), (i, i + 1));
            prev_start = before;
        }
    }
    Folded { s, src }
}

impl Folded {
    /// Char ranges in the source text of every occurrence of the folded terms,
    /// sorted and merged.
    pub fn ranges(&self, terms: &[String]) -> Vec<(u32, u32)> {
        let mut rs = Vec::new();
        for t in terms.iter().filter(|t| !t.is_empty()) {
            for (i, _) in self.s.match_indices(t.as_str()) {
                rs.push((self.src[i].0, self.src[i + t.len() - 1].1));
            }
        }
        merge(rs)
    }
}

fn merge(mut rs: Vec<(u32, u32)>) -> Vec<(u32, u32)> {
    rs.sort_unstable();
    let mut out: Vec<(u32, u32)> = Vec::with_capacity(rs.len());
    for r in rs {
        match out.last_mut() {
            Some(l) if r.0 <= l.1 => l.1 = l.1.max(r.1),
            _ => out.push(r),
        }
    }
    out
}

/// Char ranges into `chars` → UTF-16 code unit ranges.
fn to_utf16(chars: &[char], rs: &[(u32, u32)]) -> Vec<[u32; 2]> {
    let mut pre = Vec::with_capacity(chars.len() + 1);
    let mut n = 0u32;
    pre.push(0);
    for c in chars {
        n += c.len_utf16() as u32;
        pre.push(n);
    }
    let at = |i: u32| pre[(i as usize).min(chars.len())];
    rs.iter().map(|&(a, b)| [at(a), at(b)]).collect()
}

// ============================================================ query

#[derive(Debug, Default, PartialEq)]
pub struct Query {
    /// Folded words and phrases that must all match.
    pub terms: Vec<String>,
    /// Folded words and phrases that must not match.
    pub not_terms: Vec<String>,
    /// Folded folder prefixes (OR).
    pub ins: Vec<String>,
    pub not_ins: Vec<String>,
    /// Folded tags without `#` (AND); "" = has any tag.
    pub tags: Vec<String>,
    pub not_tags: Vec<String>,
    /// (folded key, folded value); an empty value = has the property.
    pub props: Vec<(String, String)>,
    pub not_props: Vec<(String, String)>,
}

impl Query {
    pub fn is_empty(&self) -> bool {
        self.terms.is_empty() && !self.has_filters() && self.not_terms.is_empty()
    }
    fn has_filters(&self) -> bool {
        !(self.ins.is_empty() && self.not_ins.is_empty() && self.tags.is_empty() && self.not_tags.is_empty() && self.props.is_empty() && self.not_props.is_empty())
    }
    /// The positive terms as one string, for exact/prefix title matches.
    fn joined(&self) -> String {
        self.terms.join(" ")
    }
}

/// Text up to the closing quote (or the end); returns it and the index after.
fn read_quoted(cs: &[char], mut i: usize) -> (String, usize) {
    let mut s = String::new();
    while i < cs.len() && cs[i] != '"' {
        s.push(cs[i]);
        i += 1;
    }
    (s, (i + 1).min(cs.len()))
}

/// `^[A-Za-z_][\w-]*$`
fn is_key(k: &[char]) -> bool {
    match k.split_first() {
        Some((f, rest)) => (f.is_ascii_alphabetic() || *f == '_') && rest.iter().all(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-'),
        None => false,
    }
}

pub fn parse(q: &str) -> Query {
    let cs: Vec<char> = q.chars().collect();
    let n = cs.len();
    let mut out = Query::default();
    let mut i = 0;
    while i < n {
        if cs[i].is_whitespace() {
            i += 1;
            continue;
        }
        let mut neg = false;
        if cs[i] == '-' && i + 1 < n && !cs[i + 1].is_whitespace() {
            neg = true;
            i += 1;
        }
        if cs[i] == '"' {
            let (s, ni) = read_quoted(&cs, i + 1);
            i = ni;
            out.term(&s, neg);
            continue;
        }
        let start = i;
        let mut colon = None;
        let mut quoted = None;
        while i < n && !cs[i].is_whitespace() {
            if cs[i] == ':' && colon.is_none() {
                colon = Some(i);
                if i + 1 < n && cs[i + 1] == '"' && is_key(&cs[start..i]) {
                    let (v, ni) = read_quoted(&cs, i + 2);
                    quoted = Some(v);
                    i = ni;
                    break;
                }
            }
            i += 1;
        }
        let tok: String = cs[start..i].iter().collect();
        let filter = colon.filter(|&c| is_key(&cs[start..c])).and_then(|c| {
            let key = cs[start..c].iter().collect::<String>().to_ascii_lowercase();
            if matches!(key.as_str(), "http" | "https" | "mailto") {
                return None;
            }
            let val = quoted.clone().unwrap_or_else(|| cs[c + 1..i].iter().collect());
            Some((key, val))
        });
        match filter {
            Some((key, val)) => out.filter(&key, &val, neg),
            None => out.term(&tok, neg),
        }
    }
    out
}

impl Query {
    fn term(&mut self, s: &str, neg: bool) {
        let f = fold(s.trim());
        if f.is_empty() {
            return;
        }
        if neg { self.not_terms.push(f) } else { self.terms.push(f) }
    }

    fn filter(&mut self, key: &str, val: &str, neg: bool) {
        let v = fold(val.trim());
        match key {
            "in" => {
                let v = v.trim_matches('/').to_string();
                if !v.is_empty() {
                    if neg { self.not_ins.push(v) } else { self.ins.push(v) }
                }
            }
            "tag" => {
                let v = v.trim_start_matches('#').trim_end_matches('/').to_string();
                if neg { self.not_tags.push(v) } else { self.tags.push(v) }
            }
            _ => {
                let p = (fold(key), v);
                if neg { self.not_props.push(p) } else { self.props.push(p) }
            }
        }
    }
}

// ============================================================ note model

#[derive(Debug)]
pub struct Line {
    /// 1-based line number in the file.
    pub no: u32,
    /// Cleaned display text.
    pub text: String,
    pub fold: String,
    /// Folded raw line when cleaning hid text (link targets behind aliases).
    pub raw_fold: Option<String>,
    pub heading: bool,
}

impl Line {
    fn has(&self, t: &str) -> bool {
        self.fold.contains(t) || self.raw_fold.as_ref().is_some_and(|r| r.contains(t))
    }

    /// Mean match quality of the terms found on this line (0 if none).
    fn quality(&self, terms: &[String]) -> f64 {
        let qs: Vec<f64> = terms.iter().filter_map(|t| quality(&self.fold, t).or_else(|| self.raw_fold.as_deref().and_then(|r| quality(r, t)))).collect();
        if qs.is_empty() { 0.0 } else { qs.iter().sum::<f64>() / qs.len() as f64 }
    }
}

const Q_WORD: f64 = 1.0;
const Q_START: f64 = 0.7;
const Q_INSIDE: f64 = 0.4;

/// Best match of `t` in `hay`: a whole word, a word start, or inside a word.
pub fn quality(hay: &str, t: &str) -> Option<f64> {
    let mut best: Option<f64> = None;
    for (i, _) in hay.match_indices(t) {
        let start = hay[..i].chars().next_back().is_none_or(|c| !c.is_alphanumeric());
        let end = hay[i + t.len()..].chars().next().is_none_or(|c| !c.is_alphanumeric());
        let q = match (start, end) {
            (true, true) => Q_WORD,
            (true, false) => Q_START,
            _ => Q_INSIDE,
        };
        best = Some(best.map_or(q, |b: f64| b.max(q)));
        if q == Q_WORD {
            break;
        }
    }
    best
}

#[derive(Debug)]
pub struct Prop {
    pub key: String,
    pub key_fold: String,
    pub vals: Vec<String>,
    pub vfold: Vec<String>,
    /// 1-based line of the key in the file.
    pub line: u32,
    /// Not a list or map.
    pub scalar: bool,
}

#[derive(Debug)]
pub struct Doc {
    pub lines: Vec<Line>,
    pub props: Vec<Prop>,
    /// Front matter and inline tags, without `#`, deduplicated case-insensitively.
    pub tags: Vec<String>,
    pub tags_fold: Vec<String>,
    /// Unix ms.
    pub mtime: u64,
    stamp: Stamp,
    weight: usize,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Default)]
struct Stamp {
    mtime_ns: u128,
    size: u64,
    ino: u64,
}

fn stamp(meta: &fs::Metadata) -> Stamp {
    let mtime_ns = meta.modified().ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map(|d| d.as_nanos()).unwrap_or(0);
    #[cfg(unix)]
    let ino = std::os::unix::fs::MetadataExt::ino(meta);
    #[cfg(not(unix))]
    let ino = 0;
    Stamp { mtime_ns, size: meta.len(), ino }
}

/// Remove `<!-- burrow:… -->` markers.
fn strip_markers(line: &str) -> std::borrow::Cow<'_, str> {
    if !line.contains("<!-- burrow:") {
        return line.into();
    }
    let mut s = line.to_string();
    while let Some(a) = s.find("<!-- burrow:") {
        match s[a..].find("-->") {
            Some(e) => s.replace_range(a..a + e + 3, ""),
            None => break,
        }
    }
    s.into()
}

/// `[[target|alias]]` → alias, `[[target]]` / `![[target]]` → target.
fn unwiki(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut rest = s;
    while let Some(a) = rest.find("[[") {
        let Some(e) = rest[a + 2..].find("]]") else { break };
        let inner = &rest[a + 2..a + 2 + e];
        let pre = &rest[..a];
        out.push_str(pre.strip_suffix('!').unwrap_or(pre));
        out.push_str(inner.split_once('|').map(|(_, al)| al).unwrap_or(inner));
        rest = &rest[a + 2 + e + 2..];
    }
    out.push_str(rest);
    out
}

/// Cleaned display text of a body line and whether it's a heading.
pub fn clean_line(line: &str) -> (String, bool) {
    let mut t = line.trim();
    let mut quoted = false;
    while let Some(r) = t.strip_prefix('>') {
        t = r.trim_start();
        quoted = true;
    }
    if quoted
        && t.starts_with("[!")
        && let Some(e) = t.find(']')
    {
        t = t[e + 1..].trim_start_matches(['+', '-']).trim_start();
    }
    let hashes = t.bytes().take_while(|&b| b == b'#').count();
    let mut heading = false;
    if (1..=6).contains(&hashes) && t[hashes..].chars().next().is_none_or(|c| c == ' ' || c == '\t') {
        t = t[hashes..].trim();
        heading = !quoted;
    } else {
        let mut listed = false;
        if let Some(r) = t.strip_prefix(['-', '*', '+']).filter(|r| r.is_empty() || r.starts_with([' ', '\t'])) {
            t = r.trim_start();
            listed = true;
        } else {
            let d = t.bytes().take_while(u8::is_ascii_digit).count();
            if (1..=9).contains(&d)
                && let Some(r) = t[d..].strip_prefix(['.', ')']).filter(|r| r.is_empty() || r.starts_with([' ', '\t']))
            {
                t = r.trim_start();
                listed = true;
            }
        }
        if listed {
            let mut it = t.char_indices();
            if let (Some((_, '[')), Some(_), Some((k, ']'))) = (it.next(), it.next(), it.next()) {
                let r = &t[k + 1..];
                if r.is_empty() || r.starts_with([' ', '\t']) {
                    t = r.trim_start();
                }
            }
        }
    }
    (strip_inline(&unwiki(t)), heading)
}

/// `[text](url)` / `![alt](url)` → text.
fn unlink(cs: &[char]) -> Vec<char> {
    let mut out = Vec::with_capacity(cs.len());
    let mut i = 0;
    while i < cs.len() {
        if cs[i] == '[' {
            let close = cs[i + 1..].iter().position(|&c| c == ']' || c == '[').map(|k| i + 1 + k).filter(|&k| cs[k] == ']');
            if let Some(k) = close.filter(|&k| cs.get(k + 1) == Some(&'('))
                && let Some(e) = cs[k + 2..].iter().position(|&c| c == ')').map(|e| k + 2 + e)
            {
                if out.last() == Some(&'!') {
                    out.pop();
                }
                out.extend(&cs[i + 1..k]);
                i = e + 1;
                continue;
            }
        }
        out.push(cs[i]);
        i += 1;
    }
    out
}

/// Remove paired `d` delimiters that wrap text (opener before a non-space,
/// closer after one). With `bounded`, they must not sit inside a word
/// (`snake_case`, `2*3`) or touch another delimiter char.
fn unwrap_delims(cs: &mut Vec<char>, d: &str, bounded: bool) {
    let d: Vec<char> = d.chars().collect();
    let len = d.len();
    let at = |cs: &[char], i: usize| i + len <= cs.len() && cs[i..i + len] == d[..];
    let lone = |cs: &[char], i: usize| !bounded || ((i == 0 || cs[i - 1] != d[0]) && cs.get(i + len) != Some(&d[0]));
    let mut i = 0;
    while i < cs.len() {
        let opens = at(cs, i)
            && lone(cs, i)
            && cs.get(i + len).is_some_and(|c| !c.is_whitespace())
            && (!bounded || i == 0 || !cs[i - 1].is_alphanumeric());
        if opens {
            let closer = (i + len + 1..cs.len()).find(|&j| {
                at(cs, j) && lone(cs, j) && !cs[j - 1].is_whitespace() && (!bounded || cs.get(j + len).is_none_or(|c| !c.is_alphanumeric()))
            });
            if let Some(j) = closer {
                cs.drain(j..j + len);
                cs.drain(i..i + len);
                continue;
            }
        }
        i += 1;
    }
}

/// Strip inline markup for display: code backticks (code content is kept
/// verbatim), links, `**`, `__`, `~~`, `==` and word-wrapping `*` / `_`.
pub fn strip_inline(s: &str) -> String {
    if !s.contains(['`', '*', '_', '~', '=', '[']) {
        return s.to_string();
    }
    let mut out = String::with_capacity(s.len());
    for (k, seg) in s.split('`').enumerate() {
        if k % 2 == 1 {
            out.push_str(seg);
            continue;
        }
        let mut cs = unlink(&seg.chars().collect::<Vec<_>>());
        unwrap_delims(&mut cs, "**", false);
        unwrap_delims(&mut cs, "__", true);
        unwrap_delims(&mut cs, "~~", false);
        unwrap_delims(&mut cs, "==", false);
        unwrap_delims(&mut cs, "*", true);
        unwrap_delims(&mut cs, "_", true);
        out.extend(cs);
    }
    out
}

fn is_tag_char(c: char) -> bool {
    c.is_alphanumeric() || c == '_' || c == '-' || c == '/'
}

/// Inline `#tags` of a (non-code) body line, outside inline code spans.
fn inline_tags(line: &str, out: &mut Vec<String>) {
    let cs: Vec<char> = line.chars().collect();
    let mut i = 0;
    let mut in_code = false;
    while i < cs.len() {
        let c = cs[i];
        if c == '`' {
            in_code = !in_code;
        } else if c == '#' && !in_code && (i == 0 || cs[i - 1].is_whitespace()) {
            let mut j = i + 1;
            while j < cs.len() && is_tag_char(cs[j]) {
                j += 1;
            }
            let tag: String = cs[i + 1..j].iter().collect();
            let tag = tag.trim_end_matches('/');
            if !tag.is_empty() && !tag.chars().all(|c| c.is_ascii_digit() || c == '/') {
                out.push(tag.to_string());
            }
            i = j;
            continue;
        }
        i += 1;
    }
}

fn y_strings(v: &Y, out: &mut Vec<String>) {
    match v {
        Y::Null => {}
        Y::Bool(b) => out.push(b.to_string()),
        Y::Num(n) => out.push(if n.fract() == 0.0 && n.abs() < 1e15 { format!("{}", *n as i64) } else { n.to_string() }),
        Y::Str(s) => out.push(s.clone()),
        Y::List(l) => l.iter().for_each(|x| y_strings(x, out)),
        Y::Map(m) => m.iter().for_each(|(_, x)| y_strings(x, out)),
    }
}

fn parse_props(fm: &str) -> Vec<Prop> {
    let doc = yaml(fm);
    let Y::Map(m) = &doc.v else { return Vec::new() };
    m.iter()
        .map(|(k, v)| {
            let mut vals = Vec::new();
            y_strings(v, &mut vals);
            let line = doc.entries.iter().find(|e| &e.0 == k).map(|e| e.1 as u32 + 2).unwrap_or(1);
            Prop {
                key: k.clone(),
                key_fold: fold(k),
                vfold: vals.iter().map(|s| fold(s)).collect(),
                vals,
                line,
                scalar: !matches!(v, Y::List(_) | Y::Map(_)),
            }
        })
        .collect()
}

/// Parse a note's text (BOM allowed). `mtime` is unix ms.
#[cfg(test)]
pub fn build(text: &str, mtime: u64) -> Doc {
    build_stamped(text, mtime, Stamp::default())
}

fn build_stamped(text: &str, mtime: u64, stamp: Stamp) -> Doc {
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    let fm = crate::props::read_fm(text.as_bytes()).unwrap_or(None);
    let fm_end = fm.as_ref().map(|f| 2 + f.matches('\n').count()).unwrap_or(0);
    let props = fm.as_deref().map(parse_props).unwrap_or_default();

    let mut raw_tags = Vec::new();
    for p in props.iter().filter(|p| p.key_fold == "tags" || p.key_fold == "tag") {
        for v in &p.vals {
            let parts: Vec<&str> = if p.scalar { v.split(|c: char| c == ',' || c.is_whitespace()).collect() } else { vec![v.as_str()] };
            for t in parts {
                let t = t.trim().trim_start_matches('#').trim_end_matches('/');
                if !t.is_empty() {
                    raw_tags.push(t.to_string());
                }
            }
        }
    }

    let mut lines = Vec::new();
    let mut fence: Option<(char, usize)> = None;
    for (n, raw) in text.split('\n').enumerate() {
        let no = n + 1;
        if no <= fm_end {
            continue;
        }
        let raw = raw.strip_suffix('\r').unwrap_or(raw);
        let t = raw.trim_start();
        let fc = t.chars().next().filter(|&c| c == '`' || c == '~');
        let run = fc.map(|c| t.chars().take_while(|&x| x == c).count()).unwrap_or(0);
        let mut code = fence.is_some();
        match fence {
            Some((c, len)) if fc == Some(c) && run >= len && t[run..].trim().is_empty() => fence = None,
            None if run >= 3 => {
                fence = fc.map(|c| (c, run));
                code = true;
            }
            _ => {}
        }
        let raw = strip_markers(raw);
        if raw.trim().is_empty() {
            continue;
        }
        let (text, heading) = if code { (raw.trim().to_string(), false) } else { clean_line(&raw) };
        if !code {
            inline_tags(&raw, &mut raw_tags);
        }
        if text.is_empty() {
            continue;
        }
        let fold_text = fold(&text);
        // Keep the source searchable where cleaning removed or rewrote markup.
        let raw_fold = if !code && raw.contains(['[', '`', '*', '_', '~', '=']) { Some(fold(raw.trim())).filter(|r| *r != fold_text) } else { None };
        lines.push(Line { no: no as u32, text, fold: fold_text, raw_fold, heading });
    }

    let mut tags: Vec<String> = Vec::new();
    let mut tags_fold: Vec<String> = Vec::new();
    for t in raw_tags {
        let f = fold(&t);
        if !tags_fold.contains(&f) {
            tags.push(t);
            tags_fold.push(f);
        }
    }
    let weight = 256
        + lines.iter().map(|l| 64 + l.text.len() + l.fold.len() + l.raw_fold.as_ref().map_or(0, |r| r.len())).sum::<usize>()
        + props.iter().map(|p| 64 + p.vals.iter().map(|v| 2 * v.len()).sum::<usize>()).sum::<usize>();
    Doc { lines, props, tags, tags_fold, mtime, stamp, weight }
}

// ============================================================ cache

/// Parsed notes keyed by absolute path; an entry is reused only while the
/// file's mtime, size and inode are unchanged.
#[derive(Default)]
pub struct Cache {
    inner: Mutex<CacheInner>,
}

#[derive(Default)]
struct CacheInner {
    map: HashMap<PathBuf, Arc<Doc>>,
    bytes: usize,
}

impl Cache {
    pub fn get(&self, abs: &Path) -> Option<Arc<Doc>> {
        let meta = fs::metadata(abs).ok()?;
        if !meta.is_file() || meta.len() > MAX_FILE {
            return None;
        }
        let st = stamp(&meta);
        if let Some(d) = self.inner.lock().unwrap().map.get(abs)
            && d.stamp == st
        {
            return Some(d.clone());
        }
        let bytes = fs::read(abs).ok()?;
        let mtime = (st.mtime_ns / 1_000_000) as u64;
        let doc = Arc::new(build_stamped(&String::from_utf8_lossy(&bytes), mtime, st));
        let mut g = self.inner.lock().unwrap();
        if g.bytes + doc.weight > CACHE_BYTES {
            g.map.clear();
            g.bytes = 0;
        }
        g.bytes += doc.weight;
        if let Some(old) = g.map.insert(abs.to_path_buf(), doc.clone()) {
            g.bytes = g.bytes.saturating_sub(old.weight);
        }
        Some(doc)
    }

    #[cfg(test)]
    pub fn len(&self) -> usize {
        self.inner.lock().unwrap().map.len()
    }

    /// Docs for `files` (unreadable ones dropped), loaded in parallel when many miss.
    pub fn docs(&self, files: Vec<(String, PathBuf)>) -> Vec<(String, Arc<Doc>)> {
        let threads = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(1).clamp(1, 8);
        if files.len() < 64 || threads == 1 {
            return files.into_iter().filter_map(|(p, a)| self.get(&a).map(|d| (p, d))).collect();
        }
        let per = files.len().div_ceil(threads);
        std::thread::scope(|s| {
            let handles: Vec<_> = files
                .chunks(per)
                .map(|c| s.spawn(move || c.iter().filter_map(|(p, a)| self.get(a).map(|d| (p.clone(), d))).collect::<Vec<_>>()))
                .collect();
            handles.into_iter().flat_map(|h| h.join().unwrap_or_default()).collect()
        })
    }
}

// ============================================================ search

#[derive(Serialize, Debug, Clone, PartialEq)]
pub struct Match {
    pub line: u32,
    pub text: String,
    pub ranges: Vec<[u32; 2]>,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Hit {
    pub path: String,
    pub title: String,
    pub score: f64,
    pub title_ranges: Vec<[u32; 2]>,
    pub tags: Vec<String>,
    pub matches: Vec<Match>,
    pub count: usize,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Results {
    pub results: Vec<Hit>,
    pub total: usize,
    pub truncated: bool,
    pub took_ms: u64,
}

fn title_of(path: &str) -> &str {
    let name = basename(path);
    name.strip_suffix(".md").unwrap_or(name)
}

/// Cleaned text trimmed to `SNIPPET` chars around the first match, with UTF-16 ranges.
pub fn snippet(text: &str, terms: &[String]) -> Match {
    let f = fold_map(text);
    let rs = f.ranges(terms);
    let chars: Vec<char> = text.chars().collect();
    let n = chars.len() as u32;
    let (start, end) = if n as usize <= SNIPPET {
        (0, n)
    } else {
        let budget = (SNIPPET - 2) as u32;
        let (a, b) = rs.first().copied().unwrap_or((0, 0));
        let centre = (a + b.min(a + budget)) / 2;
        let start = centre.saturating_sub(budget / 2).min(n - budget);
        (start, start + budget)
    };
    let lead = start > 0;
    let mut out: Vec<char> = Vec::with_capacity(SNIPPET);
    if lead {
        out.push('…');
    }
    out.extend(&chars[start as usize..end as usize]);
    if end < n {
        out.push('…');
    }
    let shift = |i: u32| i - start + lead as u32;
    let clipped: Vec<(u32, u32)> = rs.iter().filter(|r| r.1 > start && r.0 < end).map(|r| (shift(r.0.max(start)), shift(r.1.min(end)))).collect();
    Match { line: 0, text: out.iter().collect(), ranges: to_utf16(&out, &clipped) }
}

fn in_folder(path_fold: &str, folder: &str) -> bool {
    path_fold.len() > folder.len() && path_fold.starts_with(folder) && path_fold.as_bytes()[folder.len()] == b'/'
}

fn has_tag(doc: &Doc, t: &str) -> bool {
    if t.is_empty() {
        return !doc.tags_fold.is_empty();
    }
    doc.tags_fold.iter().any(|x| x == t || (x.len() > t.len() && x.starts_with(t) && x.as_bytes()[t.len()] == b'/'))
}

fn has_prop(doc: &Doc, key: &str, val: &str) -> bool {
    doc.props.iter().any(|p| p.key_fold == key && (val.is_empty() || p.vfold.iter().any(|v| v.contains(val))))
}

fn passes_filters(q: &Query, doc: &Doc, path_fold: &str) -> bool {
    (q.ins.is_empty() || q.ins.iter().any(|f| in_folder(path_fold, f)))
        && !q.not_ins.iter().any(|f| in_folder(path_fold, f))
        && q.tags.iter().all(|t| has_tag(doc, t))
        && !q.not_tags.iter().any(|t| has_tag(doc, t))
        && q.props.iter().all(|(k, v)| has_prop(doc, k, v))
        && !q.not_props.iter().any(|(k, v)| has_prop(doc, k, v))
}

fn in_meta(doc: &Doc, t: &str) -> bool {
    doc.props.iter().any(|p| p.vfold.iter().any(|v| v.contains(t))) || doc.tags_fold.iter().any(|x| x.contains(t))
}

fn anywhere(doc: &Doc, title_fold: &str, path_fold: &str, t: &str) -> bool {
    title_fold.contains(t) || path_fold.contains(t) || in_meta(doc, t) || doc.lines.iter().any(|l| l.has(t))
}

struct Cand {
    path: String,
    doc: Arc<Doc>,
    score: f64,
    lines: Vec<usize>,
}

/// Run `q` over `docs` (client path, parsed note). `now` is unix ms.
pub fn run(docs: Vec<(String, Arc<Doc>)>, q: &Query, limit: usize, now: u64) -> (Vec<Hit>, usize) {
    if q.is_empty() {
        return (Vec::new(), 0);
    }
    let joined = q.joined();
    let mut cands = Vec::new();
    for (path, doc) in docs {
        let title_fold = fold(title_of(&path));
        let path_fold = fold(&path);
        if !passes_filters(q, &doc, &path_fold) {
            continue;
        }
        if q.not_terms.iter().any(|t| anywhere(&doc, &title_fold, &path_fold, t)) {
            continue;
        }
        if !q.terms.iter().all(|t| anywhere(&doc, &title_fold, &path_fold, t)) {
            continue;
        }
        if q.terms.is_empty() {
            cands.push(Cand { path, score: 0.0, lines: Vec::new(), doc });
            continue;
        }
        let lines: Vec<usize> = (0..doc.lines.len()).filter(|&i| q.terms.iter().any(|t| doc.lines[i].has(t))).collect();
        let count = lines.len();
        let title_q: Vec<f64> = q.terms.iter().filter_map(|t| quality(&title_fold, t)).collect();
        let in_title = title_q.len();
        // Lines weigh by how well the words match (whole word > word start > inside).
        let weighted: f64 = lines.iter().map(|&i| doc.lines[i].quality(&q.terms)).sum();
        let tier = if title_fold == joined {
            6.0
        } else if title_fold.starts_with(&joined) {
            5.0
        } else if in_title == q.terms.len() {
            4.0
        } else if lines.iter().any(|&i| doc.lines[i].heading) {
            3.0
        } else if q.terms.iter().any(|t| in_meta(&doc, t)) {
            2.0
        } else if count > 0 {
            1.0
        } else {
            0.0
        };
        let age_days = now.saturating_sub(doc.mtime) as f64 / 86_400_000.0;
        let score = tier * 1000.0
            + (150.0 * (1.0 + weighted).ln()).min(500.0)
            + 300.0 * title_q.iter().sum::<f64>() / q.terms.len() as f64
            + 60.0 * (1.0 - path.chars().count().min(200) as f64 / 200.0)
            + 10.0 * (-age_days / 30.0).exp();
        cands.push(Cand { path, score: (score * 10.0).round() / 10.0, lines, doc });
    }
    if q.terms.is_empty() {
        cands.sort_by(|a, b| b.doc.mtime.cmp(&a.doc.mtime).then_with(|| a.path.cmp(&b.path)));
    } else {
        cands.sort_by(|a, b| b.score.total_cmp(&a.score).then_with(|| a.path.cmp(&b.path)));
    }
    let total = cands.len();
    cands.truncate(limit);
    let hits = cands.into_iter().map(|c| hit(c, &q.terms)).collect();
    (hits, total)
}

fn hit(c: Cand, terms: &[String]) -> Hit {
    let doc = &c.doc;
    let title = title_of(&c.path).to_string();
    let title_chars: Vec<char> = title.chars().collect();
    let title_ranges = to_utf16(&title_chars, &fold_map(&title).ranges(terms));
    // Choose headings first, then the best-matching lines; show headings
    // first and the rest in body order.
    let mut order: Vec<(bool, f64, usize)> = c.lines.iter().map(|&i| (doc.lines[i].heading, doc.lines[i].quality(terms), i)).collect();
    order.sort_by(|a, b| b.0.cmp(&a.0).then(b.1.total_cmp(&a.1)).then(a.2.cmp(&b.2)));
    order.truncate(MAX_MATCHES);
    order.sort_by(|a, b| b.0.cmp(&a.0).then(a.2.cmp(&b.2)));
    let picked: Vec<usize> = order.into_iter().map(|o| o.2).collect();
    let mut matches: Vec<Match> = picked
        .into_iter()
        .map(|i| {
            let l = &doc.lines[i];
            Match { line: l.no, ..snippet(&l.text, terms) }
        })
        .collect();
    // Terms found only in properties get a "key: value" entry.
    let body_only: Vec<&String> = terms.iter().filter(|t| !c.lines.iter().any(|&i| doc.lines[i].has(t))).collect();
    for p in &doc.props {
        if matches.len() >= MAX_MATCHES {
            break;
        }
        if body_only.iter().any(|t| p.vfold.iter().any(|v| v.contains(t.as_str()))) {
            let text = format!("{}: {}", p.key, p.vals.join(", "));
            matches.push(Match { line: p.line, ..snippet(&text, terms) });
        }
    }
    Hit { path: c.path, title, score: c.score, title_ranges, tags: doc.tags.clone(), matches, count: c.lines.len() }
}

// ============================================================ facets

#[derive(Serialize, Debug, PartialEq)]
pub struct TagFacet {
    pub tag: String,
    pub count: usize,
}

#[derive(Serialize, Debug, PartialEq)]
pub struct ValueFacet {
    pub value: String,
    pub count: usize,
}

#[derive(Serialize, Debug, PartialEq)]
pub struct PropFacet {
    pub key: String,
    pub count: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub values: Option<Vec<ValueFacet>>,
}

#[derive(Serialize, Debug, PartialEq)]
pub struct Facets {
    pub tags: Vec<TagFacet>,
    pub props: Vec<PropFacet>,
}

pub fn facets(docs: &[(String, Arc<Doc>)]) -> Facets {
    // Tags: folded identity, first-seen spelling.
    let mut tags: HashMap<&str, (&str, usize)> = HashMap::new();
    // Props: folded key → (display, notes, values (None once over the cap)).
    type Vals<'a> = Option<HashMap<&'a str, usize>>;
    let mut props: HashMap<&str, (&str, usize, Vals)> = HashMap::new();
    for (_, d) in docs {
        for (t, f) in d.tags.iter().zip(&d.tags_fold) {
            tags.entry(f).or_insert((t, 0)).1 += 1;
        }
        let mut seen: Vec<&str> = Vec::new();
        for p in &d.props {
            if seen.contains(&p.key_fold.as_str()) {
                continue;
            }
            seen.push(&p.key_fold);
            let e = props.entry(&p.key_fold).or_insert((&p.key, 0, Some(HashMap::new())));
            e.1 += 1;
            if let Some(vals) = &mut e.2 {
                for v in p.vals.iter().filter(|v| !v.is_empty()) {
                    *vals.entry(v).or_insert(0) += 1;
                }
                if vals.len() > MAX_FACET_VALUES {
                    e.2 = None;
                }
            }
        }
    }
    let mut tags: Vec<TagFacet> = tags.into_values().map(|(t, count)| TagFacet { tag: t.to_string(), count }).collect();
    tags.sort_by(|a, b| b.count.cmp(&a.count).then_with(|| a.tag.to_lowercase().cmp(&b.tag.to_lowercase())));
    tags.truncate(MAX_TAGS);
    let mut props: Vec<PropFacet> = props
        .into_values()
        .map(|(k, count, vals)| {
            let values = vals.map(|m| {
                let mut v: Vec<ValueFacet> = m.into_iter().map(|(value, count)| ValueFacet { value: value.to_string(), count }).collect();
                v.sort_by(|a, b| b.count.cmp(&a.count).then_with(|| a.value.cmp(&b.value)));
                v
            });
            PropFacet { key: k.to_string(), count, values }
        })
        .collect();
    props.sort_by(|a, b| b.count.cmp(&a.count).then_with(|| a.key.to_lowercase().cmp(&b.key.to_lowercase())));
    props.truncate(MAX_PROPS);
    Facets { tags, props }
}

// ============================================================ handlers

/// The `.md` files in `scope` as (client path, absolute path): every root's
/// notes, each under the root it belongs to (a nested root's notes only once).
pub fn scope_files(root: &Path, scope: &Scope) -> ApiResult<Vec<(String, PathBuf)>> {
    let mut files = Vec::new();
    for i in 0..scope.roots.len() {
        files.extend(root_files(root, scope, i, None)?);
    }
    Ok(files)
}

/// The `.md` files of root `i` (only under real folder `under`, if given) as
/// (client path, absolute path), leaving out those of roots nested inside it.
pub fn root_files(root: &Path, scope: &Scope, i: usize, under: Option<&str>) -> ApiResult<Vec<(String, PathBuf)>> {
    let r = &scope.roots[i];
    let start = under.unwrap_or(&r.real);
    let abs = resolve(root, start)?;
    let mut real = Vec::new();
    if r.file {
        if abs.is_file() && notes::is_md(&r.real) {
            real.push((r.real.clone(), abs));
        }
    } else if abs.is_dir() {
        notes::md_files(&abs, start, &mut real);
    }
    Ok(real
        .into_iter()
        .filter(|(p, _)| scope.root_idx(p) == Some(i) && !scope.hidden(p))
        .filter_map(|(p, a)| scope.to_client(&p).map(|c| (c, a)))
        .collect())
}

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

/// Search the notes in `scope`.
pub fn search(st: &AppState, scope: &Scope, q: &str, limit: usize) -> ApiResult<Results> {
    let t0 = Instant::now();
    let query = parse(q);
    if query.is_empty() {
        return Ok(Results { results: Vec::new(), total: 0, truncated: false, took_ms: 0 });
    }
    let docs = st.search_cache.docs(scope_files(&st.root, scope)?);
    let (results, total) = run(docs, &query, limit, now_ms());
    Ok(Results { truncated: total > results.len(), results, total, took_ms: t0.elapsed().as_millis() as u64 })
}

#[derive(Deserialize)]
pub struct SearchQuery {
    #[serde(default)]
    q: String,
    #[serde(default)]
    limit: Option<usize>,
}

pub async fn get_search(State(st): State<Arc<AppState>>, headers: HeaderMap, Q(q): Q<SearchQuery>) -> ApiResult<Json<Results>> {
    let scope = st.scope(&headers)?;
    if q.q.len() > MAX_QUERY {
        return Err(ApiError::bad("query too long"));
    }
    let limit = q.limit.unwrap_or(DEFAULT_LIMIT).clamp(1, MAX_LIMIT);
    Ok(Json(blocking(move || search(&st, &scope, &q.q, limit)).await?))
}

pub async fn get_facets(State(st): State<Arc<AppState>>, headers: HeaderMap) -> ApiResult<Json<Value>> {
    let scope = st.scope(&headers)?;
    let f = blocking(move || {
        let docs = st.search_cache.docs(scope_files(&st.root, &scope)?);
        Ok(facets(&docs))
    })
    .await?;
    Ok(Json(json!(f)))
}

#[cfg(test)]
#[path = "search_tests.rs"]
mod tests;
