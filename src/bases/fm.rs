//! Front matter entries, typed (a port of md.js fmModel / fmParse).

use super::*;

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
pub(super) fn y_scalar(v: &str) -> Option<(String, bool)> {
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
pub(super) fn y_flow(v: &str) -> Option<Vec<String>> {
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
