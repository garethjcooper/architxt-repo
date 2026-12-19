/**
 * Grouping engine (ported from openflowkit's src/dsl/map/fold.ts, zero-dep JS).
 *
 * One rule at every level of the tree (root, parts, folders): a box holds at
 * most MAX_CHILDREN children. Sub-boxes keep slots ranked by import degree;
 * loose files are clustered (Louvain communities on import+filename-word graph,
 * else shared filename stems); whatever overflows waits in a `more` box that is
 * itself split phone-book style. Pure and deterministic: same input -> same
 * tree, in any input order.
 */

export const MAX_CHILDREN = 14;

const MIN_Q = 0.25;   // modularity below this is not a real clustering
const MIN_STEM = 3;   // files a shared prefix/suffix needs to form a group
const ROUNDS = 20;
const NAMESPACE = 0.5; // a word in >= this share of files is the folder's namespace
const MAX_DF = 40;
const BIG = 0.5;      // a community holding > this share of files is split again
const GENERIC = new Set(['index', 'types', 'type', 'utils', 'util', 'helpers', 'helper', 'constants', 'config', 'file', 'files', 'test', 'tests', 'spec', 'init', 'main', 'mod']);
const WEAK_NAME = new Set(['index', 'init', 'main', 'mod']);

const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/** Cap on how many boxes one folder may show. Subfolders keep slots; loose files get the rest. */
export function planBudget(subfolders, limit = MAX_CHILDREN) {
  const all = subfolders.map((s) => s.id);
  if (subfolders.length <= limit - 2) return { keep: all, folded: [], files: limit - subfolders.length };
  const ranked = [...subfolders].sort((a, b) => b.degree - a.degree || compare(a.id, b.id));
  const kept = new Set(ranked.slice(0, limit - 3).map((s) => s.id));
  return { keep: all.filter((id) => kept.has(id)), folded: all.filter((id) => !kept.has(id)), files: 2 };
}

/**
 * Split one box's loose files into groups so no box exceeds the budget.
 * imports = [{from,to}] internal to these files; degreeOf = file -> total degree across repo.
 */
export function foldFiles(files, imports, budget, degreeOf) {
  const paths = [...new Set(files)].sort(compare);
  const room = Math.max(2, budget);
  if (paths.length <= room) return { groups: [], loose: paths, more: [] };

  const n = paths.length;
  const index = new Map(paths.map((p, i) => [p, i]));
  const adj = paths.map(() => new Map());
  const degree = new Array(n).fill(0);
  const inDegree = new Array(n).fill(0);
  const link = (a, b, w = 1) => { adj[a].set(b, (adj[a].get(b) ?? 0) + w); adj[b].set(a, (adj[b].get(a) ?? 0) + w); };

  const directed = new Set();
  for (const { from, to } of imports) {
    const a = index.get(from), b = index.get(to);
    if (a !== undefined && b !== undefined && a !== b) directed.add(a * n + b);
  }
  const linked = new Set();
  for (const key of [...directed].sort((x, y) => x - y)) {
    const a = Math.floor(key / n), b = key % n;
    inDegree[b]++;
    const pair = Math.min(a, b) * n + Math.max(a, b);
    if (linked.has(pair)) continue;
    linked.add(pair);
    link(a, b);
    degree[a]++; degree[b]++;
  }

  const words = distinctive(paths);
  const byWord = new Map();
  words.forEach((ws, i) => new Set(ws).forEach((w) => {
    const list = byWord.get(w) ?? [];
    list.push(i);
    byWord.set(w, list);
  }));
  for (const at of byWord.values()) {
    const w = Math.log(n / at.length) / Math.log(n);
    if (at.length > 1 && at.length <= MAX_DF) {
      for (let x = 0; x < at.length; x++) for (let y = x + 1; y < at.length; y++) link(at[x], at[y], w);
    }
  }

  const community = byCommunity(adj);
  const acr = acronyms(paths);
  const named = community ? nameByWords(community, paths, words, inDegree, acr) : nameByStem(byStem(words) ?? [], paths, words, acr);
  const grouped = new Set(named.flatMap((g) => g.files));
  const loose = paths.filter((p) => !grouped.has(p));

  const score = (p) => degreeOf?.get(p) ?? degree[index.get(p)];
  const items = [
    ...named.map((g) => ({ group: g, score: g.files.reduce((s, f) => s + score(f), 0), id: g.files[0] })),
    ...loose.map((f) => ({ file: f, score: score(f), id: f })),
  ];
  if (items.length <= room) return { groups: named, loose, more: [] };
  const ranked = [...items].sort((a, b) => b.score - a.score || compare(a.id, b.id));
  const kept = new Set(ranked.slice(0, room - 1));
  const more = items.filter((it) => !kept.has(it)).flatMap((it) => (it.group ? it.group.files : [it.file])).sort(compare);
  return {
    groups: items.filter((it) => kept.has(it) && it.group).map((it) => it.group),
    loose: items.filter((it) => kept.has(it) && it.file).map((it) => it.file).sort(compare),
    more,
  };
}

export function tokens(path) {
  const stem = path.slice(path.lastIndexOf('/') + 1).split('.')[0];
  return stem.split(/[-_\s]+/).flatMap((w) => w.match(/[A-Z]+[0-9]*(?![a-z])|[A-Z]?[a-z]+[0-9]*|[0-9]+/g) ?? []).map((t) => t.toLowerCase());
}

function distinctive(paths) {
  const all = paths.map(tokens);
  const df = new Map();
  for (const ws of all) for (const w of new Set(ws)) df.set(w, (df.get(w) ?? 0) + 1);
  const keep = (w) => w.length > 1 && !/^\d+$/.test(w) && !GENERIC.has(w) && df.get(w) < paths.length * NAMESPACE;
  return all.map((ws) => ws.filter(keep));
}

function louvain(nodes, adj) {
  const set = new Set(nodes);
  const k = new Map();
  let m = 0;
  for (const i of nodes) {
    let d = 0;
    for (const [j, w] of adj[i]) if (set.has(j)) d += w;
    k.set(i, d);
    m += d;
  }
  m /= 2;
  if (!m) return { groups: nodes.map((i) => [i]), q: 0 };
  const label = new Map(nodes.map((i) => [i, i]));
  const tot = new Map(k);
  for (let round = 0; round < ROUNDS; round++) {
    let moved = false;
    for (const i of nodes) {
      const own = label.get(i);
      tot.set(own, tot.get(own) - k.get(i));
      const into = new Map([[own, 0]]);
      for (const [j, w] of adj[i]) if (set.has(j)) into.set(label.get(j), (into.get(label.get(j)) ?? 0) + w);
      const gain = (c) => into.get(c) - (tot.get(c) * k.get(i)) / (2 * m);
      let best = own, bestGain = gain(own);
      for (const c of into.keys()) {
        const g = gain(c);
        if (g > bestGain + 1e-9 || (best !== own && Math.abs(g - bestGain) <= 1e-9 && c < best)) { best = c; bestGain = g; }
      }
      tot.set(best, (tot.get(best) ?? 0) + k.get(i));
      if (best !== own) { label.set(i, best); moved = true; }
    }
    if (!moved) break;
  }
  const comms = new Map();
  for (const i of nodes) {
    const l = label.get(i);
    const list = comms.get(l) ?? [];
    list.push(i);
    comms.set(l, list);
  }
  let q = 0;
  for (const c of comms.values()) {
    const inC = new Set(c);
    let inside = 0, deg = 0;
    for (const i of c) for (const [j, w] of adj[i]) if (set.has(j)) { deg += w; if (inC.has(j) && i < j) inside += w; }
    q += inside / m - (deg / (2 * m)) ** 2;
  }
  return { groups: [...comms.values()], q };
}

const real = (groups) => groups.filter((g) => g.length >= 2);

function byCommunity(adj) {
  const top = louvain(adj.map((_, i) => i), adj);
  const groups = real(top.groups);
  if (top.q < MIN_Q || groups.length < 2) return null;
  return groups.flatMap((g) => {
    if (g.length <= adj.length * BIG) return [g];
    const sub = louvain([...g].sort((a, b) => a - b), adj);
    const parts = real(sub.groups);
    return sub.q >= MIN_Q && parts.length >= 2 ? parts : [g];
  });
}

function byStem(words) {
  const cands = new Map();
  words.forEach((t, i) => {
    for (let k = 1; k <= 2 && k < t.length; k++) {
      for (const prefix of [true, false]) {
        const key = `${prefix ? 'p' : 's'}:${(prefix ? t.slice(0, k) : t.slice(-k)).join(' ')}`;
        const c = cands.get(key) ?? { len: k, prefix, at: [] };
        c.at.push(i);
        cands.set(key, c);
      }
    }
  });
  const taken = new Set();
  const out = [];
  for (;;) {
    let best = null;
    for (const [key, c] of cands) {
      const at = c.at.filter((i) => !taken.has(i));
      if (at.length < MIN_STEM || at.length === words.length) continue;
      const better = !best || at.length > best.at.length
        || (at.length === best.at.length && (c.len > best.len || (c.len === best.len && ((c.prefix && !best.prefix) || (c.prefix === best.prefix && key < best.key)))));
      if (better) best = { key, at, len: c.len, prefix: c.prefix };
    }
    if (!best) break;
    for (const i of best.at) taken.add(i);
    out.push(best.at);
  }
  return out.length ? out : null;
}

const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);
const baseOf = (p) => p.slice(p.lastIndexOf('/') + 1);
const stemOf = (p) => baseOf(p).split('.')[0];

function acronyms(paths) {
  const out = new Set();
  for (const p of paths) for (const m of stemOf(p).match(/[A-Z]{2,3}(?![a-z])/g) ?? []) out.add(m.toLowerCase());
  return out;
}

const say = (words, acr) => words.map((w, i) => (acr.has(w) ? w.toUpperCase() : i ? w : cap(w))).join(' ');

function finish(raw) {
  const same = new Map();
  for (const g of raw) same.set(g.name, (same.get(g.name) ?? 0) + 1);
  const keys = new Set(['more']);
  const names = new Set();
  return raw.map((g) => ({ ...g, files: [...g.files].sort(compare) })).sort((a, b) => compare(a.files[0], b.files[0])).map((g) => {
    let name = !g.name.trim() ? baseOf(g.files[0]) : same.get(g.name) > 1 && g.extras.length ? `${g.name} · ${g.extras[0]}` : g.name;
    for (let i = 2; names.has(name); i++) name = `${g.name} ${i}`;
    names.add(name);
    const base = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'group';
    let key = base;
    for (let i = 2; keys.has(key); i++) key = `${base}-${i}`;
    keys.add(key);
    return { key, name, files: g.files };
  });
}

function nameByWords(groups, paths, words, inDegree, acr) {
  return finish(groups.map((g) => {
    const count = new Map();
    for (const i of g) for (const w of new Set(words[i])) count.set(w, (count.get(w) ?? 0) + 1);
    const ranked = [...count].filter(([, c]) => c >= 2).sort((a, b) => b[1] - a[1] || compare(a[0], b[0])).map(([w]) => w);
    const files = g.map((i) => paths[i]);
    if (!ranked.length) {
      const top = [...g].sort((a, b) => inDegree[b] - inDegree[a] || a - b)[0];
      const stem = stemOf(paths[top]);
      return { name: !stem || WEAK_NAME.has(stem.toLowerCase()) ? baseOf(paths[top]) : stem, files, extras: [] };
    }
    const first = ranked[0];
    const withFirst = g.filter((i) => words[i].includes(first));
    let second = ranked.slice(1).find((w) => withFirst.filter((i) => words[i].includes(w)).length >= 0.6 * g.length);
    if (first === 'use' && !second) second = ranked[1];
    const at = (w) => withFirst.reduce((s, i) => s + words[i].indexOf(w), 0);
    const parts = second ? [first, second].sort((a, b) => at(a) - at(b)) : [first];
    const name = parts[0] === 'use' ? (parts[1] ? `${say([parts[1]], acr)} hooks` : 'Hooks') : say(parts, acr);
    return { name, files, extras: ranked.filter((w) => !parts.includes(w)).map((w) => (acr.has(w) ? w.toUpperCase() : w)) };
  }));
}

function nameByStem(groups, paths, words, acr) {
  return finish(groups.map((g) => {
    const t = g.map((i) => words[i]);
    let lead = 0;
    while (t.every((x) => x.length > lead + 1 && x[lead] === t[0][lead])) lead++;
    let tail = 0;
    while (t.every((x) => x.length > lead + tail + 1 && x[x.length - 1 - tail] === x[0][x[0].length - 1 - tail])) tail++;
    const head = t[0].slice(0, lead);
    const end = t[0].slice(t[0].length - tail);
    const name = head[0] === 'use' ? (end.length || head.length > 1 ? `${say(head.slice(1).concat(end), acr)} hooks` : 'Hooks') : say([...head, ...end], acr);
    return { name, files: g.map((i) => paths[i]), extras: [] };
  }));
}

/** Phone-book split for overflow: sorted by label, chunked into ranges of <= MAX_CHILDREN, recursively. */
export function placeMore(parent, items, make) {
  const sorted = [...items].sort((a, b) => compare(a.label.toLowerCase(), b.label.toLowerCase()) || compare(a.key, b.key));
  if (sorted.length <= MAX_CHILDREN) { sorted.forEach((it) => make.item(it, parent)); return; }
  let size = 1;
  while (Math.ceil(sorted.length / size) > MAX_CHILDREN) size *= MAX_CHILDREN;
  for (let i = 0; i < sorted.length; i += size) {
    const chunk = sorted.slice(i, i + size);
    if (chunk.length === 1) { make.item(chunk[0], parent); continue; }
    const id = `${parent}#r${i}`;
    make.range(id, parent, `${chunk[0].label.slice(0, 12)} – ${chunk[chunk.length - 1].label.slice(0, 12)}`);
    placeMore(id, chunk, make);
  }
}

const count = (n, noun) => `${n} more ${n === 1 ? noun : noun.endsWith('x') ? `${noun}es` : `${noun}s`}`;

export function moreLabel(nouns, files = 0, fallback = 'box') {
  const same = new Set(nouns);
  const boxes = nouns.length ? count(nouns.length, same.size === 1 ? nouns[0] : fallback) : '';
  return boxes && files ? `${boxes} and ${count(files, 'file')}` : boxes || count(files, 'file');
}

export { compare };
