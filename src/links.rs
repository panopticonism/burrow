//! Link rewriting after a move/rename, the way Obsidian does it.
//!
//! After `from` → `to` has been renamed on disk, every visible note in the
//! vault is scanned for relative markdown links (`[t](href)`, `![a](href)`,
//! `[id]: href`) and `[[wikilinks]]` / `![[embeds]]`. Links whose target moved
//! (or whose own note moved, for relative links) are rewritten in place; all
//! other bytes stay identical. Text in fenced code blocks and inline code spans
//! is never touched. Resolution mirrors `relHref` / `resolveHref` /
//! `resolveWikilink` in `web/app.js`.

use std::collections::HashMap;
use std::fs;
use std::path::Path;

use crate::notes::{self, Node, basename, is_md, parent};

// ---------- move mapping ----------

/// `p` mapped through a move of `from` → `to`, or None if it isn't at/under `from`.
/// `s` with each `[[…]]` (and `![[…]]`) replaced by `f` of what's between the brackets.
pub fn map_wikilinks(s: &str, f: impl Fn(&str) -> String) -> String {
    let mut out = String::with_capacity(s.len());
    let mut rest = s;
    while let Some(i) = rest.find("[[") {
        let Some(e) = rest[i + 2..].find("]]") else { break };
        let pre = &rest[..i];
        out.push_str(pre.strip_suffix('!').unwrap_or(pre));
        out.push_str(&f(&rest[i + 2..i + 2 + e]));
        rest = &rest[i + 2 + e + 2..];
    }
    out.push_str(rest);
    out
}

pub fn remap(p: &str, from: &str, to: &str) -> Option<String> {
    if p == from {
        Some(to.to_string())
    } else if p.len() > from.len() && p.starts_with(from) && p.as_bytes()[from.len()] == b'/' {
        Some(format!("{to}{}", &p[from.len()..]))
    } else {
        None
    }
}

struct Move<'a> {
    from: &'a str,
    to: &'a str,
}

impl Move<'_> {
    fn map(&self, p: &str) -> String {
        remap(p, self.from, self.to).unwrap_or_else(|| p.to_string())
    }
}

// ---------- href helpers (ports of app.js) ----------

/// JS `encodeURIComponent`.
pub fn enc_component(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for &b in s.as_bytes() {
        if b.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&b) {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

/// JS `decodeURIComponent`; None where JS would throw.
fn dec_component(s: &str) -> Option<String> {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' {
            let hex = s.get(i + 1..i + 3)?;
            out.push(u8::from_str_radix(hex, 16).ok().filter(|_| hex.bytes().all(|c| c.is_ascii_hexdigit()))?);
            i += 3;
        } else {
            out.push(b[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

/// Port of `relHref`: relative href from the page at `from` to the path `to`.
pub fn rel_href(from: &str, to: &str) -> String {
    let a: Vec<&str> = from.split('/').collect();
    let a = &a[..a.len() - 1];
    let b: Vec<&str> = to.split('/').collect();
    let mut i = 0;
    while i < a.len() && i + 1 < b.len() && a[i] == b[i] {
        i += 1;
    }
    let mut parts: Vec<String> = a[i..].iter().map(|_| "..".to_string()).collect();
    parts.extend(b[i..].iter().map(|s| enc_component(s)));
    parts.join("/")
}

fn has_scheme(h: &str) -> bool {
    let b = h.as_bytes();
    if h.starts_with("//") {
        return true;
    }
    if !b.first().is_some_and(u8::is_ascii_alphabetic) {
        return false;
    }
    for &c in &b[1..] {
        if c == b':' {
            return true;
        }
        if !(c.is_ascii_alphanumeric() || matches!(c, b'+' | b'.' | b'-')) {
            return false;
        }
    }
    false
}

/// Port of `resolveHref`: tree path an href in the page at `from` points to.
pub fn resolve_href(from: &str, href: &str) -> Option<String> {
    if has_scheme(href) {
        return None;
    }
    let h = &href[..href.find(['?', '#']).unwrap_or(href.len())];
    if h.is_empty() {
        return None;
    }
    let mut parts: Vec<String> = Vec::new();
    if !h.starts_with('/') {
        let f: Vec<&str> = from.split('/').collect();
        parts.extend(f[..f.len() - 1].iter().map(|s| s.to_string()));
    }
    for seg in h.split('/') {
        let d = dec_component(seg).unwrap_or_else(|| seg.to_string());
        if d.is_empty() || d == "." {
            continue;
        }
        if d == ".." {
            parts.pop()?;
        } else {
            parts.push(d);
        }
    }
    let p = parts.join("/");
    (!p.is_empty()).then_some(p)
}

/// Markdown backslash escapes (`\(` → `(`), like md.js `unesc`.
fn unesc(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut it = s.chars().peekable();
    while let Some(c) = it.next() {
        if c == '\\' && it.peek().is_some_and(|n| n.is_ascii_punctuation()) {
            out.push(it.next().unwrap());
        } else {
            out.push(c);
        }
    }
    out
}

// ---------- file set + wikilink resolution ----------

/// Paths of one kind (notes or other files) indexed for wikilink lookups.
#[derive(Default)]
struct Index {
    paths: Vec<String>,
    exact: HashMap<String, usize>,
    lower: HashMap<String, usize>,
    by_base: HashMap<String, Vec<usize>>,
}

impl Index {
    fn push(&mut self, p: String) {
        let i = self.paths.len();
        let lp = p.to_lowercase();
        self.exact.entry(p.clone()).or_insert(i);
        self.by_base.entry(basename(&lp).to_string()).or_default().push(i);
        self.lower.entry(lp).or_insert(i);
        self.paths.push(p);
    }

    /// Exact path, then case-insensitive path, then the best `/suffix` match as
    /// seen from the note at real path `src` (Obsidian's
    /// `getFirstLinkpathDest(link, sourcePath)`): most leading folders shared with
    /// `src`, then fewest segments, then shortest, then alphabetical.
    fn find(&self, t: &str, src: &str) -> Option<&str> {
        if let Some(&i) = self.exact.get(t) {
            return Some(&self.paths[i]);
        }
        let lt = t.to_lowercase();
        if let Some(&i) = self.lower.get(&lt) {
            return Some(&self.paths[i]);
        }
        let suf = format!("/{lt}");
        let hits: Vec<&str> = self
            .by_base
            .get(basename(&lt))?
            .iter()
            .map(|&i| self.paths[i].as_str())
            .filter(|p| p.to_lowercase().ends_with(&suf))
            .collect();
        if hits.len() <= 1 {
            return hits.first().copied();
        }
        let src_dir: Vec<String> = parent(src).split('/').filter(|s| !s.is_empty()).map(str::to_lowercase).collect();
        let shared = |p: &str| parent(p).split('/').filter(|s| !s.is_empty()).zip(&src_dir).take_while(|(a, b)| a.to_lowercase() == **b).count();
        hits.into_iter().min_by(|a, b| {
            shared(b)
                .cmp(&shared(a))
                .then_with(|| a.split('/').count().cmp(&b.split('/').count()))
                .then_with(|| a.encode_utf16().count().cmp(&b.encode_utf16().count()))
                .then_with(|| a.to_lowercase().cmp(&b.to_lowercase()))
                .then_with(|| a.cmp(b))
        })
    }
}

/// Visible files and folders of the vault.
#[derive(Default)]
pub struct Files {
    notes: Index,
    other: Index,
    all: std::collections::HashSet<String>,
}

impl Files {
    fn add(&mut self, p: String, dir: bool) {
        if !dir {
            if is_md(&p) { self.notes.push(p.clone()) } else { self.other.push(p.clone()) }
        }
        self.all.insert(p);
    }

    fn from_paths<'a>(items: impl IntoIterator<Item = (&'a str, bool)>) -> Self {
        let mut f = Files::default();
        for (p, d) in items {
            f.add(p.to_string(), d);
        }
        f
    }

    fn has(&self, p: &str) -> bool {
        self.all.contains(p)
    }

    /// Wikilink target (path part only) written in the note at real path `src`
    /// → vault path. Notes first (`.md` implied), then attachments named with
    /// their extension (`pic.png`, `X.base`).
    fn wiki(&self, target: &str, src: &str) -> Option<&str> {
        let t = target.trim().trim_start_matches('/');
        if t.is_empty() {
            return None;
        }
        let nt = if t.to_lowercase().ends_with(".md") { t.to_string() } else { format!("{t}.md") };
        self.notes.find(&nt, src).or_else(|| if basename(t).contains('.') { self.other.find(t, src) } else { None })
    }
}

fn flatten(nodes: &[Node], out: &mut Vec<(String, bool)>) {
    for n in nodes {
        out.push((n.path.clone(), n.dir));
        if let Some(c) = &n.children {
            flatten(c, out);
        }
    }
}

// ---------- scanning ----------

fn line_end(s: &str, pos: usize) -> usize {
    s[pos..].find('\n').map_or(s.len(), |i| pos + i)
}

fn strip_prefix_marks(line: &str) -> &str {
    line.trim_start_matches([' ', '\t', '>'])
}

fn fence_open(line: &str) -> Option<(u8, usize)> {
    let l = strip_prefix_marks(line);
    let c = *l.as_bytes().first()?;
    if c != b'`' && c != b'~' {
        return None;
    }
    let n = l.bytes().take_while(|&b| b == c).count();
    if n < 3 || (c == b'`' && l[n..].contains('`')) {
        return None;
    }
    Some((c, n))
}

fn fence_close(line: &str, c: u8, n: usize) -> bool {
    let l = strip_prefix_marks(line);
    let m = l.bytes().take_while(|&b| b == c).count();
    m >= n && l[m..].trim().is_empty()
}

fn escaped(b: &[u8], i: usize) -> bool {
    b[..i].iter().rev().take_while(|&&c| c == b'\\').count() % 2 == 1
}

/// Byte ranges of `s` outside fenced code blocks and inline code spans.
fn prose_ranges(s: &str) -> Vec<(usize, usize)> {
    let mut out = Vec::new();
    let mut fence: Option<(u8, usize)> = None;
    let mut start: Option<usize> = None;
    let mut pos = 0;
    while pos < s.len() {
        let e = line_end(s, pos);
        let line = &s[pos..e];
        match fence {
            Some((c, n)) => {
                if fence_close(line, c, n) {
                    fence = None;
                }
            }
            None => {
                if let Some(f) = fence_open(line) {
                    if let Some(st) = start.take() {
                        split_code_spans(s, st, pos, &mut out);
                    }
                    fence = Some(f);
                } else if start.is_none() {
                    start = Some(pos);
                }
            }
        }
        pos = e + 1;
    }
    if let Some(st) = start {
        split_code_spans(s, st, s.len(), &mut out);
    }
    out
}

/// Push the parts of `s[st..en]` that aren't inline code spans. A span closes
/// at the next backtick run of the same length within the same paragraph.
fn split_code_spans(s: &str, st: usize, en: usize, out: &mut Vec<(usize, usize)>) {
    let b = s.as_bytes();
    let mut seg = st;
    let mut i = st;
    while i < en {
        match b[i] {
            b'\\' => i += 2,
            b'`' => {
                let open = i;
                while i < en && b[i] == b'`' {
                    i += 1;
                }
                let n = i - open;
                let mut j = i;
                let mut close = None;
                while j < en {
                    if b[j] == b'`' {
                        let k = j;
                        while j < en && b[j] == b'`' {
                            j += 1;
                        }
                        if j - k == n {
                            close = Some(j);
                            break;
                        }
                        continue;
                    }
                    if b[j] == b'\n' && s[j + 1..line_end(s, (j + 1).min(s.len()))].trim().is_empty() {
                        break;
                    }
                    j += 1;
                }
                if let Some(c) = close {
                    out.push((seg, open));
                    seg = c;
                    i = c;
                }
            }
            _ => i += 1,
        }
    }
    out.push((seg, en.max(seg)));
}

/// Parse a link destination at `s[k..]` (md.js rules). Returns
/// (dest start, dest end, wrapped in <>, index just past the destination).
fn parse_dest(s: &str, mut k: usize) -> Option<(usize, usize, bool, usize)> {
    let b = s.as_bytes();
    if b.get(k) == Some(&b'<') {
        let e = k + 1 + s[k + 1..].find(['>', '\n'])?;
        if b[e] != b'>' {
            return None;
        }
        return Some((k + 1, e, true, e + 1));
    }
    let st = k;
    let mut d = 0;
    while k < b.len() {
        match b[k] {
            b'\\' => {
                k += 2;
                continue;
            }
            b'(' => d += 1,
            b')' => {
                if d == 0 {
                    break;
                }
                d -= 1;
            }
            c if c.is_ascii_whitespace() => break,
            _ => {}
        }
        k += 1;
    }
    let k = k.min(b.len());
    (k > st).then_some((st, k, false, k))
}

fn skip_ws(b: &[u8], mut k: usize) -> usize {
    while k < b.len() && matches!(b[k], b' ' | b'\t') {
        k += 1;
    }
    k
}

/// After the destination of an inline link: optional title, then `)`.
fn closes_inline(s: &str, k: usize) -> bool {
    let b = s.as_bytes();
    let mut k = skip_ws(b, k);
    if let Some(&q @ (b'"' | b'\'')) = b.get(k) {
        match s[k + 1..].find(q as char) {
            Some(e) => k = skip_ws(b, k + 2 + e),
            None => return false,
        }
    }
    b.get(k) == Some(&b')')
}

struct Ctx<'a> {
    old_note: &'a str,
    new_note: &'a str,
    mv: &'a Move<'a>,
    old: &'a Files,
    new: &'a Files,
}

impl Ctx<'_> {
    /// New destination for a relative markdown href, or None to leave it.
    fn href(&self, raw: &str, wrapped: bool) -> Option<String> {
        if raw.starts_with(['#', '/']) || has_scheme(raw) {
            return None;
        }
        let q = raw.find(['?', '#']).unwrap_or(raw.len());
        let (path, suffix) = raw.split_at(q);
        let h = unesc(path);
        let p = resolve_href(self.old_note, &h)?;
        let (t_old, added_md) = if self.old.has(&p) {
            (p, false)
        } else if self.old.has(&format!("{p}.md")) {
            (format!("{p}.md"), true)
        } else {
            return None;
        };
        let t_new = self.mv.map(&t_old);
        let still = resolve_href(self.new_note, &h).map(|p2| if added_md { format!("{p2}.md") } else { p2 });
        if still.as_deref() == Some(t_new.as_str()) {
            return None;
        }
        let mut rel = rel_href(self.new_note, &t_new);
        if added_md {
            rel.truncate(rel.len() - 3);
        }
        rel.push_str(suffix);
        if !wrapped && !balanced(&rel) {
            rel = rel.replace('(', "%28").replace(')', "%29");
        }
        (rel != raw).then_some(rel)
    }

    /// New path part for a wikilink target `core` (trimmed), or None to leave it.
    fn wiki(&self, core: &str) -> Option<String> {
        let r_old = self.old.wiki(core, self.old_note)?;
        let n = self.mv.map(r_old);
        let c = core.trim_start_matches('/');
        let author: Vec<&str> = c.split('/').collect();
        let k_auth = author.len();
        let segs: Vec<&str> = n.split('/').collect();
        let tail = |p: &str, k: usize| {
            let v: Vec<&str> = p.split('/').collect();
            v[v.len().saturating_sub(k)..].join("/")
        };
        // Still resolves to the same file and the part the author wrote didn't change.
        if self.new.wiki(core, self.new_note) == Some(n.as_str()) && tail(r_old, k_auth) == tail(&n, k_auth) {
            return None;
        }
        let note = is_md(&n);
        let disp = |p: String| if note { p[..p.len() - 3].to_string() } else { p };
        let lc = c.to_lowercase();
        let lr = r_old.to_lowercase();
        let full = k_auth > 1 && (lc == lr || format!("{lc}.md") == lr);
        let mut out = None;
        if !full {
            for k in k_auth.min(segs.len()).max(1)..=segs.len() {
                let cand = disp(segs[segs.len() - k..].join("/"));
                if self.new.wiki(&cand, self.new_note) == Some(n.as_str()) {
                    out = Some(cand);
                    break;
                }
            }
        }
        let mut out = out.unwrap_or_else(|| disp(n.clone()));
        if core.starts_with('/') {
            out.insert(0, '/');
        }
        (out != core).then_some(out)
    }
}

fn balanced(s: &str) -> bool {
    let mut d: i32 = 0;
    for c in s.chars() {
        match c {
            '(' => d += 1,
            ')' => {
                d -= 1;
                if d < 0 {
                    return false;
                }
            }
            _ => {}
        }
    }
    d == 0
}

type Edit = (usize, usize, String);

/// One link destination found in prose: `text[start..end]` is a wikilink's
/// trimmed path part (`wiki`) or a markdown href as written (`wrapped` in `<>`).
#[derive(Clone, Copy, Debug)]
struct Span {
    wiki: bool,
    start: usize,
    end: usize,
    wrapped: bool,
    /// Wikilink written as an embed (`![[…]]`).
    embed: bool,
}

fn scan_segment(s: &str, st: usize, en: usize, out: &mut Vec<Span>) {
    let seg = &s[st..en];
    let b = s.as_bytes();
    // Wikilinks first; their ranges are excluded from markdown-link scanning.
    let mut wiki_ranges = Vec::new();
    let mut i = 0;
    while let Some(k) = seg[i..].find("[[") {
        let a = st + i + k;
        if escaped(b, a) {
            i += k + 2;
            continue;
        }
        let inner_st = a + 2;
        let Some(c) = s[inner_st..en].find("]]") else { break };
        let inner_en = inner_st + c;
        let inner = &s[inner_st..inner_en];
        i = inner_en + 2 - st;
        if inner.contains('\n') {
            continue;
        }
        wiki_ranges.push((a, inner_en + 2));
        let mut t_end = inner.find('|').unwrap_or(inner.len());
        if t_end > 0 && inner.as_bytes()[t_end - 1] == b'\\' {
            t_end -= 1;
        }
        let tpart = &inner[..t_end];
        let path = &tpart[..tpart.find('#').unwrap_or(tpart.len())];
        let core = path.trim();
        if core.is_empty() {
            continue;
        }
        let ps = inner_st + (path.len() - path.trim_start().len());
        let embed = a > 0 && b[a - 1] == b'!' && !escaped(b, a - 1);
        out.push(Span { wiki: true, start: ps, end: ps + core.len(), wrapped: false, embed });
    }
    let in_wiki = |p: usize| wiki_ranges.iter().any(|&(a, z)| p >= a && p < z);
    // Inline links and images: `](dest "title")`.
    let mut i = 0;
    while let Some(k) = seg[i..].find("](") {
        let p = st + i + k;
        i += k + 2;
        if in_wiki(p) || escaped(b, p) {
            continue;
        }
        let k0 = skip_ws(&b[..en], p + 2);
        let Some((ds, de, wrapped, after)) = parse_dest(&s[..en], k0) else { continue };
        if !closes_inline(&s[..en], after) {
            continue;
        }
        out.push(Span { wiki: false, start: ds, end: de, wrapped, embed: false });
    }
    // Reference definitions: `[id]: dest "title"` on their own line.
    let mut pos = st;
    while pos < en {
        let e = line_end(s, pos).min(en);
        ref_def(s, pos, e, out);
        pos = e + 1;
    }
}

fn ref_def(s: &str, ls: usize, le: usize, out: &mut Vec<Span>) {
    let line = &s[ls..le];
    let ind = line.len() - line.trim_start_matches(' ').len();
    if ind > 3 || !line[ind..].starts_with('[') || line[ind..].starts_with("[^") {
        return;
    }
    let lb = &line.as_bytes()[ind + 1..];
    let mut j = 0;
    while j < lb.len() {
        match lb[j] {
            b'\\' => j += 1,
            b'[' => return,
            b']' => break,
            _ => {}
        }
        j += 1;
    }
    if j == 0 || j >= lb.len() || lb.get(j + 1) != Some(&b':') {
        return;
    }
    let b = &s.as_bytes()[..le];
    let k = skip_ws(b, ls + ind + 1 + j + 2);
    if k >= le {
        return;
    }
    let Some((ds, de, wrapped, after)) = parse_dest(&s[..le], k) else { return };
    if after < le && !matches!(b[after], b' ' | b'\t') {
        return;
    }
    out.push(Span { wiki: false, start: ds, end: de, wrapped, embed: false });
}

/// Every link destination in `text` outside code, in source order.
fn scan(text: &str) -> Vec<Span> {
    let mut out = Vec::new();
    if !(text.contains("[[") || text.contains("](") || text.contains("]:")) {
        return out;
    }
    for (st, en) in prose_ranges(text) {
        if st < en {
            let from = out.len();
            scan_segment(text, st, en, &mut out);
            out[from..].sort_by_key(|sp| sp.start);
        }
    }
    out
}

/// Rewrite the links in one note. `old_note`/`new_note` are its path before and
/// after the move. Returns None when nothing changed.
fn rewrite_note(text: &str, old_note: &str, new_note: &str, mv: &Move, old: &Files, new: &Files) -> Option<String> {
    let cx = Ctx { old_note, new_note, mv, old, new };
    let mut edits: Vec<Edit> = scan(text)
        .into_iter()
        .filter_map(|sp| {
            let t = &text[sp.start..sp.end];
            let rep = if sp.wiki { cx.wiki(t) } else { cx.href(t, sp.wrapped) };
            rep.map(|r| (sp.start, sp.end, r))
        })
        .collect();
    if edits.is_empty() {
        return None;
    }
    edits.sort_by_key(|e| e.0);
    let mut out = String::with_capacity(text.len() + 64);
    let mut last = 0;
    for (a, z, rep) in edits {
        if a < last {
            continue;
        }
        out.push_str(&text[last..a]);
        out.push_str(&rep);
        last = z;
    }
    out.push_str(&text[last..]);
    (out != text).then_some(out)
}

// ---------- references of one note (`/api/refs`, page-share file access) ----------

/// What a reference resolves to (real vault paths).
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Target {
    Note(String),
    File(String),
    Missing,
}

/// One distinct link/embed target of a note.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Ref {
    /// `[[wiki]]`/`![[embed]]` (true) or a markdown href (false).
    pub wiki: bool,
    /// Wikilink: the trimmed path part (no `|alias`, `#heading`). Href: the
    /// destination with backslash escapes removed and `?query`/`#fragment`
    /// cut, still percent-encoded (what md.js hands the editor).
    pub raw: String,
    pub target: Target,
}

impl Files {
    fn note_or_file(&self, p: &str) -> Option<Target> {
        if self.notes.exact.contains_key(p) {
            Some(Target::Note(p.to_string()))
        } else if self.other.exact.contains_key(p) {
            Some(Target::File(p.to_string()))
        } else {
            None
        }
    }

    /// Resolve a reference made from the note at real path `note`.
    pub fn resolve_ref(&self, note: &str, wiki: bool, raw: &str) -> Target {
        if wiki {
            return match self.wiki(raw, note) {
                Some(p) if is_md(p) => Target::Note(p.to_string()),
                Some(p) => Target::File(p.to_string()),
                None => Target::Missing,
            };
        }
        let Some(p) = resolve_href(note, raw) else { return Target::Missing };
        self.note_or_file(&p).or_else(|| self.note_or_file(&format!("{p}.md")).filter(|t| matches!(t, Target::Note(_)))).unwrap_or(Target::Missing)
    }
}

/// The relative-href part of a markdown destination, or None for external,
/// absolute and same-page links.
fn href_raw(dest: &str) -> Option<String> {
    if dest.starts_with(['#', '/']) || has_scheme(dest) {
        return None;
    }
    let path = &dest[..dest.find(['?', '#']).unwrap_or(dest.len())];
    let h = unesc(path);
    (!h.is_empty()).then_some(h)
}

/// Distinct references of the note at real path `note`, by first occurrence.
pub fn refs(text: &str, note: &str, files: &Files) -> Vec<Ref> {
    let mut seen = std::collections::HashSet::new();
    let mut out = Vec::new();
    for sp in scan(text) {
        let t = &text[sp.start..sp.end];
        let raw = if sp.wiki { t.to_string() } else { match href_raw(t) { Some(r) => r, None => continue } };
        if seen.insert((sp.wiki, raw.clone())) {
            let target = files.resolve_ref(note, sp.wiki, &raw);
            out.push(Ref { wiki: sp.wiki, raw, target });
        }
    }
    out
}

/// Distinct `![[wiki]]` embed targets (trimmed path part, as `refs` reports
/// them) of the note at real path `note`, resolved from that note.
pub fn wiki_embeds(text: &str, note: &str, files: &Files) -> Vec<Ref> {
    let mut seen = std::collections::HashSet::new();
    let mut out = Vec::new();
    for sp in scan(text) {
        let raw = &text[sp.start..sp.end];
        if sp.wiki && sp.embed && seen.insert(raw.to_string()) {
            out.push(Ref { wiki: true, raw: raw.to_string(), target: files.resolve_ref(note, true, raw) });
        }
    }
    out
}

impl Files {
    /// Vault path a wikilink target (path part only) written in the note or
    /// file at real path `src` resolves to.
    pub fn resolve_wiki(&self, target: &str, src: &str) -> Option<&str> {
        self.wiki(target, src)
    }
}

/// Index of every visible file and folder in the vault. A user's private
/// space (under `.burrow/`) is never part of it.
pub fn vault_files(root: &Path) -> std::io::Result<Files> {
    let items = index_items(root, None)?;
    Ok(Files::from_paths(items.iter().map(|(p, d)| (p.as_str(), *d))))
}

/// The vault's visible items, plus (with `space`) the items of that private
/// space under their real paths (`.burrow/spaces/<id>/…`).
fn index_items(root: &Path, space: Option<&str>) -> std::io::Result<Vec<(String, bool)>> {
    let mut items = Vec::new();
    flatten(&notes::tree(root, "", true)?, &mut items);
    if let Some(sp) = space {
        let abs = notes::resolve(root, sp).map_err(|e| std::io::Error::other(e.msg))?;
        if abs.is_dir() {
            items.push((sp.to_string(), true));
            flatten(&notes::tree(&abs, sp, true)?, &mut items);
        }
    }
    Ok(items)
}

/// Index for resolving links of notes in `scope`: the vault, plus the
/// scope's own private space (a user's "My notes"), and nobody else's.
pub fn scope_files(root: &Path, scope: &crate::shares::Scope) -> std::io::Result<Files> {
    let items = index_items(root, scope.private_space())?;
    Ok(Files::from_paths(items.iter().map(|(p, d)| (p.as_str(), *d))))
}

/// Index of one private space alone (its items under their real paths).
pub fn space_files(root: &Path, space: &str) -> std::io::Result<Files> {
    let abs = notes::resolve(root, space).map_err(|e| std::io::Error::other(e.msg))?;
    let mut items = Vec::new();
    if abs.is_dir() {
        items.push((space.to_string(), true));
        flatten(&notes::tree(&abs, space, true)?, &mut items);
    }
    Ok(Files::from_paths(items.iter().map(|(p, d)| (p.as_str(), *d))))
}

/// Index for resolving what a shared page references: the vault for the
/// owner's pages, only the sharer's own space for a user's.
pub fn page_files(root: &Path, page: &crate::shares::Root) -> std::io::Result<Files> {
    match page.space() {
        Some(sp) => space_files(root, &sp),
        None => vault_files(root),
    }
}

/// Index for resolving the links of the note at real path `note`, as `scope`
/// sees it: a note in someone else's private space resolves inside that
/// space only (nothing of the vault, or of anyone else, shows through it).
pub fn note_files(root: &Path, scope: &crate::shares::Scope, note: &str) -> std::io::Result<Files> {
    match crate::users::space_owner(note).map(crate::users::space_of) {
        Some(sp) if scope.private_space() != Some(sp.as_str()) => space_files(root, &sp),
        _ => scope_files(root, scope),
    }
}

/// Rewrite links after `from` → `to` was renamed on disk. Must be called with
/// the write lock held. Inside a private space only that space's notes are
/// rewritten (nothing else can link into it). Elsewhere the vault's notes
/// are, and then each private space in `spaces`, each resolved against the
/// vault plus itself only. Returns the real paths (after the move) of the
/// notes that were rewritten.
pub fn after_move(root: &Path, from: &str, to: &str, spaces: &[String]) -> Vec<String> {
    if let Some(sp) = spaces.iter().find(|s| notes::is_at_or_under(from, s)) {
        return after_move_in(root, Some(sp), from, to);
    }
    let mut updated = after_move_in(root, None, from, to);
    for sp in spaces {
        updated.extend(after_move_in(root, Some(sp), from, to));
    }
    updated
}

/// `file.inFolder("X")` filters in a base's text with X at or under `from`
/// moved along to `to`. None when nothing changed.
pub fn rewrite_base_folders(text: &str, from: &str, to: &str) -> Option<String> {
    const CALL: &str = "inFolder(";
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    let mut changed = false;
    while let Some(i) = rest.find(CALL) {
        let (head, tail) = rest.split_at(i + CALL.len());
        out.push_str(head);
        rest = tail;
        let ws = rest.len() - rest.trim_start().len();
        let after = &rest[ws..];
        let Some(q) = after.chars().next().filter(|c| *c == '"' || *c == '\'') else { continue };
        let Some(end) = after[1..].find(q) else { continue };
        let arg = &after[1..1 + end];
        let lead = arg.len() - arg.trim_start_matches('/').len();
        match remap(arg[lead..].trim_end_matches('/'), from, to) {
            Some(m) if !arg.contains('\\') => {
                out.push_str(&rest[..ws]);
                out.push(q);
                out.push_str(&arg[..lead]);
                out.push_str(&m);
                out.push(q);
                rest = &after[2 + end..];
                changed = true;
            }
            _ => {}
        }
    }
    out.push_str(rest);
    changed.then_some(out)
}

/// One pass of `after_move`: with `space`, the index has that space too and
/// only its notes are rewritten; without, the vault's. Failures on single
/// notes are logged and skipped: the move itself already succeeded.
fn after_move_in(root: &Path, space: Option<&str>, from: &str, to: &str) -> Vec<String> {
    let items = match index_items(root, space) {
        Ok(i) => i,
        Err(e) => {
            eprintln!("link rewrite: listing notes: {e}");
            return Vec::new();
        }
    };
    let new = Files::from_paths(items.iter().map(|(p, d)| (p.as_str(), *d)));
    let olds: Vec<(String, bool)> = items.iter().map(|(p, d)| (remap(p, to, from).unwrap_or_else(|| p.clone()), *d)).collect();
    let old = Files::from_paths(olds.iter().map(|(p, d)| (p.as_str(), *d)));
    let mv = Move { from, to };
    let mut updated = Vec::new();
    for (p, dir) in &items {
        if *dir || space.is_some_and(|sp| !notes::is_at_or_under(p, sp)) {
            continue;
        }
        if p.ends_with(".base") {
            // a base's `file.inFolder("…")` filters follow a moved folder (its client path in a space)
            let rel = |x: &str| space.and_then(|sp| x.strip_prefix(sp)).and_then(|x| x.strip_prefix('/')).unwrap_or(x).to_string();
            let abs = root.join(p);
            let Ok(text) = fs::read_to_string(&abs) else { continue };
            if let Some(out) = rewrite_base_folders(&text, &rel(from), &rel(to)) {
                match notes::atomic_write(&abs, out.as_bytes()) {
                    Ok(()) => updated.push(p.clone()),
                    Err(e) => eprintln!("link rewrite: writing {p}: {e}"),
                }
            }
            continue;
        }
        if !is_md(p) {
            continue;
        }
        let abs = root.join(p);
        let Ok(bytes) = fs::read(&abs) else { continue };
        let Ok(text) = String::from_utf8(bytes) else { continue };
        let old_note = remap(p, to, from).unwrap_or_else(|| p.clone());
        if let Some(out) = rewrite_note(&text, &old_note, p, &mv, &old, &new) {
            match notes::atomic_write(&abs, out.as_bytes()) {
                Ok(()) => updated.push(p.clone()),
                Err(e) => eprintln!("link rewrite: writing {p}: {e}"),
            }
        }
    }
    updated
}

// ---------- a heading renamed ----------

/// How a link's `#heading` is matched to a heading: without the characters a
/// link can't hold, spaces collapsed, case ignored (md.js `sameHeading`).
pub fn heading_key(s: &str) -> String {
    let t: String = s.chars().map(|c| if matches!(c, '[' | ']' | '#' | '|' | '^' | '\\' | ':') { ' ' } else { c }).collect();
    t.split_whitespace().collect::<Vec<_>>().join(" ").to_lowercase()
}

/// Wikilinks in `text` (a note at `src`) to heading `from` of note `note`
/// (`[[Plan#Who to call]]`, `![[Plan#Goals#Who to call|x]]`) written with `to`.
/// None when nothing changed.
fn rewrite_heading_links(text: &str, src: &str, note: &str, from: &str, to: &str, files: &Files) -> Option<String> {
    let key = heading_key(from);
    let mut edits: Vec<Edit> = Vec::new();
    for sp in scan(text) {
        if !sp.wiki || files.wiki(&text[sp.start..sp.end], src) != Some(note) {
            continue;
        }
        let rest = &text[sp.end..];
        let Some(close) = rest.find("]]") else { continue };
        let inner = &rest[..close];
        let mut stop = inner.find('|').unwrap_or(inner.len());
        if stop > 0 && inner.as_bytes()[stop - 1] == b'\\' {
            stop -= 1;
        }
        let frag = &inner[..stop];
        if !frag.trim_start().starts_with('#') || frag.trim_start().starts_with("#^") {
            continue;
        }
        let k = frag.rfind('#').unwrap_or(0);
        if heading_key(&frag[k + 1..]) != key {
            continue;
        }
        edits.push((sp.end + k + 1, sp.end + stop, to.to_string()));
    }
    if edits.is_empty() {
        return None;
    }
    let mut out = String::with_capacity(text.len() + 32);
    let mut last = 0;
    for (a, z, rep) in edits {
        out.push_str(&text[last..a]);
        out.push_str(&rep);
        last = z;
    }
    out.push_str(&text[last..]);
    (out != text).then_some(out)
}

/// Heading `from` of note `note` (real path) was renamed `to`: links to it are
/// rewritten in the notes `may_write` allows (not in `skip`, the ones open in
/// the editor, which follow on their own). Returns the real paths rewritten.
pub fn after_heading_rename(root: &Path, note: &str, from: &str, to: &str, spaces: &[String], skip: &[String], may_write: &dyn Fn(&str) -> bool) -> Vec<String> {
    let run = |space: Option<&str>| -> Vec<String> {
        let items = match index_items(root, space) {
            Ok(i) => i,
            Err(e) => {
                eprintln!("heading rename: listing notes: {e}");
                return Vec::new();
            }
        };
        let files = Files::from_paths(items.iter().map(|(p, d)| (p.as_str(), *d)));
        let mut updated = Vec::new();
        for (p, dir) in &items {
            if *dir || !is_md(p) || skip.contains(p) || !may_write(p) || space.is_some_and(|sp| !notes::is_at_or_under(p, sp)) {
                continue;
            }
            let abs = root.join(p);
            let Ok(text) = fs::read_to_string(&abs) else { continue };
            if !text.contains('#') {
                continue;
            }
            if let Some(out) = rewrite_heading_links(&text, p, note, from, to, &files) {
                match notes::atomic_write(&abs, out.as_bytes()) {
                    Ok(()) => updated.push(p.clone()),
                    Err(e) => eprintln!("heading rename: writing {p}: {e}"),
                }
            }
        }
        updated
    };
    if let Some(sp) = spaces.iter().find(|s| notes::is_at_or_under(note, s)) {
        return run(Some(sp));
    }
    let mut updated = run(None);
    for sp in spaces {
        updated.extend(run(Some(sp)));
    }
    updated
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Vault with `files` (dirs inferred from paths); returns (old, new) sets for the move.
    fn sets(files: &[&str], from: &str, to: &str) -> (Files, Files) {
        let mut all: Vec<(String, bool)> = Vec::new();
        for f in files {
            let mut acc = String::new();
            for seg in f.split('/').collect::<Vec<_>>().split_last().unwrap().1 {
                acc = notes::join(&acc, seg);
                if !all.iter().any(|(p, _)| *p == acc) {
                    all.push((acc.clone(), true));
                }
            }
            all.push((f.to_string(), false));
        }
        let old = Files::from_paths(all.iter().map(|(p, d)| (p.as_str(), *d)));
        let moved: Vec<(String, bool)> = all.iter().map(|(p, d)| (remap(p, from, to).unwrap_or_else(|| p.clone()), *d)).collect();
        let new = Files::from_paths(moved.iter().map(|(p, d)| (p.as_str(), *d)));
        (old, new)
    }

    /// Rewrite `text` (note at `note` before the move) for a move in a vault of `files`.
    fn rw(files: &[&str], from: &str, to: &str, note: &str, text: &str) -> String {
        let (old, new) = sets(files, from, to);
        let mv = Move { from, to };
        let new_note = mv.map(note);
        rewrite_note(text, note, &new_note, &mv, &old, &new).unwrap_or_else(|| text.to_string())
    }

    #[test]
    fn base_folder_filters_follow_moves() {
        let t = "filters:\n  and:\n    - file.inFolder(\"Work/Projects\")\n    - file.inFolder('Work/Projects/Old') || file.inFolder(\"Other\")\n";
        assert_eq!(
            rewrite_base_folders(t, "Work", "Jobs").unwrap(),
            "filters:\n  and:\n    - file.inFolder(\"Jobs/Projects\")\n    - file.inFolder('Jobs/Projects/Old') || file.inFolder(\"Other\")\n"
        );
        assert_eq!(rewrite_base_folders(t, "Work/Projects", "Work/Clients").unwrap().matches("Work/Clients").count(), 2);
        assert_eq!(rewrite_base_folders(t, "Work/Proj", "X"), None); // whole segments only
        assert_eq!(rewrite_base_folders("file.inFolder(", "a", "b"), None);
    }

    #[test]
    fn js_ports() {
        assert_eq!(rel_href("a/b.md", "a/c.md"), "c.md");
        assert_eq!(rel_href("a/b.md", "x/My note.md"), "../x/My%20note.md");
        assert_eq!(rel_href("b.md", "a/é (1).md"), "a/%C3%A9%20(1).md");
        assert_eq!(rel_href("a/b/c.md", "a/d.md"), "../d.md");
        assert_eq!(rel_href("a/b.md", "a"), "../a");
        assert_eq!(resolve_href("a/b.md", "../x/My%20note.md#h"), Some("x/My note.md".into()));
        assert_eq!(resolve_href("a/b.md", "../../x.md"), None);
        assert_eq!(resolve_href("a/b.md", "https://x"), None);
        assert_eq!(resolve_href("a/b.md", "%E0%A4%A.md"), Some("a/%E0%A4%A.md".into()));
        assert_eq!(dec_component("%zz"), None);
    }

    #[test]
    fn moved_note_rerelativises_its_links() {
        let files = ["A/n.md", "A/sib.md", "top.md", "A/img/p.png"];
        let t = "[s](sib.md) [t](../top.md \"T\") ![i](img/p.png) [w](https://x.y) [h](#x)\n";
        let out = rw(&files, "A/n.md", "B/C/n.md", "A/n.md", t);
        assert_eq!(out, "[s](../../A/sib.md) [t](../../top.md \"T\") ![i](../../A/img/p.png) [w](https://x.y) [h](#x)\n");
        // A rename within the same folder changes nothing.
        assert_eq!(rw(&files, "A/n.md", "A/m.md", "A/n.md", t), t);
    }

    #[test]
    fn renamed_target_with_space_and_fragment() {
        let files = ["A/My note.md", "B/x.md"];
        let t = "see [it](../A/My%20note.md#Some%20head) and <../A/My%20note.md> and [b](<../A/My note.md?q=1>)";
        let out = rw(&files, "A/My note.md", "A/Your note.md", "B/x.md", t);
        assert_eq!(out, "see [it](../A/Your%20note.md#Some%20head) and <../A/My%20note.md> and [b](<../A/Your%20note.md?q=1>)");
    }

    #[test]
    fn folder_move_inside_and_outside() {
        let files = ["P/a.md", "P/b.md", "P/sub/c.md", "out.md", "Q/keep.md"];
        let mv = ("P", "Z/P2");
        let a = "[b](b.md) [c](sub/c.md) [o](../out.md) [[P/b]] [[b]]";
        assert_eq!(rw(&files, mv.0, mv.1, "P/a.md", a), "[b](b.md) [c](sub/c.md) [o](../../out.md) [[Z/P2/b]] [[b]]");
        let o = "[a](P/a.md) [c](P/sub/c.md) [k](Q/keep.md) [[sub/c]]";
        assert_eq!(rw(&files, mv.0, mv.1, "out.md", o), "[a](Z/P2/a.md) [c](Z/P2/sub/c.md) [k](Q/keep.md) [[sub/c]]");
    }

    #[test]
    fn wikilink_bare_unique_and_ambiguous() {
        let files = ["A/Topic.md", "B/Other.md", "C/Topic2.md", "n.md"];
        let t = "[[Topic]] [[Topic|alias]] [[Topic#Head|al]] ![[Topic]] [[Missing]] [[#local]]";
        // Rename to a unique name.
        assert_eq!(
            rw(&files, "A/Topic.md", "A/Subject.md", "n.md", t),
            "[[Subject]] [[Subject|alias]] [[Subject#Head|al]] ![[Subject]] [[Missing]] [[#local]]"
        );
        // Rename to a name that already exists elsewhere (deeper path wins otherwise).
        let files = ["X/Y/Topic.md", "Other.md", "n.md"];
        let out = rw(&files, "X/Y/Topic.md", "X/Y/Other.md", "n.md", "[[Topic]] [[Other]]");
        assert_eq!(out, "[[Y/Other]] [[Other]]");
        // Moving a note to another folder keeps bare links bare.
        let files = ["A/Topic.md", "n.md"];
        assert_eq!(rw(&files, "A/Topic.md", "B/Topic.md", "n.md", "[[Topic]]"), "[[Topic]]");
    }

    #[test]
    fn collateral_ambiguity_is_fixed() {
        // A move that would steal a bare link from an unmoved note re-points it.
        let files = ["deep/er/Name.md", "elsewhere/x.md", "n.md"];
        let out = rw(&files, "elsewhere/x.md", "Name.md", "n.md", "[[Name]] [[x]]");
        assert_eq!(out, "[[er/Name]] [[Name]]");
    }

    #[test]
    fn wikilink_path_form_alias_heading_embed() {
        let files = ["Notes/Deep/Page.md", "att/pic.png", "Second brain.base", "n.md"];
        let t = "[[Notes/Deep/Page#H|Al]] [[Deep/Page]] ![[pic.png]] ![[att/pic.png|300]] [[Second brain.base]]";
        let out = rw(&files, "Notes/Deep/Page.md", "Archive/Page2.md", "n.md", t);
        assert_eq!(out, "[[Archive/Page2#H|Al]] [[Archive/Page2]] ![[pic.png]] ![[att/pic.png|300]] [[Second brain.base]]");
        let out = rw(&files, "att/pic.png", "media/photo.png", "n.md", t);
        assert_eq!(out, "[[Notes/Deep/Page#H|Al]] [[Deep/Page]] ![[photo.png]] ![[media/photo.png|300]] [[Second brain.base]]");
        // Table-escaped alias pipe.
        let out = rw(&files, "att/pic.png", "media/photo.png", "n.md", "| ![[pic.png\\|200]] |");
        assert_eq!(out, "| ![[photo.png\\|200]] |");
    }

    #[test]
    fn front_matter_wikilinks() {
        let files = ["Second brain.base", "n.md"];
        let t = "---\nbase: \"[[Second brain.base]]\"\nrel: \"[x](Second%20brain.base)\"\n---\n\nbody\n";
        let out = rw(&files, "Second brain.base", "bases/Brain.base", "n.md", t);
        assert_eq!(out, "---\nbase: \"[[Brain.base]]\"\nrel: \"[x](bases/Brain.base)\"\n---\n\nbody\n");
    }

    #[test]
    fn code_is_untouched() {
        let files = ["a.md", "n.md"];
        let t = "```\n[[a]] [x](a.md)\n```\n\n~~~~md\n[[a]]\n~~~~\n  ```js\n  [[a]]\n  ```\n> ```\n> [[a]]\n> ```\nuse `[[a]]` or ``[x](a.md)`` but [[a]] and [x](a.md)\n";
        let out = rw(&files, "a.md", "b.md", "n.md", t);
        let want = t.replacen("but [[a]] and [x](a.md)", "but [[b]] and [x](b.md)", 1);
        assert_eq!(out, want);
        // A lone backtick doesn't swallow the rest.
        assert_eq!(rw(&files, "a.md", "b.md", "n.md", "a ` b [[a]]"), "a ` b [[b]]");
    }

    #[test]
    fn reference_definitions() {
        let files = ["docs/a b.md", "n.md"];
        let t = "See [the doc][d].\n\n[d]: docs/a%20b.md \"Title\"\n  [e]: <docs/a b.md#x>\n[^1]: docs/a%20b.md is a footnote\n";
        let out = rw(&files, "docs", "guides", "n.md", t);
        assert_eq!(out, "See [the doc][d].\n\n[d]: guides/a%20b.md \"Title\"\n  [e]: <guides/a%20b.md#x>\n[^1]: docs/a%20b.md is a footnote\n");
    }

    #[test]
    fn case_only_rename() {
        let files = ["Note.md", "n.md"];
        let t = "[[Note]] [x](Note.md) [[Note|k]]";
        assert_eq!(rw(&files, "Note.md", "note.md", "n.md", t), "[[note]] [x](note.md) [[note|k]]");
    }

    #[test]
    fn extensionless_and_escaped_hrefs() {
        let files = ["a(1).md", "n.md"];
        assert_eq!(rw(&files, "a(1).md", "b(.md", "n.md", "[x](a(1)) [y](a\\(1\\).md)"), "[x](b%28) [y](b%28.md)");
    }

    #[test]
    fn idempotent() {
        let files = ["A/x.md", "A/y.md", "B/z.md", "pic.png"];
        let t = "[[x]] [[A/y]] [l](../A/x.md) ![[pic.png]]";
        let once = rw(&files, "A", "C/D", "B/z.md", t);
        assert_eq!(once, "[[x]] [[C/D/y]] [l](../C/D/x.md) ![[pic.png]]");
        // Rewriting the result for the same move again changes nothing.
        assert_eq!(rw(&files, "A", "C/D", "B/z.md", &once), once);
        // A path form that still resolves to the moved file is left as written.
        assert_eq!(rw(&files, "A", "C/A", "B/z.md", t), "[[x]] [[A/y]] [l](../C/A/x.md) ![[pic.png]]");
    }

    #[test]
    fn vault_end_to_end() {
        let d = std::env::temp_dir().join(format!("burrow-links-{}", crate::auth::random_hex(6)));
        fs::create_dir_all(d.join("A")).unwrap();
        fs::create_dir_all(d.join(".obsidian")).unwrap();
        let d = d.canonicalize().unwrap();
        fs::write(d.join("A/t.md"), "x").unwrap();
        fs::write(d.join("n.md"), "[[t]] [a](A/t.md)\n").unwrap();
        fs::write(d.join("plain.md"), "nothing").unwrap();
        fs::write(d.join(".obsidian/hidden.md"), "[a](../A/t.md)").unwrap();
        fs::rename(d.join("A/t.md"), d.join("A/u.md")).unwrap();
        let up = after_move(&d, "A/t.md", "A/u.md", &[]);
        assert_eq!(up, ["n.md"]);
        assert_eq!(fs::read_to_string(d.join("n.md")).unwrap(), "[[u]] [a](A/u.md)\n");
        assert_eq!(fs::read_to_string(d.join(".obsidian/hidden.md")).unwrap(), "[a](../A/t.md)");
        assert!(after_move(&d, "A/t.md", "A/u.md", &[]).is_empty());
        let _ = fs::remove_dir_all(&d);
    }

    fn files_of(paths: &[&str]) -> Files {
        sets(paths, "\u{0}", "\u{0}").0
    }

    fn short(r: &[Ref]) -> Vec<(bool, &str, Target)> {
        r.iter().map(|r| (r.wiki, r.raw.as_str(), r.target.clone())).collect()
    }

    #[test]
    fn refs_extraction() {
        use Target::*;
        let f = files_of(&["A/n.md", "A/pic.png", "att/My pic.png", "att/doc.pdf", "Topic.md", "X.base", "B/Other.md", "up.png"]);
        let t = "# t\n![[pic.png|300]] and ![[pic.png]] again [[Topic#Head|alias]] [[Topic]]\n\
                 ![[X.base]] [[B/Other|o]] ![[nope.png]] [[ Gone ]]\n\
                 ![a](../att/My%20pic.png \"title\") [d](<../att/doc.pdf#page=2>) [u](../up.png?x=1)\n\
                 [web](https://x.y/a.png) [h](#local) [abs](/A/pic.png) [[#Self]] ![e](miss.png)\n\
                 [esc](pic\\(1\\).png) [n](../Topic.md) [ne](../Topic)\n\
                 ```\n![[up.png]] [c](code.png)\n```\nuse `![[up.png]]` here\n\n[r]: ../att/doc.pdf \"T\"\n";
        let r = refs(t, "A/n.md", &f);
        assert_eq!(
            short(&r),
            vec![
                (true, "pic.png", File("A/pic.png".into())),
                (true, "Topic", Note("Topic.md".into())),
                (true, "X.base", File("X.base".into())),
                (true, "B/Other", Note("B/Other.md".into())),
                (true, "nope.png", Missing),
                (true, "Gone", Missing),
                (false, "../att/My%20pic.png", File("att/My pic.png".into())),
                (false, "../att/doc.pdf", File("att/doc.pdf".into())),
                (false, "../up.png", File("up.png".into())),
                (false, "miss.png", Missing),
                (false, "pic(1).png", Missing),
                (false, "../Topic.md", Note("Topic.md".into())),
                (false, "../Topic", Note("Topic.md".into())),
            ]
        );
        // Nothing from code blocks or code spans, nothing external.
        assert!(!r.iter().any(|x| x.raw.contains("code") || x.raw.contains("http")));
        // Relative paths with `..` above the root are missing, not skipped.
        assert_eq!(short(&refs("![x](../../../a.png)", "A/n.md", &f)), vec![(false, "../../../a.png", Missing)]);
        // Table-escaped alias pipe.
        assert_eq!(short(&refs("| ![[pic.png\\|200]] |", "A/n.md", &f)), vec![(true, "pic.png", File("A/pic.png".into()))]);
        assert!(refs("no links", "A/n.md", &f).is_empty());
    }

    #[test]
    fn refs_resolution_priority() {
        use Target::*;
        let f = files_of(&["pic.png", "a/pic.png", "a/b/pic.png", "z/Note.md", "Note.base", "q/Note.md", "r/s/Note.md", "Dup.md", "Dup.png"]);
        let w = |t: &str| f.resolve_ref("n.md", true, t);
        // Exact path, then shortest suffix match.
        assert_eq!(w("a/b/pic.png"), File("a/b/pic.png".into()));
        assert_eq!(w("b/pic.png"), File("a/b/pic.png".into()));
        assert_eq!(w("pic.png"), File("pic.png".into()));
        assert_eq!(w("PIC.png"), File("pic.png".into()));
        // Ambiguous basename: fewest segments, then alphabetical.
        assert_eq!(w("Note"), Note("q/Note.md".into()));
        assert_eq!(w("s/Note"), Note("r/s/Note.md".into()));
        // Notes win over files only when the extension is implied.
        assert_eq!(w("Dup"), Note("Dup.md".into()));
        assert_eq!(w("Dup.png"), File("Dup.png".into()));
        assert_eq!(w("Note.base"), File("Note.base".into()));
        // Hrefs are relative to the note, case-sensitive, extension optional for notes only.
        assert_eq!(f.resolve_ref("a/n.md", false, "pic.png"), File("a/pic.png".into()));
        assert_eq!(f.resolve_ref("a/n.md", false, "b/pic.png"), File("a/b/pic.png".into()));
        assert_eq!(f.resolve_ref("a/n.md", false, "../z/Note"), Note("z/Note.md".into()));
        assert_eq!(f.resolve_ref("a/n.md", false, "PIC.png"), Missing);
        assert_eq!(f.resolve_ref("a/n.md", false, "b"), Missing);
    }

    const SIBS: [&str; 8] = [
        "Projects/A/Resources.base",
        "Projects/B/Resources.base",
        "Projects/C/Resources.base",
        "Projects/A/a.md",
        "Projects/B/b.md",
        "Projects/B/sub/deep.md",
        "Projects/C/c.md",
        "n.md",
    ];

    #[test]
    fn same_named_bases_resolve_from_the_source_note() {
        use Target::*;
        let f = files_of(&SIBS);
        let w = |src: &str, t: &str| f.resolve_ref(src, true, t);
        assert_eq!(w("Projects/A/a.md", "Resources.base"), File("Projects/A/Resources.base".into()));
        assert_eq!(w("Projects/B/b.md", "Resources.base"), File("Projects/B/Resources.base".into()));
        assert_eq!(w("Projects/B/sub/deep.md", "resources.BASE"), File("Projects/B/Resources.base".into()));
        assert_eq!(w("Projects/C/c.md", "Resources.base"), File("Projects/C/Resources.base".into()));
        // No shared folder: shortest, then alphabetical.
        assert_eq!(w("n.md", "Resources.base"), File("Projects/A/Resources.base".into()));
        // An explicit path or folder suffix still wins over nearness.
        assert_eq!(w("Projects/A/a.md", "Projects/C/Resources.base"), File("Projects/C/Resources.base".into()));
        assert_eq!(w("Projects/A/a.md", "B/Resources.base"), File("Projects/B/Resources.base".into()));
        // refs() uses the note as the source.
        let r = refs("![[Resources.base]] ![[Resources.base#Table]]", "Projects/C/c.md", &f);
        assert_eq!(short(&r), vec![(true, "Resources.base", File("Projects/C/Resources.base".into()))]);
        // Notes too: the nearest wins over the shorter path.
        let f = files_of(&["V/Topic.md", "W/X/Topic.md", "W/X/Y/n.md", "Top.md", "W/Top.md"]);
        assert_eq!(f.resolve_ref("W/X/Y/n.md", true, "Topic"), Note("W/X/Topic.md".into()));
        assert_eq!(f.resolve_ref("n.md", true, "Topic"), Note("V/Topic.md".into()));
        // An exact vault path beats a nearer suffix match.
        assert_eq!(f.resolve_ref("W/X/Y/n.md", true, "Top"), Note("Top.md".into()));
    }

    #[test]
    fn same_named_bases_rewrite_per_note() {
        let e = "![[Resources.base#Cards]]";
        // Renaming B's base touches only the notes that pointed at it.
        let (from, to) = ("Projects/B/Resources.base", "Projects/B/Links.base");
        assert_eq!(rw(&SIBS, from, to, "Projects/B/b.md", e), "![[Links.base#Cards]]");
        assert_eq!(rw(&SIBS, from, to, "Projects/B/sub/deep.md", e), "![[Links.base#Cards]]");
        assert_eq!(rw(&SIBS, from, to, "Projects/A/a.md", e), e);
        assert_eq!(rw(&SIBS, from, to, "Projects/C/c.md", e), e);
        assert_eq!(rw(&SIBS, from, to, "n.md", e), e);
        // Moving B's base away: from b.md a bare link would now pick A's, so it gains a folder.
        let (from, to) = ("Projects/B/Resources.base", "Shared/Resources.base");
        assert_eq!(rw(&SIBS, from, to, "Projects/B/b.md", e), "![[Shared/Resources.base#Cards]]");
        assert_eq!(rw(&SIBS, from, to, "Projects/A/a.md", e), e);
        // Moving a note next to another same-named base keeps it on its old target.
        let (from, to) = ("Projects/B/b.md", "Projects/C/b.md");
        assert_eq!(rw(&SIBS, from, to, "Projects/B/b.md", e), "![[B/Resources.base#Cards]]");
        // And moving it back makes the bare form enough again.
        let files = ["Projects/A/Resources.base", "Projects/B/Resources.base", "Projects/C/b.md"];
        assert_eq!(rw(&files, "Projects/C/b.md", "Projects/B/b.md", "Projects/C/b.md", "![[B/Resources.base]]"), "![[B/Resources.base]]");
        // Renaming A's base doesn't steal C's link even though C's note sorts after A.
        let (from, to) = ("Projects/A/Resources.base", "Projects/A/Old.base");
        assert_eq!(rw(&SIBS, from, to, "Projects/C/c.md", e), e);
        assert_eq!(rw(&SIBS, from, to, "n.md", e), "![[Old.base#Cards]]");
    }

    #[test]
    fn heading_links_follow_a_rename() {
        let files = Files::from_paths([("Projects", true), ("Projects/Plan.md", false), ("Other.md", false)]);
        let t = "See [[Plan#Who to call]] and ![[Projects/Plan#Goals#who  TO call|them]].\n| [[Plan#Who to call\\|x]] |\n[[Other#Who to call]] [[Plan#^contact]] [[Plan#Who to call later]] `[[Plan#Who to call]]`\n";
        let out = rewrite_heading_links(t, "Notes.md", "Projects/Plan.md", "Who to call", "Contacts", &files).unwrap();
        assert_eq!(out, "See [[Plan#Contacts]] and ![[Projects/Plan#Goals#Contacts|them]].\n| [[Plan#Contacts\\|x]] |\n[[Other#Who to call]] [[Plan#^contact]] [[Plan#Who to call later]] `[[Plan#Who to call]]`\n");
        assert_eq!(rewrite_heading_links("[[Plan#Else]]", "Notes.md", "Projects/Plan.md", "Who to call", "X", &files), None);
    }
}
