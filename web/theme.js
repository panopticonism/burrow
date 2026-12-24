// Light, dark or as the system says, kept on this device. Loaded before the page is first drawn (a plain
// script, not a module), so it never flashes in the other theme. The styles only know the system's theme
// (@media (prefers-color-scheme: dark)); a chosen one switches those rules on or off.
(() => {
  const KEY = 'burrow:theme', DARK = 'prefers-color-scheme: dark', system = matchMedia(`(${DARK})`)
  const read = () => { try { const v = localStorage.getItem(KEY); return v === 'light' || v === 'dark' ? v : 'system' } catch { return 'system' } }
  let choice = read()
  const rules = new Map() // each dark @media rule -> its own media text
  const apply = () => {
    for (const s of document.styleSheets) {
      let list = []
      try { list = s.cssRules } catch {} // another origin's, or not loaded yet
      for (const r of list) {
        if (!rules.has(r) && r.media?.mediaText.includes(DARK)) rules.set(r, r.media.mediaText)
        if (rules.has(r)) r.media.mediaText = choice === 'system' ? rules.get(r) : choice === 'dark' ? 'all' : 'not all'
      }
    }
    document.documentElement.style.colorScheme = choice === 'system' ? '' : choice
    for (const m of document.querySelectorAll('meta[name=theme-color]')) {
      m.dataset.own ??= m.content
      m.content = choice === 'system' ? m.dataset.own : choice === 'dark' ? '#1a1a18' : '#fdfcfa'
    }
  }
  const changed = () => dispatchEvent(new Event('burrow-theme'))
  window.burrowTheme = {
    get: () => choice,
    set(v) {
      choice = v
      try { v === 'system' ? localStorage.removeItem(KEY) : localStorage.setItem(KEY, v) } catch {}
      apply(); changed()
    },
    dark: () => (choice === 'system' ? system.matches : choice === 'dark'),
  }
  system.addEventListener('change', () => { if (choice === 'system') changed() })
  addEventListener('storage', e => { if (e.key === KEY) { choice = read(); apply(); changed() } })
  // stylesheets loaded later (search, settings, history…)
  document.addEventListener('load', e => { if (e.target.nodeName === 'LINK' && choice !== 'system') apply() }, true)
  apply()
})()
