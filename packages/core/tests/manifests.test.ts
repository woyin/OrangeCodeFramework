import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { discoverManifests } from '../src/manifests.ts';
import { parseStrictJson, safeWorkspacePath } from '../src/paths.ts';

const config = { frontend: 'frontend', backend: 'backend', openapi: 'api/openapi.json' };
const view = 'frontend/src/features/articles';
const serve = 'backend/internal/features/articles';
const manifest = {
  schemaVersion: '1.1',
  stack: 'view',
  id: 'articles',
  name: 'Articles',
  description: 'Read articles',
  entrypoint: 'index.ts',
  publicSymbols: ['list'],
  dependencies: [],
  routes: [{ id: 'articles.index', path: '/articles', component: 'ArticleList.vue' }],
  operations: [{ id: 'articles.list', handler: 'index.ts#list', effects: ['read'] }],
  rules: [],
  acceptance: [{ id: 'OV-01', description: 'List the articles', tests: ['list.test.ts'] }],
};

function workspace(t: TestContext) {
  const root = mkdtempSync(fileURLToPath(new URL('.manifest-test-', import.meta.url)));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  mkdirSync(join(root, 'backend'));
  mkdirSync(join(root, 'frontend'));
  return root;
}

function write(root: string, path: string, text = '') {
  const location = join(root, path);
  mkdirSync(dirname(location), { recursive: true });
  writeFileSync(location, text);
}

function feature(root: string, directory: string, data: Record<string, unknown> = manifest) {
  write(root, `${directory}/feature.json`, JSON.stringify(data));
  for (const file of ['index.ts', 'list.test.ts', 'ArticleList.vue']) write(root, `${directory}/${file}`);
}

test('finds qualified, stack-local manifests with deterministic logical provenance', (t) => {
  const root = workspace(t);
  feature(root, view);
  const { routes: _routes, ...serveManifest } = manifest;
  feature(root, serve, { ...serveManifest, stack: 'serve' });
  write(root, 'frontend/node_modules/package/feature.json', 'ignored');
  write(root, 'frontend/.ocf/feature.json', 'ignored');
  const report = discoverManifests(root, config);
  assert.deepEqual(report.diagnostics, []);
  assert.deepEqual(report.features.map(({ id, stack, source }) => ({ id, stack, source })), [
    { id: 'serve:articles', stack: 'serve', source: { path: `${serve}/feature.json` } },
    { id: 'view:articles', stack: 'view', source: { path: `${view}/feature.json` } },
  ]);
  assert.equal(report.features[1]?.manifest.operations?.[0]?.handler, 'index.ts#list');
});

test('reports duplicate JSON keys and invalid, unknown or mismatched manifest fields', (t) => {
  const root = workspace(t);
  const paths = ['wrong-key', 'future', 'wrong-stack', 'duplicate', 'malformed'];
  feature(root, `frontend/${paths[0]}`, { ...manifest, script: 'untrusted' });
  feature(root, `frontend/${paths[1]}`, { ...manifest, schemaVersion: '2.0' });
  const { routes: _routes, ...serveManifest } = manifest;
  feature(root, `frontend/${paths[2]}`, { ...serveManifest, stack: 'serve' });
  write(root, `frontend/${paths[3]}/feature.json`, '{"id":"first","\\u0069d":"second"}');
  write(root, `frontend/${paths[4]}/feature.json`, '{');

  const report = discoverManifests(root, config);
  assert.deepEqual(report.features, []);
  assert.deepEqual(report.diagnostics.map(({ code }) => code), [
    'OCF-SCHEMA-JSON',
    'OCF-SCHEMA-MANIFEST',
    'OCF-SCHEMA-JSON',
    'OCF-SCHEMA-MANIFEST',
    'OCF-SCHEMA-STACK',
  ]);
});

test('rejects missing, unsafe and non-file references and never follows symlinks', (t) => {
  const root = workspace(t);
  feature(root, view, {
    ...manifest,
    entrypoint: '../outside.ts',
    routes: [{ ...manifest.routes[0], component: './index.ts' }],
    operations: [{ ...manifest.operations[0], handler: 'missing.ts#list' }],
    acceptance: [{ ...manifest.acceptance[0], tests: ['symlink', 'folder', 'index.ts#'] }],
  });
  write(root, 'outside.ts');
  mkdirSync(join(root, view, 'folder'));
  symlinkSync(join(root, 'outside.ts'), join(root, view, 'symlink'));
  symlinkSync(join(root, view), join(root, 'frontend', 'link'), 'junction');
  const report = discoverManifests(root, config);
  assert.equal(report.diagnostics.filter(({ code }) => code === 'OCF-SCHEMA-REFERENCE').length, 6);
  assert(report.diagnostics.every(({ location }) => location?.path === `${view}/feature.json`));
});

test('reports duplicate feature, route, operation, rule and acceptance identifiers', (t) => {
  const root = workspace(t);
  feature(root, view, {
    ...manifest,
    operations: [...manifest.operations, { ...manifest.operations[0], handler: 'index.ts#other' }],
    rules: [
      { id: 'ART-01', description: 'First', enforcedBy: ['frontend'] },
      { id: 'ART-01', description: 'Second', enforcedBy: ['frontend'] },
    ],
    acceptance: [...manifest.acceptance, { ...manifest.acceptance[0], description: 'Another' }],
  });
  feature(root, 'frontend/another');
  const report = discoverManifests(root, config);
  assert.deepEqual(report.diagnostics.map(({ code }) => code), Array(7).fill('OCF-SCHEMA-DUPLICATE'));
  assert.deepEqual(report.diagnostics.map(({ message }) => message), [
    'Duplicate feature: view:articles',
    'Duplicate route ID: articles.index',
    'Duplicate route path: /articles',
    'Duplicate operation: articles.list',
    'Duplicate operation: articles.list',
    'Duplicate rule: ART-01',
    'Duplicate acceptance: OV-01',
  ]);
});

test('rejects unsafe workspace paths before filesystem access', (t) => {
  const root = workspace(t);
  for (const path of ['', '/absolute', '../escape', 'path\\escape', 'https://example.com', 'path//empty', 'path/./dot', '$(thing)']) {
    assert.throws(() => safeWorkspacePath(root, path), /workspace-relative/);
  }
  assert.equal(safeWorkspacePath(root, 'frontend', 'directory'), join(root, 'frontend'));
  assert.throws(() => safeWorkspacePath(root, 'frontend'), /regular file/);
});

test('strict JSON accepts nested objects with separate keys and rejects escaped duplicates', () => {
  assert.deepEqual(parseStrictJson('{"a":[{"k":"{} \\"kept\\""},{"k":2}]}'), {
    a: [{ k: '{} "kept"' }, { k: 2 }],
  });
  assert.throws(() => parseStrictJson('{"x":{"id":1,"\\u0069d":2}}'), /Duplicate JSON key: id/);
});
