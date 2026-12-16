//! Comments on a page: threads anchored to a piece of its text, with replies,
//! kept in `.burrow/history/<real path>/comments.json` beside the page's
//! history, so they move, go to the trash and come back with it. The note
//! itself never changes, so Obsidian and other editors don't see them.
//!
//! Who: the owner, users and person links (everyone with a name). Plain links
//! neither see nor add comments. Anyone who can see the page can comment on it;
//! a message is edited or deleted by its author (the owner may delete any).
//! The anchor is the quoted text with a little context around it; the client
//! finds it in the page again, and a thread whose text is gone stays listed.

use std::fs;
use std::path::PathBuf;
use std::sync::Arc;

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
use crate::shares::Scope;

type St = State<Arc<AppState>>;

const FILE: &str = "comments.json";
const MAX_TEXT: usize = 10_000;
const MAX_QUOTE: usize = 2_000;
const MAX_CONTEXT: usize = 64;
const MAX_THREADS: usize = 1_000;
const MAX_MESSAGES: usize = 500;

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
struct Doc {
    #[serde(default)]
    threads: Vec<Thread>,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
struct Thread {
    id: String,
    /// The text commented on, and up to 64 characters before and after it.
    quote: String,
    #[serde(default)]
    prefix: String,
    #[serde(default)]
    suffix: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    resolved: Option<Stamp>,
    messages: Vec<Message>,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
struct Stamp {
    by: Writer,
    at: u64,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
struct Message {
    id: String,
    by: Writer,
    at: u64,
    text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    edited: Option<u64>,
}

/// Commenting needs a name: the owner, a user or a person link.
fn access(st: &AppState, h: &HeaderMap) -> ApiResult<Scope> {
    let s = st.scope(h)?;
    // a link visitor has no name to comment under; someone on a connected Burrow does
    if !s.is_owner() && !s.is_virtual() && s.remote.is_none() {
        return Err(ApiError::forbidden("comments not available"));
    }
    Ok(s)
}

fn file(st: &AppState, real: &str) -> PathBuf {
    history::dir(&st.root, real).join(FILE)
}

fn load(st: &AppState, real: &str) -> Doc {
    fs::read(file(st, real)).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
}

fn store(st: &AppState, real: &str, d: &Doc) -> ApiResult<()> {
    let f = file(st, real);
    if d.threads.is_empty() {
        let _ = fs::remove_file(&f);
        if let Some(p) = f.parent() {
            let _ = fs::remove_dir(p);
        }
        return Ok(());
    }
    if let Some(p) = f.parent() {
        fs::create_dir_all(p)?;
    }
    atomic_write(&f, &serde_json::to_vec_pretty(d).map_err(|_| ApiError::internal())?)?;
    Ok(())
}

fn new_id() -> String {
    crate::auth::random_hex(6)
}

fn truncate(s: &str, n: usize) -> String {
    s.chars().take(n).collect()
}

fn text_of(s: &str) -> ApiResult<String> {
    let t = s.trim();
    if t.is_empty() {
        return Err(ApiError::bad("empty comment"));
    }
    if t.chars().count() > MAX_TEXT {
        return Err(ApiError::bad("comment too long"));
    }
    Ok(t.to_string())
}

/// The same person: the same writer, or two writers of one user.
fn same(a: &Writer, b: &Writer, st: &AppState) -> bool {
    if a.by == b.by {
        return true;
    }
    let users = st.users.lock().unwrap();
    users.user_of_writer(&a.by).zip(users.user_of_writer(&b.by)).is_some_and(|(x, y)| x.id == y.id)
}

/// The threads as `viewer` sees them: names (never ids or link tokens of
/// others), and what they may do with each message.
fn view(st: &AppState, d: &Doc, viewer: &Writer, owner: bool) -> Value {
    let shares = st.shares.lock().unwrap().clone();
    let users = st.users.lock().unwrap().clone();
    let who = |w: &Writer| history::label(w, viewer, &shares, &users).1;
    let threads: Vec<Value> = d
        .threads
        .iter()
        .map(|t| {
            let msgs: Vec<Value> = t
                .messages
                .iter()
                .map(|m| {
                    let mine = same(&m.by, viewer, st);
                    json!({ "id": m.id, "who": who(&m.by), "at": m.at, "text": m.text, "edited": m.edited, "mine": mine, "canDelete": mine || owner })
                })
                .collect();
            json!({
                "id": t.id, "quote": t.quote, "prefix": t.prefix, "suffix": t.suffix,
                "resolved": t.resolved.as_ref().map(|r| json!({ "who": who(&r.by), "at": r.at })),
                "messages": msgs,
            })
        })
        .collect();
    json!({ "threads": threads })
}

#[derive(Deserialize)]
pub struct ListQuery {
    path: String,
}

pub async fn list(State(st): St, headers: HeaderMap, Q(q): Q<ListQuery>) -> ApiResult<Json<Value>> {
    let scope = access(&st, &headers)?;
    let real = note_real(&scope, &q.path)?;
    let viewer = Writer::from_scope(&scope);
    let owner = scope.is_owner();
    let v = blocking(move || Ok(view(&st, &load(&st, &real), &viewer, owner))).await?;
    Ok(Json(v))
}

/// One change: `op` is new | reply | edit | delete | resolve | reopen.
#[derive(Deserialize, Default)]
pub struct Change {
    pub path: String,
    pub op: String,
    #[serde(default)]
    pub thread: String,
    #[serde(default)]
    pub message: String,
    #[serde(default)]
    pub text: String,
    #[serde(default)]
    pub quote: String,
    #[serde(default)]
    pub prefix: String,
    #[serde(default)]
    pub suffix: String,
}

/// The threads of the page at `real`, as `viewer` sees them.
pub(crate) fn threads(st: &AppState, real: &str, viewer: &Writer, owner: bool) -> Value {
    view(st, &load(st, real), viewer, owner)
}

pub async fn change(State(st): St, headers: HeaderMap, J(b): J<Change>) -> ApiResult<Json<Value>> {
    let scope = access(&st, &headers)?;
    let real = note_real(&scope, &b.path)?;
    if !st.root.join(&real).is_file() {
        return Err(ApiError::not_found("not found"));
    }
    let me = Writer::from_scope(&scope);
    let owner = scope.is_owner();
    let v = blocking(move || apply(&st, &real, &me, owner, &b)).await?;
    Ok(Json(v))
}

/// Make change `b` to the comments of the page at `real` as `me`: the threads after it (and the
/// new thread's id as `thread`).
pub(crate) fn apply(st: &AppState, real: &str, me: &Writer, owner: bool, b: &Change) -> ApiResult<Value> {
    let (st, me) = (st, me.clone());
    {
        let _w = st.write_lock.lock().unwrap();
        let mut d = load(st, real);
        let now = now_ms();
        let find = |d: &mut Doc, id: &str| d.threads.iter().position(|t| t.id == id).ok_or_else(|| ApiError::not_found("comment not found"));
        let mut made = None;
        // (what a message said before, what it says now): for its @mentions
        let mut said: Option<(String, String)> = None;
        match b.op.as_str() {
            "new" => {
                let quote = truncate(b.quote.trim_matches('\n'), MAX_QUOTE);
                if quote.trim().is_empty() {
                    return Err(ApiError::bad("nothing to comment on"));
                }
                if d.threads.len() >= MAX_THREADS {
                    return Err(ApiError::bad("too many comments on this page"));
                }
                let pre: Vec<char> = b.prefix.chars().collect();
                let id = new_id();
                d.threads.push(Thread {
                    id: id.clone(),
                    quote,
                    prefix: pre[pre.len().saturating_sub(MAX_CONTEXT)..].iter().collect(),
                    suffix: truncate(&b.suffix, MAX_CONTEXT),
                    resolved: None,
                    messages: vec![Message { id: new_id(), by: me.clone(), at: now, text: text_of(&b.text)?, edited: None }],
                });
                said = Some((String::new(), text_of(&b.text)?));
                made = Some(id);
            }
            "reply" => {
                let i = find(&mut d, &b.thread)?;
                if d.threads[i].messages.len() >= MAX_MESSAGES {
                    return Err(ApiError::bad("too many replies"));
                }
                let text = text_of(&b.text)?;
                said = Some((String::new(), text.clone()));
                let t = &mut d.threads[i];
                t.messages.push(Message { id: new_id(), by: me.clone(), at: now, text, edited: None });
                // a reply opens a resolved thread again
                t.resolved = None;
            }
            "edit" | "delete" => {
                let i = find(&mut d, &b.thread)?;
                let j = d.threads[i].messages.iter().position(|m| m.id == b.message).ok_or_else(|| ApiError::not_found("comment not found"))?;
                let mine = same(&d.threads[i].messages[j].by, &me, st);
                if b.op == "edit" {
                    if !mine {
                        return Err(ApiError::forbidden("only its author can edit a comment"));
                    }
                    let m = &mut d.threads[i].messages[j];
                    said = Some((m.text.clone(), text_of(&b.text)?));
                    m.text = text_of(&b.text)?;
                    m.edited = Some(now);
                } else {
                    if !mine && !owner {
                        return Err(ApiError::forbidden("only its author can delete a comment"));
                    }
                    // the first message is the thread: deleting it deletes the thread
                    if j == 0 {
                        d.threads.remove(i);
                    } else {
                        d.threads[i].messages.remove(j);
                    }
                }
            }
            "resolve" | "reopen" => {
                let i = find(&mut d, &b.thread)?;
                d.threads[i].resolved = (b.op == "resolve").then(|| Stamp { by: me.clone(), at: now });
            }
            _ => return Err(ApiError::bad("unknown change")),
        }
        store(st, real, &d)?;
        if let Some((old, new)) = &said {
            crate::notify::on_comment(st, real, old, new, &me);
        }
        let mut v = view(st, &d, &me, owner);
        if let Some(id) = made {
            v["thread"] = json!(id);
        }
        Ok(v)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_thread_round_trips_and_its_file_goes_when_empty() {
        let d = Doc {
            threads: vec![Thread {
                id: "a".into(),
                quote: "q".into(),
                prefix: "p".into(),
                suffix: "s".into(),
                resolved: None,
                messages: vec![Message { id: "m".into(), by: Writer::owner(), at: 1, text: "hi".into(), edited: None }],
            }],
        };
        let s = serde_json::to_string(&d).unwrap();
        let back: Doc = serde_json::from_str(&s).unwrap();
        assert_eq!(back.threads[0].messages[0].text, "hi");
        assert!(!s.contains("resolved"));
        assert_eq!(truncate("héllo", 2), "hé");
    }
}
