import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { analyzeView } from '../src/analyze-view.ts';

function workspace(test: TestContext, files: Record<string, string>) {
  const parent = fileURLToPath(new URL('../../../.ocf/core-boundaries-check/', import.meta.url));
  mkdirSync(parent, { recursive: true });
  const root = mkdtempSync(join(parent, 'view-edge-'));
  test.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [path, text] of Object.entries(files)) {
    const file = join(root, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
  }
  return root;
}

test('a block-bodied route resolves only when its single return imports the component', (t) => {
  const root = workspace(t, {
    'frontend/src/features/articles/ArticleList.vue': '<template><p>Article list</p></template>',
    'frontend/src/features/articles/routes.ts': [
      'import { defineRoute } from "@orangecode/orangeview";',
      'export const blockRoute = defineRoute({ id: "articles.block", path: "/block", component: () => { const name = "./ArticleList.vue"; return name; } });',
      'export const emptyRoute = defineRoute({ id: "articles.empty", path: "/empty", component: () => {} });',
      'export const resolvedRoute = defineRoute({ id: "articles.listed", path: "/listed", component: function () { return import("./ArticleList.vue"); } });',
    ].join('\n'),
  });
  const result = analyzeView(root, 'frontend');
  const unresolved = result.diagnostics.filter(({ message }) => message === 'Route component is not a static lazy import.');
  assert.equal(unresolved.length, 2);
  for (const symbol of ['blockRoute', 'emptyRoute']) {
    assert.ok(result.nodes.some(({ id, kind }) => kind === 'route' && id.endsWith('#' + symbol)));
    assert.ok(result.edges.some(({ from, kind, certainty }) => from === `route:frontend/src/features/articles/routes.ts#${symbol}`
      && kind === 'renders' && certainty === 'unknown'));
  }
  const resolved = result.nodes.find(({ id }) => id.endsWith('#resolvedRoute'));
  assert.ok(resolved);
  assert.ok(result.edges.some(({ from, to, kind, certainty }) => from === resolved.id
    && to === 'file:frontend/src/features/articles/ArticleList.vue' && kind === 'renders' && certainty === 'resolved'));
  assert.deepEqual(analyzeView(root, 'frontend'), result);
});

test('operation indexing keeps static arrays and omits arrays with computed entries', (t) => {
  const path = 'frontend/src/features/articles/operations.ts';
  const root = workspace(t, {
    [path]: [
      'import { defineOperation } from "@orangecode/orangeview";',
      'const target = "articles.read";',
      'export const read = defineOperation({ id: "articles.read", effects: ["read"] });',
      'export const edit = defineOperation({ id: "articles.edit", effects: ["write"], invalidates: [target] });',
      'export const computed = defineOperation({ id: "articles.computed", effects: [target] });',
      'export const { unpacked } = defineOperation({ id: "articles.unpacked" });',
    ].join('\n'),
  });
  const { nodes, edges } = analyzeView(root, 'frontend');
  const operations = nodes.filter(({ kind }) => kind === 'operation');
  assert.deepEqual(operations.map(({ label, metadata }) => ({ label, metadata })), [
    { label: 'articles.computed', metadata: { id: 'articles.computed' } },
    { label: 'articles.edit', metadata: { id: 'articles.edit', effects: ['write'] } },
    { label: 'articles.read', metadata: { id: 'articles.read', effects: ['read'] } },
  ]);
  assert.equal(edges.some(({ kind }) => kind === 'invalidates'), false);
});
