// Calls to the server.
import { S } from './state.js';
import { apiPath } from './paths.js';
import { setOffline } from './offline.js';

// The app's own, handed over as it starts.
let authLost, teardown, showInvalid;
export const useInApi = app => { ({ authLost, teardown, showInvalid } = app); };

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
    e.status = r.status;
    if (r.status === 401 && S.started && !/\/(login|share-unlock)$/.test(url)) authLost(e.message);
    // A share link revoked or expired mid-session answers 404 "share not found".
    if (r.status === 404 && S.token && S.started && e.message === 'share not found') { teardown(); showInvalid(); }
    throw e;
  }
  return data;
}
