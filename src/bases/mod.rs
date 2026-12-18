//! `GET /api/base-rows`: the rows of a `.base` view embedded in a page-shared note.
//!
//! A page share may not list the vault's front matter (`/api/props` is 403), but
//! the owner embedded `![[X.base]]` in the shared note, so its visitors may see
//! that view's rows. The view's filters are evaluated here, with a port of the
//! subset of `web/bases.js` they need (same null-safety, case and link rules),
//! and only the front matter lines the view displays are returned. Anything
//! outside the subset is answered with 422 instead of unfiltered rows.
//!
//! The port lives beside this file: `yaml` (the YAML subset), `fm` (front matter entries) and `expr`
//! (values, dates, expressions and filters). Here: new rows, views and the endpoint.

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

mod expr;
mod fm;
mod yaml;

pub(crate) use expr::*;
pub(crate) use fm::*;
pub(crate) use yaml::*;

// ============================================================ new rows

/// A YAML scalar for a front matter value (`yq` in bases.js): plain when that reads back as the
/// same string, else JSON-quoted.
/// The `aliases` of a note's front matter (`fm` without its `---` lines): a list or one string.
pub fn fm_aliases(fm: &str) -> Vec<String> {
    match yaml::yaml(fm).v.get("aliases") {
        Some(yaml::Y::List(l)) => l.iter().map(yaml::y_string).collect(),
        Some(v @ yaml::Y::Str(_)) => vec![yaml::y_string(v)],
        _ => Vec::new(),
    }
}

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

/// The view asked for: `#<position>` (views can share a name), else the first with that name,
/// else a bare position, else the first.
fn pick_view(views: &[Y], want: Option<&str>) -> usize {
    let Some(w) = want else { return 0 };
    if let Some(n) = w.strip_prefix('#').and_then(|n| n.trim().parse::<usize>().ok()) {
        return if n < views.len() { n } else { 0 };
    }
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
