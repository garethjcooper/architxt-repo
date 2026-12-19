/**
 * report.js — renders a buildMap model as the architxt structured report.
 * Same shape as gds: one Components table + Relationships table.
 */

import { compare } from './fold.js';

/** Collapse the box tree to at most maxBlocks top-level components. */
function topComponents(model, maxBlocks) {
  const root = model.nodes[model.root];
  const kids = root.children.map((id) => model.nodes[id]).sort((a, b) => (b.files * 100 + b.loc) - (a.files * 100 + a.loc) || compare(a.id, b.id));
  const kept = kids.slice(0, Math.max(1, maxBlocks));
  return kept;
}

export function compileStructuredReport(model, { maxBlocks = 12 } = {}) {
  const lines = [];
  lines.push('## Components', '', '| Subsystem | Component | Representative path |', '|---|---|---|');
  for (const node of topComponents(model, maxBlocks)) {
    const subsys = node.kind === 'external' ? '(external)' : (node.path ?? node.id);
    const rep = node.kind === 'file' ? `\`${node.path}\`` : (node.children.find((c) => model.nodes[c].kind === 'file') ? `\`${model.nodes[node.children.find((c) => model.nodes[c].kind === 'file')].path}\`` : '—');
    lines.push(`| ${subsys} | **${node.name}** | ${rep} |`);
  }
  lines.push('', '## Relationships', '', '| From | Relationship | To | Evidence |', '|---|---|---|---|');
  // aggregate file-level links up to their nearest visible box (top-level comps + Outside services)
  // aggregate down to a readable depth: top-level parts plus one level into each
  const topComps = topComponents(model, maxBlocks);
  const visibleIds = new Set([model.root, ...topComps.map((n) => n.id)]);
  for (const n of topComps) for (const c of n.children ?? []) visibleIds.add(c);
  const repOf = (id) => {
    let at = id;
    while (at && at !== model.root && !visibleIds.has(at)) at = model.nodes[at]?.parent;
    return at ?? id;
  };
  const agg = new Map();
  for (const l of model.links) {
    const from = repOf(l.from), to = repOf(l.to);
    if (from === to) continue;
    const key = `${from}\0${to}\0${l.label ?? l.kind}`;
    const e = agg.get(key) ?? agg.set(key, { from, to, kind: l.label ?? l.kind, n: 0, ev: l.evidence[0] }).get(key);
    e.n++;
  }
  const rows = [...agg.values()].sort((a, b) => b.n - a.n || compare(a.from, b.from) || compare(a.to, b.to));
  const nameOf = (id) => model.nodes[id]?.name ?? id;
  let shown = 0;
  for (const e of rows) {
    const ev = e.ev;
    lines.push(`| **${nameOf(e.from)}** | ${e.kind}${e.n > 1 ? ` (${e.n})` : ''} | **${nameOf(e.to)}** | ${ev ? `\`${ev.file}\`` : '—'} |`);
    shown++;
    if (shown >= 100) { lines.push('| … | | | |'); break; }
  }
  if (!shown) lines.push('| (none) | | | |');
  return lines.join('\n');
}
