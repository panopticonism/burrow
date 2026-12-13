//! The YAML subset `.base` files and front matter use (a port of bases.js `yaml`).

use super::*;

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
    pub(super) fn is_map(&self) -> bool {
        matches!(self, Y::Map(_))
    }
}

pub(super) fn map_set(m: &mut Vec<(String, Y)>, k: String, v: Y) {
    if let Some(e) = m.iter_mut().find(|(x, _)| *x == k) {
        e.1 = v;
    } else {
        m.push((k, v));
    }
}

/// JS `String(v)` for YAML values.
pub(super) fn y_string(v: &Y) -> String {
    match v {
        Y::Null => "null".into(),
        Y::Bool(b) => b.to_string(),
        Y::Num(n) => js_num(*n),
        Y::Str(s) => s.clone(),
        Y::List(l) => l.iter().map(|x| if *x == Y::Null { String::new() } else { y_string(x) }).collect::<Vec<_>>().join(","),
        Y::Map(_) => "[object Object]".into(),
    }
}

pub(super) fn is_ws(c: char) -> bool {
    c.is_whitespace() || c == '\u{feff}'
}

/// YAML `scalar()`: null, booleans and numbers; anything else is a string.
pub(super) fn scalar(v: &str) -> Y {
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
pub(super) fn is_yaml_number(v: &str) -> bool {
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
pub(super) fn quoted(s: &[char], i: usize, bs: bool) -> Option<(String, usize)> {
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

pub(super) fn quoted_str(s: &str, bs: bool) -> Option<(String, usize)> {
    let c: Vec<char> = s.chars().collect();
    quoted(&c, 0, bs).map(|(v, i)| (v, c[..i].iter().map(|c| c.len_utf8()).sum()))
}

/// Inline `[…]` / `{…}` value starting at `s[i]`.
pub(super) fn flow(s: &[char], mut i: usize) -> Result<(Y, usize), String> {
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

pub(super) fn fold(b: &[String]) -> String {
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
pub(super) fn yaml_key(s: &str) -> Option<(String, Option<String>)> {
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

pub(super) struct Rec {
    pub(super) n: usize,
    pub(super) ind: usize,
    pub(super) dash: bool,
    pub(super) s: String,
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

pub(super) struct YP<'a> {
    pub(super) raw: &'a [String],
    pub(super) r: Vec<Rec>,
    pub(super) p: usize,
    pub(super) last: isize,
    pub(super) errors: Vec<String>,
}

impl YP<'_> {
    pub(super) fn take(&mut self) -> usize {
        let i = self.p;
        self.p += 1;
        self.last = self.last.max(self.r[i].n as isize);
        i
    }
    pub(super) fn err(&mut self, ri: usize, m: &str) {
        let n = self.r[ri].n;
        self.errors.push(format!("Line {}: {m}", n + 1));
    }
    pub(super) fn skip_line(&mut self) {
        let n = self.r[self.p].n;
        while self.p < self.r.len() && self.r[self.p].n == n {
            self.p += 1;
        }
    }
    pub(super) fn rest(&mut self, ri: usize, s: &[char], i: usize) {
        let t: String = s[i..].iter().collect();
        if !t.trim().is_empty() && !(t.starts_with(is_ws) && t.trim_start().starts_with('#')) {
            self.err(ri, "unexpected text after value");
        }
    }
    pub(super) fn is_key(&self, i: usize) -> bool {
        !self.r[i].dash && yaml_key(&self.r[i].s).is_some()
    }

    pub(super) fn inline(&mut self, ri: usize, s: &str, pind: isize) -> Y {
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

    pub(super) fn node(&mut self, ind: usize, pind: isize) -> (Y, Vec<(String, usize, usize)>) {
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

    pub(super) fn map(&mut self, ind: usize) -> (Y, Vec<(String, usize, usize)>) {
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

    pub(super) fn list(&mut self, ind: usize) -> Y {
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
pub(super) fn block_head(s: &str) -> Option<(char, char)> {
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
pub(super) fn strip_comment(s: &str) -> &str {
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
