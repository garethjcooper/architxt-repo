/**
 * report.js — renders the blocks model as the architxt structured report.
 * Table-only, machine-first. No mermaid, no bold markers in cells.
 *
 *   ## Blocks          | Block | Kind | Confidence | Parts | Signals | Evidence |
 *   ## Relationships   | From | Rel | To | Count | Confidence | Evidence |
 *
 * Both sides of every relationship are blocks: workspace parts are emitted as
 * kind='component' blocks, so a Relationships "From" always has a Blocks row.
 * The external surface is NOT embedded here — consumers render result.surface
 * themselves (architxt appends the ## External Surface tables).
 */

export function compileStructuredReport({ blocks, edges, stats }) {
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

  // NOTE: no Surface section here — architxt renders result.surface as the
  // ## External Surface tables itself; embedding it here would double it.

  if (stats) lines.push('', `<!-- stats: files=${stats.files ?? '?'} blocks=${blocks?.length ?? 0} edges=${edges?.length ?? 0} ms=${stats.ms} head=${stats.head ?? ''} -->`);

  return lines.join('\n');
}
