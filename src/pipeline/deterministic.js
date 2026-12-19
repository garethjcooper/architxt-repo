/**
 * Deterministic import/export pre-pass.
 *
 * Pattern borrowed from graphify's AST extraction (EXTRACTED edges), but
 * implemented as a zero-dep regex scan so gds keeps its zero-dependency
 * constraint. Scans the head of each source file for static/dynamic
 * import/export/require statements and resolves relative specifiers
 * against the repo file list. Bare specifiers are reported as external
 * packages.
 *
 * The output is injected into the planner prompts as verified facts
 * (see prompts.js DETERMINISTIC_PREPASS_RULE) so the LLM plans on top of
 * them instead of re-deriving them.
 */

import path from 'node:path';
import { readSourceFile } from './repo-read.js';
import { extractImports, extractSymbols } from './scanner.js';

const ESM_RE = /\b(?:import|export)\b[^'";]*?\bfrom\s*['"]([^'"]+)['"]/g;
const SIDE_EFFECT_IMPORT_RE = /\bimport\s*['"]([^'"]+)['"]/g;
const CJS_REQUIRE_RE = /\brequire\(\s*['"]([^'"]+)['"]\s*\)/g;
const DYNAMIC_IMPORT_RE = /\bimport\(\s*['"]([^'"]+)['"]\s*\)/g;
// Python: import x.y / from x.y import z / from . import z
const PY_IMPORT_RE = /^\s*import\s+([A-Za-z_][\w.]*(?:\s*,\s*[A-Za-z_][\w.]*)*)/gm;
const PY_FROM_RE = /^\s*from\s+([.\w]+)\s+import\s+/gm;

const SOURCE_EXT_RE = /\.(mjs|cjs|js|ts|tsx|jsx|py)$/i;
const RESOLVE_EXTS = ['', '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.json', '.py'];
const RESOLVE_INDEX = ['index.js', 'index.mjs', 'index.cjs', 'index.ts', 'index.tsx', 'index.jsx', '__init__.py'];

/** Bare specifier → package name ('@scope/name' or 'name'). */
export function packageNameOf(spec) {
  const parts = spec.split('/');
  return spec.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
}

/** Resolve a relative specifier against the repo file set; null if unresolved or external. */
export function resolveSpecifier(fromPath, spec, fileSet) {
  if (!spec.startsWith('.')) return null;
  const base = path.posix.normalize(path.posix.join(path.posix.dirname(fromPath), spec));
  for (const ext of RESOLVE_EXTS) if (fileSet.has(base + ext)) return base + ext;
  for (const idx of RESOLVE_INDEX) {
    const p = path.posix.join(base, idx);
    if (fileSet.has(p)) return p;
  }
  return null;
}

/** Resolve a Python module path (dots -> slashes) against the repo file set; null if external. */
// Cache: fileSet -> Map(tail suffix -> full path), built lazily on first absolute lookup.
// Lets absolute imports like `hindsight_api.config` resolve in monorepos where the
// package is not at the repo root (e.g. hindsight-api-slim/hindsight_api/config.py).
const pyTailIndex = new WeakMap();
function tailLookup(fileSet, parts) {
  let idx = pyTailIndex.get(fileSet);
  if (!idx) {
    idx = new Map();
    for (const f of fileSet) {
      if (!f.endsWith('.py')) continue;
      // index every suffix of the path WITHOUT the .py extension:
      // 'a/b/c.py' -> keys 'a/b/c', 'b/c', 'c' (module-path form)
      const noExt = f.slice(0, -3);
      const segs = noExt.split('/');
      for (let i = 0; i < segs.length; i++) {
        const suf = segs.slice(i).join('/');
        if (!idx.has(suf)) idx.set(suf, f);
        if (!idx.has(suf + '/__init__')) idx.set(suf + '/__init__', f);
      }
    }
    pyTailIndex.set(fileSet, idx);
  }
  const tail = parts.join('/');
  return idx.get(tail) || idx.get(tail + '/__init__') || null;
}

/**
 * Generic package-style specifier resolution for non-relative imports in
 * package-based languages (Java, C#, Kotlin, Go, Rust, Scala, Swift…):
 *   "com.acme.db.Repository"  -> tries tail suffixes "com/acme/db/Repository",
 *                                "acme/db/Repository", "db/Repository", "Repository"
 *                                against source files (Repository.java, Repository.cs, …)
 *                                plus folder forms (Repository/mod.rs, …).
 * Returns the matched file path, or null (external package / not in repo).
 */
const dottedTailIndex = new WeakMap();
const SOURCE_EXTS_FOR_DOTTED = ['.java', '.cs', '.kt', '.kts', '.scala', '.swift', '.go', '.rs', '.php', '.rb', '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.py'];
function dottedTailLookup(fileSet, segs) {
  let idx = dottedTailIndex.get(fileSet);
  if (!idx) {
    idx = new Map();
    for (const f of fileSet) {
      const ext = path.posix.extname(f);
      if (!SOURCE_EXTS_FOR_DOTTED.includes(ext)) continue;
      const noExt = f.slice(0, -ext.length);
      const parts = noExt.split('/');
      for (let i = 0; i < parts.length; i++) {
        const suf = parts.slice(i).join('/');
        if (!idx.has(suf)) idx.set(suf, f);
      }
    }
    dottedTailIndex.set(fileSet, idx);
  }
  for (let n = segs.length; n >= 1; n--) {
    const tail = segs.slice(segs.length - n).join('/');
    const hit = idx.get(tail);
    if (hit) return hit;
  }
  return null;
}

export function resolveDottedSpec(fromPath, spec, fileSet) {
  if (!spec || spec.startsWith('.') || spec.startsWith('/')) return null;
  // strip wildcard / static markers and trailing members
  let s = spec.replace(/\.\*\s*$/, '').replace(/^static\s+/, '');
  // rust paths use :: separators
  s = s.replace(/::/g, '.');
  // rust crate-relative: crate::foo::bar -> foo.bar ; self::/super:: -> relative, skip here
  if (/^(crate|self|super)\./.test(s)) {
    if (s.startsWith('crate.')) s = s.slice(6);
    else return null;
  }
  const segs = s.split('.').map((x) => x.trim()).filter(Boolean);
  if (!segs.length) return null;
  // candidate full paths: dotted -> slashes, progressively shorter tails
  const full = segs.join('/');
  const candidates = [full];
  // namespace-style: last segment may name a file inside the namespace folder
  if (segs.length > 1) candidates.push(segs.slice(0, -1).join('/') + '/' + segs[segs.length - 1]);
  for (let n = segs.length - 1; n >= 1; n--) candidates.push(segs.slice(segs.length - n).join('/'));
  for (const base of candidates) {
    for (const ext of SOURCE_EXTS_FOR_DOTTED) if (fileSet.has(base + ext)) return base + ext;
    for (const idxFile of ['/mod.rs', '/__init__.py', '/index.ts', '/index.js', '/index.tsx']) {
      if (fileSet.has(base + idxFile)) return base + idxFile;
    }
  }
  // tail lookup catches monorepo layouts where the package root is nested
  // (e.g. hindsight-api-slim/hindsight_api/... for spec hindsight_api.config)
  const byTail = dottedTailLookup(fileSet, segs.map((x) => x.replace(/[^\w$-]/g, '')));
  if (byTail) return byTail;
  // namespace form: spec names a directory (java package / cs namespace) whose
  // files are the targets — resolve to the folder's hub (index-like file, else
  // alphabetically first) so the edge points at real code
  const dirSegs = segs.map((x) => x.replace(/[^\w$-]/g, ''));
  for (let n = dirSegs.length; n >= 1; n--) {
    const dirTail = dirSegs.slice(dirSegs.length - n).join('/');
    const members = [...fileSet].filter((f) => {
      const noExt = f.slice(0, -path.posix.extname(f).length);
      const parts = noExt.split('/');
      if (parts.length < n + 1) return false;
      return parts.slice(parts.length - n - 1, parts.length - 1).join('/') === dirTail;
    });
    if (members.length) {
      members.sort();
      const hub = members.find((f) => /\/(mod\.rs|__init__\.(py|ts|js)|index\.(ts|tsx|js|jsx|mjs|cjs)|lib\.rs|Program\.cs|__init__)\.?$/.test(f) || /\/(mod|lib)\.rs$/.test(f))
        || members.find((f) => /(^|\/)(Program|Startup|App|Main)\.(cs|java|kt|kt|ts|js)$/.test(f))
        || members[0];
      return hub;
    }
  }
  return null;
}

export function resolvePythonModule(fromPath, mod, fileSet) {
  // Relative: from . import x / from ..pkg import y  -> leading dots count levels up
  let rel = mod;
  let dots = 0;
  while (rel.startsWith('.')) { dots++; rel = rel.slice(1); }
  let baseDir = path.posix.dirname(fromPath);
  for (let i = 1; i < dots; i++) baseDir = path.posix.dirname(baseDir);
  const parts = rel ? rel.split('.') : [];
  // Absolute import: repo root first, then tail-match anywhere in the repo (monorepo packages).
  const candidates = [];
  if (dots > 0) {
    candidates.push(parts.length ? path.posix.join(baseDir, ...parts) : baseDir);
  } else {
    candidates.push(path.posix.join(...parts)); // repo-root absolute
    const tailHit = tailLookup(fileSet, parts);
    if (tailHit) return tailHit;
  }
  for (const base of candidates) {
    for (const ext of ['.py', '/__init__.py']) {
      if (fileSet.has(base + ext)) return base + ext;
    }
  }
  return null;
}

/**
 * Pure core: extract import facts from one file's content.
 * @returns {{internal: Array<{from,to,kind}>, external: Array<{from,package,kind}>}}
 */
export function extractImportFacts(fromPath, content, fileSet) {
  const internal = new Map();
  const external = new Map();
  const specs = new Map(); // spec -> kind (first match wins)
  const patterns = [
    [ESM_RE, (m) => (m[0].startsWith('export') ? 're-export' : 'import')],
    [SIDE_EFFECT_IMPORT_RE, () => 'import'],
    [CJS_REQUIRE_RE, () => 'require'],
    [DYNAMIC_IMPORT_RE, () => 'dynamic-import'],
  ];
  for (const [re, kindOf] of patterns) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(content))) {
      if (!specs.has(m[1])) specs.set(m[1], kindOf(m));
    }
  }
  // Python imports (only in .py files)
  if (/\.py$/i.test(fromPath)) {
    for (const re of [PY_IMPORT_RE, PY_FROM_RE]) {
      re.lastIndex = 0;
      let m;
      while ((m = re.exec(content))) {
        // PY_IMPORT_RE may capture a comma list — split it
        for (const spec of m[1].split(',')) {
          const s = spec.trim();
          if (s && !specs.has(s)) specs.set(s, 'py-import');
        }
      }
    }
  }
  for (const [spec, kind] of specs) {
    let resolved = resolveSpecifier(fromPath, spec, fileSet);
    if (!resolved && /\.py$/i.test(fromPath)) resolved = resolvePythonModule(fromPath, spec, fileSet);
    if (!resolved && !spec.startsWith('.')) resolved = resolveDottedSpec(fromPath, spec, fileSet);
    if (resolved && resolved !== fromPath) {
      const key = `${fromPath} -> ${resolved}`;
      if (!internal.has(key)) internal.set(key, { from: fromPath, to: resolved, kind });
    } else if (!spec.startsWith('.')) {
      const pkg = packageNameOf(spec);
      const key = `${fromPath} -> ${pkg}`;
      if (!external.has(key)) external.set(key, { from: fromPath, package: pkg, kind });
    }
    // unresolved relative specifiers (e.g. outside the tracked file list) are skipped
  }
  return { internal: [...internal.values()], external: [...external.values()] };
}

/**
 * Scan the repo's source files (bounded: maxFiles + headBytes per file) and
 * collect deterministic import facts.
 */
export async function collectDeterministicFacts(repo, opts = {}) {
  const maxFiles = opts.maxFiles ?? 2000;
  const headBytes = opts.headBytes ?? 8192;
  const fileSet = new Set(repo.files);
  const sourceFiles = repo.files.filter((f) => SOURCE_EXT_RE.test(f) || /\.(go|rs|java|c|h|cpp|hpp|cs|rb|php|swift|kt|scala|sh)$/i.test(f)).slice(0, maxFiles);
  const internal = new Map();
  const external = new Map();
  for (const f of sourceFiles) {
    const content = await readSourceFile(repo, f);
    if (content == null) continue;
    const facts = await extractImports(f, content.slice(0, headBytes), fileSet, (fp, spec, set) => {
      let r = resolveSpecifier(fp, spec, set);
      if (!r && /\.py$/i.test(fp)) r = resolvePythonModule(fp, spec, set);
      return r;
    });
    for (const x of facts.internal) internal.set(`${x.from} -> ${x.to}`, x);
    for (const x of facts.external) external.set(`${x.from} -> ${x.package}`, x);
  }
  return {
    internal: [...internal.values()],
    external: [...external.values()],
    scannedFiles: sourceFiles.length,
  };
}

const MAX_FACT_LINES = Number(process.env.GITDIAGRAM_SERVE_MAX_FACT_LINES || 400);

/** Render facts as a prompt block. */
export function formatDeterministicFacts(facts, maxLines = MAX_FACT_LINES) {
  const lines = [
    'DETERMINISTIC IMPORTS (pre-computed by the tool via regex scan of import/export/require statements — verified facts, not model output):',
  ];
  const shown = facts.internal.slice(0, maxLines);
  for (const f of shown) {
    const verb = f.kind === 're-export' ? 're-exports' : f.kind === 'require' ? 'requires' : 'imports';
    lines.push(`- ${f.from} ${verb} ${f.to}${f.kind === 'dynamic-import' ? ' (dynamic)' : ''}`);
  }
  if (facts.internal.length > shown.length) {
    lines.push(`- … ${facts.internal.length - shown.length} more internal import edges omitted`);
  }
  const pkgs = [...new Set(facts.external.map((e) => e.package))].sort();
  // Cap the package list too — 2000+ packages on a 5K-file repo blow the context.
  const MAX_PKGS_SHOWN = Number(process.env.GITDIAGRAM_SERVE_MAX_FACT_PACKAGES || 120);
  const shownPkgs = pkgs.slice(0, MAX_PKGS_SHOWN);
  lines.push(`External packages imported (${pkgs.length}): ${shownPkgs.join(', ')}${pkgs.length > shownPkgs.length ? `, … ${pkgs.length - shownPkgs.length} more` : ''}`);
  return lines.join('\n');
}

/**
 * Zero-dep exported-symbol scan (archify-style anchoring input): a node label
 * backed by a real exported symbol (or its file name) is stable across runs,
 * unlike free LLM naming. Covers ESM named/default exports, export lists,
 * TS interface/type/enum, and CommonJS assignments.
 */
const EXPORT_DECL_RE = /\bexport\s+(?:default\s+)?(?:async\s+)?(?:function\s*\*?\s*|class\s+|const\s+|let\s+|var\s+|interface\s+|type\s+|enum\s+)([A-Za-z_$][\w$]*)/g;
const EXPORT_LIST_RE = /\bexport\s*\{([^}]*)\}(?:\s*from\s*['"][^'"]+['"])?/g;
const CJS_NAMED_RE = /\bexports\.([A-Za-z_$][\w$]*)\s*=/g;
const CJS_ASSIGN_RE = /\bmodule\.exports\s*=\s*([A-Za-z_$][\w$]*)\s*(?:;|$)/gm;
// Python: def foo(...) / class Bar / async def baz
const PY_DEF_RE = /^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/gm;
const PY_CLASS_RE = /^\s*class\s+([A-Za-z_]\w*)/gm;
// Python top-level assignments (module-level constants/vars act as exports)
const PY_ASSIGN_RE = /^([A-Z][A-Z0-9_]{2,})\s*[:=]/gm;

const MAX_SYMBOLS_PER_FILE = 12;

/** Extract exported symbol names from one file's content (pure, deduped, capped). */
export function extractSymbolFacts(fromPath, content) {
  const names = new Set();
  const add = (n) => { if (n && names.size < MAX_SYMBOLS_PER_FILE) names.add(n); };
  let m;
  EXPORT_DECL_RE.lastIndex = 0;
  while ((m = EXPORT_DECL_RE.exec(content))) add(m[1]);
  EXPORT_LIST_RE.lastIndex = 0;
  while ((m = EXPORT_LIST_RE.exec(content))) {
    for (const part of m[1].split(',')) {
      const as = part.trim().match(/\bas\s+([A-Za-z_$][\w$]*)$/);
      const bare = part.trim().match(/^([A-Za-z_$][\w$]*)$/);
      add(as ? as[1] : bare ? bare[1] : null);
    }
  }
  CJS_NAMED_RE.lastIndex = 0;
  while ((m = CJS_NAMED_RE.exec(content))) add(m[1]);
  CJS_ASSIGN_RE.lastIndex = 0;
  while ((m = CJS_ASSIGN_RE.exec(content))) add(m[1]);
  // Python defs/classes/constants (only in .py files)
  if (/\.py$/i.test(fromPath)) {
    for (const re of [PY_DEF_RE, PY_CLASS_RE, PY_ASSIGN_RE]) {
      re.lastIndex = 0;
      while ((m = re.exec(content))) add(m[1]);
    }
  }
  return [...names];
}

/**
 * Scan the repo's source files for exported symbols.
 *
 * Symbol facts are purely a function of the repo tree at HEAD, so they are
 * cached in-process keyed by "<path>@<head>" — repeat analyses of the same
 * commit skip all file reads. Cache can be disabled with
 * GITDIAGRAM_SERVE_SYMBOL_CACHE=0/false/off/no (default on).
 *
 * @returns {{byPath: Map<string, string[]>, scannedFiles: number, cache: 'hit'|'miss'}}
 */
const symbolCache = new Map();

export function resolveSymbolCacheEnabled(requested) {
  if (typeof requested === 'boolean') return requested;
  const raw = String(process.env.GITDIAGRAM_SERVE_SYMBOL_CACHE ?? '1').toLowerCase();
  return !['0', 'false', 'off', 'no'].includes(raw);
}

export function symbolCacheSize() {
  return symbolCache.size;
}

export function clearSymbolCache() {
  const n = symbolCache.size;
  symbolCache.clear();
  return n;
}

export async function collectSymbolFacts(repo, opts = {}) {
  const cacheKey = repo?.path && repo?.head ? `${repo.path}@${repo.head}` : null;
  if (cacheKey && resolveSymbolCacheEnabled(opts.cache)) {
    const hit = symbolCache.get(cacheKey);
    if (hit) return { ...hit, cache: 'hit' };
  }
  const maxFiles = opts.maxFiles ?? 2000;
  const symbolBytes = opts.symbolBytes ?? 65536;
  const byPath = new Map();
  const files = repo.files.filter((f) => SOURCE_EXT_RE.test(f) || /\.(go|rs|java|c|h|cpp|hpp|cs|rb|php|swift|kt|scala|sh)$/i.test(f)).slice(0, maxFiles);
  for (const f of files) {
    const content = await readSourceFile(repo, f);
    if (content == null) continue;
    const symbols = await extractSymbols(f, content.slice(0, symbolBytes));
    if (symbols.length) byPath.set(f, symbols);
  }
  const result = { byPath, scannedFiles: files.length, cache: 'miss' };
  if (cacheKey && resolveSymbolCacheEnabled(opts.cache)) symbolCache.set(cacheKey, { byPath, scannedFiles: files.length });
  return result;
}

const MAX_SYMBOL_LINES = Number(process.env.GITDIAGRAM_SERVE_MAX_SYMBOL_LINES || 300);

/** Render symbol facts as a prompt block. */
export function formatSymbolIndex(facts, maxLines = MAX_SYMBOL_LINES) {
  const entries = [...facts.byPath.entries()];
  const lines = [
    'SYMBOL INDEX (pre-computed by the tool via regex scan of export statements — verified facts, not model output):',
  ];
  const shown = entries.slice(0, maxLines);
  for (const [path, symbols] of shown) {
    lines.push(`- ${path}: ${symbols.join(', ')}`);
  }
  if (entries.length > shown.length) {
    lines.push(`- … ${entries.length - shown.length} more files omitted`);
  }
  return lines.join('\n');
}

const ENV_KEY_RE = /\b(?:process\.env\.|os\.environ\[|getenv\(|getEnv\()\s*['"]?([A-Z][A-Z0-9_]*(?:URL|URI|HOST|ENDPOINT|PORT|BASE_URL|API_KEY|TOKEN|ADDR|DSN)[A-Z0-9_]*)['"]?/g;
const ENV_DECL_RE = /^\s*([A-Z][A-Z0-9_]*(?:URL|URI|HOST|ENDPOINT|PORT|BASE_URL|DSN)[A-Z0-9_]*)\s*[=:]/gm;

/**
 * Deterministic env/config-key scan: find env var names that look like
 * external-service coordinates (URLs, hosts, endpoints). These are the keys
 * the LLM should reference for consumed items marked via "env-config".
 */
export function extractEnvKeys(content) {
  const keys = new Set();
  for (const re of [ENV_KEY_RE, ENV_DECL_RE]) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(content))) keys.add(m[1]);
  }
  return [...keys];
}

export async function collectEnvKeys(repo, opts = {}) {
  const refs = await collectEnvKeyRefs(repo, opts);
  return [...new Set(refs.map((r) => r.key))].sort();
}

/**
 * Per-file env-key references: which files mention which service-coordinate
 * env keys. Used to attach env-derived external nodes to the components that
 * reference them (component -> external edges), not just list the keys.
 * @returns {Promise<Array<{key: string, from: string}>>}
 */
export async function collectEnvKeyRefs(repo, opts = {}) {
  const maxFiles = opts.maxFiles ?? 500;
  const headBytes = opts.headBytes ?? 8192;
  const refs = new Map();
  for (const f of repo.files.filter((f) => SOURCE_EXT_RE.test(f) || /\.(env|toml|ini|yaml|yml|json)$/i.test(f)).slice(0, maxFiles)) {
    const content = await readSourceFile(repo, f);
    if (content == null) continue;
    for (const k of extractEnvKeys(content.slice(0, headBytes))) {
      const key = `${k}|${f}`;
      if (!refs.has(key)) refs.set(key, { key: k, from: f });
    }
  }
  return [...refs.values()].sort((a, b) => a.key.localeCompare(b.key) || a.from.localeCompare(b.from));
}

export function formatEnvKeys(keys) {
  if (!keys.length) return '';
  return `ENV/CONFIG KEYS that look like external-service coordinates (pre-computed by the tool): ${keys.join(', ')}`;
}
