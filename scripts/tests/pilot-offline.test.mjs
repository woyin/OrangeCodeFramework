import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import addFormats from 'ajv-formats';
import Ajv2020 from 'ajv/dist/2020.js';

const repo = fileURLToPath(new URL('../../', import.meta.url));
const readJSON = (path) => JSON.parse(readFileSync(path, 'utf8'));
const plan = readJSON(join(repo, 'benchmark/plan.json'));
const validateRecord = addFormats(new Ajv2020({ allErrors: true }))
  .compile(readJSON(join(repo, 'benchmark/run.schema.json')));
const offline = (...args) => spawnSync(process.execPath, [join(repo, 'scripts/pilot-offline.mjs'), ...args], {
  cwd: tmpdir(), encoding: 'utf8',
});

function temp(t) {
  const dir = mkdtempSync(join(tmpdir(), 'ocf-pilot-offline-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function run(t, runId, ...args) {
  const root = temp(t);
  const result = offline('--run-id', runId, '--out-dir', root, '--json', ...args);
  assert.equal(result.status, 0, result.stderr);
  const summary = JSON.parse(result.stdout);
  assert.ok(validateRecord(readJSON(summary.recordPath)), JSON.stringify(validateRecord.errors));
  return { summary, record: readJSON(summary.recordPath), root };
}

test('completes a frozen run offline and records schema-valid synthetic usage', (t) => {
  const planSource = readFileSync(join(repo, 'benchmark/plan.json'), 'utf8');
  const { summary, record } = run(t, 'pilot-B-T06-1');
  assert.equal(summary.status, 'completed');
  assert.equal(record.status, 'not_run');
  assert.equal(record.fullSuccess, null);
  assert.equal(record.wallMs, null);
  assert.equal(summary.driver.status, 'completed');
  assert.equal(record.runId, 'pilot-B-T06-1');
  assert.equal(record.arm, 'B');
  assert.equal(record.taskId, 'T06');
  assert.equal(record.repetition, 1);
  assert.equal(record.phase, 'pilot');
  assert.equal(record.experimentId, 'stage-1-pilot-offline');
  assert.equal(record.model, 'offline-synthetic');
  assert.equal(record.harness, 'pilot-runner/offline-driver');
  assert.equal(record.usage.provider, 'offline-synthetic');
  assert.equal(record.usage.billedCost, null);
  assert.equal(record.usage.totalTokens, null);
  assert.equal(record.toolCalls, null);
  assert.equal(summary.driver.inputTokens, 8700);
  assert.equal(summary.driver.outputTokens, 1700);
  assert.equal(summary.driver.toolCalls, 2);
  assert.equal(record.authoredFilesChanged, 1);
  assert.equal(record.generatedFilesChanged, 0);
  assert.match(record.notes, /Synthetic offline integration run/);
  assert.match(record.notes, /not scored evidence/);
  assert.equal(record.planHash, createHash('sha256').update(planSource).digest('hex'));
  assert.equal(readFileSync(join(repo, 'benchmark/plan.json'), 'utf8'), planSource);
  assert.match(readFileSync(summary.promptPath, 'utf8'), /Restore atomic compare-and-set/);
  assert.match(readFileSync(join(summary.workDir, 'offline-pilot-driver.md'), 'utf8'),
    /- runId: pilot-B-T06-1[\s\S]*- verified: yes/);
});

test('repeats a run byte-identically apart from wall-clock fields', (t) => {
  const strip = (record) => {
    const { startAt, endAt, wallMs, reports, ...rest } = record;
    return rest;
  };
  const first = run(t, 'pilot-E-no-context-T08-2');
  const second = run(t, 'pilot-E-no-context-T08-2');
  assert.notEqual(first.summary.recordPath, second.summary.recordPath);
  assert.deepEqual(strip(first.record), strip(second.record));
  for (const record of [first.record, second.record]) {
    assert.ok(Date.parse(record.startAt) <= Date.parse(record.endAt));
    assert.equal(record.arm, 'E-no-context');
    assert.equal(record.taskId, 'T08');
  }
});

test('refuses a request whose declared input bound cannot be reserved', (t) => {
  const { summary, record } = run(t, 'pilot-E-T15-1', '--scenario', 'token-ceiling');
  assert.equal(summary.driver.status, 'budget_exhausted');
  assert.equal(record.status, 'not_run');
  assert.equal(record.fullSuccess, null);
  assert.equal(record.usage.totalTokens, null);
  assert.equal(summary.driver.toolCalls, 0);
  assert.deepEqual(record.acceptance, [{ id: 'T15.offline-driver', status: 'not_run', weight: 1, critical: false }]);
  assert.equal(existsSync(join(summary.workDir, 'offline-pilot-driver.md')), false);
});

test('stops the driver at the frozen tool ceiling', (t) => {
  const { summary, record } = run(t, 'pilot-B-T08-1', '--scenario', 'tool-ceiling');
  assert.equal(summary.driver.status, 'budget_exhausted');
  assert.equal(record.status, 'not_run');
  assert.equal(summary.driver.toolCalls, plan.pilot.toolCallCeiling);
  assert.equal(record.authoredFilesChanged, 0);
  assert.equal(existsSync(join(summary.workDir, 'offline-pilot-driver.md')), false);
});

test('refuses to write offline output inside frozen evidence', (t) => {
  const root = join(repo, '.ocf/bench/offline-guard');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const outDir of [root, join(repo, 'benchmarks/offline-guard')]) {
    const result = offline('--run-id', 'pilot-B-T06-1', '--out-dir', outDir, '--json');
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Refusing to write offline output inside frozen evidence/);
    assert.equal(existsSync(outDir), false);
  }
});

test('rejects unknown runs and scenarios without writing output', (t) => {
  const root = temp(t);
  const unknownRun = offline('--run-id', 'pilot-Z-T00-1', '--out-dir', root, '--json');
  assert.equal(unknownRun.status, 1);
  assert.match(unknownRun.stderr, /Unknown run ID/);
  const unknownScenario = offline('--run-id', 'pilot-B-T06-1', '--out-dir', root, '--scenario', 'reward-hack', '--json');
  assert.equal(unknownScenario.status, 1);
  assert.match(unknownScenario.stderr, /Unknown offline scenario/);
  const missingRun = offline('--out-dir', root, '--json');
  assert.equal(missingRun.status, 1);
  assert.match(missingRun.stderr, /Missing --run-id/);
  assert.deepEqual(readdirSync(root), []);
});
