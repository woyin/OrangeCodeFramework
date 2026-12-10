import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { analyzeView } from '../src/analyze-view.ts';

function workspace(test: TestContext, files: Record<string, string>) {
  const root = mkdtempSync(fileURLToPath(new URL('.view-index-', import.meta.url)));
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
