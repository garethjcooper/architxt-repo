/**
 * Scanner facade — regex-only fact extraction (single engine).
 *
 * Output schema:
 *   extractImports(fromPath, content, fileSet, resolveFn)
 *     -> { internal: [{from,to,kind}], external: [{from,package,kind}] }
 *   extractSymbols(fromPath, content) -> string[]
 *   extractRoutes(content)             -> string[]
 *   extractRoutesForPath(p, content)   -> string[]
 */

import { extractImportFacts, extractSymbolFacts } from './deterministic.js';
import { extractRoutes as surfaceRoutes } from './surface.js';

export async function extractImports(fromPath, content, fileSet, resolveFn) {
  void resolveFn;
  return extractImportFacts(fromPath, content, fileSet);
}

export async function extractSymbols(fromPath, content) {
  return extractSymbolFacts(fromPath, content);
}

export async function extractRoutes(content) {
  return surfaceRoutes(content);
}

export async function extractRoutesForPath(p, content) {
  // Next.js App Router: a route.ts under app/<path>/route.ts serves /<path>
  if (/\/app\/.*\/route\.ts$/i.test(p || '')) {
    const seg = p.replace(/\\/g, '/').match(/\/app\/(.*)\/route\.ts$/i)?.[1] ?? '';
    const route = '/' + seg.split('/').filter(Boolean).join('/');
    return [route === '/' ? '/' : route];
  }
  return surfaceRoutes(content);
}
