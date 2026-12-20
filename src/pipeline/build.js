/**
 * Map builder (ported from openflowkit's src/dsl/map/build.ts, zero-dep JS).
 *
 * Facts -> tree of boxes. Folder chains with one child collapse into one box
 * (deepest id wins). Every box respects MAX_CHILDREN: planBudget ranks
 * sub-boxes by import degree, fold.js clusters loose files (Louvain /
 * filename stems), overflow waits in a `more` box. Top-level folders become
 * `part`s; externals go to an "Outside services" group (never pruned).
 */

import { foldFiles, MAX_CHILDREN, moreLabel, placeMore, planBudget, compare } from './fold.js';

const TEXT_MAX = 140;
const OUTSIDE = 'root#outside';
const TOOLING = /(^|\/)(scripts?|tools|hack|bin|ci)\//i;

const push = (map, key, value) => {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
};

/**
 * @param facts { files: [{path,loc}], imports: [{from,to,line,text,toKind}], links?: [], externals?: [{id,name,desc}], unresolvedImports?, source? }
 */
const SOURCE_RE = /\.(mjs|cjs|js|ts|tsx|jsx|py|go|rs|java|c|h|cpp|hpp|cs|rb|php|swift|kt|scala)$/i;
// tests, specs, fixtures, mocks, generated, vendored, .d.ts, build output — not product components
const NON_PRODUCT = new RegExp([
  '(?:^|\\/)(?:test|tests|__tests__|spec|specs|e2e|fixtures?|mocks?)(?:\\/|$)',
  '\\.(?:test|spec|mock|integration|generated|gen|bench)\\.',
  '\\.d\\.[cm]?ts$',
  '(?:^|\\/)(?:dist|build|out|coverage|vendor|node_modules|__pycache__|docs_src)(?:\\/|$)',
  '\\.(?:test|spec)\\.[^.]+$',
].join('|'), 'i');

export function buildMap(facts, overlay = {}) {
  const allPaths = facts.files.map((f) => f.path);
  facts = { ...facts, files: facts.files.filter((f) => SOURCE_RE.test(f.path) && !NON_PRODUCT.test(f.path)) };
  const nodes = Object.create(null);
  const alias = new Map();
  const loc = new Map();
  for (const f of facts.files) loc.set(f.path, Math.max(loc.get(f.path) ?? f.loc, f.loc));
  const paths = [...loc.keys()].sort(compare);

  const degree = new Map();
  const bump = (id) => degree.set(id, (degree.get(id) ?? 0) + 1);
  for (const i of facts.imports) { bump(i.from); if (i.toKind !== 'dir') bump(i.to); }
  for (const l of facts.links ?? []) { bump(l.from); bump(l.to); }

  const add = (id, kind, parent, name, extra = {}) => {
    const given = overlay.names?.[id];
    if (nodes[id]) throw new Error(`map: duplicate node id ${id}`);
    const node = { id, kind, name: given?.name ?? name, parent, children: [], files: 0, loc: 0, ...extra };
    for (const k of Object.keys(node)) if (node[k] === undefined) delete node[k];
    nodes[id] = node;
    if (parent) nodes[parent].children.push(id);
    return node;
  };

  const split = (dir, files) => {
    const sub = new Map();
    const loose = [];
    for (const f of files) {
      const rel = dir ? f.slice(dir.length + 1) : f;
      const slash = rel.indexOf('/');
      if (slash < 0) loose.push(f);
      else push(sub, rel.slice(0, slash), f);
    }
    return { sub, loose };
  };

  const importsFrom = new Map();
  for (const i of facts.imports) if (i.toKind !== 'dir') push(importsFrom, i.from, i.to);
  const baseName = (p) => p.slice(p.lastIndexOf('/') + 1);
  const addFile = (f, parent) => add(f, 'file', parent, baseName(f), { path: f, files: 1, loc: loc.get(f) });
  const sum = (fs) => fs.reduce((s, f) => s + (degree.get(f) ?? 0), 0);

  const fileItem = (f) => ({ key: f, label: baseName(f).split('.')[0], noun: 'file', degree: degree.get(f) ?? 0, make: (p) => addFile(f, p) });
  const folderItem = (dir, files, kind = 'folder', itemTech, itemName) => ({
    key: dir, label: itemName ?? baseName(dir), noun: kind === 'part' ? 'module' : 'folder', degree: sum(files),
    tech: itemTech,
    make: (p) => folder(dir, p, files, kind, itemTech, itemName),
  });
  const reserved = new Set();
  const spill = (parent, items) => placeMore(parent, items, {
    item: (it, p) => it.make(p),
    range: (id, p, name) => add(id, 'group', p, name, { ai: false }),
  });

  const fillBox = (id, subs, files, limit = MAX_CHILDREN) => {
    const minor = subs.some((s) => !s.minor) ? subs.filter((s) => s.minor) : [];
    const plan = planBudget(subs.filter((s) => !minor.includes(s)).map((s) => ({ id: s.key, degree: s.degree })), limit);
    plan.folded.push(...minor.map((s) => s.key));
    const byKey = new Map(subs.map((s) => [s.key, s]));
    for (const k of plan.keep) byKey.get(k).make(id);
    const here = new Set(files);
    const internal = files.flatMap((from) => (importsFrom.get(from) ?? []).filter((to) => here.has(to)).map((to) => ({ from, to })));
    const { groups, loose, more } = foldFiles(files, internal, plan.files, degree);
    for (const g of groups) {
      let gid = `${id}#${g.key}`;
      for (let n = 2; nodes[gid] || reserved.has(gid); n++) gid = `${id}#${g.key}-${n}`;
      add(gid, 'group', id, g.name, { ai: false, path: nodes[id].path });
      fillBox(gid, [], g.files);
    }
    for (const f of loose) addFile(f, id);
    const folded = plan.folded.map((k) => byKey.get(k));
    if (!folded.length && !more.length) return;
    const box = add(`${id}#more`, 'more', id, moreLabel(folded.map((i) => i.noun), more.length), { desc: 'Fewer connections; open to list them.', names: [...folded.map((i) => i.label), ...more.map((f) => baseName(f).split('.')[0])] });
    spill(box.id, [...folded, ...more.map(fileItem)]);
  };

  const fill = (id, dir, files, parts = []) => {
    const { sub, loose: all } = split(dir, files);
    let loose = all;
    const subs = [...[...sub.keys()].sort(compare).map((seg) => folderItem(dir ? `${dir}/${seg}` : seg, sub.get(seg))), ...parts];
    for (const g of overlay.groups?.[id] ?? (dir ? overlay.groups?.[dir] : undefined) ?? []) {
      const gid = `${id}#${g.key}`;
      const wanted = new Set(g.files);
      const mine = loose.filter((f) => wanted.has(f));
      if (!mine.length || g.key === 'more' || reserved.has(gid)) continue;
      reserved.add(gid);
      loose = loose.filter((f) => !wanted.has(f));
      subs.push({
        key: gid, label: g.name, noun: 'group', degree: sum(mine),
        make: (p) => {
          add(gid, 'group', p, g.name, { desc: g.desc, ai: true, path: dir || undefined });
          fillBox(gid, [], mine);
        },
      });
    }
    fillBox(id, subs, loose);
  };

  const folder = (start, parent, files, kind = 'folder', tech, displayName) => {
    let dir = start;
    const seen = [dir];
    for (;;) {
      const { sub, loose } = split(dir, files);
      if (loose.length || sub.size !== 1) break;
      dir = `${dir}/${[...sub.keys()][0]}`;
      seen.push(dir);
    }
    for (const p of seen) alias.set(p, dir);
    const label = displayName ?? dir.slice(start.lastIndexOf('/') + 1);
    add(dir, kind, parent, kind === 'part' ? label : `${label}/`, { path: dir, ...(tech ? { tech } : {}) });
    fill(dir, dir, files);
  };

  add('root', 'folder', null, facts.source?.repo?.split('/').pop() ?? 'Repository');

  const rest = paths;
  // OFK-style: top-level units come from workspace discovery when provided
  // (facts.units = [{dir, name, tech}]); files under each unit dir form that
  // unit's part. Anything not under a declared unit falls back to first-segment dirs.
  const units = (facts.units ?? []).filter((u) => u.dir);
  const unitOf = (f) => {
    let best = null;
    for (const u of units) if (f === u.dir || f.startsWith(u.dir + '/')) { if (!best || u.dir.length > best.dir.length) best = u; }
    return best;
  };
  const items = [];
  let topLoose = [];
  let filesBox = false;
  if (units.length) {
    for (const u of [...units].sort((a, b) => compare(a.dir, b.dir))) {
      const files = rest.filter((f) => unitOf(f)?.dir === u.dir);
      if (!files.length) continue;
      items.push({ ...folderItem(u.dir, files, 'part', u.tech ?? facts.tech?.[u.dir]?.tech, u.name ?? facts.tech?.[u.dir]?.name), ...(files.every((f) => TOOLING.test(f)) ? { minor: true } : {}) });
    }
    const leftover = rest.filter((f) => !unitOf(f));
    const top = split('', leftover);
    for (const seg of [...top.sub.keys()].sort(compare)) {
      items.push({ ...folderItem(seg, top.sub.get(seg), 'part', facts.tech?.[seg]?.tech, facts.tech?.[seg]?.name), ...(top.sub.get(seg).every((f) => TOOLING.test(f)) ? { minor: true } : {}) });
    }
    filesBox = items.length && top.loose.length;
    topLoose = top.loose;
  } else {
    const top = split('', rest);
    for (const seg of [...top.sub.keys()].sort(compare)) {
      const files = top.sub.get(seg);
      items.push({ ...folderItem(seg, files, 'part', facts.tech?.[seg]?.tech, facts.tech?.[seg]?.name), ...(files.every((f) => TOOLING.test(f)) ? { minor: true } : {}) });
    }
    filesBox = items.length && top.loose.length;
    topLoose = top.loose;
  }
  if (filesBox) {
    items.push({
      key: 'root#files', label: 'Repo files', noun: 'group', degree: sum(topLoose),
      make: (p) => { add('root#files', 'group', p, 'Repo files', { ai: false }); fillBox('root#files', [], topLoose); },
    });
  }
  const externals = [...(facts.externals ?? [])].sort((a, b) => compare(a.id, b.id)).filter((e, i, all) => i === 0 || all[i - 1].id !== e.id);
  if (externals.length) {
    const services = externals.map((e) => ({
      key: e.id, label: e.name, noun: 'service', degree: degree.get(e.id) ?? 0, make: (p) => add(e.id, 'external', p, e.name, { desc: e.desc, imports: degree.get(e.id) ?? 0, names: [e.name] }),
    }));
    items.push({
      key: OUTSIDE, label: 'Outside services', noun: 'group', degree: services.reduce((s, x) => s + x.degree, 0),
      make: (p) => {
        add(OUTSIDE, 'group', p, 'Outside services', {
          desc: 'Services the code calls over the network.',
          imports: services.reduce((s, x) => s + x.degree, 0),
          names: [...services].sort((a, b) => b.degree - a.degree).map((s) => s.label),
        });
        fillBox(OUTSIDE, services, []);
      },
    });
  }
  fillBox('root', items, filesBox ? [] : topLoose);

  const total = (id) => {
    const n = nodes[id];
    if (n.kind === 'file') return;
    n.files = 0; n.loc = 0;
    for (const c of n.children) { total(c); n.files += nodes[c].files; n.loc += nodes[c].loc; }
  };
  total('root');

  let unresolved = facts.unresolvedImports ?? 0;
  let importLines = 0;
  const grouped = new Map();
  for (const i of facts.imports) {
    const dir = i.to.replace(/\/$/, '');
    const to = i.toKind === 'dir' ? (dir === '' || dir === '.' ? 'root' : alias.get(dir)) : nodes[i.to]?.kind === 'file' ? i.to : undefined;
    if (nodes[i.from]?.kind !== 'file' || !to) continue; // endpoint not a drawn box: not an error, just not drawn
    if (to === i.from) continue;
    const key = `${i.from}\0${to}`;
    const link = grouped.get(key) ?? grouped.set(key, { from: i.from, to, kind: 'import', evidence: [] }).get(key);
    link.evidence.push({ file: i.from, line: i.line, text: i.text.trim().slice(0, TEXT_MAX) });
    importLines++;
  }
  const byLine = (a, b) => a.line - b.line || compare(a.text, b.text);
  const links = [...grouped.values()].map((l) => ({ ...l, evidence: l.evidence.sort(byLine) })).sort((a, b) => compare(a.from, b.from) || compare(a.to, b.to));
  const known = (id) => (nodes[id] ? id : alias.get(id));
  const extra = [];
  for (const l of facts.links ?? []) {
    const from = known(l.from), to = known(l.to);
    if (from && to) extra.push({ ...l, from, to, evidence: [...l.evidence].sort((a, b) => compare(a.file, b.file) || byLine(a, b)) });
    else unresolved++;
  }
  const first = (l) => (l.evidence[0] ? `${l.evidence[0].file}\0${String(l.evidence[0].line).padStart(9, '0')}` : '');
  links.push(...extra.sort((a, b) => compare(a.from, b.from) || compare(a.to, b.to) || compare(a.kind, b.kind) || compare(first(a), first(b))));

  return { root: 'root', nodes, links, source: facts.source ?? {}, stats: { files: paths.length, loc: nodes.root.loc, imports: importLines, unresolved } };
}
