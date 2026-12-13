import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { analyzeView } from '../src/analyze-view.ts';

function workspace(test: TestContext, files: Record<string, string>) {
  const parent = fileURLToPath(new URL('../../../.ocf/', import.meta.url));
  mkdirSync(parent, { recursive: true });
  const root = mkdtempSync(join(parent, 'view-index-'));
  test.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [path, text] of Object.entries(files)) {
    const file = join(root, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
  }
  return root;
}

test('resolves configured aliases, reexports, calls and Vue render edges', (t) => {
  const root = workspace(t, {
    'frontend/tsconfig.json': JSON.stringify({ compilerOptions: {
      module: 'ESNext', moduleResolution: 'Bundler', paths: { '@/*': ['./src/*'] },
    } }),
    'frontend/src/service.ts': 'export function load() { return "ready"; }',
    'frontend/src/index.ts': 'export { load as getStatus } from "./service";',
    'frontend/src/Child.vue': '<template><p>Child</p></template>',
    'frontend/src/App.vue': [
      '<script setup lang="ts">',
      'import ChildPanel from "@/Child.vue";',
      'import { getStatus } from "@/index";',
      'const result = getStatus();',
      '</script>',
      '<template><main><child-panel />{{ result }}</main></template>',
    ].join('\n'),
  });
  const result = analyzeView(root, 'frontend');
  const app = 'file:frontend/src/App.vue';
  assert.deepEqual(result.diagnostics, []);
  assert.ok(result.nodes.some(({ id, kind }) => id === app && kind === 'component'));
  assert.ok(result.nodes.some(({ id }) => id === 'symbol:frontend/src/index.ts#getStatus'));
  assert.ok(result.edges.some(({ from, to, kind, certainty, evidence }) => from === app
    && to === 'file:frontend/src/Child.vue' && kind === 'renders' && certainty === 'resolved'
    && evidence[0]?.source?.line === 6));
  assert.ok(result.edges.some(({ from, to, kind, evidence }) => from === app
    && to === 'symbol:frontend/src/service.ts#load' && kind === 'calls' && evidence[0]?.source?.line === 4));
  assert.ok(result.edges.some(({ from, to, kind }) => from === app && to === 'file:frontend/src/index.ts' && kind === 'imports'));
  assert.deepEqual(analyzeView(root, 'frontend'), result);
});

test('distinguishes literal dynamic imports from unknown expressions and global components', (t) => {
  const root = workspace(t, {
    'frontend/src/module.ts': 'export const value = 1;',
    'frontend/src/Main.vue': [
      '<script setup lang="ts">',
      'const success = import("./module");',
      'const unresolved = import("./missing");',
      'const dynamic = import(success.moduleName);',
      '</script>',
      '<template><div><component :is="unresolved" /><GlobalPiece /></div></template>',
    ].join('\n'),
  });
  const result = analyzeView(root, 'frontend');
  assert.ok(result.edges.some(({ to, kind, certainty }) => to === 'file:frontend/src/module.ts'
    && kind === 'imports' && certainty === 'resolved'));
  assert.equal(result.edges.filter(({ certainty }) => certainty === 'unknown').length, 5);
  assert.equal(result.diagnostics.length, 5);
  assert.ok(result.edges.every(({ from, to }) => result.nodes.some(({ id }) => id === from)
    && result.nodes.some(({ id }) => id === to)));
});

test('keeps TypeScript configuration inheritance and source reads inside the frontend', (t) => {
  const root = workspace(t, {
    'outside.ts': 'export function hidden() {}',
    'outside.json': '{"compilerOptions":{"paths":{"x":["./outside.ts"]}}}',
    'frontend/tsconfig.json': '{"extends":"../outside.json"}',
    'frontend/main.ts': 'import { hidden } from "./linked"; hidden();',
  });
  symlinkSync(join(root, 'outside.ts'), join(root, 'frontend/linked.ts'));
  const result = analyzeView(root, 'frontend');
  assert.equal(result.nodes.some(({ id }) => /outside|linked/.test(id)), false);
  assert.ok(result.diagnostics.some(({ code }) => code === 'OCF-GRAPH-TS-CONFIG'));
  assert.ok(result.edges.some(({ certainty }) => certainty === 'unknown'));
});

test('indexes exported defineRoute and defineOperation declarations', (t) => {
  const root = workspace(t, {
    'frontend/src/features/articles/ArticleList.vue': '<template><p>Article list</p></template>',
    'frontend/src/features/articles/routes.ts': [
      'import { defineRoute } from "@orangecode/orangeview";',
      'export const articleListRoute = defineRoute({',
      '  id: "articles.listPage", path: "/admin/articles", permission: "articles.read",',
      '  component: () => import("./ArticleList.vue"),',
      '});',
      'export const articleDetailRoute = defineRoute({',
      '  id: "articles.detailPage", path: "/admin/articles/:id",',
      '  component: () => { return import("./ArticleList.vue"); },',
      '});',
      'const hiddenRoute = defineRoute({ id: "articles.hidden", path: "/hidden", component: () => import("./ArticleList.vue") });',
    ].join('\n'),
    'frontend/src/features/articles/operations.ts': [
      'import * as orangeview from "@orangecode/orangeview";',
      'export const listArticles = orangeview.defineOperation({',
      '  id: "articles.list", httpOperationId: "listArticles", effects: ["read"],',
      '  input: source, output: source, execute: load,',
      '});',
      'export const createArticle = orangeview.defineOperation({',
      '  id: "articles.create", effects: ["write"], invalidates: ["view:articles.list"],',
      '  input: source, output: source, execute: save,',
      '});',
      'export const dynamicArticle = orangeview.defineOperation({ id: "articles.dynamic", effects: [kind] });',
    ].join('\n'),
  });
  const result = analyzeView(root, 'frontend');
  const routeId = 'route:frontend/src/features/articles/routes.ts#articleListRoute';
  const route = result.nodes.find(({ id }) => id === routeId);
  assert.equal(route?.kind, 'route');
  assert.equal(route?.stack, 'view');
  assert.equal(route?.label, 'articles.listPage');
  assert.deepEqual(route?.metadata, { path: '/admin/articles', permission: 'articles.read' });
  assert.equal(route?.source?.path, 'frontend/src/features/articles/routes.ts');
  assert.equal(route?.source?.line, 2);
  assert.equal(route?.source?.symbol, 'articleListRoute');
  assert.ok(result.edges.some(({ from, to, kind, certainty }) => from === 'file:frontend/src/features/articles/routes.ts'
    && to === routeId && kind === 'owns' && certainty === 'declared'));
  assert.ok(result.edges.some(({ from, to, kind, certainty }) => from === routeId
    && to === 'file:frontend/src/features/articles/ArticleList.vue' && kind === 'renders' && certainty === 'resolved'));
  assert.ok(result.nodes.some(({ id, kind }) => id === 'permission:articles.read' && kind === 'permission'));
  assert.ok(result.edges.some(({ from, to, kind }) => from === routeId
    && to === 'permission:articles.read' && kind === 'requires_permission'));
  assert.equal(result.nodes.some(({ id, kind }) => kind === 'route' && id.includes('hiddenRoute')), false);
  assert.equal(result.nodes.some(({ id, kind }) => kind === 'route' && id.endsWith('#articleDetailRoute')), true);

  const operationId = 'operation:frontend/src/features/articles/operations.ts#listArticles';
  const operation = result.nodes.find(({ id }) => id === operationId);
  assert.equal(operation?.kind, 'operation');
  assert.equal(operation?.label, 'articles.list');
  assert.deepEqual(operation?.metadata, { id: 'articles.list', httpOperationId: 'listArticles', effects: ['read'] });
  assert.equal(operation?.source?.line, 2);
  assert.ok(result.edges.some(({ from, to, kind, certainty }) => from === operationId
    && to === 'symbol:frontend/src/features/articles/operations.ts#listArticles' && kind === 'implements'
    && certainty === 'resolved'));
  const created = result.nodes.find(({ id }) => id.endsWith('#createArticle'));
  assert.deepEqual(created?.metadata, {
    id: 'articles.create', effects: ['write'], invalidates: ['view:articles.list'],
  });
  assert.ok(result.edges.some(({ from, to, kind }) => from === created?.id && to === operationId && kind === 'invalidates'));
  const dynamic = result.nodes.find(({ id }) => id.endsWith('#dynamicArticle'));
  assert.deepEqual(dynamic?.metadata, { id: 'articles.dynamic' });
  assert.deepEqual(analyzeView(root, 'frontend'), result);
});

test('keeps unreadable definitions visible as explicit unknown references', (t) => {
  const root = workspace(t, {
    'frontend/src/features/articles/ArticleList.vue': '<template><p>Article list</p></template>',
    'frontend/src/features/articles/routes.ts': [
      'import { defineRoute } from "@orangecode/orangeview";',
      'export const dynamicRoute = defineRoute({ id: routeId, path: "/dynamic", component: () => import("./ArticleList.vue") });',
      'export const eagerRoute = defineRoute({ id: "articles.eager", path: "/eager", component: () => mount() });',
      'export const missingRoute = defineRoute({ id: "articles.gone", path: "/gone", component: () => import("./Gone.vue") });',
    ].join('\n'),
    'frontend/src/features/articles/operations.ts': [
      'import { defineOperation } from "@orangecode/orangeview";',
      'export const nameless = defineOperation({ output: source });',
      'export const lost = defineOperation({ id: "articles.lost", invalidates: ["articles.unknown"] });',
    ].join('\n'),
  });
  const result = analyzeView(root, 'frontend');
  assert.equal(result.nodes.some(({ id, kind }) => kind === 'route' && id.includes('dynamicRoute')), false);
  assert.equal(result.nodes.some(({ id, kind }) => kind === 'operation' && id.includes('nameless')), false);
  assert.ok(result.diagnostics.some(({ message }) => message === 'defineRoute needs static id and path strings.'));
  assert.ok(result.diagnostics.some(({ message }) => message === 'defineOperation needs a static id string.'));
  assert.ok(result.diagnostics.some(({ message }) => message === 'Route component is not a static lazy import.'));
  assert.ok(result.diagnostics.some(({ message }) => message === 'Route component could not be resolved inside the frontend.'));
  assert.ok(result.diagnostics.some(({ message }) => message === 'Invalidation target has no discovered operation.'));
  assert.ok(result.edges.some(({ from, to, kind, certainty }) => from === 'route:frontend/src/features/articles/routes.ts#eagerRoute'
    && to === 'external:view:unknown' && kind === 'renders' && certainty === 'unknown'));
  assert.ok(result.edges.some(({ from, to, kind, certainty }) => from === 'operation:frontend/src/features/articles/operations.ts#lost'
    && to === 'external:view:unknown' && kind === 'invalidates' && certainty === 'unknown'));
});

test('marks an invalidation target with several operations as ambiguous', (t) => {
  const root = workspace(t, {
    'frontend/src/features/articles/operations.ts': [
      'import { defineOperation } from "@orangecode/orangeview";',
      'export const listArticles = defineOperation({ id: "articles.list" });',
    ].join('\n'),
    'frontend/src/features/drafts/operations.ts': [
      'import { defineOperation } from "@orangecode/orangeview";',
      'export const listDrafts = defineOperation({ id: "articles.list" });',
      'export const createDraft = defineOperation({ id: "articles.create", invalidates: ["articles.list"] });',
    ].join('\n'),
  });
  const result = analyzeView(root, 'frontend');
  assert.equal(result.nodes.filter(({ kind }) => kind === 'operation').length, 3);
  assert.ok(result.diagnostics.some(({ message }) => message === 'Invalidation target matches several operations.'));
  assert.equal(result.edges.some(({ kind, certainty }) => kind === 'invalidates' && certainty !== 'unknown'), false);
});
