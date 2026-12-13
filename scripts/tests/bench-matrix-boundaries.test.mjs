import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, rmdir, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { buildExperimentMatrix, validatePlan, validateTasks } from '../bench.mjs';

const repo = new URL('../../', import.meta.url);
const bench = fileURLToPath(new URL('../bench.mjs', import.meta.url));
const readJson = async (path) => JSON.parse(await readFile(new URL(path, repo), 'utf8'));
const [plan, tasks] = await Promise.all([
  readJson('benchmark/plan.json'),
  readJson('benchmark/tasks.json'),
]);

async function scratch(t) {
  const dir = await mkdtemp(join(tmpdir(), 'ocf-bench-matrix-'));
  t.after(async () => {
    for (const name of await readdir(dir)) await unlink(join(dir, name));
    await rmdir(dir);
  });
  return dir;
}

async function writeJson(dir, name, value) {
  const path = join(dir, name);
  await writeFile(path, JSON.stringify(value));
  return path;
}

function invoke(args) {
  // Keep the coverage destination but never inherit model credentials or Node preload options.
  const env = process.env.NODE_V8_COVERAGE
    ? { NODE_V8_COVERAGE: process.env.NODE_V8_COVERAGE }
    : {};
  return new Promise((resolve, reject) => {
    execFile(process.execPath, [bench, ...args], { env, timeout: 10_000 }, (error, stdout, stderr) => {
      const code = error?.code ?? 0;
      if (typeof code !== 'number') return reject(error);
      resolve({ code, stdout, stderr });
    });
  });
}

async function benchJson(args, code = 0) {
  const result = await invoke([...args, '--json']);
  assert.equal(result.code, code, result.stderr || result.stdout);
  assert.equal(result.stderr, '');
  return JSON.parse(result.stdout);
}

test('plan validation reports missing stage objects and invalid protocol headers', () => {
  assert.deepEqual(validatePlan([], tasks), ['plan must be a JSON object']);
  assert.deepEqual(validatePlan({ runtime: plan.runtime, targets: plan.targets, factorial: null }, tasks), [
    'plan.schemaVersion must be a non-empty string',
    'plan.primaryControl must be "B"',
    'plan.primaryTreatment must be "E"',
    'plan.mandatoryQualificationArms must include "B" and "E"',
    'plan.approvalRequired must be true: paid runs need owner approval',
    'plan.pilot must be an object',
    'plan.greenfield must be an object',
    'plan.maintenance must be an object',
    'plan.contextAblation must be an object',
    'plan.sequential must be an object',
    'plan.factorial must be an object when present',
  ]);
});

test('plan validation reports invalid stage lists, repetitions and ceilings', () => {
  const copy = structuredClone(plan);
  Object.assign(copy.pilot, { arms: null, taskIds: [], repetitionsPerArmTask: 1, wallSeconds: 0 });
  Object.assign(copy.greenfield, { diagnosticSubflows: [], scoredFullBuild: false, repetitionsPerPrimaryArm: 0 });
  Object.assign(copy.maintenance, { taskIds: [], repetitionsPerPrimaryArmTask: 0, tokenCeiling: 1.5 });
  Object.assign(copy.contextAblation, { arms: ['B', 'E'], taskIds: [], repetitionsPerConditionTask: 0 });
  Object.assign(copy.sequential, { minimumChanges: 0, order: [] });
  Object.assign(copy.factorial, { enabledByDefault: null, arms: [], taskIds: null, repetitionsPerArmTask: 0 });
  assert.deepEqual(validatePlan(copy, tasks), [
    'plan.pilot.arms must be an array',
    'plan.pilot.taskIds must be a non-empty array',
    'plan.pilot.repetitionsPerArmTask must be an integer >= 2 so the pilot can show variance',
    'plan.pilot.wallSeconds must be a positive integer',
    'plan.greenfield.diagnosticSubflows must be a non-empty array',
    'plan.greenfield.scoredFullBuild must be true',
    'plan.greenfield.repetitionsPerPrimaryArm must be a positive integer',
    'plan.maintenance.taskIds must be a non-empty array',
    'plan.maintenance.repetitionsPerPrimaryArmTask must be a positive integer',
    'plan.maintenance.tokenCeiling must be a positive integer',
    'plan.contextAblation.arms must be exactly ["E","E-no-context"]',
    'plan.contextAblation.taskIds must be a non-empty array',
    'plan.contextAblation.repetitionsPerConditionTask must be a positive integer',
    'plan.sequential.minimumChanges must be a positive integer',
    'plan.sequential.order must be a non-empty array',
    'plan.factorial.enabledByDefault must be a boolean',
    'plan.factorial.arms must be a non-empty array',
    'plan.factorial.taskIds must be an array',
    'plan.factorial.repetitionsPerArmTask must be a positive integer',
  ]);
});

test('plan cross-checks task existence, phase, subset and sequential order', () => {
  const copy = structuredClone(plan);
  const unknown = 'T99';
  const diagnostic = plan.greenfield.diagnosticSubflows[0];
  const diagnosticPhase = tasks.find(({ id }) => id === diagnostic).phase;
  copy.pilot.taskIds = [unknown];
  copy.greenfield.diagnosticSubflows = [unknown];
  copy.maintenance.taskIds = [diagnostic, unknown];
  copy.contextAblation.taskIds = [plan.maintenance.taskIds[0], unknown];
  copy.sequential.order = [diagnostic, diagnostic, unknown];
  copy.factorial.arms = ['Z'];
  assert.deepEqual(validatePlan(copy, tasks), [
    `plan.pilot.taskIds references unknown task ${unknown}`,
    `plan.greenfield.diagnosticSubflows references unknown task ${unknown}`,
    'plan.maintenance.taskIds must list the 12 primary maintenance tasks, found 2',
    `plan.maintenance.taskIds includes ${diagnostic} whose tasks.json phase is ${diagnosticPhase}`,
    `plan.maintenance.taskIds references unknown task ${unknown}`,
    `plan.contextAblation.taskIds must be a subset of plan.maintenance.taskIds, found ${plan.maintenance.taskIds[0]}`,
    `plan.contextAblation.taskIds references unknown task ${unknown}`,
    'plan.sequential.order must list at least plan.sequential.minimumChanges entries',
    'plan.sequential.order must not repeat a task',
    `plan.sequential.order references unknown task ${unknown}`,
    'plan.factorial.arms contains unknown arm Z',
  ]);
});

test('task validation accumulates malformed records and duplicate IDs', () => {
  assert.deepEqual(validateTasks([]), ['tasks must be a non-empty JSON array']);
  assert.deepEqual(validateTasks([null, { id: 't1', phase: '', title: 1 }, tasks[0], tasks[0]]), [
    'tasks[0] must be an object',
    'tasks[1].id must look like T01',
    'tasks[1].phase must be a non-empty string',
    'tasks[1].title must be a non-empty string',
    'tasks[1].regressionIds must be an array',
    `duplicate task id ${tasks[0].id}`,
  ]);
});

test('factorial opt-in adds only its cells and inherits the maintenance ceilings', () => {
  const base = buildExperimentMatrix(plan);
  const optIn = buildExperimentMatrix(plan, { includeOptional: true });
  const factorial = optIn.stages.at(-1);
  const { arms, taskIds, repetitionsPerArmTask } = plan.factorial;
  assert.deepEqual(optIn.stages.slice(0, -1), base.stages);
  assert.equal(factorial.name, 'factorial');
  assert.deepEqual(factorial.cells, arms.flatMap((arm) => taskIds.flatMap((taskId) =>
    Array.from({ length: repetitionsPerArmTask }, (_, index) => ({ arm, taskId, repetition: index + 1 })))));
  assert.equal(optIn.runs - base.runs, factorial.cells.length);
  assert.deepEqual(factorial.budgets, base.stages.find(({ name }) => name === 'maintenance').budgets);
  for (const [key, perRun] of Object.entries(factorial.budgets)) {
    assert.equal(factorial.totals[key], perRun * factorial.cells.length);
  }
  assert.deepEqual(optIn.skipped.map(({ name }) => name), ['secondary']);
  const { factorial: omitted, optionalSecondaryArms, ...withoutOptional } = plan;
  assert.deepEqual(buildExperimentMatrix(withoutOptional).skipped.map(({ arms: skippedArms }) => skippedArms), [[], []]);
  assert.deepEqual(buildExperimentMatrix({ ...plan, factorial: { ...omitted, enabledByDefault: true } }), optIn);
});

test('prepare and pilot reject invalid option forms before loading inputs', async () => {
  const cases = [
    [['prepare', 'extra'], /unexpected argument: extra/],
    [['prepare', '--unknown'], /unknown option: --unknown/],
    [['prepare', '--plan', '--fixtures=unused'], /--plan requires a value/],
    [['prepare', '--plan= '], /--plan requires a non-empty value/],
    [['pilot', '--dry-run=true'], /--dry-run does not take a value/],
  ];
  for (const [args, message] of cases) {
    const result = await invoke(args);
    assert.equal(result.code, 2);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, message);
  }
});

test('prepare records a workspace blocker and treats an absent fixture directory as empty', async (t) => {
  const dir = await scratch(t);
  const copy = { ...plan, mandatoryQualificationArms: [...plan.mandatoryQualificationArms, 'ZZ-test-only'] };
  const path = await writeJson(dir, 'plan.json', copy);
  const result = await benchJson(['prepare', `--plan=${path}`, '--fixtures', join(dir, 'absent')]);
  assert.equal(result.status, 'pass');
  assert.equal(result.experimentStatus, 'NOT_RUN');
  assert.deepEqual(result.errors, []);
  assert.equal(result.plan.hash, 'sha256:' + createHash('sha256').update(JSON.stringify(copy)).digest('hex'));
  assert.deepEqual(result.dependencies.fixtures.files, []);
  assert.deepEqual(result.armDirectories.at(-1), {
    arm: 'ZZ-test-only', tier: 'unknown tier', path: 'benchmarks/apps/arm-zz-test-only', present: false,
  });
  assert.ok(result.blockers.some(({ id }) => id === 'arm-workspace-ZZ-test-only'));
});

test('prepare with an invalid qualification list falls back to B and E for workspace checks', async (t) => {
  const dir = await scratch(t);
  const path = await writeJson(dir, 'plan.json', { ...plan, mandatoryQualificationArms: [] });
  const result = await benchJson(['prepare', '--plan', path, '--fixtures', dir], 1);
  assert.equal(result.status, 'fail');
  assert.deepEqual(result.armDirectories.map(({ arm }) => arm), ['B', 'E']);
  assert.deepEqual(result.errors, ['plan.mandatoryQualificationArms must include "B" and "E"']);
  assert.deepEqual(result.matrices, {});
});

test('pilot plan errors precede fixture reading and distinguish missing, malformed and invalid plans', async (t) => {
  const dir = await scratch(t);
  const malformed = join(dir, 'malformed.json');
  await writeFile(malformed, '{');
  const disallowed = await writeJson(dir, 'invalid.json', { ...plan, approvalRequired: false });
  const cases = [
    [join(dir, 'absent.json'), /plan: cannot read.*ENOENT/],
    [malformed, /plan: invalid JSON/],
    [disallowed, /plan is invalid: 1 problem/],
  ];
  for (const [path, message] of cases) {
    const result = await benchJson(['pilot', '--dry-run', '--plan', path, '--fixtures', malformed], 1);
    assert.equal(result.kind, 'harness-error');
    assert.match(result.message, message);
    if (path === disallowed) assert.deepEqual(result.details.errors, ['plan.approvalRequired must be true: paid runs need owner approval']);
    else assert.equal(result.details.path, path);
  }
});

test('stage preflight reports unknown arms and missing fixtures without executing runs', async (t) => {
  const dir = await scratch(t);
  const copy = { ...plan, pilot: { ...plan.pilot, arms: [...plan.pilot.arms, 'Z'] } };
  const path = await writeJson(dir, 'plan.json', copy);
  const args = ['pilot', '--plan', path, '--fixtures', join(dir, 'absent')];
  const dryRun = await benchJson([...args, '--dry-run']);
  assert.equal(dryRun.status, 'DRY_RUN');
  assert.equal(dryRun.fixtures.present, false);
  assert.equal(dryRun.fixtures.coverage, null);
  assert.match(dryRun.fixtures.warnings[0], /fixture directory not found/);
  assert.deepEqual(dryRun.armWorkspaces.at(-1), { arm: 'Z', tier: 'unknown tier', path: null, present: false });
  const refused = await benchJson(args, 3);
  assert.equal(refused.status, 'NOT_RUN');
  assert.equal(refused.executedRuns, 0);
  assert.equal(refused.fabricatedResults, false);
  assert.equal(refused.readiness.readyForExternalRunner, false);
  for (const id of ['arm-workspace-Z', 'owner-spend-approval', 'model-credential']) {
    assert.ok(refused.readiness.missingEnginePrerequisites.includes(id), id);
  }
  assert.equal(refused.missingPrerequisites.find(({ id }) => id === 'external-model-runner').engine, false);
});

test('stage gates malformed fixture envelopes and preserves synthetic provenance warnings', async (t) => {
  const dir = await scratch(t);
  await writeJson(dir, 'a-array.json', []);
  await writeJson(dir, 'b-envelope.json', { runs: {} });
  await writeJson(dir, 'c-synthetic.json', { fixtureVersion: '1', synthetic: true, planHash: 'stale', runs: [] });
  const result = await benchJson(['pilot', '--dry-run', '--fixtures', dir], 1);
  assert.equal(result.kind, 'harness-error');
  assert.match(result.message, /mock trace fixtures are invalid: 4 problem/);
  assert.deepEqual(result.details.errors, [
    'a-array.json: fixture must be a JSON object',
    'b-envelope.json: fixtureVersion must be a non-empty string',
    'b-envelope.json: synthetic must be true or false, so readers cannot mistake fixture data for measured data',
    'b-envelope.json: runs must be an array',
  ]);
  assert.equal(result.details.warnings.length, 2);
  assert.match(result.details.warnings[0], /c-synthetic\.json: .*experimentStatus "NOT_RUN"/);
  assert.match(result.details.warnings[1], /c-synthetic\.json: .*planHash differs/);
});

test('pilot fixture coverage distinguishes missing cells from unexpected cells', async (t) => {
  const dir = await scratch(t);
  const fixture = await readJson('benchmarks/analysis/fixtures/mock-pilot-traces.json');
  const [first, ...rest] = fixture.runs;
  const replacement = { ...first, taskId: 'T99' };
  await writeJson(dir, 'isolated.json', { ...fixture, runs: [replacement, ...rest] });
  const result = await benchJson(['pilot', '--dry-run', '--fixtures', dir]);
  const key = ({ arm, taskId, repetition }) => `${arm}:${taskId}:${repetition}`;
  assert.deepEqual(result.fixtures.coverage, {
    expected: fixture.runs.length,
    found: fixture.runs.length,
    missingCount: 1,
    missing: [key(first)],
    unexpectedCount: 1,
    unexpected: [key(replacement)],
  });
  assert.equal(result.executedRuns, 0);
});

test('synthetic fixtures cannot claim first-pass success, timing or passed acceptance', async (t) => {
  const dir = await scratch(t);
  const fixture = await readJson('benchmarks/analysis/fixtures/mock-pilot-traces.json');
  const [first] = fixture.runs;
  first.firstPassSuccess = true;
  first.wallMs = 1;
  first.acceptance[0].status = 'pass';
  await writeJson(dir, 'claimed.json', { ...fixture, runs: [first] });
  const result = await benchJson(['pilot', '--dry-run', '--fixtures', dir], 1);
  assert.deepEqual(result.details.errors, [
    'claimed.json runs[0]: firstPassSuccess must be null in a synthetic fixture',
    'claimed.json runs[0]: wallMs must be null in a synthetic fixture',
    'claimed.json runs[0]: acceptance[0].status must be "not_run" in a synthetic fixture',
  ]);
});

test('run dry-run includes the optional factorial and has no pilot fixture coverage', async (t) => {
  const dir = await scratch(t);
  await writeJson(dir, 'empty.json', { fixtureVersion: '1', synthetic: false, runs: [] });
  const result = await benchJson(['run', '--dry-run', '--include-optional', '--fixtures', dir]);
  const expected = buildExperimentMatrix(plan, { includeOptional: true });
  assert.equal(result.matrix.stages.at(-1).name, 'factorial');
  assert.equal(result.matrix.runs, expected.runs);
  assert.equal(result.budgets.totals.runs, expected.runs);
  assert.equal(result.fixtures.coverage, null);
  assert.equal(result.experimentStatus, 'NOT_RUN');
  assert.equal(result.executedRuns, 0);
});
