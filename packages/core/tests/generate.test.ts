import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { generateProject } from '../src/generate.ts';
import type { ProjectConfig } from '../src/protocol.ts';

const workspace = fileURLToPath(new URL('../../../.ocf/', import.meta.url));
const config: ProjectConfig = { schemaVersion: '1.0', stack: 'view', frontend: 'frontend', openapi: 'api/openapi.json' };
const registry = 'frontend/.ocf/generated/registry.ts';
const path = 'frontend/src/features/articles';
const feature = {
  id: 'view:articles',
  stack: 'view' as const,
  source: { path: `${path}/feature.json` },
  manifest: {
    schemaVersion: '1.1' as const, id: 'articles', stack: 'view' as const, name: 'Articles',
    description: 'Browse articles', entrypoint: 'index.ts', dependencies: [],
    routes: [{ id: 'articles.index', path: '/articles', component: 'Articles.vue' }],
    operations: [{
      id: 'articles.list', handler: 'operations.ts#listArticles', httpOperationId: 'listArticles',
      effects: ['read' as const],
    }],
    rules: [], acceptance: [],
  },
};
const api = { openapi: '3.1.0', info: { title: 'Test', version: '1' }, paths: {} };

function put(root: string, relative: string, content: string) {
  const file = join(root, relative);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
}

function project(t: TestContext) {
  mkdirSync(workspace, { recursive: true });
  const root = mkdtempSync(join(workspace, 'generate-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  put(root, `${path}/Articles.vue`, '<template>Articles</template>');
  put(root, `${path}/operations.ts`, 'export function listArticles() {}');
  put(root, config.openapi, JSON.stringify(api));
  return root;
}

test('produces byte-stable lazy registries and detects drift without writing', (t) => {
  const left = project(t);
  const right = project(t);
  assert.deepEqual(generateProject(left, config, [feature], 'dry-run'), {
    artifacts: [{ path: registry, status: 'missing' }], diagnostics: [],
  });
  assert.equal(existsSync(join(left, 'frontend/.ocf')), false);
  for (const root of [left, right]) {
    assert.deepEqual(generateProject(root, config, [feature], 'write'), {
      artifacts: [{ path: registry, status: 'created' }], diagnostics: [],
    });
  }
  const current = readFileSync(join(left, registry), 'utf8');
  assert.equal(current, readFileSync(join(right, registry), 'utf8'));
  assert.match(current, /component: \(\) => import\("\.\.\/\.\.\/src\/features\/articles\/Articles.vue"\)/);
  assert.match(current, /import\("\.\.\/\.\.\/src\/features\/articles\/operations.ts"\).*\["listArticles"\]/);
  assert.match(current, /listArticles/);
  assert.equal(generateProject(left, config, [feature], 'check').artifacts[0]?.status, 'current');
  put(left, registry, current + '// drift\n');
  const check = generateProject(left, config, [feature], 'check');
  assert.equal(check.artifacts[0]?.status, 'stale');
  assert.equal(readFileSync(join(left, registry), 'utf8'), current + '// drift\n');
  assert.equal(generateProject(left, config, [feature], 'write').artifacts[0]?.status, 'updated');
  assert.equal(readFileSync(join(left, registry), 'utf8'), current);
});

test('discovers exported routes deterministically when the manifest omits routes', (t) => {
  const left = project(t);
  const right = project(t);
  const { routes: _routes, ...manifest } = feature.manifest;
  const auto = { ...feature, manifest };
  const routeSource = (definitions: string[]) => [
    `import { defineRoute as route } from '@orangecode/orangeview';`,
    `const ignored = route({});`,
    ...definitions,
  ].join('\n');
  const definitions = [
    `export const later = route({ id: 'articles.z', path: '/z', component: () => import('./Articles.vue') });`,
    `export const earlier = route({ id: 'articles.a', path: '/a', component: () => import('./Articles.vue'), permission: 'read' });`,
  ];
  put(left, `${path}/routes.ts`, routeSource(definitions));
  put(right, `${path}/routes.ts`, routeSource([...definitions].reverse()));
  for (const root of [left, right]) {
    assert.deepEqual(generateProject(root, config, [auto], 'write'), {
      artifacts: [{ path: registry, status: 'created' }], diagnostics: [],
    });
    assert.deepEqual(generateProject(root, config, [auto], 'check'), {
      artifacts: [{ path: registry, status: 'current' }], diagnostics: [],
    });
  }
  const result = readFileSync(join(left, registry), 'utf8');
  assert.equal(result, readFileSync(join(right, registry), 'utf8'));
  assert.match(result, /name: "articles.a".*import\("\.\.\/\.\.\/src\/features\/articles\/Articles.vue"\).*"permission":"read"/);
  assert.match(result, /name: "articles.z"/);
  assert.ok(result.indexOf('articles.a') < result.indexOf('articles.z'));

  assert.deepEqual(generateProject(left, config, [feature], 'write'), {
    artifacts: [{ path: registry, status: 'updated' }], diagnostics: [],
  });
  const explicit = readFileSync(join(left, registry), 'utf8');
  assert.match(explicit, /name: "articles.index"/);
  assert.doesNotMatch(explicit, /name: "articles\.[az]"/);
});

test('refuses unsafe route references and duplicate effective routes', (t) => {
  const root = project(t);
  const bad = structuredClone(feature);
  const [route] = bad.manifest.routes;
  assert.ok(route);
  route.path = '//outside';
  assert.equal(generateProject(root, config, [bad], 'write').diagnostics[0]?.code, 'OCF-GEN-ROUTE');
  route.path = '/ARTICLES/';
  route.id = 'articles.alias';
  assert.equal(generateProject(root, config, [feature, bad], 'write').diagnostics[0]?.code, 'OCF-GEN-DUPLICATE');
  route.path = '/other';
  route.component = '../outside.vue';
  assert.equal(generateProject(root, config, [bad], 'write').diagnostics[0]?.code, 'OCF-GEN-SOURCE');
  assert.equal(existsSync(join(root, registry)), false);
});

test('named route exports are lazy and registry order follows stable IDs', (t) => {
  const root = project(t);
  const alternate = structuredClone(feature);
  alternate.id = 'view:alternate';
  alternate.manifest.id = 'alternate';
  alternate.manifest.routes = [{ id: 'alternate.page', path: '/alt', component: 'operations.ts#listArticles' }];
  alternate.manifest.operations = [];

  assert.equal(generateProject(root, config, [feature, alternate], 'write').diagnostics.length, 0);
  const result = readFileSync(join(root, registry), 'utf8');
  assert.ok(result.indexOf('alternate.page') < result.indexOf('articles.index'));
  assert.match(result, /component: \(\) => import\("\.\.\/\.\.\/src\/features\/articles\/operations.ts"\)\.then/);
  assert.equal(generateProject(root, config, [alternate, feature], 'check').artifacts[0]?.status, 'current');
});

test('preserves authored files and refuses output symlinks', (t) => {
  const root = project(t);
  const outside = project(t);
  put(root, registry, '// authored\n');
  assert.equal(generateProject(root, config, [feature], 'write').diagnostics[0]?.code, 'OCF-GEN-OWNERSHIP');
  assert.equal(readFileSync(join(root, registry), 'utf8'), '// authored\n');

  rmSync(join(root, 'frontend/.ocf'), { recursive: true });
  symlinkSync(outside, join(root, 'frontend/.ocf'), 'junction');
  assert.equal(generateProject(root, config, [feature], 'write').diagnostics[0]?.code, 'OCF-GEN-PATH');
  assert.equal(existsSync(join(outside, 'generated/registry.ts')), false);
});

test('regenerates Go models from local contract with the pinned generator', (t) => {
  const root = project(t);
  const serve: ProjectConfig = { schemaVersion: '1.0', stack: 'serve', openapi: config.openapi, backend: 'backend' };
  const target = 'backend/internal/generated/articles.gen.go';
  mkdirSync(join(root, 'backend'));
  const sampleContract = fileURLToPath(new URL('../../create-ocf/templates/common/api/openapi.json', import.meta.url));
  put(root, config.openapi, readFileSync(sampleContract, 'utf8'));

  assert.deepEqual(generateProject(root, serve, [], 'write'), {
    artifacts: [{ path: target, status: 'created' }], diagnostics: [],
  });
  const first = readFileSync(join(root, target), 'utf8');
  assert.match(first, /type Article struct/);
  assert.equal(generateProject(root, serve, [], 'check').artifacts[0]?.status, 'current');

  const altered = JSON.parse(readFileSync(sampleContract, 'utf8'));
  altered.components.schemas.Article.properties.body = { type: 'string' };
  put(root, config.openapi, JSON.stringify(altered));
  assert.equal(generateProject(root, serve, [], 'check').artifacts[0]?.status, 'stale');
  assert.equal(readFileSync(join(root, target), 'utf8'), first);

  altered.components.schemas.Article = { $ref: 'external.json#/Article' };
  put(root, config.openapi, JSON.stringify(altered));
  assert.equal(generateProject(root, serve, [], 'write').diagnostics[0]?.code, 'OCF-GEN-OPENAPI');
  assert.equal(readFileSync(join(root, target), 'utf8'), first);

  put(root, config.openapi, 'null');
  assert.equal(generateProject(root, serve, [], 'write').diagnostics[0]?.code, 'OCF-GEN-OPENAPI');

  put(root, config.openapi, JSON.stringify({
    ...api, components: { schemas: { Broken: { $ref: '#/components/schemas/Missing' } } },
  }));
  assert.equal(generateProject(root, serve, [], 'write').diagnostics[0]?.code, 'OCF-GEN-TOOL');
  assert.equal(readFileSync(join(root, target), 'utf8'), first);
});
