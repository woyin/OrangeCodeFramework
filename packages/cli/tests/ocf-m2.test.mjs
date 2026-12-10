import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../ocf.mjs', import.meta.url));
const feature = 'view:articles';
const manifest = 'frontend/src/features/articles/feature.json';
const registry = 'frontend/.ocf/generated/registry.ts';

function run(cwd, ...args) {
  return spawnSync(process.execPath, [cli, ...args], { cwd, encoding: 'utf8' });
}

function project(t) {
  const parent = mkdtempSync(fileURLToPath(new URL('.ocf-test-', import.meta.url)));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const initialized = run(parent, 'init', '--stack', 'view', '--dir', 'starter');
  assert.equal(initialized.status, 0, initialized.stderr);
  return join(parent, 'starter');
}

function output(result, status = 0) {
  assert.equal(result.status, status, result.stderr || result.stdout);
  assert.notEqual(result.stdout, '');
  return JSON.parse(result.stdout);
}

test('scan and inspect expose deterministic, qualified feature and symbol results', (t) => {
  const cwd = project(t);
  const scan = output(run(cwd, 'scan', '--json'));
  assert.match(scan.revision, /^sha256:[a-f\d]{64}$/u);
  assert.equal(scan.schemaVersion, '1.0');
  assert.ok(scan.nodes.some((node) => node.id === feature));
  assert.ok(scan.edges.some((edge) => edge.from === feature && edge.kind === 'owns'));

  assert.equal(output(run(cwd, 'inspect', 'app', '--json')).nodes[0].id, feature);
  assert.equal(output(run(cwd, 'inspect', 'feature', 'articles', '--json')).nodes[0].id, feature);
  assert.ok(output(run(cwd, 'inspect', 'symbol', 'listArticles', '--json')).nodes.some((node) => node.source?.symbol === 'listArticles'));
  assert.equal(output(run(cwd, 'scan', '--json')).revision, scan.revision);
});

test('context enforces serialized byte budget and graph includes dependency evidence', (t) => {
  const cwd = project(t);
  const packetResult = run(cwd, 'context', feature, '--level', '2', '--budget-bytes', '4096', '--json');
  const packet = output(packetResult);
  assert.equal(packet.target, feature);
  assert.ok(packet.items.some((item) => item.source?.path === manifest));
  assert.equal(packet.bytes, Buffer.byteLength(packetResult.stdout));
  assert.ok(packet.bytes <= 4096);
  const stale = output(run(cwd, 'context', feature, '--revision', `sha256:${'0'.repeat(64)}`, '--json'));
  assert.equal(stale.stale, true);

  const graph = output(run(cwd, 'graph', feature, '--direction', 'dependencies', '--json'));
  assert.ok(graph.edges.some((edge) => edge.from === feature && edge.certainty === 'declared' && edge.evidence.length > 0));
  assert.deepEqual(output(run(cwd, 'graph', feature, '--json')), graph);
  const reverse = output(run(cwd, 'graph', 'api:listArticles', '--direction', 'dependents', '--json'));
  assert.ok(reverse.nodes.some((node) => node.id === feature || node.featureId === feature));
});

test('generate supports dry-run, write and drift check', (t) => {
  const cwd = project(t);
  const path = join(cwd, registry);
  const dryRun = output(run(cwd, 'generate', '--dry-run', '--json'));
  assert.deepEqual(dryRun.artifacts, [{ path: registry, status: 'missing' }]);
  assert.equal(existsSync(path), false);
  assert.deepEqual(output(run(cwd, 'generate', '--check', '--json'), 1).artifacts, dryRun.artifacts);
  assert.equal(existsSync(path), false);
  assert.deepEqual(output(run(cwd, 'generate', '--json')).artifacts, [{ path: registry, status: 'created' }]);
  const original = readFileSync(path, 'utf8');
  assert.deepEqual(output(run(cwd, 'generate', '--check', '--json')).artifacts, [{ path: registry, status: 'current' }]);
  assert.equal(readFileSync(path, 'utf8'), original);
  writeFileSync(path, original + '\n// outdated generated code\n');
  assert.deepEqual(output(run(cwd, 'generate', '--check', '--json'), 1).artifacts, [{ path: registry, status: 'stale' }]);
  assert.deepEqual(output(run(cwd, 'generate', '--json')).artifacts, [{ path: registry, status: 'updated' }]);
  assert.equal(readFileSync(path, 'utf8'), original);
  writeFileSync(path, 'authored content');
  const unsafe = output(run(cwd, 'generate', '--json'), 1);
  assert.ok(unsafe.diagnostics.some(({ code }) => code === 'OCF-GEN-OWNERSHIP'));
  assert.equal(readFileSync(path, 'utf8'), 'authored content');
});

test('scan and check retain manifest diagnostics and return 1 on validation failures', (t) => {
  const cwd = project(t);
  assert.equal(output(run(cwd, 'check', '--json')).status, 'pass');
  writeFileSync(join(cwd, manifest), '{}');
  for (const command of ['scan', 'check', 'generate']) {
    const failed = output(run(cwd, command, '--json'), 1);
    assert.ok(failed.diagnostics.some((diagnostic) => diagnostic.severity === 'error' && diagnostic.location?.path === manifest));
  }
});

test('impact compares Git revisions and requests full verification for an unindexed change', (t) => {
  const cwd = project(t);
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init');
  git('add', '.');
  git('commit', '-m', 'Initial starter');
  const base = git('rev-parse', 'HEAD');
  writeFileSync(join(cwd, 'change.txt'), 'changed\n');
  git('add', 'change.txt');
  git('commit', '-m', 'Add a new path');
  const impact = output(run(cwd, 'impact', '--base', base, '--head', 'HEAD', '--json'));
  assert.equal(impact.base, base);
  assert.equal(impact.head, git('rev-parse', 'HEAD'));
  assert.deepEqual(impact.changes, [{ path: 'change.txt', status: 'A' }]);
  assert.match(impact.fallbackReason, /Graph contains unresolved dependencies|Git diff includes unindexed paths/u);
});

test('M2 parameter and config errors emit one JSON document and return 2', (t) => {
  const cwd = project(t);
  for (const args of [
    ['generate', '--check', '--dry-run'],
    ['inspect', 'feature'],
    ['inspect', 'app', 'extra'],
    ['context', feature, '--level', 'wrong'],
    ['context', feature, '--level', '1', '--level', '2'],
    ['context', feature, '--level', '5'],
    ['context', feature, '--budget-bytes', '1'],
    ['graph', feature, '--direction', 'outgoing'],
    ['impact', '--base', 'HEAD'],
    ['scan', '--other'],
  ]) {
    assert.equal(output(run(cwd, ...args, '--json'), 2).status, 'error');
  }
  const human = run(cwd, 'graph', feature, '--direction', 'up');
  assert.equal(human.status, 2, human.stderr);
  assert.equal(human.stdout, '');
  assert.match(human.stderr, /Invalid graph direction/u);
  assert.equal(output(run(cwd, 'impact', '--base', 'missing', '--head', 'HEAD', '--json'), 3).status, 'error');
  rmSync(join(cwd, 'ocf.config.json'));
  assert.match(output(run(cwd, 'scan', '--json'), 2).error.message, /ocf\.config\.json/u);
});

test('impact identifies tests from a feature file deleted at head', (t) => {
  const cwd = project(t);
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], {
    cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
  git('init');
  git('add', '.');
  git('commit', '-m', 'Initial starter');
  const base = git('rev-parse', 'HEAD');
  const deleted = 'frontend/src/features/articles/operations.ts';
  git('rm', deleted);
  git('commit', '-m', 'Remove an indexed implementation');
  const result = output(run(cwd, 'impact', '--base', base, '--head', 'HEAD', '--json'));
  assert.deepEqual(result.changes, [{ path: deleted, status: 'D' }]);
  assert.ok(result.affected.includes(`file:${deleted}`));
  assert.ok(result.tests.includes('file:frontend/src/features/articles/operations.test.ts'));
});


test('an unscannable historical commit triggers conservative impact reporting', (t) => {
  const cwd = project(t);
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], {
    cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
  const config = join(cwd, 'ocf.config.json');
  const original = readFileSync(config);
  writeFileSync(config, '{}');
  git('init');
  git('add', '.');
  git('commit', '-m', 'Historical configuration');
  const base = git('rev-parse', 'HEAD');
  writeFileSync(config, original);
  git('add', 'ocf.config.json');
  git('commit', '-m', 'Supported configuration');
  const result = output(run(cwd, 'impact', '--base', base, '--head', 'HEAD', '--json'));
  assert.equal(result.fallbackReason, 'Base graph is unavailable');
});
