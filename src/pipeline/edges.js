/**
 * edges.js — component ↔ block relationship edges.
 *
 * One rule kills the noise: an edge is only emitted when the target side is a
 * classified block. Raw package imports that classify to nothing never create
 * edges. Edges are deduped to (fromPart, rel, blockId) with an import count
 * and one evidence path.
 */

/**
 * @param blocks  - output of detectBlocks() (includes kind='component' blocks)
 * @param input {
 *   externalImports: Array<{from: string, package: string}>,
 *   urls: Array<{host: string, evidencePath: string}>,
 *   routesByPart: Map<string, number>,   // key: component dir
 *   componentOf: (file: string) => string|null,  // returns component dir
 *   packageToBlock: Map<string, string>,   // package name -> block id
 *   hostToBlock: Map<string, string>,      // url host -> block id
 * }
 * @returns Array<{from: string, rel: string, to: string, count: number, confidence: string, evidence: string}>
 *   from/to are BLOCK NAMES — both guaranteed present in `blocks`.
 */
export function deriveEdges(blocks, input) {
  const byId = new Map(blocks.map((b) => [b.id, b]));
  const byDir = new Map(blocks.filter((b) => b.kind === 'component' && b.dir).map((b) => [b.dir, b]));
  const agg = new Map(); // key -> edge
  const emit = (fromBlock, rel, blockId, evidence) => {
    const block = byId.get(blockId);
    if (!block || !fromBlock) return; // both sides must be known blocks
    const key = `${fromBlock.name}|${rel}|${block.name}`;
    const e = agg.get(key) ?? { from: fromBlock.name, rel, to: block.name, count: 0, confidence: block.confidence, evidence };
    e.count++;
    agg.set(key, e);
  };
  const componentBlockOf = (file) => {
    const dir = input.componentOf(file);
    return dir ? byDir.get(dir) ?? null : null;
  };

  for (const e of input.externalImports ?? []) {
    const blockId = input.packageToBlock?.get(e.package);
    if (!blockId) continue;
    const rel = relForBlock(byId.get(blockId));
    emit(componentBlockOf(e.from), rel, blockId, e.from);
  }

  for (const u of input.urls ?? []) {
    const blockId = input.hostToBlock?.get(String(u.host).toLowerCase());
    if (!blockId) continue;
    emit(componentBlockOf(u.evidencePath ?? ''), 'calls', blockId, u.evidencePath);
  }

  for (const [compDir, n] of input.routesByPart ?? []) {
    if (!n) continue;
    const from = byDir.get(compDir);
    if (!from) continue;
    for (const b of blocks) {
      if (b.kind === 'web-server' && b.parts.includes(compDir)) emit(from, 'serves', b.id, `${n} routes in ${compDir}`);
    }
  }

  const out = [...agg.values()];
  out.sort((a, b) => b.count - a.count || a.from.localeCompare(b.from) || a.to.localeCompare(b.to));
  return out;
}

function relForBlock(b) {
  switch (b?.kind) {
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
