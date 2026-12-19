/**
 * analyze.js — clean orchestrator for architxt-repo.
 *
 * DETERMINISTIC (pure function of repo HEAD, no LLM):
 *   repo-read -> facts (AST+regex scanner) -> buildMap (OFK-style tree)
 *   -> externals/callsites attached -> report (table/mermaid)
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

export function llmEnabled(requested) {
  if (typeof requested === 'boolean') return requested;
  const raw = String(process.env.ARCHITXT_REPO_LLM ?? '0').toLowerCase();
  return !['0', 'false', 'off', 'no'].includes(raw);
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
  const callSites = await collectCallSiteFacts(repo, det).catch(() => []);
  const surface = await collectSurfaceFacts(repo, det).catch(() => null);

  // facts for the OFK-style builder
  const extNodes = externals.map((x) => ({ id: x.id, name: x.label, desc: x.type }));
  const linkFacts = [];
  for (const c of callSites) linkFacts.push({ from: c.from, to: c.target, kind: c.kind === 'http' ? 'call' : 'data', label: c.label, evidence: [{ file: c.from, line: 0, text: c.label }] });
  const locOf = new Map();
  for (const f of repo.files) {
    try { locOf.set(f, readSourceFileSync(repo, f)?.split('\n').length ?? 0); } catch { locOf.set(f, 0); }
  }
  const facts = {
    files: [...new Set([...det.internal.map((i) => i.from), ...det.internal.map((i) => i.to)])].map((p) => ({ path: p, loc: locOf.get(p) ?? 0 })),
    imports: det.internal.map((i) => ({ from: i.from, to: i.to, line: 0, text: '', kind: i.kind })),
    links: linkFacts,
    externals: extNodes,
    source: { repo: repoRef, head: repo.head },
  };
  const model = buildMap(facts);
  onProgress('map', { nodes: Object.keys(model.nodes).length, links: model.links.length });

  const structured = compileStructuredReport(model, { maxBlocks: options.maxBlocks ?? 12 });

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
