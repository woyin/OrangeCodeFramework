import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { validatePlan, validateTasks } from '../bench.mjs';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const PLAN = new URL('../../benchmark/plan.json', import.meta.url);
const TASKS = new URL('../../benchmark/tasks.json', import.meta.url);

async function workspace(t) {
  await mkdir(join(ROOT, '.ocf'), { recursive: true });
  const dir = await mkdtemp(join(ROOT, '.ocf', 'bench-reports-fixtures-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function bench(...args) {
  const result = spawnSync(process.execPath, ['scripts/bench.mjs', ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 10_000,
  });
  assert.ifError(result.error);
  return result;
}

function jsonReceipt(result, status = 0) {
  assert.equal(result.status, status, result.stderr || result.stdout);
  return JSON.parse(result.stdout);
}

async function jsonFile(dir, name, value) {
  await writeFile(join(dir, name), JSON.stringify(value));
}

async function assertAbsent(path) {
  await assert.rejects(readFile(path), { code: 'ENOENT' });
}

test('report inventories mixed evidence and lists malformed receipts without claiming scored results', async (t) => {
  const dir = await workspace(t);
  const output = join(dir, 'output', 'summary.md');
  const planText = await readFile(PLAN, 'utf8');
  const planPath = join(dir, 'plan.input');
  await Promise.all([
    writeFile(planPath, planText + '\n'),
    jsonFile(dir, '01-pilot.json', {
      kind: 'experiment-stage-report', phase: 'pilot', status: 'NOT_RUN',
      missingPrerequisites: [{ id: 'owner-approval' }, { id: 'model-credential' }],
    }),
    jsonFile(dir, '02-qualification.json', {
      kind: 'qualification-receipt', arm: 'E', status: 'pass', passed: 12, failed: 0,
    }),
    jsonFile(dir, '03-runtime.json', {
      kind: 'runtime-load-receipt', arm: 'E', status: 'fail', protocol: 'test workload',
      config: { durationSec: 2, concurrency: 4 },
      totals: { requests: 40, requestsPerSecond: 20, errorRate: 0.067891 },
      latencyMs: { p50: 10, p95: 25, p99: 40 },
    }),
    writeFile(join(dir, '04-truncated.json'), '{'),
    jsonFile(dir, '05-no-kind.json', { status: 'pass' }),
    writeFile(join(dir, 'ignored.txt'), '{'),
  ]);

  const args = ['report', `--plan=${planPath}`, '--input-dir', dir, '--output', output];
  const receipt = jsonReceipt(bench(...args, '--json'));
  assert.equal(receipt.kind, 'report-receipt');
  assert.equal(receipt.experimentStatus, 'NOT_RUN');
  assert.equal(receipt.claimsComparativeAdvantage, false);
  assert.deepEqual(receipt.counts, { receipts: 3, qualification: 1, runtime: 1, stageReports: 1, unreadable: 2 });
  assert.deepEqual(receipt.unreadable.map(({ file }) => file), ['04-truncated.json', '05-no-kind.json']);
  assert.equal(receipt.unreadable[1].reason, 'not a receipt: missing kind');

  const markdown = await readFile(output, 'utf8');
  const hash = createHash('sha256').update(planText + '\n').digest('hex');
  assert.ok(markdown.includes('preregistered plan hash: sha256:' + hash));
  assert.match(markdown, /阶段 1 pilot 未执行。阶段报告状态 NOT_RUN，缺少的前置条件：owner-approval、model-credential。/);
  assert.match(markdown, /\| E \| Mandatory primary treatment \| 12 passed \/ 0 failed \| 0 \| NOT_RUN \| eligible \| [^\n]*02-qualification\.json \|/);
  assert.match(markdown, /\| E \| test workload \| 2s \/ 4 conns \| 40 \| 20 req\/s \| 10 \/ 25 \/ 40 \| 6\.7891% \| NOT_RUN \|/);
  assert.match(markdown, /无法解析的收据：04-truncated\.json \(.+\)、05-no-kind\.json \(not a receipt: missing kind\)/);
  const inventory = markdown.split('## Evidence inventory')[1];
  assert.match(inventory, /01-pilot\.json \| experiment-stage-report \| N\/A \| NOT_RUN/);
  assert.match(inventory, /03-runtime\.json \| runtime-load-receipt \| E \| fail/);
  assert.doesNotMatch(inventory, /04-truncated|05-no-kind|ignored\.txt/);

  const human = bench(...args);
  assert.equal(human.status, 0, human.stderr);
  assert.match(human.stdout, /^receipts: 3 \(qualification 1, runtime 1, stage 1, unreadable 2\)$/m);
  assert.match(human.stdout, /^status: pass$/m);
});

test('missing receipt directory yields an explicit empty inventory and stage-only evidence stays unmeasured', async (t) => {
  const dir = await workspace(t);
  const input = join(dir, 'receipts');
  const output = join(dir, 'report.md');
  const args = ['report', '--input-dir', input, '--output', output, '--json'];
  const empty = jsonReceipt(bench(...args));
  assert.deepEqual(empty.counts, { receipts: 0, qualification: 0, runtime: 0, stageReports: 0, unreadable: 0 });
  assert.match(await readFile(output, 'utf8'), /\| NONE \| NOT_RUN \| NOT_RUN \| NOT_RUN \|/);

  await mkdir(input);
  await jsonFile(input, 'pilot.json', { kind: 'experiment-stage-report', phase: 'pilot' });
  const stageOnly = jsonReceipt(bench(...args));
  assert.equal(stageOnly.counts.stageReports, 1);
  assert.equal(stageOnly.claimsComparativeAdvantage, false);
  const markdown = await readFile(output, 'utf8');
  assert.match(markdown, /^Status: NOT RUN -- no measured receipt exists/m);
  assert.match(markdown, /缺少的前置条件：无记录。/);
  assert.match(markdown, /pilot\.json \| experiment-stage-report \| N\/A \| NOT_RUN/);
});

test('report rejects unreadable plans and non-directory receipt inputs without writing output', async (t) => {
  const dir = await workspace(t);
  const output = join(dir, 'report.md');
  const malformed = join(dir, 'malformed.json');
  const missing = join(dir, 'missing.json');
  await writeFile(malformed, '{');

  for (const [path, message] of [[missing, /plan: cannot read .*ENOENT/], [malformed, /plan: invalid JSON/]]) {
    const result = jsonReceipt(bench('report', '--plan', path, '--output', output, '--json'), 1);
    assert.equal(result.kind, 'harness-error');
    assert.equal(result.command, 'report');
    assert.equal(result.status, 'error');
    assert.equal(result.details.path, path);
    assert.match(result.message, message);
    await assertAbsent(output);
  }

  const failed = bench('report', '--input-dir', malformed, '--output', output, '--json');
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /ENOTDIR/);
  assert.equal(failed.stdout, '');
  await assertAbsent(output);
});

test('report rejects malformed option syntax before opening evidence', () => {
  for (const [args, message] of [
    [['receipts'], 'unexpected argument: receipts'],
    [['--out'], 'unknown option: --out'],
    [['--input-dir', '--output', 'report.md'], '--input-dir requires a value'],
    [['--input-dir= '], '--input-dir requires a non-empty value'],
  ]) {
    const result = bench('report', ...args, '--json');
    assert.equal(result.status, 2);
    assert.equal(result.stdout, '');
    assert.equal(result.stderr.split('\n')[0], message);
  }
});

test('optional dry-run summary includes the factorial budget and records missing fixture evidence', async (t) => {
  const dir = await workspace(t);
  const plan = JSON.parse(await readFile(PLAN, 'utf8'));
  const fixtures = join(dir, 'missing-fixtures');
  const receipt = jsonReceipt(bench('run', '--dry-run', '--include-optional', '--fixtures', fixtures, '--json'));
  assert.equal(receipt.status, 'DRY_RUN');
  assert.equal(receipt.executedRuns, 0);
  assert.equal(receipt.experimentStatus, 'NOT_RUN');
  assert.equal(receipt.fixtures.present, false);
  assert.equal(receipt.fixtures.coverage, null);
  assert.equal(receipt.fixtures.runs, 0);
  assert.deepEqual(receipt.fixtures.warnings, ['fixture directory not found: ' + receipt.fixtures.dir]);

  const factorial = receipt.matrix.stages.find(({ name }) => name === 'factorial');
  const factorialRuns = plan.factorial.arms.length * plan.factorial.taskIds.length * plan.factorial.repetitionsPerArmTask;
  assert.deepEqual(factorial.arms, plan.factorial.arms);
  assert.deepEqual(factorial.taskIds, plan.factorial.taskIds);
  assert.equal(factorial.runs, factorialRuns);
  assert.deepEqual(receipt.matrix.skipped.map(({ name }) => name), ['secondary']);
  assert.equal(receipt.budgets.totals.runs, receipt.matrix.runs);
  const factorialBudget = receipt.budgets.stages.find(({ stage }) => stage === 'factorial');
  for (const key of ['tokenCeiling', 'toolCallCeiling', 'wallSeconds']) {
    assert.equal(factorialBudget.perRun[key], plan.maintenance[key]);
    assert.equal(factorialBudget.totals[key], factorialRuns * plan.maintenance[key]);
    assert.equal(receipt.budgets.totals[key], receipt.budgets.stages.reduce((sum, stage) => sum + stage.totals[key], 0));
  }
});

test('validators report independent scheduling, threshold and task-record problems', async () => {
  const plan = JSON.parse(await readFile(PLAN, 'utf8'));
  const tasks = JSON.parse(await readFile(TASKS, 'utf8'));
  const [first] = plan.sequential.order;
  plan.sequential.minimumChanges = 4;
  plan.sequential.order = [first, first, 'T99'];
  plan.factorial.enabledByDefault = 'yes';
  plan.factorial.arms = ['B', 'unknown'];
  plan.factorial.taskIds = null;
  plan.factorial.repetitionsPerArmTask = 0;
  plan.runtime.warmupSeconds = -1;
  plan.runtime.sampleSeconds = 0;
  plan.targets.bootstrapResamples = 0;
  plan.targets.confidenceLevel = 1;
  assert.deepEqual(validatePlan(plan, tasks), [
    'plan.sequential.order must list at least plan.sequential.minimumChanges entries',
    'plan.sequential.order must not repeat a task',
    'plan.sequential.order references unknown task T99',
    'plan.factorial.enabledByDefault must be a boolean',
    'plan.factorial.arms contains unknown arm unknown',
    'plan.factorial.taskIds must be an array',
    'plan.factorial.repetitionsPerArmTask must be a positive integer',
    'plan.runtime.warmupSeconds must be a number >= 0',
    'plan.runtime.sampleSeconds must be a number > 0',
    'plan.targets.bootstrapResamples must be a positive integer',
    'plan.targets.confidenceLevel must be between 0 and 1',
  ]);
  assert.deepEqual(validatePlan([], tasks), ['plan must be a JSON object']);
  assert.deepEqual(validateTasks([]), ['tasks must be a non-empty JSON array']);
  assert.deepEqual(validateTasks([null, { id: 'T1', phase: '', title: '', regressionIds: null }]), [
    'tasks[0] must be an object',
    'tasks[1].id must look like T01',
    'tasks[1].phase must be a non-empty string',
    'tasks[1].title must be a non-empty string',
    'tasks[1].regressionIds must be an array',
  ]);
});
