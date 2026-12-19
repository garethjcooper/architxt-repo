/**
 * Scanner facade — one entry point for all fact extraction.
 *
 * Strategy: tree-sitter AST when the grammar is available
 * (GITDIAGRAM_SERVE_TS_PARSER=1, default), regex otherwise.
 * Falls back per-file: if the AST path returns null (unsupported
 * language, grammar missing, parse error), the regex path runs.
 *
 * Output schema is identical for both engines:
 *   extractImports(fromPath, content, fileSet, resolveFn)
 *     -> { internal: [{from,to,kind}], external: [{from,package,kind}] }
 *   extractSymbols(fromPath, content) -> string[]
 *   extractRoutes(content)             -> string[]
 */

import { extractImportFacts as regexImports, extractSymbolFacts as regexSymbols, packageNameOf, resolveDottedSpec } from './deterministic.js';
import { extractRoutes as regexRoutes } from './surface.js';
import * as ts from './ts-scanner.js';

export function resolveTsParserEnabled(requested) {
  if (typeof requested === 'boolean') return requested;
  const raw = String(process.env.GITDIAGRAM_SERVE_TS_PARSER ?? '1').toLowerCase();
  return !['0', 'false', 'off', 'no'].includes(raw);
}

/**
 * Resolve a raw import spec to an internal file or external package.
 * Prefers the TS module resolver (handles python dot-paths), falls back
 * to the JS-specifier resolver passed in by the caller.
 */
function resolveSpec(fromPath, spec, fileSet, resolveFn, raw, isFrom) {
  // Python import_from: module is dotted, possibly relative (leading dots)
  if (raw && /\.py$/i.test(fromPath)) {
    const mod = raw;
    let dots = 0;
    let rest = mod;
    while (rest.startsWith('.')) { dots++; rest = rest.slice(1); }
    const baseDir = path.posix.dirname(fromPath);
    let dir = baseDir;
    for (let i = 1; i < dots; i++) dir = path.posix.dirname(dir);
    const parts = rest ? rest.split('.') : [];
    const candidates = [];
    if (dots > 0) {
      candidates.push(parts.length ? path.posix.join(dir, ...parts) : dir);
    } else {
      candidates.push(path.posix.join(...parts));
      // also try relative to the file's own dir (some repos use implicit relative)
      if (parts.length) candidates.push(path.posix.join(baseDir, ...parts));
    }
    for (const base of candidates) {
      for (const ext of ['.py', '/__init__.py']) if (fileSet.has(base + ext)) return base + ext;
    }
    return null; // external
  }
  if (resolveFn) {
    const r = resolveFn(fromPath, spec, fileSet);
    if (r) return r;
  }
  // package-style specifiers (java com.acme.Foo, cs Acme.Core, go path, rust crate::x)
  if (!spec.startsWith('.') && !raw) return resolveDottedSpec(fromPath, spec, fileSet);
  return null;
}

export async function extractImports(fromPath, content, fileSet, resolveFn) {
  if (resolveTsParserEnabled()) {
    try {
      const specs = await ts.parseImports(fromPath, content);
      if (specs) {
        const internal = [];
        const external = [];
        const seen = new Set();
        for (const { spec, kind, raw, isFrom } of specs) {
          if (!spec || seen.has(spec)) continue;
          seen.add(spec);
          const resolved = resolveSpec(fromPath, spec, fileSet, resolveFn, raw, isFrom);
          if (resolved && resolved !== fromPath) {
            internal.push({ from: fromPath, to: resolved, kind });
          } else if (!spec.startsWith('.') && !(raw && raw.startsWith('.'))) {
            // external package
            let pkg = packageNameOf(spec);
            // rust/go/java-style paths: take first segment for pkg name
            if (/^[\w][\w.]*::/.test(spec)) pkg = spec.split('::')[0];
            external.push({ from: fromPath, package: pkg, kind });
          }
        }
        return { internal, external };
      }
    } catch { /* fall through to regex */ }
  }
  return regexImports(fromPath, content, fileSet);
}

export async function extractSymbols(fromPath, content) {
  if (resolveTsParserEnabled()) {
    try {
      const syms = await ts.parseSymbols(fromPath, content);
      if (syms) return syms;
    } catch { /* fall through */ }
  }
  return regexSymbols(fromPath, content);
}

export async function extractRoutes(content) {
  // routes only make sense for code files; try AST first via caller-provided path
  return regexRoutes(content);
}

/** AST route extraction needs the file path for grammar pick — expose it. */
export async function extractRoutesForPath(p, content) {
  if (resolveTsParserEnabled()) {
    try {
      const r = await ts.parseRoutes(p, content);
      if (r && r.length) {
        // merge with regex to catch anything AST missed
        const merged = new Set([...r, ...regexRoutes(content)]);
        return [...merged].sort();
      }
    } catch { /* fall through */ }
  }
  return regexRoutes(content);
}
