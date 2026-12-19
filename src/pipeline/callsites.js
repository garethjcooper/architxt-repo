/**
 * Deterministic call-site extraction — PURE regex scan, no LLM.
 *
 * Finds outbound HTTP call sites (fetch / axios / requests / httpx) and
 * service-client calls (db/prisma/redis/mongo-style verbs) in source text.
 * Each hit becomes a candidate edge from the calling component to an
 * external/consumed target with a deterministic label like:
 *   "GET https://api.example.com/v1/x"        (HTTP verb from method)
 *   "reads users"                              (db verb + first arg)
 *
 * Only literal URLs / literal first args are captured — anything behind a
 * variable falls back to the existing literal-URL consumed-host scan in
 * surface.js.
 */

import { isServiceHost } from './surface.js';

const URL_ARG_RE = /['"`](https?:\/\/[^'"`]+)['"`]/;

// Lighter host check for literal call-site URLs: unlike surface.js's DOC_TLD_RE
// (which rejects all .org/.net as documentation), here any dotted host that is
// not localhost/example/doc-noise counts — a literal URL in a fetch/axios call
// is a real call site by construction.
const CALL_DROP_HOSTS = new Set(['localhost', '127.0.0.1', '0.0.0.0', '::1', 'example.com', 'example.org', 'api.example.com']);
function isPlausibleCallHost(host) {
  const h = String(host).toLowerCase();
  if (CALL_DROP_HOSTS.has(h)) return false;
  if (h.endsWith('.example')) return false;
  if (!h.includes('.')) return false; // bare docker-style names handled elsewhere
  return true;
}

// fetch(url, ...) — first arg literal OR template literal with a literal http prefix.
// Non-literal URLs (pure variables) are out of scope: surface.js's host scan covers those.
const FETCH_RE = /\bfetch\s*\(\s*(?:`([^`]*https?:\/\/[^`]+)`|['"](https?:\/\/[^'"]+)['"])[^)]*?\)/gs;
const FETCH_METHOD_RE = /method\s*:\s*['"`](GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)['"`]/i;

// axios.get/post/put/patch/delete(url, ...) and axios({ url, method })
const AXIOS_RE = /\baxios\s*\.\s*(get|post|put|patch|delete|head|options)\s*\(\s*(['"`]([^'"`]+)['"`])/gi;
const AXIOS_OBJ_RE = /\baxios\s*\(\s*\{[^}]*?url\s*:\s*['"`](https?:\/\/[^'"`]+)['"`][^}]*?\}/gs;

// Python: requests.get(url, ...) / httpx.get(url)
const PY_HTTP_RE = /\b(?:requests|httpx)\s*\.\s*(get|post|put|patch|delete|head|options)\s*\(\s*['"`](https?:\/\/[^'"`]+)['"`]/gi;

// Generic HTTP-client member call: <recv>.get/post/put/patch/delete(<literal url>, ...)
// Covers generated clients and wrappers (client.post('https://...'), api.get("...")).
const GENERIC_HTTP_RE = /\b([A-Za-z_$][\w$]*)\s*\.\s*(get|post|put|patch|delete|head)\s*\(\s*['"`](https?:\/\/[^'"`]+)['"`]/gi;

// DB / service client verbs on a member receiver: db.query('SELECT...'), redis.get('key'), etc.
// First arg must be quoted (literal string) — bare identifiers like seen.set(key, …) are skipped.
const CLIENT_CALL_RE = /\b([A-Za-z_$][\w$]*)\s*\.\s*(query|execute|get|set|find|findOne|findMany|insert|insertOne|insertMany|update|updateOne|updateMany|upsert|delete|deleteOne|deleteMany|create|count|aggregate)\s*\(\s*['"`]([^'"`]{0,80})['"`]/g;

const SAFE_RECEIVERS = /^(db|database|datastore|store|cache|redis|mongo|prisma|pg|mysql|sqlite|sequelize|knex|client|svc|service|queue|bus|kafka|elastic|es|hindsight|docling|gotenberg)(?![a-z])/i;

const READ_VERBS = new Set(['query', 'get', 'find', 'findOne', 'findMany', 'count', 'aggregate']);
const WRITE_VERBS = new Set(['execute', 'set', 'insert', 'insertOne', 'insertMany', 'update', 'updateOne', 'updateMany', 'upsert', 'delete', 'deleteOne', 'deleteMany', 'create']);

function verbType(name) {
  if (READ_VERBS.has(name)) return 'reads';
  if (WRITE_VERBS.has(name)) return 'writes';
  return 'calls';
}

function hostOf(url) {
  return url.replace(/^https?:\/\//, '').split('/')[0].split(':')[0].replace(/\.+$/, '');
}

/** Shorten a SQL/arg literal to a readable token (first identifier-ish word, else first 24 chars). */
function argToken(s) {
  const m = String(s).match(/[A-Za-z_][\w]*/);
  return m ? m[0] : String(s).slice(0, 24);
}

/**
 * Extract call-site facts from one file's content.
 * @returns {Array<{target: string, kind: 'http'|'client', type: string, label: string}>}
 */
export function extractCallSites(content) {
  const out = [];
  const seen = new Set();
  const push = (x) => {
    const key = `${x.target}|${x.label}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(x);
  };

  // fetch(): prefer literal URL as arg 1; method from options literal if present
  for (const m of content.matchAll(FETCH_RE)) {
    const url = (m[1] || m[2] || '').replace(/\$\{[^}]*\}/g, ''); // template: strip interpolations
    if (!/^https?:\/\//.test(url)) continue;
    const host = hostOf(url);
    if (!isServiceHost(host) && !isPlausibleCallHost(host)) continue;
    const call = m[0];
    const mm = call.match(FETCH_METHOD_RE);
    const method = (mm ? mm[1] : 'GET').toUpperCase();
    push({ target: host, kind: 'http', type: 'calls', label: `${method} ${url}` });
  }

  for (const m of content.matchAll(AXIOS_RE)) {
    const url = m[3];
    if (!url || !/^https?:\/\//.test(url)) continue;
    const host = hostOf(url);
    if (!isServiceHost(host) && !isPlausibleCallHost(host)) continue;
    push({ target: host, kind: 'http', type: 'calls', label: `${m[1].toUpperCase()} ${url}` });
  }

  for (const m of content.matchAll(AXIOS_OBJ_RE)) {
    const url = m[1];
    const host = hostOf(url);
    if (!isServiceHost(host) && !isPlausibleCallHost(host)) continue;
    const call = m[0];
    const mm = call.match(/method\s*:\s*['"`](GET|POST|PUT|PATCH|DELETE)['"`]/i);
    push({ target: host, kind: 'http', type: 'calls', label: `${(mm ? mm[1] : 'GET').toUpperCase()} ${url}` });
  }

  for (const m of content.matchAll(PY_HTTP_RE)) {
    const url = m[2];
    const host = hostOf(url);
    if (!isServiceHost(host) && !isPlausibleCallHost(host)) continue;
    push({ target: host, kind: 'http', type: 'calls', label: `${m[1].toUpperCase()} ${url}` });
  }

  for (const m of content.matchAll(GENERIC_HTTP_RE)) {
    const url = m[3];
    const host = hostOf(url);
    if (!isServiceHost(host) && !isPlausibleCallHost(host)) continue;
    push({ target: host, kind: 'http', type: 'calls', label: `${m[2].toUpperCase()} ${url}` });
  }

  for (const m of content.matchAll(CLIENT_CALL_RE)) {
    const receiver = m[1].toLowerCase();
    // skip obvious non-service receivers and HTTP client names
    if (['req', 'res', 'request', 'response', 'console', 'logger', 'log', 'process', 'window', 'document', 'this', 'headers'].includes(receiver)) continue;
    // Only known service-ish receivers produce edges — bare local maps/sets are noise.
    if (!SAFE_RECEIVERS.test(receiver)) continue;
    // route registrations: app.get('/x'), router.post('/y') — arg is a path,
    // already covered by the surface route scanner
    if (m[3].startsWith('/')) continue;
    if (/^(app|router|server|fastify|express|bp|api|flask)$/.test(receiver) && /^(get|post|put|patch|delete)$/.test(m[2])) continue;
    const verb = m[2];
    const arg = m[3];
    push({ target: receiver, kind: 'client', type: verbType(verb), label: `${verbType(verb)} ${argToken(arg)}` });
  }

  return out;
}

/**
 * Scan repo source files for call sites (bounded like the surface scan).
 * @returns {Promise<Array<{from: string, target: string, kind: string, type: string, label: string}>>}
 */
export async function collectCallSiteFacts(repo, opts = {}) {
  const { readSourceFile } = await import('./repo-read.js');
  const maxFiles = opts.maxFiles ?? 2000;
  const maxBytes = opts.maxBytes ?? 32_768;
  const NON_RUNTIME = /(^|\/)(test|tests|__tests__|spec|e2e|fixtures?|mocks?)(\/|$)|\.(test|spec|mock)\.[a-z]+$|(^|\/)(docs?|documentation)\//i
    || /\.(md|mdx|txt|adoc)$/i
    || /(^|\/)[a-z0-9-]*\.config\.[a-z]+$/i
    || /(^|\/)\.env(\.|$)/;
  const sourceFiles = (repo.files || [])
    .filter((f) => /\.(mjs|cjs|js|ts|tsx|jsx|py)$/i.test(f) && !NON_RUNTIME.test(f))
    .slice(0, maxFiles);
  const facts = [];
  for (const f of sourceFiles) {
    const content = await readSourceFile(repo, f);
    if (content == null) continue;
    for (const c of extractCallSites(content.slice(0, maxBytes))) {
      facts.push({ from: f, ...c });
    }
  }
  // Deterministic order
  return facts.sort((a, b) => a.from.localeCompare(b.from) || a.target.localeCompare(b.target) || a.label.localeCompare(b.label));
}
