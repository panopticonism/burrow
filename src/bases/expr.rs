//! Values, dates, expressions and filters: the formula language views filter and sort with (a port of
//! bases.js).

use super::*;

#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) enum D {
    /// Local wall-clock time as naive ms since 1970-01-01T00:00 (no zone), date-only flag.
    Local(i64, bool),
    /// An absolute instant (unix ms).
    Abs(i64),
}

#[derive(Clone, Debug)]
pub(super) struct Link {
    pub(super) target: String,
    pub(super) display: Option<String>,
    pub(super) from: Option<String>,
    pub(super) path: Option<String>,
}

impl Link {
    pub(super) fn new(t: &str, display: Option<String>, from: Option<String>) -> Self {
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
    pub(super) fn text(&self) -> String {
        if let Some(d) = self.display.as_deref().filter(|d| !d.is_empty()) {
            return d.to_string();
        }
        let p = self.target.split('#').next().unwrap_or("");
        let last = p.rsplit('/').next().unwrap_or("");
        let b = strip_md_ci(last);
        if b.is_empty() { self.target.clone() } else { b.to_string() }
    }
}

pub(super) fn strip_md_ci(s: &str) -> &str {
    if s.len() >= 3 && s.is_char_boundary(s.len() - 3) && s[s.len() - 3..].eq_ignore_ascii_case(".md") { &s[..s.len() - 3] } else { s }
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) enum NsKind {
    Note,
    File,
    This,
    Formula,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) enum Who {
    Cur,
    This,
    /// A page a link points at: its place in `Full::notes`.
    At(usize),
}

#[derive(Clone, Debug)]
pub(super) enum V {
    Null,
    Bool(bool),
    Num(f64),
    Str(String),
    List(Vec<V>),
    Link(Box<Link>),
    Date(D),
    /// A duration: ms, and months (which have no fixed length).
    Dur(f64, f64),
    Obj(Vec<(String, V)>),
    Ns(NsKind, Who),
}

/// A note as the engine sees it (`toNotes`).
pub struct Note {
    pub path: String,
    pub(super) props: Vec<(String, V)>,
    pub(super) size: u64,
    pub(super) mtime: u64,
    pub(super) ctime: u64,
    /// Each top-level key's verbatim lines (key line plus list items).
    pub(super) lines: Vec<(String, String)>,
    pub(super) has_fm: bool,
}

impl Note {
    /// A file without properties: the base itself, as `this`.
    pub(super) fn bare(path: &str) -> Self {
        Note { path: path.to_string(), props: Vec::new(), size: 0, mtime: 0, ctime: 0, lines: Vec::new(), has_fm: false }
    }
}

// ---------- dates

pub(super) fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let mp = (m + 9) % 12;
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146097 + doe - 719468
}

pub(super) fn civil_from_days(z: i64) -> (i64, i64, i64) {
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
pub(super) struct DateParts<'a> {
    pub(super) y: i64,
    pub(super) mo: i64,
    pub(super) d: i64,
    pub(super) time: Option<(i64, i64, i64, &'a str)>,
    pub(super) zone: Option<&'a str>,
}

pub(super) fn date_re(s: &str) -> Option<DateParts<'_>> {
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
pub(super) fn parse_date(s: &str) -> Unsup<Option<D>> {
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

pub(super) fn is_date_re(s: &str) -> bool {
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
pub(super) fn js_to_number(s: &str) -> Option<f64> {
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

pub(super) fn fmt_local(ms: i64, date_only: bool) -> String {
    let days = ms.div_euclid(86_400_000);
    let rem = ms.rem_euclid(86_400_000);
    let (y, m, d) = civil_from_days(days);
    if date_only {
        format!("{y}-{m:02}-{d:02}")
    } else {
        format!("{y}-{m:02}-{d:02} {:02}:{:02}", rem / 3_600_000, rem / 60_000 % 60)
    }
}

pub(super) fn is_empty(v: &V) -> bool {
    match v {
        V::Null => true,
        V::Str(s) => s.is_empty(),
        V::List(l) => l.is_empty(),
        V::Obj(o) => o.is_empty(),
        _ => false,
    }
}

pub(super) fn truthy(v: &V) -> bool {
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
pub(super) fn str_of(v: &V) -> Unsup<String> {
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
        V::Dur(ms, mo) => fmt_dur(*ms, *mo),
        V::Obj(_) | V::Ns(..) => return Err("text of an object".into()),
        V::Null => String::new(),
    })
}

/// JS `String(v)`.
pub(super) fn js_string(v: &V) -> Unsup<String> {
    Ok(match v {
        V::Null => "null".into(),
        V::Bool(b) => b.to_string(),
        V::Num(n) => js_num(*n),
        V::Str(s) => s.clone(),
        V::Link(l) => l.text(),
        V::List(l) => l.iter().map(|x| if matches!(x, V::Null) { Ok(String::new()) } else { js_string(x) }).collect::<Unsup<Vec<_>>>()?.join(","),
        V::Date(_) | V::Dur(..) => return Err("String() of a date".into()),
        V::Obj(_) | V::Ns(..) => "[object Object]".into(),
    })
}

pub(super) fn utf16_at(s: &str, i: f64) -> V {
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

pub(super) fn date_or_str(v: &str) -> V {
    match parse_date(v) {
        Ok(Some(d)) => V::Date(d),
        _ => V::Str(v.to_string()),
    }
}

/// md.js `propType` + bases.js `toNotes` typing for a flat entry.
pub(super) fn type_ent(e: &FmEnt, path: &str) -> V {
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
pub(super) fn is_md_date(v: &str) -> bool {
    // Same shapes as bases.js DATE_RE.
    date_re(v).is_some()
}

/// `^[-+]?\d+(\.\d+)?$`
pub(super) fn is_md_number(v: &str) -> bool {
    let t = v.strip_prefix(['-', '+']).unwrap_or(v);
    let (a, b) = t.split_once('.').map_or((t, None), |(a, b)| (a, Some(b)));
    !a.is_empty() && a.bytes().all(|c| c.is_ascii_digit()) && b.is_none_or(|b| !b.is_empty() && b.bytes().all(|c| c.is_ascii_digit()))
}

/// bases.js `retype` for the YAML fallback.
pub(super) fn retype(y: &Y, path: &str) -> V {
    match y {
        Y::List(l) => V::List(l.iter().map(|x| retype(x, path)).collect()),
        Y::Str(s) if wiki_only(s) => V::Link(Box::new(Link::new(s, None, Some(path.to_string())))),
        Y::Str(s) if is_date_re(s) => date_or_str(s),
        _ => y_to_v(y),
    }
}

pub(super) fn y_to_v(y: &Y) -> V {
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
pub(super) enum E {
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
pub(super) enum Tok {
    Num(f64),
    Str(String),
    Id(String),
    Op(&'static str),
    End,
}

pub(super) const OPS: [&str; 20] = ["==", "!=", ">=", "<=", "&&", "||", ">", "<", "!", "+", "-", "*", "/", "%", "(", ")", "[", "]", ",", "."];

pub(super) fn bp(op: &str) -> u8 {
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
pub(super) fn lex_num(s: &str) -> Option<usize> {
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

pub(super) fn lex(src: &str) -> Result<Vec<Tok>, String> {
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

pub(super) struct Parser {
    pub(super) t: Vec<Tok>,
    pub(super) p: usize,
}

impl Parser {
    pub(super) fn is(&self, v: &str) -> bool {
        matches!(&self.t[self.p], Tok::Op(o) if *o == v)
    }
    pub(super) fn expect(&mut self, v: &str) -> Result<(), String> {
        if self.is(v) {
            self.p += 1;
            Ok(())
        } else {
            Err(format!("Expected \"{v}\""))
        }
    }
    pub(super) fn args(&mut self, close: &str) -> Result<Vec<E>, String> {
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
    pub(super) fn prefix(&mut self) -> Result<E, String> {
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
    pub(super) fn expr(&mut self, min: u8) -> Result<E, String> {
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

pub(super) fn parse_expr(src: &str) -> Result<E, String> {
    let mut p = Parser { t: lex(src)?, p: 0 };
    let e = p.expr(0)?;
    if p.t[p.p] != Tok::End {
        return Err("Unexpected token".into());
    }
    Ok(e)
}

pub(super) const FUNCS: [&str; 4] = ["link", "if", "list", "number"];
pub(super) const METHODS: [&str; 20] = [
    "isEmpty", "toString", "inFolder", "hasTag", "hasLink", "hasProperty", "asLink", "contains", "containsAll", "containsAny", "join", "unique", "startsWith",
    "endsWith", "lower", "upper", "trim", "split", "replace", "round",
];

/// Reject what the server doesn't evaluate (before touching any note).
pub(super) fn check(e: &E) -> Unsup<()> {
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

pub(super) struct Cx<'a> {
    pub(super) cur: &'a Note,
    pub(super) this: &'a Note,
    pub(super) files: &'a Files,
    pub(super) base_path: &'a str,
    /// The whole language (Claude's queries); None: only the subset a shared page gets.
    pub(super) full: Option<&'a Full<'a>>,
    /// `value`, `index` and `acc` inside map(), filter() and reduce().
    pub(super) vars: Vec<(&'static str, V)>,
}

impl<'a> Cx<'a> {
    pub(super) fn new(cur: &'a Note, this: &'a Note, files: &'a Files, base_path: &'a str, full: Option<&'a Full<'a>>) -> Self {
        Cx { cur, this, files, base_path, full, vars: Vec::new() }
    }
    pub(super) fn note(&self, w: Who) -> &'a Note {
        match (w, self.full) {
            (Who::At(i), Some(f)) => &f.notes[i],
            (Who::This, _) => self.this,
            _ => self.cur,
        }
    }
    /// Something a formula got wrong: null, and noted, as the app does.
    pub(super) fn odd(&self, why: String) -> V {
        if let Some(f) = self.full {
            f.note(why);
        }
        V::Null
    }
}

pub(super) fn prop(note: &Note, k: &str) -> V {
    if let Some((_, v)) = note.props.iter().find(|(x, _)| x == k) {
        return v.clone();
    }
    let lk = k.to_lowercase();
    note.props.iter().find(|(x, _)| x.to_lowercase() == lk).map(|(_, v)| v.clone()).unwrap_or(V::Null)
}

pub(super) fn own_prop(note: &Note, k: &str) -> bool {
    note.props.iter().any(|(x, _)| x == k)
}

pub(super) fn file_tags(note: &Note) -> Unsup<Vec<String>> {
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

pub(super) fn file_links(note: &Note) -> Vec<Link> {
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

pub(super) fn split_name(path: &str) -> (&str, &str, &str) {
    let name = basename(path);
    match name.rfind('.') {
        Some(d) if d > 0 => (name, &name[..d], &name[d + 1..]),
        _ => (name, name, ""),
    }
}

pub(super) fn file_field(note: &Note, k: &str, who: Who) -> Unsup<V> {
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

pub(super) fn link_path(l: &Link, cx: &Cx) -> Option<String> {
    if let Some(p) = &l.path {
        return Some(p.clone());
    }
    let t = l.target.split('#').next().unwrap_or("");
    cx.files.resolve_wiki(t, l.from.as_deref().unwrap_or("")).map(str::to_string)
}

pub(super) fn link_key(l: &Link, cx: &Cx) -> String {
    match link_path(l, cx) {
        Some(p) => format!("p:{p}"),
        None => {
            let t = l.target.split('#').next().unwrap_or("").trim().to_lowercase();
            let last = t.rsplit('/').next().unwrap_or("");
            format!("t:{}", last.strip_suffix(".md").unwrap_or(last))
        }
    }
}

pub(super) fn to_link(v: &V, cx: &Cx, from: Option<&str>) -> Unsup<Link> {
    if let V::Link(l) = v {
        return Ok((**l).clone());
    }
    Ok(Link::new(&str_of(v)?, None, Some(from.unwrap_or(&cx.cur.path).to_string())))
}

pub(super) fn to_date(v: &V, cx: &Cx) -> Unsup<Option<D>> {
    let d = match v {
        V::Date(d) => Some(*d),
        V::Str(s) => match parse_date(s) {
            Err(_) if cx.full.is_some() => None,
            r => r?,
        },
        V::Num(n) => Some(D::Abs(*n as i64)),
        _ => None,
    };
    Ok(match (d, cx.full) {
        (Some(d), Some(f)) => Some(f.local(d)),
        _ => d,
    })
}

/// Collator `{numeric: true, sensitivity: 'base'}`. Without `any`, only for the characters every
/// locale orders alike (letters, digits, spaces), and 422 otherwise; with it, for all: accents don't
/// count, and æ, ø and å come after z.
pub(super) fn collate(a: &str, b: &str, any: bool) -> Unsup<f64> {
    const PUNCT: &str = "_-,;:!?.'\"()[]{}@*/\\&#%`^+<=>|~$";
    const SPACE: u8 = 0;
    const SIGN: u8 = 1;
    const NUMBER: u8 = 2;
    const LETTER: u8 = 3;
    fn toks(s: &str, any: bool) -> Unsup<Vec<(u8, String)>> {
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
                out.push((NUMBER, if d.is_empty() { "0".into() } else { d.to_string() }));
                continue;
            }
            i += 1;
            if ch == ' ' {
                out.push((SPACE, String::new()));
            } else if ch.is_ascii_alphabetic() && c.get(i) != Some(&'\u{30a}') {
                out.push((LETTER, ch.to_ascii_lowercase().to_string()));
            } else if !any {
                return Err(format!("ordering text containing {ch:?}"));
            } else {
                match ch {
                    'æ' | 'Æ' => out.push((LETTER, "z1".into())),
                    'ø' | 'Ø' => out.push((LETTER, "z2".into())),
                    'å' | 'Å' | 'a' | 'A' => out.push((LETTER, "z3".into())),
                    _ => out.extend(crate::search::fold(&ch.to_string()).chars().map(|f| match PUNCT.chars().position(|p| p == f) {
                        _ if f.is_whitespace() => (SPACE, String::new()),
                        Some(n) => (SIGN, char::from(n as u8 + 1).to_string()),
                        None if f.is_alphanumeric() => (LETTER, f.to_string()),
                        None => (SIGN, f.to_string()),
                    })),
                }
            }
        }
        Ok(out)
    }
    let (x, y) = (toks(a, any)?, toks(b, any)?);
    for (p, q) in x.iter().zip(&y) {
        let o = p.0.cmp(&q.0).then_with(|| if p.0 == NUMBER { p.1.len().cmp(&q.1.len()).then_with(|| p.1.cmp(&q.1)) } else { p.1.cmp(&q.1) });
        if o != std::cmp::Ordering::Equal {
            return Ok(if o == std::cmp::Ordering::Less { -1.0 } else { 1.0 });
        }
    }
    Ok(sign(x.len() as f64 - y.len() as f64))
}

pub(super) fn sign(x: f64) -> f64 {
    if x > 0.0 {
        1.0
    } else if x < 0.0 {
        -1.0
    } else {
        x
    }
}

/// bases.js `cmp`: Some(sign) (possibly NaN) or None when incomparable.
pub(super) fn cmp(a: &V, b: &V, cx: &Cx) -> Unsup<Option<f64>> {
    if matches!(a, V::Null) || matches!(b, V::Null) {
        return Ok(None);
    }
    if matches!(a, V::Date(_)) || matches!(b, V::Date(_)) {
        let (Some(x), Some(y)) = (to_date(a, cx)?, to_date(b, cx)?) else { return Ok(None) };
        return match (x, y) {
            (D::Local(p, _), D::Local(q, _)) | (D::Abs(p), D::Abs(q)) => Ok(Some(sign((p - q) as f64))),
            _ => Err("comparing a local date with an absolute one (time zone dependent)".into()),
        };
    }
    if matches!(a, V::Dur(..)) || matches!(b, V::Dur(..)) {
        return Ok(parse_dur(a).zip(parse_dur(b)).map(|(x, y)| sign(dur_total(x) - dur_total(y))));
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
        return Ok(Some(collate(&str_of(a)?, &str_of(b)?, cx.full.is_some())?));
    }
    Ok(None)
}

pub(super) fn eq(a: &V, b: &V, cx: &Cx) -> Unsup<bool> {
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
        && let Some(c) = cmp(a, b, cx)? {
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

pub(super) fn ev(e: &E, cx: &Cx) -> Unsup<V> {
    match e {
        E::Lit(v) => Ok(v.clone()),
        E::Arr(a) => Ok(V::List(a.iter().map(|x| ev(x, cx)).collect::<Unsup<_>>()?)),
        E::Id(n) if cx.vars.iter().any(|(k, _)| k == n) => Ok(cx.vars.iter().rev().find(|(k, _)| k == n).unwrap().1.clone()),
        E::Id(n) => Ok(match n.as_str() {
            "note" => V::Ns(NsKind::Note, Who::Cur),
            "file" => V::Ns(NsKind::File, Who::Cur),
            "this" => V::Ns(NsKind::This, Who::This),
            "formula" if cx.full.is_some() => V::Ns(NsKind::Formula, Who::Cur),
            "formula" => return Err("formulas in filters".into()),
            _ => prop(cx.cur, n),
        }),
        E::Un(op, a) => {
            let a = ev(a, cx)?;
            Ok(if *op == '!' {
                V::Bool(!truthy(&a))
            } else if let V::Num(n) = a {
                V::Num(-n)
            } else if let V::Dur(ms, mo) = a {
                V::Dur(-ms, -mo)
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
                "<" | ">" | "<=" | ">=" => Ok(V::Bool(match cmp(&a, &b, cx)? {
                    None => false,
                    Some(c) => match *op {
                        "<" => c < 0.0,
                        ">" => c > 0.0,
                        "<=" => c <= 0.0,
                        _ => c >= 0.0,
                    },
                })),
                _ => arith(op, &a, &b, cx),
            }
        }
    }
}

pub(super) fn arith(op: &str, a: &V, b: &V, cx: &Cx) -> Unsup<V> {
    if matches!(a, V::Null) || matches!(b, V::Null) {
        return Ok(V::Null);
    }
    if matches!(a, V::Date(_)) || matches!(b, V::Date(_)) || matches!(a, V::Dur(..)) {
        let Some(f) = cx.full else { return Err("date arithmetic".into()) };
        return date_arith(op, a, b, f, cx);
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

pub(super) fn member(o: &V, k: &str, cx: &Cx) -> Unsup<V> {
    match o {
        V::Null => Ok(V::Null),
        V::Ns(kind, who) => {
            let note = cx.note(*who);
            match kind {
                NsKind::Note => Ok(prop(note, k)),
                NsKind::File => file_value(note, k, *who, cx),
                NsKind::Formula => formula(k, cx),
                NsKind::This => Ok(match k {
                    "file" => V::Ns(NsKind::File, *who),
                    "note" => V::Ns(NsKind::Note, *who),
                    _ => prop(note, k),
                }),
            }
        }
        V::Str(s) if k == "length" => Ok(V::Num(s.encode_utf16().count() as f64)),
        V::List(l) if k == "length" => Ok(V::Num(l.len() as f64)),
        V::Date(d) => match cx.full {
            Some(f) => Ok(date_part(f.local(*d), k).map_or_else(|| cx.odd(format!("Unknown property \"{k}\" on date")), V::Num)),
            None => Err(format!("date property .{k}")),
        },
        V::Dur(ms, mo) => Ok(dur_part(dur_total((*ms, *mo)), k).map_or_else(|| cx.odd(format!("Unknown property \"{k}\" on duration")), V::Num)),
        V::Link(l) if k == "path" => Ok(link_path(l, cx).map_or(V::Null, V::Str)),
        V::Link(l) if k == "display" => Ok(V::Str(l.text())),
        V::Obj(m) => {
            let lk = k.to_lowercase();
            Ok(m.iter().find(|(x, _)| x == k).or_else(|| m.iter().find(|(x, _)| x.to_lowercase() == lk)).map(|(_, v)| v.clone()).unwrap_or(V::Null))
        }
        o => Ok(cx.odd(format!("Unknown property \"{k}\" on {}", type_name(o)))),
    }
}

pub(super) fn call(f: &E, args: &[E], cx: &Cx) -> Unsup<V> {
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
                    V::Date(d) => match cx.full {
                        Some(f) => V::Num(f.abs(*d) as f64),
                        None => return Err("number() of a local date".into()),
                    },
                    V::Dur(ms, mo) => V::Num(dur_total((*ms, *mo))),
                    V::Str(s) if !s.trim().is_empty() => js_to_number(s).map_or(V::Null, V::Num),
                    _ => V::Null,
                }),
                _ => match cx.full {
                    Some(f) => full_function(name, &a, f, cx),
                    None => Err(format!("function {name}()")),
                },
            }
        }
        E::Mem(o, m) => {
            let o = ev(o, cx)?;
            if matches!(m.as_str(), "map" | "filter" | "reduce") {
                return each(&o, m, args, cx);
            }
            method(&o, m, &all()?, cx)
        }
        _ => Ok(cx.odd("That is not a function".into())),
    }
}

pub(super) fn tag_norm(t: &str) -> String {
    t.strip_prefix('#').unwrap_or(t).to_lowercase()
}

pub(super) fn flat(a: &[V]) -> Vec<V> {
    a.iter().flat_map(|x| if let V::List(l) = x { l.clone() } else { vec![x.clone()] }).collect()
}

pub(super) fn method(o: &V, k: &str, a: &[V], cx: &Cx) -> Unsup<V> {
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
    if let Some(f) = cx.full
        && let Some(v) = full_method(o, k, a, f, cx)?
    {
        return Ok(v);
    }
    if matches!(o, V::Date(_)) && cx.full.is_none() {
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
            _ => cx.odd(format!("Unknown method \"{k}()\" on {}", type_name(o))),
        };
        return Ok(r);
    }
    Ok(cx.odd(format!("Unknown method \"{k}()\" on {}", type_name(o))))
}

// ---------- filters

/// A compiled filter tree (`and`/`or`/`not` groups over expressions).
pub(super) enum F {
    True,
    False,
    All(Vec<F>),
    Any(Vec<F>),
    None_(Vec<F>),
    Expr(E),
}

pub(super) fn arr(y: &Y) -> Vec<&Y> {
    match y {
        Y::Null => Vec::new(),
        Y::List(l) => l.iter().collect(),
        other => vec![other],
    }
}

pub(super) fn compile_filter(f: Option<&Y>, full: Option<&Full>) -> Unsup<F> {
    let Some(f) = f else { return Ok(F::True) };
    Ok(match f {
        Y::Null => F::True,
        Y::List(l) => F::All(l.iter().map(|x| compile_filter(Some(x), full)).collect::<Unsup<_>>()?),
        Y::Map(_) => {
            let group = |k: &str| -> Unsup<Option<Vec<F>>> {
                f.get(k).map(|v| arr(v).into_iter().map(|x| compile_filter(Some(x), full)).collect::<Unsup<Vec<_>>>()).transpose()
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
                if full.is_none() {
                    check(&e)?;
                }
                F::Expr(e)
            }
            // A syntax error evaluates to null in JS: the filter fails.
            Err(d) => {
                if let Some(f) = full {
                    f.note(format!("filter {:?}: {d}", y_string(other)));
                }
                F::False
            }
        },
    })
}

pub(super) fn test(f: &F, cx: &Cx) -> Unsup<bool> {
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
