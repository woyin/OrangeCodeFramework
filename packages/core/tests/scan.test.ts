import assert from 'node:assert/strict';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { buildContext } from '../src/context.ts';
import { checkArchitecture } from '../src/policy.ts';
import { scanProject } from '../src/scan.ts';

const templates = new URL('../../create-ocf/templates/', import.meta.url);
const temporary = fileURLToPath(new URL('../../../.ocf/', import.meta.url));
const config = { schemaVersion: '1.0', stack: 'view', openapi: 'api/openapi.json', frontend: 'frontend' } as const;

function workspace(t: { after: (cleanup: () => void) => void }) {
  mkdirSync(temporary, { recursive: true });
  const root = mkdtempSync(resolve(temporary, 'm2-scan-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  cpSync(new URL('common/api/', templates), resolve(root, 'api'), { recursive: true });
  cpSync(new URL('view/', templates), resolve(root, 'frontend'), {
    recursive: true, filter: (path) => !/(?:node_modules|coverage|dist)$/.test(path),
  });
  return root;
}

test('view starter graph is deterministic across workspaces and tracks file edits and deletion', (t) => {
  const first = workspace(t);
  const second = workspace(t);
  const scan = scanProject(first, config);
  assert.deepEqual(scan.graph.features.map(({ id }) => id), ['view:articles']);
  assert.deepEqual(scanProject(second, config).graph, scan.graph);
  assert.ok(scan.graph.edges.some(({ kind }) => kind === 'consumes_api'));
  const source = resolve(second, 'frontend/src/features/articles/operations.ts');
  writeFileSync(source, readFileSync(source, 'utf8') + '\n// Changed input.\n');
  assert.notEqual(scanProject(second, config).graph.revision, scan.graph.revision);
  rmSync(source);
  const after = scanProject(second, config).graph;
  assert.notEqual(after.revision, scan.graph.revision);
  assert.ok(after.diagnostics.some(({ code }) => code === 'OCF-SCHEMA-REFERENCE'));
});

test('full starter exposes one canonical operation through Go and consumes it through Vue', (t) => {
  const root = workspace(t);
  cpSync(new URL('serve/', templates), resolve(root, 'backend'), { recursive: true });
  const { graph, features } = scanProject(root, { ...config, stack: 'full', backend: 'backend' });
  const contract = (name: string) =>
    JSON.parse(readFileSync(new URL(`../../../contracts/${name}.schema.json`, import.meta.url), 'utf8'));
  const ajv = new Ajv2020({ allErrors: true });
  ajv.addSchema(contract('diagnostic'), 'diagnostic.schema.json');
  const validateGraph = ajv.compile(contract('ir'));
  assert.equal(validateGraph(graph), true, JSON.stringify(validateGraph.errors));
  assert.deepEqual(graph.diagnostics.filter(({ severity }) => severity === 'error'), []);
  assert.deepEqual(checkArchitecture(graph, features), []);
  assert.deepEqual(graph.features.map(({ id }) => id), ['serve:articles', 'view:articles']);
  assert.deepEqual(graph.edges.filter(({ to }) => to === 'api:listArticles').map(({ kind }) => kind).sort(), [
    'consumes_api', 'exposes_api',
  ]);
  const packet = buildContext(root, graph, { target: 'view:articles', level: 3, budgetBytes: 5_000 });
  const validateContext = ajv.compile(contract('context'));
  assert.equal(validateContext(packet), true, JSON.stringify(validateContext.errors));
  assert.equal(packet.bytes, Buffer.byteLength(JSON.stringify(packet)));
  assert.ok(packet.bytes <= 5_000);
});

test('revision ignores symlinks, build outputs, test data and local secrets', (t) => {
  const root = workspace(t);
  const baseline = scanProject(root, config);
  const filenames = [
    'frontend/node_modules/generated.ts', 'frontend/dist/built.js', 'frontend/.ocf/generated/registry.ts',
    '.git/missing', 'coverage/raw.json', 'test-results/trace.json', 'frontend/.env.local',
    'credentials.json', 'frontend/secrets.toml', 'frontend/local.key',
  ];
  for (const name of filenames) {
    const file = resolve(root, name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, 'ignored');
  }
  const standalone = workspace(t);
  symlinkSync(resolve(standalone, 'frontend'), resolve(root, 'linked'), 'junction');
  assert.deepEqual(scanProject(root, config), baseline);
});

test('invalid or missing OpenAPI input produces a located diagnostic without API edges', (t) => {
  const root = workspace(t);
  const filename = resolve(root, config.openapi);
  for (const invalid of [
    '{', '[]',
    '{"paths":{"/a":{"get":{}}}}',
    '{"paths":{"/a":{"get":{"operationId":""}}}}',
    '{"paths":{"/a":{"get":{"operationId":"dup"}},"/b":{"post":{"operationId":"dup"}}}}',
    '{"paths":{"/a":{"get":{"operationId":"dup","operationId":"again"}}}}',
  ]) {
    writeFileSync(filename, invalid);
    const { graph, stale } = scanProject(root, config);
    assert.equal(stale, false);
    assert.deepEqual(graph.diagnostics.find(({ code }) => code === 'OCF-GRAPH-OPENAPI')?.location, { path: config.openapi });
    assert.ok(graph.diagnostics.some(({ code }) => code === 'OCF-GRAPH-MISSING-API'));
    assert.ok(graph.edges.every(({ kind }) => kind !== 'consumes_api' && kind !== 'uses_contract'));
  }

  rmSync(filename);
  const { graph } = scanProject(root, config);
  assert.ok(graph.diagnostics.some(({ code, message }) => code === 'OCF-GRAPH-OPENAPI' && /does not exist/.test(message)));
});

test('a Go project without its module file reports an analyzer error with relative provenance', (t) => {
  const root = workspace(t);
  mkdirSync(resolve(root, 'backend'));
  const { graph } = scanProject(root, { ...config, stack: 'full', backend: 'backend' });
  assert.deepEqual(graph.diagnostics.find(({ code }) => code === 'OCF-GRAPH-GO-ANALYZER')?.location, { path: 'backend' });
  assert.ok(graph.edges.some(({ kind }) => kind === 'consumes_api'));
});

test('corrupted source references stay as diagnostics at their manifest and never appear as graph targets', (t) => {
  const root = workspace(t);
  const path = 'frontend/src/features/articles/feature.json';
  const filename = resolve(root, path);
  const manifest = JSON.parse(readFileSync(filename, 'utf8'));
  manifest.entrypoint = '../outside.ts';
  manifest.routes[0].component = 'missing.vue';
  manifest.acceptance[0].tests = ['missing.test.ts'];
  writeFileSync(filename, JSON.stringify(manifest));
  const { graph } = scanProject(root, config);
  const issueReferences = graph.diagnostics.filter(({ code }) => code === 'OCF-SCHEMA-REFERENCE');
  assert.deepEqual(issueReferences.flatMap(({ evidence }) => evidence).sort(), [
    '../outside.ts', 'missing.test.ts', 'missing.vue',
  ]);
  assert.ok(issueReferences.every(({ location }) => location?.path === path));
  assert.ok(graph.nodes.every((node) => !['outside.ts', 'missing.test.ts', 'missing.vue'].includes(node.label)));
  assert.ok(graph.edges.every(({ kind, certainty }) =>
    certainty !== 'declared' || (kind !== 'renders' && kind !== 'verifies')));
});

test('standalone Go scan links the full contract with only the server stack enabled', (t) => {
  const root = workspace(t);
  cpSync(new URL('serve/', templates), resolve(root, 'backend'), { recursive: true });
  const { graph } = scanProject(root, {
    schemaVersion: '1.0', stack: 'serve', backend: 'backend', openapi: config.openapi,
  });
  assert.deepEqual(graph.features.map(({ id }) => id), ['serve:articles']);
  assert.deepEqual(graph.diagnostics.filter(({ severity }) => severity === 'error'), []);
  assert.ok(graph.edges.some(({ kind }) => kind === 'exposes_api'));
  assert.ok(graph.edges.every(({ kind }) => kind !== 'consumes_api'));
});
