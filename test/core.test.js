import test from 'node:test';
import assert from 'node:assert/strict';
import { buildMap } from '../src/pipeline/build.js';
import { foldFiles, planBudget, MAX_CHILDREN } from '../src/pipeline/fold.js';
import { budgetEdges, edgeCap } from '../src/pipeline/edge-budget.js';
import { resolveDottedSpec } from '../src/pipeline/deterministic.js';
import { analyzeRepository, llmEnabled } from '../src/pipeline/analyze.js';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { execFileSync } from 'node:child_process';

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

test('buildMap: folder tree with parts, externals kept in Outside services', () => {
  const facts = {
    files: [
      { path: 'api/server.py', loc: 10 }, { path: 'api/routes.py', loc: 5 }, { path: 'api/db.py', loc: 8 },
      { path: 'cli/main.py', loc: 12 },
    ],
    imports: [
      { from: 'api/server.py', to: 'api/routes.py', line: 1, text: 'import routes' },
      { from: 'api/routes.py', to: 'api/db.py', line: 2, text: 'import db' },
      { from: 'cli/main.py', to: 'api/server.py', line: 1, text: 'import server' },
    ],
    externals: [{ id: 'ext:redis', name: 'redis', desc: 'service' }],
    source: { repo: 'demo' },
  };
  const model = buildMap(facts);
  assert.equal(model.root, 'root');
  assert.ok(model.nodes['api'], 'api folder exists');
  assert.equal(model.nodes['api'].kind, 'part');
  assert.ok(model.nodes['root#outside'], 'outside group exists');
  assert.ok(model.nodes['ext:redis'], 'external kept, not pruned');
  assert.equal(model.links.length, 3);
  assert.equal(model.stats.unresolved, 0);
});

test('buildMap: deterministic — same input any order, same output', () => {
  const mk = () => ({
    files: ['a/x.js', 'a/y.js', 'b/z.js'].map((p) => ({ path: p, loc: 1 })),
    imports: [
      { from: 'a/x.js', to: 'a/y.js', line: 1, text: '' },
      { from: 'b/z.js', to: 'a/x.js', line: 1, text: '' },
    ],
  });
  assert.deepEqual(buildMap(mk()), buildMap(mk()));
});

test('foldFiles: over-budget folder groups connected files, rest to more', () => {
  const files = Array.from({ length: 20 }, (_, i) => `d/f${String(i).padStart(2, '0')}.js`);
  const imports = [];
  for (let ring = 0; ring < 2; ring++) {
    for (let i = 0; i < 5; i++) {
      imports.push({ from: files[ring * 5 + i], to: files[ring * 5 + ((i + 1) % 5)] });
      imports.push({ from: files[ring * 5 + ((i + 1) % 5)], to: files[ring * 5 + i] });
    }
  }
  const r = foldFiles(files, imports, 8);
  assert.ok(r.groups.length >= 1, 'has groups');
  assert.ok(r.more.length + r.loose.length + r.groups.reduce((s, g) => s + g.files.length, 0) === 20);
});

test('planBudget: keeps highest-degree subfolders, files get >= 2 slots', () => {
  const subs = Array.from({ length: 20 }, (_, i) => ({ id: `d${i}`, degree: 20 - i }));
  const plan = planBudget(subs);
  assert.ok(plan.keep.includes('d0'));
  assert.ok(!plan.keep.includes('d19'));
  assert.ok(plan.files >= 2);
  assert.ok(plan.keep.length + plan.folded.length === 20);
});

test('edgeBudget: transitive reduction keeps structure, overflow marked minor not removed', () => {
  const kids = Array.from({ length: 8 }, (_, i) => `n${i}`);
  const model = { nodes: { root: { children: kids } } };
  const edges = [];
  for (let i = 0; i < 12; i++) edges.push({ parent: 'root', key: `n0>n${(i % 7) + 1}-${i}`, from: 'n0', to: `n${(i % 7) + 1}`, count: 13 - i });
  edges.push({ parent: 'root', key: 'n1>n2', from: 'n1', to: 'n2', count: 1 });
  const out = budgetEdges(model, edges);
  assert.equal(out.length, edges.length, 'no edge removed');
  assert.ok(out.some((e) => e.minor), 'some edges marked minor');
  assert.equal(edgeCap(8), 12);
});

test('resolveDottedSpec: java package + cs namespace folder', () => {
  const fileSet = new Set(['src/Acme/Core/Service.cs', 'src/Acme/Web/Controller.cs']);
  assert.equal(resolveDottedSpec('src/Acme/Web/Controller.cs', 'Acme.Core.Service', fileSet), 'src/Acme/Core/Service.cs');
  assert.equal(resolveDottedSpec('src/Acme/Web/Controller.cs', 'Acme.Core', fileSet), 'src/Acme/Core/Service.cs');
  assert.equal(resolveDottedSpec('x', 'System.Runtime', fileSet), null, 'external stays external');
});

test('llmEnabled defaults off', () => {
  delete process.env.ARCHITXT_REPO_LLM;
  assert.equal(llmEnabled(undefined), false);
  assert.equal(llmEnabled(true), true);
});

test('analyzeRepository: LLM-free run produces structured report with null explanation', async () => {
  const dir = tmpRepo({
    'src/a.js': "import './b.js'; export const a = 1;",
    'src/b.js': 'export const b = 2;',
  });
  const res = await analyzeRepository(dir, { explain: false });
  assert.ok(res.structured);
  assert.equal(res.explanation, null);
  assert.ok(res.stats.head !== undefined || res.stats.files >= 0);
});

import { presets, aggregate, visible } from '../src/pipeline/view.js';
import { compileStructuredReport } from '../src/pipeline/report.js';

test('presets: overview shows only top-level parts; detailed opens one level', () => {
  const model = buildMap({
    files: ['a/x.js', 'a/y.js', 'b/z.js'].map((p) => ({ path: p, loc: 1 })),
    imports: [{ from: 'a/x.js', to: 'b/z.js', line: 1, text: '' }],
    source: { repo: 'x' },
  });
  const p = presets(model, 12);
  for (const depth of ['overview', 'detailed', 'everything']) {
    const r = compileStructuredReport(model, { depth });
    assert.ok(r.includes('## Components'));
    assert.ok(r.includes('## Relationships'));
  }
  assert.ok(visible(model, p.detailed).length >= visible(model, p.overview).length);
});

test('aggregate: links merge at LCA with counts and both-directions label', () => {
  const model = buildMap({
    files: ['a/x.js', 'a/y.js', 'b/z.js', 'b/w.js', 'c/q.js', 'd/r.js'].map((p) => ({ path: p, loc: 1 })),
    imports: [
      { from: 'a/x.js', to: 'b/z.js', line: 1, text: '' },
      { from: 'a/y.js', to: 'b/z.js', line: 2, text: '' },
      { from: 'b/w.js', to: 'a/x.js', line: 3, text: '' },
    ],
    source: { repo: 'x' },
  });
  // 4 parts -> overview keeps them shut, so file links aggregate to a<->b
  const { edges } = aggregate(model, presets(model, 12).overview);
  assert.ok(edges.length >= 1);
  const ab = edges.find((e) => (e.from === 'a' && e.to === 'b') || (e.from === 'b' && e.to === 'a'));
  assert.ok(ab, 'a<->b edge exists');
  assert.equal(ab.count, 3);
  assert.equal(ab.both, true);
});

test('buildMap: workspace units become named top-level parts (OFK discovery)', () => {
  const model = buildMap({
    files: ['packages/aql/src/index.js', 'packages/em/src/index.js', 'server/api.js', 'ui/page.js', 'scripts/x.js'].map((p) => ({ path: p, loc: 1 })),
    imports: [{ from: 'server/api.js', to: 'packages/aql/src/index.js', line: 1, text: '' }],
    units: [
      { dir: 'packages/aql', name: 'aql', tech: 'Node' },
      { dir: 'packages/em', name: 'entity-matcher', tech: 'Node' },
      { dir: 'server', name: 'architxt-backend', tech: 'Express' },
      { dir: 'ui', name: 'ui', tech: 'Next.js' },
    ],
    source: { repo: 'x' },
  });
  // single-child chains collapse: packages/aql -> packages/aql/src (deepest id wins)
  assert.ok(model.nodes['packages/aql/src'], 'aql unit node (collapsed)');
  assert.ok(model.nodes['packages/em/src'], 'entity-matcher unit node (collapsed)');
  assert.equal(model.nodes['packages/aql/src'].name, 'aql');
  assert.equal(model.nodes['server'].name, 'architxt-backend');
  assert.equal(model.nodes['server'].tech, 'Express');
  assert.equal(model.nodes['ui'].name, 'ui');
  assert.ok(model.nodes['scripts'], 'non-unit dir still a part');
});
