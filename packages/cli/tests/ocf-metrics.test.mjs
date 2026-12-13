import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { workspace } from './workspace.mjs';

const cli = fileURLToPath(new URL('../ocf.mjs', import.meta.url));
const manifest = 'frontend/src/features/articles/feature.json';

function run(cwd, ...args) {
  return spawnSync(process.execPath, [cli, ...args], { cwd, encoding: 'utf8' });
}

function output(result, status = 0) {
  assert.equal(result.status, status, result.stderr || result.stdout);
  assert.notEqual(result.stdout, '');
  return JSON.parse(result.stdout);
}

function project(t) {
  const parent = workspace(t, 'ocf-metrics-');
  const initialized = run(parent, 'init', '--stack', 'view', '--dir', 'starter');
  assert.equal(initialized.status, 0, initialized.stderr);
  return join(parent, 'starter');
}

function sum(counts) {
  return Object.values(counts).reduce((total, count) => total + count, 0);
}

test('metrics report deterministic graph evidence and no fabricated provider data', (t) => {
  const cwd = project(t);
  const metrics = output(run(cwd, 'metrics', '--json'));
  const scan = output(run(cwd, 'scan', '--json'));

  assert.equal(metrics.schemaVersion, '1.0');
  assert.equal(metrics.revision, scan.revision);
  assert.deepEqual(metrics.featureCount, { total: 1, serve: 0, view: 1 });
  assert.equal(metrics.providerTokenUsage, null);
  assert.equal(metrics.manifestBytesTotal, readFileSync(join(cwd, manifest)).byteLength);
  assert.equal(sum(metrics.nodeCountsByKind), scan.nodes.length);
  assert.equal(sum(metrics.edgeCountsByCertainty), scan.edges.length);
  assert.equal(metrics.nodeCountsByKind.feature, 1);
  assert.ok(metrics.nodeCountsByKind.symbol > 0);
  assert.ok(metrics.edgeCountsByCertainty.declared > 0);
  assert.deepEqual(Object.keys(metrics.edgeCountsByCertainty), ['declared', 'inferred', 'resolved', 'unknown']);
  assert.deepEqual(Object.keys(metrics.diagnosticCountsBySeverity), ['error', 'info', 'warning']);
  assert.equal(metrics.diagnosticCountsBySeverity.error, 0);

  const repeated = run(cwd, 'metrics', '--json');
  assert.equal(repeated.status, 0, repeated.stderr);
  assert.equal(repeated.stdout.trim(), JSON.stringify(metrics));
});

test('metrics keep human output off the JSON channel and reject invalid arguments', (t) => {
  const cwd = project(t);
  const human = run(cwd, 'metrics');
  assert.equal(human.status, 0, human.stderr);
  assert.match(human.stdout, /^ocf metrics: sha256:[a-f\d]{64}/u);
  assert.equal(human.stdout.includes('{'), false);
  assert.match(human.stdout, /provider token usage: unavailable/u);

  for (const args of [['metrics', 'extra', '--json'], ['metrics', '--unknown', '--json']]) {
    const failed = run(cwd, ...args);
    assert.equal(failed.status, 2, failed.stderr || failed.stdout);
    assert.equal(output(failed, 2).status, 'error');
  }
});

test('metrics treat a missing configuration as an argument error on stderr', (t) => {
  const directory = workspace(t, 'ocf-metrics-empty-');
  const json = run(directory, 'metrics', '--json');
  assert.equal(json.status, 2);
  assert.match(output(json, 2).error.message, /ocf\.config\.json/u);
  const human = run(directory, 'metrics');
  assert.equal(human.status, 2);
  assert.equal(human.stdout, '');
  assert.match(human.stderr, /ocf\.config\.json/u);
});
