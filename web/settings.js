// Settings page: Profile and Claude (everyone signed in), Users and Connected Burrows (the owner), About. Lazy-loaded by app.js, which
// passes its helpers as `ctx` (el, api, dialogs, dropdown, menus…). Each tab has its own URL
// (#/.settings, #/.settings/users, #/.settings/about); switching tabs pushes a history entry.

let T = null

// ---------- pure (tested in tests/users.test.mjs) ----------
// Easy to read out loud and type: no 0/O, 1/l/I.
const PW_CHARS = 'abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789'
export function genPassword(len = 16, rand = n => crypto.getRandomValues(new Uint32Array(n))) {
  const r = rand(len)
  let s = ''
  for (let i = 0; i < len; i++) s += PW_CHARS[r[i] % PW_CHARS.length]
  return s
}
export const joined = (t, now = Date.now()) => {
  if (!t) return ''
  const d = new Date(t * 1000)
  return 'Joined ' + d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: d.getFullYear() === new Date(now).getFullYear() ? undefined : 'numeric' })
}
// What to send someone so they can log in.
export const loginText = (origin, username, password) => `${origin}\nUsername: ${username}${password ? '\nPassword: ' + password : ''}`
// Person links a new account can be tied to: person shares not linked to anyone yet.
export function freePeople(shares, users) {
  const used = new Set((users || []).flatMap(u => (u.shares || []).map(s => s.token)))
  return (shares || []).filter(s => s && s.name && (s.kind || 'person') === 'person' && !used.has(s.token)).sort((a, b) => a.name.localeCompare(b.name))
}
// The MCP address of this server, and whether other devices can reach it by that address.
export function mcpAddress(origin) {
  const local = /^https?:\/\/(localhost|127\.\d+\.\d+\.\d+|\[::1\])(:\d+)?$/i.test(origin)
  return { url: origin.replace(/\/+$/, '') + '/mcp', local }
}
// The Claude Code command that adds this server (the token in a header, never in the URL).
export const claudeCodeCmd = (url, token) => `claude mcp add --transport http burrow ${url} --header "Authorization: Bearer ${token}"`
// "5 min ago", "Yesterday", "Mar 3" (t in seconds)
export function ago(t, now = Date.now()) {
  if (!t) return ''
  const s = Math.max(0, now / 1000 - t)
  if (s < 90) return 'just now'
  if (s < 3600) return Math.round(s / 60) + ' min ago'
  if (s < 86400) return Math.round(s / 3600) + ' h ago'
  if (s < 2 * 86400) return 'yesterday'
  const d = new Date(t * 1000)
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: d.getFullYear() === new Date(now).getFullYear() ? undefined : 'numeric' })
}
// ---------- end pure ----------

export const isOpen = () => !!T
export function close() { if (T) T.closed = true; T = null }

export function open(ctx, host, tab, push) {
  T = { ctx, host, tab: null, settings: null, settingsP: null }
  show(tab, push)
}

const TABS = [['profile', 'Profile'], ['claude', 'Claude'], ['users', 'Users'], ['burrows', 'Connected Burrows'], ['about', 'About']]
const OWNER_TABS = new Set(['users', 'burrows'])
const tabsFor = ctx => TABS.filter(([k]) => !OWNER_TABS.has(k) || ctx.isOwner())

export function show(tab, push) {
  if (!T) return
  const { ctx, host } = T, { el } = ctx
  const tabs = tabsFor(ctx)
  if (!tabs.some(([k]) => k === tab)) tab = 'profile'
  const h = ctx.hashFor(tab)
  if (location.hash !== h) push ? history.pushState(null, '', h) : history.replaceState(null, '', h)
  T.tab = tab
  const panel = el('section.set-panel', { role: 'tabpanel', id: 'set-panel', 'aria-labelledby': 'set-tab-' + tab })
  const bar = el('div.set-tabs', { role: 'tablist', 'aria-label': 'Settings' }, tabs.map(([k, label]) =>
    el('button.set-tab', { type: 'button', role: 'tab', id: 'set-tab-' + k, 'aria-selected': String(k === tab), 'aria-controls': 'set-panel', tabindex: k === tab ? '0' : '-1', onclick: () => k !== T.tab && show(k, true) }, label)))
  bar.addEventListener('keydown', e => {
    const b = [...bar.children], i = b.indexOf(document.activeElement)
    if (i < 0) return
    const j = e.key === 'ArrowRight' ? (i + 1) % b.length : e.key === 'ArrowLeft' ? (i - 1 + b.length) % b.length : e.key === 'Home' ? 0 : e.key === 'End' ? b.length - 1 : -1
    if (j < 0) return
    e.preventDefault(); b[j].click(); requestAnimationFrame(() => document.getElementById(b[j].id)?.focus())
  })
  host.replaceChildren(el('div.settings', {}, el('h1.set-h1', { text: 'Settings' }), bar, panel))
  ctx.scroller().scrollTop = 0
  bar.scrollLeft = bar.querySelector('[aria-selected=true]').offsetLeft - bar.offsetLeft - bar.clientWidth / 3
  ;({ profile, claude, users, burrows, about })[tab](ctx, panel)
}

// GET /api/settings (the owner): {signup, version, env: [{key, value}]}. Fetched once per visit.
function settings(ctx) {
  if (!ctx.isOwner()) return Promise.resolve(null)
  return (T.settingsP ??= ctx.api('GET', '/api/settings').then(s => (T && (T.settings = s), s), e => { if (T) T.settingsP = null; throw e }))
}
const live = panel => T && !T.closed && panel.isConnected

// ---------- Profile ----------
function profile(ctx, panel) {
  const { el, api, field } = ctx
  const me = ctx.me(), owner = ctx.isOwner()
  const name = el('input', { type: 'text', value: me.name, maxlength: '60', autocomplete: 'name', spellcheck: 'false', placeholder: owner ? 'Your name' : '' })
  const un = el('input', { type: 'text', value: me.username, maxlength: '32', autocomplete: 'username', autocapitalize: 'none', spellcheck: 'false', placeholder: owner ? 'Not set' : '' })
  const unErr = el('p.err.fld-err', { role: 'alert' })
  const save = el('button.btn.primary', { type: 'submit', text: 'Save changes', disabled: true })
  const head = el('div.set-who')
  const drawHead = () => {
    const m = ctx.me()
    head.replaceChildren(ctx.avatar(m.name || m.username), el('div.set-who-t', {},
      el('strong', { text: ctx.displayName(m) }),
      el('span', { text: [m.username && '@' + m.username, owner ? 'Owner' : 'Account'].filter(Boolean).join(' · ') })))
  }
  drawHead()
  const dirty = () => name.value.trim() !== ctx.me().name || un.value.trim() !== ctx.me().username
  const sync = () => { save.disabled = !dirty() }
  name.addEventListener('input', sync)
  un.addEventListener('input', () => { const c = ctx.usernameClean(un.value); if (c !== un.value) un.value = c; unErr.textContent = ''; sync() })
  const prof = el('form.fields.set-card', {
    onsubmit: async e => {
      e.preventDefault()
      const m = ctx.me(), n = name.value.trim(), u = un.value.trim()
      if (!n && !owner) { name.focus(); return ctx.toast('Your name can’t be empty.', 'err') }
      // the owner may leave the username empty (then the password alone logs in); a user can't
      const uErr = u || !owner ? ctx.usernameError(u) : null
      if (uErr) { unErr.textContent = uErr; return un.focus() }
      if (!u && m.username) { unErr.textContent = 'A username can’t be removed once it’s set.'; return un.focus() }
      const body = {}
      if (n !== m.name) body.name = n
      if (u !== m.username) body.username = u
      if (!Object.keys(body).length) return sync()
      // a new username needs the current password
      if (body.username != null) {
        const pw = await askCurrent(ctx, 'Confirm your username change', `You’ll log in as @${u} from now on.`)
        if (pw == null) return
        body.current_password = pw
      }
      save.disabled = true
      try {
        await api('POST', '/api/me', body)
      } catch (x) {
        sync()
        if (x.status === 409) { unErr.textContent = 'That username is taken. Pick another one.'; return un.focus() }
        if (x.status === 403) return ctx.toast('That password isn’t right. Nothing was changed.', 'err')
        if (x.status === 400) { unErr.textContent = x.message; return un.focus() }
        return ctx.toastErr(x)
      }
      ctx.updated({ name: n, username: u })
      show('profile') // the username's hint changes once one is set
      ctx.toast(body.username != null ? `Saved. You log in as @${u} now.` : 'Saved')
    },
  },
  field('Name', name, owner ? 'Shown next to your edits in page history.' : 'Shown next to your edits in page history.'),
  field('Username', un, owner && !me.username ? 'Pick one to log in with it. Until then, leave the username empty when you log in.' : 'You log in with it.'),
  unErr,
  el('div.set-actions', {}, save))

  // password
  const cur = el('input', { type: 'password', autocomplete: 'current-password' })
  const pw = el('input', { type: 'password', autocomplete: 'new-password' })
  const pw2 = el('input', { type: 'password', autocomplete: 'new-password' })
  const pErr = el('p.err.fld-err', { role: 'alert' })
  const change = el('button.btn.primary', { type: 'submit', text: 'Change password' })
  const pwForm = el('form.fields.set-card', {
    onsubmit: async e => {
      e.preventDefault()
      pErr.textContent = ''
      if (!cur.value) { pErr.textContent = 'Enter your current password.'; return cur.focus() }
      const bad = ctx.passwordError(pw.value, pw2.value)
      if (bad) { pErr.textContent = bad; return (pw.value.length < 8 ? pw : pw2).focus() }
      change.disabled = true
      try {
        await api('POST', '/api/me', { password: pw.value, current_password: cur.value })
        cur.value = pw.value = pw2.value = ''
        ctx.toast('Password changed. Use the new one next time you log in.')
      } catch (x) {
        if (x.status === 403) { pErr.textContent = 'Your current password isn’t right.'; cur.select(); cur.focus() }
        else pErr.textContent = x.message
      }
      change.disabled = false
    },
  },
  // for password managers: whose password this is
  el('input', { type: 'text', autocomplete: 'username', value: me.username || 'owner', hidden: true, tabindex: '-1', 'aria-hidden': 'true' }),
  field('Current password', cur),
  field('New password', pw, 'At least 8 characters.'),
  field('Repeat new password', pw2),
  pErr,
  el('div.set-actions', {}, change))
  const pwHost = el('div', {}, pwForm)
  // the owner's password set in the environment can't be changed here
  settings(ctx).then(s => {
    if (!live(panel) || !s || !(s.password_from_env || envSet(s, 'BURROW_PASSWORD'))) return
    pwHost.replaceChildren(el('div.set-card.set-note', {},
      el('p', {}, 'Your password is set by ', el('code', { text: 'BURROW_PASSWORD' }), ' in your docker-compose / .env. To change it, edit it there and restart Burrow.')))
  }, () => {})

  panel.append(
    el('div.set-sec', {}, el('h2.set-h2', { text: 'Profile' }), head, prof),
    el('div.set-sec', {}, el('h2.set-h2', { text: 'Appearance' }),
      el('div.set-card.set-rows', {},
        el('div.set-row', {},
          el('div.set-row-t', {}, el('strong', { text: 'Theme' }), el('span', { text: 'For this device.' })), themePick(ctx)),
        el('div.set-row', {},
          el('div.set-row-t', {}, el('strong', { id: 'set-bar-l', text: '“Shared by” bar' }), el('span', { id: 'set-bar-d', text: 'Says above a page who shared it with you, and whether you can edit it. For this device.' })), barSwitch(ctx)))),
    el('div.set-sec', {}, el('h2.set-h2', { text: 'Password' }), pwHost),
    el('div.set-sec', {}, el('h2.set-h2', { text: 'Session' }),
      el('div.set-card.set-row', {},
        el('div.set-row-t', {}, el('strong', { text: 'Log out' }), el('span', { text: 'End your session in this browser. Your notes stay where they are.' })),
        el('button.btn', { type: 'button', text: 'Log out', onclick: () => ctx.logout() }))))
}
function barSwitch({ el, shareBar }) {
  const sw = el('button.set-switch', { type: 'button', role: 'switch', 'aria-checked': String(shareBar.on()), 'aria-labelledby': 'set-bar-l', 'aria-describedby': 'set-bar-d',
    onclick: () => { shareBar.set(!shareBar.on()); sw.setAttribute('aria-checked', String(shareBar.on())) } })
  return sw
}
function themePick({ el }) {
  return el('div.set-seg', { role: 'radiogroup', 'aria-label': 'Theme' }, [['system', 'System'], ['light', 'Light'], ['dark', 'Dark']].map(([v, text]) =>
    el('label', {}, el('input', { type: 'radio', name: 'theme', value: v, checked: window.burrowTheme.get() === v, onchange: () => window.burrowTheme.set(v) }), el('span', { text }))))
}
const envSet = (s, key) => Array.isArray(s.env) && s.env.some(e => e && e.key === key && e.value != null && e.value !== '' && e.value !== false)

// A small dialog asking for the current password. Resolves the password, or null if cancelled.
function askCurrent(ctx, title, text) {
  const { el } = ctx
  return new Promise(res => {
    let out = null
    const pw = el('input', { type: 'password', autocomplete: 'current-password' })
    const d = ctx.modal(title,
      el('form.fields', { onsubmit: e => { e.preventDefault(); if (!pw.value) return pw.focus(); out = pw.value; d.close() } },
        el('p.confirm-text', { text }),
        ctx.field('Current password', pw),
        el('div.confirm-actions', {}, el('button.btn', { type: 'button', text: 'Cancel', onclick: () => d.close() }), el('button.btn.primary', { type: 'submit', text: 'Confirm' }))))
    d.classList.add('dlg-confirm')
    d.addEventListener('close', () => res(out))
    setTimeout(() => pw.focus())
  })
}

// A password field with Generate: a generated password shows in plain text so it can be passed on.
function pwField(ctx, label, hint) {
  const { el } = ctx
  const inp = el('input', { type: 'password', autocomplete: 'new-password', spellcheck: 'false' })
  inp.addEventListener('input', () => { if (!inp.value) inp.type = 'password' })
  const gen = el('button.btn.small.set-gen', { type: 'button', text: 'Generate', onclick: () => { inp.type = 'text'; inp.value = genPassword(); inp.dispatchEvent(new Event('input')); inp.focus(); inp.select() } })
  return { f: ctx.field(label, inp, hint, el('div.set-pw', {}, inp, gen)), inp }
}

// ---------- Users (the owner) ----------
function users(ctx, panel) {
  const { el, api } = ctx
  // A switch row: POST /api/settings {[key]: on}.
  const switchRow = (key, title, desc, onText, offText) => {
    const sw = el('button.set-switch', { type: 'button', role: 'switch', 'aria-checked': 'false', 'aria-labelledby': 'set-' + key + '-l', 'aria-describedby': 'set-' + key + '-d', disabled: true })
    const row = el('div.set-row', {},
      el('div.set-row-t', {}, el('strong', { id: 'set-' + key + '-l', text: title }), el('span', { id: 'set-' + key + '-d', text: desc })),
      sw)
    const set = on => { sw.setAttribute('aria-checked', String(!!on)); sw.disabled = false }
    sw.addEventListener('click', async () => {
      const on = sw.getAttribute('aria-checked') !== 'true'
      set(on); sw.disabled = true
      try { await api('POST', '/api/settings', { [key]: on }); if (T && T.settings) T.settings[key] = on; ctx.toast(on ? onText : offText) }
      catch (e) { set(!on); ctx.toastErr(e) }
      sw.disabled = false
    })
    return { row, set }
  }
  const own = switchRow('signup', 'Let people create an account from an invite',
    'Whoever gets an invite can make an account with it, with private notes only they can see. Without this, only people who already have an account can accept.',
    'People can create an account from an invite', 'Sign-up from invites is off')
  const theirs = switchRow('signup_user_links', 'Let users send invites',
    'Users can invite people to their own notes, not just you. Without this, they share with people who already have an account.',
    'Users can send invites', 'Only you can send invites')
  const setSw = on => own.set(on)
  const signup = el('div.set-card.set-rows', {}, own.row, theirs.row)
  // the second switch lives in GET /api/settings (off unless it says so)
  settings(ctx).then(st => { if (live(panel)) theirs.set(!!(st && st.signup_user_links)) }, () => {})

  const list = el('div.set-users', {}, el('p.muted', { text: 'Loading…' }))
  const formHost = el('div.add-host')
  const newBtn = el('button.btn.small.new-link', { type: 'button', onclick: () => openNew() }, el('span', { html: ctx.I.plus }), 'New user')
  let data = { users: [], signup: true }, shares = []

  const refresh = async () => {
    try {
      const [d, sh] = await Promise.all([api('GET', '/api/users'), api('GET', '/api/shares').catch(() => [])])
      if (!live(panel)) return
      data = d || { users: [] }; shares = Array.isArray(sh) ? sh : []
      setSw(data.signup !== false)
      const us = (data.users || []).slice().sort((a, b) => (a.name || a.username).localeCompare(b.name || b.username))
      list.replaceChildren(...(us.length ? us.map(u => userRow(u)) : [el('p.muted.set-empty', { text: 'No accounts yet. Create one here, or let people turn their personal link into an account.' })]))
    } catch (e) { if (live(panel)) list.replaceChildren(el('p.err', { text: e.message })) }
  }

  function userRow(u) {
    const name = u.name || u.username
    const more = el('button.more.set-more', { type: 'button', title: 'Actions', 'aria-label': 'Actions for ' + name, 'aria-haspopup': 'menu', html: ctx.I.more })
    more.onclick = () => ctx.menu([
      ['Reset password', () => resetPw(u)],
      null,
      ['Delete account', () => delUser(u), 'danger'],
    ], more)
    const links = (u.shares || []).map(s => el('span.set-chip', { title: 'Linked person link' }, el('span', { html: ctx.I.link }), el('span', { text: (s.name || 'Person') + '’s link' })))
    return el('div.set-user', { role: 'listitem' },
      ctx.avatar(name),
      el('div.set-user-m', {},
        el('div.set-user-n', {}, el('span.person-name', { text: name }), el('span.set-handle', { text: '@' + u.username })),
        el('div.set-user-meta', {},
          el('span.set-private', { text: 'Private notes' }),
          links,
          el('span.set-when', { text: joined(u.created_at) }))),
      more)
  }

  function resetPw(u) {
    const name = u.name || u.username
    const { f, inp } = pwField(ctx, 'New password', 'At least 8 characters. Tell ' + name + ' the new one.')
    const err = el('p.err.fld-err', { role: 'alert' })
    const ok = el('button.btn.primary', { type: 'submit', text: 'Reset password' })
    const d = ctx.modal('Reset ' + name + '’s password',
      el('form.fields', {
        onsubmit: async e => {
          e.preventDefault()
          const bad = ctx.passwordError(inp.value)
          if (bad) { err.textContent = bad; return inp.focus() }
          ok.disabled = true
          try { await api('POST', '/api/users/update', { id: u.id, password: inp.value }) }
          catch (x) { ok.disabled = false; err.textContent = x.message; return }
          const pw = inp.value
          d.close()
          ctx.toast(`${name}’s password is reset`, null, { label: 'Copy login', run: async () => ctx.toast(await ctx.copyText(loginText(location.origin, u.username, pw)) ? 'Copied the address, username and password' : 'Couldn’t copy') })
        },
      },
      el('p.confirm-text', { text: `${name} logs in with the new password from now on. Their notes don’t change.` }), f, err,
      el('div.confirm-actions', {}, el('button.btn', { type: 'button', text: 'Cancel', onclick: () => d.close() }), ok)))
    d.classList.add('dlg-form')
    setTimeout(() => inp.focus())
  }

  async function delUser(u) {
    const name = u.name || u.username
    const ok = await ctx.askConfirm({
      title: `Delete ${name}’s account?`,
      body: `${name} can’t log in anymore, and their personal link keeps working. Their private notes are kept, but no one can open them in Burrow, you included.`,
      ok: 'Delete account', danger: true,
    })
    if (!ok) return
    try { await api('POST', '/api/users/delete', { id: u.id }) } catch (e) { return ctx.toastErr(e) }
    ctx.toast(`Deleted ${name}’s account. Their private notes are kept, unopened.`)
    refresh()
  }

  function openNew() {
    newBtn.hidden = true
    const done = () => { formHost.replaceChildren(); newBtn.hidden = false }
    const name = el('input', { type: 'text', maxlength: '60', autocomplete: 'off', spellcheck: 'false', placeholder: 'e.g. Maja' })
    const un = el('input', { type: 'text', maxlength: '32', autocomplete: 'off', autocapitalize: 'none', spellcheck: 'false', placeholder: 'e.g. maja' })
    let own = false
    name.addEventListener('input', () => { if (!own) un.value = ctx.usernameFrom(name.value) })
    un.addEventListener('input', () => { own = !!un.value; const c = ctx.usernameClean(un.value); if (c !== un.value) un.value = c })
    const { f: pwF, inp: pw } = pwField(ctx, 'Password', 'At least 8 characters. You pass it on; they can change it in Settings.')
    const free = freePeople(shares, data.users)
    const link = ctx.dropdown([['', 'None'], ...(free.length ? [null] : []), ...free.map(s => [s.token, s.name + '’s link'])], { value: '', label: 'Person link' })
    // picking a person fills in an empty name
    link.addEventListener('change', () => {
      const s = free.find(x => x.token === link.value)
      if (s && !name.value.trim()) { name.value = s.name; name.dispatchEvent(new Event('input')) }
    })
    const err = el('p.err.fld-err', { role: 'alert' })
    const ok = el('button.btn.primary', { type: 'submit', text: 'Create user' })
    const form = el('form.np.fields.set-new', {
      onsubmit: async e => {
        e.preventDefault()
        err.textContent = ''
        const n = name.value.trim(), u = un.value.trim()
        if (!n) { err.textContent = 'Give them a name.'; return name.focus() }
        const uErr = ctx.usernameError(u)
        if (uErr) { err.textContent = uErr; return un.focus() }
        const pErr = ctx.passwordError(pw.value)
        if (pErr) { err.textContent = pErr; return pw.focus() }
        ok.disabled = true
        try { await api('POST', '/api/users', { username: u, name: n, password: pw.value, ...(link.value ? { share: link.value } : {}) }) }
        catch (x) {
          ok.disabled = false
          if (x.status === 409) { err.textContent = /link|share/i.test(x.message) ? 'That person link already belongs to an account.' : 'That username is taken. Pick another one.'; return un.focus() }
          err.textContent = x.message; return
        }
        const pass = pw.value
        const copy = el('button.btn.small', { type: 'button', text: 'Copy login details', onclick: async () => { const okc = await ctx.copyText(loginText(location.origin, u, pass)); copy.textContent = okc ? 'Copied' : 'Couldn’t copy'; setTimeout(() => { copy.textContent = 'Copy login details' }, 1600) } })
        formHost.replaceChildren(el('div.np.np-done', {},
          el('div.np-title', {}, el('strong', { text: `${n}’s account is ready` }),
            el('span.muted', { text: `Send them the address, their username @${u} and the password.` })),
          el('div.np-actions', {}, copy, el('button.btn.primary.small', { type: 'button', text: 'Done', onclick: done }))))
        refresh()
      },
    },
    el('div.np-title', {}, el('strong', { text: 'New user' }), el('span.muted', { text: 'They get My notes, private pages only they can see, and what you share with their link.' })),
    el('div.np-row', {}, ctx.field('Name', name), ctx.field('Username', un)),
    pwF,
    ctx.field('Person link', link, free.length ? 'Optional. What’s shared on that link shows up in their account.' : 'No unlinked person links. Create one from Shared links to share with them.'),
    err,
    el('div.np-actions', {}, el('button.btn', { type: 'button', text: 'Cancel', onclick: done }), ok))
    formHost.replaceChildren(form)
    setTimeout(() => name.focus())
  }

  panel.append(
    el('div.set-sec', {}, el('h2.set-h2', { text: 'Sign-up' }), signup),
    el('div.set-sec', {}, el('h2.set-h2.set-h2-act', {}, el('span', { text: 'Accounts' }), newBtn), formHost,
      el('div.set-users-wrap', { role: 'list' }, list)))
  refresh()
}

// a value to copy: shown, with a Copy button
function copyRow(ctx, text, label, secret) {
  const { el } = ctx
  const b = el('button.btn.small', { type: 'button', text: 'Copy', 'aria-label': 'Copy ' + label })
  b.onclick = async () => { const ok = await ctx.copyText(text); b.textContent = ok ? 'Copied' : 'Couldn’t copy'; setTimeout(() => { b.textContent = 'Copy' }, 1600) }
  return el('div.cl-copy', {}, el('code.cl-code' + (secret ? '.cl-secret' : ''), { text: text, 'aria-label': label }), b)
}

// ---------- Claude (MCP connections; src/mcp.rs) ----------
function claude(ctx, panel) {
  const { el, api } = ctx
  const { url, local } = mcpAddress(location.origin)
  const list = el('div.set-users', {}, el('p.muted', { text: 'Loading…' }))
  const formHost = el('div.add-host')
  const newBtn = el('button.btn.small.new-link', { type: 'button', onclick: () => openNew() }, el('span', { html: ctx.I.plus }), 'New connection')
  const access = w => w ? 'Can read and edit' : 'Read only'
  const copyBox = (text, label, secret) => copyRow(ctx, text, label, secret)

  const refresh = async () => {
    try {
      const d = await api('GET', '/api/claude')
      if (!live(panel)) return
      const cs = (d && d.conns) || []
      list.replaceChildren(...(cs.length ? cs.map(row) : [el('p.muted.set-empty', { text: 'No connections yet.' })]))
    } catch (e) { if (live(panel)) list.replaceChildren(el('p.err', { text: e.message })) }
  }

  function row(c) {
    const more = el('button.more.set-more', { type: 'button', title: 'Actions', 'aria-label': 'Actions for ' + c.name, 'aria-haspopup': 'menu', html: ctx.I.more })
    more.onclick = () => ctx.menu([
      ['Rename', () => rename(c)],
      [c.write ? 'Make read only' : 'Allow editing', () => update(c, c.name, !c.write)],
      null,
      ['Revoke', () => revoke(c), 'danger'],
    ], more)
    return el('div.set-user.cl-conn', { role: 'listitem' },
      el('div.set-user-m', {},
        el('div.set-user-n', {}, el('span.person-name', { text: c.name })),
        el('div.set-user-meta', {},
          el('span.set-chip', { text: access(c.write) }),
          el('span.set-when', { text: 'Added ' + ago(c.created) + ' · ' + (c.used ? 'Last used ' + ago(c.used) : 'Not used yet') }))),
      more)
  }

  async function update(c, name, write) {
    try { await api('POST', '/api/claude', { op: 'update', id: c.id, name, write }) } catch (e) { return ctx.toastErr(e) }
    ctx.toast(write !== c.write ? (write ? `${name} can edit now` : `${name} is read only now`) : 'Renamed')
    refresh()
  }

  function rename(c) {
    const inp = el('input', { type: 'text', value: c.name, maxlength: '60', autocomplete: 'off', spellcheck: 'false' })
    const ok = el('button.btn.primary', { type: 'submit', text: 'Rename' })
    const d = ctx.modal('Rename connection', el('form.fields', {
      onsubmit: e => { e.preventDefault(); if (!inp.value.trim()) return inp.focus(); d.close(); update(c, inp.value.trim(), c.write) },
    }, ctx.field('Name', inp, 'Shown in page history next to the changes it makes.'),
    el('div.confirm-actions', {}, el('button.btn', { type: 'button', text: 'Cancel', onclick: () => d.close() }), ok)))
    d.classList.add('dlg-form')
    setTimeout(() => { inp.focus(); inp.select() })
  }

  async function revoke(c) {
    const ok = await ctx.askConfirm({
      title: `Revoke ${c.name}?`,
      body: 'Claude can’t use this connection anymore. The changes it made stay, in each page’s history.',
      ok: 'Revoke', danger: true,
    })
    if (!ok) return
    try { await api('POST', '/api/claude', { op: 'revoke', id: c.id }) } catch (e) { return ctx.toastErr(e) }
    ctx.toast(`Revoked ${c.name}`)
    refresh()
  }

  function openNew() {
    newBtn.hidden = true
    const done = () => { formHost.replaceChildren(); newBtn.hidden = false }
    const name = el('input', { type: 'text', maxlength: '60', autocomplete: 'off', spellcheck: 'false', placeholder: 'e.g. Claude on my laptop' })
    const perm = ctx.dropdown([['edit', 'Can read and edit'], ['read', 'Read only']], { value: 'edit', label: 'Access' })
    const err = el('p.err.fld-err', { role: 'alert' })
    const ok = el('button.btn.primary', { type: 'submit', text: 'Create connection' })
    const form = el('form.np.fields.set-new', {
      onsubmit: async e => {
        e.preventDefault()
        err.textContent = ''
        const n = name.value.trim()
        if (!n) { err.textContent = 'Give it a name, so you can tell your devices apart.'; return name.focus() }
        ok.disabled = true
        let r
        try { r = await api('POST', '/api/claude', { op: 'create', name: n, write: perm.value === 'edit' }) }
        catch (x) { ok.disabled = false; err.textContent = x.message; return }
        formHost.replaceChildren(ready(r))
        refresh()
      },
    },
    el('div.np-title', {}, el('strong', { text: 'New connection' }), el('span.muted', { text: 'One per device, so you can revoke one without the others.' })),
    el('div.np-row', {}, ctx.field('Name', name), ctx.field('Access', perm)),
    err,
    el('div.np-actions', {}, el('button.btn', { type: 'button', text: 'Cancel', onclick: done }), ok))
    formHost.replaceChildren(form)
    setTimeout(() => name.focus())

    // the token, once, and how to use it
    function ready(r) {
      const ext = '/api/claude/extension?url=' + encodeURIComponent(url)
      return el('div.np.np-done.cl-ready', {},
        el('div.np-title', {}, el('strong', { text: `${r.conn.name} is ready` }),
          el('span.muted', { text: 'Copy the access token now: Burrow shows it only once. Anyone who has it can do what this connection allows.' })),
        copyBox(r.token, 'access token', true),
        el('h3.set-h3', { text: 'Claude Code' }),
        el('p.muted.cl-p', { text: 'Run this in a terminal on the device:' }),
        copyBox(claudeCodeCmd(url, r.token), 'Claude Code command'),
        el('h3.set-h3', { text: 'Claude Desktop' }),
        el('p.muted.cl-p', { text: 'Download the extension and open it with Claude Desktop. When it asks, paste the access token.' }),
        el('div.cl-actions', {}, el('a.btn.small', { href: ext, download: 'burrow.mcpb' }, el('span', { html: ctx.I.download }), 'Download extension')),
        el('div.np-actions', {}, el('button.btn.primary.small', { type: 'button', text: 'Done', onclick: done })))
    }
  }

  const where = el('div.set-card.cl-where', {},
    el('div.set-row-t', {}, el('strong', { text: 'Address' }), el('span', { text: 'What Claude connects to.' })),
    copyBox(url, 'address'),
    local && el('p.cl-warn', { text: 'This address only works on this computer. On other devices, open Burrow by this computer’s network address (like http://192.168.1.20:8080) and copy it from there.' }))
  panel.append(
    el('div.set-sec', {}, el('h2.set-h2', { text: 'Claude' }),
      el('p.muted.cl-intro', { text: 'Let Claude read and write your notes from Claude Code or Claude Desktop, on any device that can reach this server. It can search and read what you can see, create, change and move pages, and work with databases. It can’t share anything or delete your pages, and password-locked folders stay closed. Every change is kept in the page’s history, marked with the connection’s name.' }),
      where),
    el('div.set-sec', {}, el('h2.set-h2.set-h2-act', {}, el('span', { text: 'Connections' }), newBtn), formHost,
      el('div.set-users-wrap', { role: 'list' }, list)))
  refresh()
}

// ---------- Connected Burrows (the owner; src/fed.rs) ----------
// "Anna's Burrow"; a Burrow without an owner name is just "Burrow"
export const burrowName = name => (!name || name === 'Burrow' ? 'Burrow' : name + '’s Burrow')
// "in 23 h", "in 40 min" (t in seconds)
export const expiresIn = (t, now = Date.now()) => { const s = Math.max(0, t - now / 1000); return s >= 3600 ? 'in ' + Math.round(s / 3600) + ' h' : 'in ' + Math.max(1, Math.round(s / 60)) + ' min' }

function burrows(ctx, panel) {
  const { el, api } = ctx
  const local = mcpAddress(location.origin).local
  const list = el('div.set-users', {}, el('p.muted', { text: 'Loading…' }))
  const formHost = el('div.add-host')
  const inviteBtn = el('button.btn.small.new-link', { type: 'button', onclick: () => openInvite() }, el('span', { html: ctx.I.plus }), 'Invite')
  const joinBtn = el('button.btn.small', { type: 'button', text: 'Join with an invite', onclick: () => openJoin() })
  const btns = [inviteBtn, joinBtn]
  const done = () => { formHost.replaceChildren(); btns.forEach(b => { b.hidden = false }) }
  const busy = () => btns.forEach(b => { b.hidden = true })

  const refresh = async () => {
    try {
      const d = await api('GET', '/api/fed')
      if (!live(panel)) return
      const ps = (d && d.peers) || [], is = (d && d.invites) || []
      list.replaceChildren(...ps.map(peerRow), ...is.map(inviteRow),
        ...(ps.length || is.length ? [] : [el('p.muted.set-empty', { text: 'No connected Burrows yet.' })]))
    } catch (e) { if (live(panel)) list.replaceChildren(el('p.err', { text: e.message })) }
  }

  function peerRow(p) {
    const name = burrowName(p.name), state = el('span.set-when', { text: 'Connected ' + ago(p.created) })
    const more = el('button.more.set-more', { type: 'button', title: 'Actions', 'aria-label': 'Actions for ' + name, 'aria-haspopup': 'menu', html: ctx.I.more })
    more.onclick = () => ctx.menu([['Check the connection', () => check(p, state)], ['Change its address', () => openAddress(p)], null, ['Disconnect', () => disconnect(p), 'danger']], more)
    // it told us it moved: our owner decides
    const moved = p.moved && el('div.fed-moved', {},
      el('span', {}, `${name} says it moved to `, el('code', { text: p.moved }), '.'),
      el('span.fed-moved-acts', {},
        el('button.btn.small.primary', { type: 'button', text: 'Use the new address', onclick: e => readdress(p, p.moved, e.currentTarget) }),
        el('button.btn.small', { type: 'button', text: 'Ignore', onclick: async () => {
          try { await api('POST', '/api/fed', { op: 'ignore-move', id: p.id }) } catch (x) { return ctx.toastErr(x) }
          refresh()
        } })))
    return el('div.set-user.cl-conn', { role: 'listitem' },
      el('div.set-user-m', {},
        el('div.set-user-n', {}, el('span.person-name', { text: name })),
        el('div.set-user-meta', {}, el('span.set-chip', {}, el('code', { text: p.url })), state),
        moved),
      more)
  }
  // switch to a new address: the other Burrow has to answer there with our pair key first
  async function readdress(p, url, btn) {
    btn.disabled = true; btn.textContent = 'Checking…'
    let r
    try { r = await api('POST', '/api/fed', { op: 'address', id: p.id, url }) }
    catch (x) { btn.disabled = false; btn.textContent = 'Use the new address'; return ctx.toast(x.message, 'err') }
    ctx.toast(`${burrowName(p.name)} is at ${r.url} now`)
    refresh()
  }
  function openAddress(p) {
    busy()
    const name = burrowName(p.name)
    const inp = el('input', { type: 'url', value: p.url, autocomplete: 'off', spellcheck: 'false' })
    const err = el('p.err.fld-err', { role: 'alert' })
    const ok = el('button.btn.primary', { type: 'submit', text: 'Change' })
    const form = el('form.np.fields.set-new', {
      onsubmit: async e => {
        e.preventDefault(); err.textContent = ''
        ok.disabled = true; ok.textContent = 'Checking…'
        let r
        try { r = await api('POST', '/api/fed', { op: 'address', id: p.id, url: inp.value.trim() }) }
        catch (x) { ok.disabled = false; ok.textContent = 'Change'; err.textContent = x.message; return }
        done(); ctx.toast(`${name} is at ${r.url} now`); refresh()
      },
    },
    el('div.np-title', {}, el('strong', { text: `${name}’s address` }), el('span.muted', { text: 'Where this Burrow reaches it now. It has to answer there before the address changes, so the connection stays with the same Burrow.' })),
    ctx.field('Address', inp), err,
    el('div.np-actions', {}, el('button.btn', { type: 'button', text: 'Cancel', onclick: done }), ok))
    formHost.replaceChildren(form)
    setTimeout(() => { inp.focus(); inp.select() })
  }
  // this Burrow moved: tell the connected ones (each owner then switches)
  function openMoved() {
    busy()
    const { inp, f } = addressField('Its new address, where the connected Burrows can reach it.')
    const err = el('p.err.fld-err', { role: 'alert' })
    const ok = el('button.btn.primary', { type: 'submit', text: 'Tell them' })
    const form = el('form.np.fields.set-new', {
      onsubmit: async e => {
        e.preventDefault(); err.textContent = ''
        if (!inp.value.trim()) { err.textContent = 'Add the new address.'; return inp.focus() }
        ok.disabled = true
        let r
        try { r = await api('POST', '/api/fed', { op: 'moved', url: inp.value.trim() }) }
        catch (x) { ok.disabled = false; err.textContent = x.message; return }
        done()
        const n = r.told.length
        if (n === r.of) ctx.toast(`Told ${n === 1 ? burrowName(r.told[0]) : n + ' Burrows'}. Their owners switch to the new address in Settings.`)
        else ctx.toast(`Told ${n} of ${r.of}. The others couldn’t be reached: their owners can change the address themselves.`, 'err')
      },
    },
    el('div.np-title', {}, el('strong', { text: 'This Burrow has a new address' }), el('span.muted', { text: 'The connected Burrows are told, and each owner confirms it on their side.' })),
    f, err,
    el('div.np-actions', {}, el('button.btn', { type: 'button', text: 'Cancel', onclick: done }), ok))
    formHost.replaceChildren(form)
    setTimeout(() => inp.focus())
  }
  function inviteRow(i) {
    const cancel = el('button.btn.small', { type: 'button', text: 'Cancel', onclick: async () => {
      try { await api('POST', '/api/fed', { op: 'cancel', id: i.id }) } catch (e) { return ctx.toastErr(e) }
      ctx.toast('Invite cancelled'); refresh()
    } })
    return el('div.set-user.cl-conn', { role: 'listitem' },
      el('div.set-user-m', {},
        el('div.set-user-n', {}, el('span.person-name', { text: 'Invite not used yet' })),
        el('div.set-user-meta', {}, el('span.set-when', { text: 'Works once, ends ' + expiresIn(i.expires) }))),
      cancel)
  }

  async function check(p, state) {
    state.textContent = 'Checking…'
    let r
    try { r = await api('POST', '/api/fed', { op: 'check', id: p.id }) } catch (e) { state.textContent = 'Connected ' + ago(p.created); return ctx.toastErr(e) }
    if (r.ok) { ctx.toast(`${burrowName(r.name)} answers (Burrow ${r.version})`); refresh() }
    else { state.textContent = 'Connected ' + ago(p.created); ctx.toast(r.error, 'err') }
  }

  async function disconnect(p) {
    const name = burrowName(p.name)
    const ok = await ctx.askConfirm({
      title: `Disconnect ${name}?`,
      body: `The two Burrows stop talking to each other, on both sides. Links added to ${name} stop working for good, even if you connect again later. To connect again, one of you makes a new invite.`,
      ok: 'Disconnect', danger: true,
    })
    if (!ok) return
    let r
    try { r = await api('POST', '/api/fed', { op: 'remove', id: p.id }) } catch (e) { return ctx.toastErr(e) }
    ctx.toast(r.told ? `Disconnected ${name}` : `Disconnected ${name} here. It couldn’t be reached, so it finds out the next time it tries.`)
    refresh()
  }

  // where the other Burrow reaches this one: the address it's open at, unless that only works here
  const addressField = hint => {
    const inp = el('input', { type: 'url', value: local ? '' : location.origin, autocomplete: 'off', spellcheck: 'false', placeholder: 'http://192.168.1.20:8080' })
    return { inp, f: ctx.field('This Burrow’s address', inp, hint) }
  }

  function openInvite() {
    busy()
    const { inp, f } = addressField('Where the other Burrow can reach this one.')
    const err = el('p.err.fld-err', { role: 'alert' })
    const ok = el('button.btn.primary', { type: 'submit', text: 'Create invite' })
    const form = el('form.np.fields.set-new', {
      onsubmit: async e => {
        e.preventDefault(); err.textContent = ''
        if (!inp.value.trim()) { err.textContent = 'Add this Burrow’s address.'; return inp.focus() }
        ok.disabled = true
        let r
        try { r = await api('POST', '/api/fed', { op: 'invite', url: inp.value.trim() }) }
        catch (x) { ok.disabled = false; err.textContent = x.message; return }
        formHost.replaceChildren(el('div.np.np-done.cl-ready', {},
          el('div.np-title', {}, el('strong', { text: 'Invite ready' }),
            el('span.muted', { text: `Send it to the other Burrow’s owner (a message is fine). They paste it under Join with an invite. It works once, and ends ${expiresIn(r.expires)}.` })),
          copyRow(ctx, r.invite, 'invite', true),
          el('div.np-actions', {}, el('button.btn.primary.small', { type: 'button', text: 'Done', onclick: done }))))
        refresh()
      },
    },
    el('div.np-title', {}, el('strong', { text: 'Invite another Burrow' }), el('span.muted', { text: 'Its owner joins with the invite, and the two Burrows are connected.' })),
    f, local && el('p.cl-warn', { text: 'You opened Burrow on this computer’s own address. Type the address other devices use, like http://192.168.1.20:8080.' }), err,
    el('div.np-actions', {}, el('button.btn', { type: 'button', text: 'Cancel', onclick: done }), ok))
    formHost.replaceChildren(form)
    setTimeout(() => inp.focus())
  }

  function openJoin() {
    busy()
    const code = el('input', { type: 'text', autocomplete: 'off', spellcheck: 'false', placeholder: 'burrow-pair:https://…' })
    const { inp, f } = addressField('Where the other Burrow can reach this one. It’s sent along when you connect.')
    const err = el('p.err.fld-err', { role: 'alert' })
    const ok = el('button.btn.primary', { type: 'submit', text: 'Connect' })
    const form = el('form.np.fields.set-new', {
      onsubmit: async e => {
        e.preventDefault(); err.textContent = ''
        if (!code.value.trim()) { err.textContent = 'Paste the invite you were sent.'; return code.focus() }
        if (!inp.value.trim()) { err.textContent = 'Add this Burrow’s address.'; return inp.focus() }
        ok.disabled = true; ok.textContent = 'Connecting…'
        let r
        try { r = await api('POST', '/api/fed', { op: 'join', invite: code.value.trim(), url: inp.value.trim() }) }
        catch (x) { ok.disabled = false; ok.textContent = 'Connect'; err.textContent = x.message; return }
        done()
        ctx.toast(`Connected to ${burrowName(r.name)}`)
        refresh()
      },
    },
    el('div.np-title', {}, el('strong', { text: 'Join with an invite' }), el('span.muted', { text: 'Paste the invite another Burrow’s owner sent you.' })),
    ctx.field('Invite', code), f, err,
    el('div.np-actions', {}, el('button.btn', { type: 'button', text: 'Cancel', onclick: done }), ok))
    formHost.replaceChildren(form)
    setTimeout(() => code.focus())
  }

  panel.append(
    el('div.set-sec', {}, el('h2.set-h2', { text: 'Connected Burrows' }),
      el('p.muted.cl-intro', { text: 'Connect a Burrow someone else runs, so the two can share pages and folders with each other. Each owner does it once: one makes an invite, the other joins with it. Then a share link from one opens in the other (⋯ next to New page → Link from another Burrow).' })),
    el('div.set-sec', {}, el('h2.set-h2.set-h2-act', {}, el('span', { text: 'Burrows' }), joinBtn, inviteBtn), formHost,
      el('div.set-users-wrap', { role: 'list' }, list),
      el('div.set-foot-acts', {}, el('button.btn.small', { type: 'button', text: 'Did this Burrow move to a new address?', title: 'Tell the connected Burrows where it is now', onclick: () => openMoved() }))))
  refresh()
}

// ---------- About ----------
function about(ctx, panel) {
  const { el } = ctx
  const body = el('div.set-card', {}, el('p.muted', { text: 'Loading…' }))
  panel.append(el('div.set-sec', {}, el('h2.set-h2', { text: 'About Burrow' }), body))
  if (ctx.isOwner()) panel.prepend(backups(ctx, panel))
  const draw = s => {
    const env = Array.isArray(s && s.env) ? s.env : []
    // replaceChildren prints false as text: owner-only parts are filtered out
    body.replaceChildren(...[
      el('dl.set-dl', {},
        s && s.version && [el('dt', { text: 'Version' }), el('dd', {}, el('code', { text: s.version }))],
        el('dt', { text: 'Signed in as' }), el('dd', { text: ctx.displayName(ctx.me()) + (ctx.isOwner() ? ' (owner)' : '') })),
      ctx.isOwner() && el('h3.set-h3', { text: 'Server settings' }),
      ctx.isOwner() && el('p.muted.set-env-note', {}, 'Read from the environment (your docker-compose.yml or .env). Change them there and restart Burrow.'),
      ctx.isOwner() && (env.length
        ? el('dl.set-dl.set-env', {}, env.flatMap(e => [el('dt', {}, el('code', { text: e.key })), el('dd', { text: envText(e) })]))
        : el('p.muted', { text: 'All defaults.' })),
    ].filter(Boolean))
  }
  if (!ctx.isOwner()) return draw(null)
  settings(ctx).then(s => live(panel) && draw(s), e => live(panel) && body.replaceChildren(el('p.err', { text: 'Couldn’t load: ' + e.message })))
}
// Backups: when the last one was made and what went wrong; made each night when there's a folder for them
function backups(ctx, panel) {
  const { el } = ctx
  const card = el('div.set-card', {}, el('p.muted', { text: 'Loading…' }))
  const day = t => {
    const d = new Date(t), ago = Math.round((new Date().setHours(0, 0, 0, 0) - new Date(t).setHours(0, 0, 0, 0)) / 864e5)
    return ago === 0 ? 'Today' : ago === 1 ? 'Yesterday' : d.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' })
  }
  const load = (method = 'GET') => ctx.api(method, '/api/backup').then(b => {
    if (!live(panel)) return
    draw(b)
    if (b.running) setTimeout(load, 1000)
  }, e => { if (live(panel)) card.replaceChildren(el('p.err', { text: 'Couldn’t load: ' + e.message })) })
  const draw = b => {
    if (!b.on) {
      return card.replaceChildren(
        el('p.muted.set-bk-off', {}, 'Off. Burrow saves a copy of everything each night when it has a folder for it: in Docker, a volume at ', el('code', { text: '/backups' }), '. ',
          el('a', { href: 'https://github.com/panopticonism/burrow/blob/main/docs/self-hosting.md#nightly-backups', target: '_blank', rel: 'noreferrer', text: 'How to set it up' })))
    }
    const row = (k, v) => [el('dt', { text: k }), el('dd', {}, v)]
    card.replaceChildren(...[
      b.error && el('p.err.set-bk-err', { role: 'alert', text: 'The last backup failed. ' + b.error + ' Burrow tries again every hour.' }),
      el('dl.set-dl', {},
        row('Last backup', b.last ? day(b.last.at) + ' at ' + new Date(b.last.at).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' }) + ' · ' + ctx.fmtSize(b.last.size) : 'None yet'),
        b.count > 1 && row('Kept', `${b.count} copies, the oldest from ${new Date(b.oldest).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })}`),
        row('Folder', el('code', { text: b.dir }))),
      el('div.set-actions', {}, el('button.btn', { type: 'button', disabled: b.running, text: b.running ? 'Backing up…' : 'Back up now', onclick: e => { e.currentTarget.disabled = true; load('POST') } })),
    ].filter(Boolean))
  }
  load()
  return el('div.set-sec', {}, el('h2.set-h2', { text: 'Backups' }), card)
}
const envText = e => (e.value === true ? 'set' : e.value == null || e.value === '' ? 'not set (default)' : String(e.value)) + (e.default ? ' (default)' : '')
