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
//! (values, dates, expressions and filters). `full` has the rest of the language, which only Claude's
//! queries use. Here: new rows, views and the endpoint.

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
use crate::shares::{Root, Scope};

/// Most rows one response carries.
pub const MAX_ROWS: usize = 2000;
/// Largest `.base` file evaluated.
const MAX_BASE: u64 = 1024 * 1024;

type Unsup<T> = Result<T, String>;

mod expr;
mod fm;
mod full;
mod yaml;

pub(crate) use expr::*;
pub(crate) use fm::*;
use full::*;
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

pub(crate) fn view_list(config: &Y) -> Vec<Y> {
    match config.get("views") {
        Some(Y::List(l)) if !l.is_empty() => l.iter().map(|v| if v.is_map() { v.clone() } else { Y::Map(Vec::new()) }).collect(),
        _ => vec![Y::Map(vec![("type".into(), Y::Str("table".into())), ("name".into(), Y::Str("Table".into()))])],
    }
}

fn view_names(views: &[Y]) -> Vec<String> {
    views.iter().enumerate().map(|(i, v)| v.get("name").filter(|n| **n != Y::Null).map_or_else(|| format!("View {}", i + 1), y_string)).collect()
}

/// Whether a base is a journal: its pages are days, named by date.
pub fn is_journal(text: &str) -> bool {
    yaml(text).v.get("journal") == Some(&Y::Bool(true))
}

/// The names of a base's views, in order.
pub fn views_of(text: &str) -> Vec<String> {
    view_names(&view_list(&yaml(text).v))
}

/// The columns view `i` shows, by their ids (the page's name when it doesn't say).
pub fn columns_of(text: &str, i: usize) -> Vec<String> {
    let config = yaml(text).v;
    let mut ids: Vec<String> = view_list(&config).get(i).and_then(|v| v.get("order")).map(|o| arr(o).into_iter().map(y_string).collect()).unwrap_or_default();
    if ids.is_empty() {
        ids = keys_of(&config, "properties");
    }
    if ids.is_empty() { vec!["file.name".into()] } else { ids }
}

fn keys_of(config: &Y, of: &str) -> Vec<String> {
    if let Some(Y::Map(m)) = config.get(of) { m.iter().map(|(k, _)| k.clone()).collect() } else { Vec::new() }
}

/// What a base's columns can be, besides the properties its rows have: the ones it has settings for
/// and its formulas.
pub fn known_columns(text: &str) -> Vec<String> {
    let config = yaml(text).v;
    let formulas = keys_of(&config, "formulas").into_iter().map(|k| format!("formula.{k}"));
    keys_of(&config, "properties").into_iter().map(|k| prop_name(&k).to_string()).chain(formulas).collect()
}

/// The view a `view=` parameter names: a name, else an index, else the first.
fn pick_view(views: &[Y], want: Option<&str>) -> usize {
    let Some(w) = want else { return 0 };
    let names = view_names(views);
    if let Some(i) = names.iter().position(|n| n == w) {
        return i;
    }
    match w.trim().parse::<usize>() {
        Ok(i) if i < views.len() => i,
        _ => 0,
    }
}

/// `propName`: `note.x`, `note["x"]` or a bare `x` → `x`.
pub(crate) fn prop_name(id: &str) -> &str {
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

/// Rows of the base `raw` embedded in the shared page `page` (see `Scope::page`), as `scope` sees them.
pub fn base_rows(st: &AppState, scope: &Scope, page: &Root, raw: &str, view: Option<&str>) -> ApiResult<Outcome> {
    if !page.is_page() {
        return Err(ApiError::bad("use /api/props"));
    }
    let files = links::page_files(&st.root, page)?;
    let Some(base_real) = embedded_base(st, page, raw, &files)? else {
        return Err(ApiError::not_found("not found"));
    };
    if scope.hidden(&base_real) {
        return Err(ApiError::not_found("not found"));
    }
    let abs = resolve(&st.root, &base_real)?;
    let meta = std::fs::metadata(&abs).map_err(|_| ApiError::not_found("not found"))?;
    if !meta.is_file() {
        return Err(ApiError::not_found("not found"));
    }
    if meta.len() > MAX_BASE {
        return Ok(Outcome::Unsupported("the .base file is too large".into()));
    }
    let text = String::from_utf8_lossy(&std::fs::read(&abs)?).into_owned();
    match evaluate(st, scope, &text, &base_real, &page.real, page.space().as_deref(), view)? {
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
fn evaluate(st: &AppState, scope: &Scope, text: &str, base_real: &str, this_real: &str, space: Option<&str>, view: Option<&str>) -> ApiResult<Unsup<Value>> {
    let doc = yaml(text);
    let config = if doc.v.is_map() { doc.v } else { Y::Map(Vec::new()) };
    let views = view_list(&config);
    let v = &views[pick_view(&views, view)];
    let prepared = (|| -> Unsup<(F, F, Need)> { Ok((compile_filter(config.get("filters"), None)?, compile_filter(v.get("filters"), None)?, view_needs(&config, v)?)) })();
    let (global, local, need) = match prepared {
        Ok(x) => x,
        Err(d) => return Ok(Err(d)),
    };
    // a shared page's tables never list what's in a password-locked folder; and what a table lists is up
    // to who made it, so one the caller can change lists only what they see anyway
    let locks = st.locks.all(st);
    let theirs = scope.can_edit_at(base_real);
    let listed = |p: &str| !locks.iter().any(|l| crate::notes::is_at_or_under(p, &l.path)) && (!theirs || scope.root_of(p).is_some());
    let mut list = Vec::new();
    let from = resolve(&st.root, space.unwrap_or(""))?;
    if from.is_dir() {
        notes::md_files(&from, space.unwrap_or(""), &mut list);
    }
    list.retain(|(p, _)| listed(p));
    let files = links::listed_files(&st.root, space, listed)?;
    // the filters name folders as the page's owner sees them
    let client = |p: &str| space.map_or_else(|| p.to_string(), |sp| links::space_client(sp, p));
    list.iter_mut().for_each(|(p, _)| *p = client(p));
    let (base, this_path) = (client(base_real), client(this_real));
    let notes: Vec<Note> = crate::props::rows(&st.root, list).into_iter().map(to_note).collect();
    let fallback;
    let this = match notes.iter().find(|n| n.path == this_path) {
        Some(n) => n,
        None => {
            fallback = Note::bare(&this_path);
            &fallback
        }
    };
    let mut rows = Vec::new();
    let mut truncated = false;
    for note in &notes {
        if !db_row(&base, &note.path) {
            continue;
        }
        let cx = Cx::new(note, this, &files, &base, None);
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
    /// None: every row of the base.
    pub view: Option<String>,
    pub views: Vec<String>,
    /// What the view shows as columns: properties, `formula.x` and `file.x`.
    pub columns: Vec<String>,
    /// (path, [(key, text)]) of each row.
    pub rows: Vec<(String, Vec<(String, String)>)>,
    /// How many rows the view shows at most.
    pub limit: Option<usize>,
    /// What's wrong in the base's own formulas, as the app would say it.
    pub problems: Vec<String>,
    /// Properties the asked filter or sort names that no row has.
    pub unknown: Vec<String>,
    /// Every property its rows have, empty ones too.
    pub props: Vec<String>,
}

/// A view's sort: (property, descending).
fn view_sort(v: &Y) -> Vec<(String, bool)> {
    let one = |s: &Y| match s {
        Y::Str(p) => Some((p.clone(), false)),
        Y::Map(_) => s.get("property").filter(|p| **p != Y::Null).map(|p| (y_string(p), s.get("direction").is_some_and(|d| y_string(d).to_lowercase().starts_with("desc")))),
        _ => None,
    };
    v.get("sort").map(arr).unwrap_or_default().into_iter().filter_map(one).collect()
}

/// Whether `src` can be a filter; what's wrong with it if not.
pub fn check_expr(src: &str) -> Result<(), String> {
    parse_expr(src).map(|_| ())
}

/// The properties a filter and sort name that none of `rows` has.
fn unknown_props(filter: Option<&E>, sort: &[(String, bool)], rows: &[Cx]) -> Vec<String> {
    let mut need = Need::default();
    if let Some(e) = filter {
        let _ = need_expr(e, None, &mut need, &mut Vec::new());
    }
    for (id, _) in sort {
        let _ = need_id(id, None, &mut need);
    }
    let mut out: Vec<String> = need.keys.into_iter().filter(|k| !["tag", "tags", "value", "index", "acc"].contains(&k.as_str())).collect();
    out.retain(|k| !rows.iter().any(|cx| cx.cur.props.iter().any(|(p, _)| p.to_lowercase() == *k)));
    out.sort();
    out
}

/// The properties of a base that a formula gives, each page keeping its value.
pub fn saved_formulas(text: &str) -> Vec<String> {
    saved_cols(&yaml(text).v).into_iter().map(|(k, _)| k).collect()
}

/// The values the rows' saved formulas should have where they have another: (path, key, value).
/// `only`: just this row.
pub fn saved_values(st: &AppState, scope: &Scope, text: &str, base: &str, zone: &jiff::tz::TimeZone, only: Option<&str>) -> ApiResult<Vec<(String, String, Value)>> {
    let config = yaml(text).v;
    if saved_cols(&config).is_empty() {
        return Ok(Vec::new());
    }
    let files = links::client_files(&st.root, scope)?;
    let list = crate::search::scope_files(&st.root, scope)?;
    let notes: Vec<Note> = crate::props::rows(&st.root, list).into_iter().map(to_note).collect();
    fn json_of(v: &V) -> Value {
        match v {
            V::Null => Value::Null,
            V::Bool(b) => json!(b),
            V::Num(n) => json!(n),
            V::Link(l) => json!(format!("[[{}]]", l.target)),
            V::List(l) => l.iter().map(json_of).collect(),
            v => json!(str_of(v).unwrap_or_default()),
        }
    }
    let fresh = fresh_values(&config, base, &notes, &files, zone).into_iter().map(|(i, k, v)| (notes[i].path.clone(), k, json_of(&v)));
    Ok(fresh.filter(|(p, _, _)| only.is_none_or(|o| o == p)).collect())
}

/// The names of the properties a base's rows have.
pub fn row_props(st: &AppState, scope: &Scope, text: &str, base: &str) -> ApiResult<Vec<String>> {
    let ask = Ask { filter: Some("true".into()), ..Default::default() };
    let q = query(st, scope, text, base, jiff::tz::TimeZone::UTC, &ask)?;
    Ok(q.map(|q| q.props).unwrap_or_default())
}

/// What to ask a base for: one of its views, or its rows by a filter and sort of one's own.
#[derive(Default)]
pub struct Ask {
    pub view: Option<String>,
    /// An expression the rows must pass too. Without a view, every row of the base is looked at.
    pub filter: Option<String>,
    /// (property, descending), instead of the view's sort.
    pub sort: Vec<(String, bool)>,
}

/// `base`: its path as the account in `scope` sees it, as are the rows' paths.
pub fn query(st: &AppState, scope: &Scope, text: &str, base: &str, zone: jiff::tz::TimeZone, ask: &Ask) -> ApiResult<Unsup<Query>> {
    let doc = yaml(text);
    let config = if doc.v.is_map() { doc.v } else { Y::Map(Vec::new()) };
    let views = view_list(&config);
    let names = view_names(&views);
    let extra = match ask.filter.as_deref().map(parse_expr) {
        Some(Err(d)) => return Ok(Err(format!("the filter isn't right: {d}"))),
        Some(Ok(e)) => Some(e),
        None => None,
    };
    let vi = pick_view(&views, ask.view.as_deref());
    let everything = Y::Map(Vec::new());
    let v = if extra.is_some() && ask.view.is_none() { &everything } else { &views[vi] };
    let files = links::client_files(&st.root, scope)?;
    let list = crate::search::scope_files(&st.root, scope)?;
    let mut notes: Vec<Note> = crate::props::rows(&st.root, list).into_iter().map(to_note).collect();
    // saved formulas as they are now: the pages get theirs when the table is opened in the app
    for (i, k, v) in fresh_values(&config, base, &notes, &files, &zone) {
        match notes[i].props.iter_mut().find(|(x, _)| *x == k) {
            Some(p) => p.1 = v,
            None => notes[i].props.push((k, v)),
        }
    }
    let this = Note::bare(base);
    let full = Full::new(&notes, &config, zone, crate::util::now_ms() as i64);
    let (global, local) = match (compile_filter(config.get("filters"), Some(&full)), compile_filter(v.get("filters"), Some(&full))) {
        (Ok(g), Ok(l)) => (g, l),
        (Err(d), _) | (_, Err(d)) => return Ok(Err(d)),
    };
    let mut hits: Vec<Cx> = Vec::new();
    for note in &notes {
        if !db_row(base, &note.path) {
            continue;
        }
        let cx = Cx::new(note, &this, &files, base, Some(&full));
        match test(&global, &cx).and_then(|g| if g { test(&local, &cx) } else { Ok(false) }) {
            Ok(true) => hits.push(cx),
            Ok(false) => {}
            Err(d) => return Ok(Err(d)),
        }
    }
    let unknown = unknown_props(extra.as_ref(), &ask.sort, &hits);
    if let Some(e) = &extra {
        let mut kept = Vec::new();
        for cx in hits {
            match ev(e, &cx) {
                Ok(v) if truthy(&v) => kept.push(cx),
                Ok(_) => {}
                Err(d) => return Ok(Err(d)),
            }
        }
        hits = kept;
    }
    let sorts = if ask.sort.is_empty() { view_sort(v) } else { ask.sort.clone() };
    let mut keyed: Vec<(Vec<V>, Cx)> = hits.into_iter().map(|cx| (sorts.iter().map(|(id, _)| col_value(id, &cx)).collect(), cx)).collect();
    keyed.sort_by(|(a, cx), (b, _)| {
        let each = sorts.iter().zip(a.iter().zip(b)).map(|((_, desc), (x, y))| sort_cmp(x, y, *desc, cx));
        each.fold(std::cmp::Ordering::Equal, std::cmp::Ordering::then)
    });
    let all = std::ptr::eq(v, &everything);
    let mut columns: Vec<String> = v.get("order").map(|o| arr(o).into_iter().map(y_string).collect()).unwrap_or_default();
    if all {
        columns = keys_of(&config, "formulas").into_iter().map(|k| format!("formula.{k}")).collect();
    } else if columns.is_empty() {
        columns = keys_of(&config, "properties");
    }
    columns.extend(ask.sort.iter().map(|(k, _)| k.clone()).filter(|k| !columns.contains(k)).collect::<Vec<_>>());
    // the path says a row's name and folder; a formula or a file's date is named by its id
    columns.retain(|c| !matches!(c.as_str(), "file.name" | "file.basename" | "file.path" | "file.folder" | "file.ext" | "file.file"));
    let own = |c: &str| c.starts_with("file.") || c.starts_with("formula.");
    let text = |v: &V| str_of(v).unwrap_or_else(|_| "?".into());
    let props: std::collections::BTreeSet<String> = keyed.iter().flat_map(|(_, cx)| cx.cur.props.iter().map(|(k, _)| k.clone())).collect();
    let props = props.into_iter().collect();
    let rows = keyed
        .into_iter()
        .map(|(_, cx)| {
            let props = cx.cur.props.iter().map(|(k, v)| (k.clone(), text(v)));
            let worked_out = columns.iter().filter(|c| own(c)).map(|c| (c.clone(), text(&col_value(c, &cx))));
            (cx.cur.path.clone(), props.chain(worked_out).filter(|(_, t)| !t.is_empty()).collect())
        })
        .collect();
    let columns = columns.iter().map(|c| if own(c) { c.clone() } else { prop_name(c).to_string() }).collect();
    let limit = match v.get("limit") {
        Some(Y::Num(n)) if *n >= 1.0 && extra.is_none() && ask.sort.is_empty() => Some(*n as usize),
        _ => None,
    };
    let problems = full.problems.take().into_iter().collect();
    Ok(Ok(Query { view: (!all).then(|| names[vi].clone()), views: names, columns, rows, limit, problems, unknown, props }))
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
    scope.lock_check(&page.real)?;
    match blocking(move || base_rows(&st, &scope, &page, &q.reference, q.view.as_deref())).await? {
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
