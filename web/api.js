// Calls to the server.
import { S } from './state.js';
import { apiPath } from './paths.js';
import { setOffline } from './offline.js';

// The app's own, handed over as it starts.
let authLost, teardown, showInvalid;
export const useInApi = app => { ({ authLost, teardown, showInvalid } = app); };

// A 401: our session ended, or (`unlock`) a share from another Burrow wants its password again, which
// only matters while it's open.
export function denied(url, unlock) {
  if (S.started && (!unlock || (S.remote && url.startsWith(`/api/remote/${S.remote}/`)))) authLost(unlock);
}

// noShare: as the signed-in account on its own notes, not as the share this page is on
export async function api(method, url, body, { noShare = false } = {}) {
  const headers = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (S.token && !S.remote && !noShare) headers['X-Burrow-Share'] = S.token;
  if (!noShare) url = apiPath(url);
  let r;
  try {
    r = await fetch(url, { method, headers, credentials: 'same-origin', body: body === undefined ? undefined : JSON.stringify(body) });
  } catch {
    setOffline(true);
    const e = new Error(navigator.onLine === false ? 'You’re offline' : 'Can’t reach the server'); e.status = 0; throw e;
  }
  let data = null;
  try { data = await r.json(); } catch {}
  // a reverse proxy whose Burrow is away (restarting, updating); Burrow's own errors are JSON
  if (r.status >= 502 && !data) { setOffline(true); const e = new Error('Can’t reach the server'); e.status = 0; throw e; }
  setOffline(false);
  if (!r.ok) {
    const e = new Error((data && data.error) || r.statusText || 'Request failed');
    e.status = r.status; e.unlock = !!data?.unlock;
    if (r.status === 401 && !/\/(login|share-unlock)$/.test(url)) denied(url, e.unlock);
    // A share link revoked or expired mid-session answers 404 "share not found".
    if (r.status === 404 && S.token && S.started && (!S.remote || url.startsWith(`/api/remote/${S.remote}/`)) && e.message === 'share not found') { teardown(); showInvalid(); }
    throw e;
  }
  return data;
}
