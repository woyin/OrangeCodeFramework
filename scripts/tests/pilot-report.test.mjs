import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs';
import { join, relative, sep } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  EVALUATION_SUFFIX, EXIT, REPORT_KIND, REPORT_SCHEMA_VERSION, TRACE_SUFFIX,
} from '../../benchmarks/analysis/pilot-report.mjs';

const repo = fileURLToPath(new URL('../../', import.meta.url));
const script = join(repo, 'benchmarks/analysis/pilot-report.mjs');
const json = (value) => JSON.stringify(value, null, 2) + '\n';
const rel = (path) => relative(repo, path).split(sep).join('/');

function scratch(t) {
  const root = join(repo, '.ocf');
  mkdirSync(root, { recursive: true });
  const dir = mkdtempSync(join(root, 'pilot-report-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function cli(args) {
  const result = spawnSync(process.execPath, [script, ...args], { cwd: repo, encoding: 'utf8', timeout: 60000 });
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  return result;
}

function readReport(dir, name = 'report.json') {
  return JSON.parse(readFileSync(join(dir, name), 'utf8'));
}

const DEFAULT_TOKENS = { input: 900, output: 100, cachedInput: null, total: 1000 };

function evaluationRecord(options) {
  const {
    runId, arm, taskId, repetition = 1, status = 'pass', failedChecks = [],
    tokens = DEFAULT_TOKENS, wallMs = 1000, toolCalls = 1, cost = 0.01, exceeds = [],
  } = options;
  return {
    run: { runId, arm, taskId, repetition, seed: 20261209 },
    agentStatus: 'completed',
    evalCode: status === 'pass' ? 0 : 1,
    evalStatus: status,
    traceExitCode: 0,
    limits: { elapsedMs: wallMs, tokens: tokens === null ? null : tokens.total, toolCalls },
    exceeds,
    cost,
    failedChecks,
    receipts: [],
  };
}

function traceRecord(options) {
  const {
    runId, arm, taskId, repetition = 1, tokens = DEFAULT_TOKENS, wallMs = 1000, toolCalls = 1,
    cost = 0.01, traceStatus = 'completed', acceptance = [], usageMissing = false,
  } = options;
  return {
    schemaVersion: '1.1',
    runId,
    arm,
    taskId,
    repetition,
    status: traceStatus,
    wallMs,
    toolCalls,
    usage: usageMissing ? null : {
      inputTokens: tokens.input,
      outputTokens: tokens.output,
      cachedInputTokens: tokens.cachedInput,
      totalTokens: tokens.total,
      billedCost: cost,
      currency: cost === null ? null : 'USD',
    },
    acceptance,
  };
}

function writeRun(dir, options) {
  writeFileSync(join(dir, options.runId + EVALUATION_SUFFIX), json(evaluationRecord(options)));
  writeFileSync(join(dir, options.runId + TRACE_SUFFIX), json(traceRecord(options)));
}

function evidenceDir(t) {
  const dir = scratch(t);
  const evidence = join(dir, 'evidence');
  mkdirSync(evidence);
  return { root: dir, evidence, out: join(dir, 'out') };
}

test('mixed pass and fail runs aggregate failures, cost, percentiles and recorded limits', (t) => {
  const { evidence, out } = evidenceDir(t);
  writeRun(evidence, {
    runId: 'pilot-B-T06-1', arm: 'B', taskId: 'T06', cost: 0.01, wallMs: 2000, toolCalls: 1,
  });
  writeRun(evidence, {
    runId: 'pilot-B-T06-2', arm: 'B', taskId: 'T06', repetition: 2, status: 'fail',
    failedChecks: ['race'], cost: 0.03, wallMs: 4000, toolCalls: 5, traceStatus: 'budget_exhausted',
    tokens: { input: 2500, output: 500, cachedInput: null, total: 3000 }, exceeds: ['tokens'],
    acceptance: [{ id: 'race', status: 'fail' }, { id: 'audit', status: 'pass' }],
  });
  writeRun(evidence, {
    runId: 'pilot-E-T08-1', arm: 'E', taskId: 'T08', cost: 0.05, wallMs: 6000, toolCalls: 1,
    tokens: { input: 4500, output: 500, cachedInput: 1000, total: 5000 },
    exceeds: ['tokens', 'elapsedMs'],
  });

  const result = cli(['--evidence-dir', rel(evidence), '--out', rel(out)]);
  assert.equal(result.status, EXIT.ok, result.stdout + result.stderr);

  const report = readReport(out);
  assert.equal(report.schemaVersion, REPORT_SCHEMA_VERSION);
  assert.equal(report.kind, REPORT_KIND);
  assert.equal(report.method.significanceTested, false);
  assert.equal(report.inputs.records, 3);
  assert.equal(report.inputs.evaluationFiles, 3);
  assert.equal(report.inputs.traceFiles, 3);
  assert.equal(report.inputs.maxRunsPerCell, 2);
  assert.equal(report.totals.runs, 3);
  assert.equal(report.totals.passed, 2);
  assert.equal(report.totals.failed, 1);
  assert.equal(report.totals.unknownStatus, 0);
  assert.deepEqual(report.totals.tasks, ['T06', 'T08']);
  assert.deepEqual(report.runs.map((run) => run.runId), ['pilot-B-T06-1', 'pilot-B-T06-2', 'pilot-E-T08-1']);

  const armB = report.arms.find((arm) => arm.arm === 'B');
  assert.equal(armB.runs, 2);
  assert.equal(armB.passed, 1);
  assert.equal(armB.failed, 1);
  assert.deepEqual(armB.cost, { totalUsd: 0.04, meanUsd: 0.02, knownRuns: 2 });
  assert.deepEqual(armB.tokens.total, { p50: 2000, p95: 2900, knownRuns: 2 });
  assert.deepEqual(armB.wallMs, { p50: 3000, p95: 3900, knownRuns: 2 });
  assert.deepEqual(armB.failures, [{ runId: 'pilot-B-T06-2', taskId: 'T06', failedChecks: ['race'] }]);
  assert.deepEqual(armB.exceedsDeclaredLimits, {
    known: true, runs: 1, runIds: ['pilot-B-T06-2'], metrics: { tokens: 1 },
  });
  const taskB06 = armB.tasks.find((task) => task.taskId === 'T06');
  assert.equal(taskB06.runs, 2);
  assert.equal(taskB06.exceedsDeclaredLimits.runs, 1);

  const armE = report.arms.find((arm) => arm.arm === 'E');
  assert.deepEqual(armE.tokens.input, { p50: 4500, p95: 4500, knownRuns: 1 });
  assert.deepEqual(armE.tokens.cachedInput, { p50: 1000, p95: 1000, knownRuns: 1 });
  assert.deepEqual(armE.exceedsDeclaredLimits.metrics, { elapsedMs: 1, tokens: 1 });

  const failedRun = report.runs.find((run) => run.runId === 'pilot-B-T06-2');
  assert.equal(failedRun.pass, false);
  assert.equal(failedRun.traceStatus, 'budget_exhausted');
  assert.deepEqual(failedRun.failedChecks, ['race']);

  const markdown = readFileSync(join(out, 'report.md'), 'utf8');
  assert.match(markdown, /## 失败清单/);
  assert.match(markdown, /pilot-B-T06-2/);
  assert.match(markdown, /race/);
  assert.match(markdown, /## 超声明上限明细/);
  assert.match(markdown, /tokens: 1/);
  assert.match(markdown, /不计算显著性/);
});

test('a missing usage block stays null and renders NA instead of zero', (t) => {
  const { evidence, out } = evidenceDir(t);
  writeRun(evidence, {
    runId: 'pilot-E-T15-1', arm: 'E', taskId: 'T15', usageMissing: true, tokens: null,
    cost: null, wallMs: 1234, toolCalls: 7, exceeds: [],
  });

  const result = cli(['--evidence-dir', rel(evidence), '--out', rel(out)]);
  assert.equal(result.status, EXIT.ok, result.stdout + result.stderr);

  const report = readReport(out);
  const [run] = report.runs;
  assert.equal(run.costUsd, null);
  assert.deepEqual(run.tokens, { input: null, output: null, cachedInput: null, total: null });
  assert.equal(run.wallMs, 1234);
  assert.equal(run.toolCalls, 7);
  for (const field of ['trace.usage', 'tokens.total', 'costUsd']) {
    assert.ok(run.missing.includes(field), 'expected ' + field + ' in ' + JSON.stringify(run.missing));
  }
  assert.deepEqual(report.totals.cost, { totalUsd: null, meanUsd: null, knownRuns: 0 });
  assert.deepEqual(report.totals.tokens.total, { p50: null, p95: null, knownRuns: 0 });
  assert.deepEqual(report.totals.wallMs, { p50: 1234, p95: 1234, knownRuns: 1 });

  const markdown = readFileSync(join(out, 'report.md'), 'utf8');
  assert.match(markdown, /NA/);
  assert.doesNotMatch(markdown, /\| 0\.000000 \|/);
  assert.match(markdown, /pilot-E-T15-1/);
  assert.match(markdown, /trace\.usage/);
});

test('an empty or record-free evidence directory is refused without writing output', (t) => {
  const dir = scratch(t);
  const empty = join(dir, 'empty');
  mkdirSync(empty);
  const out = join(dir, 'out');

  const refused = cli(['--evidence-dir', rel(empty), '--out', rel(out)]);
  assert.equal(refused.status, EXIT.evidence, refused.stdout + refused.stderr);
  assert.match(refused.stdout, /^refused: no \.evaluation\.json or \.trace\.json records/m);
  assert.equal(existsSync(out), false, 'a refusal must not create the output directory');

  const unrelated = join(dir, 'unrelated');
  mkdirSync(unrelated);
  writeFileSync(join(unrelated, 'pilot-B-T06-1.agent.json'), json({ runId: 'pilot-B-T06-1' }));
  const noRecords = cli(['--evidence-dir', rel(unrelated), '--out', rel(out)]);
  assert.equal(noRecords.status, EXIT.evidence);
  assert.match(noRecords.stdout, /refused: no \.evaluation\.json/);
});

test('invocation errors are reported as usage errors', (t) => {
  const dir = scratch(t);
  const missingArgs = cli([]);
  assert.equal(missingArgs.status, EXIT.usage);
  assert.match(missingArgs.stdout, /usage error: --evidence-dir <dir> is required/);

  const missingOut = cli(['--evidence-dir', rel(dir)]);
  assert.equal(missingOut.status, EXIT.usage);
  assert.match(missingOut.stdout, /usage error: --out <dir> is required/);

  const absent = cli(['--evidence-dir', rel(join(dir, 'absent')), '--out', rel(join(dir, 'out'))]);
  assert.equal(absent.status, EXIT.usage);
  assert.match(absent.stdout, /--evidence-dir does not exist/);

  const file = join(dir, 'record.txt');
  writeFileSync(file, 'not a directory');
  const notDirectory = cli(['--evidence-dir', rel(file), '--out', rel(join(dir, 'out'))]);
  assert.equal(notDirectory.status, EXIT.usage);
  assert.match(notDirectory.stdout, /--evidence-dir is not a directory/);
});

test('the same input twice produces byte-identical report.json and report.md', (t) => {
  const { evidence, root } = evidenceDir(t);
  writeRun(evidence, { runId: 'pilot-B-T06-1', arm: 'B', taskId: 'T06' });
  writeRun(evidence, {
    runId: 'pilot-B-T06-2', arm: 'B', taskId: 'T06', repetition: 2, status: 'fail',
    failedChecks: ['audit'], cost: 0.02, exceeds: ['elapsedMs'],
  });
  writeRun(evidence, { runId: 'pilot-E-T08-1', arm: 'E', taskId: 'T08', cost: null, usageMissing: true, tokens: null });

  const first = join(root, 'out-1');
  const second = join(root, 'out-2');
  assert.equal(cli(['--evidence-dir', rel(evidence), '--out', rel(first)]).status, EXIT.ok);
  assert.equal(cli(['--evidence-dir', rel(evidence), '--out', rel(second)]).status, EXIT.ok);

  const firstJson = readFileSync(join(first, 'report.json'), 'utf8');
  const secondJson = readFileSync(join(second, 'report.json'), 'utf8');
  assert.equal(firstJson, secondJson);
  assert.equal(readFileSync(join(first, 'report.md'), 'utf8'), readFileSync(join(second, 'report.md'), 'utf8'));

  assert.ok(firstJson.endsWith('\n'), 'report.json ends with a newline');
  assert.doesNotMatch(firstJson, /\d{4}-\d{2}-\d{2}T/, 'no ISO timestamp is written');
  assert.doesNotMatch(readFileSync(join(first, 'report.md'), 'utf8'), /\d{4}-\d{2}-\d{2}T/);

  const report = JSON.parse(firstJson);
  assert.deepEqual(report.runs.map((run) => run.runId), ['pilot-B-T06-1', 'pilot-B-T06-2', 'pilot-E-T08-1']);
  assert.deepEqual(report.inputs.runIds, [...report.inputs.runIds].sort());
});

test('a record with only an evaluation file is counted with its trace side marked missing', (t) => {
  const { evidence, out } = evidenceDir(t);
  writeFileSync(join(evidence, 'pilot-E-T06-1' + EVALUATION_SUFFIX), json(evaluationRecord({
    runId: 'pilot-E-T06-1', arm: 'E', taskId: 'T06', wallMs: 2000, toolCalls: 3, cost: 0.02,
  })));

  const result = cli(['--evidence-dir', rel(evidence), '--out', rel(out)]);
  assert.equal(result.status, EXIT.ok, result.stdout + result.stderr);

  const report = readReport(out);
  const [run] = report.runs;
  assert.equal(run.evidence.trace, null);
  assert.ok(run.missing.includes('trace'));
  assert.equal(run.wallMs, 2000);
  assert.equal(run.toolCalls, 3);
  assert.equal(run.costUsd, 0.02);
  assert.deepEqual(run.tokens, { input: null, output: null, cachedInput: null, total: null });
  assert.equal(run.pass, true);
});

test('inconsistent or unreadable evidence is refused with a named reason', (t) => {
  const { evidence, out } = evidenceDir(t);
  writeRun(evidence, { runId: 'pilot-B-T06-1', arm: 'B', taskId: 'T06' });
  const conflicting = traceRecord({ runId: 'pilot-B-T06-1', arm: 'E', taskId: 'T06' });
  writeFileSync(join(evidence, 'pilot-B-T06-1' + TRACE_SUFFIX), json(conflicting));

  const mismatch = cli(['--evidence-dir', rel(evidence), '--out', rel(out)]);
  assert.equal(mismatch.status, EXIT.evidence);
  assert.match(mismatch.stdout, /refused: record pilot-B-T06-1 disagrees on arm: evaluation B, trace E/);

  writeFileSync(join(evidence, 'pilot-B-T06-1' + TRACE_SUFFIX), '{ not json');
  const broken = cli(['--evidence-dir', rel(evidence), '--out', rel(out)]);
  assert.equal(broken.status, EXIT.evidence);
  assert.match(broken.stdout, /refused: trace record pilot-B-T06-1\.trace\.json is not valid JSON/);
  assert.equal(existsSync(out), false);
});
