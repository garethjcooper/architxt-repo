import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { detectBlocks, normalizeKinds, filterOrphanEdges, buildPackageIndex, buildHostIndex, resolveBlockId, extractSchemes } from '../src/pipeline/blocks.js';
import { deriveEdges } from '../src/pipeline/edges.js';
import { compileStructuredReport } from '../src/pipeline/report.js';
import { analyzeRepository, llmEnabled, workspaceUnits } from '../src/pipeline/analyze.js';

const tmpRepo = (files) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'architxt-repo-test-'));
  for (const [p, content] of Object.entries(files)) {
    const full = path.join(dir, p);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
  execFileSync('git', ['init', '-q', '.'], { cwd: dir });
  execFileSync('git', ['add', '-A'], { cwd: dir });
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init'], { cwd: dir });
  return dir;
};

test('extractSchemes finds conn-string schemes', () => {
  const s = extractSchemes('DATABASE_URL=postgres://u:p@db:5432/app\nREDIS_URL=redis://cache:6379\nMONGO=mongodb+srv://x.y.mongodb.net');
  assert.ok(s.includes('postgres'));
  assert.ok(s.includes('redis'));
  assert.ok(s.includes('mongodb+srv'));
});

test('detectBlocks: pg import + postgres scheme + compose image → confirmed PostgreSQL', () => {
  const blocks = detectBlocks({
    externalImports: [{ from: 'server/src/db.js', package: 'pg' }],
    envKeys: ['DATABASE_URL'],
    schemes: ['postgres'],
    urls: [],
    containers: [{ name: 'db', image: 'postgres:16', ports: [5432], source: 'docker-compose.yml' }],
    frameworks: [], routesByPart: new Map(), componentOf: (f) => f.split('/')[0], listenFiles: [],
  });
  const pg = blocks.find((b) => b.name === 'PostgreSQL');
  assert.ok(pg, 'PostgreSQL block present');
  assert.equal(pg.kind, 'database');
  assert.equal(pg.confidence, 'confirmed');
  assert.ok(pg.signals.includes('import') && pg.signals.includes('conn-string') && pg.signals.includes('manifest'));
});

test('detectBlocks: single weak signal stays candidate (bullmq import only)', () => {
  const blocks = detectBlocks({
    externalImports: [{ from: 'worker/jobs.js', package: 'bullmq' }],
    envKeys: [], schemes: [], urls: [], containers: [],
    frameworks: [], routesByPart: new Map(), componentOf: (f) => f.split('/')[0], listenFiles: [],
  });
  const q = blocks.find((b) => b.name === 'BullMQ');
  assert.ok(q);
  assert.equal(q.kind, 'queue');
  assert.equal(q.confidence, 'candidate');
});

test('detectBlocks: Express dep + routes → confirmed web-server; vendor URL + SDK → confirmed', () => {
  const blocks = detectBlocks({
    externalImports: [
      { from: 'server/index.js', package: 'express' },
      { from: 'server/pay.js', package: '@stripe/stripe-node' },
    ],
    envKeys: [], schemes: [],
    urls: [{ host: 'api.stripe.com', evidencePath: 'server/pay.js' }],
    containers: [], frameworks: [{ part: 'server', tech: 'Express' }],
    routesByPart: new Map([['server', 14]]), componentOf: (f) => f.split('/')[0], listenFiles: [],
  });
  const web = blocks.find((b) => b.kind === 'web-server');
  assert.equal(web.name, 'Express');
  assert.equal(web.confidence, 'confirmed');
  const stripe = blocks.find((b) => b.name === 'Stripe');
  assert.equal(stripe.confidence, 'confirmed');
  assert.ok(stripe.signals.includes('url') && stripe.signals.includes('import'));
});

test('detectBlocks: unclassified packages produce no blocks', () => {
  const blocks = detectBlocks({
    externalImports: [{ from: 'ui/app.tsx', package: 'lodash' }, { from: 'ui/app.tsx', package: 'react' }],
    envKeys: [], schemes: [], urls: [], containers: [], frameworks: [], routesByPart: new Map(), componentOf: (f) => f.split('/')[0], listenFiles: [],
  });
  assert.equal(blocks.length, 0);
});

test('normalizeKinds demotes Redis to database when not cache-ish', () => {
  const cache = [{ id: 'b1', kind: 'cache', name: 'Redis', signals: ['import'], parts: [], evidence: [], confidence: 'candidate' }];
  const [r] = normalizeKinds(cache, ['DATABASE_URL']);
  assert.equal(r.kind, 'database');
  const [r2] = normalizeKinds(cache, ['REDIS_URL']);
  assert.equal(r2.kind, 'cache');
});

test('deriveEdges only emits edges to classified blocks, deduped with counts', () => {
  const pkgIndex = buildPackageIndex();
  const hostIndex = buildHostIndex();
  const blocks = detectBlocks({
    externalImports: [
      { from: 'server/a.js', package: 'pg' },
      { from: 'server/b.js', package: 'pg' },
      { from: 'server/c.js', package: 'lodash' },
    ],
    envKeys: [], schemes: ['postgres'], urls: [{ host: 'api.stripe.com', evidencePath: 'server/pay.js' }],
    containers: [], frameworks: [], routesByPart: new Map(), componentOf: (f) => f.split('/')[0], listenFiles: [],
    componentStats: [{ dir: 'server', name: 'demo-server', tech: 'Express', files: 3, loc: 40 }],
  });
  const packageToBlock = new Map();
  for (const p of ['pg']) { const id = resolveBlockId(p, blocks, pkgIndex, hostIndex); if (id) packageToBlock.set(p, id); }
  const hostToBlock = new Map();
  const sid = resolveBlockId('api.stripe.com', blocks, pkgIndex, hostIndex);
  if (sid) hostToBlock.set('api.stripe.com', sid);
  const edges = deriveEdges(blocks, {
    externalImports: [
      { from: 'server/a.js', package: 'pg' },
      { from: 'server/b.js', package: 'pg' },
      { from: 'server/c.js', package: 'lodash' },
    ],
    urls: [{ host: 'api.stripe.com', evidencePath: 'server/pay.js' }],
    routesByPart: new Map(), componentOf: (f) => f.split('/')[0], packageToBlock, hostToBlock,
  });
  const pgEdge = edges.find((e) => e.to === 'PostgreSQL');
  assert.ok(pgEdge, 'pg edge exists');
  assert.equal(pgEdge.from, 'demo-server', 'from is the component block name');
  assert.equal(pgEdge.count, 2);
  assert.equal(pgEdge.rel, 'stores-in');
  assert.ok(!edges.some((e) => e.to === 'lodash'), 'unclassified package creates no edge');
  // invariant: both ends of every edge are blocks in the table
  const names = new Set(blocks.map((b) => b.name));
  assert.ok(edges.every((e) => names.has(e.from) && names.has(e.to)), 'every edge endpoint is a block');
});

test('filterOrphanEdges drops edges whose either endpoint is absent (e.g. post-normalize kind change)', () => {
  const blocks = [{ id: 'b1', name: 'Redis', kind: 'database', confidence: 'candidate', parts: [], signals: ['import'], evidence: [] }];
  const edges = [
    { from: 'server', rel: 'caches-in', to: 'Redis', count: 3, confidence: 'candidate', evidence: 'a.js' },
    { from: 'server', rel: 'stores-in', to: 'GhostDB', count: 1, confidence: 'candidate', evidence: 'b.js' },
    { from: 'GhostPart', rel: 'serves', to: 'Redis', count: 2, confidence: 'candidate', evidence: 'c.js' },
  ];
  const kept = filterOrphanEdges(edges, blocks);
  assert.equal(kept.length, 0, 'edges need a block on BOTH sides; neither server nor GhostPart is a block here');
});

test('compileStructuredReport renders blocks + relationships tables', () => {
  const out = compileStructuredReport({
    blocks: [{ id: 'b1', name: 'PostgreSQL', kind: 'database', confidence: 'confirmed', parts: ['server'], signals: ['import', 'manifest'], evidence: ['pg imported in server/src/db.js'] }],
    edges: [{ from: 'server', rel: 'stores-in', to: 'PostgreSQL', count: 3, confidence: 'confirmed', evidence: 'server/a.js' }],
    surface: { routes: ['/v1/analyze'], consumedHosts: ['api.stripe.com'] },
    stats: { files: 10, ms: 5, head: 'abc' },
  });
  assert.match(out, /## Blocks/);
  assert.match(out, /\| PostgreSQL \| database \| confirmed \| server \|/);
  assert.match(out, /## Relationships/);
  assert.match(out, /\| server \| stores-in \| PostgreSQL \| 3 \|/);
  assert.doesNotMatch(out, /## Surface/, 'surface is not embedded — rendered by the consumer');
});

test('enforceReferentialIntegrity rewrites dangling labels through the block registry', async () => {
  const { enforceReferentialIntegrity } = await import('../src/pipeline/blocks.js');
  const blocks = [
    { id: 'b1', name: 'architxt-backend', kind: 'component', dir: 'server', parts: [], signals: [], evidence: [], confidence: 'confirmed' },
    { id: 'b2', name: 'Express', kind: 'web-server', parts: ['server'], signals: [], evidence: [], confidence: 'confirmed' },
  ];
  const edges = [
    { from: 'server', rel: 'serves', to: 'Express', count: 5, confidence: 'candidate', evidence: 'x' },   // dir label -> block name
    { from: 'architxt-backend', rel: 'calls', to: 'Ghost', count: 1, confidence: 'candidate', evidence: 'y' }, // unresolvable -> dropped
  ];
  const routes = [
    { detail: '/health', component: 'server', kind: 'route', confidence: 'candidate' },
    { detail: '/x', component: 'nowhere', kind: 'route', confidence: 'candidate' },
  ];
  const out = enforceReferentialIntegrity({ blocks, edges, routes });
  assert.equal(out.edges.length, 1);
  assert.equal(out.edges[0].from, 'architxt-backend');
  assert.equal(out.blocks.find((b) => b.name === 'Express').parts[0], 'architxt-backend');
  assert.equal(out.routes[0].component, 'architxt-backend');
  assert.equal(out.routes[1].component, null);
});

test('vendor table: DynamoDB no longer fires on bare aws-sdk/boto3; hosting platforms + new vendors classify', () => {
  const blocks = detectBlocks({
    externalImports: [
      { from: 'server/a.js', package: 'aws-sdk' },          // generic AWS only, NOT DynamoDB
      { from: 'server/b.js', package: '@aws-sdk/client-dynamodb' }, // DynamoDB
      { from: 'server/c.js', package: 'resend' },
    ],
    envKeys: [], schemes: [],
    urls: [
      { host: 'api.resend.com', evidencePath: 'server/mail.js' },
      { host: 'my-app.vercel.app', evidencePath: 'README.md' },
      { host: 'api.anthropic.com', evidencePath: 'server/llm.js' },
    ],
    containers: [], frameworks: [], routesByPart: new Map(), componentOf: (f) => f.split('/')[0], listenFiles: [],
  });
  const dyn = blocks.find((b) => b.name === 'DynamoDB');
  assert.ok(dyn && dyn.signals.includes('import'), 'DynamoDB via client-dynamodb pkg');
  assert.ok(!blocks.some((b) => b.name === 'AWS' && b.signals.includes('import') && b.evidence.some((e) => e.includes('aws-sdk') && !e.includes('S3'))), 'bare aws-sdk does not create DynamoDB');
  assert.ok(blocks.some((b) => b.name === 'Resend' && b.confidence === 'confirmed'), 'Resend url+SDK concordance confirmed');
  assert.ok(blocks.some((b) => b.name === 'Hosted on Vercel'), 'hosting platform suffix detected');
  assert.ok(blocks.some((b) => b.name === 'Anthropic'), 'existing vendor still works');
});

test('analyzeRepository end-to-end on a synthetic repo', async () => {
  const dir = tmpRepo({
    'package.json': JSON.stringify({ name: 'demo', workspaces: ['server'] }),
    'server/package.json': JSON.stringify({ name: 'demo-server', dependencies: { express: '^4', pg: '^8' } }),
    'server/index.js': `import express from 'express';\nimport pg from 'pg';\nconst app = express();\napp.get('/healthz', () => {});\napp.get('/api/v1/status', () => {});\napp.get('/r3', () => {});\napp.get('/r4', () => {});\napp.get('/r5', () => {});\napp.get('/r6', () => {});\nfetch('https://api.stripe.com/v1/charges');\nfetch('http://my-llm-gateway:8080/api/generate');\napp.listen(5002);\n`,
    '.env.example': 'DATABASE_URL=postgres://u:p@localhost:5432/demo\n',
    'docker-compose.yml': [
      'services:',
      '  app:',
      '    build:',
      '      context: .',
      '      dockerfile: Dockerfile',
      '    image: demo:1',
      '    depends_on:',
      '      db:',
      '        condition: service_started',
      '    environment:',
      '      WORKER_URL: "http://worker:9000"',
      '  db:',
      '    image: postgres:16',
      '    ports:',
      '      - "5432:5432"',
      '  worker:',
      '    image: demo-worker:1',
      '    expose:',
      '      - "9000"',
      '',
    ].join('\n'),
    'Dockerfile': 'FROM node:24-slim\nWORKDIR /app\nCOPY server ./server\nCOPY package.json ./\n',
    'server/worker-client.js': "const url = process.env.WORKER_URL;\nfetch(url);\n",
  });
  const result = await analyzeRepository(dir, {});
  assert.ok(result.structured.includes('## Blocks'));
  assert.ok(result.blocks.some((b) => b.name === 'PostgreSQL' && b.confidence === 'confirmed'));
  assert.ok(result.blocks.some((b) => b.kind === 'web-server' && b.name === 'Express'));
  assert.ok(result.blocks.some((b) => b.kind === 'container' && b.name.startsWith('db')));
  assert.ok(result.edges.some((e) => e.to === 'PostgreSQL' && e.from === 'demo-server'));
  assert.ok(result.blocks.some((b) => b.kind === 'external-service' && b.name === 'Stripe'), 'stripe host becomes an external-service block');
  assert.ok(result.edges.some((e) => e.to === 'Stripe' && e.rel === 'calls'), 'stripe host becomes a calls edge');
  const consumedTargets = (result.surface.consumedHosts ?? []).map((c) => c.target);
  assert.ok(!consumedTargets.includes('api.stripe.com'), 'identified vendor removed from consumed surface');
  assert.ok(consumedTargets.includes('my-llm-gateway'), 'unidentified host stays in consumed surface');
  // container relationships: depends_on, env-concordance call, Dockerfile COPY runs
  const cont = (svc) => result.blocks.find((b) => b.kind === 'container' && b.serviceName === svc);
  assert.ok(cont('app') && cont('db') && cont('worker'), 'container blocks exist');
  const dbName = cont('db').name, workerName = cont('worker').name, appName = cont('app').name;
  assert.ok(result.edges.some((e) => e.rel === 'depends-on' && e.from === appName && e.to === dbName), 'depends-on edge app->db');
  assert.ok(result.edges.some((e) => e.rel === 'runs' && e.from === appName && e.to === 'demo-server'), 'runs edge app->demo-server via COPY server');
  assert.ok(result.edges.some((e) => e.rel === 'calls' && e.to === workerName && e.from === 'demo-server'), 'calls edge demo-server->worker via WORKER_URL env concordance');
  const names = new Set(result.blocks.map((b) => b.name));
  assert.ok(result.edges.every((e) => names.has(e.from) && names.has(e.to)), 'every edge endpoint is a block');
  assert.ok(result.blocks.every((b) => (b.parts ?? []).every((p) => names.has(p))), 'every Parts entry is a block name');
  assert.ok(result.surface.routes.every((r) => !r.component || names.has(r.component)), 'every route component is a block name');
  // #2: routes carry component attribution (BLOCK name) and are deduped
  const r0 = result.surface.routes.find((r) => r.detail === '/healthz');
  assert.ok(r0 && r0.component === 'demo-server', 'route attributed to its component block name');
  const keys = result.surface.routes.map((r) => `${r.detail}|${r.component}`);
  assert.equal(new Set(keys).size, keys.length, 'routes are deduped');
  assert.ok(result.surface.routes.every((r) => r.kind === 'route' && r.confidence === 'candidate'), 'route rows carry kind+confidence');
  // Parts column references block names, not raw dirs
  const express = result.blocks.find((b) => b.name === 'Express');
  assert.ok(express.parts.includes('demo-server') && !express.parts.includes('server'), 'Parts uses component block names');
  // #1/#4: service blocks bounded at next service key; expose: ports captured
  assert.deepEqual(cont('db').ports, [5432], 'db ports not bleeding into neighbours');
  assert.ok(cont('worker').ports.includes(9000), 'expose: port captured for worker');
  // #5: serves count reflects route count and ≥5-route edge is confirmed
  const serves = result.edges.find((e) => e.rel === 'serves' && e.to === 'Express');
  assert.ok(serves && serves.count >= 5, 'serves count = route count');
  assert.equal(serves.confidence, 'confirmed', '≥5 routes on one signal → confirmed');
  assert.ok(Array.isArray(result.surface.routes));
  assert.equal(llmEnabled(undefined), false);
});

test('workspaceUnits expands workspaces globs to named parts', async () => {
  const dir = tmpRepo({
    'package.json': JSON.stringify({ name: 'mono', workspaces: ['packages/*', 'server'] }),
    'packages/aql/package.json': JSON.stringify({ name: '@mono/aql' }),
    'server/package.json': JSON.stringify({ name: 'mono-server', dependencies: { express: '^4' } }),
    'server/index.js': "import express from 'express';\n",
  });
  const repo = { path: dir, files: ['package.json', 'packages/aql/package.json', 'server/package.json', 'server/index.js'] };
  const units = await workspaceUnits(repo);
  const names = units.map((u) => u.manifest?.name).sort();
  assert.deepEqual(names, ['aql', 'mono-server']);
});
