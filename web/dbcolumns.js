// A database's columns edited across every row: renamed, retyped, removed or reordered in each page's
// front matter (and the base's own file), with one toast for the lot. app.js passes its helpers, and
// `page()`: the page open now.

export function columns({ page, allPaths, fmAdd, fmSet, api, askConfirm, base, baseText, editBaseFile, flush, orderFm, propsChanged, propsRows, reloadNote, removeFm, renameFm, retypeFm, splitFrontmatter, templatesIn, toast, toastErr }) {
  // A change to many pages' front matter at once (a database's rows): f(frontmatter) -> new front
  // matter, each page from its latest text, a few at a time. Every page gets its own history entry.
  async function bulkFm(paths, f, create = false) {
    paths = [...new Set(paths)];
    const c = page(), open = c && !c.file && paths.includes(c.path) ? c.path : null;
    if (open) await flush();
    let changed = 0, failed = 0;
    const one = async path => {
      for (let i = 0; i < 3; i++) {
        let r;
        try { r = await api('GET', '/api/note?path=' + encodeURIComponent(path)); } catch { failed++; return; }
        const fm = splitFrontmatter(r.content) ?? (create ? '' : null);
        const next = fm != null && f(fm, path);
        if (fm == null || !next || next === fm) return;
        try { await api('PUT', '/api/note', { path, content: next + r.content.slice(fm.length), version: r.version }); changed++; return; }
        catch (e) { if (e.status !== 409 || e.message === 'deleted') { failed++; return; } }
      }
      failed++;
    };
    const q = [...paths];
    await Promise.all(Array.from({ length: Math.min(6, q.length) }, async () => { while (q.length) await one(q.shift()); }));
    const now = page();
    if (open && now && now.path === open && !now.dirty) await reloadNote();
    propsChanged();
    return { changed, failed };
  }
  const rowsWord = n => n + (n === 1 ? ' row' : ' rows');
  function bulkToast(r, what) {
    if (r.failed) toast(`${what} in ${rowsWord(r.changed)}; ${rowsWord(r.failed)} couldn’t be changed.`, 'err');
    else if (r.changed) toast(`${what} in ${rowsWord(r.changed)}.`);
  }
  // a database's rows (and its templates), for changes that apply to all of them
  async function dbRowPaths(bp, dir) {
    const B = await import('./bases.js');
    const rows = (await propsRows()).filter(r => r.path?.startsWith(dir + '/') && B.dbRow(bp, r.path)).map(r => r.path);
    return rows.concat(templatesIn(dir).map(t => t.path));
  }
  // A property renamed or retyped in one place changes everywhere: the base (columns, sorts, filters,
  // formulas) and the value in every row. `skip`: a page that makes the change itself (the open one).
  async function renameRows(paths, from, to) {
    const r = await bulkFm(paths, fm => renameFm(fm, from, to));
    bulkToast(r, `Renamed “${from}” to “${to}”`);
  }
  async function retypeRows(paths, key, type) {
    if (!type || type === 'text' || type === 'relation') return;
    const r = await bulkFm(paths, fm => retypeFm(fm, key, type));
    bulkToast(r, `Converted “${key}”`);
  }
  // Saved formulas (a base's `computed` columns): each row's value worked out and written where the
  // page has another. only: some paths; say: the column, to tell how many rows it filled.
  async function computeRows(bp, dir, only = null, say = null) {
    const B = await import('./bases.js');
    if (!B.isFolderDb(bp)) return;
    const [text, rows] = await Promise.all([baseText(bp), propsRows()]);
    const config = B.parseBase(text || '').config || {};
    if (!B.computedCols(config).length) return;
    const res = B.makeResolver(allPaths()), all = B.toNotes(rows, res);
    const mine = all.filter(n => n.path.startsWith(dir + '/') && B.dbRow(bp, n.path));
    const ups = B.computeUpdates(config, mine, { notes: all, resolve: res, thisPath: bp, basePath: bp, now: new Date() }, only);
    if (!ups.length) { if (say) toast(`“${say}” is up to date in every row.`); return; }
    const by = new Map(ups.map(u => [u.path, u.set]));
    const r = await bulkFm([...by.keys()], (fm, path) => Object.entries(by.get(path) || {}).reduce((x, [k, v]) => x ? fmSet(x, k, v) : fmAdd(x, k, v), fm), true);
    if (say) bulkToast(r, `Filled “${say}”`);
    else if (r.failed) bulkToast(r, 'Updated formulas');
  }
  // A new column goes into every row (and template) that doesn't have it yet: empty, or unticked.
  async function addRows(bp, dir, key, type) {
    const B = await import('./bases.js');
    if (!B.isFolderDb(bp)) return;
    const r = await bulkFm(await dbRowPaths(bp, dir), fm => fmAdd(fm, key, type === 'checkbox' ? false : null), true);
    bulkToast(r, `Added “${key}”`);
  }
  async function removeRows(paths, key) {
    const r = await bulkFm(paths, fm => removeFm(fm, key));
    bulkToast(r, `Deleted “${key}”`);
  }
  // deleting a database's property is for every row: asks first (n: how many pages have it)
  async function confirmRemove(key, name, n, used) {
    return askConfirm({
      title: `Delete “${key}” from every row?`,
      body: `It’s removed from ${n === 1 ? 'the 1 page' : `all ${n} pages`} of ${name} that have it, and from the table. Each page keeps it in its history.`
        + (used ? ' Filters or formulas that use it will see it as empty.' : ''),
      ok: 'Delete property', danger: true,
    });
  }
  // how many of `paths` have property `key`
  async function countWith(paths, key) {
    const rows = await propsRows(), set = new Set(paths);
    return rows.filter(r => set.has(r.path) && typeof r.fm === 'string' && new RegExp('^' + key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s*:', 'm').test(r.fm)).length;
  }
  // a property deleted inside a row's page: true when the page should drop it (asked, and the base
  // and the other rows done)
  async function removeColumn(bp, dir, key, skip) {
    try {
      const B = await import('./bases.js');
      const paths = await dbRowPaths(bp, dir), n = await countWith(paths, key);
      if (!await confirmRemove(key, base(dir), Math.max(n, 1), B.propUses(await baseText(bp), key))) return false;
      await editBaseFile(bp, t => B.removePropFromBase(t, key));
      await removeRows(paths.filter(p => p !== skip), key);
      return true;
    } catch (e) { toastErr(e); return false; }
    finally { propsChanged(); }
  }
  async function renameColumn(bp, dir, from, to, skip) {
    try {
      const { renamePropInBase } = await import('./bases.js');
      await editBaseFile(bp, t => renamePropInBase(t, from, to));
      await renameRows((await dbRowPaths(bp, dir)).filter(p => p !== skip), from, to);
    } catch (e) { toastErr(e); }
    propsChanged();
  }
  // properties put in a new order in one row: every row and template takes it (a row without some of them
  // orders the ones it has). A few moves in a row make one change, a moment after the last.
  const reorderWait = new Map();
  function reorderColumns(bp, dir, keys, skip) {
    clearTimeout(reorderWait.get(bp));
    reorderWait.set(bp, setTimeout(async () => {
      reorderWait.delete(bp);
      try {
        const r = await bulkFm((await dbRowPaths(bp, dir)).filter(p => p !== skip), fm => orderFm(fm, keys));
        bulkToast(r, 'Reordered properties');
      } catch (e) { toastErr(e); }
      propsChanged();
    }, 1200));
  }
  async function setColumnType(bp, dir, key, type, skip) {
    try {
      const { editBase } = await import('./bases.js');
      await editBaseFile(bp, t => editBase(t, { type: 'property', id: key, key: 'type', value: type }));
      await retypeRows((await dbRowPaths(bp, dir)).filter(p => p !== skip), key, type);
    } catch (e) { toastErr(e); }
    propsChanged();
  }

  return { dbRowPaths, addRows, computeRows, renameRows, retypeRows, removeRows, confirmRemove, countWith, removeColumn, renameColumn, reorderColumns, setColumnType }
}
