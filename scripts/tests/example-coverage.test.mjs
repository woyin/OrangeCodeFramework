import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { assertSameBytes, remapCoverage, sourceKind } from '../example-coverage.mjs';

test('source identity includes encoding and line endings', () => {
  assert.doesNotThrow(() => assertSameBytes('file.ts', Buffer.from('é\n'), Buffer.from('é\n')));
  assert.throws(() => assertSameBytes('file.ts', Buffer.from('é\n'), Buffer.from('é\r\n')), /file\.ts/);
  assert.throws(() => assertSameBytes('file.ts', Buffer.from([255]), Buffer.from([254])), /file\.ts/);
});

test('remapping preserves zero-count files and counters and rejects unknown paths', () => {
  const original = { path: '/copy/src/a.vue', s: { 0: 0 }, f: { 0: 0 }, b: { 0: [1, 0] } };
  const paths = new Map([[original.path, 'template/src/a.vue']]);
  assert.deepEqual(remapCoverage({ [original.path]: original }, paths), {
    'template/src/a.vue': { ...original, path: 'template/src/a.vue' },
  });
  assert.throws(() => remapCoverage({ [original.path]: original }, new Map()), /Unverified/);
  assert.throws(() => remapCoverage({ [original.path]: { ...original, path: '/other' } }, paths), /Unverified/);
});

test('only type declarations and pure module linkage lack local executable code', () => {
  const require = createRequire(new URL('../../examples/full/frontend/package.json', import.meta.url));
  const ts = require('typescript');
  assert.equal(sourceKind(ts, 'api.ts', 'export interface API {}'), 'type-only');
  assert.equal(sourceKind(ts, 'index.ts', "export { run } from './run'; export type Result = string;"), 'module-linkage');
  assert.equal(sourceKind(ts, 'index.ts', "export { run } from './run'; performSideEffect();"), 'runtime');
  assert.equal(sourceKind(ts, 'status.ts', 'export enum Status { Ready }'), 'runtime');
  assert.equal(sourceKind(ts, 'component.vue', '<template><p>Visible</p></template>'), 'runtime');
});
