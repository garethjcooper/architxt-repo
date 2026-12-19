/**
 * Graph -> Mermaid compiler — aligned with upstream gitdiagram
 * (src/server/generate/graph.ts): labels carry a file hint
 * (`Name<br/>[file.ext]`), nodes get shapes (database cylinder etc.),
 * and every node is assigned one of a fixed set of tone classes so the
 * diagram is color-coded by kind. Ids are sanitized; edges referencing
 * unknown nodes are dropped.
 */

const TONE_CLASSES = ["toneBlue", "toneAmber", "toneMint", "toneRose", "toneIndigo", "toneTeal"];

const GENERIC_NODE_TYPES = new Set([
  "app", "application", "component", "directory", "folder", "library",
  "module", "package", "project", "repo", "repository", "service", "system", "utility",
]);
const MAX_FILE_HINT_LENGTH = 18;

function nodeId(label, index) {
  const id = String(label).toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '') || `n${index}`;
  return `n_${id}`;
}

function mermaidLabel(label) {
  return String(label)
    .replace(/&/g, '&amp;')
    .replace(/#/g, '&#35;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/`/g, '&#96;')
    .replace(/\\/g, '&#92;')
    .replace(/\|/g, '&#124;')
    .replace(/\[/g, '&#91;')
    .replace(/\]/g, '&#93;')
    .replace(/\{/g, '&#123;')
    .replace(/\}/g, '&#125;')
    .replace(/\(/g, '&#40;')
    .replace(/\)/g, '&#41;')
    .trim() || 'Unnamed';
}

/** Secondary label line: node type if meaningful, else the file basename hint. */
function detailForNode(node) {
  const type = String(node.type ?? '').trim();
  if (type) {
    const t = type.toLowerCase();
    const l = String(node.label ?? '').trim().toLowerCase();
    if (!GENERIC_NODE_TYPES.has(t) && t !== l && !t.includes(l) && !l.includes(t) && type.split(/\s+/).length <= 4) {
      return mermaidLabel(type);
    }
  }
  const path = String(node.path ?? '').trim();
  if (path && !path.endsWith('/') && path.includes('.')) {
    const fileName = path.split('/').pop().trim();
    if (fileName && fileName.length <= MAX_FILE_HINT_LENGTH) return `[${mermaidLabel(fileName)}]`;
  }
  return null;
}

function labelForNode(node) {
  const parts = [mermaidLabel(node.label)];
  const detail = detailForNode(node);
  if (detail) parts.push(detail);
  return parts.join('<br/>');
}

function shapeOf(node) {
  return node.shape === 'database' ? 'database'
    : node.shape === 'queue' ? 'queue'
    : node.shape === 'document' ? 'document'
    : node.shape === 'circle' ? 'circle'
    : node.shape === 'hexagon' ? 'hexagon'
    : 'box';
}

function renderNode(id, node) {
  const label = labelForNode(node);
  switch (shapeOf(node)) {
    case 'database': return `${id}[("${label}")]`;
    case 'circle': return `${id}(("${label}"))`;
    case 'hexagon': return `${id}{{"${label}"}}`;
    case 'queue': return `${id}>"${label}"]`;
    case 'document': return `${id}[/"${label}"\\]`;
    default: return `${id}["${label}"]`;
  }
}

/** Tone class per node — group palette first, then semantic heuristics (upstream toneClassForNode). */
function toneClassForNode(node, groupOrder) {
  const gi = node.group ? groupOrder.get(node.group) : undefined;
  if (gi !== undefined) return TONE_CLASSES[gi % TONE_CLASSES.length];
  const words = `${node.label ?? ''} ${node.type ?? ''}`.toLowerCase();
  const shape = shapeOf(node);
  if (shape === 'database' || /database|storage|cache|postgres|sqlite|redis|clickhouse/.test(words)) return 'toneAmber';
  if (/queue|worker|background|scheduler|task/.test(words)) return 'toneRose';
  if (/client|browser|user|frontend|view|screen|ui\b/.test(words)) return 'toneBlue';
  if (/api|server|route|request|handler|webhook/.test(words)) return 'toneMint';
  if (!node.path || /model|inference|provider|integration/.test(words)) return 'toneIndigo';
  return 'toneTeal';
}

const CLASS_DEFS = [
  'classDef toneNeutral fill:#f8fafc,stroke:#334155,stroke-width:1.5px,color:#0f172a',
  'classDef toneBlue fill:#dbeafe,stroke:#2563eb,stroke-width:1.5px,color:#172554',
  'classDef toneAmber fill:#fef3c7,stroke:#d97706,stroke-width:1.5px,color:#78350f',
  'classDef toneMint fill:#dcfce7,stroke:#16a34a,stroke-width:1.5px,color:#14532d',
  'classDef toneRose fill:#ffe4e6,stroke:#e11d48,stroke-width:1.5px,color:#881337',
  'classDef toneIndigo fill:#e0e7ff,stroke:#4f46e5,stroke-width:1.5px,color:#312e81',
  'classDef toneTeal fill:#ccfbf1,stroke:#0f766e,stroke-width:1.5px,color:#134e4a',
];

export function compileMermaid(graph, opts = {}) {
  const knownPaths = opts.knownPaths instanceof Set ? opts.knownPaths : null;
  if (knownPaths && Array.isArray(graph.nodes)) {
    for (const n of graph.nodes) {
      if (typeof n.path === 'string') {
        if (knownPaths.has(n.path)) continue;
        const repaired = n.path.replace(/^\.\//, '').replace(/\/+$/, '');
        if (knownPaths.has(repaired)) n.path = repaired; // else leave; hint only shows if it looks like a file
      }
    }
  }

  const ids = new Map();
  graph.nodes.forEach((n, i) => ids.set(n.id ?? n.label, nodeId(n.id ?? n.label, i)));
  const resolve = (ref) => ids.get(ref) || null;

  const groups = new Map(); // group label -> member ids
  const groupOrder = new Map(); // group label -> insertion index
  graph.nodes.forEach((n) => {
    if (n.group) {
      if (!groups.has(n.group)) {
        groups.set(n.group, []);
        groupOrder.set(n.group, groupOrder.size);
      }
      groups.get(n.group).push(ids.get(n.id ?? n.label));
    }
  });

  const lines = ['graph TD'];
  for (const [group, members] of groups) {
    lines.push(`  subgraph ${nodeId(group, 0)}["${mermaidLabel(group)}"]`);
    for (const m of members) lines.push(`    ${renderNode(m, graph.nodes.find((n) => ids.get(n.id ?? n.label) === m))}`);
    lines.push('  end');
  }
  for (const n of graph.nodes) {
    const id = ids.get(n.id ?? n.label);
    if (!groups.has(n.group)) lines.push(`  ${renderNode(id, n)}`);
  }
  for (const e of graph.edges) {
    const from = resolve(e.from), to = resolve(e.to);
    if (!from || !to) continue;
    const arrow = e.dashed || e.style === 'dashed' ? '-.->' : '-->';
    const label = e.label ? `|"${mermaidLabel(e.label)}"|` : (e.type ? `|"${mermaidLabel(e.type)}"|` : '');
    lines.push(`  ${from} ${arrow}${label} ${to}`);
  }

  lines.push('');
  for (const def of CLASS_DEFS) lines.push(def);
  const byClass = new Map();
  graph.nodes.forEach((n) => {
    const cls = toneClassForNode(n, groupOrder);
    if (!byClass.has(cls)) byClass.set(cls, []);
    byClass.get(cls).push(ids.get(n.id ?? n.label));
  });
  for (const [cls, nodeIds] of byClass) {
    if (nodeIds.length) lines.push(`class ${nodeIds.join(',')} ${cls}`);
  }
  return lines.join('\n');
}
