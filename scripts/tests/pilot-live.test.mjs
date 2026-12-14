
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import addFormats from 'ajv-formats';
import Ajv2020 from 'ajv/dist/2020.js';

import { runPilotBudgeted } from '../pilot-budget.mjs';
import {
  boundInputTokens, createLiveSession, readReceipt, runLiveDescriptor, runLivePilot, validateProvider,
} from '../pilot-live.mjs';
import { planPath } from '../pilot-runner.mjs';

const repo = fileURLToPath(new URL('../../', import.meta.url));
const cli = join(repo, 'scripts/pilot-live.mjs');
const liveSource = readFileSync(join(repo, 'scripts/pilot-live.mjs'), 'utf8');
const readJSON = (path) => JSON.parse(readFileSync(path, 'utf8'));
const validateRecord = addFormats(new Ajv2020({ allErrors: true }))
  .compile(readJSON(join(dirname(planPath), 'run.schema.json')));

const receipt = (overrides = {}) => ({
  inputTokens: 4000, outputTokens: 300, cachedInputTokens: 1200,
  reasoningTokens: 200, costUsd: 0.42, text: 'done', ...overrides,
});

function provider(run, overrides = {}) {
  return {
    providerId: 'fake-local',
    provider: 'fake',
    model: 'fake-model',
    maxInputTokens: 200000,
    maxOutputTokens: 1500,
    promptOverheadTokens: 5000,
    run,
    ...overrides,
  };
}

function root(t) {
  const dir = mkdtempSync(join(repo, '.ocf/pilot-live-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function live(...args) {
  return spawnSync(process.execPath, [cli, ...args], { cwd: repo, encoding: 'utf8' });
}

test('adapter has no external command, environment or key execution path', () => {
  assert.doesNotMatch(liveSource, /node:child_process|spawnSync|spawn\(/);
  assert.doesNotMatch(liveSource, /process\.env|readFileSync\([^)]*\.key|apiKey|secret/i);
});

test('CLI fails closed without a configured trusted provider', (t) => {
  const dir = root(t);
  const result = live('--run-id', 'pilot-B-T06-1', '--out-dir', join(dir, 'run'), '--json');
  assert.equal(result.status, 3, result.stderr);
  assert.match(result.stderr, /No trusted provider configured/);
  assert.equal(existsSync(join(dir, 'run')), false);
});

test('refuses external eval and model overrides', async (t) => {
  const dir = root(t);
  const base = provider(async (session, { prompt }) => {
    await session.request(prompt, async () => receipt());
    return { text: 'done' };
  });
  await assert.rejects(runLivePilot('pilot-B-T06-1', { provider: base, outDir: join(dir, 'a'), model: 'forged' }),
    /Live options has unverified keys: model/);
  await assert.rejects(runLivePilot('pilot-B-T06-1', {
    provider: base, outDir: join(dir, 'b'), evalJson: join(dir, 'forged.json'),
  }), /Live options has unverified keys: evalJson/);
});

test('refuses an absent or self-attesting provider declaration', () => {
  assert.throws(() => validateProvider(undefined), /No trusted provider configured/);
  assert.throws(() => validateProvider(provider(async () => ({}), { charsPerToken: 2 })),
    /unverified keys: charsPerToken/);
  assert.throws(() => validateProvider(provider(async () => ({}), { promptOverheadTokens: 0 })),
    /promptOverheadTokens must be a positive integer/);
  assert.throws(() => validateProvider(provider(async () => ({}), { run: 'node cli' })),
    /Provider run must be an injected async function/);
});

test('bounds one round by UTF-8 bytes plus code-owned overhead', () => {
  assert.equal(boundInputTokens('abc', 10), 13);
  assert.equal(boundInputTokens('中文', 1), 7);
  assert.throws(() => boundInputTokens('abc', 0), /Prompt overhead must be a positive integer/);
});

test('normalizes a receipt without double counting cache or reasoning', () => {
  const parsed = readReceipt(receipt());
  assert.equal(parsed.inputTokens, 4000);
  assert.equal(parsed.outputTokens, 300);
  assert.equal(parsed.cachedInputTokens, 1200);
  assert.equal(parsed.reasoningTokens, 200);
  assert.equal(readReceipt({ inputTokens: 10, outputTokens: 5 }).cachedInputTokens, null);
  assert.throws(() => readReceipt({ inputTokens: 10, outputTokens: 5, cachedInputTokens: 11 }),
    /cached input tokens above its total/);
  assert.throws(() => readReceipt({ inputTokens: 10, outputTokens: 5, reasoningTokens: 6 }),
    /reasoning tokens above its total/);
  assert.throws(() => readReceipt({ inputTokens: -1, outputTokens: 5 }),
    /invalid input token count/);
});

test('completes a bounded run and persists real usage splits to the runner record', async (t) => {
  const dir = root(t);
  const calls = [];
  const injected = provider(async (session, { prompt, workDir }) => {
    assert.match(workDir, /workspace$/);
    const round = await session.request(prompt, async ({ maxOutputTokens, signal, round: index }) => {
      assert.equal(maxOutputTokens, 1500);
      assert.equal(index, 1);
      assert.ok(signal instanceof AbortSignal);
      calls.push({ maxOutputTokens, round: index });
      return receipt();
    });
    await session.tool(async () => 'inspected');
    return { text: round.text };
  });
  const result = await runLivePilot('pilot-B-T06-1', { provider: injected, outDir: join(dir, 'run') });
  const summary = result.summary;
  assert.equal(summary.status, 'completed');
  assert.equal(summary.model, 'fake-model');
  assert.equal(summary.inputTokens, 4000);
  assert.equal(summary.outputTokens, 300);
  assert.equal(summary.totalTokens, 4300);
  assert.equal(summary.cachedInputTokens, 1200);
  assert.equal(summary.reasoningTokens, 200);
  assert.equal(summary.costUsd, 0.42);
  assert.equal(summary.toolCalls, 1);
  assert.equal(summary.rounds, 1);
  assert.equal(calls.length, 1);
  assert.equal(readJSON(result.summaryPath).inputTokens, 4000);

  const record = readJSON(result.recordPath);
  assert.ok(validateRecord(record), JSON.stringify(validateRecord.errors));
  assert.equal(record.usage.inputTokens, 4000);
  assert.equal(record.usage.outputTokens, 300);
  assert.equal(record.usage.totalTokens, 4300);
  assert.equal(record.usage.cachedInputTokens, 1200);
  assert.equal(record.usage.reasoningTokens, 200);
  assert.equal(record.usage.billedCost, 0.42);
  assert.equal(record.toolCalls, 1);
  assert.equal(record.model, 'fake-model');
});

test('runs an explicit non-pilot descriptor with its own frozen limits', async (t) => {
  const dir = root(t);
  const run = {
    runId: 'stage2-E2-E-T05-1', arm: 'E', taskId: 'T05', repetition: 1, seed: 20261209,
  };
  const limits = { wallSeconds: 30, tokenCeiling: 50000, toolCallCeiling: 5 };
  let promptSeen = null;
  const injected = provider(async (session, { prompt, toolCallCeiling }) => {
    promptSeen = prompt;
    assert.equal(toolCallCeiling, 5);
    await session.request(prompt, async () => receipt());
    return { text: 'done' };
  });
  const result = await runLiveDescriptor(run, { provider: injected, outDir: join(dir, 'run'), limits });
  assert.equal(result.summary.status, 'completed');
  assert.equal(result.summary.runId, run.runId);
  assert.match(promptSeen, /T05 — Unsaved changes recovery/);
  assert.match(promptSeen, /Limits: 30 seconds, 50000 tokens, 5 tool calls\./);
  const record = readJSON(result.recordPath);
  assert.ok(validateRecord(record), JSON.stringify(validateRecord.errors));
  assert.equal(record.runId, run.runId);
  assert.equal(record.taskId, 'T05');
  assert.equal(record.arm, 'E');
  assert.equal(record.repetition, 1);
  assert.equal(record.seed, 20261209);
});

test('an explicit descriptor with an unknown task fails closed before provider use', async (t) => {
  const dir = root(t);
  let providerCalls = 0;
  const injected = provider(async () => {
    providerCalls += 1;
    return { text: 'never' };
  });
  const out = join(dir, 'unknown-task');
  await assert.rejects(runLiveDescriptor({
    runId: 'stage2-E2-E-T99-1', arm: 'E', taskId: 'T99', repetition: 1, seed: 20261209,
  }, { provider: injected, outDir: out, limits: { wallSeconds: 30, tokenCeiling: 50000, toolCallCeiling: 5 } }),
  (error) => {
    assert.match(error.message, /Missing task definition: T99/);
    assert.match(error.message, /reproduce: node scripts\/pilot-runner\.mjs prepare-run /);
    return true;
  });
  assert.equal(providerCalls, 0);
  assert.equal(existsSync(out), false);
});

test('records the task-specific adapter check for T08 and T15 runs', async (t) => {
  const dir = root(t);
  for (const [runId, taskId] of [['pilot-B-T08-1', 'T08'], ['pilot-B-T15-1', 'T15']]) {
    let providerCalls = 0;
    const injected = provider(async (session, { prompt }) => {
      providerCalls += 1;
      await session.request(prompt, async () => receipt());
      return { text: 'done' };
    });
    const result = await runLivePilot(runId, { provider: injected, outDir: join(dir, taskId) });
    assert.equal(providerCalls, 1, runId + ' must start the provider exactly once');
    assert.equal(result.summary.status, 'completed');
    const evaluation = readJSON(result.evalPath);
    assert.deepEqual(evaluation.checks.map(({ id }) => id), [taskId + '.live-adapter']);
    const record = readJSON(result.recordPath);
    assert.ok(validateRecord(record), JSON.stringify(validateRecord.errors));
    assert.equal(record.taskId, taskId);
    // recordRun already carries the verified splits; no second write is needed.
    assert.equal(record.usage.cachedInputTokens, 1200);
    assert.equal(record.usage.reasoningTokens, 200);
    assert.deepEqual(record.acceptance.map(({ id, status }) => [id, status]),
      [[taskId + '.live-adapter', 'not_run']]);
  }
});

test('refuses a symlinked escape and an existing output directory without side effects', async (t) => {
  const dir = root(t);
  let providerCalls = 0;
  const injected = provider(async (session, { prompt }) => {
    providerCalls += 1;
    await session.request(prompt, async () => receipt());
    return { text: 'done' };
  });
  const escape = join(dir, 'escape');
  symlinkSync(join(repo, 'scripts'), escape, 'dir');
  await assert.rejects(runLivePilot('pilot-B-T06-1', {
    provider: injected, outDir: join(escape, 'live'),
  }), /must stay inside the project \.ocf directory/);
  assert.equal(existsSync(join(repo, 'scripts', 'live')), false);

  const reused = join(dir, 'reused');
  mkdirSync(reused);
  writeFileSync(join(reused, 'record.json'), '{"kept":true}\n');
  await assert.rejects(runLivePilot('pilot-B-T06-1', { provider: injected, outDir: reused }),
    /Refusing to reuse an existing live output directory/);
  assert.equal(readFileSync(join(reused, 'record.json'), 'utf8'), '{"kept":true}\n');
  assert.equal(existsSync(join(reused, 'workspace')), false);
  assert.equal(providerCalls, 0, 'a refused run must not make a model request');
});

test('bounds the complete multi-round request cumulatively', async (t) => {
  const dir = root(t);
  const injected = provider(async (session, { prompt }) => {
    await session.request(prompt, async () => receipt({ inputTokens: 1000, cachedInputTokens: null }));
    await session.tool(async () => 'one');
    await session.request('follow-up context', async () => receipt({ inputTokens: 2000, reasoningTokens: 50 }));
    await session.tool(async () => 'two');
    return { text: 'done' };
  });
  const result = await runLivePilot('pilot-B-T06-1', { provider: injected, outDir: join(dir, 'run') });
  assert.equal(result.summary.status, 'completed');
  assert.equal(result.summary.rounds, 2);
  assert.equal(result.summary.toolCalls, 2);
  assert.equal(result.summary.inputTokens, 3000);
  assert.equal(result.summary.outputTokens, 600);
  assert.equal(result.summary.cachedInputTokens, null);
  assert.equal(result.summary.reasoningTokens, 250);
});

test('refuses a round that overflows the complete-request bound and keeps the failure record', async (t) => {
  const dir = root(t);
  const injected = provider(async (session, { prompt }) => {
    await session.request(prompt, async () => receipt({ inputTokens: 10, cachedInputTokens: null }));
    await session.request('x'.repeat(2000), async () => receipt({ inputTokens: 10, cachedInputTokens: null }));
    return { text: 'unreachable' };
  }, { maxInputTokens: 6000 });
  await assert.rejects(runLivePilot('pilot-B-T06-1', { provider: injected, outDir: join(dir, 'run') }),
    /exceeds the verified complete-request window/);
  const summary = readJSON(join(dir, 'run', 'run-live.json'));
  assert.equal(summary.status, 'infrastructure_error');
  assert.match(summary.reason, /complete-request window/);
  assert.ok(existsSync(join(dir, 'run', 'record.json')));
  assert.equal(readJSON(join(dir, 'run', 'record.json')).status, 'infrastructure_error');
});

test('limits every tool call through the gate and records the exhausted run', async (t) => {
  const dir = root(t);
  const injected = provider(async (session, { toolCallCeiling }) => {
    for (let index = 0; index <= toolCallCeiling; index += 1) {
      await session.tool(async () => index);
    }
    return { text: 'unreachable' };
  });
  const result = await runLivePilot('pilot-B-T06-1', { provider: injected, outDir: join(dir, 'run') });
  assert.equal(result.summary.status, 'budget_exhausted');
  assert.match(result.summary.reason, /tool call limit reached/);
  assert.equal(result.summary.toolCalls, 100);
  assert.equal(readJSON(result.recordPath).status, 'budget_exhausted');
});

test('aborts a slow multi-round provider at the wall deadline', async () => {
  const injected = provider(async (session) => {
    await session.request('short prompt', ({ signal }) => new Promise((_, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    }));
  });
  const started = Date.now();
  const result = await runPilotBudgeted(
    { wallSeconds: 0.3, tokenCeiling: 50000, toolCallCeiling: 10 },
    (budget) => {
      const session = createLiveSession({ provider: injected, gate: budget });
      return injected.run(session, { prompt: 'short prompt', toolCallCeiling: 10 });
    },
  );
  assert.equal(result.status, 'timeout');
  assert.ok(Date.now() - started < 4000);
});

test('refuses live output outside .ocf and inside frozen evidence', async (t) => {
  const dir = root(t);
  const injected = provider(async (session, { prompt }) => {
    await session.request(prompt, async () => receipt());
    return { text: 'done' };
  });
  await assert.rejects(runLivePilot('pilot-B-T06-1', {
    provider: injected, outDir: join(repo, 'scripts'),
  }), /must stay inside the project \.ocf directory/);
  await assert.rejects(runLivePilot('pilot-B-T06-1', {
    provider: injected, outDir: join(repo, '.ocf/bench'),
  }), /inside frozen evidence/);
});
