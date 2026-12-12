//! `GET /api/base-rows`: the rows of a `.base` view embedded in a page-shared note.
//!
//! A page share may not list the vault's front matter (`/api/props` is 403), but
//! the owner embedded `![[X.base]]` in the shared note, so its visitors may see
//! that view's rows. The view's filters are evaluated here, with a port of the
//! subset of `web/bases.js` they need (same null-safety, case and link rules),
//! and only the front matter lines the view displays are returned. Anything
//! outside the subset is answered with 422 instead of unfiltered rows.

use std::collections::HashSet;
use std::sync::Arc;

use axum::Json;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use serde::Deserialize;
use serde_json::{Value, json};

use crate::AppState;
use crate::api::{blocking, read_note};
use crate::error::{ApiError, ApiResult, Q};
use crate::links::{self, Files, Target};
use crate::notes::{self, basename, resolve};
use crate::props::PropRow;
use crate::shares::Root;

/// Most rows one response carries.
pub const MAX_ROWS: usize = 2000;
/// Largest `.base` file evaluated.
const MAX_BASE: u64 = 1024 * 1024;

type Unsup<T> = Result<T, String>;

// ============================================================ YAML subset (port of bases.js `yaml`)

#[derive(Clone, Debug, PartialEq)]
pub enum Y {
    Null,
    Bool(bool),
    Num(f64),
    Str(String),
    List(Vec<Y>),
    /// Insertion order; a repeated key keeps its first position and the last value.
    Map(Vec<(String, Y)>),
}

impl Y {
    pub fn get(&self, k: &str) -> Option<&Y> {
        match self {
            Y::Map(m) => m.iter().find(|(x, _)| x == k).map(|(_, v)| v),
            _ => None,
        }
    }
    fn is_map(&self) -> bool {
        matches!(self, Y::Map(_))
    }
}

fn map_set(m: &mut Vec<(String, Y)>, k: String, v: Y) {
    if let Some(e) = m.iter_mut().find(|(x, _)| *x == k) {
        e.1 = v;
    } else {
        m.push((k, v));
    }
}

/// JS `String(v)` for YAML values.
fn y_string(v: &Y) -> String {
    match v {
        Y::Null => "null".into(),
        Y::Bool(b) => b.to_string(),
        Y::Num(n) => js_num(*n),
        Y::Str(s) => s.clone(),
        Y::List(l) => l.iter().map(|x| if *x == Y::Null { String::new() } else { y_string(x) }).collect::<Vec<_>>().join(","),
        Y::Map(_) => "[object Object]".into(),
    }
}

fn is_ws(c: char) -> bool {
    c.is_whitespace() || c == '\u{feff}'
}

/// YAML `scalar()`: null, booleans and numbers; anything else is a string.
fn scalar(v: &str) -> Y {
    if v.is_empty() || v == "~" || v.eq_ignore_ascii_case("null") {
        return Y::Null;
    }
    if v.eq_ignore_ascii_case("true") || v.eq_ignore_ascii_case("false") {
        return Y::Bool(v.as_bytes()[0].eq_ignore_ascii_case(&b't'));
    }
    if is_yaml_number(v)
        && let Ok(n) = v.parse::<f64>() {
            return Y::Num(n);
        }
    Y::Str(v.to_string())
}

/// `^[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?$`
fn is_yaml_number(v: &str) -> bool {
    let b = v.as_bytes();
    let mut i = 0;
    if matches!(b.first(), Some(b'-' | b'+')) {
        i += 1;
    }
    let d0 = i;
    while i < b.len() && b[i].is_ascii_digit() {
        i += 1;
    }
    let int_digits = i - d0;
    if int_digits > 0 {
        if i < b.len() && b[i] == b'.' {
            i += 1;
            while i < b.len() && b[i].is_ascii_digit() {
                i += 1;
            }
        }
    } else {
        if i >= b.len() || b[i] != b'.' {
            return false;
        }
        i += 1;
        let f0 = i;
        while i < b.len() && b[i].is_ascii_digit() {
            i += 1;
        }
        if i == f0 {
            return false;
        }
    }
    if i < b.len() && (b[i] == b'e' || b[i] == b'E') {
        i += 1;
        if matches!(b.get(i), Some(b'-' | b'+')) {
            i += 1;
        }
        let e0 = i;
        while i < b.len() && b[i].is_ascii_digit() {
            i += 1;
        }
        if i == e0 {
            return false;
        }
    }
    i == b.len()
}

/// `quoted(s, i, bs)`: the string starting with the quote at `s[i]` and the
/// index after its closing quote. `bs`: backslash escapes are honoured.
fn quoted(s: &[char], i: usize, bs: bool) -> Option<(String, usize)> {
    let q = s[i];
    let mut v = String::new();
    let mut i = i + 1;
    while i < s.len() {
        let c = s[i];
        if c == q {
            if q == '\'' && s.get(i + 1) == Some(&'\'') {
                v.push('\'');
                i += 2;
                continue;
            }
            return Some((v, i + 1));
        }
        if c == '\\' && bs {
            i += 1;
            let e = s.get(i).copied();
            if e == Some('u') {
                let hex: String = s.iter().skip(i + 1).take(4).collect();
                // parseInt stops at the first non-hex digit; NaN gives U+FFFD-ish garbage in JS.
                let digits: String = hex.chars().take_while(|c| c.is_ascii_hexdigit()).collect();
                let code = u32::from_str_radix(&digits, 16).ok().and_then(char::from_u32).unwrap_or('\u{fffd}');
                v.push(code);
                i += 4;
            } else {
                match e {
                    Some('n') => v.push('\n'),
                    Some('t') => v.push('\t'),
                    Some('r') => v.push('\r'),
                    Some('0') => v.push('\0'),
                    Some(c) => v.push(c),
                    None => {}
                }
            }
        } else {
            v.push(c);
        }
        i += 1;
    }
    None
}

fn quoted_str(s: &str, bs: bool) -> Option<(String, usize)> {
    let c: Vec<char> = s.chars().collect();
    quoted(&c, 0, bs).map(|(v, i)| (v, c[..i].iter().map(|c| c.len_utf8()).sum()))
}

/// Inline `[…]` / `{…}` value starting at `s[i]`.
fn flow(s: &[char], mut i: usize) -> Result<(Y, usize), String> {
    fn ws(s: &[char], i: &mut usize) {
        while *i < s.len() && (s[*i] == ' ' || s[*i] == '\t') {
            *i += 1;
        }
    }
    fn val(s: &[char], i: &mut usize) -> Result<Y, String> {
        ws(s, i);
        let c = s.get(*i).copied();
        if c == Some('[') || c == Some('{') {
            let close = if c == Some('[') { ']' } else { '}' };
            let mut list = Vec::new();
            let mut map = Vec::new();
            *i += 1;
            ws(s, i);
            let done = |list: Vec<Y>, map: Vec<(String, Y)>| if close == ']' { Y::List(list) } else { Y::Map(map) };
            if s.get(*i) == Some(&close) {
                *i += 1;
                return Ok(done(list, map));
            }
            loop {
                let k = val(s, i)?;
                ws(s, i);
                if close == '}' {
                    let mut v = Y::Null;
                    if s.get(*i) == Some(&':') {
                        *i += 1;
                        v = val(s, i)?;
                        ws(s, i);
                    }
                    map_set(&mut map, y_string(&k), v);
                } else {
                    list.push(k);
                }
                if s.get(*i) == Some(&',') {
                    *i += 1;
                    ws(s, i);
                    if s.get(*i) == Some(&close) {
                        *i += 1;
                        return Ok(done(list, map));
                    }
                    continue;
                }
                if s.get(*i) == Some(&close) {
                    *i += 1;
                    return Ok(done(list, map));
                }
                return Err(format!("expected \",\" or \"{close}\" in an inline {}", if close == ']' { "list" } else { "map" }));
            }
        }
        if c == Some('"') || c == Some('\'') {
            let (v, j) = quoted(s, *i, c == Some('"')).ok_or("unterminated quoted string")?;
            *i = j;
            return Ok(Y::Str(v));
        }
        let st = *i;
        while *i < s.len() {
            let c = s[*i];
            if matches!(c, ',' | '[' | ']' | '{' | '}') {
                break;
            }
            if c == ':' && !s.get(*i + 1).is_some_and(|n| !is_ws(*n)) {
                break;
            }
            *i += 1;
        }
        let t: String = s[st..*i].iter().collect();
        Ok(scalar(t.trim()))
    }
    let v = val(s, &mut i)?;
    Ok((v, i))
}

fn fold(b: &[String]) -> String {
    let mut a = String::new();
    for (i, l) in b.iter().enumerate() {
        if i == 0 {
            a = l.clone();
        } else if l.is_empty() {
            a.push('\n');
        } else {
            if !b[i - 1].is_empty() {
                a.push(' ');
            }
            a.push_str(l);
        }
    }
    a
}

/// Match `KEY` (bases.js): `"k":`, `'k':` or a plain key, then `[ \t]*:` and
/// either the end or `[ \t]+value`. Returns (key, value text).
fn yaml_key(s: &str) -> Option<(String, Option<String>)> {
    fn tail(t: &str) -> Option<Option<String>> {
        let t = t.trim_start_matches([' ', '\t']);
        let t = t.strip_prefix(':')?;
        if t.is_empty() {
            return Some(None);
        }
        let r = t.trim_start_matches([' ', '\t']);
        if r.len() == t.len() {
            return None;
        }
        Some(Some(r.to_string()))
    }
    let first = s.chars().next()?;
    if first == '"' {
        let b = s.as_bytes();
        let mut i = 1;
        while i < b.len() {
            match b[i] {
                b'\\' => {
                    if i + 1 >= b.len() {
                        return None;
                    }
                    i += 1 + s[i + 1..].chars().next()?.len_utf8();
                }
                b'"' => break,
                _ => i += 1,
            }
        }
        if i >= b.len() {
            return None;
        }
        let val = tail(&s[i + 1..])?;
        let (k, _) = quoted_str(&format!("\"{}\"", &s[1..i]), true)?;
        return Some((k, val));
    }
    if first == '\'' {
        // Greedy `(?:[^']|'')*` with backtracking over the `''` pairs.
        let b = s.as_bytes();
        let mut cands = Vec::new();
        let mut i = 1;
        while i < b.len() {
            if b[i] == b'\'' {
                cands.push(i);
                if b.get(i + 1) == Some(&b'\'') {
                    i += 2;
                    continue;
                }
                break;
            }
            i += 1;
        }
        for &c in cands.iter().rev() {
            if let Some(val) = tail(&s[c + 1..]) {
                return Some((s[1..c].replace("''", "'"), val));
            }
        }
        return None;
    }
    if is_ws(first) || "#'\"[]{},&*!|>%@`".contains(first) {
        return None;
    }
    let mut it = s.char_indices().skip(1).peekable();
    loop {
        let (i, c) = it.next()?;
        if let Some(val) = tail(&s[i..]) {
            return Some((s[..i].to_string(), val));
        }
        if c == ':' && !s[i + 1..].chars().next().is_some_and(|n| !is_ws(n)) {
            return None;
        }
    }
}

struct Rec {
    n: usize,
    ind: usize,
    dash: bool,
    s: String,
}

/// A parsed YAML document: the value, and for a top-level map each key's line span.
pub struct YDoc {
    pub v: Y,
    /// (key, first line, end line exclusive) of the top-level map's entries.
    pub entries: Vec<(String, usize, usize)>,
    /// Problems found (values survive them, as in bases.js); only tests read them.
    #[cfg_attr(not(test), allow(dead_code))]
    pub errors: Vec<String>,
}

struct YP<'a> {
    raw: &'a [String],
    r: Vec<Rec>,
    p: usize,
    last: isize,
    errors: Vec<String>,
}

impl YP<'_> {
    fn take(&mut self) -> usize {
        let i = self.p;
        self.p += 1;
        self.last = self.last.max(self.r[i].n as isize);
        i
    }
    fn err(&mut self, ri: usize, m: &str) {
        let n = self.r[ri].n;
        self.errors.push(format!("Line {}: {m}", n + 1));
    }
    fn skip_line(&mut self) {
        let n = self.r[self.p].n;
        while self.p < self.r.len() && self.r[self.p].n == n {
            self.p += 1;
        }
    }
    fn rest(&mut self, ri: usize, s: &[char], i: usize) {
        let t: String = s[i..].iter().collect();
        if !t.trim().is_empty() && !(t.starts_with(is_ws) && t.trim_start().starts_with('#')) {
            self.err(ri, "unexpected text after value");
        }
    }
    fn is_key(&self, i: usize) -> bool {
        !self.r[i].dash && yaml_key(&self.r[i].s).is_some()
    }

    fn inline(&mut self, ri: usize, s: &str, pind: isize) -> Y {
        let rn = self.r[ri].n;
        if let Some((kind, chomp)) = block_head(s) {
            let mut out: Vec<String> = Vec::new();
            let mut bi: isize = -1;
            for l in &self.raw[rn + 1..] {
                let i = (l.len() - l.trim_start_matches(' ').len()) as isize;
                if l.trim().is_empty() {
                    out.push(String::new());
                    continue;
                }
                if i <= pind || (bi >= 0 && i < bi) {
                    break;
                }
                if bi < 0 {
                    bi = i;
                }
                out.push(l[bi as usize..].to_string());
            }
            let mut k = out.len();
            while k > 0 && out[k - 1].is_empty() {
                k -= 1;
            }
            let body = &out[..k];
            let end = rn + k;
            self.last = self.last.max(end as isize);
            while self.p < self.r.len() && self.r[self.p].n <= end {
                self.p += 1;
            }
            let mut v = if kind == '|' { body.join("\n") } else { fold(body) };
            if chomp == '+' {
                v.push_str(&"\n".repeat(out.len() - k + 1));
            } else if chomp != '-' && !body.is_empty() {
                v.push('\n');
            }
            return Y::Str(v);
        }
        let c: Vec<char> = s.chars().collect();
        if c[0] == '[' || c[0] == '{' {
            return match flow(&c, 0) {
                Ok((v, i)) => {
                    self.rest(ri, &c, i);
                    v
                }
                Err(e) => {
                    self.err(ri, &e);
                    Y::Null
                }
            };
        }
        if c[0] == '"' || c[0] == '\'' {
            return match quoted(&c, 0, c[0] == '"') {
                Some((v, i)) => {
                    self.rest(ri, &c, i);
                    Y::Str(v)
                }
                None => {
                    self.err(ri, "unterminated quoted string");
                    Y::Null
                }
            };
        }
        let mut v = strip_comment(s).trim().to_string();
        while self.p < self.r.len() && self.r[self.p].n > rn && self.r[self.p].ind as isize > pind {
            if self.r[self.p].dash || self.is_key(self.p) {
                self.err(self.p, "unexpected indentation");
                self.skip_line();
                continue;
            }
            let n = self.r[self.p].n;
            v.push(' ');
            v.push_str(self.raw[n].trim());
            while self.p < self.r.len() && self.r[self.p].n == n {
                self.p += 1;
            }
            self.last = self.last.max(n as isize);
        }
        scalar(&v)
    }

    fn node(&mut self, ind: usize, pind: isize) -> (Y, Vec<(String, usize, usize)>) {
        if self.r[self.p].dash {
            return (self.list(ind), Vec::new());
        }
        if self.is_key(self.p) {
            return self.map(ind);
        }
        let ri = self.take();
        let s = self.r[ri].s.clone();
        (self.inline(ri, &s, pind), Vec::new())
    }

    fn map(&mut self, ind: usize) -> (Y, Vec<(String, usize, usize)>) {
        let mut v = Vec::new();
        let mut entries = Vec::new();
        while self.p < self.r.len() && self.r[self.p].ind >= ind {
            let ri = self.p;
            let m = if !self.r[ri].dash && self.r[ri].ind == ind { yaml_key(&self.r[ri].s) } else { None };
            let Some((key, val)) = m else {
                let msg = if self.r[ri].dash {
                    "unexpected list item"
                } else if self.r[ri].ind > ind {
                    "unexpected indentation"
                } else {
                    "expected \"key: value\""
                };
                self.err(ri, msg);
                self.skip_line();
                continue;
            };
            self.take();
            let val = val.unwrap_or_default();
            let val = val.trim();
            let line = self.r[ri].n;
            let mut node = Y::Null;
            if val.is_empty() || val.starts_with('#') {
                if self.p < self.r.len() && (self.r[self.p].ind > ind || (self.r[self.p].ind == ind && self.r[self.p].dash)) {
                    let ci = self.r[self.p].ind;
                    node = self.node(ci, ind as isize).0;
                }
            } else {
                node = self.inline(ri, val, ind as isize);
            }
            let end = (self.last + 1) as usize;
            if v.iter().any(|(k, _): &(String, Y)| *k == key) {
                self.err(ri, &format!("duplicate key \"{key}\""));
            }
            entries.push((key.clone(), line, end));
            map_set(&mut v, key, node);
        }
        (Y::Map(v), entries)
    }

    fn list(&mut self, ind: usize) -> Y {
        let mut v = Vec::new();
        while self.p < self.r.len() && self.r[self.p].dash && self.r[self.p].ind == ind {
            self.take();
            let mut node = Y::Null;
            if self.p < self.r.len() && self.r[self.p].ind > ind {
                let ci = self.r[self.p].ind;
                node = self.node(ci, ind as isize).0;
            }
            v.push(node);
        }
        Y::List(v)
    }
}

/// `^([|>])([+-]?)\d*[ \t]*(#.*)?$`
fn block_head(s: &str) -> Option<(char, char)> {
    let mut c = s.chars().peekable();
    let kind = c.next().filter(|k| *k == '|' || *k == '>')?;
    let chomp = match c.peek() {
        Some('+') | Some('-') => c.next().unwrap(),
        _ => ' ',
    };
    while c.peek().is_some_and(|d| d.is_ascii_digit()) {
        c.next();
    }
    while c.peek().is_some_and(|d| *d == ' ' || *d == '\t') {
        c.next();
    }
    match c.next() {
        None | Some('#') => Some((kind, chomp)),
        _ => None,
    }
}

/// `s.replace(/[ \t]+#.*$/, '')`
fn strip_comment(s: &str) -> &str {
    let b = s.as_bytes();
    for i in 1..b.len() {
        if b[i] == b'#' && (b[i - 1] == b' ' || b[i - 1] == b'\t') {
            let mut j = i - 1;
            while j > 0 && (b[j - 1] == b' ' || b[j - 1] == b'\t') {
                j -= 1;
            }
            return &s[..j];
        }
    }
    s
}

pub fn yaml(text: &str) -> YDoc {
    let raw: Vec<String> = text.split('\n').map(|l| l.strip_suffix('\r').unwrap_or(l).to_string()).collect();
    let mut recs = Vec::new();
    let mut errors = Vec::new();
    for (n, l) in raw.iter().enumerate() {
        let t = l.trim_start_matches(is_ws);
        if t.is_empty() || t.starts_with('#') {
            continue;
        }
        if (l.starts_with("---") || l.starts_with("...")) && l[3..].chars().all(is_ws) {
            continue;
        }
        let mut ind = l.len() - l.trim_start_matches(' ').len();
        let mut s = &l[ind..];
        if s.starts_with('\t') {
            errors.push(format!("Line {}: tabs can't be used for indentation", n + 1));
            s = s.trim_start_matches(is_ws);
        }
        while let Some(r) = s.strip_prefix('-') {
            let after = r.trim_start_matches([' ', '\t']);
            if !(r.is_empty() || after.len() < r.len()) {
                break;
            }
            recs.push(Rec { n, ind, dash: true, s: String::new() });
            ind += s.len() - after.len();
            s = after;
            if s.is_empty() {
                break;
            }
        }
        if !s.is_empty() && !s.starts_with('#') {
            recs.push(Rec { n, ind, dash: false, s: s.to_string() });
        }
    }
    let mut y = YP { raw: &raw, r: recs, p: 0, last: -1, errors };
    let (mut v, mut entries) = (Y::Null, Vec::new());
    if !y.r.is_empty() {
        let ind = y.r[0].ind;
        (v, entries) = y.node(ind, -1);
        while y.p < y.r.len() {
            y.err(y.p, "unexpected content");
            y.skip_line();
        }
    }
    YDoc { v, entries, errors: y.errors }
}

// ============================================================ front matter (port of md.js fmModel / fmParse)

/// One front matter property: key, the typed source kind and its raw lines.
pub(crate) struct FmEnt {
    pub key: String,
    pub kind: FmKind,
    pub lines: String,
}

pub(crate) enum FmKind {
    Empty,
    Scalar(String, bool),
    List(Vec<String>),
}

/// md.js `YKEY`: (key, value) of a flat `key: value` line.
pub(crate) fn fm_key(l: &str) -> Option<(String, String)> {
    let first = l.chars().next()?;
    if is_ws(first) || "#'\"?-[]{},&*!|>%@`".contains(first) {
        return None;
    }
    let tail = |t: &str| -> Option<String> {
        let t = t.trim_start_matches([' ', '\t']).strip_prefix(':')?;
        if t.is_empty() {
            return Some(String::new());
        }
        let r = t.trim_start_matches([' ', '\t']);
        if r.len() == t.len() {
            return None;
        }
        Some(r.trim_end_matches([' ', '\t']).to_string())
    };
    for (i, c) in l.char_indices().skip(1) {
        if let Some(v) = tail(&l[i..]) {
            return Some((l[..i].to_string(), v));
        }
        if c == '\r' || c == '\n' || (c == ':' && matches!(l[i + 1..].chars().next(), None | Some(' ' | '\t'))) {
            return None;
        }
    }
    None
}

/// md.js `yScalar`: (value, plain?) or None outside the subset.
fn y_scalar(v: &str) -> Option<(String, bool)> {
    if v.is_empty() {
        return Some((String::new(), true));
    }
    let c: Vec<char> = v.chars().collect();
    if c[0] == '"' {
        let mut o = String::new();
        let mut i = 1;
        while i < c.len() {
            let ch = c[i];
            if ch == '"' {
                break;
            }
            if ch != '\\' {
                o.push(ch);
                i += 1;
                continue;
            }
            i += 1;
            match c.get(i) {
                Some('\\') => o.push('\\'),
                Some('"') => o.push('"'),
                Some('/') => o.push('/'),
                Some('n') => o.push('\n'),
                Some('t') => o.push('\t'),
                Some('r') => o.push('\r'),
                Some('0') => o.push('\0'),
                Some(' ') => o.push(' '),
                Some('u') if c.len() >= i + 5 && c[i + 1..i + 5].iter().all(|d| d.is_ascii_hexdigit()) => {
                    let h: String = c[i + 1..i + 5].iter().collect();
                    o.push(char::from_u32(u32::from_str_radix(&h, 16).ok()?).unwrap_or('\u{fffd}'));
                    i += 4;
                }
                _ => return None,
            }
            i += 1;
        }
        return (i + 1 == c.len()).then_some((o, false));
    }
    if c[0] == '\'' {
        if c.len() < 2 || c[c.len() - 1] != '\'' {
            return None;
        }
        let inner: String = c[1..c.len() - 1].iter().collect();
        // /^'(?:[^']|'')*'$/
        if inner.replace("''", "").contains('\'') {
            return None;
        }
        return Some((inner.replace("''", "'"), false));
    }
    if "[]{}&*!|>%@`".contains(c[0]) {
        return None;
    }
    if matches!(c[0], '-' | '?' | ':') && matches!(c.get(1), None | Some(' ' | '\t')) {
        return None;
    }
    if v.contains(" #") || v.contains("\t#") || v.contains(": ") || v.contains(":\t") || v.ends_with(':') {
        return None;
    }
    Some((v.to_string(), true))
}

/// md.js `yFlow`: the items of `[a, "b"]`, or None.
fn y_flow(v: &str) -> Option<Vec<String>> {
    let body = v.strip_prefix('[')?.strip_suffix(']')?.trim();
    if body.is_empty() {
        return Some(Vec::new());
    }
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut q: Option<char> = None;
    let mut it = body.chars();
    while let Some(c) = it.next() {
        if let Some(qc) = q {
            cur.push(c);
            if qc == '"' && c == '\\' {
                if let Some(n) = it.next() {
                    cur.push(n);
                }
            } else if c == qc {
                q = None;
            }
            continue;
        }
        if c == '"' || c == '\'' {
            q = Some(c);
            cur.push(c);
        } else if c == ',' {
            out.push(cur.trim().to_string());
            cur.clear();
        } else {
            cur.push(c);
        }
    }
    if q.is_some() {
        return None;
    }
    out.push(cur.trim().to_string());
    out.iter().map(|x| y_scalar(x).filter(|(v, _)| !v.is_empty()).map(|(v, _)| v)).collect()
}

/// md.js `fmModel`: the flat entries, or None when the front matter is outside its subset.
pub(crate) fn fm_model(fm: &str) -> Option<Vec<FmEnt>> {
    let mut ents: Vec<FmEnt> = Vec::new();
    let mut cur: Option<usize> = None;
    let mut block_ind: Option<String> = None;
    for raw in fm.split_inclusive('\n') {
        let l = raw.strip_suffix('\n').unwrap_or(raw);
        let l = l.strip_suffix('\r').unwrap_or(l);
        if l.trim().is_empty() || l.trim_start_matches([' ', '\t']).starts_with('#') {
            cur = None;
            continue;
        }
        let item = {
            let t = l.trim_start_matches([' ', '\t']);
            t.strip_prefix('-').and_then(|r| {
                let ind = &l[..l.len() - t.len()];
                if r.is_empty() || r.starts_with([' ', '\t']) { Some((ind.to_string(), r.trim_matches([' ', '\t']).to_string())) } else { None }
            })
        };
        if let (Some((ind, val)), Some(ci)) = (&item, cur) {
            let e = &mut ents[ci];
            let ok_kind = matches!(e.kind, FmKind::Empty) || (matches!(e.kind, FmKind::List(_)) && block_ind.is_some());
            if ok_kind {
                if ind.contains('\t') || (matches!(e.kind, FmKind::List(_)) && block_ind.as_deref() != Some(ind)) {
                    return None;
                }
                let (v, _) = y_scalar(val)?;
                if matches!(e.kind, FmKind::Empty) {
                    e.kind = FmKind::List(Vec::new());
                    block_ind = Some(ind.clone());
                }
                if let FmKind::List(items) = &mut e.kind {
                    items.push(v);
                }
                e.lines.push_str(raw);
                continue;
            }
        }
        let (key, v) = fm_key(l)?;
        if ents.iter().any(|e| e.key == key) {
            return None;
        }
        let kind = if v.is_empty() {
            FmKind::Empty
        } else if v.starts_with('[') {
            FmKind::List(y_flow(&v)?)
        } else {
            let (s, plain) = y_scalar(&v)?;
            FmKind::Scalar(s, plain)
        };
        block_ind = None;
        ents.push(FmEnt { key, kind, lines: raw.to_string() });
        cur = Some(ents.len() - 1);
    }
    Some(ents)
}

// ============================================================ values

#[derive(Clone, Copy, Debug, PartialEq)]
enum D {
    /// Local wall-clock time as naive ms since 1970-01-01T00:00 (no zone), date-only flag.
    Local(i64, bool),
    /// An absolute instant (unix ms).
    Abs(i64),
}

#[derive(Clone, Debug)]
struct Link {
    target: String,
    display: Option<String>,
    from: Option<String>,
    path: Option<String>,
}

impl Link {
    fn new(t: &str, display: Option<String>, from: Option<String>) -> Self {
        let mut t = t.trim();
        let inner = t.strip_prefix('!').unwrap_or(t);
        if let Some(x) = inner.strip_prefix("[[").and_then(|x| x.strip_suffix("]]"))
            && !x.contains(']') {
                t = x;
            }
        let mut parts = t.split('|');
        let a = parts.next().unwrap_or("").trim().to_string();
        let alias = parts.next().map(|x| x.trim().to_string());
        Link { target: a, display: display.or(alias), from, path: None }
    }
    fn text(&self) -> String {
        if let Some(d) = self.display.as_deref().filter(|d| !d.is_empty()) {
            return d.to_string();
        }
        let p = self.target.split('#').next().unwrap_or("");
        let last = p.rsplit('/').next().unwrap_or("");
        let b = strip_md_ci(last);
        if b.is_empty() { self.target.clone() } else { b.to_string() }
    }
}

fn strip_md_ci(s: &str) -> &str {
    if s.len() >= 3 && s.is_char_boundary(s.len() - 3) && s[s.len() - 3..].eq_ignore_ascii_case(".md") { &s[..s.len() - 3] } else { s }
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum NsKind {
    Note,
    File,
    This,
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum Who {
    Cur,
    This,
}

#[derive(Clone, Debug)]
enum V {
    Null,
    Bool(bool),
    Num(f64),
    Str(String),
    List(Vec<V>),
    Link(Box<Link>),
    Date(D),
    Obj(Vec<(String, V)>),
    Ns(NsKind, Who),
}

/// A note as the engine sees it (`toNotes`).
pub struct Note {
    pub path: String,
    props: Vec<(String, V)>,
    size: u64,
    mtime: u64,
    ctime: u64,
    /// Each top-level key's verbatim lines (key line plus list items).
    lines: Vec<(String, String)>,
    has_fm: bool,
}

// ---------- dates

fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let mp = (m + 9) % 12;
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146097 + doe - 719468
}

fn civil_from_days(z: i64) -> (i64, i64, i64) {
    let z = z + 719468;
    let era = z.div_euclid(146097);
    let doe = z - era * 146097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    (if m <= 2 { y + 1 } else { y }, m, d)
}

/// `DATE_RE` parts: y, mo, d, time (h, mi, s, frac digits), zone.
struct DateParts<'a> {
    y: i64,
    mo: i64,
    d: i64,
    time: Option<(i64, i64, i64, &'a str)>,
    zone: Option<&'a str>,
}

fn date_re(s: &str) -> Option<DateParts<'_>> {
    let b = s.as_bytes();
    let num = |a: usize, n: usize| -> Option<i64> {
        let t = s.get(a..a + n)?;
        t.bytes().all(|c| c.is_ascii_digit()).then(|| t.parse().ok())?
    };
    if b.len() < 10 || b[4] != b'-' || b[7] != b'-' {
        return None;
    }
    let (y, mo, d) = (num(0, 4)?, num(5, 2)?, num(8, 2)?);
    if b.len() == 10 {
        return Some(DateParts { y, mo, d, time: None, zone: None });
    }
    if !(b[10] == b'T' || b[10] == b' ') || b.len() < 16 || b[13] != b':' {
        return None;
    }
    let (h, mi) = (num(11, 2)?, num(14, 2)?);
    let mut i = 16;
    let mut sec = 0;
    let mut frac = "";
    if b.get(i) == Some(&b':') {
        sec = num(i + 1, 2)?;
        i += 3;
        if b.get(i) == Some(&b'.') {
            let st = i + 1;
            let mut j = st;
            while j < b.len() && b[j].is_ascii_digit() {
                j += 1;
            }
            if j == st {
                return None;
            }
            frac = &s[st..j];
            i = j;
        }
    }
    let rest = &s[i..];
    let zone = if rest.is_empty() {
        None
    } else if rest == "Z" {
        Some(rest)
    } else {
        let r = rest.as_bytes();
        let ok = (r[0] == b'+' || r[0] == b'-')
            && ((r.len() == 6 && r[3] == b':' && [1, 2, 4, 5].iter().all(|&k| r[k].is_ascii_digit()))
                || (r.len() == 5 && r[1..].iter().all(|c| c.is_ascii_digit())));
        if !ok {
            return None;
        }
        Some(rest)
    };
    Some(DateParts { y, mo, d, time: Some((h, mi, sec, frac)), zone })
}

/// bases.js `parseDate`: Ok(None) where JS gives null, Err where V8's result
/// can't be predicted portably (its legacy `Date.parse` fallback).
fn parse_date(s: &str) -> Unsup<Option<D>> {
    let t = s.trim();
    let Some(p) = date_re(t) else {
        if !t.bytes().any(|c| c.is_ascii_digit()) {
            return Ok(None);
        }
        return Err(format!("date parsing of {t:?}"));
    };
    let (h, mi, sec, frac) = p.time.unwrap_or((0, 0, 0, ""));
    if let Some(z) = p.zone {
        // Date.parse of an ISO string with a zone: an absolute instant.
        if !(1..=12).contains(&p.mo) || !(1..=31).contains(&p.d) || h > 23 || mi > 59 || sec > 59 {
            return Err(format!("date {t:?}"));
        }
        let ms: i64 = if frac.is_empty() { 0 } else { format!("{:0<3}", &frac[..frac.len().min(3)]).parse().unwrap_or(0) };
        let off = if z == "Z" {
            0
        } else {
            let digits: String = z[1..].chars().filter(|c| c.is_ascii_digit()).collect();
            let (oh, om): (i64, i64) = (digits[..2].parse().unwrap_or(0), digits[2..].parse().unwrap_or(0));
            let o = (oh * 60 + om) * 60_000;
            if z.starts_with('-') { -o } else { o }
        };
        let days = days_from_civil(p.y, p.mo, 1) + p.d - 1;
        return Ok(Some(D::Abs(days * 86_400_000 + h * 3_600_000 + mi * 60_000 + sec * 1000 + ms - off)));
    }
    // new Date(y, mo - 1, d, h, mi, s, ms): fields overflow into the next unit.
    let y = if (0..100).contains(&p.y) { p.y + 1900 } else { p.y };
    let total = y * 12 + p.mo - 1;
    let (yy, mm) = (total.div_euclid(12), total.rem_euclid(12) + 1);
    let ms = if frac.is_empty() { 0 } else { (format!("0.{frac}").parse::<f64>().unwrap_or(0.0) * 1000.0 + 0.5).floor() as i64 };
    let days = days_from_civil(yy, mm, 1) + p.d - 1;
    Ok(Some(D::Local(days * 86_400_000 + h * 3_600_000 + mi * 60_000 + sec * 1000 + ms, p.time.is_none())))
}

fn is_date_re(s: &str) -> bool {
    date_re(s).is_some()
}

// ---------- JS conversions

/// JS `Number.prototype.toString()`.
pub(crate) fn js_num(x: f64) -> String {
    if x.is_nan() {
        return "NaN".into();
    }
    if x.is_infinite() {
        return if x > 0.0 { "Infinity".into() } else { "-Infinity".into() };
    }
    if x == 0.0 {
        return "0".into();
    }
    let sign = if x < 0.0 { "-" } else { "" };
    let e = format!("{:e}", x.abs());
    let (mant, exp) = e.split_once('e').unwrap();
    let digits: String = mant.chars().filter(|c| *c != '.').collect();
    let k = digits.len() as i64;
    let n = exp.parse::<i64>().unwrap() + 1;
    let body = if k <= n && n <= 21 {
        format!("{digits}{}", "0".repeat((n - k) as usize))
    } else if 0 < n && n <= 21 {
        format!("{}.{}", &digits[..n as usize], &digits[n as usize..])
    } else if -6 < n && n <= 0 {
        format!("0.{}{digits}", "0".repeat((-n) as usize))
    } else {
        let e = n - 1;
        let es = if e >= 0 { format!("+{e}") } else { e.to_string() };
        if k == 1 { format!("{digits}e{es}") } else { format!("{}.{}e{es}", &digits[..1], &digits[1..]) }
    };
    format!("{sign}{body}")
}

/// JS `Number(string)`; None for NaN.
fn js_to_number(s: &str) -> Option<f64> {
    let t = s.trim_matches(is_ws);
    if t.is_empty() {
        return Some(0.0);
    }
    for (p, r) in [("0x", 16), ("0X", 16), ("0o", 8), ("0O", 8), ("0b", 2), ("0B", 2)] {
        if let Some(d) = t.strip_prefix(p) {
            return (!d.is_empty() && d.chars().all(|c| c.is_digit(r))).then(|| d.chars().fold(0.0, |a, c| a * r as f64 + c.to_digit(r).unwrap() as f64));
        }
    }
    match t {
        "Infinity" | "+Infinity" => return Some(f64::INFINITY),
        "-Infinity" => return Some(f64::NEG_INFINITY),
        _ => {}
    }
    if !t.bytes().all(|c| c.is_ascii_digit() || matches!(c, b'+' | b'-' | b'.' | b'e' | b'E')) {
        return None;
    }
    t.parse::<f64>().ok()
}

fn fmt_local(ms: i64, date_only: bool) -> String {
    let days = ms.div_euclid(86_400_000);
    let rem = ms.rem_euclid(86_400_000);
    let (y, m, d) = civil_from_days(days);
    if date_only {
        format!("{y}-{m:02}-{d:02}")
    } else {
        format!("{y}-{m:02}-{d:02} {:02}:{:02}", rem / 3_600_000, rem / 60_000 % 60)
    }
}

fn is_empty(v: &V) -> bool {
    match v {
        V::Null => true,
        V::Str(s) => s.is_empty(),
        V::List(l) => l.is_empty(),
        V::Obj(o) => o.is_empty(),
        _ => false,
    }
}

fn truthy(v: &V) -> bool {
    match v {
        V::Null => false,
        V::List(l) => !l.is_empty(),
        V::Num(n) => *n != 0.0 && !n.is_nan(),
        V::Str(s) => !s.is_empty(),
        V::Bool(b) => *b,
        _ => true,
    }
}

/// bases.js `str()` = `formatValue(v).text`.
fn str_of(v: &V) -> Unsup<String> {
    if is_empty(v) {
        return Ok(String::new());
    }
    Ok(match v {
        V::Bool(b) => b.to_string(),
        V::Num(n) => {
            if n.is_finite() {
                js_num((n * 1e6 + 0.5).floor() / 1e6)
            } else {
                js_num(*n)
            }
        }
        V::Date(D::Local(ms, d)) => fmt_local(*ms, *d),
        V::Date(D::Abs(_)) => return Err("displaying an absolute date (time zone dependent)".into()),
        V::Link(l) => l.text(),
        V::List(l) => {
            let mut out = Vec::new();
            for x in l {
                if !is_empty(x) {
                    let s = str_of(x)?;
                    // formatValue drops items whose kind is "empty" (only is_empty ones).
                    out.push(s);
                }
            }
            out.join(", ")
        }
        V::Str(s) => s.clone(),
        V::Obj(_) | V::Ns(..) => return Err("text of an object".into()),
        V::Null => String::new(),
    })
}

/// JS `String(v)`.
fn js_string(v: &V) -> Unsup<String> {
    Ok(match v {
        V::Null => "null".into(),
        V::Bool(b) => b.to_string(),
        V::Num(n) => js_num(*n),
        V::Str(s) => s.clone(),
        V::Link(l) => l.text(),
        V::List(l) => l.iter().map(|x| if matches!(x, V::Null) { Ok(String::new()) } else { js_string(x) }).collect::<Unsup<Vec<_>>>()?.join(","),
        V::Date(_) => return Err("String() of a date".into()),
        V::Obj(_) | V::Ns(..) => "[object Object]".into(),
    })
}

fn utf16_at(s: &str, i: f64) -> V {
    let u: Vec<u16> = s.encode_utf16().collect();
    let i = i.trunc() as i64;
    let k = if i < 0 { u.len() as i64 + i } else { i };
    if k < 0 || k >= u.len() as i64 {
        return V::Null;
    }
    V::Str(String::from_utf16_lossy(&u[k as usize..k as usize + 1]))
}

// ---------- typing front matter (`toNotes`)

pub(crate) fn wiki_only(v: &str) -> bool {
    // ^\[\[[^[\]\n]+\]\]$
    v.strip_prefix("[[").and_then(|x| x.strip_suffix("]]")).is_some_and(|x| !x.is_empty() && !x.contains(['[', ']', '\n']))
}

fn date_or_str(v: &str) -> V {
    match parse_date(v) {
        Ok(Some(d)) => V::Date(d),
        _ => V::Str(v.to_string()),
    }
}

/// md.js `propType` + bases.js `toNotes` typing for a flat entry.
fn type_ent(e: &FmEnt, path: &str) -> V {
    let link = |s: &str| V::Link(Box::new(Link::new(s, None, Some(path.to_string()))));
    match &e.kind {
        FmKind::Empty => V::Null,
        FmKind::List(items) => V::List(items.iter().map(|x| if wiki_only(x) { link(x) } else { V::Str(x.clone()) }).collect()),
        FmKind::Scalar(v, plain) => {
            if wiki_only(v) {
                return link(v);
            }
            if *plain {
                if v.eq_ignore_ascii_case("true") || v.eq_ignore_ascii_case("false") {
                    return V::Bool(v.eq_ignore_ascii_case("true"));
                }
                if is_md_date(v) {
                    return date_or_str(v);
                }
                if is_md_number(v) {
                    return V::Num(v.parse().unwrap_or(f64::NAN));
                }
            }
            V::Str(v.clone())
        }
    }
}

/// md.js `DATE` / `DATETIME`.
fn is_md_date(v: &str) -> bool {
    // Same shapes as bases.js DATE_RE.
    date_re(v).is_some()
}

/// `^[-+]?\d+(\.\d+)?$`
fn is_md_number(v: &str) -> bool {
    let t = v.strip_prefix(['-', '+']).unwrap_or(v);
    let (a, b) = t.split_once('.').map_or((t, None), |(a, b)| (a, Some(b)));
    !a.is_empty() && a.bytes().all(|c| c.is_ascii_digit()) && b.is_none_or(|b| !b.is_empty() && b.bytes().all(|c| c.is_ascii_digit()))
}

/// bases.js `retype` for the YAML fallback.
fn retype(y: &Y, path: &str) -> V {
    match y {
        Y::List(l) => V::List(l.iter().map(|x| retype(x, path)).collect()),
        Y::Str(s) if wiki_only(s) => V::Link(Box::new(Link::new(s, None, Some(path.to_string())))),
        Y::Str(s) if is_date_re(s) => date_or_str(s),
        _ => y_to_v(y),
    }
}

fn y_to_v(y: &Y) -> V {
    match y {
        Y::Null => V::Null,
        Y::Bool(b) => V::Bool(*b),
        Y::Num(n) => V::Num(*n),
        Y::Str(s) => V::Str(s.clone()),
        Y::List(l) => V::List(l.iter().map(y_to_v).collect()),
        Y::Map(m) => V::Obj(m.iter().map(|(k, v)| (k.clone(), y_to_v(v))).collect()),
    }
}

pub fn to_note(r: PropRow) -> Note {
    let mut props = Vec::new();
    let mut lines = Vec::new();
    let has_fm = r.fm.is_some();
    if let Some(fm) = &r.fm {
        if let Some(ents) = fm_model(fm) {
            for e in &ents {
                props.push((e.key.clone(), type_ent(e, &r.path)));
                lines.push((e.key.clone(), e.lines.clone()));
            }
        } else {
            let doc = yaml(fm);
            if let Y::Map(m) = &doc.v {
                for (k, v) in m {
                    props.push((k.clone(), retype(v, &r.path)));
                }
                let raw: Vec<&str> = fm.split_inclusive('\n').collect();
                for (k, a, z) in &doc.entries {
                    let text: String = raw[(*a).min(raw.len())..(*z).min(raw.len())].concat();
                    match lines.iter_mut().find(|(x, _): &&mut (String, String)| x == k) {
                        Some(e) => e.1.push_str(&text),
                        None => lines.push((k.clone(), text)),
                    }
                }
            }
        }
    }
    Note { path: r.path, props, size: r.size, mtime: r.mtime, ctime: r.ctime, lines, has_fm }
}

// ============================================================ expressions

#[derive(Clone, Debug)]
enum E {
    Lit(V),
    Arr(Vec<E>),
    Id(String),
    Un(char, Box<E>),
    Mem(Box<E>, String),
    Idx(Box<E>, Box<E>),
    Call(Box<E>, Vec<E>),
    Bin(&'static str, Box<E>, Box<E>),
}

#[derive(Debug, PartialEq)]
enum Tok {
    Num(f64),
    Str(String),
    Id(String),
    Op(&'static str),
    End,
}

const OPS: [&str; 20] = ["==", "!=", ">=", "<=", "&&", "||", ">", "<", "!", "+", "-", "*", "/", "%", "(", ")", "[", "]", ",", "."];

fn bp(op: &str) -> u8 {
    match op {
        "||" => 1,
        "&&" => 2,
        "==" | "!=" => 3,
        "<" | ">" | "<=" | ">=" => 4,
        "+" | "-" => 5,
        "*" | "/" | "%" => 6,
        _ => 0,
    }
}

/// `^(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?` at the start of `s`: its byte length.
fn lex_num(s: &str) -> Option<usize> {
    let b = s.as_bytes();
    let mut i = 0;
    while i < b.len() && b[i].is_ascii_digit() {
        i += 1;
    }
    if i > 0 {
        if b.get(i) == Some(&b'.') {
            i += 1;
            while i < b.len() && b[i].is_ascii_digit() {
                i += 1;
            }
        }
    } else {
        if b.first() != Some(&b'.') {
            return None;
        }
        i = 1;
        while i < b.len() && b[i].is_ascii_digit() {
            i += 1;
        }
        if i == 1 {
            return None;
        }
    }
    if matches!(b.get(i), Some(b'e' | b'E')) {
        let mut j = i + 1;
        if matches!(b.get(j), Some(b'-' | b'+')) {
            j += 1;
        }
        let d = j;
        while j < b.len() && b[j].is_ascii_digit() {
            j += 1;
        }
        if j > d {
            i = j;
        }
    }
    Some(i)
}

fn lex(src: &str) -> Result<Vec<Tok>, String> {
    let mut t: Vec<Tok> = Vec::new();
    let chars: Vec<char> = src.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];
        if is_ws(c) {
            i += 1;
            continue;
        }
        let rest: String = chars[i..].iter().collect();
        let after_value = match t.last() {
            Some(Tok::Id(_)) => true,
            Some(Tok::Op(o)) => *o == ")" || *o == "]",
            // bases.js tests `/id|\)|\]/` on kind + value: "str…" can match too.
            Some(Tok::Str(s)) => s.contains("id") || s.contains(')') || s.contains(']'),
            _ => false,
        };
        if let Some(n) = lex_num(&rest).filter(|_| !(c == '.' && after_value)) {
            t.push(Tok::Num(rest[..n].parse().unwrap_or(f64::NAN)));
            i += rest[..n].chars().count();
            continue;
        }
        if c == '"' || c == '\'' {
            let (v, j) = quoted(&chars, i, true).ok_or_else(|| format!("Unterminated string starting at position {}", i + 1))?;
            t.push(Tok::Str(v));
            i = j;
            continue;
        }
        if c.is_alphabetic() || c == '_' || c == '$' {
            let mut j = i + 1;
            while j < chars.len() && (chars[j].is_alphanumeric() || chars[j] == '_' || chars[j] == '$') {
                j += 1;
            }
            t.push(Tok::Id(chars[i..j].iter().collect()));
            i = j;
            continue;
        }
        let Some(op) = OPS.iter().find(|o| rest.starts_with(**o)) else {
            return Err(format!("Unexpected character {c:?} at position {}", i + 1));
        };
        t.push(Tok::Op(op));
        i += op.len();
    }
    t.push(Tok::End);
    Ok(t)
}

struct Parser {
    t: Vec<Tok>,
    p: usize,
}

impl Parser {
    fn is(&self, v: &str) -> bool {
        matches!(&self.t[self.p], Tok::Op(o) if *o == v)
    }
    fn expect(&mut self, v: &str) -> Result<(), String> {
        if self.is(v) {
            self.p += 1;
            Ok(())
        } else {
            Err(format!("Expected \"{v}\""))
        }
    }
    fn args(&mut self, close: &str) -> Result<Vec<E>, String> {
        let mut a = Vec::new();
        while !self.is(close) {
            a.push(self.expr(0)?);
            if !self.is(",") {
                break;
            }
            self.p += 1;
        }
        self.expect(close)?;
        Ok(a)
    }
    fn prefix(&mut self) -> Result<E, String> {
        let i = self.p;
        self.p += 1;
        match &self.t[i] {
            Tok::Num(n) => Ok(E::Lit(V::Num(*n))),
            Tok::Str(s) => Ok(E::Lit(V::Str(s.clone()))),
            Tok::Id(s) => Ok(match s.as_str() {
                "true" => E::Lit(V::Bool(true)),
                "false" => E::Lit(V::Bool(false)),
                "null" => E::Lit(V::Null),
                _ => E::Id(s.clone()),
            }),
            Tok::Op("(") => {
                let e = self.expr(0)?;
                self.expect(")")?;
                Ok(e)
            }
            Tok::Op("[") => Ok(E::Arr(self.args("]")?)),
            Tok::Op(o @ ("!" | "-")) => {
                let c = if *o == "!" { '!' } else { '-' };
                Ok(E::Un(c, Box::new(self.expr(7)?)))
            }
            _ => Err("Unexpected token".into()),
        }
    }
    fn expr(&mut self, min: u8) -> Result<E, String> {
        let mut left = self.prefix()?;
        loop {
            let op = match &self.t[self.p] {
                Tok::End => break,
                Tok::Op(o) => *o,
                _ => return Err("Unexpected token; expected an operator".into()),
            };
            if op == "." {
                self.p += 1;
                let Tok::Id(name) = &self.t[self.p] else { return Err("Expected a name after \".\"".into()) };
                let name = name.clone();
                self.p += 1;
                left = E::Mem(Box::new(left), name);
                continue;
            }
            if op == "[" {
                self.p += 1;
                let i = self.expr(0)?;
                self.expect("]")?;
                left = E::Idx(Box::new(left), Box::new(i));
                continue;
            }
            if op == "(" {
                self.p += 1;
                left = E::Call(Box::new(left), self.args(")")?);
                continue;
            }
            let b = bp(op);
            if b == 0 || b <= min {
                break;
            }
            self.p += 1;
            left = E::Bin(op, Box::new(left), Box::new(self.expr(b)?));
        }
        Ok(left)
    }
}

fn parse_expr(src: &str) -> Result<E, String> {
    let mut p = Parser { t: lex(src)?, p: 0 };
    let e = p.expr(0)?;
    if p.t[p.p] != Tok::End {
        return Err("Unexpected token".into());
    }
    Ok(e)
}

const FUNCS: [&str; 4] = ["link", "if", "list", "number"];
const METHODS: [&str; 20] = [
    "isEmpty", "toString", "inFolder", "hasTag", "hasLink", "hasProperty", "asLink", "contains", "containsAll", "containsAny", "join", "unique", "startsWith",
    "endsWith", "lower", "upper", "trim", "split", "replace", "round",
];

/// Reject what the server doesn't evaluate (before touching any note).
fn check(e: &E) -> Unsup<()> {
    match e {
        E::Lit(_) => Ok(()),
        E::Id(n) if n == "formula" => Err("formulas in filters".into()),
        E::Id(_) => Ok(()),
        E::Arr(a) => a.iter().try_for_each(check),
        E::Un(_, a) => check(a),
        E::Mem(o, _) => check(o),
        E::Idx(o, i) => check(o).and(check(i)),
        E::Bin(_, a, b) => check(a).and(check(b)),
        E::Call(f, args) => {
            match &**f {
                E::Id(n) if !FUNCS.contains(&n.as_str()) => return Err(format!("function {n}()")),
                E::Mem(o, m) => {
                    if !METHODS.contains(&m.as_str()) {
                        return Err(format!("method .{m}()"));
                    }
                    check(o)?;
                }
                other => check(other)?,
            }
            args.iter().try_for_each(check)
        }
    }
}

// ---------- evaluation

struct Cx<'a> {
    cur: &'a Note,
    this: &'a Note,
    files: &'a Files,
    base_path: &'a str,
}

impl Cx<'_> {
    fn note(&self, w: Who) -> &Note {
        match w {
            Who::Cur => self.cur,
            Who::This => self.this,
        }
    }
}

fn prop(note: &Note, k: &str) -> V {
    if let Some((_, v)) = note.props.iter().find(|(x, _)| x == k) {
        return v.clone();
    }
    let lk = k.to_lowercase();
    note.props.iter().find(|(x, _)| x.to_lowercase() == lk).map(|(_, v)| v.clone()).unwrap_or(V::Null)
}

fn own_prop(note: &Note, k: &str) -> bool {
    note.props.iter().any(|(x, _)| x == k)
}

fn file_tags(note: &Note) -> Unsup<Vec<String>> {
    let mut t = prop(note, "tags");
    if matches!(t, V::Null) {
        t = prop(note, "tag");
    }
    let items: Vec<String> = match &t {
        V::List(l) => l.iter().map(js_string).collect::<Unsup<_>>()?,
        V::Null => Vec::new(),
        other => js_string(other)?.split(|c: char| is_ws(c) || c == ',').map(str::to_string).collect(),
    };
    Ok(items.into_iter().map(|x| x.strip_prefix('#').map(str::to_string).unwrap_or(x)).filter(|x| !x.is_empty()).collect())
}

fn file_links(note: &Note) -> Vec<Link> {
    let mut out = Vec::new();
    for (_, v) in &note.props {
        match v {
            V::Link(l) => out.push((**l).clone()),
            V::List(l) => out.extend(l.iter().filter_map(|x| if let V::Link(l) = x { Some((**l).clone()) } else { None })),
            _ => {}
        }
    }
    out
}

fn split_name(path: &str) -> (&str, &str, &str) {
    let name = basename(path);
    match name.rfind('.') {
        Some(d) if d > 0 => (name, &name[..d], &name[d + 1..]),
        _ => (name, name, ""),
    }
}

fn file_field(note: &Note, k: &str, who: Who) -> Unsup<V> {
    let (name, base, ext) = split_name(&note.path);
    Ok(match k {
        "tags" => V::List(file_tags(note)?.into_iter().map(V::Str).collect()),
        "links" => V::List(file_links(note).into_iter().map(|l| V::Link(Box::new(l))).collect()),
        "properties" => V::Obj(note.props.clone()),
        "file" => V::Ns(NsKind::File, who),
        "name" => V::Str(name.into()),
        "basename" => V::Str(base.into()),
        "ext" => V::Str(ext.into()),
        "path" => V::Str(note.path.clone()),
        "folder" => V::Str(note.path.rfind('/').map_or("", |i| &note.path[..i]).into()),
        "size" => V::Num(note.size as f64),
        "ctime" => V::Date(D::Abs(note.ctime as i64)),
        "mtime" => V::Date(D::Abs(note.mtime as i64)),
        _ => V::Null,
    })
}

fn link_path(l: &Link, cx: &Cx) -> Option<String> {
    if let Some(p) = &l.path {
        return Some(p.clone());
    }
    let t = l.target.split('#').next().unwrap_or("");
    cx.files.resolve_wiki(t, l.from.as_deref().unwrap_or("")).map(str::to_string)
}

fn link_key(l: &Link, cx: &Cx) -> String {
    match link_path(l, cx) {
        Some(p) => format!("p:{p}"),
        None => {
            let t = l.target.split('#').next().unwrap_or("").trim().to_lowercase();
            let last = t.rsplit('/').next().unwrap_or("");
            format!("t:{}", last.strip_suffix(".md").unwrap_or(last))
        }
    }
}

fn to_link(v: &V, cx: &Cx, from: Option<&str>) -> Unsup<Link> {
    if let V::Link(l) = v {
        return Ok((**l).clone());
    }
    Ok(Link::new(&str_of(v)?, None, Some(from.unwrap_or(&cx.cur.path).to_string())))
}

fn to_date(v: &V) -> Unsup<Option<D>> {
    match v {
        V::Date(d) => Ok(Some(*d)),
        V::Str(s) => parse_date(s),
        V::Num(n) => Ok(Some(D::Abs(*n as i64))),
        _ => Ok(None),
    }
}

/// Collator `{numeric: true, sensitivity: 'base'}` for the characters whose
/// root-locale order is known (letters, digits, spaces); 422 otherwise.
fn collate(a: &str, b: &str) -> Unsup<f64> {
    fn toks(s: &str) -> Unsup<Vec<(u8, String)>> {
        let mut out = Vec::new();
        let c: Vec<char> = s.chars().collect();
        let mut i = 0;
        while i < c.len() {
            let ch = c[i];
            if ch.is_ascii_digit() {
                let st = i;
                while i < c.len() && c[i].is_ascii_digit() {
                    i += 1;
                }
                let d: String = c[st..i].iter().collect();
                let d = d.trim_start_matches('0');
                out.push((1, if d.is_empty() { "0".into() } else { d.to_string() }));
                continue;
            }
            if ch == ' ' {
                out.push((0, String::new()));
            } else if ch.is_ascii_alphabetic() {
                out.push((2, ch.to_ascii_lowercase().to_string()));
            } else {
                return Err(format!("ordering text containing {ch:?}"));
            }
            i += 1;
        }
        Ok(out)
    }
    let (x, y) = (toks(a)?, toks(b)?);
    for (p, q) in x.iter().zip(&y) {
        let o = p.0.cmp(&q.0).then_with(|| if p.0 == 1 { p.1.len().cmp(&q.1.len()).then_with(|| p.1.cmp(&q.1)) } else { p.1.cmp(&q.1) });
        if o != std::cmp::Ordering::Equal {
            return Ok(if o == std::cmp::Ordering::Less { -1.0 } else { 1.0 });
        }
    }
    Ok(sign(x.len() as f64 - y.len() as f64))
}

fn sign(x: f64) -> f64 {
    if x > 0.0 {
        1.0
    } else if x < 0.0 {
        -1.0
    } else {
        x
    }
}

/// bases.js `cmp`: Some(sign) (possibly NaN) or None when incomparable.
fn cmp(a: &V, b: &V) -> Unsup<Option<f64>> {
    if matches!(a, V::Null) || matches!(b, V::Null) {
        return Ok(None);
    }
    if matches!(a, V::Date(_)) || matches!(b, V::Date(_)) {
        let (Some(x), Some(y)) = (to_date(a)?, to_date(b)?) else { return Ok(None) };
        return match (x, y) {
            (D::Local(p, _), D::Local(q, _)) | (D::Abs(p), D::Abs(q)) => Ok(Some(sign((p - q) as f64))),
            _ => Err("comparing a local date with an absolute one (time zone dependent)".into()),
        };
    }
    let num = |v: &V| match v {
        V::Num(n) => Some(*n),
        V::Str(s) if !s.trim_matches(is_ws).is_empty() => js_to_number(s),
        _ => None,
    };
    if matches!(a, V::Num(_)) || matches!(b, V::Num(_)) {
        return Ok(match (num(a), num(b)) {
            (Some(x), Some(y)) => Some(sign(x - y)),
            _ => None,
        });
    }
    if let (V::Bool(x), V::Bool(y)) = (a, b) {
        return Ok(Some(*x as i8 as f64 - *y as i8 as f64));
    }
    if matches!(a, V::Str(_) | V::Link(_)) && matches!(b, V::Str(_) | V::Link(_)) {
        return Ok(Some(collate(&str_of(a)?, &str_of(b)?)?));
    }
    Ok(None)
}

fn eq(a: &V, b: &V, cx: &Cx) -> Unsup<bool> {
    if matches!(a, V::Null) || matches!(b, V::Null) {
        return Ok(matches!(a, V::Null) && matches!(b, V::Null));
    }
    if matches!(a, V::List(_)) || matches!(b, V::List(_)) {
        let (V::List(x), V::List(y)) = (a, b) else { return Ok(false) };
        if x.len() != y.len() {
            return Ok(false);
        }
        for (p, q) in x.iter().zip(y) {
            if !eq(p, q, cx)? {
                return Ok(false);
            }
        }
        return Ok(true);
    }
    if matches!(a, V::Link(_)) || matches!(b, V::Link(_)) {
        return Ok(link_key(&to_link(a, cx, None)?, cx) == link_key(&to_link(b, cx, None)?, cx));
    }
    let same_type = matches!((a, b), (V::Bool(_), V::Bool(_)) | (V::Num(_), V::Num(_)) | (V::Str(_), V::Str(_)))
        || (matches!(a, V::Obj(_) | V::Ns(..)) && matches!(b, V::Obj(_) | V::Ns(..)));
    if (matches!(a, V::Date(_)) || matches!(b, V::Date(_)) || !same_type)
        && let Some(c) = cmp(a, b)? {
            return Ok(c == 0.0);
        }
    Ok(match (a, b) {
        (V::Bool(x), V::Bool(y)) => x == y,
        (V::Num(x), V::Num(y)) => x == y,
        (V::Str(x), V::Str(y)) => x == y,
        // Distinct JS objects are never ===.
        _ => false,
    })
}

fn ev(e: &E, cx: &Cx) -> Unsup<V> {
    match e {
        E::Lit(v) => Ok(v.clone()),
        E::Arr(a) => Ok(V::List(a.iter().map(|x| ev(x, cx)).collect::<Unsup<_>>()?)),
        E::Id(n) => Ok(match n.as_str() {
            "note" => V::Ns(NsKind::Note, Who::Cur),
            "file" => V::Ns(NsKind::File, Who::Cur),
            "this" => V::Ns(NsKind::This, Who::This),
            "formula" => return Err("formulas in filters".into()),
            _ => prop(cx.cur, n),
        }),
        E::Un(op, a) => {
            let a = ev(a, cx)?;
            Ok(if *op == '!' {
                V::Bool(!truthy(&a))
            } else if let V::Num(n) = a {
                V::Num(-n)
            } else {
                V::Null
            })
        }
        E::Mem(o, k) => member(&ev(o, cx)?, k, cx),
        E::Idx(o, i) => {
            let o = ev(o, cx)?;
            let i = ev(i, cx)?;
            match (&o, &i) {
                (V::Ns(..), _) => member(&o, &js_string(&i)?, cx),
                (V::List(l), V::Num(n)) => {
                    let k = n.trunc() as i64;
                    let k = if k < 0 { l.len() as i64 + k } else { k };
                    Ok(if k >= 0 && (k as usize) < l.len() { l[k as usize].clone() } else { V::Null })
                }
                (V::Str(s), V::Num(n)) => Ok(utf16_at(s, *n)),
                (V::Obj(m), _) => {
                    let k = js_string(&i)?;
                    Ok(m.iter().find(|(x, _)| *x == k).map(|(_, v)| v.clone()).unwrap_or(V::Null))
                }
                _ => Ok(V::Null),
            }
        }
        E::Call(f, args) => call(f, args, cx),
        E::Bin(op, a, b) => {
            if *op == "&&" {
                return Ok(V::Bool(truthy(&ev(a, cx)?) && truthy(&ev(b, cx)?)));
            }
            if *op == "||" {
                return Ok(V::Bool(truthy(&ev(a, cx)?) || truthy(&ev(b, cx)?)));
            }
            let (a, b) = (ev(a, cx)?, ev(b, cx)?);
            match *op {
                "==" => Ok(V::Bool(eq(&a, &b, cx)?)),
                "!=" => Ok(V::Bool(!eq(&a, &b, cx)?)),
                "<" | ">" | "<=" | ">=" => Ok(V::Bool(match cmp(&a, &b)? {
                    None => false,
                    Some(c) => match *op {
                        "<" => c < 0.0,
                        ">" => c > 0.0,
                        "<=" => c <= 0.0,
                        _ => c >= 0.0,
                    },
                })),
                _ => arith(op, &a, &b),
            }
        }
    }
}

fn arith(op: &str, a: &V, b: &V) -> Unsup<V> {
    if matches!(a, V::Null) || matches!(b, V::Null) {
        return Ok(V::Null);
    }
    if matches!(a, V::Date(_)) || matches!(b, V::Date(_)) {
        return Err("date arithmetic".into());
    }
    if let (V::Num(x), V::Num(y)) = (a, b) {
        return Ok(match op {
            "+" => V::Num(x + y),
            "-" => V::Num(x - y),
            "*" => V::Num(x * y),
            _ if *y == 0.0 => V::Null,
            "/" => V::Num(x / y),
            _ => V::Num(x % y),
        });
    }
    if op == "+" {
        if let (V::List(x), V::List(y)) = (a, b) {
            return Ok(V::List(x.iter().chain(y).cloned().collect()));
        }
        if matches!(a, V::Str(_)) || matches!(b, V::Str(_)) {
            return Ok(V::Str(str_of(a)? + &str_of(b)?));
        }
    }
    Ok(V::Null)
}

fn member(o: &V, k: &str, cx: &Cx) -> Unsup<V> {
    match o {
        V::Null => Ok(V::Null),
        V::Ns(kind, who) => {
            let note = cx.note(*who);
            match kind {
                NsKind::Note => Ok(prop(note, k)),
                NsKind::File => file_field(note, k, *who),
                NsKind::This => Ok(match k {
                    "file" => V::Ns(NsKind::File, *who),
                    "note" => V::Ns(NsKind::Note, *who),
                    _ => prop(note, k),
                }),
            }
        }
        V::Str(s) if k == "length" => Ok(V::Num(s.encode_utf16().count() as f64)),
        V::List(l) if k == "length" => Ok(V::Num(l.len() as f64)),
        V::Date(_) => Err(format!("date property .{k}")),
        V::Link(l) if k == "path" => Ok(link_path(l, cx).map_or(V::Null, V::Str)),
        V::Link(l) if k == "display" => Ok(V::Str(l.text())),
        V::Obj(m) => Ok(m.iter().find(|(x, _)| x == k).map(|(_, v)| v.clone()).unwrap_or(V::Null)),
        _ => Ok(V::Null),
    }
}

fn call(f: &E, args: &[E], cx: &Cx) -> Unsup<V> {
    let all = || args.iter().map(|x| ev(x, cx)).collect::<Unsup<Vec<V>>>();
    match f {
        E::Id(name) => {
            if name == "if" {
                let c = match args.first() {
                    Some(a) => ev(a, cx)?,
                    None => V::Null,
                };
                let pick = if truthy(&c) { args.get(1) } else { args.get(2) };
                return pick.map_or(Ok(V::Null), |e| ev(e, cx));
            }
            let a = all()?;
            let a0 = a.first().cloned().unwrap_or(V::Null);
            match name.as_str() {
                "link" => match &a0 {
                    V::Link(_) => Ok(a0),
                    V::Null => Ok(V::Null),
                    t => {
                        let d = match a.get(1) {
                            None | Some(V::Null) => None,
                            Some(d) => Some(str_of(d)?),
                        };
                        Ok(V::Link(Box::new(Link::new(&js_string(t)?, d, Some(cx.base_path.to_string())))))
                    }
                },
                "list" => Ok(match a0 {
                    V::Null => V::List(Vec::new()),
                    V::List(_) => a0,
                    x => V::List(vec![x]),
                }),
                "number" => Ok(match &a0 {
                    V::Num(_) => a0,
                    V::Bool(b) => V::Num(*b as i8 as f64),
                    V::Date(D::Abs(ms)) => V::Num(*ms as f64),
                    V::Date(_) => return Err("number() of a local date".into()),
                    V::Str(s) if !s.trim().is_empty() => js_to_number(s).map_or(V::Null, V::Num),
                    _ => V::Null,
                }),
                _ => Err(format!("function {name}()")),
            }
        }
        E::Mem(o, m) => {
            let o = ev(o, cx)?;
            method(&o, m, &all()?, cx)
        }
        _ => Ok(V::Null),
    }
}

fn tag_norm(t: &str) -> String {
    t.strip_prefix('#').unwrap_or(t).to_lowercase()
}

fn flat(a: &[V]) -> Vec<V> {
    a.iter().flat_map(|x| if let V::List(l) = x { l.clone() } else { vec![x.clone()] }).collect()
}

fn method(o: &V, k: &str, a: &[V], cx: &Cx) -> Unsup<V> {
    let a0 = a.first().cloned().unwrap_or(V::Null);
    if k == "isEmpty" {
        return Ok(V::Bool(is_empty(o)));
    }
    if k == "toString" {
        return Ok(V::Str(str_of(o)?));
    }
    if matches!(o, V::Null) {
        return Ok(V::Null);
    }
    if let V::Ns(NsKind::File, who) = o {
        let note = cx.note(*who);
        match k {
            "inFolder" => {
                let f = str_of(&a0)?;
                let f = f.trim_matches('/');
                let folder = note.path.rfind('/').map_or("", |i| &note.path[..i]);
                return Ok(V::Bool(f.is_empty() || folder == f || folder.starts_with(&format!("{f}/"))));
            }
            "hasTag" => {
                let tags: Vec<String> = file_tags(note)?.iter().map(|t| tag_norm(t)).collect();
                for t in flat(a) {
                    let t = tag_norm(&js_string(&t)?);
                    if tags.iter().any(|x| *x == t || x.starts_with(&format!("{t}/"))) {
                        return Ok(V::Bool(true));
                    }
                }
                return Ok(V::Bool(false));
            }
            "hasLink" => {
                let key = link_key(&to_link(&a0, cx, Some(cx.base_path))?, cx);
                return Ok(V::Bool(file_links(note).iter().any(|l| link_key(l, cx) == key)));
            }
            "hasProperty" => {
                let p = str_of(&a0)?;
                return Ok(V::Bool(!matches!(prop(note, &p), V::Null) || own_prop(note, &p)));
            }
            "asLink" => {
                let (_, base, _) = split_name(&note.path);
                let d = if matches!(a0, V::Null) { base.to_string() } else { str_of(&a0)? };
                let mut l = Link::new(&note.path, Some(d), None);
                l.path = Some(note.path.clone());
                return Ok(V::Link(Box::new(l)));
            }
            _ => {}
        }
    }
    if let V::List(l) = o {
        let has = |x: &V| -> Unsup<bool> {
            for y in l {
                if eq(y, x, cx)? {
                    return Ok(true);
                }
            }
            Ok(false)
        };
        match k {
            "contains" => return Ok(V::Bool(has(&a0)?)),
            "containsAll" => {
                for x in flat(a) {
                    if !has(&x)? {
                        return Ok(V::Bool(false));
                    }
                }
                return Ok(V::Bool(true));
            }
            "containsAny" => {
                for x in flat(a) {
                    if has(&x)? {
                        return Ok(V::Bool(true));
                    }
                }
                return Ok(V::Bool(false));
            }
            "join" => {
                let sep = if matches!(a0, V::Null) { ", ".to_string() } else { str_of(&a0)? };
                return Ok(V::Str(l.iter().map(str_of).collect::<Unsup<Vec<_>>>()?.join(&sep)));
            }
            "unique" => {
                let mut out: Vec<V> = Vec::new();
                for x in l {
                    let mut dup = false;
                    for y in &out {
                        if eq(x, y, cx)? {
                            dup = true;
                            break;
                        }
                    }
                    if !dup {
                        out.push(x.clone());
                    }
                }
                return Ok(V::List(out));
            }
            _ => {}
        }
    }
    if matches!(o, V::Date(_)) {
        return Err(format!("date method .{k}()"));
    }
    if let V::Num(n) = o
        && k == "round" {
            let d = match a0 {
                V::Null => 0.0,
                V::Num(d) => d,
                _ => return Err("round() with a non-number".into()),
            };
            let m = 10f64.powf(d);
            return Ok(V::Num((n * m + 0.5).floor() / m));
        }
    let s = match o {
        V::Str(s) => Some(s.clone()),
        V::Link(l) => Some(l.target.clone()),
        _ => None,
    };
    if let Some(s) = s {
        let x = str_of(&a0)?;
        let r = match k {
            "contains" => V::Bool(s.contains(&x)),
            "startsWith" => V::Bool(s.starts_with(&x)),
            "endsWith" => V::Bool(s.ends_with(&x)),
            "lower" => V::Str(s.to_lowercase()),
            "upper" => V::Str(s.to_uppercase()),
            "trim" => V::Str(s.trim_matches(is_ws).to_string()),
            "split" => {
                let sep = if matches!(a0, V::Null) { ",".to_string() } else { x };
                if sep.is_empty() {
                    if s.chars().any(|c| c as u32 > 0xffff) {
                        return Err("split(\"\") of astral text".into());
                    }
                    V::List(s.chars().map(|c| V::Str(c.to_string())).collect())
                } else {
                    V::List(s.split(sep.as_str()).map(|p| V::Str(p.to_string())).collect())
                }
            }
            "replace" => {
                let to = str_of(&a.get(1).cloned().unwrap_or(V::Null))?;
                if x.is_empty() {
                    if s.chars().any(|c| c as u32 > 0xffff) {
                        return Err("replace(\"\") of astral text".into());
                    }
                    V::Str(s.chars().map(|c| c.to_string()).collect::<Vec<_>>().join(&to))
                } else {
                    V::Str(s.split(x.as_str()).collect::<Vec<_>>().join(&to))
                }
            }
            _ => V::Null,
        };
        return Ok(r);
    }
    Ok(V::Null)
}

// ---------- filters

/// A compiled filter tree (`and`/`or`/`not` groups over expressions).
enum F {
    True,
    False,
    All(Vec<F>),
    Any(Vec<F>),
    None_(Vec<F>),
    Expr(E),
}

fn arr(y: &Y) -> Vec<&Y> {
    match y {
        Y::Null => Vec::new(),
        Y::List(l) => l.iter().collect(),
        other => vec![other],
    }
}

fn compile_filter(f: Option<&Y>) -> Unsup<F> {
    let Some(f) = f else { return Ok(F::True) };
    Ok(match f {
        Y::Null => F::True,
        Y::List(l) => F::All(l.iter().map(|x| compile_filter(Some(x))).collect::<Unsup<_>>()?),
        Y::Map(_) => {
            let group = |k: &str| -> Unsup<Option<Vec<F>>> {
                f.get(k).map(|v| arr(v).into_iter().map(|x| compile_filter(Some(x))).collect::<Unsup<Vec<_>>>()).transpose()
            };
            if let Some(g) = group("and")? {
                F::All(g)
            } else if let Some(g) = group("or")? {
                F::Any(g)
            } else if let Some(g) = group("not")? {
                F::None_(g)
            } else {
                F::False
            }
        }
        other => match parse_expr(&y_string(other)) {
            Ok(e) => {
                check(&e)?;
                F::Expr(e)
            }
            // A syntax error evaluates to null in JS: the filter fails.
            Err(_) => F::False,
        },
    })
}

fn test(f: &F, cx: &Cx) -> Unsup<bool> {
    Ok(match f {
        F::True => true,
        F::False => false,
        F::All(l) => {
            for x in l {
                if !test(x, cx)? {
                    return Ok(false);
                }
            }
            true
        }
        F::Any(l) => {
            for x in l {
                if test(x, cx)? {
                    return Ok(true);
                }
            }
            false
        }
        F::None_(l) => {
            for x in l {
                if test(x, cx)? {
                    return Ok(false);
                }
            }
            true
        }
        F::Expr(e) => truthy(&ev(e, cx)?),
    })
}

// ============================================================ new rows

/// A YAML scalar for a front matter value (`yq` in bases.js): plain when that reads back as the
/// same string, else JSON-quoted.
pub fn yaml_str(s: &str) -> String {
    let mut c = s.chars();
    let plain = c.next().is_some_and(|f| f.is_alphabetic() || f == '_')
        && c.all(|x| x.is_alphanumeric() || " _./()-".contains(x))
        && !s.ends_with(char::is_whitespace)
        && !["true", "false", "null", "yes", "no", "on", "off"].contains(&s.to_ascii_lowercase().as_str());
    if plain { s.to_string() } else { serde_json::to_string(s).unwrap_or_default() }
}

fn yaml_val(v: &V) -> Option<String> {
    Some(match v {
        V::Null => "null".into(),
        V::Bool(b) => b.to_string(),
        V::Num(n) => js_num(*n),
        V::Str(s) => yaml_str(s),
        _ => return None,
    })
}

/// The properties a new note needs to pass the base's equality filters and its first view's
/// (`newNoteProps` in bases.js, without the `this` and `link()` forms): `(key, YAML value)`.
pub fn new_note_props(base_text: &str) -> Vec<(String, String)> {
    fn put(out: &mut Vec<(String, String)>, k: String, v: String) {
        match out.iter_mut().find(|(x, _)| *x == k) {
            Some(e) => e.1 = v,
            None => out.push((k, v)),
        }
    }
    fn prop_of(e: &E) -> Option<String> {
        match e {
            E::Id(n) if !["note", "file", "formula", "this"].contains(&n.as_str()) => Some(n.clone()),
            E::Mem(o, n) if matches!(&**o, E::Id(x) if x == "note") => Some(n.clone()),
            E::Idx(o, i) if matches!(&**o, E::Id(x) if x == "note") => match &**i {
                E::Lit(V::Str(s)) => Some(s.clone()),
                E::Lit(V::Num(n)) => Some(js_num(*n)),
                _ => None,
            },
            _ => None,
        }
    }
    fn yaml_of(e: &E) -> Option<String> {
        match e {
            E::Lit(V::Null) => None,
            E::Lit(v) => yaml_val(v),
            E::Arr(items) => {
                let v: Option<Vec<String>> = items.iter().map(|x| if let E::Lit(v) = x { yaml_val(v) } else { None }).collect();
                Some(format!("[{}]", v?.join(", ")))
            }
            _ => None,
        }
    }
    fn conj(e: &E, out: &mut Vec<(String, String)>) {
        match e {
            E::Bin("&&", a, b) => {
                conj(a, out);
                conj(b, out);
            }
            E::Bin("==", a, b) => {
                let (k, v) = match prop_of(a) {
                    Some(k) => (Some(k), b),
                    None => (prop_of(b), a),
                };
                if let (Some(k), Some(y)) = (k, yaml_of(v)) {
                    put(out, k, y);
                }
            }
            E::Un('!', a) if prop_of(a).is_some() => put(out, prop_of(a).unwrap(), "false".into()),
            E::Call(f, args) => {
                if let E::Mem(o, name) = &**f {
                    if name == "hasTag" && matches!(&**o, E::Id(x) if x == "file") {
                        let first = args.iter().find_map(|x| match x {
                            E::Lit(V::Null) => None,
                            E::Lit(V::Str(s)) => Some(s.trim_start_matches('#').to_string()),
                            E::Lit(V::Num(n)) => Some(js_num(*n)),
                            E::Lit(V::Bool(b)) => Some(b.to_string()),
                            _ => None,
                        });
                        if let Some(t) = first {
                            put(out, "tags".into(), format!("[{}]", yaml_str(&t)));
                        }
                    }
                    if name == "contains"
                        && let (Some(k), Some(a0)) = (prop_of(o), args.first())
                        && let Some(y) = yaml_of(a0)
                    {
                        put(out, k, format!("[{y}]"));
                    }
                }
            }
            _ => {
                if let Some(k) = prop_of(e) {
                    put(out, k, "true".into());
                }
            }
        }
    }
    fn visit(f: Option<&Y>, out: &mut Vec<(String, String)>) {
        match f {
            None | Some(Y::Null) => {}
            Some(Y::List(l)) => l.iter().for_each(|x| visit(Some(x), out)),
            Some(m @ Y::Map(_)) => {
                if let Some(a) = m.get("and") {
                    arr(a).into_iter().for_each(|x| visit(Some(x), out));
                }
            }
            Some(other) => {
                if let Ok(e) = parse_expr(&y_string(other)) {
                    conj(&e, out);
                }
            }
        }
    }
    let config = yaml(base_text).v;
    let mut out = Vec::new();
    visit(config.get("filters"), &mut out);
    visit(view_list(&config)[0].get("filters"), &mut out);
    out
}

// ============================================================ views and displayed keys

fn view_list(config: &Y) -> Vec<Y> {
    match config.get("views") {
        Some(Y::List(l)) if !l.is_empty() => l.iter().map(|v| if v.is_map() { v.clone() } else { Y::Map(Vec::new()) }).collect(),
        _ => vec![Y::Map(vec![("type".into(), Y::Str("table".into())), ("name".into(), Y::Str("Table".into()))])],
    }
}

/// The view a `view=` parameter names: a name, else an index, else the first.
fn pick_view(views: &[Y], want: Option<&str>) -> usize {
    let Some(w) = want else { return 0 };
    let names: Vec<String> = views.iter().enumerate().map(|(i, v)| v.get("name").filter(|n| **n != Y::Null).map_or_else(|| format!("View {}", i + 1), y_string)).collect();
    if let Some(i) = names.iter().position(|n| n == w) {
        return i;
    }
    match w.trim().parse::<usize>() {
        Ok(i) if i < views.len() => i,
        _ => 0,
    }
}

/// `propName`: `note.x`, `note["x"]` or a bare `x` → `x`.
fn prop_name(id: &str) -> &str {
    if let Some(r) = id.strip_prefix("note[")
        && let Some(inner) = r.strip_suffix(']') {
            let q = inner.chars().next();
            if matches!(q, Some('"' | '\'')) && inner.len() >= 2 && inner.ends_with(q.unwrap()) {
                return &inner[1..inner.len() - 1];
            }
        }
    id.strip_prefix("note.").filter(|r| !r.is_empty()).unwrap_or(id)
}

/// Which front matter keys rows must carry.
#[derive(Default, Debug)]
pub struct Need {
    /// Lowercased property names.
    keys: HashSet<String>,
    /// file.links: every key holding a link.
    links: bool,
}

impl Need {
    fn add(&mut self, k: &str) {
        self.keys.insert(k.to_lowercase());
    }
}

fn need_formula(name: &str, formulas: Option<&Y>, need: &mut Need, seen: &mut Vec<String>) -> Unsup<()> {
    if seen.iter().any(|s| s == name) {
        return Ok(());
    }
    seen.push(name.to_string());
    let Some(src) = formulas.and_then(|f| f.get(name)).filter(|v| **v != Y::Null) else { return Ok(()) };
    let Ok(e) = parse_expr(&y_string(src)) else { return Ok(()) };
    need_expr(&e, formulas, need, seen)
}

fn need_file(k: &str, need: &mut Need) -> Unsup<()> {
    match k {
        "tags" => {
            need.add("tags");
            need.add("tag");
        }
        "links" => need.links = true,
        "properties" => return Err("file.properties in a displayed formula".into()),
        _ => {}
    }
    Ok(())
}

fn lit_key(e: &E) -> Option<String> {
    match e {
        E::Lit(v) => js_string(v).ok(),
        _ => None,
    }
}

/// The note properties a displayed formula reads (statically).
fn need_expr(e: &E, formulas: Option<&Y>, need: &mut Need, seen: &mut Vec<String>) -> Unsup<()> {
    let id = |e: &E, n: &str| matches!(e, E::Id(x) if x == n);
    match e {
        E::Lit(_) => Ok(()),
        E::Id(n) => match n.as_str() {
            "this" | "file" => Ok(()),
            "note" | "formula" => Err(format!("\"{n}\" used as a value in a displayed formula")),
            _ => {
                need.add(n);
                Ok(())
            }
        },
        E::Mem(o, k) if id(o, "note") => {
            need.add(k);
            Ok(())
        }
        E::Mem(o, k) if id(o, "file") => need_file(k, need),
        E::Mem(o, k) if id(o, "formula") => need_formula(k, formulas, need, seen),
        E::Mem(o, _) if id(o, "this") => Ok(()),
        E::Idx(o, i) if id(o, "note") || id(o, "file") || id(o, "formula") => {
            let Some(k) = lit_key(i) else { return Err("computed property name in a displayed formula".into()) };
            if id(o, "note") {
                need.add(&k);
                Ok(())
            } else if id(o, "file") {
                need_file(&k, need)
            } else {
                need_formula(&k, formulas, need, seen)
            }
        }
        E::Idx(o, i) if id(o, "this") => need_expr(i, formulas, need, seen),
        E::Mem(o, _) => need_expr(o, formulas, need, seen),
        E::Idx(o, i) => need_expr(o, formulas, need, seen).and(need_expr(i, formulas, need, seen)),
        E::Un(_, a) => need_expr(a, formulas, need, seen),
        E::Bin(_, a, b) => need_expr(a, formulas, need, seen).and(need_expr(b, formulas, need, seen)),
        E::Arr(a) => a.iter().try_for_each(|x| need_expr(x, formulas, need, seen)),
        E::Call(f, args) => {
            if let E::Mem(o, m) = &**f {
                if id(o, "file") {
                    match m.as_str() {
                        "hasTag" => need_file("tags", need)?,
                        "hasLink" => need.links = true,
                        "hasProperty" => match args.first().and_then(lit_key) {
                            Some(k) => need.add(&k),
                            None => return Err("computed hasProperty() in a displayed formula".into()),
                        },
                        _ => {}
                    }
                } else {
                    need_expr(o, formulas, need, seen)?;
                }
            } else if !matches!(&**f, E::Id(_)) {
                need_expr(f, formulas, need, seen)?;
            }
            args.iter().try_for_each(|x| need_expr(x, formulas, need, seen))
        }
    }
}

fn need_id(id: &str, formulas: Option<&Y>, need: &mut Need) -> Unsup<()> {
    if let Some(k) = id.strip_prefix("file.") {
        return need_file(k, need);
    }
    if let Some(f) = id.strip_prefix("formula.") {
        return need_formula(f, formulas, need, &mut Vec::new());
    }
    need.add(prop_name(id));
    Ok(())
}

/// The keys a view displays or needs: its columns, sort, group and cover image.
pub fn view_needs(config: &Y, view: &Y) -> Unsup<Need> {
    let mut need = Need::default();
    let formulas = config.get("formulas");
    let mut ids: Vec<String> = view.get("order").map(|o| arr(o).into_iter().map(y_string).collect()).unwrap_or_default();
    if ids.is_empty()
        && let Some(Y::Map(p)) = config.get("properties") {
            ids = p.iter().map(|(k, _)| k.clone()).collect();
        }
    for s in view.get("sort").map(arr).unwrap_or_default() {
        match s {
            Y::Str(p) => ids.push(p.clone()),
            Y::Map(_) => {
                if let Some(p) = s.get("property").filter(|p| **p != Y::Null) {
                    ids.push(y_string(p));
                }
            }
            _ => {}
        }
    }
    match view.get("groupBy") {
        Some(Y::Str(p)) => ids.push(p.clone()),
        Some(g @ Y::Map(_)) => {
            if let Some(p) = g.get("property").filter(|p| **p != Y::Null) {
                ids.push(y_string(p));
            }
        }
        _ => {}
    }
    if let Some(i) = view.get("image").filter(|i| **i != Y::Null) {
        ids.push(y_string(i));
    }
    for id in ids {
        need_id(&id, formulas, &mut need)?;
    }
    Ok(need)
}

/// The note's front matter reduced to the needed keys' lines, verbatim.
fn restricted_fm(note: &Note, need: &Need) -> Option<String> {
    if !note.has_fm {
        return None;
    }
    let link_keys: HashSet<&str> = if need.links {
        note.props
            .iter()
            .filter(|(_, v)| matches!(v, V::Link(_)) || matches!(v, V::List(l) if l.iter().any(|x| matches!(x, V::Link(_)))))
            .map(|(k, _)| k.as_str())
            .collect()
    } else {
        HashSet::new()
    };
    let mut out = String::new();
    for (k, text) in &note.lines {
        if need.keys.contains(&k.to_lowercase()) || link_keys.contains(k.as_str()) {
            out.push_str(text);
            if !out.ends_with('\n') {
                out.push('\n');
            }
        }
    }
    Some(out)
}

// ============================================================ the endpoint

pub enum Outcome {
    Rows(Value),
    Unsupported(String),
}

/// The base `raw` embedded in the page-shared note: its real path, if the
/// note's current content embeds it and the share may fetch it.
fn embedded_base(st: &AppState, page: &Root, raw: &str, files: &Files) -> ApiResult<Option<String>> {
    let bytes = read_note(st, &page.real)?;
    let text = String::from_utf8_lossy(&bytes);
    let hit = links::wiki_embeds(&text, &page.real, files).into_iter().find(|r| r.raw == raw);
    Ok(match hit.map(|r| r.target) {
        Some(Target::File(p)) if p.to_lowercase().ends_with(".base") && page.page_can_fetch(&p) => Some(p),
        _ => None,
    })
}

/// Rows of the base `raw` embedded in the shared page `page` (see `Scope::page`).
pub fn base_rows(st: &AppState, page: &Root, raw: &str, view: Option<&str>) -> ApiResult<Outcome> {
    if !page.is_page() {
        return Err(ApiError::bad("use /api/props"));
    }
    let files = links::page_files(&st.root, page)?;
    let Some(base_real) = embedded_base(st, page, raw, &files)? else {
        return Err(ApiError::not_found("not found"));
    };
    let abs = resolve(&st.root, &base_real)?;
    let meta = std::fs::metadata(&abs).map_err(|_| ApiError::not_found("not found"))?;
    if !meta.is_file() {
        return Err(ApiError::not_found("not found"));
    }
    if meta.len() > MAX_BASE {
        return Ok(Outcome::Unsupported("the .base file is too large".into()));
    }
    let text = String::from_utf8_lossy(&std::fs::read(&abs)?).into_owned();
    match evaluate(st, &text, &base_real, &page.real, page.space().as_deref(), view)? {
        Ok(v) => Ok(Outcome::Rows(v)),
        Err(d) => Ok(Outcome::Unsupported(d)),
    }
}

/// A base in a folder of its own name (`Projects/Projects.base`) is that
/// folder's database: of the notes inside the folder, only those directly in
/// it and the main page of a row with pages inside (`Projects/Idea/Idea.md`)
/// are rows. Notes elsewhere are up to the filters. The pages in the base's
/// `Templates` folder (its New ▾ templates) are never rows. Mirrors `dbRow` in bases.js.
pub fn db_row(base: &str, note: &str) -> bool {
    let (dir, file) = base.rsplit_once('/').unwrap_or(("", base));
    let templates = if dir.is_empty() { "Templates/".to_string() } else { format!("{dir}/Templates/") };
    if note.starts_with(&templates) {
        return false;
    }
    if dir.is_empty() {
        return true;
    }
    let name = file.strip_suffix(".base").unwrap_or(file);
    if basename(dir) != name {
        return true;
    }
    let Some(rest) = note.strip_prefix(dir).and_then(|r| r.strip_prefix('/')) else { return true };
    match rest.split_once('/') {
        None => true,
        Some((sub, tail)) => tail.strip_suffix(".md") == Some(sub),
    }
}

/// Evaluate the view over every note. Inner Err: outside the supported subset.
/// `space`: a user's page, whose base sees only the notes of their own space.
fn evaluate(st: &AppState, text: &str, base_real: &str, this_real: &str, space: Option<&str>, view: Option<&str>) -> ApiResult<Unsup<Value>> {
    let doc = yaml(text);
    let config = if doc.v.is_map() { doc.v } else { Y::Map(Vec::new()) };
    let views = view_list(&config);
    let v = &views[pick_view(&views, view)];
    let prepared = (|| -> Unsup<(F, F, Need)> { Ok((compile_filter(config.get("filters"))?, compile_filter(v.get("filters"))?, view_needs(&config, v)?)) })();
    let (global, local, need) = match prepared {
        Ok(x) => x,
        Err(d) => return Ok(Err(d)),
    };
    let mut list = Vec::new();
    let files = match space {
        Some(sp) => {
            let abs = resolve(&st.root, sp)?;
            if abs.is_dir() {
                notes::md_files(&abs, sp, &mut list);
            }
            links::space_files(&st.root, sp)?
        }
        None => {
            notes::md_files(&st.root, "", &mut list);
            links::vault_files(&st.root)?
        }
    };
    // a shared page's tables never list what's in a password-locked folder
    let locks = st.locks.all(st);
    list.retain(|(p, _)| !locks.iter().any(|l| crate::notes::is_at_or_under(p, &l.path)));
    let notes: Vec<Note> = crate::props::rows(list).into_iter().map(to_note).collect();
    let fallback;
    let this = match notes.iter().find(|n| n.path == this_real) {
        Some(n) => n,
        None => {
            fallback = Note { path: this_real.to_string(), props: Vec::new(), size: 0, mtime: 0, ctime: 0, lines: Vec::new(), has_fm: false };
            &fallback
        }
    };
    let mut rows = Vec::new();
    let mut truncated = false;
    for note in &notes {
        if !db_row(base_real, &note.path) {
            continue;
        }
        let cx = Cx { cur: note, this, files: &files, base_path: base_real };
        let ok = match test(&global, &cx).and_then(|g| if g { test(&local, &cx) } else { Ok(false) }) {
            Ok(b) => b,
            Err(d) => return Ok(Err(d)),
        };
        if !ok {
            continue;
        }
        if rows.len() == MAX_ROWS {
            truncated = true;
            break;
        }
        rows.push(json!({
            "id": format!("r{}", rows.len()),
            "name": basename(&note.path),
            "fm": restricted_fm(note, &need),
            "mtime": note.mtime,
            "ctime": note.ctime,
            "size": note.size,
        }));
    }
    let mut out = json!({ "base": text, "rows": rows, "limited": true });
    if truncated {
        out["truncated"] = json!(true);
    }
    Ok(Ok(out))
}

/// A view's rows, for Claude: the rows the view shows, sorted as it sorts them, each with its
/// properties as text.
pub struct Query {
    pub view: String,
    pub views: Vec<String>,
    /// The note properties the view shows as columns.
    pub columns: Vec<String>,
    /// (real path, [(key, text)]) of each row.
    pub rows: Vec<(String, Vec<(String, String)>)>,
}

pub fn query(st: &AppState, text: &str, base_real: &str, space: Option<&str>, view: Option<&str>) -> ApiResult<Unsup<Query>> {
    let doc = yaml(text);
    let config = if doc.v.is_map() { doc.v } else { Y::Map(Vec::new()) };
    let views = view_list(&config);
    let names: Vec<String> = views.iter().enumerate().map(|(i, v)| v.get("name").filter(|n| **n != Y::Null).map_or_else(|| format!("View {}", i + 1), y_string)).collect();
    let vi = pick_view(&views, view);
    let v = &views[vi];
    let (global, local) = match (compile_filter(config.get("filters")), compile_filter(v.get("filters"))) {
        (Ok(g), Ok(l)) => (g, l),
        (Err(d), _) | (_, Err(d)) => return Ok(Err(d)),
    };
    let mut list = Vec::new();
    let files = match space {
        Some(sp) => {
            let abs = resolve(&st.root, sp)?;
            if abs.is_dir() {
                notes::md_files(&abs, sp, &mut list);
            }
            links::space_files(&st.root, sp)?
        }
        None => {
            notes::md_files(&st.root, "", &mut list);
            links::vault_files(&st.root)?
        }
    };
    let locks = st.locks.all(st);
    list.retain(|(p, _)| !locks.iter().any(|l| crate::notes::is_at_or_under(p, &l.path)));
    let notes: Vec<Note> = crate::props::rows(list).into_iter().map(to_note).collect();
    let this = Note { path: base_real.to_string(), props: Vec::new(), size: 0, mtime: 0, ctime: 0, lines: Vec::new(), has_fm: false };
    let mut hits: Vec<&Note> = Vec::new();
    for note in &notes {
        if !db_row(base_real, &note.path) {
            continue;
        }
        let cx = Cx { cur: note, this: &this, files: &files, base_path: base_real };
        match test(&global, &cx).and_then(|g| if g { test(&local, &cx) } else { Ok(false) }) {
            Ok(true) => hits.push(note),
            Ok(false) => {}
            Err(d) => return Ok(Err(d)),
        }
    }
    // the view's sort: by note properties and the file's name
    let key_of = |id: &str| id.strip_prefix("note.").unwrap_or(id).to_string();
    let sorts: Vec<(String, bool)> = v
        .get("sort")
        .map(arr)
        .unwrap_or_default()
        .into_iter()
        .filter_map(|s| match s {
            Y::Str(p) => Some((p.clone(), false)),
            Y::Map(_) => s.get("property").filter(|p| **p != Y::Null).map(|p| (y_string(p), s.get("direction").is_some_and(|d| y_string(d).to_lowercase().starts_with("desc")))),
            _ => None,
        })
        .filter(|(id, _)| !id.starts_with("formula.") && (!id.starts_with("file.") || id == "file.name"))
        .collect();
    let val = |n: &Note, id: &str| if id == "file.name" { V::Str(strip_md_ci(basename(&n.path)).to_string()) } else { prop(n, &key_of(id)) };
    let mut bad = None;
    hits.sort_by(|a, b| {
        for (id, desc) in &sorts {
            let (x, y) = (val(a, id), val(b, id));
            let o = match (is_empty(&x), is_empty(&y)) {
                (true, true) => std::cmp::Ordering::Equal,
                (true, false) => return std::cmp::Ordering::Greater,
                (false, true) => return std::cmp::Ordering::Less,
                _ => match cmp(&x, &y) {
                    Ok(Some(c)) => c.partial_cmp(&0.0).unwrap_or(std::cmp::Ordering::Equal),
                    Ok(None) => std::cmp::Ordering::Equal,
                    Err(d) => {
                        bad.get_or_insert(d);
                        std::cmp::Ordering::Equal
                    }
                },
            };
            let o = if *desc { o.reverse() } else { o };
            if o != std::cmp::Ordering::Equal {
                return o;
            }
        }
        std::cmp::Ordering::Equal
    });
    if let Some(d) = bad {
        return Ok(Err(d));
    }
    let mut columns: Vec<String> = v.get("order").map(|o| arr(o).into_iter().map(y_string).collect()).unwrap_or_default();
    if columns.is_empty()
        && let Some(Y::Map(p)) = config.get("properties")
    {
        columns = p.iter().map(|(k, _)| k.clone()).collect();
    }
    let columns: Vec<String> = columns.into_iter().filter(|c| !c.starts_with("file.") && !c.starts_with("formula.")).map(|c| key_of(&c)).collect();
    let rows = hits
        .into_iter()
        .map(|n| (n.path.clone(), n.props.iter().map(|(k, v)| (k.clone(), str_of(v).unwrap_or_else(|_| "?".into()))).filter(|(_, t)| !t.is_empty()).collect()))
        .collect();
    Ok(Ok(Query { view: names[vi].clone(), views: names, columns, rows }))
}

#[derive(Deserialize)]
pub struct BaseRowsQuery {
    #[serde(rename = "ref")]
    reference: String,
    #[serde(default)]
    view: Option<String>,
    /// Person shares: the page item (client path) the base is embedded in.
    #[serde(default)]
    page: Option<String>,
    #[serde(default)]
    s: Option<String>,
}

/// `GET /api/base-rows?ref=<embed raw>&view=<name|index>[&s=token]`.
pub async fn get_base_rows(State(st): State<Arc<AppState>>, headers: HeaderMap, Q(q): Q<BaseRowsQuery>) -> ApiResult<Response> {
    let scope = st.scope_with_token(&headers, q.s.as_deref())?;
    let page = scope.page(q.page.as_deref()).map_err(|_| ApiError::bad("use /api/props"))?.clone();
    match blocking(move || base_rows(&st, &page, &q.reference, q.view.as_deref())).await? {
        Outcome::Rows(v) => Ok(Json(v).into_response()),
        Outcome::Unsupported(d) => Ok((StatusCode::UNPROCESSABLE_ENTITY, Json(json!({ "error": "unsupported", "detail": d }))).into_response()),
    }
}

#[cfg(test)]
#[path = "bases_tests.rs"]
mod tests;

#[cfg(test)]
mod db_row_tests {
    use super::db_row;
    #[test]
    fn a_base_in_its_own_folder_lists_its_pages_only() {
        let b = "W/Projects/Projects.base";
        for (n, want) in [
            ("W/Projects/Idea.md", true),
            ("W/Projects/Idea/Idea.md", true),
            ("W/Projects/Idea/Sub.md", false),
            ("W/Projects/In/Note.md", false),
            ("W/Projects/Idea/Deep/Deep.md", false),
            ("W/Other.md", true),
            ("W/Projectsx/A.md", true),
        ] {
            assert_eq!(db_row(b, n), want, "{n}");
        }
        // not a database: a base beside other things, or at the top
        assert!(db_row("W/Mixed.base", "W/Sub/Deep.md"));
        assert!(db_row("Top.base", "A/B.md"));
    }
    #[test]
    fn templates_are_never_rows() {
        for (b, n, want) in [
            ("W/Projects/Projects.base", "W/Projects/Templates/Brief.md", false),
            ("W/Projects/Projects.base", "W/Projects/Templates/Templates.md", false),
            ("W/Mixed.base", "W/Templates/Brief.md", false),
            ("W/Mixed.base", "W/Sub/Templates/Brief.md", true),
            ("W/Mixed.base", "W/Templatesx/Brief.md", true),
            ("W/Mixed.base", "Templates/Brief.md", true),
            ("Top.base", "Templates/Brief.md", false),
            ("Top.base", "A/Templates/Brief.md", true),
        ] {
            assert_eq!(db_row(b, n), want, "{b} {n}");
        }
    }
}
