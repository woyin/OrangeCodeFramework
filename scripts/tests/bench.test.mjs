// Tests for scripts/bench.mjs (M6 benchmark harness CLI).
//
// Two layers:
//   1. pure unit tests for plan validation, matrix construction, fixture honesty
//      rules and latency statistics;
//   2. CLI integration tests that spawn the real command, a real process-internal
//      HTTP server (runtime load, qualification) and a temporary receipt directory
//      (report generation).
//
// Every integration test proves one acceptance claim: dry runs validate, paid
// execution is refused without approval, measurements are real numbers, and the
// report never claims a result that no receipt measured.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  buildExperimentMatrix,
  buildPilotMatrix,
  fabricationProblems,
  latencyStats,
  validatePlan,
  validateTasks,
} from '../bench.mjs';

const BENCH = fileURLToPath(new URL('../bench.mjs', import.meta.url));
const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const API = '/api/v1';

function benchEnv(overrides = {}) {
  const env = { ...process.env };
  delete env.MODEL_API_KEY;
  return { ...env, ...overrides };
}

function runBench(args, options = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, [BENCH, ...args], {
      cwd: REPO_ROOT,
      env: options.env ?? benchEnv(),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', rejectPromise);
    child.on('close', (code) => resolvePromise({ code, stdout, stderr }));
  });
}

function jsonOf(result) {
  try {
    return JSON.parse(result.stdout);
  } catch {
    throw new Error('expected JSON on stdout, got: ' + result.stdout.slice(0, 400) + ' | stderr: ' + result.stderr.slice(0, 400));
  }
}

async function tempDir() {
  return mkdtemp(join(tmpdir(), 'ocf-bench-'));
}

async function readRepoJson(relativePath) {
  return JSON.parse(await readFile(join(REPO_ROOT, relativePath), 'utf8'));
}

async function startServer(handler) {
  const server = createServer(handler);
  await new Promise((resolvePromise) => server.listen(0, '127.0.0.1', resolvePromise));
  const { port } = server.address();
  return {
    origin: 'http://127.0.0.1:' + port,
    async close() {
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
      await new Promise((resolvePromise) => server.close(resolvePromise));
    },
  };
}

function cmsHandler(status) {
  return (request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1');
    if (request.method === 'POST' && url.pathname === API + '/auth/login') {
      response.writeHead(200, { 'content-type': 'application/json', 'set-cookie': 'ocf_session=load-test; Path=/; HttpOnly' });
      response.end(JSON.stringify({ csrfToken: 'load-csrf', user: { id: 'user-1', role: 'admin' } }));
      return;
    }
    if (url.pathname === API + '/health/live' || url.pathname === API + '/public/articles' || url.pathname === API + '/articles') {
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ status: 'ok', items: [], total: 0, page: 1, pageSize: 20 }));
      return;
    }
    response.writeHead(404, { 'content-type': 'application/problem+json' });
    response.end(JSON.stringify({ status: 404, code: 'NOT_FOUND' }));
  };
}

// ------------------------------------------------------------ unit: plan ----

test('validatePlan accepts the preregistered plan and reports broken structure', async () => {
  const plan = await readRepoJson('benchmark/plan.json');
  const tasks = await readRepoJson('benchmark/tasks.json');

  assert.deepEqual(validatePlan(plan, tasks), []);
  assert.deepEqual(validateTasks(tasks), []);

  const broken = structuredClone(plan);
  broken.approvalRequired = false;
  broken.pilot.arms = ['B', 'E'];
  broken.pilot.repetitionsPerArmTask = 0;
  broken.maintenance.taskIds = ['T05'];
  broken.runtime.ratesPerSecond = [200, 100];
  const errors = validatePlan(broken, tasks);
  assert.ok(errors.some((message) => message.includes('approvalRequired')), 'approvalRequired must be enforced');
  assert.ok(errors.some((message) => message.includes('E-no-context')), 'the mandatory ablation arm must be enforced');
  assert.ok(errors.some((message) => message.includes('repetitionsPerArmTask')), 'pilot repetitions must be enforced');
  assert.ok(errors.some((message) => message.includes('12 primary maintenance tasks')), 'the 12 maintenance tasks must be enforced');
  assert.ok(errors.some((message) => message.includes('ratesPerSecond')), 'ascending arrival rates must be enforced');

  assert.notDeepEqual(validateTasks([{ id: 'T99' }, { id: 'T99' }]), []);
});

// ---------------------------------------------------------- unit: matrix ----

test('matrices match the preregistered pilot and experiment protocol', async () => {
  const plan = await readRepoJson('benchmark/plan.json');

  const pilot = buildPilotMatrix(plan);
  assert.equal(pilot.runs, 18);
  assert.equal(pilot.stages.length, 1);
  assert.deepEqual(pilot.stages[0].arms, ['B', 'E', 'E-no-context']);
  assert.deepEqual(pilot.stages[0].taskIds, ['T06', 'T08', 'T15']);
  assert.equal(pilot.stages[0].totals.tokenCeiling, 18 * plan.pilot.tokenCeiling);
  assert.equal(pilot.stages[0].cells.length, 18);

  const experiment = buildExperimentMatrix(plan);
  const byName = new Map(experiment.stages.map((stage) => [stage.name, stage]));
  assert.equal(byName.get('greenfield').runs, 6);
  assert.equal(byName.get('maintenance').runs, 72);
  assert.equal(byName.get('ablation').runs, 24);
  assert.equal(byName.get('sequential').runs, 16);
  assert.equal(experiment.runs, 118);
  assert.ok(experiment.skipped.some((entry) => entry.name === 'factorial'));

  const withFactorial = buildExperimentMatrix(plan, { includeOptional: true });
  assert.equal(withFactorial.runs, 118 + 4 * plan.factorial.taskIds.length * plan.factorial.repetitionsPerArmTask);
});

// --------------------------------------------------------- unit: honesty ----

test('synthetic fixture records cannot claim results', async () => {
  const fixture = await readRepoJson('benchmarks/analysis/fixtures/mock-pilot-traces.json');
  assert.equal(fixture.synthetic, true);
  assert.equal(fixture.experimentStatus, 'NOT_RUN');
  assert.equal(fixture.runs.length, 18);
  for (const run of fixture.runs) {
    assert.equal(run.status, 'not_run');
    assert.deepEqual(fabricationProblems(run), []);
  }

  const fabricated = structuredClone(fixture.runs[0]);
  fabricated.status = 'pass';
  fabricated.fullSuccess = true;
  fabricated.wallMs = 1200;
  fabricated.usage.totalTokens = 4321;
  fabricated.usage.billedCost = 1.25;
  fabricated.acceptance = [{ id: 'CMS-01', status: 'pass', weight: 1, critical: true }];
  const problems = fabricationProblems(fabricated);
  assert.ok(problems.some((problem) => problem.includes('status must be "not_run"')));
  assert.ok(problems.some((problem) => problem.includes('fullSuccess')));
  assert.ok(problems.some((problem) => problem.includes('wallMs')));
  assert.ok(problems.some((problem) => problem.includes('usage.totalTokens')));
  assert.ok(problems.some((problem) => problem.includes('usage.billedCost')));
  assert.ok(problems.some((problem) => problem.includes('acceptance[0]')));
});

test('latency statistics are ordered and ignore empty samples', () => {
  const empty = latencyStats([]);
  assert.equal(empty.p95, null);
  const values = [5, 1, 9, 3, 7, 11, 13, 15, 17, 19, 21, 23, 25, 27, 29, 31, 33, 35, 37, 39];
  const stats = latencyStats(values);
  assert.equal(stats.samples, 20);
  assert.ok(stats.min <= stats.p50 && stats.p50 <= stats.p95 && stats.p95 <= stats.p99 && stats.p99 <= stats.max);
  assert.equal(stats.p50, 19);
});

// -------------------------------------------------------------- prepare ----

test('prepare validates contracts and reports arm workspace readiness', async () => {
  const result = await runBench(['prepare', '--json']);
  assert.equal(result.code, 0, result.stderr);
  const report = jsonOf(result);

  assert.equal(report.status, 'pass');
  assert.equal(report.experimentStatus, 'NOT_RUN');
  assert.equal(report.plan.path, 'benchmark/plan.json');
  assert.equal(report.plan.schemaVersion, '1.1');
  assert.match(report.plan.hash, /^sha256:[0-9a-f]{64}$/);
  assert.equal(report.runSchema.valid, true);
  assert.equal(report.runSchema.schemaVersion, '1.1');
  assert.equal(report.tasks.count, 20);
  assert.deepEqual(report.tasks.ids.slice(0, 2), ['T01', 'T02']);
  assert.equal(report.matrices.pilot.runs, 18);

  const workspaceArms = report.armDirectories.map((entry) => entry.arm);
  assert.ok(workspaceArms.includes('B'));
  assert.ok(workspaceArms.includes('E'));
  const armB = report.armDirectories.find((entry) => entry.arm === 'B');
  const armE = report.armDirectories.find((entry) => entry.arm === 'E');
  assert.equal(armB.path, 'benchmarks/apps/arm-b');
  assert.equal(armE.path, 'benchmarks/apps/arm-e');
  for (const entry of report.armDirectories) {
    const blocker = report.blockers.find((item) => item.id === 'arm-workspace-' + entry.arm);
    assert.equal(blocker === undefined, entry.present, 'a missing workspace must be blocked and a present one must not');
  }
});

test('prepare fails on an invalid plan file', async () => {
  const dir = await tempDir();
  try {
    const plan = await readRepoJson('benchmark/plan.json');
    plan.pilot.repetitionsPerArmTask = 0;
    const planPath = join(dir, 'plan.json');
    await writeFile(planPath, JSON.stringify(plan), 'utf8');
    const result = await runBench(['prepare', '--plan', planPath, '--json']);
    assert.equal(result.code, 1);
    const report = jsonOf(result);
    assert.equal(report.status, 'fail');
    assert.ok(report.errors.some((message) => message.includes('repetitionsPerArmTask')));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ------------------------------------------------------------ dry runs ----

test('pilot --dry-run validates the matrix, ceilings and mock traces', async () => {
  const result = await runBench(['pilot', '--dry-run', '--json']);
  assert.equal(result.code, 0, result.stderr);
  const report = jsonOf(result);

  assert.equal(report.status, 'DRY_RUN');
  assert.equal(report.experimentStatus, 'NOT_RUN');
  assert.equal(report.executedRuns, 0);
  assert.equal(report.fabricatedResults, false);
  assert.equal(report.matrix.runs, 18);
  assert.deepEqual(report.matrix.stages[0].taskIds, ['T06', 'T08', 'T15']);
  assert.equal(report.budgets.ceilingsValid, true);
  assert.equal(report.budgets.totals.runs, 18);
  assert.equal(report.budgets.totals.tokenCeiling, 1800000);
  assert.equal(report.fixtures.runs, 18);
  assert.equal(report.fixtures.schema, 'benchmark/run.schema.json (v1.1)');
  assert.equal(report.fixtures.coverage.expected, 18);
  assert.equal(report.fixtures.coverage.found, 18);
  assert.equal(report.fixtures.coverage.missingCount, 0);
  assert.ok(report.blockersForNonDryRun.includes('owner-spend-approval'));
  assert.ok(report.blockersForNonDryRun.includes('model-credential'));
});

test('run --dry-run validates the full scored matrix and ceilings', async () => {
  const result = await runBench(['run', '--dry-run', '--json']);
  assert.equal(result.code, 0, result.stderr);
  const report = jsonOf(result);

  assert.equal(report.status, 'DRY_RUN');
  assert.equal(report.matrix.runs, 118);
  const stageNames = report.matrix.stages.map((stage) => stage.name);
  assert.deepEqual(stageNames, ['greenfield', 'maintenance', 'ablation', 'sequential']);
  const maintenance = report.matrix.stages.find((stage) => stage.name === 'maintenance');
  assert.equal(maintenance.runs, 72);
  assert.deepEqual(maintenance.arms, ['B', 'E']);
  assert.ok(report.matrix.skipped.some((entry) => entry.name === 'factorial'));
  assert.equal(report.budgets.totals.runs, 118);
  assert.ok(report.budgets.totals.wallHours > 0);
});

test('a schema-invalid mock trace is rejected', async () => {
  const dir = await tempDir();
  try {
    const fixture = await readRepoJson('benchmarks/analysis/fixtures/mock-pilot-traces.json');
    const broken = structuredClone(fixture);
    broken.runs[0].phase = 'runtime';
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'broken.json'), JSON.stringify(broken), 'utf8');
    const result = await runBench(['pilot', '--dry-run', '--fixtures', dir, '--json']);
    assert.equal(result.code, 1);
    const report = jsonOf(result);
    assert.equal(report.kind, 'harness-error');
    assert.ok(report.details.errors.some((message) => message.includes('runs[0]')));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a synthetic trace that claims results is rejected', async () => {
  const dir = await tempDir();
  try {
    const fixture = await readRepoJson('benchmarks/analysis/fixtures/mock-pilot-traces.json');
    const fabricated = structuredClone(fixture);
    fabricated.runs[0].status = 'pass';
    fabricated.runs[0].fullSuccess = true;
    fabricated.runs[0].usage.totalTokens = 98765;
    fabricated.runs[0].usage.billedCost = 4.2;
    await writeFile(join(dir, 'fabricated.json'), JSON.stringify(fabricated), 'utf8');
    const result = await runBench(['pilot', '--dry-run', '--fixtures', dir, '--json']);
    assert.equal(result.code, 1);
    const report = jsonOf(result);
    assert.ok(report.details.errors.some((message) => message.includes('status must be "not_run"')));
    assert.ok(report.details.errors.some((message) => message.includes('usage.totalTokens')));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ------------------------------------------------------------- refusals ----

test('pilot refuses paid execution without approval and credentials', async () => {
  const result = await runBench(['pilot', '--json']);
  assert.equal(result.code, 3, result.stderr);
  const report = jsonOf(result);

  assert.equal(report.status, 'NOT_RUN');
  assert.equal(report.experimentStatus, 'NOT_RUN');
  assert.equal(report.executedRuns, 0);
  assert.equal(report.fabricatedResults, false);
  const ids = report.missingPrerequisites.map((entry) => entry.id);
  assert.ok(ids.includes('owner-spend-approval'));
  assert.ok(ids.includes('model-credential'));
  assert.ok(ids.includes('external-model-runner'));
  for (const entry of report.missingPrerequisites) {
    assert.equal(typeof entry.requirement, 'string');
    assert.equal(typeof entry.detail, 'string');
    assert.ok(entry.resolution.length > 10, 'every missing prerequisite needs a reproduction step');
  }
  assert.ok(report.readiness.readyForExternalRunner === false);
  assert.equal(Object.hasOwn(report, 'runs'), false, 'a refusal must not contain run results');
});

test('approval alone still refuses without a model credential', async () => {
  const result = await runBench(['run', '--approve-spend', '--json']);
  assert.equal(result.code, 3, result.stderr);
  const report = jsonOf(result);
  const ids = report.missingPrerequisites.map((entry) => entry.id);
  assert.equal(ids.includes('owner-spend-approval'), false);
  assert.ok(ids.includes('model-credential'));
  assert.ok(ids.includes('external-model-runner'));
});

// -------------------------------------------------------------- runtime ----

test('runtime measures real throughput and latency over HTTP', async () => {
  const dir = await tempDir();
  const server = await startServer(cmsHandler(200));
  try {
    const out = join(dir, 'runtime-arm-E.json');
    const result = await runBench([
      'runtime', '--arm', 'E', '--base-url', server.origin,
      '--duration-sec', '1', '--concurrency', '4',
      '--auth-email', 'admin@example.com', '--auth-password', 'test-password',
      '--out', out, '--json',
    ]);
    assert.equal(result.code, 0, result.stderr);
    const report = jsonOf(result);
    const receipt = JSON.parse(await readFile(out, 'utf8'));

    assert.equal(receipt.kind, 'runtime-load-receipt');
    assert.equal(receipt.status, 'pass');
    assert.equal(receipt.authenticated, true);
    assert.equal(receipt.scoredProtocolConformant, false);
    assert.equal(receipt.protocol, 'closed-loop-concurrency');
    assert.ok(receipt.totals.requests > 10, 'a real load run must issue requests');
    assert.ok(receipt.totals.requestsPerSecond > 0);
    assert.ok(receipt.totals.errorRate <= 0.01);
    assert.equal(receipt.latencyMs.samples, receipt.totals.requests);
    assert.ok(receipt.latencyMs.p50 <= receipt.latencyMs.p95);
    assert.ok(receipt.latencyMs.p95 <= receipt.latencyMs.p99);
    assert.equal(receipt.endpoints.length, 3);
    assert.deepEqual(receipt.endpoints.map((endpoint) => endpoint.kind), ['public', 'health', 'authenticated']);
    for (const endpoint of receipt.endpoints) {
      assert.ok(endpoint.requests > 0, endpoint.name + ' must have been exercised');
    }
    assert.equal(receipt.guardrails[0].id, 'maxHTTPErrorRatePct');
    assert.equal(receipt.guardrails[0].verdict, 'pass');
    assert.ok(Array.isArray(receipt.unmeasured) && receipt.unmeasured.length > 0);
    assert.ok(report.receiptPath.endsWith('runtime-arm-E.json'));
  } finally {
    await server.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('open-loop runtime paces slow HTTP responses independently and measures every rate and repeat', async () => {
  const dir = await tempDir();
  let inFlight = 0;
  let peakInFlight = 0;
  let received = 0;
  const reply = cmsHandler(200);
  const server = await startServer((request, response) => {
    received += 1;
    inFlight += 1;
    peakInFlight = Math.max(peakInFlight, inFlight);
    setTimeout(() => {
      inFlight -= 1;
      reply(request, response);
    }, 100);
  });
  try {
    const out = join(dir, 'open-loop.json');
    const result = await runBench([
      'runtime', '--arm', 'E', '--base-url', server.origin,
      '--mode', 'open-loop', '--rates', '20,40', '--repeats', '2',
      '--duration-sec', '0.25', '--warmup-sec', '0.15', '--cooldown-sec', '0.02', '--out', out, '--json',
    ]);
    assert.equal(result.code, 0, result.stderr || result.stdout);
    const receipt = JSON.parse(await readFile(out, 'utf8'));
    assert.equal(receipt.tool, 'node-open-loop-http');
    assert.equal(receipt.protocol, 'open-loop-fixed-arrival-rate');
    assert.equal(receipt.scoredProtocolConformant, false);
    assert.equal(receipt.shortenedVsPlan, true);
    assert.deepEqual(receipt.durationsShortened, { warmup: true, sample: true, cooldown: true });
    assert.equal(receipt.repeats, 2);
    assert.equal(receipt.totals.arrivals, 30);
    // A single late timer under CI load does not drop a request; arrivals stay exact below.
    assert.ok(receipt.totals.missedArrivals <= Math.ceil(receipt.totals.arrivals * 0.02),
      'missed arrivals ' + receipt.totals.missedArrivals + ' of ' + receipt.totals.arrivals);
    assert.equal(receipt.totals.requests, 30);
    assert.equal(receipt.config.cooldownSec, 0.02);
    assert.equal(receipt.latencyMs.samples, 30);
    assert.equal(received, 48, 'warmup traffic is issued and omitted from the sample');
    assert.ok(peakInFlight >= 3, 'response time must not pace arrivals');
    assert.deepEqual(receipt.perRate.map(({ ratePerSecond }) => ratePerSecond), [20, 40]);
    for (const rate of receipt.perRate) {
      const samples = rate.ratePerSecond / 4;
      assert.equal(rate.totals.requests, samples * 2);
      assert.equal(rate.latencyMs.samples, samples * 2);
      assert.equal(rate.totals.errorRate, 0);
      assert.deepEqual(rate.repeats.map(({ repeat }) => repeat), [1, 2]);
      for (const repeat of rate.repeats) {
        assert.equal(repeat.totals.requests, samples);
        assert.equal(repeat.totals.errorRate, 0);
        assert.equal(repeat.totals.requestsPerSecond, rate.ratePerSecond);
        assert.equal(repeat.latencyMs.samples, samples);
        assert.ok(repeat.latencyMs.p50 >= 90);
        assert.ok(repeat.latencyMs.p50 <= repeat.latencyMs.p95 && repeat.latencyMs.p95 <= repeat.latencyMs.p99);
      }
    }
  } finally {
    await server.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('seeded workload counts a wrong 200 payload as a correctness error', async () => {
  const dir = await tempDir();
  const server = await startServer(cmsHandler(200));
  try {
    const result = await runBench([
      'runtime', '--arm', 'E', '--base-url', server.origin, '--mode', 'open-loop', '--rates', '20',
      '--duration-sec', '0.5', '--workload', 'seeded-mixed', '--auth-email', 'runtime@example.test',
      '--auth-password', 'local-fixture', '--out', join(dir, 'seeded.json'), '--json',
    ]);
    assert.equal(result.code, 1, result.stderr);
    const receipt = jsonOf(result);
    assert.equal(receipt.workloadMode, 'seeded-mixed');
    assert.deepEqual(receipt.endpoints.map(({ requests }) => requests), [4, 3, 1, 1, 1]);
    assert.equal(receipt.endpoints[0].statuses['invalid-response'], 4);
    assert.equal(receipt.guardrails[0].verdict, 'fail');
  } finally {
    await server.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('open-loop runtime rejects invalid rates and repeat counts', async () => {
  const args = ['runtime', '--arm', 'E', '--base-url', 'http://127.0.0.1:1', '--mode', 'open-loop'];
  for (const [flag, value] of [['--rates', '50,,100'], ['--rates', '50,50'], ['--repeats', '1.5']]) {
    const result = await runBench([...args, flag, value]);
    assert.equal(result.code, 2, result.stderr);
    assert.ok(result.stderr.includes(flag));
  }
});

test('runtime fails the error-rate guardrail against a failing server', async () => {
  const dir = await tempDir();
  const server = await startServer(cmsHandler(500));
  try {
    const out = join(dir, 'runtime-arm-B.json');
    const result = await runBench([
      'runtime', '--arm', 'B', '--base-url', server.origin,
      '--duration-sec', '0.5', '--concurrency', '4', '--out', out, '--json',
    ]);
    assert.equal(result.code, 1);
    const receipt = JSON.parse(await readFile(out, 'utf8'));
    assert.equal(receipt.status, 'fail');
    assert.equal(receipt.totals.errorRate, 1);
    assert.equal(receipt.guardrails[0].verdict, 'fail');
    assert.ok(receipt.totals.errors > 0);
  } finally {
    await server.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('runtime rejects an unsupported arm', async () => {
  const result = await runBench(['runtime', '--arm', 'Z', '--base-url', 'http://127.0.0.1:1', '--json']);
  assert.equal(result.code, 2);
  assert.match(result.stderr, /--arm must be one of/);
});

// ------------------------------------------------------------- qualify ----

test('qualify runs the real evaluator and stores its receipt', async () => {
  const dir = await tempDir();
  const server = await startServer(cmsHandler(404));
  try {
    const out = join(dir, 'qualify-arm-B.json');
    const result = await runBench(['qualify', '--arm', 'B', '--base-url', server.origin, '--out', out, '--json']);
    assert.equal(result.code, 1, result.stderr);
    const receipt = JSON.parse(await readFile(out, 'utf8'));
    assert.equal(receipt.kind, 'qualification-receipt');
    assert.equal(receipt.arm, 'B');
    assert.equal(receipt.status, 'fail');
    assert.equal(receipt.experimentStatus, 'measured');
    assert.equal(receipt.evaluator.path, 'benchmarks/evaluator/cms-suite.mjs');
    assert.ok(Array.isArray(receipt.checks) && receipt.checks.length > 10, 'the real suite must report its checks');
    assert.ok(receipt.failed > 0);
    assert.ok(receipt.failedChecks.length > 0);
    assert.ok(receipt.reproduction.command.includes('scripts/bench.mjs qualify'));
  } finally {
    await server.close();
    await rm(dir, { recursive: true, force: true });
  }
});

// -------------------------------------------------------------- report ----

test('report aggregates real receipts and labels every paid stage NOT_RUN', async () => {
  const dir = await tempDir();
  const server = await startServer(cmsHandler(200));
  try {
    const runtimeOut = join(dir, 'runtime-arm-E.json');
    const runtimeResult = await runBench([
      'runtime', '--arm', 'E', '--base-url', server.origin,
      '--duration-sec', '0.5', '--concurrency', '3', '--out', runtimeOut, '--json',
    ]);
    assert.equal(runtimeResult.code, 0, runtimeResult.stderr);
    const runtimeReceipt = JSON.parse(await readFile(runtimeOut, 'utf8'));

    const other = await runBench([
      'runtime', '--arm', 'B', '--base-url', server.origin, '--mode', 'open-loop', '--rates', '20',
      '--duration-sec', '0.5', '--out', join(dir, 'runtime-arm-B.json'), '--json',
    ]);
    assert.equal(other.code, 0, other.stderr);

    const qualServer = await startServer(cmsHandler(404));
    let qualifyOut;
    try {
      qualifyOut = join(dir, 'qualify-arm-B.json');
      await runBench(['qualify', '--arm', 'B', '--base-url', qualServer.origin, '--out', qualifyOut, '--json']);
    } finally {
      await qualServer.close();
    }

    const output = join(dir, 'report.md');
    const result = await runBench(['report', '--input-dir', dir, '--output', output, '--json']);
    assert.equal(result.code, 0, result.stderr);
    const summary = jsonOf(result);
    assert.equal(summary.status, 'pass');
    assert.equal(summary.experimentStatus, 'NOT_RUN');
    assert.equal(summary.claimsComparativeAdvantage, false);
    assert.equal(summary.counts.runtime, 2);
    assert.equal(summary.counts.qualification, 1);

    const markdown = await readFile(output, 'utf8');
    assert.match(markdown, /^# OrangeCodeFramework comparative benchmark report/m);
    for (const heading of [
      '## Executive conclusion',
      '## Method and reproducibility',
      '## Functional parity (qualification)',
      '## Stage-1 Pilot gate (unscored)',
      '## Agent development and maintenance (scored)',
      '## Runtime and build performance (M6, separate load-generator records)',
      '## Adoption / maintainability / economics',
      '## Limitations, decision and follow-up',
    ]) {
      assert.ok(markdown.includes(heading), 'missing template section: ' + heading);
    }
    assert.ok(markdown.includes('NOT_RUN'), 'unexecuted stages must be labelled NOT_RUN');
    assert.ok(markdown.includes('inconclusive'), 'the comparative claim must stay inconclusive');
    assert.ok(markdown.includes('伪造结果：无'), 'the report must state that no result was fabricated');
    assert.equal(markdown.includes('comparative advantage supported'), false);
    assert.ok(markdown.includes(String(runtimeReceipt.latencyMs.p95)), 'measured p95 must appear in the report');
    assert.ok(markdown.includes(runtimeReceipt.totals.requestsPerSecond + ' req/s'));
    assert.ok(markdown.includes('qualify-arm-B.json'));
    assert.match(markdown, /正式运行时对照：NOT_RUN/);
    assert.doesNotMatch(markdown, /E 相对 B 的 p95 变化/);
  } finally {
    await server.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('report on an empty directory marks the whole experiment NOT_RUN', async () => {
  const dir = await tempDir();
  try {
    const output = join(dir, 'report.md');
    const result = await runBench(['report', '--input-dir', dir, '--output', output, '--json']);
    assert.equal(result.code, 0, result.stderr);
    const markdown = await readFile(output, 'utf8');
    assert.ok(markdown.includes('Status: NOT RUN'));
    assert.ok(markdown.includes('NOT_RUN'));
    assert.equal(markdown.includes('comparative advantage supported'), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
