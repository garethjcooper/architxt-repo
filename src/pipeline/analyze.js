/**
 * analyze.js — clean orchestrator for architxt-repo.
 *
 * DETERMINISTIC (pure function of repo HEAD, no LLM):
 *   repo-read -> facts (AST+regex scanner) -> buildMap (OFK-style tree)
 *   -> externals/callsites attached -> report (table)
 *
 * OPTIONAL LLM (off unless explain=true or ARCHITXT_REPO_LLM=1):
 *   one explanation paragraph. Never decides structure.
 */

import { resolveRepository, readSourceFile } from './repo-read.js';
import fs from 'node:fs';
import path from 'node:path';
function readSourceFileSync(repo, filePath) {
  try { return fs.readFileSync(path.join(repo.path, filePath), 'utf8'); } catch { return null; }
}
import { collectDeterministicFacts, collectEnvKeys, collectEnvKeyRefs } from './deterministic.js';
import { buildMap } from './build.js';
import { buildExternalNodes, deriveInternalModules } from './externals.js';
import { collectCallSiteFacts } from './callsites.js';
import { collectSurfaceFacts } from './surface.js';
import { compileStructuredReport } from './report.js';
import { techForDir } from './tech.js';

export function llmEnabled(requested) {
  if (typeof requested === 'boolean') return requested;
  const raw = String(process.env.ARCHITXT_REPO_LLM ?? '0').toLowerCase();
  return !['0', 'false', 'off', 'no'].includes(raw);
}

/** Tech label per top-level part dir, from that dir's manifest (OFK nodeTech/pythonTech/goTech). */
async function techMap(repo) {
  const topDirs = [...new Set(repo.files.map((f) => f.split('/')[0]).filter((s) => s && !s.includes('.')))];
  const out = {};
  await Promise.all(topDirs.map(async (d) => {
    const t = await techForDir(repo.path, d).catch(() => null);
    if (t) out[d] = t;
  }));
  return out;
}

export async function analyzeRepository(repoRef, options = {}, onProgress = () => {}) {
  const t0 = Date.now();
  onProgress('resolve-repo', { repo: repoRef });
  const repo = await resolveRepository(repoRef);
  onProgress('repo-resolved', { path: repo.path, head: repo.head, files: repo.files.length });

  const det = await collectDeterministicFacts(repo, { maxFiles: options.maxFiles ?? 100000 });
  onProgress('facts', { internal: det.internal.length, external: det.external.length, scanned: det.scannedFiles });

  const internalModules = deriveInternalModules(repo.files);
  const envKeys = await collectEnvKeys(repo).catch(() => []);
  const envRefs = await collectEnvKeyRefs(repo).catch(() => []);
  const externals = buildExternalNodes(det, envKeys, internalModules);
  // node builtins are not architecture externals — drop them from the map
  const BUILTIN = /^node:/;
  const filteredExternals = externals.filter((x) => !BUILTIN.test(x.label));
  const callSites = await collectCallSiteFacts(repo, det).catch(() => []);
  const surface = await collectSurfaceFacts(repo, det).catch(() => null);

  // facts for the OFK-style builder
  const extNodes = filteredExternals.map((x) => ({ id: x.id, name: x.label, desc: x.type }));
  // OFK-style: per-external-package edges from the importing top-level dir to the
  // external node, so overview shows part -> Outside services arrows.
  const labelByPkg = new Map(filteredExternals.map((x) => [x.label, x.id]));
  const topOf = (f) => f.split('/')[0];
  const pkgUse = new Map();
  for (const e of det.external) {
    const extId = labelByPkg.get(e.package);
    if (!extId) continue; // internal module or node builtin
    const t = topOf(e.from);
    if (!pkgUse.has(extId)) pkgUse.set(extId, new Map());
    const m = pkgUse.get(extId);
    m.set(t, (m.get(t) ?? 0) + 1);
  }
  // Map workspace-internal packages (@architxt/aql) to the collapsed folder node
  // that stands for their code (packages/aql/src), so overview draws
  // server/ -> packages/ arrows via representative() instead of vanishing.
  const internalByPkg = new Map();
  for (const p of det.external.map((e) => e.package)) {
    const head = p.startsWith('@') ? p.split('/')[1] : p.split('/')[0];
    if (!internalModules.has(head)) continue;
    internalByPkg.set(p, `packages/${head}/src`);
  }
  const linkFacts = [];
  for (const c of callSites) linkFacts.push({ from: c.from, to: c.target, kind: c.kind === 'http' ? 'call' : 'data', label: c.label, evidence: [{ file: c.from, line: 0, text: c.label }] });
  for (const [extId, byDir] of pkgUse) {
    for (const [dir, count] of byDir) {
      const label = filteredExternals.find((x) => x.id === extId)?.label;
      const isInternal = label && internalByPkg.has(label);
      const target = isInternal ? internalByPkg.get(label) : extId;
      linkFacts.push({ from: dir, to: target, kind: 'import', evidence: [{ file: `${dir}/ (package import)`, line: 0, text: `${count}× ${label ?? extId}` }] });
    }
  }
  const locOf = new Map();
  const SRC_RE = /\.(mjs|cjs|js|ts|tsx|jsx|py|go|rs|java|c|h|cpp|hpp|cs|rb|php|swift|kt|scala)$/i;
  for (const f of repo.files.filter((f) => SRC_RE.test(f))) {
    try { locOf.set(f, readSourceFileSync(repo, f)?.split('\n').length ?? 0); } catch { locOf.set(f, 0); }
  }
  const facts = {
    files: repo.files.filter((f) => locOf.has(f)).map((p) => ({ path: p, loc: locOf.get(p) ?? 0 })),
    imports: det.internal.map((i) => ({ from: i.from, to: i.to, line: 0, text: '', kind: i.kind })),
    links: linkFacts,
    externals: extNodes,
    tech: await techMap(repo),
    source: { repo: repoRef, head: repo.head },
  };
  const model = buildMap(facts);
  onProgress('map', { nodes: Object.keys(model.nodes).length, links: model.links.length });

  const structured = compileStructuredReport(model, { maxBlocks: options.maxBlocks ?? 12, depth: options.depth ?? 'overview' });

  let explanation = null;
  if (llmEnabled(options.explain)) {
    try {
      const { generateExplanationText } = await import('./annotator.js');
      explanation = await generateExplanationText({ fileTree: repo.files.join('\n'), deterministicFacts: det, repo: repoRef });
    } catch (e) {
      onProgress('llm-skipped', { error: String(e?.message ?? e) });
    }
  }

  return {
    structured,
    surface: surface ? { routes: surface.routes ?? [], consumedHosts: surface.consumedHosts ?? [] } : null,
    explanation,
    stats: { ...model.stats, ms: Date.now() - t0, head: repo.head },
  };
}
