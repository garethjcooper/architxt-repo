/**
 * report.js — renders a buildMap model as the architxt structured report.
 *
 * Graph version: the Components table lists every visible grouping box at the
 * requested depth (parts, folders, fold groups, more boxes, externals), the
 * Relationships table aggregates file-level links to LCA box-level edges with
 * counts and evidence — the same shape OFK's map produces as tables.
 *
 * depth: 'overview' (top-level parts), 'detailed' (parts + 1 level),
 * 'everything' (as deep as the box budget allows).
 */

import { compare } from './fold.js';
import { presets, visible, aggregate, depthOf } from './view.js';

const DEPTHS = ['overview', 'detailed', 'everything'];

export function compileStructuredReport(model, { maxBlocks = 12, depth = 'overview' } = {}) {
  const expanded = presets(model, maxBlocks)[DEPTHS.includes(depth) ? depth : 'overview'];
  const shown = visible(model, expanded);
  const nameOf = (id) => model.nodes[id]?.name ?? id;
  const lines = [];

  lines.push('## Components', '', '| Subsystem | Component | Kind | Files | LOC | Representative path |', '|---|---|---|---|---|---|');
  const parentName = (n) => (n.parent && n.parent !== model.root ? nameOf(n.parent) : '(root)');
  for (const id of shown.sort((a, b) => depthOf(model, a) - depthOf(model, b) || compare(a, b))) {
    const n = model.nodes[id];
    const rep = n.kind === 'file' ? `\`${n.path}\`` : (n.children?.find((c) => model.nodes[c].kind === 'file') ? `\`${model.nodes[n.children.find((c) => model.nodes[c].kind === 'file')].path}\`` : '—');
    const subsys = n.kind === 'external' ? '(external)' : parentName(n);
    lines.push(`| ${subsys} | **${n.name}** | ${n.kind} | ${n.files || ''} | ${n.loc || ''} | ${rep} |`);
  }

  lines.push('', '## Relationships', '', '| From | Relationship | To | Count | Evidence |', '|---|---|---|---|---|');
  const { edges } = aggregate(model, expanded);
  const rows = edges.sort((a, b) => b.count - a.count || compare(a.key, b.key));
  let shownEdges = 0;
  for (const e of rows) {
    const label = e.both ? `${e.forward} ⇄ ${e.reverse}` : `${e.count}`;
    const ev = e.evidence[0];
    lines.push(`| **${nameOf(e.from)}** | ${e.kind} | **${nameOf(e.to)}** | ${label} | ${ev ? `\`${ev.file}${ev.line ? ':' + ev.line : ''}\`` : '—'} |`);
    shownEdges++;
    if (shownEdges >= 200) { lines.push('| … | | | | |'); break; }
  }
  if (!shownEdges) lines.push('| (none) | | | | |');
  return lines.join('\n');
}
