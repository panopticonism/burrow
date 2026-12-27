//! A database's property changed for the whole database: renamed, retyped or deleted in every row
//! (and template) and in its base, in one go. The server's side of what the web app does
//! (md.js `renameFm` / `retypeFm` / `removeFm`, bases.js `renameInExpr` / `renamePropInBase` /
//! `removePropFromBase`), for the MCP tools; keep the two in step.

use serde_json::Value;

use crate::bases::{FmEnt, FmKind, Y, fm_key, fm_model, js_num, wiki_only, yaml, yaml_str};

// ---------- front matter ----------

/// The byte range of the front matter's inner text (between its fences), if the page has one.
fn fm_range(text: &str) -> Option<(usize, usize)> {
    let first = text.split_inclusive('\n').next()?;
    if !first.ends_with('\n') || first.trim_end() != "---" {
        return None;
    }
    let mut at = first.len();
    for l in text[at..].split_inclusive('\n') {
        let t = l.trim_end();
        if t == "---" || t == "..." {
            return Some((first.len(), at));
        }
        at += l.len();
    }
    None
}

/// A page's front matter (its inner text) and what follows it.
pub fn split_fm(text: &str) -> Option<(&str, &str)> {
    let (a, b) = fm_range(text)?;
    let close = text[b..].split_inclusive('\n').next().map_or(0, str::len);
    Some((&text[a..b], &text[b + close..]))
}

/// `text` with its front matter changed by `f` (None: nothing to change).
pub fn with_fm(text: &str, f: impl Fn(&str) -> Option<String>) -> Option<String> {
    let (a, b) = fm_range(text)?;
    let inner = f(&text[a..b])?;
    Some(format!("{}{inner}{}", &text[..a], &text[b..]))
}

/// The entries with their byte offsets in `inner`, or None outside the editable subset.
fn ents(inner: &str) -> Option<Vec<(usize, FmEnt)>> {
    let mut pos = 0;
    let mut out = Vec::new();
    for e in fm_model(inner)? {
        let i = pos + inner[pos..].find(&e.lines)?;
        pos = i + e.lines.len();
        out.push((i, e));
    }
    Some(out)
}

/// The names of a page's properties (none where they're outside the editable subset).
pub fn props_of(text: &str) -> Vec<String> {
    split_fm(text).and_then(|(i, _)| ents(i)).map(|es| es.into_iter().map(|(_, e)| e.key).collect()).unwrap_or_default()
}

/// A property name the front matter can hold as written (md.js `fmKeyOk`).
pub fn key_ok(k: &str) -> bool {
    !k.is_empty() && k == k.trim() && !k.contains(['\n', '\r']) && fm_key(&format!("{k}:")).is_some_and(|(x, v)| x == k && v.is_empty())
}

/// Property `from` renamed `to` (and its `from.options` list); None when it has no `from`, or a `to` already.
pub fn rename_fm(inner: &str, from: &str, to: &str) -> Option<String> {
    let es = ents(inner)?;
    if !es.iter().any(|(_, e)| e.key == from) || es.iter().any(|(_, e)| e.key == to) {
        return None;
    }
    let (of, ot) = (format!("{from}.options"), format!("{to}.options"));
    let keep_opts = es.iter().any(|(_, e)| e.key == ot);
    let mut out = inner.to_string();
    for (i, e) in es.iter().rev() {
        let nk = if e.key == from {
            to
        } else if e.key == of && !keep_opts {
            ot.as_str()
        } else {
            continue;
        };
        out.replace_range(*i..*i + e.key.len(), nk);
    }
    Some(out)
}

/// Property `key` (and its `key.options` list) removed; None when it has none.
pub fn remove_fm(inner: &str, key: &str) -> Option<String> {
    let es = ents(inner)?;
    if !es.iter().any(|(_, e)| e.key == key) {
        return None;
    }
    let opts = format!("{key}.options");
    let mut out = inner.to_string();
    for (i, e) in es.iter().rev() {
        if e.key == key || e.key == opts {
            out.replace_range(*i..*i + e.lines.len(), "");
        }
    }
    Some(out)
}

/// The front matter with `props` (`key`, its lines) set: in place where it has the key, else at the end.
/// None: outside the editable subset.
pub fn set_fm(inner: &str, props: &[(String, String)]) -> Option<String> {
    let eol = if inner.contains("\r\n") { "\r\n" } else { "\n" };
    let mut out = inner.to_string();
    for (key, lines) in props {
        let lines = format!("{}{eol}", lines.trim_end().replace("\r\n", "\n").replace('\n', eol));
        match ents(&out)?.into_iter().find(|(_, e)| e.key == *key) {
            Some((i, e)) => out.replace_range(i..i + e.lines.len(), &lines),
            None => {
                if !out.is_empty() && !out.ends_with('\n') {
                    out.push_str(eol);
                }
                out.push_str(&lines);
            }
        }
    }
    Some(out)
}

/// `page` with the properties of front matter `from` added to its own; an empty one doesn't replace
/// a value. None: either is outside the editable subset.
pub fn merge_fm(page: &str, from: &str) -> Option<String> {
    let has = |k: &str| split_fm(page).and_then(|(i, _)| ents(i)).is_some_and(|es| es.iter().any(|(_, e)| e.key == k));
    let props: Vec<(String, String)> = ents(from)?.into_iter().filter(|(_, e)| !matches!(e.kind, FmKind::Empty) || !has(&e.key)).map(|(_, e)| (e.key, e.lines)).collect();
    match split_fm(page) {
        Some((inner, _)) => {
            let next = set_fm(inner, &props)?;
            with_fm(page, |_| Some(next.clone()))
        }
        None => Some(format!("---\n{}---\n{page}", set_fm("", &props)?)),
    }
}

/// The front matter with the properties in `order` in that order, in the places they take up now
/// (md.js `orderFm`): the others, comments, blank lines and `x.options` lists stay where they are,
/// and every line is kept as it is. None: nothing moves.
pub fn order_fm(inner: &str, order: &[String]) -> Option<String> {
    let es = ents(inner)?;
    let rank = |k: &str| if k.ends_with(".options") { None } else { order.iter().position(|o| o == k) };
    let slots: Vec<&(usize, FmEnt)> = es.iter().filter(|(_, e)| rank(&e.key).is_some()).collect();
    let mut sorted = slots.clone();
    sorted.sort_by_key(|(_, e)| rank(&e.key));
    if sorted.iter().zip(&slots).all(|(a, b)| a.0 == b.0) {
        return None;
    }
    let mut out = String::with_capacity(inner.len());
    let mut at = 0;
    for ((i, e), (_, put)) in slots.iter().map(|x| (&x.0, &x.1)).zip(sorted.iter().map(|x| (&x.0, &x.1))) {
        out.push_str(&inner[at..*i]);
        out.push_str(&put.lines);
        at = i + e.lines.len();
    }
    out.push_str(&inner[at..]);
    Some(out)
}

fn is_date(v: &str) -> bool {
    let b = v.as_bytes();
    b.len() == 10 && b.iter().enumerate().all(|(i, c)| if i == 4 || i == 7 { *c == b'-' } else { c.is_ascii_digit() })
}

fn is_datetime(v: &str) -> bool {
    v.len() >= 16 && v.is_char_boundary(10) && is_date(&v[..10]) && matches!(v.as_bytes()[10], b'T' | b' ') && {
        let t = v.as_bytes();
        t[11].is_ascii_digit() && t[12].is_ascii_digit() && t[13] == b':' && t[14].is_ascii_digit() && t[15].is_ascii_digit()
    }
}

fn is_number(v: &str) -> bool {
    let v = v.strip_prefix(['-', '+']).unwrap_or(v);
    let (a, b) = v.split_once('.').unwrap_or((v, "0"));
    !a.is_empty() && !b.is_empty() && a.bytes().all(|c| c.is_ascii_digit()) && b.bytes().all(|c| c.is_ascii_digit())
}

/// md.js `propType`: empty list link bool date datetime number text.
fn prop_type(e: &FmEnt) -> &'static str {
    match &e.kind {
        FmKind::Empty => "empty",
        FmKind::List(_) => "list",
        FmKind::Scalar(v, plain) => {
            if wiki_only(v) {
                "link"
            } else if *plain && (v.eq_ignore_ascii_case("true") || v.eq_ignore_ascii_case("false")) {
                "bool"
            } else if *plain && is_date(v) {
                "date"
            } else if *plain && is_datetime(v) {
                "datetime"
            } else if *plain && is_number(v) {
                "number"
            } else {
                "text"
            }
        }
    }
}

/// md.js `plainOk`: a scalar that reads back as itself unquoted.
fn plain_ok(v: &str) -> bool {
    let Some(c) = v.chars().next() else { return false };
    let after = v[c.len_utf8()..].chars().next();
    !(c.is_whitespace() || "[]{}&*!|>%@`'\"#,".contains(c))
        && !("-?:".contains(c) && matches!(after, None | Some(' ' | '\t')))
        && !(v.contains(" #") || v.contains("\t#") || v.contains(": ") || v.contains(":\t") || v.ends_with(':') || v.ends_with(char::is_whitespace))
        && !v.contains(['\n', '\r', '\t'])
        && !(v.eq_ignore_ascii_case("null") || v == "~")
}

/// md.js `yQuote` for plain (or double-quoted when `dq`) values.
fn y_quote(v: &str, dq: bool) -> String {
    if dq || !plain_ok(v) {
        let mut s = String::from("\"");
        for c in v.chars() {
            match c {
                '\\' | '"' => {
                    s.push('\\');
                    s.push(c);
                }
                '\n' => s.push_str("\\n"),
                '\r' => s.push_str("\\r"),
                '\t' => s.push_str("\\t"),
                _ => s.push(c),
            }
        }
        s.push('"');
        s
    } else {
        v.to_string()
    }
}

/// The item indent this file's block lists use (md.js `listInd`).
fn list_indent(es: &[(usize, FmEnt)]) -> String {
    es.iter()
        .find_map(|(_, x)| match &x.kind {
            FmKind::List(_) => x.lines.split_inclusive('\n').nth(1).map(|l| l[..l.len() - l.trim_start_matches([' ', '\t']).len()].to_string()),
            _ => None,
        })
        .unwrap_or_else(|| "  ".into())
}

/// `key`'s lines in front matter `inner`, holding `v`: text, a number, true or false, a list of those,
/// or nothing. Text that would read back as a number or a checkbox is quoted.
fn value_lines(inner: &str, key: &str, v: &Value) -> Result<String, String> {
    let one = |v: &Value| match v {
        Value::Bool(b) => Ok(b.to_string()),
        Value::Number(n) => Ok(n.as_f64().map_or_else(|| n.to_string(), js_num)),
        Value::String(s) => Ok(y_quote(s, is_number(s) || s.eq_ignore_ascii_case("true") || s.eq_ignore_ascii_case("false"))),
        _ => Err(format!("{key}: a value must be text, a number, true or false, a list of those, or null.")),
    };
    Ok(match v {
        Value::Null => format!("{key}:"),
        Value::String(s) if s.is_empty() => format!("{key}:"),
        Value::Array(l) if l.is_empty() => format!("{key}:"),
        Value::Array(l) => {
            let ind = ents(inner).map_or_else(|| "  ".into(), |es| list_indent(&es));
            let items: Vec<String> = l.iter().map(|x| Ok(format!("\n{ind}- {}", one(x)?))).collect::<Result<_, String>>()?;
            format!("{key}:{}", items.concat())
        }
        v => format!("{key}: {}", one(v)?),
    })
}

/// A page with `props` set, its front matter made if it has none. A name it has in another case is
/// that property.
pub fn set_values(text: &str, props: &[(String, Value)]) -> Result<String, String> {
    let odd = "This page's properties are written in a way Burrow can't change one by one. Read the page and use edit_note.";
    let inner = split_fm(text).map(|(i, _)| i);
    let es = ents(inner.unwrap_or("")).ok_or(odd)?;
    let mut set = Vec::new();
    for (k, v) in props {
        let k = k.trim();
        let key = es.iter().find(|(_, e)| e.key == k).or_else(|| es.iter().find(|(_, e)| e.key.to_lowercase() == k.to_lowercase())).map_or(k, |(_, e)| e.key.as_str());
        if !key_ok(key) {
            return Err(format!("{key:?} can't be a property name."));
        }
        set.push((key.to_string(), value_lines(inner.unwrap_or(""), key, v)?));
    }
    match inner {
        Some(i) => {
            let next = set_fm(i, &set).ok_or(odd)?;
            Ok(with_fm(text, |_| Some(next.clone())).unwrap_or_else(|| text.to_string()))
        }
        None => {
            let eol = if text.contains("\r\n") { "\r\n" } else { "\n" };
            let fm = set_fm("", &set).ok_or(odd)?.replace('\n', eol);
            Ok(format!("---{eol}{fm}---{eol}{text}"))
        }
    }
}

/// Property `key` converted to the column type `ty` (a base's: number select multiselect checkbox
/// date), as md.js `retypeFm`: values already of that kind, empty ones, links, and ones that don't
/// convert are left alone (None).
pub fn retype_fm(inner: &str, key: &str, ty: &str) -> Option<String> {
    let to = match ty {
        "number" => "number",
        "select" => "select",
        "multiselect" => "multi",
        "checkbox" => "bool",
        "date" => "date",
        _ => return None,
    };
    let es = ents(inner)?;
    let (i, e) = es.iter().find(|(_, e)| e.key == key)?;
    let kind = prop_type(e);
    if kind == "empty" || kind == "link" || matches!(&e.kind, FmKind::List(v) if v.iter().any(|x| wiki_only(x))) {
        return None;
    }
    let already: &[&str] = match to {
        "number" => &["number"],
        "bool" => &["bool"],
        "date" => &["date", "datetime"],
        "select" => &["text", "number"],
        _ => &["list"],
    };
    if already.contains(&kind) {
        return None;
    }
    let vals: Vec<String> = match &e.kind {
        FmKind::List(v) => v.clone(),
        FmKind::Empty => Vec::new(),
        FmKind::Scalar(s, _) => vec![s.clone()],
    };
    let items: Vec<String> = if matches!(e.kind, FmKind::List(_)) {
        vals.clone()
    } else {
        vals.iter().flat_map(|x| x.split(',')).map(|x| x.trim().to_string()).filter(|x| !x.is_empty()).collect()
    };
    let first = vals.first().map(|x| x.trim()).unwrap_or("");
    let eol = if inner.contains("\r\n") { "\r\n" } else { "\n" };
    let dq = matches!(&e.kind, FmKind::Scalar(_, false));
    let lines = match to {
        "number" => {
            let n: f64 = first.chars().filter(|c| !c.is_whitespace()).collect::<String>().replacen(',', ".", 1).parse().ok().filter(|n: &f64| n.is_finite())?;
            if first.is_empty() {
                return None;
            }
            format!("{key}: {}{eol}", js_num(n))
        }
        "select" => format!("{key}: {}{eol}", y_quote(items.first()?, dq)),
        "bool" => {
            let t = ["true", "yes", "y", "1", "x", "on", "done", "checked"].contains(&first.to_lowercase().as_str());
            format!("{key}: {t}{eol}")
        }
        "date" => {
            if !(is_date(first) || is_datetime(first)) {
                return None;
            }
            format!("{key}: {first}{eol}")
        }
        _ => {
            if items.is_empty() {
                return None;
            }
            let ind = list_indent(&es);
            let mut s = format!("{key}:{eol}");
            for it in &items {
                s.push_str(&format!("{ind}- {}{eol}", y_quote(it, false)));
            }
            s
        }
    };
    let mut out = inner.to_string();
    // the entry's last line may lack a newline only at the very end of the text
    let ends_nl = e.lines.ends_with('\n');
    let lines = if ends_nl { lines } else { lines.strip_suffix(eol).unwrap_or(&lines).to_string() };
    out.replace_range(*i..*i + e.lines.len(), &lines);
    Some(out)
}

// ---------- expressions ----------

const NS_IDS: [&str; 4] = ["note", "file", "formula", "this"];

fn is_ident(s: &str) -> bool {
    let mut c = s.chars();
    c.next().is_some_and(|f| f.is_alphabetic() || f == '_' || f == '$')
        && c.all(|x| x.is_alphanumeric() || x == '_' || x == '$')
        && !NS_IDS.contains(&s)
        && !["true", "false", "null"].contains(&s)
}

#[derive(Debug)]
enum T {
    Id(String),
    Str(String),
    Op(char),
    Other,
}

/// (token, start, end) of an expression, enough to find property names.
fn scan(src: &str) -> Option<Vec<(T, usize, usize)>> {
    let mut out = Vec::new();
    let mut it = src.char_indices().peekable();
    while let Some((i, c)) = it.next() {
        if c.is_whitespace() {
            continue;
        }
        if c == '"' || c == '\'' {
            let mut v = String::new();
            let mut end = None;
            while let Some((j, d)) = it.next() {
                if d == '\\' {
                    if let Some((_, e)) = it.next() {
                        v.push(e);
                    }
                } else if d == c {
                    end = Some(j + 1);
                    break;
                } else {
                    v.push(d);
                }
            }
            out.push((T::Str(v), i, end?));
        } else if c.is_alphabetic() || c == '_' || c == '$' {
            let mut end = i + c.len_utf8();
            while let Some(&(j, d)) = it.peek() {
                if !(d.is_alphanumeric() || d == '_' || d == '$') {
                    break;
                }
                end = j + d.len_utf8();
                it.next();
            }
            out.push((T::Id(src[i..end].to_string()), i, end));
        } else if c.is_ascii_digit() {
            let mut end = i + 1;
            while let Some(&(j, d)) = it.peek() {
                if !(d.is_ascii_alphanumeric() || d == '.') {
                    break;
                }
                end = j + d.len_utf8();
                it.next();
            }
            out.push((T::Other, i, end));
        } else {
            out.push((T::Op(c), i, i + c.len_utf8()));
        }
    }
    Some(out)
}

/// An expression with note property `from` renamed `to` (bare `from`, `note.from`, `note["from"]`).
pub fn rename_in_expr(src: &str, from: &str, to: &str) -> String {
    if from == to || NS_IDS.contains(&from) {
        return src.to_string();
    }
    let Some(t) = scan(src) else { return src.to_string() };
    let q = serde_json::to_string(to).unwrap_or_default();
    let (bare, note) = if is_ident(to) { (to.to_string(), format!("note.{to}")) } else { (format!("note[{q}]"), format!("note[{q}]")) };
    let op = |k: Option<&(T, usize, usize)>, c: char| matches!(k, Some((T::Op(x), _, _)) if *x == c);
    let is_note = |k: Option<&(T, usize, usize)>| matches!(k, Some((T::Id(x), _, _)) if x == "note");
    let mut edits: Vec<(usize, usize, String)> = Vec::new();
    for (i, (tok, a, z)) in t.iter().enumerate() {
        let prev = i.checked_sub(1).and_then(|j| t.get(j));
        let prev2 = i.checked_sub(2).and_then(|j| t.get(j));
        let prev3 = i.checked_sub(3).and_then(|j| t.get(j));
        match tok {
            T::Id(x) if x == from => {
                if op(prev, '.') {
                    if is_note(prev2) && !op(prev3, '.') {
                        edits.push((prev2.unwrap().1, *z, note.clone()));
                    }
                } else if !op(t.get(i + 1), '(') {
                    edits.push((*a, *z, bare.clone()));
                }
            }
            T::Str(x) if x == from && op(prev, '[') && is_note(prev2) && op(t.get(i + 1), ']') => {
                edits.push((prev2.unwrap().1, t[i + 1].2, note.clone()));
            }
            _ => {}
        }
    }
    let mut s = src.to_string();
    for (a, z, r) in edits.into_iter().rev() {
        s.replace_range(a..z, &r);
    }
    s
}

// ---------- the base ----------

fn yq_key(k: &str) -> String {
    let ok = k.chars().next().is_some_and(|c| !c.is_whitespace() && !"#'\"[]{},&*!|>%@`-".contains(c))
        && !k[k.chars().next().map_or(0, char::len_utf8)..].contains([':', '#'])
        && !k.ends_with(char::is_whitespace);
    if ok { k.to_string() } else { serde_json::to_string(k).unwrap_or_default() }
}

fn yval(v: &Y) -> String {
    match v {
        Y::Null => "null".into(),
        Y::Bool(b) => b.to_string(),
        Y::Num(n) => js_num(*n),
        Y::Str(s) => yaml_str(s),
        // nested values are emitted by `emit`
        Y::List(_) | Y::Map(_) => "null".into(),
    }
}

/// bases.js `emit`: `key: value` as block YAML lines.
fn emit(key: &str, v: &Y, ind: usize, off: usize) -> Vec<String> {
    let head = format!("{}{}:", " ".repeat(ind), yq_key(key));
    match v {
        Y::List(l) if l.is_empty() => vec![format!("{head} []")],
        Y::List(l) => std::iter::once(head).chain(l.iter().flat_map(|x| emit_item(x, ind + off))).collect(),
        Y::Map(m) if m.is_empty() => vec![format!("{head} {{}}")],
        Y::Map(m) => std::iter::once(head).chain(m.iter().flat_map(|(k, x)| emit(k, x, ind + 2, 2))).collect(),
        Y::Null => vec![head],
        other => vec![format!("{head} {}", yval(other))],
    }
}

fn emit_item(x: &Y, ind: usize) -> Vec<String> {
    let sp = " ".repeat(ind);
    match x {
        Y::Map(m) if !m.is_empty() => {
            let mut ls: Vec<String> = m.iter().flat_map(|(k, v)| emit(k, v, ind + 2, 2)).collect();
            ls[0] = format!("{sp}- {}", &ls[0][ind + 2..]);
            ls
        }
        Y::List(l) => vec![format!("{sp}- [{}]", l.iter().map(yval).collect::<Vec<_>>().join(", "))],
        other => vec![format!("{sp}- {}", yval(other))],
    }
}

fn get<'a>(m: &'a [(String, Y)], k: &str) -> Option<&'a Y> {
    m.iter().find(|(x, _)| x == k).map(|(_, v)| v)
}

fn set(m: &mut Vec<(String, Y)>, k: &str, v: Option<Y>) {
    match (m.iter().position(|(x, _)| x == k), v) {
        (Some(i), Some(v)) => m[i].1 = v,
        (Some(i), None) => {
            m.remove(i);
        }
        (None, Some(v)) => m.push((k.to_string(), v)),
        (None, None) => {}
    }
}

fn as_list(y: &Y) -> Vec<Y> {
    match y {
        Y::Null => Vec::new(),
        Y::List(l) => l.clone(),
        other => vec![other.clone()],
    }
}

/// The top-level entries of a base whose value in `next` differs, rewritten (None removes one);
/// a new one goes before `views`, else at the end.
fn rewrite(text: &str, next: &[(String, Option<Y>)]) -> String {
    let doc = yaml(text);
    let Y::Map(cur) = &doc.v else { return text.to_string() };
    let cr = if text.contains("\r\n") { "\r" } else { "" };
    let mut lines: Vec<String> = text.split('\n').map(str::to_string).collect();
    let mut todo: Vec<(usize, usize, Vec<String>)> = Vec::new();
    for (k, v) in next {
        let was = get(cur, k);
        if was == v.as_ref() {
            continue;
        }
        let new: Vec<String> = v.as_ref().map(|v| emit(k, v, 0, 2).into_iter().map(|l| l + cr).collect()).unwrap_or_default();
        match doc.entries.iter().find(|(x, _, _)| x == k) {
            Some((_, a, z)) => todo.push((*a, *z, new)),
            None if !new.is_empty() => {
                let at = doc.entries.iter().find(|(x, _, _)| x == "views").map(|e| e.1).unwrap_or_else(|| if lines.last().is_some_and(|l| l.is_empty()) { lines.len() - 1 } else { lines.len() });
                todo.push((at, at, new));
            }
            None => {}
        }
    }
    // from the bottom up; at the same line a replaced entry goes before a new one is put in front of it
    todo.sort_by_key(|t| std::cmp::Reverse((t.0, t.1)));
    for (a, z, mut new) in todo {
        let z = z.min(lines.len());
        if z >= lines.len() && !lines.last().is_some_and(|l| l.ends_with('\r'))
            && let Some(last) = new.last_mut()
        {
            *last = last.trim_end_matches('\r').to_string();
        }
        lines.splice(a..z, new);
    }
    lines.join("\n")
}

fn map_of(y: Option<&Y>) -> Option<Vec<(String, Y)>> {
    match y {
        Some(Y::Map(m)) => Some(m.clone()),
        _ => None,
    }
}

/// A base with note property `from` renamed `to` everywhere it's used (bases.js `renamePropInBase`):
/// its settings (without the old display name), every view's columns, sort, grouping, card image
/// and widths, rollups over it, and the filters and formulas.
pub fn rename_in_base(text: &str, from: &str, to: &str) -> String {
    let doc = yaml(text);
    let Y::Map(c) = &doc.v else { return text.to_string() };
    if from == to || from.is_empty() || to.is_empty() {
        return text.to_string();
    }
    let nf = format!("note.{from}");
    let id = |x: &str| if x == from { to.to_string() } else if x == nf { format!("note.{to}") } else { x.to_string() };
    fn ex(y: &Y, f: &dyn Fn(&str) -> String) -> Y {
        match y {
            Y::List(l) => Y::List(l.iter().map(|x| ex(x, f)).collect()),
            Y::Map(m) => Y::Map(m.iter().map(|(k, v)| (k.clone(), ex(v, f))).collect()),
            Y::Str(s) => Y::Str(f(s)),
            o => o.clone(),
        }
    }
    let rn = |s: &str| rename_in_expr(s, from, to);
    let mut next: Vec<(String, Option<Y>)> = Vec::new();
    if let Some(props) = map_of(get(c, "properties")) {
        let mut out: Vec<(String, Y)> = Vec::new();
        for (k, v) in &props {
            let mut v = v.clone();
            if let Y::Map(m) = &mut v
                && let Some(Y::Map(r)) = get(m, "rollup").cloned()
                && let Some(Y::Str(rel)) = get(&r, "relation")
                && (rel == from || *rel == nf)
            {
                let mut r = r.clone();
                set(&mut r, "relation", Some(Y::Str(id(rel))));
                set(m, "rollup", Some(Y::Map(r)));
            }
            let nk = id(k);
            if nk == *k || props.iter().any(|(x, _)| *x == nk) {
                out.push((k.clone(), v));
                continue;
            }
            if let Y::Map(m) = &mut v {
                set(m, "displayName", None);
                if m.is_empty() {
                    continue;
                }
            }
            out.push((nk, v));
        }
        next.push(("properties".into(), Some(Y::Map(out))));
    }
    if let Some(f) = get(c, "filters") {
        next.push(("filters".into(), Some(ex(f, &rn))));
    }
    if let Some(m) = map_of(get(c, "formulas")) {
        next.push(("formulas".into(), Some(Y::Map(m.into_iter().map(|(k, v)| (k, if let Y::Str(s) = &v { Y::Str(rn(s)) } else { v })).collect()))));
    }
    if let Some(Y::List(views)) = get(c, "views") {
        let vs = views
            .iter()
            .map(|v| {
                let Y::Map(m) = v else { return v.clone() };
                let mut w = m.clone();
                if let Some(Y::List(o)) = get(m, "order") {
                    set(&mut w, "order", Some(Y::List(o.iter().map(|x| if let Y::Str(s) = x { Y::Str(id(s)) } else { x.clone() }).collect())));
                }
                if let Some(s) = get(m, "sort").filter(|s| **s != Y::Null) {
                    let l = as_list(s)
                        .into_iter()
                        .map(|x| match x {
                            Y::Str(s) => Y::Str(id(&s)),
                            Y::Map(mut e) => {
                                if let Some(Y::Str(p)) = get(&e, "property").cloned() {
                                    set(&mut e, "property", Some(Y::Str(id(&p))));
                                }
                                Y::Map(e)
                            }
                            o => o,
                        })
                        .collect();
                    set(&mut w, "sort", Some(Y::List(l)));
                }
                match get(m, "groupBy") {
                    Some(Y::Map(g)) => {
                        let mut g = g.clone();
                        if let Some(Y::Str(p)) = get(&g, "property").cloned() {
                            set(&mut g, "property", Some(Y::Str(id(&p))));
                        }
                        set(&mut w, "groupBy", Some(Y::Map(g)));
                    }
                    Some(Y::Str(s)) => set(&mut w, "groupBy", Some(Y::Str(id(s)))),
                    _ => {}
                }
                if let Some(Y::Str(s)) = get(m, "image") {
                    set(&mut w, "image", Some(Y::Str(id(s))));
                }
                if let Some(Y::Map(z)) = get(m, "columnSize") {
                    set(&mut w, "columnSize", Some(Y::Map(z.iter().map(|(k, n)| (id(k), n.clone())).collect())));
                }
                if let Some(f) = get(m, "filters").filter(|f| **f != Y::Null) {
                    set(&mut w, "filters", Some(ex(f, &rn)));
                }
                Y::Map(w)
            })
            .collect();
        next.push(("views".into(), Some(Y::List(vs))));
    }
    rewrite(text, &next)
}

/// A base with note property `key` deleted (bases.js `removePropFromBase`): its settings, and its
/// place in every view's columns, sort, grouping, card image and widths. Filters and formulas stay.
pub fn remove_from_base(text: &str, key: &str) -> String {
    let doc = yaml(text);
    let Y::Map(c) = &doc.v else { return text.to_string() };
    let nk = format!("note.{key}");
    let is = |x: &str| x == key || x == nk;
    let mut next: Vec<(String, Option<Y>)> = Vec::new();
    if let Some(props) = map_of(get(c, "properties")) {
        let p: Vec<(String, Y)> = props.into_iter().filter(|(k, _)| !is(k)).collect();
        next.push(("properties".into(), (!p.is_empty()).then_some(Y::Map(p))));
    }
    if let Some(Y::List(views)) = get(c, "views") {
        let vs = views
            .iter()
            .map(|v| {
                let Y::Map(m) = v else { return v.clone() };
                let mut w = m.clone();
                if let Some(Y::List(o)) = get(m, "order") {
                    set(&mut w, "order", Some(Y::List(o.iter().filter(|x| !matches!(x, Y::Str(s) if is(s))).cloned().collect())));
                }
                if let Some(s) = get(m, "sort").filter(|s| **s != Y::Null) {
                    let l: Vec<Y> = as_list(s)
                        .into_iter()
                        .filter(|x| match x {
                            Y::Str(s) => !is(s),
                            Y::Map(e) => !matches!(get(e, "property"), Some(Y::Str(p)) if is(p)),
                            _ => true,
                        })
                        .collect();
                    set(&mut w, "sort", (!l.is_empty()).then_some(Y::List(l)));
                }
                let g = match get(m, "groupBy") {
                    Some(Y::Map(g)) => matches!(get(g, "property"), Some(Y::Str(p)) if is(p)),
                    Some(Y::Str(s)) => is(s),
                    _ => false,
                };
                if g {
                    set(&mut w, "groupBy", None);
                }
                if matches!(get(m, "image"), Some(Y::Str(s)) if is(s)) {
                    set(&mut w, "image", None);
                }
                if let Some(Y::Map(z)) = get(m, "columnSize") {
                    let z: Vec<(String, Y)> = z.iter().filter(|(k, _)| !is(k)).cloned().collect();
                    set(&mut w, "columnSize", (!z.is_empty()).then_some(Y::Map(z)));
                }
                Y::Map(w)
            })
            .collect();
        next.push(("views".into(), Some(Y::List(vs))));
    }
    rewrite(text, &next)
}

/// A base with note property `key`'s column type set to `ty` (`properties[key].type`).
pub fn set_type_in_base(text: &str, key: &str, ty: &str) -> String {
    let doc = yaml(text);
    let Y::Map(c) = &doc.v else { return text.to_string() };
    let nk = format!("note.{key}");
    let mut props = map_of(get(c, "properties")).unwrap_or_default();
    let id = props.iter().map(|(k, _)| k.clone()).find(|k| *k == key || *k == nk).unwrap_or_else(|| key.to_string());
    let mut m = map_of(get(&props, &id)).unwrap_or_default();
    set(&mut m, "type", Some(Y::Str(ty.to_string())));
    set(&mut props, &id, Some(Y::Map(m)));
    rewrite(text, &[("properties".into(), Some(Y::Map(props)))])
}

/// A base with setting `k` of property `key` put to `v`.
pub fn set_setting(text: &str, key: &str, k: &str, v: Y) -> String {
    let doc = yaml(text);
    let Y::Map(c) = &doc.v else { return text.to_string() };
    let mut props = map_of(get(c, "properties")).unwrap_or_default();
    let mut m = map_of(get(&props, key)).unwrap_or_default();
    set(&mut m, k, Some(v));
    set(&mut props, key, Some(Y::Map(m)));
    rewrite(text, &[("properties".into(), Some(Y::Map(props)))])
}

/// What to change in a view; None leaves a part as it is.
#[derive(Default)]
pub struct ViewEdit {
    pub name: Option<String>,
    pub kind: Option<String>,
    pub columns: Option<Vec<String>>,
    /// "": no filter of its own.
    pub filter: Option<String>,
    pub sort: Option<Vec<(String, bool)>>,
    /// "": not grouped.
    pub group_by: Option<(String, bool)>,
    /// 0: every row.
    pub limit: Option<u64>,
}

/// A base with view `i` changed, or with a new one at the end (None).
pub fn edit_view(text: &str, i: Option<usize>, e: &ViewEdit) -> String {
    let doc = yaml(text);
    let Y::Map(c) = &doc.v else { return text.to_string() };
    let by = |(k, desc): &(String, bool)| Y::Map(vec![("property".into(), Y::Str(k.clone())), ("direction".into(), Y::Str(if *desc { "DESC" } else { "ASC" }.into()))]);
    let mut views = crate::bases::view_list(&doc.v);
    if get(c, "views").is_none() && i.is_none() {
        views.clear();
    }
    let mut v = match i {
        Some(i) => map_of(views.get(i)).unwrap_or_default(),
        None => vec![("type".into(), Y::Str("table".into()))],
    };
    if let Some(k) = &e.kind {
        set(&mut v, "type", Some(Y::Str(k.clone())));
    }
    if let Some(n) = &e.name {
        set(&mut v, "name", Some(Y::Str(n.clone())));
    }
    if let Some(f) = &e.filter {
        set(&mut v, "filters", (!f.is_empty()).then(|| Y::Map(vec![("and".into(), Y::List(vec![Y::Str(f.clone())]))])));
    }
    if let Some(g) = &e.group_by {
        set(&mut v, "groupBy", (!g.0.is_empty()).then(|| by(g)));
    }
    if let Some(l) = &e.columns {
        set(&mut v, "order", (!l.is_empty()).then(|| Y::List(l.iter().cloned().map(Y::Str).collect())));
    }
    if let Some(l) = &e.sort {
        set(&mut v, "sort", (!l.is_empty()).then(|| Y::List(l.iter().map(by).collect())));
    }
    if let Some(n) = e.limit {
        set(&mut v, "limit", (n > 0).then_some(Y::Num(n as f64)));
    }
    match i {
        Some(i) if i < views.len() => views[i] = Y::Map(v),
        _ => views.push(Y::Map(v)),
    }
    rewrite(text, &[("views".into(), Some(Y::List(views)))])
}

/// Whether a base's filters or formulas use note property `key`.
pub fn used_in_base(text: &str, key: &str) -> bool {
    let doc = yaml(text);
    let Y::Map(c) = &doc.v else { return false };
    let mut srcs = Vec::new();
    fn walk(y: &Y, out: &mut Vec<String>) {
        match y {
            Y::List(l) => l.iter().for_each(|x| walk(x, out)),
            Y::Map(m) => m.iter().for_each(|(_, x)| walk(x, out)),
            Y::Str(s) => out.push(s.clone()),
            _ => {}
        }
    }
    for k in ["filters", "formulas"] {
        if let Some(y) = get(c, k) {
            walk(y, &mut srcs);
        }
    }
    if let Some(Y::List(vs)) = get(c, "views") {
        for v in vs {
            if let Y::Map(m) = v
                && let Some(f) = get(m, "filters")
            {
                walk(f, &mut srcs);
            }
        }
    }
    let probe = format!("{key}\u{1}");
    srcs.iter().any(|s| rename_in_expr(s, key, &probe) != *s)
}

#[cfg(test)]
mod tests {

    #[test]
    fn rewrite_keeps_a_new_entry_put_where_a_replaced_one_starts() {
        let text = "journal: true\nviews:\n  - type: table\n    name: Days\n";
        let views = Y::List(vec![Y::Map(vec![("type".into(), Y::Str("table".into())), ("name".into(), Y::Str("All".into()))])]);
        let next = [("formulas".to_string(), Some(Y::Map(vec![("n".into(), Y::Str("1".into()))]))), ("views".to_string(), Some(views))];
        assert_eq!(rewrite(text, &next), "journal: true\nformulas:\n  n: \"1\"\nviews:\n  - type: table\n    name: All\n");
    }
    use super::*;

    #[test]
    fn views_change() {
        let base = "filters: 'x'\nviews:\n  - type: table\n    name: All\n    limit: 5\n  - type: cards\n    name: Cards\nother: 1\n";
        let e = ViewEdit { columns: Some(vec!["file.name".into(), "status".into()]), filter: Some("status == \"Open\"".into()), sort: Some(vec![("due".into(), true)]), limit: Some(0), ..Default::default() };
        let all = "  - type: table\n    name: All\n    filters:\n      and:\n        - \"status == \\\"Open\\\"\"\n    order:\n      - file.name\n      - status\n    sort:\n      - property: due\n        direction: DESC\n";
        assert_eq!(edit_view(base, Some(0), &e), format!("filters: 'x'\nviews:\n{all}  - type: cards\n    name: Cards\nother: 1\n"));
        let off = ViewEdit { columns: Some(vec![]), filter: Some(String::new()), sort: Some(vec![]), ..Default::default() };
        assert_eq!(edit_view(&edit_view(base, Some(0), &e), Some(0), &off), base.replace("    limit: 5\n", ""));
        let new = ViewEdit { name: Some("Late".into()), group_by: Some(("status".into(), false)), ..Default::default() };
        assert_eq!(edit_view("filters: 'x'\n", None, &new), "filters: 'x'\nviews:\n  - type: table\n    name: Late\n    groupBy:\n      property: status\n      direction: ASC\n");
        assert!(edit_view(base, None, &new).contains("    name: Cards\n  - type: table\n    name: Late\n"));
    }

    #[test]
    fn values_are_set() {
        use serde_json::json;
        let set = |t: &str, k: &str, v: Value| set_values(t, &[(k.to_string(), v)]).unwrap();
        let page = "---\nStatus: Open\ntags:\n- a\n---\nText\n";
        assert_eq!(set(page, "status", json!("Done: yes")), "---\nStatus: \"Done: yes\"\ntags:\n- a\n---\nText\n");
        assert_eq!(set(page, "tags", json!(["b", "c d", 3])), "---\nStatus: Open\ntags:\n- b\n- c d\n- 3\n---\nText\n");
        assert_eq!(set(page, "tags", json!(null)), "---\nStatus: Open\ntags:\n---\nText\n");
        for (v, want) in [(json!(4.5), "4.5"), (json!(3.0), "3"), (json!(true), "true"), (json!("true"), "\"true\""), (json!("12"), "\"12\""), (json!("2026-12-27"), "2026-12-27"), (json!("[[Ann]]"), "\"[[Ann]]\""), (json!("two\nlines"), "\"two\\nlines\"")] {
            assert_eq!(set("Text", "x", v), format!("---\nx: {want}\n---\nText"));
        }
        assert_eq!(set("a\r\nb", "x", json!(1)), "---\r\nx: 1\r\n---\r\na\r\nb");
        assert!(set_values(page, &[("x".into(), json!({ "a": 1 }))]).is_err());
        assert!(set_values(page, &[("a: b".into(), json!(1))]).is_err());
        assert!(set_values("---\na:\n  b: 1\n---\n", &[("x".into(), json!(1))]).is_err());
    }

    #[test]
    fn front_matter_merges() {
        let page = "---\n# keep\nstatus: To read\ntags:\n  - book\nrating:\n---\nText\n";
        assert_eq!(merge_fm(page, "status: Reading\nrating:\ntags: [a, b]\nyear: 1961\n").unwrap(), "---\n# keep\nstatus: Reading\ntags: [a, b]\nrating:\nyear: 1961\n---\nText\n");
        assert_eq!(merge_fm("Text\n", "a: 1\n").unwrap(), "---\na: 1\n---\nText\n");
        assert_eq!(merge_fm("---\r\na: 1\r\n---\r\n", "l:\n  - x\n").unwrap(), "---\r\na: 1\r\nl:\r\n  - x\r\n---\r\n");
        assert_eq!(merge_fm("---\n---\nT", "a: 1\n").unwrap(), "---\na: 1\n---\nT");
        assert_eq!(split_fm("---\na: 1\n---\nT"), Some(("a: 1\n", "T")));
    }

    #[test]
    fn rows_reorder() {
        let o = |v: &[&str]| v.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        let fm = "title: A\n# a comment\ntags:\n  - x\n  - \"y\"\nstatus: Done\nstatus.options: [Done, Open]\n\nrating: 5\n";
        let moved = order_fm(fm, &o(&["rating", "status", "tags", "title"])).unwrap();
        assert_eq!(moved, "rating: 5\n# a comment\nstatus: Done\ntags:\n  - x\n  - \"y\"\nstatus.options: [Done, Open]\n\ntitle: A\n");
        assert_eq!(order_fm(&moved, &o(&["title", "tags", "status", "rating"])).unwrap(), fm);
        assert_eq!(order_fm("b: 2\nz: 0\na: 1\n", &o(&["a", "b"])).unwrap(), "a: 1\nz: 0\nb: 2\n");
        assert_eq!(order_fm("a: 1\nb: 2\n", &o(&["a", "b"])), None);
        assert_eq!(order_fm("a: 1\r\nb: 2\r\n", &o(&["b", "a"])).unwrap(), "b: 2\r\na: 1\r\n");
    }

    #[test]
    fn rows_change() {
        let fm = "status: Open\nstatus.options: [Open, Done]\ndue: soon\ntags: a, b\nn: \"5\"\nlist:\n    - x\n";
        assert_eq!(rename_fm(fm, "status", "state").unwrap(), fm.replace("status", "state"));
        assert_eq!(rename_fm(fm, "nope", "x"), None);
        assert_eq!(rename_fm(fm, "status", "due"), None);
        assert_eq!(remove_fm(fm, "status").unwrap(), "due: soon\ntags: a, b\nn: \"5\"\nlist:\n    - x\n");
        assert_eq!(remove_fm(fm, "nope"), None);
        assert_eq!(retype_fm(fm, "tags", "multiselect").unwrap(), fm.replace("tags: a, b\n", "tags:\n    - a\n    - b\n"));
        assert_eq!(retype_fm(fm, "n", "number").unwrap(), fm.replace("n: \"5\"", "n: 5"));
        assert_eq!(retype_fm(fm, "due", "date"), None);
        assert_eq!(retype_fm(fm, "status", "select"), None);
        assert_eq!(retype_fm(fm, "status", "text"), None);
        assert_eq!(retype_fm(fm, "status", "checkbox").unwrap(), fm.replace("status: Open", "status: false"));
        assert_eq!(retype_fm(fm, "list", "select").unwrap(), fm.replace("list:\n    - x\n", "list: x\n"));
        assert_eq!(retype_fm("x: \"[[A]]\"\n", "x", "number"), None);
        // a page: only its front matter changes
        let page = "---\r\nWritten: 2024\r\n---\r\nBody\r\n";
        assert_eq!(with_fm(page, |f| rename_fm(f, "Written", "written")).unwrap(), "---\r\nwritten: 2024\r\n---\r\nBody\r\n");
        assert_eq!(with_fm("no front matter", |f| rename_fm(f, "a", "b")), None);
        assert!(key_ok("Written") && key_ok("read on") && !key_ok("") && !key_ok(" a") && !key_ok("a: b") && !key_ok("#x"));
    }

    #[test]
    fn expressions() {
        let r = |s: &str| rename_in_expr(s, "status", "state");
        assert_eq!(r("status == \"Open\" && note.status != \"x\" && note[\"status\"]"), "state == \"Open\" && note.state != \"x\" && note.state");
        assert_eq!(r("statusx && list(status).map(value.status) && \"status\" && file.status"), "statusx && list(state).map(value.status) && \"status\" && file.status");
        assert_eq!(rename_in_expr("status == 1", "status", "read on"), "note[\"read on\"] == 1");
        assert_eq!(rename_in_expr("status(", "status", "x"), "status(");
        assert_eq!(rename_in_expr("file.name", "file", "x"), "file.name");
    }

    const BASE: &str = "filters:\n  and:\n    - file.inFolder(\"P\")\n    - due != null\nformulas:\n  Late: \"if(due < today(), \\\"late\\\")\"\nproperties:\n  due:\n    displayName: Due\n    type: date\n  status:\n    displayName: Status\n  formula.Hours:\n    rollup:\n      relation: tasks\n      property: hours\nviews:\n  - type: table\n    name: All\n    order:\n      - file.name\n      - due\n    sort:\n      - property: due\n        direction: ASC\n    columnSize:\n      note.due: 120\n  - type: list\n    name: By due\n    groupBy:\n      property: due\n      direction: ASC\n";

    #[test]
    fn base_rename() {
        let out = rename_in_base(BASE, "due", "deadline");
        let want = BASE
            // a rewritten filter is written quoted, as bases.js writes it
            .replace("    - file.inFolder(\"P\")\n    - due != null", "    - \"file.inFolder(\\\"P\\\")\"\n    - \"deadline != null\"")
            .replace("if(due <", "if(deadline <")
            .replace("  due:\n    displayName: Due\n", "  deadline:\n")
            .replace("      - due\n", "      - deadline\n")
            .replace("property: due", "property: deadline")
            .replace("note.due: 120", "note.deadline: 120");
        assert_eq!(out, want);
        let w = rename_in_base(BASE, "tasks", "work");
        assert!(w.contains("relation: work") && !w.contains("relation: tasks"));
        assert_eq!(rename_in_base(BASE, "nope", "x"), BASE);
        // a property whose only setting was its display name leaves `properties`
        assert_eq!(rename_in_base(BASE, "status", "state"), BASE.replace("  status:\n    displayName: Status\n", ""));
    }

    #[test]
    fn base_remove_and_type() {
        let out = remove_from_base(BASE, "due");
        assert!(!out.contains("  due:") && !out.contains("      - due\n") && !out.contains("property: due") && !out.contains("note.due") && !out.contains("groupBy"));
        assert!(out.contains("- due != null") && out.contains("if(due <"), "filters and formulas stay");
        assert!(used_in_base(BASE, "due") && !used_in_base(BASE, "status"));
        assert_eq!(remove_from_base(BASE, "nope"), BASE);
        let t = set_type_in_base(BASE, "status", "select");
        assert_eq!(t, BASE.replace("    displayName: Status\n", "    displayName: Status\n    type: select\n"));
        let fresh = set_type_in_base("filters:\n  and:\n    - file.ext == \"md\"\nviews:\n  - type: table\n", "n", "number");
        assert_eq!(fresh, "filters:\n  and:\n    - file.ext == \"md\"\nproperties:\n  n:\n    type: number\nviews:\n  - type: table\n");
    }
}
