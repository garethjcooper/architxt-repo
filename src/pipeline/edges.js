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
 *   containers?: Array<{name, serviceName, dependsOn, envEntries, copyDirs, source}>,
 *   envKeyRefs?: Array<{key: string, from: string}>,  // env keys read in code, per file
 * }
 * @returns Array<{from: string, rel: string, to: string, count: number, confidence: string, evidence: string}>
 *   from/to are BLOCK NAMES — both guaranteed present in `blocks`.
 */
export function deriveEdges(blocks, input) {
  const byId = new Map(blocks.map((b) => [b.id, b]));
  const byDir = new Map(blocks.filter((b) => b.kind === 'component' && b.dir).map((b) => [b.dir, b]));
  const byService = new Map(blocks.filter((b) => b.kind === 'container' && b.serviceName).map((b) => [b.serviceName, b]));
  const agg = new Map(); // key -> edge
  const emit = (fromBlock, rel, blockId, evidence, count = 1) => {
    const block = byId.get(blockId);
    if (!block || !fromBlock) return; // both sides must be known blocks
    const key = `${fromBlock.name}|${rel}|${block.name}`;
    const e = agg.get(key) ?? { from: fromBlock.name, rel, to: block.name, count: 0, confidence: block.confidence, evidence };
    e.count += count;
    // ≥5 hits on a single signal kind is strong evidence even without concordance
    if (e.count >= 5) e.confidence = 'confirmed';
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
    const host = String(u.host).toLowerCase();
    const blockId = input.hostToBlock?.get(host);
    if (blockId) {
      emit(componentBlockOf(u.evidencePath ?? ''), 'calls', blockId, u.evidencePath);
      continue;
    }
    // literal URL whose host is a compose service name → call to that container
    const svc = byService.get(host);
    if (svc) emit(componentBlockOf(u.evidencePath ?? ''), 'calls', svc.id, u.evidencePath);
  }

  for (const [compDir, n] of input.routesByPart ?? []) {
    if (!n) continue;
    const from = byDir.get(compDir);
    if (!from) continue;
    for (const b of blocks) {
      if (b.kind === 'web-server' && (b.parts.includes(compDir) || b.parts.includes(from.name))) emit(from, 'serves', b.id, `${n} routes in ${compDir}`, n);
    }
  }

  // ── container relationships ─────────────────────────────────────────────
  const containers = input.containers ?? [];
  const containerByService = new Map(containers.map((c) => [c.serviceName, c]));

  // (a) container -> depends-on -> container, from compose depends_on
  for (const c of containers) {
    const from = byService.get(c.serviceName);
    if (!from) continue;
    for (const dep of c.dependsOn ?? []) {
      const target = byService.get(dep);
      if (target && target.id !== from.id) emit(from, 'depends-on', target.id, `depends_on in ${c.source}`);
    }
  }

  // (b) component -> calls -> container: env key read in code ∩ compose env
  //     value whose URL host is a compose service name. Match host against
  //     service name OR the "name (vendor)" label's parenthetical part.
  const serviceKeyOf = (host) => {
    if (containerByService.has(host)) return host;
    for (const c of containers) {
      const m = String(c.name).match(/\(([^)]+)\)$/);
      if (m && m[1].toLowerCase() === host) return c.serviceName;
    }
    return null;
  };
  for (const c of containers) {
    const target = byService.get(c.serviceName);
    if (!target) continue;
    for (const env of c.envEntries ?? []) {
      const host = env.value.replace(/^https?:\/\//, '').split('/')[0].split(':')[0].toLowerCase();
      const svcKey = serviceKeyOf(host);
      if (!svcKey) continue;
      const svcTarget = byService.get(svcKey);
      for (const ref of input.envKeyRefs ?? []) {
        if (ref.key !== env.key) continue;
        const where = env.fromEnvFile ? `in ${env.source ?? 'env_file'} via ${c.source}` : `in ${c.source}`;
        emit(componentBlockOf(ref.from), 'calls', svcTarget.id, `${env.key}=${env.value} ${where}; read in ${ref.from}`);
      }
    }
  }

  // (c) container -> runs -> component: Dockerfile COPY dirs mapped to component dirs
  for (const c of containers) {
    const from = byService.get(c.serviceName);
    if (!from) continue;
    for (const dir of c.copyDirs ?? []) {
      const comp = byDir.get(dir);
      if (comp) emit(from, 'runs', comp.id, `COPY ${dir} in ${c.build?.dockerfile ?? 'Dockerfile'} (${c.source})`);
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
