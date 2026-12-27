//! The rest of the formula language, for Claude's queries: formulas, today() and date arithmetic,
//! durations, rollups. Dates are worked out in the account's time zone, as the app does in the browser's.

use std::cell::RefCell;
use std::collections::{BTreeSet, HashMap};

use jiff::tz::TimeZone;

use super::*;

const DAY: f64 = 864e5;
const DAY_MS: i64 = 86_400_000;

/// What a query knows beyond the row it's on.
pub(super) struct Full<'a> {
    pub(super) notes: &'a [Note],
    by_path: HashMap<&'a str, usize>,
    formulas: Vec<(String, Result<E, String>)>,
    zone: TimeZone,
    now: i64,
    /// What went wrong in the base's own formulas, once each.
    pub(super) problems: RefCell<BTreeSet<String>>,
    stack: RefCell<Vec<String>>,
    cache: RefCell<HashMap<(String, String), V>>,
}

impl<'a> Full<'a> {
    pub(super) fn new(notes: &'a [Note], config: &Y, zone: TimeZone, now: i64) -> Self {
        let formulas = match config.get("formulas") {
            Some(Y::Map(m)) => m.iter().filter(|(_, v)| *v != Y::Null).map(|(k, v)| (k.clone(), parse_expr(&y_string(v)))).collect(),
            _ => Vec::new(),
        };
        Full {
            notes,
            by_path: notes.iter().enumerate().map(|(i, n)| (n.path.as_str(), i)).collect(),
            formulas,
            zone,
            now,
            problems: RefCell::default(),
            stack: RefCell::default(),
            cache: RefCell::default(),
        }
    }

    pub(super) fn note(&self, why: String) {
        self.problems.borrow_mut().insert(why);
    }

    fn offset(&self, ms: i64) -> i64 {
        jiff::Timestamp::from_millisecond(ms).map_or(0, |t| self.zone.to_offset(t).seconds() as i64 * 1000)
    }

    /// An instant as the clock on the wall shows it.
    pub(super) fn local(&self, d: D) -> D {
        match d {
            D::Abs(ms) => D::Local(ms + self.offset(ms), false),
            d => d,
        }
    }

    pub(super) fn abs(&self, d: D) -> i64 {
        match d {
            D::Abs(ms) => ms,
            D::Local(ms, _) => ms - self.offset(ms - self.offset(ms)),
        }
    }
}

fn naive(d: D) -> (i64, bool) {
    match d {
        D::Local(ms, only) => (ms, only),
        D::Abs(ms) => (ms, false),
    }
}

pub(super) fn type_name(v: &V) -> &'static str {
    match v {
        V::Null => "null",
        V::Bool(_) => "boolean",
        V::Num(_) => "number",
        V::Str(_) => "string",
        V::List(_) => "list",
        V::Link(_) => "link",
        V::Date(_) => "date",
        V::Dur(..) => "duration",
        V::Obj(_) => "object",
        V::Ns(NsKind::Note, _) => "note",
        V::Ns(NsKind::File, _) => "file",
        V::Ns(NsKind::This, _) => "this",
        V::Ns(NsKind::Formula, _) => "formula",
    }
}

// ---------- durations

pub(super) fn dur_total((ms, mo): (f64, f64)) -> f64 {
    ms + mo * 2_629_746_000.0
}

pub(super) fn parse_dur(v: &V) -> Option<(f64, f64)> {
    let s = match v {
        V::Dur(ms, mo) => return Some((*ms, *mo)),
        V::Num(n) => return Some((*n, 0.0)),
        V::Str(s) => s.trim(),
        _ => return None,
    };
    if s.is_empty() {
        return None;
    }
    let unit = |u: &str| {
        Some(match u {
            "y" | "year" | "yr" => (0.0, 12.0),
            "M" | "mo" | "month" => (0.0, 1.0),
            "w" | "week" => (7.0 * DAY, 0.0),
            "d" | "day" => (DAY, 0.0),
            "h" | "hr" | "hour" => (36e5, 0.0),
            "m" | "min" | "minute" => (6e4, 0.0),
            "s" | "sec" | "second" => (1e3, 0.0),
            "ms" | "millisecond" => (1.0, 0.0),
            _ => return None,
        })
    };
    let (mut ms, mut mo, mut rest) = (0.0, 0.0, s);
    while !rest.is_empty() {
        let n = rest.find(|c: char| !(c.is_ascii_digit() || matches!(c, '.' | '-' | '+'))).unwrap_or(rest.len());
        let num: f64 = rest[..n].parse().ok().filter(|_| !rest[..n].ends_with('.'))?;
        let after = rest[n..].trim_start();
        let e = after.find(|c: char| !c.is_ascii_alphabetic()).unwrap_or(after.len());
        let (name, low) = (&after[..e], after[..e].to_ascii_lowercase());
        let u = unit(name).or_else(|| unit(low.strip_suffix('s').unwrap_or(&low))).or_else(|| if name.len() == 1 { unit(&low) } else { None })?;
        ms += num * u.0;
        mo += num * u.1;
        rest = after[e..].trim_start_matches(|c: char| c.is_whitespace() || c == ',');
    }
    Some((ms, mo))
}

pub(super) fn fmt_dur(ms: f64, mo: f64) -> String {
    let total = dur_total((ms, mo));
    let mut left = total.abs();
    let mut out = Vec::new();
    for (n, k) in [(DAY, "d"), (36e5, "h"), (6e4, "m"), (1e3, "s")] {
        if left >= n && out.len() < 2 {
            out.push(format!("{}{k}", (left / n).floor()));
            left %= n;
        }
    }
    if out.is_empty() { "0s".into() } else { format!("{}{}", if total < 0.0 { "-" } else { "" }, out.join(" ")) }
}

pub(super) fn dur_part(total: f64, k: &str) -> Option<f64> {
    let unit = match k {
        "days" => DAY,
        "hours" => 36e5,
        "minutes" => 6e4,
        "seconds" => 1e3,
        "milliseconds" => 1.0,
        _ => return None,
    };
    Some((total / unit).trunc() + 0.0)
}

// ---------- dates

pub(super) fn date_part(d: D, k: &str) -> Option<f64> {
    let (ms, _) = naive(d);
    let (y, m, day) = civil_from_days(ms.div_euclid(DAY_MS));
    let t = ms.rem_euclid(DAY_MS);
    Some(match k {
        "year" => y,
        "month" => m,
        "day" => day,
        "hour" => t / 3_600_000,
        "minute" => t / 60_000 % 60,
        "second" => t / 1000 % 60,
        "millisecond" => t % 1000,
        _ => return None,
    } as f64)
}

fn fmt_date(d: D, f: &str) -> String {
    const MON: [&str; 12] = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
    const WD: [&str; 7] = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
    let part = |k| date_part(d, k).unwrap_or(0.0) as i64;
    let (y, m, day, h) = (part("year"), part("month"), part("day"), part("hour"));
    let (mon, h12) = (MON[(m - 1) as usize], if h % 12 == 0 { 12 } else { h % 12 });
    let wd = WD[(naive(d).0.div_euclid(DAY_MS) + 4).rem_euclid(7) as usize];
    let tokens: [(&str, String); 19] = [
        ("YYYY", y.to_string()),
        ("YY", format!("{:02}", y % 100)),
        ("MMMM", mon.into()),
        ("MMM", mon[..3].into()),
        ("MM", format!("{m:02}")),
        ("M", m.to_string()),
        ("DD", format!("{day:02}")),
        ("D", day.to_string()),
        ("dddd", wd.into()),
        ("ddd", wd[..3].into()),
        ("HH", format!("{h:02}")),
        ("H", h.to_string()),
        ("hh", format!("{h12:02}")),
        ("h", h12.to_string()),
        ("mm", format!("{:02}", part("minute"))),
        ("ss", format!("{:02}", part("second"))),
        ("A", if h < 12 { "AM" } else { "PM" }.into()),
        ("a", if h < 12 { "am" } else { "pm" }.into()),
        ("", String::new()),
    ];
    let mut out = String::new();
    let mut rest = f;
    while let Some(c) = rest.chars().next() {
        if c == '['
            && let Some(j) = rest.find(']')
        {
            out.push_str(&rest[1..j]);
            rest = &rest[j + 1..];
            continue;
        }
        match tokens.iter().find(|(t, _)| !t.is_empty() && rest.starts_with(t)) {
            Some((t, v)) => {
                out.push_str(v);
                rest = &rest[t.len()..];
            }
            None => {
                out.push(c);
                rest = &rest[c.len_utf8()..];
            }
        }
    }
    out
}

fn add_dur(d: D, (ms, mo): (f64, f64), by: f64, f: &Full) -> D {
    let (mut t, only) = naive(f.local(d));
    if mo != 0.0 {
        let (y, m, day) = civil_from_days(t.div_euclid(DAY_MS));
        let total = y * 12 + m - 1 + (by * mo).trunc() as i64;
        t = (days_from_civil(total.div_euclid(12), total.rem_euclid(12) + 1, 1) + day - 1) * DAY_MS + t.rem_euclid(DAY_MS);
    }
    if ms % DAY == 0.0 {
        return D::Local(t + (by * ms) as i64, only);
    }
    f.local(D::Abs(f.abs(D::Local(t, only)) + (by * ms) as i64))
}

/// `arith` in bases.js where one side is a date or the left one a duration.
pub(super) fn date_arith(op: &str, a: &V, b: &V, f: &Full, cx: &Cx) -> Unsup<V> {
    let by = if op == "+" { 1.0 } else { -1.0 };
    if let V::Date(d) = a
        && matches!(op, "+" | "-")
    {
        let dur = parse_dur(b);
        if op == "-"
            && dur.is_none()
            && matches!(b, V::Date(_) | V::Str(_))
            && let Some(e) = to_date(b, cx)?
        {
            return Ok(V::Dur((f.abs(*d) - f.abs(e)) as f64, 0.0));
        }
        return Ok(dur.map_or(V::Null, |u| V::Date(add_dur(*d, u, by, f))));
    }
    if matches!(b, V::Date(_)) && op == "+" {
        return if matches!(a, V::Date(_)) { Ok(V::Null) } else { date_arith(op, b, a, f, cx) };
    }
    if let V::Dur(ms, mo) = a {
        if matches!(op, "+" | "-")
            && let Some((x, y)) = parse_dur(b)
        {
            return Ok(V::Dur(ms + by * x, mo + by * y));
        }
        if let V::Num(n) = b
            && (op == "*" || (op == "/" && *n != 0.0))
        {
            let k = if op == "*" { *n } else { 1.0 / n };
            return Ok(V::Dur(ms * k, mo * k));
        }
    }
    if op == "+" && (matches!(a, V::Str(_)) || matches!(b, V::Str(_))) {
        return Ok(V::Str(str_of(a)? + &str_of(b)?));
    }
    Ok(V::Null)
}

// ---------- formulas, functions and methods

/// `file.<k>` of a note, its times by the account's clock.
pub(super) fn file_value(note: &Note, k: &str, who: Who, cx: &Cx) -> Unsup<V> {
    Ok(match (file_field(note, k, who)?, cx.full) {
        (V::Date(d), Some(f)) => V::Date(f.local(d)),
        (V::Null, Some(_)) => cx.odd(format!("Unknown file property \"file.{k}\"")),
        (v, _) => v,
    })
}

pub(super) fn formula(name: &str, cx: &Cx) -> Unsup<V> {
    let Some(f) = cx.full else { return Err("formulas in filters".into()) };
    let key = (cx.cur.path.clone(), name.to_string());
    if let Some(v) = f.cache.borrow().get(&key) {
        return Ok(v.clone());
    }
    let Some((_, e)) = f.formulas.iter().find(|(k, _)| k == name) else { return Ok(cx.odd(format!("Unknown formula \"formula.{name}\""))) };
    if f.stack.borrow().iter().any(|s| s == name) {
        return Ok(cx.odd(format!("formula.{name} uses itself")));
    }
    let v = match e {
        Err(d) => cx.odd(format!("formula.{name}: {d}")),
        Ok(e) => {
            f.stack.borrow_mut().push(name.to_string());
            let r = ev(e, cx);
            f.stack.borrow_mut().pop();
            r?
        }
    };
    f.cache.borrow_mut().insert(key, v.clone());
    Ok(v)
}

/// A column's or sort's value on the row (`colValue` in bases.js).
pub(super) fn col_value(id: &str, cx: &Cx) -> V {
    let r = if let Some(k) = id.strip_prefix("file.") {
        file_value(cx.cur, k, Who::Cur, cx)
    } else if let Some(k) = id.strip_prefix("formula.") {
        formula(k, cx)
    } else {
        Ok(prop(cx.cur, prop_name(id)))
    };
    r.unwrap_or_else(|d| cx.odd(format!("{id}: can't be worked out here ({d})")))
}

/// `sortCmp` in bases.js: empty ones last, whichever the direction.
pub(super) fn sort_cmp(a: &V, b: &V, desc: bool, cx: &Cx) -> std::cmp::Ordering {
    use std::cmp::Ordering::*;
    match (is_empty(a), is_empty(b)) {
        (true, true) => return Equal,
        (true, false) => return Greater,
        (false, true) => return Less,
        _ => {}
    }
    let text = |v: &V| V::Str(str_of(v).unwrap_or_default());
    let flat = |v: &V| if matches!(v, V::List(_)) { text(v) } else { v.clone() };
    let by = |x: &V, y: &V| cmp(x, y, cx).ok().flatten().and_then(|c| c.partial_cmp(&0.0));
    let o = by(&flat(a), &flat(b)).unwrap_or_else(|| type_name(a).cmp(type_name(b)).then_with(|| by(&text(a), &text(b)).unwrap_or(Equal)));
    if desc { o.reverse() } else { o }
}

fn extreme(a: &[V], by: f64, cx: &Cx) -> Unsup<V> {
    let mut best = V::Null;
    for v in flat(a) {
        if !matches!(v, V::Null) && (matches!(best, V::Null) || cmp(&v, &best, cx)?.unwrap_or(0.0) * by > 0.0) {
            best = v;
        }
    }
    Ok(best)
}

pub(super) fn full_function(name: &str, a: &[V], f: &Full, cx: &Cx) -> Unsup<V> {
    let a0 = a.first().unwrap_or(&V::Null);
    Ok(match name {
        "now" => V::Date(f.local(D::Abs(f.now))),
        "today" => V::Date(D::Local(naive(f.local(D::Abs(f.now))).0.div_euclid(DAY_MS) * DAY_MS, true)),
        "date" => match a0 {
            V::Null => V::Null,
            V::Date(_) | V::Num(_) => to_date(a0, cx)?.map_or(V::Null, V::Date),
            x => to_date(&V::Str(str_of(x)?), cx)?.map_or(V::Null, V::Date),
        },
        "duration" => parse_dur(a0).map_or(V::Null, |(ms, mo)| V::Dur(ms, mo)),
        "max" => extreme(a, 1.0, cx)?,
        "min" => extreme(a, -1.0, cx)?,
        _ => cx.odd(format!("Unknown function \"{name}()\"")),
    })
}

/// `list.map(…)`, `filter(…)` and `reduce(…, start)`: the expression runs for each item.
pub(super) fn each(o: &V, k: &str, args: &[E], cx: &Cx) -> Unsup<V> {
    let l = match o {
        V::Null => return Ok(V::Null),
        V::List(l) => l,
        _ => return Ok(cx.odd(format!("Unknown method \"{k}()\" on {}", type_name(o)))),
    };
    let Some(x) = args.first() else { return Ok(cx.odd(format!("{k}() needs an expression"))) };
    let at = |v: &V, i: usize, acc: Option<V>| {
        let mut vars = cx.vars.clone();
        vars.push(("value", v.clone()));
        vars.push(("index", V::Num(i as f64)));
        vars.extend(acc.map(|a| ("acc", a)));
        ev(x, &Cx { vars, ..Cx::new(cx.cur, cx.this, cx.files, cx.base_path, cx.full) })
    };
    if k == "reduce" {
        let mut acc = args.get(1).map_or(Ok(V::Null), |e| ev(e, cx))?;
        for (i, v) in l.iter().enumerate() {
            acc = at(v, i, Some(acc))?;
        }
        return Ok(acc);
    }
    let mut out = Vec::new();
    for (i, v) in l.iter().enumerate() {
        let r = at(v, i, None)?;
        if k == "map" {
            out.push(r);
        } else if truthy(&r) {
            out.push(v.clone());
        }
    }
    Ok(V::List(out))
}

/// JS `slice(from, to)` over `len` items.
fn slice_of(len: usize, a: &[V]) -> std::ops::Range<usize> {
    let at = |v: Option<&V>, or: usize| match v {
        Some(V::Num(n)) if *n < 0.0 => (len as f64 + n.trunc()).max(0.0) as usize,
        Some(V::Num(n)) => (n.trunc() as usize).min(len),
        _ => or,
    };
    let (from, to) = (at(a.first(), 0), at(a.get(1), len));
    from..to.max(from)
}

/// JS `toFixed`: halves away from zero, where Rust rounds them to even.
fn to_fixed(n: f64, places: usize) -> String {
    let long = format!("{:.*}", places + 60, n.abs());
    let cut = long.len() - 60;
    let half = long[cut..].starts_with('5') && long[cut + 1..].bytes().all(|b| b == b'0');
    let up = if half { n.abs() + 0.1 * 0.1f64.powi(places as i32) } else { n.abs() };
    let s = format!("{up:.places$}");
    if n < 0.0 { format!("-{s}") } else { s }
}

/// The methods only `Full` has. None: not one of them.
pub(super) fn full_method(o: &V, k: &str, a: &[V], f: &Full, cx: &Cx) -> Unsup<Option<V>> {
    let a0 = a.first().unwrap_or(&V::Null);
    Ok(Some(match (o, k) {
        (V::Link(l), "asFile") => link_path(l, cx).and_then(|p| f.by_path.get(p.as_str()).copied()).map_or(V::Null, |i| V::Ns(NsKind::File, Who::At(i))),
        (V::Link(l), "linksTo") => {
            let note = link_path(l, cx).and_then(|p| f.by_path.get(p.as_str())).map(|i| &f.notes[*i]);
            let other = match a0 {
                V::Null => None,
                V::Ns(_, w) => Some(cx.note(*w).path.clone()),
                x => link_path(&to_link(x, cx, None)?, cx),
            };
            V::Bool(note.zip(other).is_some_and(|(n, p)| file_links(n).iter().any(|l| link_path(l, cx).as_deref() == Some(&p))))
        }
        (V::List(l), "sort") => {
            let mut l = l.clone();
            l.sort_by(|x, y| sort_cmp(x, y, false, cx));
            V::List(l)
        }
        (V::List(l), "reverse") => V::List(l.iter().rev().cloned().collect()),
        (V::List(l), "flat") => V::List(flat(l)),
        (V::List(l), "slice") => V::List(l[slice_of(l.len(), a)].to_vec()),
        (V::Date(d), "format") => V::Str(fmt_date(f.local(*d), &if matches!(a0, V::Null) { "YYYY-MM-DD".into() } else { str_of(a0)? })),
        (V::Date(d), "date") => V::Date(D::Local(naive(f.local(*d)).0.div_euclid(DAY_MS) * DAY_MS, true)),
        (V::Num(n), "toFixed") => V::Str(to_fixed(*n, if let V::Num(p) = a0 { p.clamp(0.0, 20.0) as usize } else { 0 })),
        (V::Num(n), "abs") => V::Num(n.abs()),
        (V::Num(n), "ceil") => V::Num(n.ceil()),
        (V::Num(n), "floor") => V::Num(n.floor()),
        (V::Str(_) | V::Link(_), "slice") => {
            let s = if let V::Link(l) = o { l.target.clone() } else { str_of(o)? };
            let u: Vec<u16> = s.encode_utf16().collect();
            V::Str(String::from_utf16_lossy(&u[slice_of(u.len(), a)]))
        }
        _ => return Ok(None),
    }))
}

// ---------- saved formulas

/// The columns whose value a formula gives and each page keeps (`computedCols` in bases.js).
pub(super) fn saved_cols(config: &Y) -> Vec<(String, String)> {
    let Some(Y::Map(p)) = config.get("properties") else { return Vec::new() };
    let one = |(id, m): &(String, Y)| match m.get("computed") {
        Some(Y::Str(e)) if !e.trim().is_empty() && !id.starts_with("file.") && !id.starts_with("formula.") => Some((id.strip_prefix("note.").unwrap_or(id).to_string(), e.clone())),
        _ => None,
    };
    p.iter().filter_map(one).collect()
}

/// A saved formula's value as a page can hold it (`fmValueOf` in bases.js).
fn as_saved(v: V) -> V {
    match v {
        V::Num(n) if n.is_finite() => V::Num((n * 1e6 + 0.5).floor() / 1e6),
        V::Num(_) => V::Null,
        v if is_empty(&v) => V::Null,
        V::List(l) => V::List(l.into_iter().filter(|x| !is_empty(x)).map(|x| if matches!(x, V::Link(_)) { x } else { V::Str(str_of(&x).unwrap_or_default()) }).collect()),
        V::Dur(ms, mo) => V::Str(fmt_dur(ms, mo)),
        v => v,
    }
}

/// The saved formulas' values that differ from what the rows of a folder's database hold
/// (`computeUpdates` in bases.js): (its place in `notes`, key, value).
pub(super) fn fresh_values(config: &Y, base: &str, notes: &[Note], files: &Files, zone: &TimeZone) -> Vec<(usize, String, V)> {
    let cols: Vec<(String, E)> = saved_cols(config).into_iter().filter_map(|(k, e)| Some((k, parse_expr(&e).ok()?))).collect();
    let dir = crate::notes::parent(base);
    let own = !dir.is_empty() && basename(dir) == basename(base).strip_suffix(".base").unwrap_or("");
    if cols.is_empty() || !own {
        return Vec::new();
    }
    let this = Note::bare(base);
    let full = Full::new(notes, config, zone.clone(), crate::util::now_ms() as i64);
    let mut out = Vec::new();
    for (i, n) in notes.iter().enumerate().filter(|(_, n)| crate::notes::is_at_or_under(&n.path, dir) && db_row(base, &n.path)) {
        for (k, e) in &cols {
            full.problems.take();
            let r = ev(e, &Cx::new(n, &this, files, base, Some(&full)));
            // a broken formula leaves the page's last value alone
            let (Ok(v), true) = (r, full.problems.borrow().is_empty()) else { continue };
            let (was, v) = (prop(n, k), as_saved(v));
            if !own_prop(n, k) || type_name(&was) != type_name(&v) || str_of(&was) != str_of(&v) {
                out.push((i, k.clone(), v));
            }
        }
    }
    out
}
