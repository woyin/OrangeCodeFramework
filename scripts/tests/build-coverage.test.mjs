import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { projectCoverage } from '../build-coverage.mjs';

const path = resolve(import.meta.dirname, '../../.ocf/fixture/routes.ts');
const source = 'const label = "路由🧪";\r\nexport const route = { load: () => label };\r\n';
const start = source.indexOf('() =>');
const functions = [
  { functionName: '', isBlockCoverage: true, ranges: [{ startOffset: 0, endOffset: source.length, count: 1 }] },
  { functionName: 'load', isBlockCoverage: false, ranges: [{ startOffset: start, endOffset: start + '() => label'.length, count: 0 }] },
];

test('rejects byte drift in same-length sources and in line endings', async () => {
  for (const original of [source.replace('路由', '配置'), source.replaceAll('\r\n', '\n')]) {
    await assert.rejects(projectCoverage(path, Buffer.from(original), source, functions), /byte mismatch/);
  }
  await assert.rejects(projectCoverage(path, Buffer.from(source), source, []), /No V8 ranges/);
});

test('keeps an uncalled loader at zero on a line with an executed declaration', async () => {
  const entry = await projectCoverage(path, Buffer.from(source), source, functions);
  assert.equal(entry.path, path);
  assert.ok(Object.values(entry.s).some((hits) => hits > 0));
  assert.deepEqual(Object.values(entry.f), [0]);
  assert.equal(Object.entries(entry.statementMap).some(([id, { start }]) =>
    start.line === 2 && entry.s[id] === 0), true);
});

test('projects a directly exported build configuration at its original offset', async () => {
  const config = 'export default defineConfig({});\n';
  const entry = await projectCoverage(path, Buffer.from(config), config, [{
    functionName: '',
    isBlockCoverage: true,
    ranges: [{ startOffset: 0, endOffset: config.length, count: 3 }],
  }]);
  assert.deepEqual(Object.values(entry.s), [3]);
  assert.deepEqual(entry.statementMap[0].start, { line: 1, column: config.indexOf('defineConfig') });
});
