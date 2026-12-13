import assert from 'node:assert/strict';
import test from 'node:test';
import { runPilotBudgeted } from '../pilot-budget.mjs';
import { executePilot } from '../pilot-runner.mjs';

const planLimits = { wallSeconds: 2, tokenCeiling: 100, toolCallCeiling: 2 };

test('uses actual provider receipts and clamps output before a second request', async () => {
  const result = await runPilotBudgeted(planLimits, async ({ request }) => {
    await request({ maxInputTokens: 50, maxOutputTokens: 20 }, async ({ maxOutputTokens }) => {
      assert.equal(maxOutputTokens, 20);
      return { inputTokens: 40, outputTokens: 20 };
    });
    return request({ maxInputTokens: 30, maxOutputTokens: 50 }, async ({ maxOutputTokens }) => {
      assert.equal(maxOutputTokens, 10);
      return { inputTokens: 30, outputTokens: 10, value: 'done' };
    });
  });
  assert.equal(result.status, 'completed');
  assert.equal(result.value, 'done');
  assert.equal(result.inputTokens + result.outputTokens, 100);
});

test('never sends a request if it cannot reserve input and a positive output', async () => {
  let sends = 0;
  const result = await runPilotBudgeted(planLimits, ({ request }) =>
    request({ maxInputTokens: 100, maxOutputTokens: 1 }, async () => { sends++; }));
  assert.equal(result.status, 'budget_exhausted');
  assert.equal(sends, 0);
});

test('preserves the overage if the provider violates its approved request bound', async () => {
  const result = await runPilotBudgeted(planLimits, ({ request }) =>
    request({ maxInputTokens: 95, maxOutputTokens: 10 }, async () => ({ inputTokens: 95, outputTokens: 6 })));
  assert.equal(result.status, 'budget_exhausted');
  assert.equal(result.inputTokens + result.outputTokens, 101);
});

test('refuses a subsequent turn if usage is absent', async () => {
  await assert.rejects(runPilotBudgeted(planLimits, ({ request }) =>
    request({ maxInputTokens: 1, maxOutputTokens: 2 }, async () => ({ inputTokens: 1 }))), /actual model output/);
});

test('blocks excess tool calls before executing concurrent tool attempts', async () => {
  let executions = 0;
  const result = await runPilotBudgeted(planLimits, ({ tool }) =>
    Promise.all(Array.from({ length: 3 }, () => tool(async () => { executions++; }))));
  assert.equal(result.status, 'budget_exhausted');
  assert.equal(result.toolCalls, 2);
  assert.equal(executions, 2);
});

test('aborts an in-flight request at the wall deadline', async () => {
  let aborted = false;
  const result = await runPilotBudgeted({ ...planLimits, wallSeconds: 0.03 }, ({ request }) =>
    request({ maxInputTokens: 1, maxOutputTokens: 2 }, ({ signal }) => new Promise((_, reject) => {
      signal.addEventListener('abort', () => { aborted = true; reject(signal.reason); }, { once: true });
    })));
  assert.equal(result.status, 'timeout');
  assert.equal(aborted, true);
});

test('external driver uses the frozen pilot matrix and its real tool limit', async () => {
  const result = await executePilot('pilot-B-T06-1', async (run, { tool }) => {
    assert.equal(run.runId, 'pilot-B-T06-1');
    for (let index = 0; index <= 100; index++) await tool(() => index);
  });
  assert.equal(result.status, 'budget_exhausted');
  assert.equal(result.toolCalls, 100);
  await assert.rejects(executePilot('absent', assert.fail), /Unknown run ID/);
});

