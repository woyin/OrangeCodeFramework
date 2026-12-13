import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../ocf.mjs', import.meta.url));
const run = (...args) => spawnSync(process.execPath, [cli, 'explain', ...args], { encoding: 'utf8' });

test('explains known diagnostics without needing a project', () => {
  const result = run('OCF-ARCH-PRIVATE-REFERENCE', '--json');
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {
    schemaVersion: '1.0',
    code: 'OCF-ARCH-PRIVATE-REFERENCE',
    message: 'A cross-feature reference uses a private file or symbol.',
    action: 'Use the target feature entrypoint and a declared public symbol.',
  });
});

test('distinguishes unknown diagnostic codes and missing arguments', () => {
  for (const [args, status] of [
    [['OCF-ARCH-NOT-REGISTERED', '--json'], 1],
    [['--json'], 2],
  ]) {
    const result = run(...args);
    assert.equal(result.status, status, result.stderr);
    assert.equal(JSON.parse(result.stdout).status, 'error');
  }
});
