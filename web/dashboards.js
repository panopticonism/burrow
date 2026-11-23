// Registry of ```dashboard <name>``` calculators. Each module default-exports
// { id, title, compute(markdown, today, opts), render(result), tables(result) }.
// Only names on this allow-list are ever imported; the name comes from note text.

export const DASHBOARDS = ['finance']

export async function loadDashboard(id) {
  if (!DASHBOARDS.includes(id)) return null
  return (await import(`./dashboard-${id}.js`)).default
}

// The fence argument: "finance -budget -ask" -> { id: 'finance', skip: ['budget', 'ask'] }.
// Words starting with "-" name sections the dashboard leaves out (any order).
export function dashboardArgs(arg) {
  const words = String(arg || '').trim().split(/\s+/).filter(Boolean)
  const id = words.length && !words[0].startsWith('-') ? words[0] : ''
  return { id, skip: words.filter(w => w.length > 1 && w.startsWith('-')).map(w => w.slice(1).toLowerCase()) }
}
