/**
 * tech.js — deterministic per-part technology labels, ported from OFK's
 * discovery (discoveryManifests.ts: NODE_FRAMEWORKS / nodeTech, pythonTech,
 * goTech). Reads each workspace package.json / requirements.txt / go.mod and
 * picks the best-known framework name. Pure functions, no deps.
 */

// OFK: NODE_FRAMEWORKS order — meta-frameworks before the library they sit on.
const NODE_FRAMEWORKS = [
  ['next', 'Next.js'], ['@nestjs/core', 'NestJS'], ['express', 'Express'],
  ['fastify', 'Fastify'], ['koa', 'Koa'], ['hono', 'Hono'],
  ['astro', 'Astro'], ['nuxt', 'Nuxt'], ['@sveltejs/kit', 'SvelteKit'],
  ['react', 'React'], ['vue', 'Vue'], ['svelte', 'Svelte'], ['@angular/core', 'Angular'],
];

const PYTHON_FRAMEWORKS = [
  [/^\s*|["']fastapi\b/im, 'FastAPI'], [/^\s*|["']django\b/im, 'Django'],
  [/^\s*|["']flask\b/im, 'Flask'], [/^\s*|["']celery\b/im, 'Celery'], [/^\s*|["']starlette\b/im, 'Starlette'],
];

const GO_FRAMEWORKS = [
  [/gin-gonic\/gin/, 'Gin'], [/labstack\/echo/, 'Echo'], [/gofiber\/fiber/, 'Fiber'], [/go-chi\/chi/, 'chi'],
  [/google\.golang.org\/grpc/, 'gRPC'],
];

function nodeTech(dependencies, hasBin) {
  for (const [dep, framework] of NODE_FRAMEWORKS) if (dep in dependencies) return framework;
  return hasBin ? 'Node CLI' : 'Node';
}

function pythonTech(text) {
  for (const [re, name] of PYTHON_FRAMEWORKS) if (re.test(text)) return name;
  return 'Python';
}

function goTech(text) {
  for (const [re, name] of GO_FRAMEWORKS) if (re.test(text)) return name;
  return 'Go';
}

/**
 * Read a dir's manifest and return { name, tech } — the package name (OFK uses
 * package.json `name`.split('/').pop(), else the dir basename) and the tech label.
 * @param {string} repoPath absolute repo root
 * @param {string} dir top-level dir (e.g. 'server', 'ui')
 * @returns {Promise<{name: string|null, tech: string|null}>}
 */
export async function manifestForDir(repoPath, dir) {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const read = (p) => { try { return fs.readFileSync(path.join(repoPath, p), 'utf8'); } catch { return null; } };
  const pkgText = read(path.join(dir, 'package.json'));
  if (pkgText) {
    try {
      const pkg = JSON.parse(pkgText);
      const rawName = typeof pkg.name === 'string' ? pkg.name : null;
      const name = (rawName ? rawName.split('/').pop() : null) || (dir ? dir.split('/').pop() : null);
      const deps = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) };
      return { name, rawName, tech: nodeTech(deps, !!pkg.bin) };
    } catch { /* fall through */ }
  }
  const req = read(path.join(dir, 'requirements.txt')) ?? read(path.join(dir, 'pyproject.toml'));
  if (req) return { name: dir ? dir.split('/').pop() : null, rawName: null, tech: pythonTech(req) };
  const gomod = read(path.join(dir, 'go.mod'));
  if (gomod) return { name: dir ? dir.split('/').pop() : null, rawName: null, tech: goTech(gomod) };
  return { name: dir ? dir.split('/').pop() : null, rawName: null, tech: null };
}

/** Back-compat wrapper: just the tech label. */
export async function techForDir(repoPath, dir) {
  return (await manifestForDir(repoPath, dir)).tech;
}
