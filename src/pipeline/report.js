/**
 * report.js — renders the blocks model as the architxt structured report.
 * Table-only, machine-first. No mermaid, no bold markers in cells.
 *
 *   ## Blocks          | Block | Kind | Confidence | Parts | Signals | Evidence |
 *   ## Relationships   | From | Rel | To | Count | Confidence | Evidence |
 *   ## Surface         | exposed routes + consumed hosts (unchanged contract)
 */

export function compileStructuredReport({ blocks, edges, surface, stats }) {
  const lines = [];

  lines.push('## Blocks', '', '| Block | Kind | Confidence | Parts | Signals | Evidence |', '|---|---|---|---|---|---|');
  for (const b of blocks ?? []) {
    lines.push(`| ${b.name} | ${b.kind} | ${b.confidence} | ${b.parts.join(', ') || '—'} | ${b.signals.join(', ')} | ${b.evidence[0] ?? '—'} |`);
  }
  if (!blocks?.length) lines.push('| (none detected) | | | | | |');

  lines.push('', '## Relationships', '', '| From | Rel | To | Count | Confidence | Evidence |', '|---|---|---|---|---|---|');
  for (const e of edges ?? []) {
    lines.push(`| ${e.from} | ${e.rel} | ${e.to} | ${e.count} | ${e.confidence} | \`${e.evidence}\` |`);
  }
  if (!edges?.length) lines.push('| (none) | | | | | |');

  if (surface) {
    lines.push('', '## Surface', '', `Exposed routes: ${(surface.routes ?? []).length}`, '');
    for (const r of surface.routes ?? []) lines.push(`- ${r}`);
    lines.push('', `Consumed hosts: ${(surface.consumedHosts ?? []).length}`, '');
    for (const c of surface.consumedHosts ?? []) lines.push(`- ${typeof c === 'string' ? c : c.target}`);
  }

  if (stats) lines.push('', `<!-- stats: files=${stats.files ?? '?'} blocks=${blocks?.length ?? 0} edges=${edges?.length ?? 0} ms=${stats.ms} head=${stats.head ?? ''} -->`);

  return lines.join('\n');
}
