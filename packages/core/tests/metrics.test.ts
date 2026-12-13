import assert from 'node:assert/strict';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { computeMetrics, metricsFromGraph } from '../src/metrics.ts';
import type { Graph, ProjectConfig } from '../src/protocol.ts';
import { scanProject } from '../src/scan.ts';

const templates = new URL('../../create-ocf/templates/', import.meta.url);
const temporary = fileURLToPath(new URL('../../../.ocf/core-boundaries-check/', import.meta.url));
const config: ProjectConfig = { schemaVersion: '1.0', stack: 'view', openapi: 'api/openapi.json', frontend: 'frontend' };
const manifest = 'frontend/src/features/articles/feature.json';

function workspace(t: { after: (cleanup: () => void) => void }): string {
  mkdirSync(temporary, { recursive: true });
  const root = mkdtempSync(resolve(temporary, 'm5-metrics-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  cpSync(new URL('common/api/', templates), resolve(root, 'api'), { recursive: true });
  cpSync(new URL('view/', templates), resolve(root, 'frontend'), {
    recursive: true, filter: (path) => !/(?:node_modules|coverage|dist)$/u.test(path),
  });
  return root;
}

function total(counts: Record<string, number>): number {
  let sum = 0;
  for (const count of Object.values(counts)) sum += count;
  return sum;
}

test('metrics count real graph evidence and manifest bytes deterministically', (t) => {
  const root = workspace(t);
  const metrics = computeMetrics(root, config);
  const scan = scanProject(root, config);

  assert.equal(metrics.schemaVersion, '1.0');
  assert.equal(metrics.revision, scan.graph.revision);
  assert.deepEqual(metrics.featureCount, { total: 1, serve: 0, view: 1 });
  const manifestBytes = readFileSync(resolve(root, manifest)).byteLength;
  assert.equal(metrics.manifestBytesTotal, manifestBytes);
  const duplicateSources = metricsFromGraph(root, scan.graph, [...scan.features, ...scan.features], []);
  assert.equal(duplicateSources.manifestBytesTotal, manifestBytes);
  assert.equal(metrics.providerTokenUsage, null);
  assert.equal(total(metrics.nodeCountsByKind), scan.graph.nodes.length);
  assert.equal(total(metrics.edgeCountsByCertainty), scan.graph.edges.length);
  assert.equal(metrics.nodeCountsByKind.feature, 1);
  assert.equal(metrics.nodeCountsByKind.route, 1);
  assert.ok((metrics.edgeCountsByCertainty.declared ?? 0) > 0);
  assert.deepEqual(Object.keys(metrics.edgeCountsByCertainty), ['declared', 'inferred', 'resolved', 'unknown']);
  assert.deepEqual(Object.keys(metrics.diagnosticCountsBySeverity), ['error', 'info', 'warning']);
  assert.deepEqual(Object.keys(metrics.nodeCountsByKind), Object.keys(metrics.nodeCountsByKind).slice().sort());
  assert.equal(metrics.diagnosticCountsBySeverity.error, 0);

  assert.deepEqual(computeMetrics(root, config), metrics);
  assert.equal(JSON.stringify(computeMetrics(root, config)), JSON.stringify(metrics));
});

test('manifest bytes follow UTF-8 length rather than character count', (t) => {
  const root = workspace(t);
  const before = computeMetrics(root, config).manifestBytesTotal;
  const file = resolve(root, manifest);
  const source = readFileSync(file, 'utf8');
  const addition = '文章';
  writeFileSync(file, source.replace('Display an article list', 'Display ' + addition + 'an article list'));
  const after = computeMetrics(root, config).manifestBytesTotal;
  const expected = before - Buffer.byteLength(source) + Buffer.byteLength(readFileSync(file, 'utf8'));
  assert.equal(after, expected);
  assert.equal(after - before, Buffer.byteLength(addition));
  assert.equal(Buffer.byteLength(addition), 6);
});

test('metrics report diagnostic severities from the same checks the CLI uses', (t) => {
  const root = workspace(t);
  writeFileSync(resolve(root, manifest), '{}');
  const metrics = computeMetrics(root, config);
  assert.ok((metrics.diagnosticCountsBySeverity.error ?? 0) >= 1);
  assert.equal(total(metrics.diagnosticCountsBySeverity), (metrics.diagnosticCountsBySeverity.error ?? 0)
    + (metrics.diagnosticCountsBySeverity.warning ?? 0) + (metrics.diagnosticCountsBySeverity.info ?? 0));
  assert.equal(metrics.featureCount.total, 0);
});

test('counting reports zeros for absent kinds and certainties without inventing data', (t) => {
  const root = workspace(t);
  const graph: Graph = {
    schemaVersion: '1.0',
    revision: 'sha256:' + 'c'.repeat(64),
    features: [{ id: 'serve:articles', stack: 'serve', source: { path: manifest } }],
    nodes: [
      { id: 'serve:articles', kind: 'feature', stack: 'serve', label: 'Articles', source: { path: manifest } },
      { id: 'external:dynamic', kind: 'external', stack: 'shared', label: 'Dynamic import' },
    ],
    edges: [{
      from: 'serve:articles', to: 'external:dynamic', kind: 'imports', certainty: 'unknown',
      evidence: [{ reason: 'Dynamic import' }],
    }],
    diagnostics: [],
  };
  const metrics = metricsFromGraph(root, graph, [], []);
  assert.equal(metrics.revision, graph.revision);
  assert.deepEqual(metrics.featureCount, { total: 1, serve: 1, view: 0 });
  assert.equal(metrics.manifestBytesTotal, 0);
  assert.equal(metrics.nodeCountsByKind.feature, 1);
  assert.equal(metrics.nodeCountsByKind.external, 1);
  assert.equal(metrics.nodeCountsByKind.file, 0);
  assert.equal(metrics.edgeCountsByCertainty.unknown, 1);
  assert.equal(metrics.edgeCountsByCertainty.declared, 0);
  assert.equal(metrics.diagnosticCountsBySeverity.error, 0);
  assert.equal(metrics.providerTokenUsage, null);
});
