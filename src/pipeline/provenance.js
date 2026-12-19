/**
 * Edge provenance: stamp edges with source "deterministic" when they match a
 * pre-pass import fact, "llm" otherwise. Applied post-LLM so provenance is
 * guaranteed correct rather than model-asserted.
 */

/**
 * @param {Array} graphEdges - LLM graph edges ({from,to,...})
 * @param {Array} graphNodes - LLM graph nodes ({id,path,...})
 * @param {{internal: Array<{from,to,kind}>}} detFacts - deterministic pre-pass facts
 * @returns {number} count of edges stamped deterministic
 */
export function stampEdgeProvenance(graph, detFacts) {
  const pathById = new Map();
  for (const n of graph.nodes || []) if (n.path) pathById.set(n.id, n.path);
  const detPairs = new Set(detFacts.internal.map((f) => `${f.from} -> ${f.to}`));
  let count = 0;
  for (const e of graph.edges || []) {
    const from = pathById.get(e.from);
    const to = pathById.get(e.to);
    if (from && to && detPairs.has(`${from} -> ${to}`)) {
      e.source = 'deterministic';
      count++;
    } else if (e.source !== 'deterministic') {
      e.source = 'llm';
    }
  }
  return count;
}
