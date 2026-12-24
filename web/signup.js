// Taking up a link or an invite, and making an account from one.
import { S } from './state.js';
import { el } from './dom.js';
import { usernameFrom, usernameClean, usernameError, passwordError } from './accounts.js';
import { api } from './api.js';
import { toast, field, modal } from './menus.js';

// The app's own, handed over as it starts.
let card, pwForm, boot, closeSide;
export const useInSignup = app => { ({ card, pwForm, boot, closeSide } = app); };

// The page a signed-in account sees on someone else's link. Add: it becomes a share with that
// account (in its sidebar, under Shared with you) and the link opens nothing for anyone else.
// View only: the link opens as it would for anyone. Resolves true once it has moved on.
export function askClaim(name) {
  return new Promise(done => {
    const add = el('button.btn.primary.wide', { type: 'button', text: 'Add to my space' });
    const look = el('button.btn.wide', { type: 'button', text: 'View only', onclick: () => done(false) });
    const err = el('p.err', { role: 'alert' });
    add.onclick = async () => {
      add.disabled = true; look.disabled = true; err.textContent = '';
      try { await api('POST', '/api/links/claim', { token: S.token }, { noShare: true }); }
      catch (e) { add.disabled = false; look.disabled = false; err.textContent = e.message; return; }
      done(true); location.replace('/');
    };
    card(`Add “${name}” to your space?`, 'It shows up in your sidebar, under Shared with you. After that, this link doesn’t open for anyone else.', el('div.stack', {}, add, look, err));
  });
}
// "Anna invited you": accept it signed in (it becomes a share with your account, the invite is
// used up), or make an account with it, or log in first. It opens nothing by itself.
export function showInvite() {
  const i = S.info, names = (i.items || []).map(x => x.is_dir ? x.label : x.label.replace(/\.md$/i, ''));
  const what = names.length ? (names.length < 3 ? names.join(' and ') : names.slice(0, 2).join(', ') + ` and ${names.length - 2} more`) : 'some of their notes';
  const title = `${i.from} invited you`;
  if (i.mine) return card(title, 'This is your own invite. Send it to the person you made it for; it works once.', el('a.btn.wide', { href: '/', text: 'Back to my notes' }));
  if (i.claim) {
    const ok = el('button.btn.primary.wide', { type: 'button', text: 'Accept' });
    const err = el('p.err', { role: 'alert' });
    ok.onclick = async () => {
      ok.disabled = true; err.textContent = '';
      try { await api('POST', '/api/links/claim', { token: S.token }, { noShare: true }); }
      catch (e) { ok.disabled = false; err.textContent = e.message; return; }
      location.replace('/');
    };
    return card(title, `To ${what}. Accept it and it shows up in your sidebar, under Shared with you.`, el('div.stack', {}, ok, el('a.btn.wide', { href: '/', text: 'Not now' }), err));
  }
  if (i.signed_in) return card(title, 'This invite is for someone else.', el('a.btn.wide', { href: '/', text: 'Back to my notes' }));
  const login = pwForm('Log in and accept', async (pw, username) => {
    await api('POST', '/api/login', username ? { username, password: pw } : { password: pw }, { noShare: true });
    await boot();
  }, { user: true });
  card(title, `To ${what}. ${i.signup ? 'Make an account to accept it, or log in if you have one.' : 'Log in to accept it.'}`,
    i.signup && el('div.stack', {}, el('button.btn.primary.wide', { type: 'button', text: 'Create account', onclick: signupDialog })),
    i.signup && el('p.sub.invite-or', { text: 'Already have an account?' }),
    login);
}
// A visitor on a person link (when the owner allows it) can turn the link into an account with a space of their own.
export function joinFoot() {
  if (!S.info) return null;
  if (S.info.account) return el('div.side-foot.join', {},
    el('p.join-text', { text: 'This link belongs to an account. Log in to see your own notes.' }),
    el('a.btn.small.join-btn', { href: '/' }, 'Log in to your space'));
  if (!S.info.signup) return null;
  return el('div.side-foot.join', {},
    el('strong.join-title', { text: 'Create your own space' }),
    el('p.join-text', { text: 'Keep notes of your own here, next to what’s shared with you.' }),
    el('button.btn.small.primary.join-btn', { type: 'button', text: 'Create account', onclick: signupDialog }));
}
function signupDialog() {
  closeSide();
  const name = el('input', { type: 'text', maxlength: '60', autocomplete: 'name', spellcheck: 'false' });
  const un = el('input', { type: 'text', maxlength: '32', autocomplete: 'username', autocapitalize: 'none', spellcheck: 'false' });
  const pw = el('input', { type: 'password', autocomplete: 'new-password' });
  const pw2 = el('input', { type: 'password', autocomplete: 'new-password' });
  // the username follows the name until it's typed in
  let own = false;
  name.addEventListener('input', () => { if (!own) un.value = usernameFrom(name.value); });
  un.addEventListener('input', () => { own = !!un.value; const c = usernameClean(un.value); if (c !== un.value) un.value = c; });
  const err = el('p.err.fld-err', { role: 'alert' });
  const ok = el('button.btn.primary', { type: 'submit', text: 'Create account' });
  const bad = (msg, inp) => { err.textContent = msg; inp.focus(); if (inp.select) inp.select(); };
  const f = el('form.fields', {
    onsubmit: async e => {
      e.preventDefault();
      const u = un.value.trim(), uErr = usernameError(u), pErr = passwordError(pw.value, pw2.value);
      if (uErr) return bad(uErr, un);
      if (pErr) return bad(pErr, pw.value.length < 8 ? pw : pw2);
      ok.disabled = true; err.textContent = '';
      try {
        await api('POST', '/api/signup', { username: u, password: pw.value, ...(name.value.trim() ? { name: name.value.trim() } : {}) });
      } catch (x) {
        ok.disabled = false;
        if (x.status === 409 && /taken|exists|in use/i.test(x.message)) return bad('That username is taken. Pick another one.', un);
        if (x.status === 409 || x.status === 410) return bad('This link has already been claimed. Log in instead.', un);
        if (x.status === 403) return bad('Accounts can’t be created from this link right now.', un);
        if (x.status === 429) return bad('Too many tries. Wait a minute, then try again.', un);
        return bad(x.message, un);
      }
      try { sessionStorage.setItem('burrow:welcome', '1'); } catch {}
      toast('Account created. Opening your space…');
      setTimeout(() => location.assign('/'), 600);
    },
  },
  field('Your name', name, 'Optional. Shown next to your edits.'),
  field('Username', un, 'You log in with it: lowercase letters, numbers, dots, dashes or underscores.'),
  field('Password', pw, 'At least 8 characters.'),
  field('Repeat password', pw2),
  err,
  el('div.confirm-actions', {}, el('button.btn', { type: 'button', text: 'Cancel', onclick: () => d.close() }), ok));
  const d = modal('Create your own space',
    el('p.confirm-text.dlg-lead', { text: 'You get My notes for pages of your own. Only you can see them. What was shared with you shows up in the sidebar.' }), f);
  d.classList.add('dlg-form');
  setTimeout(() => name.focus());
}
