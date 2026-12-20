/**
 * report.js — renders a buildMap model as the architxt structured report.
 *
 * Graph version: the Components table lists every visible grouping box at the
 * requested depth (parts, folders, fold groups, more boxes, externals), the
 * Relationships table aggregates file-level links to LCA box-level edges with
 * counts and evidence — the same shape OFK's map produces as tables.
 *
 * depth: 'overview' (top-level parts), 'detailed' (parts + 1 level),
 * depth: 'overview' (top-level parts), 'detailed' (parts + 1 level),
 * 'everything' (as deep as the box budget allows), 'all' (entire tree, flat).
 */
import { compare } from './fold.js';
import { presets, visible, aggregate, depthOf } from './view.js';

const DEPTHS = ['overview', 'detailed', 'everything', 'all'];

export function compileStructuredReport(model, { maxBlocks = 12, depth = 'overview' } = {}) {
  const d = DEPTHS.includes(depth) ? depth : 'overview';
  const expanded = presets(model, maxBlocks)[d];
  const shown = visible(model, expanded);
  const nameOf = (id) => model.nodes[id]?.name ?? id;
  const lines = [];

  if (d === 'all') {
    // machine-readable flat form: every box in the tree, depth column, depth-first order
    lines.push('## Components', '', '| Depth | Path | Kind | Files | LOC | Representative path |', '|---|---|---|---|---|---|');
    const pathOf = (id) => {
      if (model.nodes[id]?.kind === 'external') return nameOf(model.nodes[id].parent) + '/' + (model.nodes[id].name);
      const parts = [];
      let at = id;
      while (at && at !== model.root) { parts.unshift((model.nodes[at]?.name ?? at).replace(/\/$/, '')); at = model.nodes[at]?.parent; }
      return parts.join('/');
    };
    for (const id of shown.sort((a, b) => depthOf(model, a) - depthOf(model, b) || compare(pathOf(a), pathOf(b)))) {
      const n = model.nodes[id];
      const rep = n.kind === 'file' ? `\`${n.path}\`` : (n.children?.find((c) => model.nodes[c].kind === 'file') ? `\`${model.nodes[n.children.find((c) => model.nodes[c].kind === 'file')].path}\`` : '—');
      lines.push(`| ${depthOf(model, id)} | ${pathOf(id)} | ${n.kind} | ${n.files || ''} | ${n.loc || ''} | ${rep} |`);
    }
  } else {
    lines.push('## Components', '', '| Subsystem | Component | Tech | Kind | Files | LOC | Imports | Representative / contents |', '|---|---|---|---|---|---|---|---|');
    // full ancestor chain as the subsystem label, so same-named children of
    // different parts are distinguishable (e.g. architxt-docs/scripts vs scripts)
    const chainOf = (id) => {
      const parts = [];
      let at = id;
      while (at && at !== model.root) { parts.unshift(nameOf(at)); at = model.nodes[at]?.parent; }
      return parts.join(' / ');
    };
    const contentOf = (n) => {
      if (n.kind === 'file') return `\`${n.path}\``;
      if (n.kind === 'external') return `${n.imports ?? 0} import${n.imports === 1 ? '' : 's'}`;
      if (n.kind === 'more' && Array.isArray(n.names)) {
        const shown = n.names.slice(0, 12).join(', ');
        return n.names.length > 12 ? `${shown} +${n.names.length - 12} more` : shown;
      }
      if (n.kind === 'group' && Array.isArray(n.names)) {
        const total = n.names.length;
        const top = n.names.slice(0, 8).join(', ');
        return `${total} services: ${top}${total > 8 ? ` +${total - 8} more` : ''}`;
      }
      const fc = n.children?.find((c) => model.nodes[c].kind === 'file');
      return fc ? `\`${model.nodes[fc].path}\`` : '—';
    };
    for (const id of shown.sort((a, b) => depthOf(model, a) - depthOf(model, b) || compare(a, b))) {
      const n = model.nodes[id];
      const subsys = n.kind === 'external' ? '(external)' : (n.parent && n.parent !== model.root ? chainOf(n.parent) : '(root)');
      const tech = n.kind === 'part' && n.tech ? n.tech : '';
      const imports = (n.kind === 'external' || n.kind === 'group') && n.imports != null ? n.imports : '';
      lines.push(`| ${subsys} | **${n.name}** | ${tech} | ${n.kind} | ${n.files || ''} | ${n.loc || ''} | ${imports} | ${contentOf(n)} |`);
    }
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
