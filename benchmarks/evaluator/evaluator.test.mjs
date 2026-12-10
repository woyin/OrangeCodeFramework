import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const runner = fileURLToPath(new URL('./evaluator.mjs', import.meta.url));

function run(...args) {
  const result = spawnSync(process.execPath, [runner, ...args], { encoding: 'utf8' });
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  return result;
}

test('passing fixture satisfies all dry-run checks and records no experimental run', () => {
  const result = run('pass');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  assert.deepEqual(JSON.parse(result.stdout), {
    mode: 'dry-run',
    experimentStatus: 'NOT_RUN',
    fixture: 'pass',
    fullSuccess: true,
    acceptance: [
      { id: 'SMOKE-01', status: 'pass' },
      { id: 'SMOKE-02', status: 'pass' },
    ],
  });
});

test('failing fixture reports a mismatch and retains results for both checks', () => {
  const result = run('fail');
  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.stderr, '');
  assert.deepEqual(JSON.parse(result.stdout), {
    mode: 'dry-run',
    experimentStatus: 'NOT_RUN',
    fixture: 'fail',
    fullSuccess: false,
    acceptance: [
      { id: 'SMOKE-01', status: 'fail' },
      { id: 'SMOKE-02', status: 'pass' },
    ],
  });
});

test('only the named offline fixtures can be selected', () => {
  for (const args of [[], ['unknown'], ['pass', 'fail']]) {
    const result = run(...args);
    assert.equal(result.status, 2, result.stderr);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /Usage:/);
  }
});
