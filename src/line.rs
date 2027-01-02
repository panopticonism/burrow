//! Notices for connected Burrows (fed.rs): shares, mentions, comments and reminders. They wait in
//! `.burrow/fed-queue.json` for the other Burrow, which keeps one `collect` request open, answered
//! as soon as there's something.
//!
//! Every Burrow collects from each one it has an address for (`start`). One that never collects
//! (before 0.22) is sent its notices directly (`flush`).

use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::runtime::Handle;

use crate::AppState;
use crate::fed::{self, CallErr, Peer};
use crate::notes::atomic_write;
use crate::util::now_ms;

/// How long an empty `collect` is held: under the 60 seconds many proxies allow.
const HOLD: Duration = Duration::from_secs(50);
/// Between two collects the line still counts as open.
const GAP: Duration = Duration::from_secs(5);
/// Most notices kept for one Burrow.
const MAX_QUEUE: usize = 500;
/// Waits before collecting again when a Burrow can't be reached: the first, doubling up to the last.
const FIRST_REST: Duration = Duration::from_secs(5);
const LAST_REST: Duration = Duration::from_secs(300);
/// Collects answered at once, in a row, before a pause.
const BURST: u32 = 20;

#[derive(Serialize, Deserialize, Clone)]
struct Notice {
    /// Rises within a queue, also when the clock is set back.
    n: u64,
    op: String,
    args: Value,
}

#[derive(Serialize, Deserialize, Default)]
struct Queue {
    /// It collects its notices.
    #[serde(default)]
    collects: bool,
    #[serde(default)]
    notices: VecDeque<Notice>,
    /// The last `n` given out or collected.
    #[serde(default)]
    last: u64,
}

#[derive(Default)]
struct Open {
    held: usize,
    ended: Option<Instant>,
}

pub struct Line {
    file: PathBuf,
    queues: Mutex<BTreeMap<String, Queue>>,
    wake: tokio::sync::Notify,
    closing: AtomicBool,
    open: Mutex<HashMap<String, Open>>,
    /// The Burrows we collect from, and those we wait with because they couldn't be reached.
    collecting: Mutex<HashSet<String>>,
    resting: Mutex<HashSet<String>>,
    rested: Condvar,
    flushing: Mutex<HashSet<String>>,
    /// Notices are taken one at a time: the same one may come both ways at once.
    pub taking: tokio::sync::Mutex<()>,
}

struct Held<'a>(&'a Line, &'a str);

impl Drop for Held<'_> {
    fn drop(&mut self) {
        if let Some(o) = self.0.open.lock().unwrap().get_mut(self.1) {
            o.held -= 1;
            o.ended = Some(Instant::now());
        }
    }
}

impl Line {
    pub fn load(file: PathBuf) -> Self {
        let queues = std::fs::read(&file).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default();
        Line {
            file,
            queues: Mutex::new(queues),
            wake: tokio::sync::Notify::new(),
            closing: AtomicBool::new(false),
            open: Mutex::default(),
            collecting: Mutex::default(),
            resting: Mutex::default(),
            rested: Condvar::new(),
            flushing: Mutex::default(),
            taking: tokio::sync::Mutex::default(),
        }
    }

    fn save(&self, q: &BTreeMap<String, Queue>) {
        if let Err(e) = atomic_write(&self.file, &serde_json::to_vec_pretty(q).unwrap_or_default()) {
            eprintln!("burrow: saving {}: {e}", self.file.display());
        }
    }

    pub fn collects(&self, peer: &str) -> bool {
        self.queues.lock().unwrap().get(peer).is_some_and(|q| q.collects)
    }

    /// Whether `peer` holds a request open (or did until just now).
    pub fn is_open(&self, peer: &str) -> bool {
        self.open.lock().unwrap().get(peer).is_some_and(|o| o.held > 0 || o.ended.is_some_and(|t| t.elapsed() < GAP))
    }

    /// The server is stopping: held requests are answered now.
    pub fn close(&self) {
        self.closing.store(true, Ordering::SeqCst);
        self.wake.notify_waiters();
    }

    /// `peer` isn't connected anymore.
    pub fn forget(&self, peer: &str) {
        let mut q = self.queues.lock().unwrap();
        if q.remove(peer).is_some() {
            self.save(&q);
        }
        drop(q);
        self.wake.notify_waiters();
    }

    fn add(&self, peer: &str, op: &str, args: Value) {
        let mut all = self.queues.lock().unwrap();
        let q = all.entry(peer.to_string()).or_default();
        let n = q.last.saturating_add(1).max(now_ms());
        q.last = n;
        q.notices.push_back(Notice { n, op: op.into(), args });
        while q.notices.len() > MAX_QUEUE {
            // (what is shared matters more than a mention)
            let i = q.notices.iter().position(|x| x.op == "notify").unwrap_or(0);
            q.notices.remove(i);
        }
        self.save(&all);
        drop(all);
        self.wake.notify_waiters();
    }

    /// `peer` collects, and has its notices up to `got`.
    fn has(&self, peer: &str, got: u64) {
        let mut all = self.queues.lock().unwrap();
        let q = all.entry(peer.to_string()).or_default();
        let before = (q.collects, q.notices.len(), q.last);
        q.collects = true;
        q.last = q.last.max(got);
        q.notices.retain(|x| x.n > got);
        if before != (true, q.notices.len(), q.last) {
            self.save(&all);
        }
    }

    fn sent(&self, peer: &str, n: u64) {
        let mut all = self.queues.lock().unwrap();
        if let Some(q) = all.get_mut(peer) {
            q.notices.retain(|x| x.n != n);
            self.save(&all);
        }
    }

    fn first(&self, peer: &str) -> Option<Notice> {
        self.queues.lock().unwrap().get(peer).and_then(|q| q.notices.front().cloned())
    }

    /// `collect {got}` from `peer`: held until there's something for it.
    pub async fn hold(&self, st: &AppState, peer: &Peer, got: u64) -> Value {
        self.has(&peer.id, got);
        self.open.lock().unwrap().entry(peer.id.clone()).or_default().held += 1;
        let _held = Held(self, &peer.id);
        let end = tokio::time::Instant::now() + HOLD;
        loop {
            let woken = self.wake.notified();
            tokio::pin!(woken);
            woken.as_mut().enable();
            let notices: Vec<Notice> = self.queues.lock().unwrap().get(&peer.id).map(|q| q.notices.iter().cloned().collect()).unwrap_or_default();
            let done = !notices.is_empty() || self.closing.load(Ordering::SeqCst) || st.fed.peer(&peer.id).is_none();
            if done || tokio::time::timeout_at(end, woken).await.is_err() {
                return json!({ "notices": notices });
            }
        }
    }

    /// `peer` can be reached after all: collect from it again now.
    pub fn reached(&self, peer: &str) {
        if self.resting.lock().unwrap().remove(peer) {
            self.rested.notify_all();
        }
    }

    fn rest(&self, peer: &str, wait: Duration) {
        let mut r = self.resting.lock().unwrap();
        r.insert(peer.to_string());
        let (mut r, _) = self.rested.wait_timeout_while(r, wait, |r| r.contains(peer)).unwrap();
        r.remove(peer);
    }
}

/// Tell `peer` something nobody waits for the answer to: it gets it now, or once it's back.
pub fn tell(st: &AppState, peer: Peer, op: &str, mut args: Value) {
    args["at"] = json!(now_ms());
    st.fed.line.add(&peer.id, op, args);
    if !peer.url.is_empty() && !st.fed.line.is_open(&peer.id) {
        let (line, loopback) = (st.fed.line.clone(), st.fed.loopback);
        std::thread::spawn(move || flush(&line, loopback, &peer));
    }
}

/// Send `peer` its notices directly, oldest first, until one doesn't arrive.
fn flush(line: &Line, loopback: bool, peer: &Peer) {
    if !line.flushing.lock().unwrap().insert(peer.id.clone()) {
        return;
    }
    loop {
        let next = {
            let mut f = line.flushing.lock().unwrap();
            let next = line.first(&peer.id);
            if next.is_none() {
                f.remove(&peer.id);
            }
            next
        };
        let Some(x) = next else { return };
        let mut args = x.args;
        args["n"] = json!(x.n);
        match fed::call_direct(loopback, peer, &x.op, args) {
            Ok(_) | Err(CallErr::Remote(..)) => line.sent(&peer.id, x.n),
            Err(_) => break,
        }
    }
    line.flushing.lock().unwrap().remove(&peer.id);
}

/// Collect from every connected Burrow we have an address for. Called in the runtime, at startup
/// and when one is added.
pub fn start(st: &Arc<AppState>) {
    for p in st.fed.peers() {
        if p.url.is_empty() || !st.fed.line.collecting.lock().unwrap().insert(p.id.clone()) {
            continue;
        }
        let (st, rt) = (st.clone(), Handle::current());
        // (a thread of its own: the runtime waits for its blocking ones when it stops)
        std::thread::spawn(move || {
            collect(&st, &rt, &p.id);
            st.fed.line.collecting.lock().unwrap().remove(&p.id);
        });
    }
}

fn collect(st: &Arc<AppState>, rt: &Handle, pid: &str) {
    let (mut wait, mut quick) = (FIRST_REST, 0);
    while let Some(peer) = st.fed.peer(pid).filter(|p| !p.url.is_empty()) {
        let asked = Instant::now();
        match fed::call_held(st, &peer, json!({ "got": peer.got, "owner": fed::our_owner(st, &peer) }), HOLD) {
            Ok(v) => {
                wait = FIRST_REST;
                let new = take(st, rt, &peer, &v);
                if !st.fed.line.is_open(pid) && st.fed.line.first(pid).is_some() {
                    flush(&st.fed.line, st.fed.loopback, &peer);
                }
                quick = if asked.elapsed() < Duration::from_secs(1) { quick + 1 } else { 0 };
                if quick > 0 && (!new || quick > BURST) {
                    st.fed.line.rest(pid, FIRST_REST);
                }
            }
            // (refused: it disconnected us, or is only just connecting)
            Err(CallErr::Unreachable(_) | CallErr::Refused) => {
                st.fed.line.rest(pid, wait);
                wait = (wait * 2).min(LAST_REST);
            }
            // an older Burrow, without `collect`
            Err(CallErr::Remote(..)) => {
                flush(&st.fed.line, st.fed.loopback, &peer);
                std::thread::sleep(LAST_REST);
            }
        }
    }
}

/// The notices a `collect` brought, in order. Whether any was new.
fn take(st: &Arc<AppState>, rt: &Handle, peer: &Peer, v: &Value) -> bool {
    let notices: Vec<Notice> = serde_json::from_value(v["notices"].clone()).unwrap_or_default();
    let mut new = false;
    for x in notices.iter().take(MAX_QUEUE) {
        let Some(a) = rt.block_on(fed::take_notice(st, peer, x.n, &x.op, x.args.clone())) else { continue };
        new = true;
        if a["ok"] != json!(true) {
            eprintln!("burrow: a notice from {} ({}): {}", peer.name, x.op, a["error"]);
        }
    }
    new
}
