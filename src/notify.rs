//! Mentions, reminders and the inbox.
//!
//! In a page, `@sam` mentions the account with that username (`@owner` is
//! always the owner); `⏰ 2026-12-10 09:00` is a reminder (the Obsidian Tasks
//! style). Both are plain text in the markdown: nothing else is stored in the
//! note. When a save adds a mention, the person mentioned gets a notice in
//! their inbox, if they can see the page. A reminder fires at its time, in the
//! time zone of the person it's for: whoever wrote it in Burrow, else the
//! owner of the folder it's in (a user's own notes: that user; the vault: the
//! owner), and anyone mentioned on the same line. Mentions in comments notify
//! too. Notices go to the person's devices by Web Push as well (push.rs).
//!
//! Inboxes and time zones live in `.burrow/inbox.json`; which reminders have
//! fired, and who set them, in `.burrow/reminders.json`.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, SystemTime};

use axum::Json;
use axum::extract::State;
use axum::http::HeaderMap;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::AppState;
use crate::api::{blocking, note_real};
use crate::error::{ApiError, ApiResult, J, Q};
use crate::history::{self, Writer};
use crate::util::now_ms;
use crate::notes::atomic_write;
use crate::shares::{Scope, TO_OWNER};

type St = State<Arc<AppState>>;

const INBOX: &str = ".burrow/inbox.json";
const REMINDERS: &str = ".burrow/reminders.json";
const MAX_ITEMS: usize = 300;
const MAX_FIRED: usize = 5_000;
const SNIPPET: usize = 240;

// ---------------------------------------------------------------- the markdown

/// The usernames written as mentions in `text` (`@sam`), each with the line it's on, skipping code. A
/// mention starts a word: `a@b.org` is not one. The name may end in punctuation that isn't part of it
/// ("thanks @sam."); `resolve` tries it without.
pub fn mentions(text: &str) -> Vec<(String, String)> {
    let mut out = Vec::new();
    let mut fence: Option<String> = None;
    for line in text.lines() {
        let t = line.trim_start();
        if let Some(f) = &fence {
            if t.starts_with(f.as_str()) {
                fence = None;
            }
            continue;
        }
        if t.starts_with("```") || t.starts_with("~~~") {
            fence = Some(t[..3].to_string());
            continue;
        }
        for name in line_mentions(line) {
            out.push((name, line.to_string()));
        }
    }
    out
}

fn line_mentions(line: &str) -> Vec<String> {
    let mut out = Vec::new();
    let b = line.as_bytes();
    let mut i = 0;
    let mut in_code = false;
    while i < b.len() {
        let c = b[i];
        if c == b'`' {
            in_code = !in_code;
        } else if c == b'@' && !in_code {
            let prev = if i == 0 { None } else { line[..i].chars().next_back() };
            let starts = prev.is_none_or(|p| !(p.is_alphanumeric() || "_.@/\\`".contains(p)));
            if starts {
                let rest = &line[i + 1..];
                let n = rest.bytes().take_while(|x| x.is_ascii_lowercase() || x.is_ascii_digit() || b"._-".contains(x)).count();
                let name = &rest[..n.min(40)];
                if name.len() >= 2 && name.as_bytes()[0].is_ascii_alphanumeric() {
                    out.push(name.to_string());
                }
                i += 1 + n;
                continue;
            }
        }
        i += 1;
    }
    out
}

/// The account a written name stands for ("owner" or a user id), trying it without trailing punctuation.
fn resolve(users: &crate::users::Users, name: &str) -> Option<String> {
    let mut n = name;
    loop {
        if n.len() >= 2
            && let Some(a) = users.account(n)
        {
            return Some(a);
        }
        let t = n.trim_end_matches(['.', '-', '_']);
        if t.len() == n.len() || t.is_empty() {
            return None;
        }
        n = t;
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct Reminder {
    /// "2026-12-10" and "09:00" (no time: 09:00).
    pub date: String,
    pub time: String,
    pub line: String,
}

/// The reminders in `text`: `⏰ YYYY-MM-DD` with an optional ` HH:MM`.
pub fn reminders(text: &str) -> Vec<Reminder> {
    let mut out = Vec::new();
    let mut fence = false;
    for line in text.lines() {
        let t = line.trim_start();
        if t.starts_with("```") || t.starts_with("~~~") {
            fence = !fence;
            continue;
        }
        if fence {
            continue;
        }
        let mut rest = line;
        while let Some(i) = rest.find('⏰') {
            let after = &rest[i + '⏰'.len_utf8()..];
            let after = after.strip_prefix('\u{FE0F}').unwrap_or(after);
            let after = after.strip_prefix(' ').unwrap_or(after);
            if let Some(date) = after.get(..10).filter(|d| valid_date(d)) {
                let tail = &after[10..];
                let time = tail.strip_prefix(' ').and_then(|x| x.get(..5)).filter(|x| valid_time(x)).map(str::to_string);
                out.push(Reminder { date: date.into(), time: time.unwrap_or_else(|| "09:00".into()), line: line.to_string() });
            }
            rest = after;
        }
    }
    out
}

fn valid_date(d: &str) -> bool {
    let b = d.as_bytes();
    b.len() == 10 && b[4] == b'-' && b[7] == b'-' && d.chars().enumerate().all(|(i, c)| i == 4 || i == 7 || c.is_ascii_digit()) && {
        let (y, m, dd) = (d[..4].parse::<i16>().unwrap_or(0), d[5..7].parse::<i8>().unwrap_or(0), d[8..].parse::<i8>().unwrap_or(0));
        jiff::civil::Date::new(y, m, dd).is_ok()
    }
}

fn valid_time(t: &str) -> bool {
    let b = t.as_bytes();
    b.len() == 5 && b[2] == b':' && t[..2].parse::<u8>().is_ok_and(|h| h < 24) && t[3..].parse::<u8>().is_ok_and(|m| m < 60) && b[0].is_ascii_digit() && b[3].is_ascii_digit()
}

/// The reminder's key: its time and line, not its page (a moved page doesn't remind again).
fn rem_key(r: &Reminder) -> String {
    use sha2::{Digest, Sha256};
    let h = Sha256::digest(format!("{} {}\n{}", r.date, r.time, r.line.trim()).as_bytes());
    h[..10].iter().map(|b| format!("{b:02x}")).collect()
}

/// `[[Page|shown]]` -> "shown", `[[Page#Part]]` -> "Page › Part" (and `![[…]]` the same).
fn unwiki(s: &str) -> String {
    crate::links::map_wikilinks(s, |inner| match inner.split_once('|') {
        Some((_, a)) if !a.trim().is_empty() => a.trim().to_string(),
        _ => inner.split('|').next().unwrap_or("").replacen('#', " › ", 1).trim().to_string(),
    })
}

/// A line as a notice shows it: the markup taken off, short.
fn snippet(line: &str) -> String {
    let t = line.trim().trim_start_matches(['-', '*', '+', '>', '#', ' ']).trim_start_matches("[ ] ").trim_start_matches("[x] ");
    let s = crate::search::strip_inline(&unwiki(t));
    let s = s.trim();
    if s.chars().count() > SNIPPET { s.chars().take(SNIPPET - 1).collect::<String>() + "…" } else { s.to_string() }
}

// ---------------------------------------------------------------- accounts

/// The account of a writer: "owner", a user id, or none (a link visitor).
fn account_of(st: &AppState, w: &Writer) -> Option<String> {
    if w.by == TO_OWNER {
        return Some(TO_OWNER.into());
    }
    st.users.lock().unwrap().user_of_writer(&w.by).map(|u| u.id.clone())
}

/// Someone on a connected Burrow, in `reminders.json` and `inbox.json`: this and the token of the share with them.
const REMOTE: &str = "share:";

/// Who wrote it, as a reminder's setter: an account here, or someone on a connected Burrow.
fn setter_of(st: &AppState, w: &Writer) -> Option<String> {
    account_of(st, w).or_else(|| {
        w.remote.as_ref()?;
        let start = w.by.strip_prefix("share:").filter(|p| p.len() >= 8)?;
        st.shares.lock().unwrap().iter().find(|s| s.to_remote.is_some() && s.token.starts_with(start)).map(|s| format!("{REMOTE}{}", s.token))
    })
}

/// The time zone of the person share `token` is with, as their Burrow says.
pub fn remote_zone(st: &AppState, token: &str, tz: &str) {
    if jiff::tz::TimeZone::get(tz).is_err() {
        return;
    }
    let _l = lock().lock().unwrap();
    let p = st.root.join(INBOX);
    let mut ib: Inbox = read_json(&p);
    let a = ib.accounts.entry(format!("{REMOTE}{token}")).or_default();
    if a.tz.as_deref() != Some(tz) {
        a.tz = Some(tz.into());
        write_json(&p, &ib);
    }
}

/// The time zone `acct`'s browser last reported.
pub fn own_zone(st: &AppState, acct: &str) -> Option<String> {
    read_json::<Inbox>(&st.root.join(INBOX)).accounts.get(acct)?.tz.clone()
}

/// Whether page `real` is in a password-locked folder (locked to everyone who hasn't unlocked it).
fn under_lock(st: &AppState, real: &str) -> bool {
    st.locks.all(st).iter().any(|l| crate::notes::is_at_or_under(real, &l.path))
}

/// The caller's own account (the inbox is for accounts only).
fn caller_account(scope: &Scope) -> ApiResult<String> {
    if scope.is_owner() {
        return Ok(TO_OWNER.into());
    }
    scope.user.clone().ok_or_else(|| ApiError::forbidden("no inbox"))
}

fn scope_of(st: &AppState, acct: &str) -> Option<Scope> {
    if acct == TO_OWNER {
        return Some(st.owner_scope());
    }
    let u = st.users.lock().unwrap().find(acct).cloned()?;
    st.user_scope(&u).ok()
}

fn can_see(st: &AppState, acct: &str, real: &str) -> bool {
    scope_of(st, acct).is_some_and(|s| s.root_of(real).is_some())
}

fn username_of(st: &AppState, acct: &str) -> String {
    let u = st.users.lock().unwrap();
    if acct == TO_OWNER { u.owner.username.clone().unwrap_or_else(|| TO_OWNER.into()) } else { u.find(acct).map(|x| x.username.clone()).unwrap_or_default() }
}

fn name_of(st: &AppState, acct: &str) -> String {
    st.users.lock().unwrap().display_name((acct != TO_OWNER).then_some(acct))
}

// ---------------------------------------------------------------- the inbox

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
struct Inbox {
    #[serde(default)]
    accounts: BTreeMap<String, Account>,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
struct Account {
    /// IANA time zone the person's browser reported ("Europe/Oslo").
    #[serde(default, skip_serializing_if = "Option::is_none")]
    tz: Option<String>,
    #[serde(default)]
    items: Vec<Notice>,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
struct Notice {
    id: String,
    /// "mention" (in a page), "comment" (in a comment) or "reminder".
    kind: String,
    /// Real path of the page.
    path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    by: Option<Writer>,
    at: u64,
    text: String,
    /// A reminder's time as written: "2026-12-10 09:00".
    #[serde(default, skip_serializing_if = "Option::is_none")]
    when: Option<String>,
    #[serde(default)]
    read: bool,
    /// From a connected Burrow (`path` is empty): where it opens here (`/r/<id>#/…`), the page's
    /// title and who it's from, as that Burrow said.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    who: Option<String>,
}

/// What a connected Burrow says about something there.
pub struct FromPeer<'a> {
    pub title: &'a str,
    pub text: &'a str,
    /// Where it opens here: a share from that Burrow (`/r/<id>#/…`).
    pub url: &'a str,
    pub who: &'a str,
    /// When a reminder is due, as written.
    pub when: Option<String>,
    /// When it happened (unix ms), if it waited.
    pub at: Option<u64>,
}

/// A notice from a connected Burrow for account `to` here: `kind` "share", "mention", "comment" or
/// "reminder".
pub fn deliver_remote(st: &AppState, to: &str, kind: &str, n: FromPeer) {
    deliver(st, to, Notice {
        id: new_id(), kind: kind.into(), path: String::new(), by: None, at: n.at.unwrap_or(u64::MAX).min(now_ms()), text: snippet(n.text), when: n.when, read: false,
        url: Some(n.url.into()), title: Some(n.title.chars().take(200).collect()), who: Some(n.who.into()),
    });
}

/// Link or invite `s` was claimed by `who` ("Kim", or "Bo · Bo’s Burrow"): its maker hears about
/// it, with what was on it, opening its first page.
pub fn claimed(st: &AppState, s: &crate::shares::Share, who: &str) {
    let to = s.by.clone().unwrap_or_else(|| TO_OWNER.to_string());
    let items: Vec<(String, bool)> = if s.is_person() { s.items.iter().map(|i| (i.path.clone(), i.is_dir)).collect() } else { vec![(s.path.clone(), s.is_dir)] };
    let names: Vec<String> = items.iter().map(|(p, _)| title_of(p)).filter(|n| !n.is_empty()).collect();
    let title = match names.as_slice() {
        [] => "some of your notes".to_string(),
        [one] => one.clone(),
        [a, b] => format!("{a} and {b}"),
        [a, rest @ ..] => format!("{a} and {} more", rest.len()),
    };
    let page = items.iter().find(|(p, d)| !d && p.ends_with(".md")).map(|(p, _)| p.clone()).unwrap_or_default();
    let kind = if s.is_person() { "accepted" } else { "claimed" };
    deliver(st, &to, Notice {
        id: new_id(), kind: kind.into(), path: page, by: None, at: now_ms(), text: String::new(), when: None, read: false,
        url: None, title: Some(title.chars().take(200).collect()), who: Some(who.chars().take(120).collect()),
    });
}

/// The owner hears that backups stopped working; it opens Settings, where it says more.
pub fn backup_failed(st: &AppState, why: &str) {
    deliver(st, TO_OWNER, Notice {
        id: new_id(), kind: "backup".into(), path: String::new(), by: None, at: now_ms(), text: snippet(why), when: None, read: false,
        url: Some("/#/.settings/about".into()), title: Some("Backups".into()), who: None,
    });
}

fn lock() -> &'static Mutex<()> {
    static L: OnceLock<Mutex<()>> = OnceLock::new();
    L.get_or_init(|| Mutex::new(()))
}

fn read_json<T: for<'a> Deserialize<'a> + Default>(p: &Path) -> T {
    fs::read(p).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
}

fn write_json<T: Serialize>(p: &Path, v: &T) {
    if let Some(d) = p.parent() {
        let _ = fs::create_dir_all(d);
    }
    match serde_json::to_vec_pretty(v) {
        Ok(b) => {
            if let Err(e) = atomic_write(p, &b) {
                eprintln!("notify: saving {}: {e}", p.display());
            }
        }
        Err(e) => eprintln!("notify: {e}"),
    }
}

fn new_id() -> String {
    crate::auth::random_hex(6)
}

/// Title of a page for a notice: its file name.
fn title_of(real: &str) -> String {
    let n = real.rsplit('/').next().unwrap_or(real);
    n.strip_suffix(".md").unwrap_or(n).to_string()
}

/// A notice for `to`: into the inbox, and to their devices.
fn deliver(st: &AppState, to: &str, n: Notice) {
    {
        let _l = lock().lock().unwrap();
        let p = st.root.join(INBOX);
        let mut ib: Inbox = read_json(&p);
        let a = ib.accounts.entry(to.to_string()).or_default();
        // the same mention again soon (saved twice, shared then mentioned): once is enough
        if n.kind != "reminder" && a.items.iter().any(|x| x.kind == n.kind && x.path == n.path && x.url == n.url && x.title == n.title && x.text == n.text && n.at.saturating_sub(x.at) < 10 * 60_000) {
            return;
        }
        a.items.insert(0, n.clone());
        a.items.truncate(MAX_ITEMS);
        write_json(&p, &ib);
    }
    let (url, page_title, who) = match &n.url {
        Some(u) => (u.clone(), n.title.clone().unwrap_or_default(), n.who.clone().unwrap_or_default()),
        None => {
            let Some(scope) = scope_of(st, to) else { return };
            let page = scope.to_client(&n.path).unwrap_or_default();
            let who = n.who.clone().or_else(|| n.by.as_ref().map(|w| who_for(st, w, to))).unwrap_or_default();
            (format!("/#/{}", url_path(&page)), n.title.clone().unwrap_or_else(|| title_of(&n.path)), who)
        }
    };
    let title = match n.kind.as_str() {
        "backup" => "The backup failed".to_string(),
        "reminder" => format!("Reminder · {page_title}"),
        "comment" => format!("{who} mentioned you in a comment on {page_title}"),
        "share" => format!("{who} shared {page_title} with you"),
        "claimed" => format!("{who} added {page_title} to their space"),
        "accepted" => format!("{who} accepted your invite to {page_title}"),
        _ => format!("{who} mentioned you in {page_title}"),
    };
    let body = if under_lock(st, &n.path) { "" } else { &n.text };
    crate::push::send(st, to, json!({ "title": title, "body": body, "url": url, "tag": n.id }));
}

/// How `to` sees the writer's name (their own: "You").
fn who_for(st: &AppState, w: &Writer, to: &str) -> String {
    let viewer = if to == TO_OWNER { Writer::owner() } else { Writer { by: format!("user:{to}"), name: None, person: false, of: None, via: None, remote: None } };
    let shares = st.shares.lock().unwrap().clone();
    let users = st.users.lock().unwrap().clone();
    history::label(w, &viewer, &shares, &users).1
}

fn url_path(p: &str) -> String {
    p.split('/')
        .map(|s| s.bytes().map(|b| if b.is_ascii_alphanumeric() || b"-._~".contains(&b) { (b as char).to_string() } else { format!("%{b:02X}") }).collect::<String>())
        .collect::<Vec<_>>()
        .join("/")
}

// ---------------------------------------------------------------- people on connected Burrows

/// Who `@name` is on a connected Burrow, for page `real`: a share with an account there (by its
/// username) that covers the page, when no account here has the name (ours come first). Trailing
/// punctuation is tried without, as in `resolve`.
fn remote_of(shares: &[crate::shares::Share], users: &crate::users::Users, real: &str, name: &str) -> Option<crate::shares::Share> {
    let mut n = name;
    loop {
        let lower = n.to_ascii_lowercase();
        if n.len() >= 2 && users.account(&lower).is_none()
            && let Some(s) = shares.iter().find(|s| s.claimed.is_some() && s.to_remote.as_deref() == Some(lower.as_str()) && s.covers(real))
        {
            return Some(s.clone());
        }
        let t = n.trim_end_matches(['.', '-', '_']);
        if t.len() == n.len() || t.is_empty() {
            return None;
        }
        n = t;
    }
}

/// The writer's name as someone on another Burrow sees it.
fn who_out(st: &AppState, w: &Writer) -> String {
    let nobody = Writer { by: "peer".into(), name: None, person: false, of: None, via: None, remote: None };
    let shares = st.shares.lock().unwrap().clone();
    let users = st.users.lock().unwrap().clone();
    history::label(w, &nobody, &shares, &users).1
}

/// Mentions in `new` (not in `old`) of people on connected Burrows: their Burrow puts a notice in
/// their inbox that opens the page there. Not the writer themselves.
fn notify_remote(st: &AppState, real: &str, old: &str, new: &str, kind: &str, text_of: impl Fn(&str) -> String, w: &Writer) {
    // nobody can unlock a folder from another Burrow
    if under_lock(st, real) {
        return;
    }
    let shares = st.shares.lock().unwrap().clone();
    let users = st.users.lock().unwrap().clone();
    let had: HashSet<String> = mentions(old).into_iter().filter_map(|(n, _)| remote_of(&shares, &users, real, &n)).map(|s| s.token).collect();
    let mut done = HashSet::new();
    for (n, line) in mentions(new) {
        let Some(s) = remote_of(&shares, &users, real, &n) else { continue };
        let mine = w.by.strip_prefix("share:").is_some_and(|p| s.token.starts_with(p));
        if mine || had.contains(&s.token) || !done.insert(s.token.clone()) {
            continue;
        }
        let Some(peer) = s.claimed.as_deref().and_then(|p| st.fed.peer(p)) else { continue };
        let page = crate::shares::Scope::for_share(&s).to_client(real).unwrap_or_default();
        let args = json!({ "token": s.token, "username": s.to_remote, "account": s.to_account, "kind": kind, "path": page, "title": title_of(real), "text": text_of(&line), "who": who_out(st, w) });
        crate::fed::tell(st, peer, "notify", args);
    }
}

/// Reminder `r` on page `real`, for the person share `token` is with: in their inbox, on their Burrow.
/// False: that Burrow is too old to take reminders.
fn remind_remote(st: &AppState, token: &str, real: &str, r: &Reminder) -> bool {
    let Some(s) = st.find_share(token).filter(|s| s.to_remote.is_some() && s.taken.is_none() && s.covers(real)) else { return true };
    if under_lock(st, real) {
        return true;
    }
    let Some(peer) = s.claimed.as_deref().and_then(|p| st.fed.peer(p)) else { return true };
    if !st.fed.line.collects(&peer.id) {
        return false;
    }
    let page = Scope::for_share(&s).to_client(real).unwrap_or_default();
    let args = json!({ "token": s.token, "username": s.to_remote, "account": s.to_account, "kind": "reminder", "path": page, "title": title_of(real), "text": snippet(&r.line), "when": format!("{} {}", r.date, r.time) });
    crate::fed::tell(st, peer, "notify", args);
    true
}

// ---------------------------------------------------------------- saves and comments

/// After a page was saved: notify the people it newly mentions (who can see it), and note who set its new
/// reminders. `old` is the text before (None: a new page).
pub fn on_write(st: &AppState, real: &str, old: Option<&[u8]>, new: &str, w: &Writer) {
    if !real.ends_with(".md") {
        return;
    }
    let old = old.map(String::from_utf8_lossy).unwrap_or_default();
    let me = account_of(st, w);
    let had: HashSet<String> = {
        let users = st.users.lock().unwrap();
        mentions(&old).into_iter().filter_map(|(n, _)| resolve(&users, &n)).collect()
    };
    let now: Vec<(String, String)> = {
        let users = st.users.lock().unwrap();
        mentions(new).into_iter().filter_map(|(n, l)| resolve(&users, &n).map(|a| (a, l))).collect()
    };
    let mut done = HashSet::new();
    for (acct, line) in now {
        if had.contains(&acct) || me.as_deref() == Some(acct.as_str()) || !done.insert(acct.clone()) || !can_see(st, &acct, real) {
            continue;
        }
        deliver(st, &acct, Notice { id: new_id(), kind: "mention".into(), path: real.into(), by: Some(w.clone()), at: now_ms(), text: snippet(&line), when: None, read: false, url: None, title: None, who: None });
    }
    notify_remote(st, real, &old, new, "mention", snippet, w);
    // who set the new reminders: they're reminded (not the page's owner)
    let old_keys: HashSet<String> = reminders(&old).iter().map(rem_key).collect();
    let fresh: Vec<String> = reminders(new).iter().map(rem_key).filter(|k| !old_keys.contains(k)).collect();
    if let (false, Some(me)) = (fresh.is_empty(), setter_of(st, w)) {
        let _l = lock().lock().unwrap();
        let p = st.root.join(REMINDERS);
        let mut r: RemStore = read_json(&p);
        for k in fresh {
            r.setters.insert(k, me.clone());
        }
        write_json(&p, &r);
    }
    nudge();
}

/// A comment's text was added or changed (`old`: what it said before): notify who it newly mentions.
pub fn on_comment(st: &AppState, real: &str, old: &str, text: &str, w: &Writer) {
    let users = st.users.lock().unwrap().clone();
    let had: HashSet<String> = mentions(old).into_iter().filter_map(|(n, _)| resolve(&users, &n)).collect();
    let me = account_of(st, w);
    let mut done = HashSet::new();
    for (n, _) in mentions(text) {
        let Some(acct) = resolve(&users, &n) else { continue };
        if had.contains(&acct) || me.as_deref() == Some(acct.as_str()) || !done.insert(acct.clone()) || !can_see(st, &acct, real) {
            continue;
        }
        deliver(st, &acct, Notice { id: new_id(), kind: "comment".into(), path: real.into(), by: Some(w.clone()), at: now_ms(), text: snippet(text), when: None, read: false, url: None, title: None, who: None });
    }
    notify_remote(st, real, old, text, "comment", |_| snippet(text), w);
}

// ---------------------------------------------------------------- reminders

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
struct RemStore {
    /// Reminders due before this (ms) never fire: the ones already in the notes when reminders came.
    #[serde(default)]
    since: u64,
    /// Keys of the reminders that have fired, oldest first.
    #[serde(default)]
    fired: Vec<String>,
    /// Who set a reminder (its key -> account), when it was written in Burrow.
    #[serde(default)]
    setters: BTreeMap<String, String>,
}

type FileCache = HashMap<PathBuf, (SystemTime, u64, Arc<Vec<Reminder>>)>;

fn cache() -> &'static Mutex<FileCache> {
    static C: OnceLock<Mutex<FileCache>> = OnceLock::new();
    C.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Wakes the reminder clock early (a save may have added one due now).
fn nudge() {
    if let Some(n) = NUDGE.get() {
        n.notify_one();
    }
}
static NUDGE: OnceLock<tokio::sync::Notify> = OnceLock::new();

/// Every note's reminders: the vault's and each user's own notes', as (real path, reminders). A file is read
/// again only when it changed.
fn all_reminders(st: &AppState) -> Vec<(String, Arc<Vec<Reminder>>)> {
    let mut files = Vec::new();
    crate::notes::md_files(&st.root, "", &mut files);
    let spaces: Vec<String> = st.users.lock().unwrap().users.iter().map(|u| u.space.clone()).collect();
    for s in spaces {
        crate::notes::md_files(&st.root.join(&s), &s, &mut files);
    }
    let mut c = cache().lock().unwrap();
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for (real, abs) in files {
        let Ok(m) = fs::metadata(&abs) else { continue };
        let (mt, len) = (m.modified().unwrap_or(SystemTime::UNIX_EPOCH), m.len());
        seen.insert(abs.clone());
        let rs = match c.get(&abs) {
            Some((t, l, r)) if *t == mt && *l == len => r.clone(),
            _ => {
                let r = Arc::new(if len > 4_000_000 { Vec::new() } else { fs::read_to_string(&abs).map(|t| reminders(&t)).unwrap_or_default() });
                c.insert(abs.clone(), (mt, len, r.clone()));
                r
            }
        };
        if !rs.is_empty() {
            out.push((real, rs));
        }
    }
    c.retain(|k, _| seen.contains(k));
    out
}

/// `acct`'s time zone, as their browser last reported it (else the server's).
pub fn zone_of(st: &AppState, acct: &str) -> jiff::tz::TimeZone {
    let ib: Inbox = read_json(&st.root.join(INBOX));
    ib.accounts.get(acct).and_then(|a| a.tz.clone()).and_then(|t| jiff::tz::TimeZone::get(&t).ok()).unwrap_or_else(jiff::tz::TimeZone::system)
}

/// When a reminder is due for `acct`: its local time in their time zone (else the server's), in ms.
fn due_ms(st: &AppState, acct: &str, r: &Reminder) -> Option<u64> {
    let zone = zone_of(st, acct);
    let dt: jiff::civil::DateTime = format!("{}T{}:00", r.date, r.time).parse().ok()?;
    let z = dt.to_zoned(zone).ok()?;
    u64::try_from(z.timestamp().as_millisecond()).ok()
}

/// The owner of a page's reminders when nobody set them in Burrow: a user's own notes are theirs, the rest
/// the owner's.
fn default_owner(st: &AppState, real: &str) -> String {
    let users = st.users.lock().unwrap();
    users.users.iter().find(|u| crate::notes::is_at_or_under(real, &u.space)).map(|u| u.id.clone()).unwrap_or_else(|| TO_OWNER.into())
}

/// Fire the reminders that are due. Returns how many fired.
pub fn tick(st: &AppState) -> usize {
    let now = now_ms();
    let p = st.root.join(REMINDERS);
    let mut store: RemStore = {
        let _l = lock().lock().unwrap();
        read_json(&p)
    };
    let first = store.since == 0;
    if first {
        store.since = now;
    }
    let fired: HashSet<String> = store.fired.iter().cloned().collect();
    let mut fire = Vec::new();
    let (shares, users) = (st.shares.lock().unwrap().clone(), st.users.lock().unwrap().clone());
    for (real, rs) in all_reminders(st) {
        for r in rs.iter() {
            let key = rem_key(r);
            if fired.contains(&key) {
                continue;
            }
            let mut to: Vec<String> = vec![store.setters.get(&key).cloned().unwrap_or_else(|| default_owner(st, &real))];
            for (n, _) in mentions(&r.line) {
                let a = resolve(&users, &n).or_else(|| remote_of(&shares, &users, &real, &n).map(|s| format!("{REMOTE}{}", s.token)));
                if let Some(a) = a
                    && !to.contains(&a)
                {
                    to.push(a);
                }
            }
            let Some(due) = due_ms(st, &to[0], r) else { continue };
            if due > now {
                continue;
            }
            if due >= store.since {
                fire.push((real.clone(), r.clone(), to));
            }
            // (one already due when reminders started: marked, never shown)
            store.fired.push(key);
        }
    }
    let n = fire.len();
    if first || !fire.is_empty() || store.fired.len() > fired.len() {
        let excess = store.fired.len().saturating_sub(MAX_FIRED);
        store.fired.drain(..excess);
        let _l = lock().lock().unwrap();
        // setters may have changed meanwhile: keep theirs, ours for the rest
        let cur: RemStore = read_json(&p);
        let mut merged = cur.clone();
        merged.since = if cur.since == 0 { store.since } else { cur.since };
        let have: HashSet<String> = merged.fired.iter().cloned().collect();
        merged.fired.extend(store.fired.into_iter().filter(|k| !have.contains(k)));
        let excess = merged.fired.len().saturating_sub(MAX_FIRED);
        merged.fired.drain(..excess);
        write_json(&p, &merged);
    }
    for (real, r, to) in fire {
        for (i, mut acct) in to.clone().into_iter().enumerate() {
            if let Some(token) = acct.strip_prefix(REMOTE) {
                let owner = default_owner(st, &real);
                if remind_remote(st, token, &real, &r) || i > 0 || to.contains(&owner) {
                    continue;
                }
                acct = owner;
            }
            if !can_see(st, &acct, &real) {
                continue;
            }
            deliver(st, &acct, Notice { id: new_id(), kind: "reminder".into(), path: real.clone(), by: None, at: now, text: snippet(&r.line), when: Some(format!("{} {}", r.date, r.time)), read: false, url: None, title: None, who: None });
        }
    }
    n
}

/// The reminder clock: every 30 seconds, and right after a save.
pub fn start(st: Arc<AppState>) {
    let wake = NUDGE.get_or_init(tokio::sync::Notify::new);
    tokio::spawn(async move {
        loop {
            let s = st.clone();
            let _ = tokio::task::spawn_blocking(move || tick(&s)).await;
            tokio::select! {
                _ = tokio::time::sleep(Duration::from_secs(30)) => {}
                _ = wake.notified() => { tokio::time::sleep(Duration::from_millis(500)).await; }
            }
        }
    });
}

// ---------------------------------------------------------------- API

/// `GET /api/inbox`: the caller's notices (newest first), unread count and the push key.
pub async fn list(State(st): St, headers: HeaderMap) -> ApiResult<Json<Value>> {
    let scope = st.scope(&headers)?;
    let acct = caller_account(&scope)?;
    let v = blocking(move || {
        let ib: Inbox = {
            let _l = lock().lock().unwrap();
            read_json(&st.root.join(INBOX))
        };
        let a = ib.accounts.get(&acct).cloned().unwrap_or_default();
        let items: Vec<Value> = a
            .items
            .iter()
            .map(|n| {
                if let Some(u) = &n.url {
                    return json!({ "id": n.id, "kind": n.kind, "page": null, "url": u, "title": n.title, "at": n.at, "text": n.text, "when": n.when, "read": n.read, "who": n.who });
                }
                let page = (!n.path.is_empty()).then(|| scope.to_client(&n.path)).flatten();
                json!({
                    "id": n.id, "kind": n.kind, "page": page, "title": n.title.clone().unwrap_or_else(|| title_of(&n.path)), "at": n.at, "text": if scope.hidden(&n.path) { "" } else { &n.text }, "when": n.when, "read": n.read,
                    "who": n.who.clone().or_else(|| n.by.as_ref().map(|w| who_for(&st, w, &acct))),
                })
            })
            .collect();
        let unread = a.items.iter().filter(|n| !n.read).count();
        Ok(json!({ "items": items, "unread": unread, "tz": a.tz, "pushKey": crate::push::public_key(&st) }))
    })
    .await?;
    Ok(Json(v))
}

#[derive(Deserialize)]
pub struct InboxOp {
    op: String,
    #[serde(default)]
    id: Option<String>,
    #[serde(default)]
    tz: Option<String>,
    #[serde(default)]
    endpoint: Option<String>,
    #[serde(default)]
    p256dh: Option<String>,
    #[serde(default)]
    auth: Option<String>,
}

/// `POST /api/inbox {op}`: read / unread / read-all / delete / clear (a notice, or all), tz (the browser's
/// time zone), push-on / push-off (this browser's push subscription), push-test.
pub async fn change(State(st): St, headers: HeaderMap, J(b): J<InboxOp>) -> ApiResult<Json<Value>> {
    let scope = st.scope(&headers)?;
    let acct = caller_account(&scope)?;
    let origin = headers.get("origin").and_then(|v| v.to_str().ok()).map(str::to_string).or_else(|| headers.get("host").and_then(|v| v.to_str().ok()).map(|h| format!("https://{h}"))).unwrap_or_default();
    blocking(move || {
        match b.op.as_str() {
            "push-on" => {
                let (e, k, a) = (b.endpoint.unwrap_or_default(), b.p256dh.unwrap_or_default(), b.auth.unwrap_or_default());
                crate::push::subscribe(&st, &acct, &e, &k, &a, &origin).map_err(ApiError::bad)?;
                return Ok(json!({ "ok": true }));
            }
            "push-off" => {
                crate::push::unsubscribe(&st, &acct, b.endpoint.as_deref().unwrap_or(""));
                return Ok(json!({ "ok": true }));
            }
            "push-has" => return Ok(json!({ "on": crate::push::has(&st, &acct, b.endpoint.as_deref().unwrap_or("")) })),
            "push-test" => {
                crate::push::send(&st, &acct, json!({ "title": "Burrow", "body": "Notifications are on for this device.", "url": "/", "tag": "test" }));
                return Ok(json!({ "ok": true }));
            }
            _ => {}
        }
        let _l = lock().lock().unwrap();
        let p = st.root.join(INBOX);
        let mut ib: Inbox = read_json(&p);
        let a = ib.accounts.entry(acct).or_default();
        match b.op.as_str() {
            "read" | "unread" => {
                let id = b.id.unwrap_or_default();
                let n = a.items.iter_mut().find(|n| n.id == id).ok_or_else(|| ApiError::not_found("not found"))?;
                n.read = b.op == "read";
            }
            "read-all" => a.items.iter_mut().for_each(|n| n.read = true),
            "delete" => {
                let id = b.id.unwrap_or_default();
                a.items.retain(|n| n.id != id);
            }
            "clear" => a.items.clear(),
            "tz" => {
                let tz = b.tz.unwrap_or_default();
                if jiff::tz::TimeZone::get(&tz).is_err() {
                    return Err(ApiError::bad("unknown time zone"));
                }
                if a.tz.as_deref() == Some(tz.as_str()) {
                    return Ok(json!({ "ok": true }));
                }
                a.tz = Some(tz);
            }
            _ => return Err(ApiError::bad("unknown op")),
        }
        let unread = a.items.iter().filter(|n| !n.read).count();
        write_json(&p, &ib);
        Ok(json!({ "ok": true, "unread": unread }))
    })
    .await
    .map(Json)
}

#[derive(Deserialize)]
pub struct PathQ {
    path: String,
}

/// `GET /api/people?path=`: who can be mentioned on a page, and whether each can see it. Everyone who can
/// see the page; for the owner every user, for a user also the people they share with.
pub async fn people(State(st): St, headers: HeaderMap, Q(q): Q<PathQ>) -> ApiResult<Json<Value>> {
    let scope = st.scope(&headers)?;
    if !scope.is_owner() && !scope.is_virtual() {
        return Err(ApiError::forbidden("not available"));
    }
    let real = note_real(&scope, &q.path)?;
    let me = if scope.is_owner() { Some(TO_OWNER.to_string()) } else { scope.user.clone() };
    let v = blocking(move || {
        let users = st.users.lock().unwrap().clone();
        let mine: HashSet<String> = match &me {
            Some(m) => st.grants.lock().unwrap().iter().filter(|g| g.by.as_deref() == if m == TO_OWNER { None } else { Some(m.as_str()) }).map(|g| g.to.clone()).collect(),
            None => HashSet::new(),
        };
        let mut out = Vec::new();
        let mut accts: Vec<String> = vec![TO_OWNER.into()];
        accts.extend(users.users.iter().map(|u| u.id.clone()));
        for a in accts {
            if me.as_deref() == Some(a.as_str()) {
                continue;
            }
            let sees = can_see(&st, &a, &real);
            let known = scope.is_owner() || mine.contains(&a) || a == TO_OWNER;
            if !sees && !known {
                continue;
            }
            out.push(json!({ "username": username_of(&st, &a), "name": name_of(&st, &a), "access": sees, "owner": a == TO_OWNER }));
        }
        // people on connected Burrows the page is shared with (when the name isn't one of ours)
        let mut seen = HashSet::new();
        for s in st.shares.lock().unwrap().iter().filter(|s| s.claimed.is_some() && s.covers(&real)) {
            let (Some(un), Some(p)) = (&s.to_remote, s.claimed.as_deref().and_then(|p| st.fed.peer(p))) else { continue };
            if users.account(un).is_some() || !seen.insert(un.clone()) {
                continue;
            }
            let name = s.name.clone().unwrap_or_else(|| un.clone());
            out.push(json!({ "username": un, "name": name, "access": true, "owner": false, "burrow": crate::fed::burrow_label(&p.name) }));
        }
        Ok(json!({ "people": out }))
    })
    .await?;
    Ok(Json(v))
}

#[derive(Deserialize)]
pub struct MentionBody {
    path: String,
    username: String,
}

/// `POST /api/mention {path, username}`: notify someone mentioned on a page after they were given access to
/// it (the save that added the mention came before the share). Only if the page mentions them.
pub async fn mention(State(st): St, headers: HeaderMap, J(b): J<MentionBody>) -> ApiResult<Json<Value>> {
    let scope = st.scope(&headers)?;
    if !scope.is_owner() && !scope.is_virtual() {
        return Err(ApiError::forbidden("not available"));
    }
    let real = note_real(&scope, &b.path)?;
    let w = Writer::from_scope(&scope);
    let v = blocking(move || {
        let text = fs::read_to_string(crate::notes::resolve(&st.root, &real)?).map_err(|_| ApiError::not_found("not found"))?;
        let Some(acct) = st.users.lock().unwrap().account(&b.username) else { return Ok(json!({ "sent": false })) };
        let line = {
            let users = st.users.lock().unwrap();
            mentions(&text).into_iter().find(|(n, _)| resolve(&users, n).as_deref() == Some(acct.as_str())).map(|x| x.1)
        };
        let Some(line) = line else { return Ok(json!({ "sent": false })) };
        if !can_see(&st, &acct, &real) || account_of(&st, &w).as_deref() == Some(acct.as_str()) {
            return Ok(json!({ "sent": false }));
        }
        deliver(&st, &acct, Notice { id: new_id(), kind: "mention".into(), path: real, by: Some(w), at: now_ms(), text: snippet(&line), when: None, read: false, url: None, title: None, who: None });
        Ok(json!({ "sent": true }))
    })
    .await?;
    Ok(Json(v))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mentions_start_a_word_and_skip_code() {
        let t = "Hi @sam and @maja.\nmail a@b.org or `@code`\n```\n@fenced\n```\n(@owner) @x @Ab";
        let m: Vec<String> = mentions(t).into_iter().map(|x| x.0).collect();
        assert_eq!(m, ["sam", "maja.", "owner"]);
    }

    #[test]
    fn reminders_are_found_with_or_without_a_time() {
        let r = reminders("- [ ] Call Anna ⏰ 2026-12-10 09:30\n- Pay ⏰ 2026-12-11\nno ⏰ 2026-13-40 here\n```\n⏰ 2026-12-12 10:00\n```");
        assert_eq!(r.len(), 2);
        assert_eq!((r[0].date.as_str(), r[0].time.as_str()), ("2026-12-10", "09:30"));
        assert_eq!((r[1].date.as_str(), r[1].time.as_str()), ("2026-12-11", "09:00"));
        assert_ne!(rem_key(&r[0]), rem_key(&r[1]));
    }

    #[test]
    fn a_reminder_is_due_in_its_time_zone() {
        let dir = std::env::temp_dir().join(format!("burrow-notify-{}", new_id()));
        fs::create_dir_all(dir.join(".burrow")).unwrap();
        let st = crate::test_state(&dir);
        let r = Reminder { date: "2026-07-01".into(), time: "09:00".into(), line: String::new() };
        write_json(&st.root.join(INBOX), &Inbox { accounts: BTreeMap::from([(TO_OWNER.to_string(), Account { tz: Some("Europe/Oslo".into()), items: vec![] })]) });
        // 09:00 in Oslo in summer is 07:00 UTC
        assert_eq!(due_ms(&st, TO_OWNER, &r), Some(1_782_889_200_000));
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn snippets_lose_their_markup() {
        assert_eq!(snippet("- [ ] **Call** [[Anna]] ⏰ 2026-12-10"), "Call Anna ⏰ 2026-12-10");
    }
}
