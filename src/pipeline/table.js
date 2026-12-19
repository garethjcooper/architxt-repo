/**
 * Output-format resolution. The Systems Inventory / Connection Mappings
 * tables were removed — the deterministic Components/Relationships report
 * (report.js) plus the Mermaid diagram cover the same ground without noise.
 */

/**
 * Resolve the output format for a request. 'table' now means "no mermaid";
 * the graph content is always available via the structured report.
 * @param {string|undefined} requested - per-request options.outputFormat
 * @returns {'table'|'mermaid'|'both'}
 */
export function resolveOutputFormat(requested) {
  const raw = String(requested ?? process.env.GITDIAGRAM_SERVE_OUTPUT_FORMAT ?? 'table').toLowerCase();
  if (['table', 'mermaid', 'both'].includes(raw)) return raw;
  return 'table';
}
