// Registry of ```dashboard <name>``` calculators. Each module default-exports
// { id, title, compute(markdown, today), render(result), tables(result) }.
// Only names on this allow-list are ever imported; the name comes from note text.

export const DASHBOARDS = ['finance']

export async function loadDashboard(id) {
  if (!DASHBOARDS.includes(id)) return null
  return (await import(`./dashboard-${id}.js`)).default
}
