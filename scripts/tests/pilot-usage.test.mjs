import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import addFormats from 'ajv-formats';
import Ajv2020 from 'ajv/dist/2020.js';

import { recordRun } from '../pilot-runner.mjs';

const repo = fileURLToPath(new URL('../../', import.meta.url));
const readJSON = (path) => JSON.parse(readFileSync(path, 'utf8'));
const plan = readJSON(join(repo, 'benchmark/plan.json'));
const limits = plan.pilot;
const cli = (...args) => execFileSync(process.execPath, [join(repo, 'scripts/pilot-runner.mjs'), ...args], { cwd: tmpdir(), encoding: 'utf8' });
const ajv = addFormats(new Ajv2020({ allErrors: true }));
const validate = ajv.compile(readJSON(join(repo, 'benchmark/run.schema.json')));

// A minimal workspace keeps these usage tests fast: the baseline claims no files, so
// the empty directory yields zero change counts and only usage/freezing code is exercised.
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'ocf-pilot-usage-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const workDir = join(root, 'workspace');
  mkdirSync(workDir);
  const run = { runId: 'pilot-B-T06-1', arm: 'B', taskId: 'T06', repetition: 1, seed: plan.randomizationSeed };
  writeFileSync(`${workDir}.pilot-baseline.json`, JSON.stringify({ run, planHash: 'a'.repeat(64), files: {} }));
  const evalPath = join(root, 'evaluation.json');
  writeFileSync(evalPath, JSON.stringify({ status: 'pass', checks: [{ id: 'T06.01', status: 'pass' }] }));
  const base = {
    'run-id': run.runId, arm: run.arm, task: run.taskId, rep: String(run.repetition),
    'work-dir': workDir, model: 'usage-test-model', 'wall-sec': '1', 'tool-calls': '0', 'eval-json': evalPath,
  };
  let index = 0;
  const record = (extra = {}) => recordRun(run, limits, { ...base, out: join(root, `record-${index += 1}.json`), ...extra });
  return { root, run, workDir, evalPath, base, record };
}

test('records absent sub-counts as null without inventing totals', (t) => {
  const { record } = fixture(t);
  const { out, record: result } = record();
  assert.ok(validate(result), ajv.errorsText(validate.errors));
  assert.deepEqual({
    inputTokens: result.usage.inputTokens, outputTokens: result.usage.outputTokens,
    cachedInputTokens: result.usage.cachedInputTokens, reasoningTokens: result.usage.reasoningTokens,
    totalTokens: result.usage.totalTokens,
  }, { inputTokens: null, outputTokens: null, cachedInputTokens: null, reasoningTokens: null, totalTokens: null });
  assert.equal(result.usage.missingReason, 'Token counts not supplied');
  assert.deepEqual(readJSON(out), result);
});

test('records cached input and reasoning as subsets without double counting', (t) => {
  const { record } = fixture(t);
  const { record: result } = record({
    'prompt-tokens': '1000', 'completion-tokens': '800',
    'cached-input-tokens': '600', 'reasoning-tokens': '300',
  });
  assert.ok(validate(result), ajv.errorsText(validate.errors));
  assert.equal(result.usage.inputTokens, 1000);
  assert.equal(result.usage.outputTokens, 800);
  assert.equal(result.usage.cachedInputTokens, 600);
  assert.equal(result.usage.reasoningTokens, 300);
  assert.equal(result.usage.totalTokens, 1800);
  assert.equal(result.usage.missingReason, null);
  assert.match(result.usage.semantics, /never added again/);
});

test('does not charge sub-counts against the frozen token ceiling', (t) => {
  const { record } = fixture(t);
  const ceiling = limits.tokenCeiling;
  const atCeiling = record({
    'prompt-tokens': String(ceiling), 'completion-tokens': '0',
    'cached-input-tokens': String(ceiling), 'reasoning-tokens': '0',
  }).record;
  assert.equal(atCeiling.usage.totalTokens, ceiling);
  assert.equal(atCeiling.status, 'pass');
  const overCeiling = record({
    'prompt-tokens': String(ceiling + 1), 'completion-tokens': '0',
    'cached-input-tokens': String(ceiling + 1), 'reasoning-tokens': '0',
  }).record;
  assert.equal(overCeiling.usage.totalTokens, ceiling + 1);
  assert.equal(overCeiling.status, 'budget_exhausted');
});

for (const [label, extra, pattern] of [
  ['negative cached input', { 'prompt-tokens': '10', 'cached-input-tokens': '-1' }, /Invalid --cached-input-tokens: -1/],
  ['negative reasoning', { 'completion-tokens': '10', 'reasoning-tokens': '-1' }, /Invalid --reasoning-tokens: -1/],
  ['fractional sub-count', { 'completion-tokens': '10', 'reasoning-tokens': '1.5' }, /Invalid --reasoning-tokens: 1.5/],
  ['non-numeric sub-count', { 'prompt-tokens': '10', 'cached-input-tokens': 'many' }, /Invalid --cached-input-tokens: many/],
  ['blank sub-count', { 'prompt-tokens': '10', 'cached-input-tokens': '   ' }, /Invalid --cached-input-tokens/],
  ['cached input above input', { 'prompt-tokens': '10', 'cached-input-tokens': '11' }, /--cached-input-tokens cannot exceed --prompt-tokens/],
  ['reasoning above output', { 'completion-tokens': '10', 'reasoning-tokens': '11' }, /--reasoning-tokens cannot exceed --completion-tokens/],
  ['cached input without input', { 'cached-input-tokens': '5' }, /--cached-input-tokens requires --prompt-tokens/],
  ['reasoning without output', { 'reasoning-tokens': '5' }, /--reasoning-tokens requires --completion-tokens/],
]) {
  test(`rejects ${label} and writes no record`, (t) => {
    const { root, run, base } = fixture(t);
    const out = join(root, 'rejected.json');
    assert.throws(() => recordRun(run, limits, { ...base, out, ...extra }), pattern);
    assert.equal(existsSync(out), false, `${label} must not persist a record`);
  });
}

test('record-run CLI accepts the optional sub-count flags', (t) => {
  const { root, run, base } = fixture(t);
  const out = join(root, 'cli.json');
  const args = ['record-run', '--run-id', run.runId, '--arm', run.arm, '--task', run.taskId, '--rep', '1',
    '--work-dir', base['work-dir'], '--model', base.model, '--wall-sec', '1', '--tool-calls', '0',
    '--eval-json', base['eval-json'], '--out', out,
    '--prompt-tokens', '1000', '--completion-tokens', '800',
    '--cached-input-tokens', '600', '--reasoning-tokens', '300'];
  assert.equal(cli(...args).trim(), out);
  const record = readJSON(out);
  assert.ok(validate(record), ajv.errorsText(validate.errors));
  assert.equal(record.usage.cachedInputTokens, 600);
  assert.equal(record.usage.reasoningTokens, 300);
  assert.equal(record.usage.totalTokens, 1800);
  const rejected = join(root, 'cli-rejected.json');
  const invalidArgs = args.filter((value) => !['--cached-input-tokens', '600', '--reasoning-tokens', '300'].includes(value));
  invalidArgs[invalidArgs.indexOf(out)] = rejected;
  // A dash-prefixed value must use the --flag=value form so parseArgs hands it to the runner.
  assert.throws(() => cli(...invalidArgs, '--cached-input-tokens=-5'), /Invalid --cached-input-tokens: -5/);
  assert.equal(existsSync(rejected), false);
});
