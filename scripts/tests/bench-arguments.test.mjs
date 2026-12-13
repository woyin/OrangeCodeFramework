import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rmdir, unlink, writeFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));

function bench(args, expectedStatus) {
  const result = spawnSync(process.execPath, ['scripts/bench.mjs', ...args], {
    cwd: root,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 5000,
  });
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  assert.equal(result.status, expectedStatus, result.stderr || result.stdout);
  assert.equal(result.stdout, '', 'failed invocation must not publish a receipt');
  return result.stderr;
}

async function scratch(t) {
  const parent = join(root, '.ocf');
  try {
    await mkdir(parent);
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  const dir = await mkdtemp(join(parent, 'bench-arguments-'));
  t.after(async () => {
    for (const name of await readdir(dir)) await unlink(join(dir, name));
    await rmdir(dir);
  });
  return dir;
}

test('an unknown command reports usage on stderr even in JSON mode', () => {
  const stderr = bench(['unknown-bench-command', '--json'], 2);
  assert.equal(stderr.split('\n')[0], 'unknown command: unknown-bench-command');
  assert.match(stderr, /^Usage: node scripts\/bench\.mjs/m);
});

test('qualify rejects missing inputs and invalid evaluator timeouts without creating a receipt', async (t) => {
  const dir = await scratch(t);
  const target = ['--arm', 'B', '--base-url', 'http://127.0.0.1:1'];
  const cases = [
    [target.slice(2), /^--arm is required \(B\|E\)/],
    [target.slice(0, 2), /^--base-url is required/],
    [[...target, '--timeout-ms=Infinity'], /^--timeout-ms must be a number/],
    [[...target, '--timeout-ms=0.5'], /^--timeout-ms must be an integer/],
    [[...target, '--timeout-ms=0'], /^--timeout-ms must be >= 1/],
  ];
  for (const [args, diagnostic] of cases) {
    assert.match(bench(['qualify', ...args, '--out', join(dir, 'qualify.json'), '--json'], 2), diagnostic);
  }
  assert.deepEqual(await readdir(dir), []);
});

test('a dry run reports the plan and unknown task on stderr before reading fixtures', async (t) => {
  const dir = await scratch(t);
  const original = JSON.parse(await readFile(join(root, 'benchmark/plan.json'), 'utf8'));
  const taskId = 'unregistered-pilot-task';
  const plan = { ...original, pilot: { ...original.pilot, taskIds: [...original.pilot.taskIds, taskId] } };
  const path = join(dir, 'unregistered-task-plan.json');
  await writeFile(path, JSON.stringify(plan));

  // The plan must fail before the CLI tries to enumerate this regular file as a fixtures directory.
  const stderr = bench(['pilot', '--dry-run', '--plan', path, '--fixtures', path], 1);
  const [message, ...details] = stderr.trimEnd().split('\n');
  assert.match(message, /plan is invalid: 1 problem/);
  assert.deepEqual(JSON.parse(details.join('\n')), {
    plan: relative(root, path).split('\\').join('/'),
    errors: [`plan.pilot.taskIds references unknown task ${taskId}`],
  });
  assert.deepEqual(await readdir(dir), ['unregistered-task-plan.json']);
});

test('reporting fails without a success receipt when the output path is a directory', async (t) => {
  const dir = await scratch(t);
  const existing = join(dir, 'existing.md');
  await writeFile(existing, '# Existing evidence\n');

  const stderr = bench(['report', '--input-dir', join(dir, 'absent'), '--output', dir, '--json'], 1);
  assert.match(stderr, /EISDIR/);
  assert.ok(stderr.includes(dir));
  assert.deepEqual(await readdir(dir), ['existing.md']);
  assert.equal(await readFile(existing, 'utf8'), '# Existing evidence\n');
});
