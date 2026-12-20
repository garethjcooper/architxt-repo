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
import { techForDir, manifestForDir } from './tech.js';

export function llmEnabled(requested) {
  if (typeof requested === 'boolean') return requested;
  const raw = String(process.env.ARCHITXT_REPO_LLM ?? '0').toLowerCase();
  return !['0', 'false', 'off', 'no'].includes(raw);
}

/** Manifest-derived info per top-level part dir: display name + tech label. */
async function techMap(repo) {
  const out = {};
  for (const unit of await workspaceUnits(repo)) out[unit.dir] = unit.manifest;
  return out;
}

/**
 * OFK-style unit discovery: enumerate workspace packages from the root
 * package.json `workspaces` globs (e.g. ["packages/*", "server", "ui"]).
 * Each workspace package becomes its own top-level unit addressed by its
 * real dir (packages/aql, server, ui); non-workspace top-level dirs still
 * appear as units. Returns [{ dir, manifest: {name, rawName, tech} }].
 */
export async function workspaceUnits(repo) {
  const rootPkgText = await (async () => {
    try { return (await import('node:fs')).readFileSync((await import('node:path')).join(repo.path, 'package.json'), 'utf8'); }
    catch { return null; }
  })();
  let globs = [];
  if (rootPkgText) {
    try {
      const w = JSON.parse(rootPkgText).workspaces;
      globs = Array.isArray(w) ? w : (w?.packages ?? []);
    } catch { /* not a workspace root */ }
  }
  const fs = await import('node:fs');
  const path = await import('node:path');
  const units = new Map(); // dir -> manifest
  const expand = (g) => {
    if (!g.includes('*')) { if (fs.existsSync(path.join(repo.path, g))) return [g]; return []; }
    const base = g.split('*')[0].replace(/\/$/, '');
    try {
      return fs.readdirSync(path.join(repo.path, base || '.')).filter((d) => !d.startsWith('.')).map((d) => `${base}/${d}`.replace(/^\//, ''));
    } catch { return []; }
  };
  for (const g of globs.flatMap(expand)) {
    const m = await manifestForDir(repo.path, g).catch(() => null);
    if (m) units.set(g, m);
  }
  // any remaining top-level dirs that aren't workspace units
  for (const d of [...new Set(repo.files.map((f) => f.split('/')[0]).filter((s) => s && !s.includes('.')))]) {
    if (!units.has(d)) units.set(d, await manifestForDir(repo.path, d).catch(() => null));
  }
  return [...units.entries()].map(([dir, manifest]) => ({ dir, manifest }));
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
  // node builtins are not architecture externals — drop them (both `node:fs`
  // and bare `fs` forms), and so are tsconfig path aliases like `@/…`
  const BUILTIN_MODS = new Set((await import('node:module')).builtinModules);
  const BUILTIN = (label) => /^node:/.test(label) || BUILTIN_MODS.has(label) || /^@\//.test(label);
  const filteredExternals = externals.filter((x) => !BUILTIN(x.label));
  const callSites = await collectCallSiteFacts(repo, det).catch(() => []);
  const surface = await collectSurfaceFacts(repo, det).catch(() => null);

  // facts for the OFK-style builder
  const extNodes = filteredExternals.map((x) => ({ id: x.id, name: x.label, desc: x.type }));
  // OFK-style: per-external-package edges from the importing top-level dir to the
  // external node, so overview shows part -> Outside services arrows.
  const labelByPkg = new Map(filteredExternals.map((x) => [x.label, x.id]));
  const wu = await workspaceUnits(repo);
  const unitDirOf = (f) => {
    let best = f.split('/')[0];
    for (const u of wu) if (f === u.dir || f.startsWith(u.dir + '/')) { if (u.dir.length > best.length || !f.startsWith(best + '/')) best = u.dir; }
    return best;
  };
  const pkgUse = new Map();
  for (const e of det.external) {
    const extId = labelByPkg.get(e.package);
    if (!extId) continue; // internal module or node builtin
    const t = unitDirOf(e.from);
    if (!pkgUse.has(extId)) pkgUse.set(extId, new Map());
    const m = pkgUse.get(extId);
    m.set(t, (m.get(t) ?? 0) + 1);
  }
  // Map workspace-internal packages (@architxt/aql) to the collapsed folder node
  // that stands for their code (packages/aql/src), so overview draws
  // server/ -> aql arrows via representative() instead of vanishing.
  const internalByPkg = new Map();
  for (const p of det.external.map((e) => e.package)) {
    const head = p.startsWith('@') ? p.split('/')[1] : p.split('/')[0];
    if (!internalModules.has(head)) continue;
    const unit = wu.find((u) => (u.manifest?.rawName ?? u.manifest?.name) === head || u.dir === `packages/${head}` || u.dir.endsWith(`/${head}`));
    internalByPkg.set(p, unit ? `${unit.dir}/src` : `packages/${head}/src`);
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
    units: wu.map((u) => ({ dir: u.dir, name: u.manifest?.name ?? null, tech: u.manifest?.tech ?? null })),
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
    surface: surface ? { routes: (surface.exposed ?? []).map((e) => e.detail), consumedHosts: surface.consumedCode ?? [] } : null,
    explanation,
    stats: { ...model.stats, ms: Date.now() - t0, head: repo.head },
  };
}
