/**
 * HTTP server — same contract as architxt-repo so architxt needs no
 * client changes beyond the base URL: POST /v1/analyze, POST /v1/cache/clear,
 * GET /healthz. LLM explanation optional via ARCHITXT_REPO_LLM / explain flag.
 */

import http from 'node:http';
import { analyzeRepository } from './pipeline/analyze.js';
function clearCache() { /* repo cache cleared implicitly per request in v0.1 */ }

const PORT = Number(process.env.ARCHITXT_REPO_PORT ?? 5002);
const VERBOSE = String(process.env.ARCHITXT_REPO_LOG_LEVEL ?? 'info').toLowerCase() === 'debug';

function log(level, msg, extra) {
  if (level === 'debug' && !VERBOSE) return;
  const line = `${new Date().toISOString()} [${level}] ${msg}`;
  if (extra !== undefined) console.log(line, JSON.stringify(extra));
  else console.log(line);
}

function send(res, code, body) {
  const text = JSON.stringify(body);
  res.writeHead(code, { 'Content-Type': 'application/json' });
  res.end(text);
}

async function readBody(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const raw = Buffer.concat(chunks).toString('utf8');
  if (!raw) return {};
  try { return JSON.parse(raw); } catch { throw Object.assign(new Error('invalid JSON body'), { status: 400 }); }
}

const server = http.createServer(async (req, res) => {
  let reqId = 0;
  try {
    if (req.method === 'GET' && req.url === '/healthz') return send(res, 200, { ok: true });
    if (req.method === 'POST' && req.url === '/v1/cache/clear') { clearCache(); log('info', 'cache cleared'); return send(res, 200, { ok: true }); }
    if (req.method === 'POST' && req.url === '/v1/analyze') {
      const body = await readBody(req);
      if (!body.repo) return send(res, 400, { error: 'repo (string) is required' });
      reqId = ++counter;
      const t0 = Date.now();
      log('info', `analyze #${reqId} started`, { repo: body.repo, depth: body.depth ?? 'overview' });
      const onProgress = (stage, extra) => log('info', `analyze #${reqId} ${stage}`, extra);
      const result = await analyzeRepository(body.repo, body, onProgress);
      log('info', `analyze #${reqId} done in ${Date.now() - t0}ms`, {
        repo: body.repo,
        files: result.stats?.files, imports: result.stats?.imports,
        unresolved: result.stats?.unresolved, head: result.stats?.head,
      });
      return send(res, 200, result);
    }
    return send(res, 404, { error: 'not found' });
  } catch (e) {
    if (reqId) log('error', `analyze #${reqId} failed`, { error: e.message });
    return send(res, e.status ?? 500, { error: e.message });
  }
});

let counter = 0;

server.listen(PORT, () => {
  log('info', `architxt-repo listening on :${PORT} (LLM ${String(process.env.ARCHITXT_REPO_LLM ?? '0') === '1' ? 'on' : 'off'})`);
});
