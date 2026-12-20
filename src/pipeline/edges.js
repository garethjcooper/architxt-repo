/**
 * edges.js — part ↔ block relationship edges.
 *
 * One rule kills the noise: an edge is only emitted when the target side is a
 * classified block. Raw package imports that classify to nothing never create
 * edges. Edges are deduped to (fromPart, rel, blockId) with an import count
 * and one evidence path.
 */

/**
 * @param blocks  - output of detectBlocks()
 * @param input {
 *   externalImports: Array<{from: string, package: string}>,
 *   urls: Array<{host: string, evidencePath: string}>,
 *   routesByPart: Map<string, number>,
 *   partOf: (file: string) => string,
 *   packageToBlock: Map<string, string>,   // package name -> block id (from blocks.js tables)
 *   hostToBlock: Map<string, string>,      // url host -> vendor block id
 * }
 * @returns Array<{from: string, rel: string, to: string, count: number, confidence: string, evidence: string}>
 */
export function deriveEdges(blocks, input) {
  const byId = new Map(blocks.map((b) => [b.id, b]));
  const agg = new Map(); // key -> edge
  const emit = (fromPart, rel, blockId, evidence) => {
    const block = byId.get(blockId);
    if (!block || !fromPart) return;
    const key = `${fromPart}|${rel}|${blockId}`;
    const e = agg.get(key) ?? { from: fromPart, rel, to: block.name, blockId, count: 0, confidence: block.confidence, evidence };
    e.count++;
    agg.set(key, e);
  };

  for (const e of input.externalImports ?? []) {
    const blockId = input.packageToBlock?.get(e.package);
    if (!blockId) continue;
    const rel = relForBlock(byId.get(blockId));
    emit(input.partOf(e.from), rel, blockId, e.from);
  }

  for (const u of input.urls ?? []) {
    const blockId = input.hostToBlock?.get(String(u.host).toLowerCase());
    if (!blockId) continue;
    emit(blockId ? partOfUrl(input, u) : null, 'calls', blockId, u.evidencePath);
  }

  for (const [part, n] of input.routesByPart ?? []) {
    if (!n) continue;
    for (const b of blocks) {
      if (b.kind === 'web-server' && b.parts.includes(part)) emit(part, 'serves', b.id, `${n} routes in ${part}`);
    }
  }

  const out = [...agg.values()];
  out.sort((a, b) => b.count - a.count || a.from.localeCompare(b.from) || a.to.localeCompare(b.to));
  return out.map(({ blockId, ...rest }) => rest);
}

function relForBlock(b) {
  switch (b.kind) {
    case 'database': return 'stores-in';
    case 'cache': return 'caches-in';
    case 'queue': return 'queues-via';
    case 'external-service': return 'calls';
    case 'web-server': return 'serves';
    case 'container': return 'runs-in';
    case 'storage': return 'stores-files-in';
    case 'search': return 'indexes-in';
    case 'auth': return 'auths-via';
    default: return 'uses';
  }
}

function partOfUrl(input, u) {
  return input.partOf(u.evidencePath ?? '');
}
