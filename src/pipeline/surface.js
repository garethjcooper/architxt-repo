/**
 * Deterministic external-surface extractor — PURE regex scan, no LLM.
 *
 * Produces the surface block (exposed routes + consumed services) straight
 * from source text and deploy manifests, so the External Surface section of
 * the output is a pure function of repo HEAD. The LLM is not consulted.
 */

import { readSourceFile } from './repo-read.js';
import { extractRoutesForPath } from './scanner.js';

const ROUTE_RE = /\b(?:app|router|server|fastify|express)\.(?:get|post|put|patch|delete|all|route)\(\s*['"`]([^'"`]+)['"`]/g;
const BARE_ROUTE_RE = /\b(?:get|post|put|patch|delete)\(\s*['"`](\/[a-zA-Z0-9\-_:/.{}]*)['"`]/g;
// Python FastAPI/Flask decorators: @app.get("/x") / @router.post("/y")
// Python FastAPI/Flask decorators: @app.get("/x") / @router.post("/y") /
// @<anyvar>.get("/z") — the receiver var name does not matter for extraction.
const PY_ROUTE_RE = /@([A-Za-z_]\w*)\.(?:get|post|put|patch|delete|websocket|head|route)\(\s*['"`]([^'"`]+)['"`]/g;
// Router prefixes: only APIRouter(prefix=...) / Blueprint(url_prefix=...) are
// file-local route prefixes — a bare prefix= match would also hit include_router
// mounts and prefix every route in the entrypoint with the mount prefix.
// Host must start and end with an alphanumeric so trailing/double dots in
// prose ("see https://api.stripe.com.") can never reach hostLabel().
const URL_RE = /\bhttps?:\/\/[a-zA-Z0-9](?:[a-zA-Z0-9.\-]*[a-zA-Z0-9])?(?::\d+)?(?:\/[a-zA-Z0-9\-_./]*)?/g;

/** Test/doc/config files never define a real runtime consumed service. */
const NON_RUNTIME_FILE_RE = /(^|\/)(test|tests|__tests__|spec|e2e|fixtures?|mocks?)(\/|$)|\.(test|spec|mock)\.[a-z]+$|(^|\/)(docs?|documentation)\//i
  || /\.(md|mdx|txt|adoc)$/i
  || /(^|\/)[a-z0-9-]*\.config\.[a-z]+$/i   // docusaurus.config.ts, vite.config.ts, next.config.js, ...
  || /(^|\/)\.env(\.|$)/;

/**
 * Extract HTTP route registrations from one file's content.
 * Also composes file-local router prefixes: if the file declares
 * prefix="/v1/default/banks", routes like "/{bank_id}" are emitted as
 * both the raw fragment and the prefixed full path.
 *
 * Returns { routes: string[], routerVars: Map<varName, prefix> } so callers
 * can compose cross-file mounts (include_router).
 */
export function extractRoutes(content) {
  const { routes } = extractRoutesWithVars(content);
  return routes;
}

/** Like extractRoutes but also returns declared router variable -> prefix. */
export function extractRoutesWithVars(content) {
  const routes = new Set();
  const prefixes = new Set();
  const routerVars = new Map(); // var name -> prefix (APIRouter(prefix=...) / Flask Blueprint)
  const routesByVar = new Map(); // var name -> raw route fragments declared via @<var>.<verb>
  // Decorator routes bind to their receiver var: @banks.post("/x") -> banks
  const DECOR_RE = /@([A-Za-z_]\w*)\.(get|post|put|patch|delete|websocket|head|route)\(\s*['"`]([^'"`]+)['"`]/g;
  for (const m of content.matchAll(DECOR_RE)) {
    const [, varName, , raw] = m;
    if (!raw.startsWith('/')) continue;
    routes.add(raw);
    if (!routesByVar.has(varName)) routesByVar.set(varName, new Set());
    routesByVar.get(varName).add(raw);
  }
  // Only APIRouter/Blueprint prefixes are file-local route prefixes.
  // The bare `prefix="..."` match (PY_PREFIX_RE) also fires on include_router
  // calls, which would prefix every route in the entrypoint with the MOUNT
  // prefix — producing phantom /ext/health style duplicates.
  // var = APIRouter(prefix="/x")  /  var = Blueprint("name", __name__, url_prefix="/x")
  const ROUTER_VAR_RE = /\b([A-Za-z_]\w*)\s*=\s*(?:APIRouter|Blueprint)\s*\([^)]*?(?:prefix|url_prefix)\s*=\s*['"`]([^'"`]+)['"`]/g;
  for (const m of content.matchAll(ROUTER_VAR_RE)) {
    const p = m[2];
    if (p.startsWith('/')) {
      routerVars.set(m[1], p.replace(/\/+$/, ''));
      prefixes.add(p.replace(/\/+$/, ''));
    }
  }
  for (const re of [ROUTE_RE, BARE_ROUTE_RE]) {
    re.lastIndex = 0;
    for (const m of content.matchAll(re)) {
      const r = m[1];
      if (!r.startsWith('/')) continue;
      routes.add(r);
      for (const p of prefixes) {
        routes.add(r === '/' ? p || '/' : `${p}${r}`);
      }
    }
  }
  // Compose file-local prefix variants for each var's decorated routes too.
  for (const [varName, vars] of routesByVar) {
    const prefix = routerVars.get(varName);
    for (const r of vars) {
      if (prefix) routes.add(r === '/' ? prefix : `${prefix}${r}`);
    }
  }
  return { routes: [...routes].sort(), routerVars, routesByVar };
}

/** include_router(routerVar[.router], prefix="/x") — compose mount prefixes per router var.
 * Accepts `app.include_router(x.router, prefix=...)`, `include_router(router=x, prefix=...)`. */
const INCLUDE_RE = /\binclude_router\s*\(\s*(?:router\s*=\s*)?([A-Za-z_]\w*)(?:\.router)?\s*(?:,\s*prefix\s*=\s*['"`]([^'"`]+)['"`])?/g;

/** from <mod> import <name> as <alias> / from <mod> import <name> — resolve mount aliases. */
const PY_FROM_IMPORT_RE = /\bfrom\s+([\w.]+)\s+import\s+([^\n#]+)/g;
const IMPORT_NAME_RE = /([A-Za-z_]\w*)(?:\s+as\s+([A-Za-z_]\w*))?/g;

/**
 * Compose cross-file route mounts: given the main file's include_router calls
 * and a map of router var -> file-local prefix (from extractRoutesWithVars of
 * each module), emit full external paths for every route of mounted routers.
 * @returns {Array<{varName: string, mountPrefix: string|null}>}
 */
export function extractMounts(content) {
  const mounts = [];
  for (const m of content.matchAll(INCLUDE_RE)) {
    mounts.push({ varName: m[1], mountPrefix: m[2] && m[2].startsWith('/') ? m[2].replace(/\/+$/, '') : (m[2] || null) });
  }
  return mounts;
}

/**
 * Full-route composition across a repo: routes declared on router vars get
 * prefixed by (router's own prefix) + (include_router prefix). Callers pass
 * per-file { routerVars, routesByVar } — see collectSurfaceFacts.
 */
export function composeMountedRoutes(fileRoutes, mounts) {
  // fileRoutes: Map<varName, {prefix, routes: Set<string>}> (raw fragments per var);
  // mounts: [{varName, mountPrefix}]
  const out = new Set();
  for (const mount of mounts) {
    const fr = fileRoutes.get(mount.varName);
    if (!fr) continue;
    for (const r of fr.routes) {
      let full = r;
      if (fr.prefix) full = r === '/' ? fr.prefix : `${fr.prefix}${r}`;
      if (mount.mountPrefix) full = full === '/' ? mount.mountPrefix : `${mount.mountPrefix}${full}`;
      out.add(full);
    }
  }
  return [...out].sort();
}

/** Hosts that are never meaningful "consumed services". */
const DROP_HOSTS = new Set([
  'localhost', '127.0.0.1', '0.0.0.0', '::1', 'github.com', 'gitlab.com', 'bitbucket.org',
  // package registries / install & doc hosts that appear in shell scripts and comments
  'npmjs.com', 'www.npmjs.com', 'registry.npmjs.org', 'pypi.org', 'files.pythonhosted.org',
  'go.dev', 'rustup.rs', 'sh.rustup.rs', 'deb.nodesource.com', 'astral.sh',
  'raw.githubusercontent.com', 'swagger.io', 'openapi-generator.tech',
  // social / marketing / doc-link hosts, never runtime calls
  'x.com', 'www.x.com', 'twitter.com', 'linkedin.com', 'www.linkedin.com', 'calendly.com',
  'youtube.com', 'www.youtube.com', 'youtube-nocookie.com', 'www.youtube-nocookie.com',
  'host.docker.internal',
]);

/** Host label segments that mark placeholder/example/throwaway targets. */
const PLACEHOLDER_SEGMENTS = new Set(['example', 'examples', 'xxx', 'sample', 'demo', 'placeholder', 'changeme', 'my', 'your']);

/** True for private/loopback/link-local IPs — never an external service. */
function isPrivateIp(h) {
  return /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|127\.|0\.0\.0\.0$)/.test(h);
}

/** Hosts from doc comments / XML namespaces / examples — not runtime calls. */
const DOC_HOST_RE = /^(www\.)?(w3\.org|opengroup\.org|gexf\.net|graphml\.graphdrawing\.org|mermaid\.js\.org|docs\.structurizr\.com|example\.com|example\.org|api\.example\.com|likec4\.dev|architxtlabs\.com|discord\.gg)$/i;

/** Single-token or garbage hosts from regex noise / test fixtures. */
const NOISE_HOST_RE = /^[a-z0-9]+$/i;

/** TLDs that indicate documentation, never a service. */
const DOC_TLD_RE = /\.(org|net|md|txt)$/i;

/**
 * Decide whether a URL's host is a real consumed service target.
 * Pure function — keeps the surface block stable per HEAD.
 */
export function isServiceHost(host) {
  const h = String(host).toLowerCase();
  if (DROP_HOSTS.has(h)) return false;
  if (isPrivateIp(h)) return false;                 // RFC1918 / loopback / link-local
  if (/^[.]+$/.test(h)) return false;               // '...', '..' — regex noise
  if (!h.includes('.') && h.length <= 6) return false; // 'h', 'h2', 'test', 'stub', 'docling' noise guard
  if (NOISE_HOST_RE.test(h) && h.length <= 6) return false; // short single-token garbage
  if (DOC_HOST_RE.test(h)) return false;            // w3.org, gexf.net, ...
  if (DOC_TLD_RE.test(h)) return false;
  if (h === 'example' || h.endsWith('.example')) return false;
  // placeholder/example hosts: any DNS label segment that is a placeholder
  // (dev.example.com, xxx.supabase.co), or a bare placeholder hostname (your-api)
  const segs = h.split('.');
  if (segs.some((s) => PLACEHOLDER_SEGMENTS.has(s) || /^your[-.]/.test(s))) return false;
  if (h.startsWith('docs.')) return false;         // docs.docker.com, docs.astral.sh, ...
  // Must look like a real host: contains a dot, or is a docker-style
  // service name with a port (e.g. "docling:5001" -> handled by caller).
  if (!h.includes('.') && !h.includes(':')) {
    // single-label docker service names are OK only if they look like a
    // service (contain a dash or digits), e.g. "gotenberg-test", "hindsight-a"
    if (!/[-]/.test(h) && !/\d/.test(h)) return false;
  }
  return true;
}

export function extractLiteralUrls(content) {
  const urls = new Set();
  for (const m of content.matchAll(URL_RE)) urls.add(m[0]);
  return [...urls].sort();
}

/**
 * Scan repo source files for routes and literal URLs. Bounded by maxFiles /
 * maxBytes per file.
 * @returns {{exposed: Array<{kind, detail, confidence}>, consumedCode: Array<{target, via, evidencePath}>}}
 */
export async function collectSurfaceFacts(repo, opts = {}) {
  const maxFiles = opts.maxFiles ?? 2000;
  const maxBytes = opts.maxBytes ?? 32_768;
  const sourceFiles = (repo.files || []).filter((f) => /\.(mjs|cjs|js|ts|tsx|jsx|py|go|rs|java|cs|rb|php|swift|kt)$/i.test(f) && !NON_RUNTIME_FILE_RE.test(f)).slice(0, maxFiles);
  const exposed = new Set();
  // Dedupe consumed by HOST (not full URL): the same service usually appears
  // via many distinct URL paths; one row per host carries one evidence path.
  const consumedByHost = new Map();
  const seenUrls = new Set();
  const fileRoutes = new Map(); // router var -> { prefix, routes: Set<string> } (Python)
  const mounts = []; // [{ varName, mountPrefix }] from include_router calls
  const mountVarNames = new Set(); // canonical names referenced by include_router (pre-pass)
  for (const f of sourceFiles) {
    const content = await readSourceFile(repo, f).catch(() => null);
    if (content == null) continue;
    const head = content.slice(0, maxBytes);
    if (/\.py$/i.test(f)) {
      const aliases = new Map();
      for (const m of head.matchAll(PY_FROM_IMPORT_RE)) {
        for (const nm of m[2].matchAll(IMPORT_NAME_RE)) {
          if (nm[2]) aliases.set(nm[2], nm[1]);
        }
      }
      for (const m of extractMounts(head)) {
        mountVarNames.add(aliases.get(m.varName) || m.varName);
      }
    }
  }
  for (const f of sourceFiles) {
    const content = await readSourceFile(repo, f);
    if (content == null) continue;
    const head = content.slice(0, maxBytes);
    // Scan routes on the FULL file content: route decorators often sit past the
    // head cap in large router modules; the per-file route regexes are cheap.
    for (const r of await extractRoutesForPath(f, content)) exposed.add(JSON.stringify({ detail: r, file: f }));
    // Track router var -> {prefix, routes} for cross-file mount composition.
    // Use the FULL file content here too: APIRouter(...) declarations and
    // decorators often sit past the head cap in large router modules.
    if (/\.py$/i.test(f)) {
      const { routesByVar, routerVars } = extractRoutesWithVars(content);
      // Resolve import aliases in this file so include_router(alias) matches the
      // var that actually declared the router (from x import banks as b).
      const aliases = new Map();
      for (const m of content.matchAll(PY_FROM_IMPORT_RE)) {
        for (const nm of m[2].matchAll(IMPORT_NAME_RE)) {
          if (nm[2]) aliases.set(nm[2], nm[1]);
        }
      }
      for (const [varName, varRoutes] of routesByVar) {
        // Only track vars that are actually routers (declared via APIRouter/Blueprint
        // or mounted via include_router in some file) — otherwise every decorated
        // function on `app` becomes a "router" and mounts leak onto it.
        if (!routerVars.has(varName) && !mountVarNames.has(varName) && !mountVarNames.has(aliases.get(varName) || '')) continue;
        const canon = aliases.get(varName) || varName;
        if (!fileRoutes.has(canon)) fileRoutes.set(canon, { prefix: null, routes: new Set() });
        const entry = fileRoutes.get(canon);
        const p = routerVars.get(varName) || routerVars.get(canon) || null;
        if (p) entry.prefix = entry.prefix || p;
        for (const r of varRoutes) entry.routes.add(r);
      }
      // remember mounts declared in this file (usually the entrypoint).
      // A router can be mounted multiple times with different prefixes — keep them all.
      for (const m of extractMounts(head)) {
        const canon = aliases.get(m.varName) || m.varName;
        const existing = mounts.find((x) => x.varName === canon && x.mountPrefix === m.mountPrefix);
        if (!existing) mounts.push({ varName: canon, mountPrefix: m.mountPrefix });
      }
    }
    for (const u of extractLiteralUrls(head)) {
      if (seenUrls.has(u)) continue;
      seenUrls.add(u);
      const host = u.replace(/^https?:\/\//, '').split('/')[0].split(':')[0].replace(/\.+$/, '');
      if (!isServiceHost(host)) continue;
      if (!consumedByHost.has(host)) consumedByHost.set(host, { target: host, via: 'code', evidencePath: f });
    }
  }
  // Compose mounted routes: router's own prefix + include_router prefix.
  for (const r of composeMountedRoutes(fileRoutes, mounts)) exposed.add(JSON.stringify({ detail: r, file: null }));
  return {
    exposed: [...exposed].sort().map((raw) => {
      const parsed = JSON.parse(raw);
      return { kind: 'route', detail: parsed.detail, file: parsed.file, confidence: 'candidate' };
    }),
    consumedCode: [...consumedByHost.values()].sort((a, b) => a.target.localeCompare(b.target)),
  };
}

/** Render the surface block for prompts OR for direct output use. */
export function formatSurfaceFacts(surface, exposedPorts = []) {
  const lines = [];
  lines.push(`EXPOSED (${surface.exposed.length} routes found by regex scan):`);
  for (const e of surface.exposed) {
    const confirmed = exposedPorts.length > 0 ? 'confirmed' : 'candidate';
    lines.push(`- ${e.kind} ${e.detail} (${confirmed})`);
  }
  lines.push(`CONSUMED via code (${surface.consumedCode.length} literal URLs):`);
  for (const c of surface.consumedCode) lines.push(`- ${c.target} via ${c.via} (${c.evidencePath})`);
  return lines.join('\n');
}
