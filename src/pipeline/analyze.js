/**
 * analyze.js — blocks-first orchestrator for architxt-repo.
 *
 * DETERMINISTIC (pure function of repo HEAD, no LLM):
 *   repo-read -> import/env facts (deterministic.js) -> surface routes/hosts
 *   (surface.js) -> deploy manifests (manifests.js) -> detectBlocks (blocks.js)
 *   -> deriveEdges (edges.js) -> table report (report.js)
 *
 * OPTIONAL LLM (off unless explain=true or ARCHITXT_REPO_LLM=1):
 *   one explanation paragraph. Never decides structure.
 *
 * HTTP contract unchanged: { structured, surface, explanation, stats }.
 */

import fs from 'node:fs';
import path from 'node:path';
import { resolveRepository, readSourceFile } from './repo-read.js';
import { collectDeterministicFacts, collectEnvKeys, extractImportFacts } from './deterministic.js';
import { collectSurfaceFacts } from './surface.js';
import { scanDeployManifests, findManifestFiles } from './manifests.js';
import { manifestForDir } from './tech.js';
import { detectBlocks, normalizeKinds, filterOrphanEdges, buildPackageIndex, buildHostIndex, resolveBlockId, extractSchemes } from './blocks.js';
import { deriveEdges } from './edges.js';
import { compileStructuredReport } from './report.js';

export function llmEnabled(requested) {
  if (typeof requested === 'boolean') return requested;
  const raw = String(process.env.ARCHITXT_REPO_LLM ?? '0').toLowerCase();
  return !['0', 'false', 'off', 'no'].includes(raw);
}

const SRC_ROUTE_RE = /\.(mjs|cjs|js|ts|tsx|jsx|py)$/i;

/** Same workspace-unit discovery as before: workspaces globs + top-level dirs. */
export async function workspaceUnits(repo) {
  let globs = [];
  try {
    const rootPkg = JSON.parse(fs.readFileSync(path.join(repo.path, 'package.json'), 'utf8'));
    const w = rootPkg.workspaces;
    globs = Array.isArray(w) ? w : (w?.packages ?? []);
  } catch { /* not a workspace root */ }
  const units = new Map();
  const expand = (g) => {
    if (!g.includes('*')) return fs.existsSync(path.join(repo.path, g)) ? [g] : [];
    const base = g.split('*')[0].replace(/\/$/, '');
    try {
      return fs.readdirSync(path.join(repo.path, base || '.')).filter((d) => !d.startsWith('.')).map((d) => `${base}/${d}`.replace(/^\//, ''));
    } catch { return []; }
  };
  for (const g of globs.flatMap(expand)) {
    const m = await manifestForDir(repo.path, g).catch(() => null);
    if (m) units.set(g, m);
  }
  const globBases = new Set(globs.filter((g) => g.includes('*')).map((g) => g.split('*')[0].replace(/\/$/, '')));
  // Only directories that contain source or a manifest become components —
  // root-level files (LICENSE, Dockerfile, …) are not components.
  const SRC_UNIT_RE = /\.(mjs|cjs|js|ts|tsx|jsx|py|go|rs|java|cs|rb|php|swift|kt|scala|json|toml|mod|lock)$/i;
  const topDirs = [...new Set(repo.files.map((f) => f.split('/')[0]).filter((s) => s && !s.includes('.') && !globBases.has(s)))];
  for (const d of topDirs) {
    const hasUnitContent = repo.files.some((f) => f.startsWith(d + '/') && SRC_UNIT_RE.test(f));
    if (!hasUnitContent) continue;
    if (!units.has(d)) units.set(d, await manifestForDir(repo.path, d).catch(() => null));
  }
  return [...units.entries()].map(([dir, manifest]) => ({ dir, manifest }));
}

/** Longest workspace-unit dir that contains the file. */
function makeComponentOf(units) {
  const dirs = units.map((u) => u.dir).sort((a, b) => b.length - a.length);
  return (file) => {
    for (const d of dirs) if (file === d || file.startsWith(d + '/')) return d;
    return null; // files outside any known unit contribute no component
  };
}

/** Parse compose files into container blocks (only under top-level `services:`). */
function parseContainers(repo, manifestFiles) {
  const out = [];
  const readSync = (f) => { try { return fs.readFileSync(path.join(repo.path, f), 'utf8'); } catch { return null; } };
  for (const f of manifestFiles) {
    const text = readSync(f);
    if (!text || !/docker-compose/i.test(f)) continue;
    // isolate the top-level services: block (2-space keys) from any following
    // top-level key (volumes:, networks:, …) which must not be read as services
    const svcMatch = text.match(/^services:\s*$/m);
    if (!svcMatch) continue;
    const svcBlock = text.slice(svcMatch.index + svcMatch[0].length).split(/^[^\s#]/m)[0];
    const svcRe = /^ {2}([A-Za-z0-9_.-]+):\s*$/gm;
    let m;
    while ((m = svcRe.exec(svcBlock))) {
      const rest = svcBlock.slice(m.index + m[0].length, m.index + m[0].length + 2000);
      const img = rest.match(/^ {4}image:\s*['"]?([^'"\s]+)/m);
      const name = m[1];
      const imgEntry = img ? img[1].toLowerCase() : null;
      const ports = [...rest.matchAll(/"?(\d{2,5})\s*:\s*\d{2,5}"?/g)].map((p) => Number(p[1]));
      // vendor labels from the image repo name when the service name is generic
      const vendorFromImage = imgEntry ? (imgEntry.includes('gotenberg') ? 'Gotenberg' : imgEntry.includes('docling') ? 'Docling' : imgEntry.split('/').pop().replace(/:.*$/, '')) : null;
      const label = imgEntry && /^(gotenberg|docling|hindsight|architxt(-repo)?|postgres|redis|mongo)$/.test(vendorFromImage) && name !== vendorFromImage ? `${name} (${vendorFromImage})` : name;
      out.push({ name: label, image: img ? img[1] : null, ports, source: f });
    }
  }
  return out;
}

export async function analyzeRepository(repoRef, options = {}, onProgress = () => {}) {
  const t0 = Date.now();
  onProgress('resolve-repo', { repo: repoRef });
  const repo = await resolveRepository(repoRef);
  onProgress('repo-resolved', { path: repo.path, head: repo.head, files: repo.files.length });

  const units = await workspaceUnits(repo);
  const componentOf = makeComponentOf(units);

  // 1. import + env facts
  const det = await collectDeterministicFacts(repo, { maxFiles: options.maxFiles ?? 100000 });
  const envKeys = await collectEnvKeys(repo).catch(() => []);
  onProgress('facts', { external: det.external.length, scanned: det.scannedFiles, envKeys: envKeys.length });

  // node builtins + ts path aliases are not externals
  const BUILTIN_MODS = new Set((await import('node:module')).builtinModules);
  const isBuiltin = (p) => /^node:/.test(p) || BUILTIN_MODS.has(p) || /^@\//.test(p);
  const externalImports = det.external.filter((e) => !isBuiltin(e.package));

  // 2. surface: routes + consumed hosts
  const surface = await collectSurfaceFacts(repo, det).catch(() => null);

  // 3. deploy manifests → ports + container blocks
  const manifests = await scanDeployManifests(repo).catch(() => ({ files: [], exposedPorts: [] }));
  const containers = parseContainers(repo, findManifestFiles(repo.files).filter((f) => !/node_modules|tests\/e2e/i.test(f)));
  onProgress('manifests', { files: manifests.files.length, containers: containers.length, ports: manifests.exposedPorts.length });

  // 4. connection-string schemes from .env* / compose / config files
  const schemeText = [];
  for (const f of repo.files.filter((f) => /\.ya?ml$/i.test(f) && !/(^|\/)node_modules\//.test(f)).slice(0, 30)) {
    const c = await readSourceFile(repo, f).catch(() => null);
    if (c) schemeText.push(c.slice(0, 16384));
  }
  const schemes = [...new Set(schemeText.flatMap(extractSchemes))];

  // 5. routes per part: scan each framework part's files for route registrations
  const frameworks = units.map((u) => ({ part: u.dir, tech: u.manifest?.tech ?? null }));
  const routesByPart = new Map();
  const WEB_TECH_RE = /express|fastify|koa|hono|nestjs|next|fastapi|django|flask|starlette|gin|echo|fiber|spring|asp\.net/i;
  for (const f of frameworks) {
    if (!f.tech || !WEB_TECH_RE.test(f.tech)) continue;
    let n = 0;
    for (const file of repo.files.filter((x) => x.startsWith(f.part + '/') && SRC_ROUTE_RE.test(x)).slice(0, 400)) {
      const c = await readSourceFile(repo, file).catch(() => null);
      if (!c) continue;
      const { extractRoutes } = await import('./surface.js');
      n += extractRoutes(c).length;
    }
    if (n > 0) routesByPart.set(f.part, n);
  }

  // 6. detect blocks (workspace parts are blocks too — kind 'part')
  const SRC_ALL_RE = /\.(mjs|cjs|js|ts|tsx|jsx|py|go|rs|java|cs|rb|php|swift|kt|scala)$/i;
  const componentStats = units.map((u) => {
    const files = repo.files.filter((f) => f === u.dir || f.startsWith(u.dir + '/'));
    const src = files.filter((f) => SRC_ALL_RE.test(f));
    let loc = 0;
    for (const f of src.slice(0, 2000)) {
      try { loc += fs.readFileSync(path.join(repo.path, f), 'utf8').split('\n').length; } catch { /* skip */ }
    }
    return { dir: u.dir, name: u.manifest?.name ?? null, tech: u.manifest?.tech ?? null, files: src.length, loc };
  });
  const pkgIndex = buildPackageIndex();
  const hostIndex = buildHostIndex();
  let blocks = detectBlocks({
    externalImports,
    envKeys,
    schemes,
    urls: surface?.consumedCode?.map((c) => ({ host: c.target, evidencePath: c.evidencePath })) ?? [],
    containers,
    frameworks,
    routesByPart,
    componentOf,
    listenFiles: [],
    componentStats,
  });
  blocks = normalizeKinds(blocks, envKeys);
  onProgress('blocks', { blocks: blocks.length });

  // 7. edges
  const packageToBlock = new Map();
  for (const e of externalImports) {
    const id = resolveBlockId(e.package, blocks, pkgIndex, hostIndex);
    if (id) packageToBlock.set(e.package, id);
  }
  const hostToBlock = new Map();
  for (const c of surface?.consumedCode ?? []) {
    const id = resolveBlockId(c.target, blocks, pkgIndex, hostIndex);
    if (id) hostToBlock.set(c.target.toLowerCase(), id);
  }
  const urls = (surface?.consumedCode ?? []).map((c) => ({ host: c.target, evidencePath: c.evidencePath }));
  const edges = filterOrphanEdges(deriveEdges(blocks, { externalImports, urls, routesByPart, componentOf, packageToBlock, hostToBlock }), blocks);
  onProgress('edges', { edges: edges.length });

  // Consumed surface keeps only hosts that did NOT resolve to an identified
  // external-service block — identified vendors live in Blocks/Relationships
  // now, so listing them here too would double-report them.
  const consumedHosts = (surface?.consumedCode ?? []).filter((c) => !hostToBlock.has(String(c.target).toLowerCase()));

  // 8. report
  const structured = compileStructuredReport({
    blocks,
    edges,
    stats: { files: repo.files.length, ms: Date.now() - t0, head: repo.head },
  });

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
    surface: surface ? { routes: (surface.exposed ?? []).map((e) => e.detail), consumedHosts } : null,
    blocks,
    edges,
    explanation,
    stats: { files: repo.files.length, imports: det.external.length, blocks: blocks.length, edges: edges.length, ms: Date.now() - t0, head: repo.head },
  };
}
