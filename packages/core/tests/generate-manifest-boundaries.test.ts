import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { generateProject } from '../src/generate.ts';
import { discoverManifests } from '../src/manifests.ts';
import type { ProjectConfig } from '../src/protocol.ts';

const workspace = fileURLToPath(new URL('../../../.ocf/core-boundaries-check/', import.meta.url));
const config: ProjectConfig = { schemaVersion: '1.0', stack: 'view', frontend: 'frontend', openapi: 'api/openapi.json' };
const registry = 'frontend/.ocf/generated/registry.ts';
const directory = 'frontend/src/features/articles';
const feature = {
  id: 'view:articles',
  stack: 'view' as const,
  source: { path: `${directory}/feature.json` },
  manifest: {
    schemaVersion: '1.1' as const, id: 'articles', stack: 'view' as const, name: 'Articles',
    description: 'Browse articles', entrypoint: 'index.ts', dependencies: [],
  },
};

function put(root: string, relative: string, content = '') {
  const file = join(root, relative);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
}

function project(t: TestContext) {
  mkdirSync(workspace, { recursive: true });
  const root = mkdtempSync(join(workspace, 'generate-edge-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  put(root, `${directory}/index.ts`, 'export const value = true;');
  put(root, `${directory}/Articles.vue`, '<template>Articles</template>');
  put(root, config.openapi, JSON.stringify({ openapi: '3.1.0', info: { title: 'Test', version: '1' }, paths: {} }));
  return root;
}

test('a feature without manifest routes and without routes.ts generates an empty route table', (t) => {
  const root = project(t);
  assert.deepEqual(generateProject(root, config, [feature], 'write'), {
    artifacts: [{ path: registry, status: 'created' }], diagnostics: [],
  });
  const content = readFileSync(join(root, registry), 'utf8');
  assert.match(content, /export const routes = \[\n\] as const/u);
  assert.match(content, /export const operations = \{\n\} as const;/u);
  assert.deepEqual(generateProject(root, config, [feature], 'check').artifacts, [{ path: registry, status: 'current' }]);
});

test('defineRoute components must be relative lazy imports', (t) => {
  const root = project(t);
  put(root, `${directory}/routes.ts`, [
    'import { defineRoute } from "@orangecode/orangeview";',
    'export const absolute = defineRoute({',
    '  id: "articles.absolute", path: "/articles",',
    '  component: () => import("vue-router"),',
    '});',
  ].join('\n'));
  const result = generateProject(root, config, [feature], 'write');
  assert.equal(result.artifacts.length, 0);
  assert.deepEqual(result.diagnostics.map(({ code }) => code), ['OCF-GEN-ROUTE']);
  assert.match(result.diagnostics[0]?.message ?? '', /relative import: vue-router/u);
  assert.deepEqual(result.diagnostics[0]?.location, { path: `${directory}/routes.ts` });
  assert.equal(existsSync(join(root, registry)), false);
});

test('generation refuses a route whose component import cannot be resolved statically', (t) => {
  const root = project(t);
  put(root, `${directory}/routes.ts`, [
    'import { defineRoute } from "@orangecode/orangeview";',
    'export const broken = defineRoute({ id: "articles.broken", path: "/broken", component: () => import(componentPath) });',
  ].join('\n'));
  const result = generateProject(root, config, [feature], 'write');
  assert.deepEqual(result.artifacts, []);
  assert.deepEqual(result.diagnostics.map(({ code }) => code), ['OCF-GEN-ROUTE']);
  assert.match(result.diagnostics[0]?.message ?? '', /needs a lazy import component/u);
  assert.equal(existsSync(join(root, registry)), false);
  assert.equal(result.diagnostics[0]?.location?.path, `${directory}/routes.ts`);
});

test('manifest discovery reports an entrypoint that does not resolve inside the feature', (t) => {
  const root = project(t);
  put(root, `${directory}/feature.json`, JSON.stringify({
    schemaVersion: '1.1', stack: 'view', id: 'articles', name: 'Articles',
    description: 'Browse articles', entrypoint: 'missing.ts', dependencies: [],
  }));
  const result = discoverManifests(root, { frontend: 'frontend', backend: undefined, openapi: config.openapi });
  assert.deepEqual(result.features.map(({ id }) => id), ['view:articles']);
  const reference = result.diagnostics.find(({ code }) => code === 'OCF-SCHEMA-REFERENCE');
  assert.ok(reference);
  assert.deepEqual(reference.evidence, ['missing.ts']);
  assert.deepEqual(reference.location, { path: `${directory}/feature.json` });
  assert.equal(reference.category, 'schema');
  assert.equal(reference.severity, 'error');
});
