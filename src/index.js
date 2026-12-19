/**
 * HTTP server — same contract as gitdiagram-serve so architxt needs no
 * client changes beyond the base URL: POST /v1/analyze, POST /v1/cache/clear,
 * GET /healthz. LLM explanation optional via ARCHITXT_REPO_LLM / explain flag.
 */

import http from 'node:http';
import { analyzeRepository } from './pipeline/analyze.js';
function clearCache() { /* repo cache cleared implicitly per request in v0.1 */ }

const PORT = Number(process.env.ARCHITXT_REPO_PORT ?? 5002);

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
  try {
    if (req.method === 'GET' && req.url === '/healthz') return send(res, 200, { ok: true });
    if (req.method === 'POST' && req.url === '/v1/cache/clear') { clearCache(); return send(res, 200, { ok: true }); }
    if (req.method === 'POST' && req.url === '/v1/analyze') {
      const body = await readBody(req);
      if (!body.repo) return send(res, 400, { error: 'repo (string) is required' });
      const result = await analyzeRepository(body.repo, body, () => {});
      return send(res, 200, result);
    }
    return send(res, 404, { error: 'not found' });
  } catch (e) {
    return send(res, e.status ?? 500, { error: e.message });
  }
});

server.listen(PORT, () => {
  console.log(`architxt-repo listening on :${PORT} (LLM ${String(process.env.ARCHITXT_REPO_LLM ?? '0') === '1' ? 'on' : 'off'})`);
});
