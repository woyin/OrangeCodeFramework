import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import addFormats from 'ajv-formats';
import Ajv2020 from 'ajv/dist/2020.js';

import { executePilot, executeRun, prepare as prepareRun, runDescriptor } from '../pilot-runner.mjs';

const repo = fileURLToPath(new URL('../../', import.meta.url));
const cli = (...args) => execFileSync(process.execPath, [join(repo, 'scripts/pilot-runner.mjs'), ...args], { cwd: tmpdir(), encoding: 'utf8' });
const read = (path) => readFileSync(path, 'utf8');
const readJSON = (path) => JSON.parse(read(path));
const plan = readJSON(join(repo, 'benchmark/plan.json'));

function temp(t, parent = tmpdir()) {
  const dir = mkdtempSync(join(parent, 'ocf-pilot-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function prepare(root, arm, task = 'T06') {
  const runId = `pilot-${arm}-${task}-1`;
  const dir = join(root, arm);
  return JSON.parse(cli('prepare-run', '--run-id', runId, '--out-dir', dir, '--json'));
}

test('lists all 18 runs in deterministic seeded order', () => {
  const output = cli('list-matrix', '--json');
  assert.equal(cli('list-matrix', '--json'), output);
  const runs = JSON.parse(output);
  const ids = plan.pilot.arms.flatMap((arm) => plan.pilot.taskIds.flatMap((task) =>
    [1, 2].map((rep) => `pilot-${arm}-${task}-${rep}`),
  ));
  assert.equal(runs.length, 18);
  assert.deepEqual(runs.map(({ runId }) => runId).sort(), ids.toSorted());
  assert.notDeepEqual(runs.map(({ runId }) => runId), ids);
  assert.ok(runs.every(({ seed }) => seed === plan.randomizationSeed));
});

for (const [arm, subpath, nextFunction] of [
  ['B', 'store/articles.go', /func \(s \*Store\) UpdateArticle\([\s\S]*?(?=\nfunc )/],
  ['E', 'features/articles/articles.go', /func update\([\s\S]*?(?=\nfunc )/],
]) {
  test(`prepares a clean T06 workspace and modifies only the content lock for arm ${arm}`, (t) => {
    const path = `backend/internal/${subpath}`;
    const starter = join(repo, 'benchmarks/apps', `arm-${arm.toLowerCase()}`, path);
    const original = read(starter);
    const { workDir, baselinePath, promptPath } = prepare(temp(t), arm);
    const changed = read(join(workDir, path));
    const [before] = original.match(nextFunction);
    const [after] = changed.match(nextFunction);
    assert.match(before, /AND version = \$2/);
    assert.doesNotMatch(after, /AND version =|current.Version != in.ExpectedVersion/);
    const [sql] = after.match(/UPDATE articles[\s\S]*?`/);
    assert.deepEqual([...sql.matchAll(/\$(\d+)/g)].map((match) => Number(match[1])).sort((a, b) => a - b), [1, 2, 3, 4, 5, 6, 7]);
    assert.equal(changed.replace(after, before), original);
    assert.equal(read(starter), original);
    assert.ok(readJSON(baselinePath).files[path]);
    assert.equal(existsSync(join(workDir, '.pilot-baseline.json')), false);
    const copied = readdirSync(workDir, { recursive: true });
    assert.ok(copied.every((path) => !path.split(/[\\/]/).some((part) =>
      ['evaluator', '.git', 'node_modules', 'dist', '.ocf'].includes(part),
    )));
    const prompt = read(promptPath);
    assert.match(prompt, /Restore atomic compare-and-set/);
    if (arm === 'B') {
      assert.match(prompt, /Do not use OCF tools/);
    } else {
      assert.match(prompt, /ocf\.mjs.*context, impact, check, or scan/);
      const frontend = join(workDir, 'frontend');
      const dep = readJSON(join(frontend, 'package.json')).dependencies['@orangecode/orangeview'];
      assert.ok(dep.startsWith('file:'));
      assert.ok(existsSync(resolve(frontend, dep.slice('file:'.length), 'package.json')));
    }
  });
}

for (const [task, expected] of Object.entries({
  T06: [
    'Restore atomic compare-and-set.',
    'PUT /api/v1/articles/{id} with If-Match',
  ],
  T08: [
    'POST /api/v1/articles/{id}/schedule', 'editor/admin role', 'X-CSRF-Token', 'If-Match',
    '{ "scheduledAt": "<RFC3339 UTC>" }', 'past timestamps with 400 VALIDATION_ERROR',
    'author role with 403 FORBIDDEN', 'in_review -> scheduled', 'stores scheduledAt UTC', '200 OK',
    'GET /api/v1/public/articles and GET /api/v1/public/articles/{slug} (404) until published',
    'POST /api/v1/articles/publish-due requires an editor/admin role and X-CSRF-Token',
    'scheduledAt <= now UTC', 'atomically and idempotently', 'safe under concurrent calls',
    'transitions to published once', 'one publish audit event', '200 with { "publishedCount": <int> }',
    'Update OpenAPI, backend, frontend, and tests',
  ],
  T15: [
    'in-place compatibility transition', 'Do not move them to /api/v2',
    'GET /api/v1/me, GET /api/v1/users, POST /api/v1/users, PATCH /api/v1/users/{id}, and the user object from POST /api/v1/auth/login',
    'both name (the new canonical field) and displayName (a deprecated compatibility alias with the identical value)',
    'POST /api/v1/users and PATCH /api/v1/users/{id} must accept either name or displayName',
    'If both are supplied and differ, return 400 VALIDATION_ERROR',
    'Update OpenAPI, backend, frontend, and tests', 'Use name in the frontend while preserving compatibility',
    'document the migration steps in README.md',
  ],
})) {
  test(`freezes the same ${task} wire contract across all arms`, (t) => {
    const root = temp(t);
    const requirements = ['B', 'E', 'E-no-context'].map((arm) => {
      const { promptPath } = prepare(root, arm, task);
      return read(promptPath).split('\n\n')[1];
    });
    assert.deepEqual(requirements, Array(3).fill(requirements[0]));
    for (const detail of expected) assert.ok(requirements[0].includes(detail), detail);
  });
}

for (const arm of ['E', 'E-no-context']) {
  test(`passes ocf check in an isolated workspace outside the repository for arm ${arm}`, (t) => {
    const { workDir, baselinePath } = prepare(temp(t), arm);
    const result = spawnSync(process.execPath, [join(repo, 'packages/cli/ocf.mjs'), 'check', '--json'], {
      cwd: workDir, encoding: 'utf8',
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const report = JSON.parse(result.stdout);
    assert.equal(report.status, 'pass');
    assert.deepEqual(report.diagnostics.filter(({ severity }) => severity === 'error'), []);

    const vendor = 'backend/vendor-local/orangeserve';
    assert.match(read(join(workDir, 'backend/go.mod')),
      /^replace example\.com\/orangecode\/orangeserve => \.\/vendor-local\/orangeserve$/m);
    assert.equal(read(join(workDir, vendor, 'go.mod')), read(join(repo, 'go/orangeserve/go.mod')));
    assert.ok(Object.keys(readJSON(baselinePath).files).every((path) => !path.startsWith(`${vendor}/`)));
  });
}

test('executes an explicit run descriptor with a fake drive without a matrix lookup', async () => {
  const run = {
    runId: 'stage2-E2-E-T05-1', arm: 'E', taskId: 'T05', repetition: 1, seed: 20261209,
  };
  assert.deepEqual(runDescriptor({ ...run, experiment: 'E2', limits: { wallSeconds: 1 } }), run);
  const seen = [];
  const result = await executeRun(run, async (descriptor, budget) => {
    seen.push(descriptor);
    assert.equal(typeof budget.request, 'function');
    assert.equal(typeof budget.tool, 'function');
    const value = await budget.request(
      { maxInputTokens: 10, maxOutputTokens: 10 },
      async ({ maxOutputTokens, signal }) => {
        assert.equal(maxOutputTokens, 10);
        assert.ok(signal instanceof AbortSignal);
        return { inputTokens: 4, outputTokens: 3, value: 'ok' };
      },
    );
    assert.equal(value, 'ok');
    return { text: 'done' };
  });
  assert.deepEqual(seen, [run]);
  assert.equal(result.status, 'completed');
  assert.equal(result.inputTokens, 4);
  assert.equal(result.outputTokens, 3);
  assert.equal(result.value.text, 'done');
});

test('pilot matrix entry still resolves frozen runs and rejects unknown ids', async () => {
  const runs = JSON.parse(cli('list-matrix', '--json'));
  const run = runs.find(({ runId }) => runId === 'pilot-B-T06-1');
  let seen = null;
  const outcome = await executePilot('pilot-B-T06-1', async (descriptor) => {
    seen = descriptor;
    return 'unused';
  });
  assert.deepEqual(seen, run);
  assert.equal(outcome.status, 'completed');
  await assert.rejects(executePilot('pilot-Z-T06-1', async () => 'never'), /Unknown run ID: pilot-Z-T06-1/);
});

test('prepare fails closed for an unknown task or missing source with a reproduce command', (t) => {
  const root = temp(t);
  const run = {
    runId: 'stage2-E2-E-T99-1', arm: 'E', taskId: 'T99', repetition: 1, seed: 20261209,
  };
  const unknownTask = join(root, 'unknown-task');
  assert.throws(() => prepareRun(run, plan, 'plan-hash', unknownTask), (error) => {
    assert.match(error.message, /Missing task definition: T99/);
    assert.match(error.message, /reproduce: node scripts\/pilot-runner\.mjs prepare-run --run-id "stage2-E2-E-T99-1" --out-dir /);
    return true;
  });
  assert.equal(existsSync(unknownTask), false);
  assert.equal(existsSync(`${unknownTask}.pilot-baseline.json`), false);
  assert.equal(existsSync(`${unknownTask}.prompt.txt`), false);

  const unknownArm = join(root, 'unknown-arm');
  assert.throws(() => prepareRun({ ...run, runId: 'stage2-E2-Z-T01-1', arm: 'Z', taskId: 'T01' }, plan, 'plan-hash', unknownArm),
    (error) => {
      assert.match(error.message, /Unknown arm for workspace preparation: Z/);
      assert.match(error.message, /reproduce: node scripts\/pilot-runner\.mjs prepare-run /);
      return true;
    });
  assert.equal(existsSync(unknownArm), false);
});

test('records actual changes and missing usage in a schema-valid v1.1 trace', (t) => {
  const root = temp(t);
  const { runId, workDir, promptPath } = prepare(root, 'E-no-context', 'T15');
  for (const command of ['context', 'inspect', 'graph', 'impact', 'mcp']) {
    assert.ok(read(promptPath).includes(`ocf ${command}`));
  }
  writeFileSync(join(workDir, 'backend/vendor-local/orangeserve/README.md'), '# Dependency edit\n');
  rmSync(join(workDir, 'README.md'));
  writeFileSync(join(workDir, 'new.md'), '# New source\n');
  const manifest = join(workDir, 'ocf.config.json');
  writeFileSync(manifest, `${read(manifest)}\n`);
  const generated = join(workDir, 'frontend/.ocf/generated');
  mkdirSync(generated, { recursive: true });
  writeFileSync(join(generated, 'registry.ts'), '// Generated during build\n');
  writeFileSync(join(generated, '../cache.json'), '{}\n');
  const evalPath = join(root, 'evaluation.json');
  const out = join(root, 'record.json');
  writeFileSync(evalPath, JSON.stringify({ status: 'pass', checks: [{ id: 'T15.01', status: 'pass' }] }));
  cli('record-run', '--run-id', runId, '--arm', 'E-no-context', '--task', 'T15', '--rep', '1',
    '--work-dir', workDir, '--model', 'test-model', '--wall-sec', '12.5', '--tool-calls', '3',
    '--eval-json', evalPath, '--out', out);
  const record = readJSON(out);
  const ajv = addFormats(new Ajv2020({ allErrors: true }));
  const validate = ajv.compile(readJSON(join(repo, 'benchmark/run.schema.json')));
  assert.ok(validate(record), ajv.errorsText(validate.errors));
  assert.equal(record.runId, runId);
  assert.equal(record.wallMs, 12_500);
  assert.equal(record.toolCalls, 3);
  assert.equal(record.fullSuccess, true);
  assert.deepEqual(record.acceptance, [{ id: 'T15.01', status: 'pass', weight: 1, critical: false }]);
  assert.equal(record.authoredFilesChanged, 2);
  assert.equal(record.generatedFilesChanged, 1);
  assert.equal(record.manifestFilesChanged, 1);
  assert.equal(record.usage.inputTokens, null);
  assert.equal(record.usage.outputTokens, null);
  assert.equal(record.usage.totalTokens, null);

  const plan = readJSON(join(repo, 'benchmark/plan.json')).pilot;
  for (const [label, limit, expectedStatus] of [
    ['tokens', ['--prompt-tokens', String(plan.tokenCeiling), '--completion-tokens', '1'], 'budget_exhausted'],
    ['calls', [], 'budget_exhausted'],
    ['wall', [], 'timeout'],
    ['exact', ['--prompt-tokens', String(plan.tokenCeiling - 1), '--completion-tokens', '1'], 'pass'],
  ]) {
    const cappedOut = join(root, label + '.json');
    cli('record-run', '--run-id', runId, '--arm', 'E-no-context', '--task', 'T15', '--rep', '1',
      '--work-dir', workDir, '--model', 'test-model',
      '--wall-sec', String(plan.wallSeconds + Number(label === 'wall')),
      '--tool-calls', String(plan.toolCallCeiling + Number(label === 'calls')),
      '--eval-json', evalPath, '--out', cappedOut, ...limit);
    const capped = readJSON(cappedOut);
    assert.ok(validate(capped), ajv.errorsText(validate.errors));
    assert.equal(capped.status, expectedStatus, label);
    assert.equal(capped.fullSuccess, expectedStatus === 'pass', label);
    assert.deepEqual(capped.acceptance, record.acceptance, label);
  }
});
