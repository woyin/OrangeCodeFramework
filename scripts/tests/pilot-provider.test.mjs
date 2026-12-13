import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import { runPilotBudgeted } from '../pilot-budget.mjs';
import { createLiveSession, runLivePilot, validateProvider } from '../pilot-live.mjs';
import { createPilotProvider, createWorkspacePilotProvider } from '../pilot-provider.mjs';

const prompt = '中文\n"synthetic task"';
const count = { object: 'response.input_tokens', input_tokens: 40 };
const reply = {
  object: 'response', model: 'gpt-5-mini-2025-08-07', status: 'completed',
  usage: {
    input_tokens: 40, output_tokens: 30, total_tokens: 70,
    input_tokens_details: { cached_tokens: 12 }, output_tokens_details: { reasoning_tokens: 8 },
  },
  output: [
    { type: 'reasoning', summary: [] },
    { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'done' }] },
  ],
};

function mockRequests(t, ...results) {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push({ url, ...options, body: JSON.parse(options.body) });
    const result = results.shift();
    assert.ok(result, 'unexpected request');
    return typeof result === 'function' ? result(options) : Response.json(result);
  });
  return calls;
}

function drive(input = prompt, tokenCeiling = 10_000, wallSeconds = 1) {
  const provider = validateProvider(createPilotProvider({ apiKey: 'synthetic-key' }));
  return runPilotBudgeted({ tokenCeiling, wallSeconds, toolCallCeiling: 1 }, async (gate) => {
    const session = createLiveSession({ provider, gate });
    const result = await provider.run(session, { prompt: input, workDir: '/unused' });
    return { ...result, usage: session.usage() };
  });
}

test('fixed transport preflights identical complete input and uses a budget-clamped cap', async (t) => {
  const calls = mockRequests(t, count, reply);
  const provider = createPilotProvider({ apiKey: 'synthetic-key' });
  const ceiling = Buffer.byteLength(prompt) + provider.promptOverheadTokens + 30;
  const result = await drive(prompt, ceiling);
  assert.equal(result.status, 'completed');
  assert.equal(result.value.text, 'done');
  assert.equal(result.value.usage.inputTokens, 40);
  assert.equal(result.value.usage.outputTokens, 30);
  assert.equal(result.value.usage.cachedInputTokens, 12);
  assert.equal(result.value.usage.reasoningTokens, 8);
  assert.equal(result.value.usage.costUsd, null);
  assert.deepEqual(calls.map(({ url }) => url), [
    'https://api.openai.com/v1/responses/input_tokens', 'https://api.openai.com/v1/responses',
  ]);
  const { max_output_tokens, store, truncation, ...generationInput } = calls[1].body;
  assert.equal(max_output_tokens, 30);
  assert.equal(store, false);
  assert.equal(truncation, 'disabled');
  assert.deepEqual(generationInput, calls[0].body);
  assert.deepEqual(generationInput.input, [{ role: 'user', content: prompt }]);
  for (const { signal, redirect, method, headers } of calls) {
    assert.equal(signal, calls[0].signal);
    assert.ok(signal instanceof AbortSignal);
    assert.equal(redirect, 'error');
    assert.equal(method, 'POST');
    assert.equal(headers.Authorization, 'Bearer synthetic-key');
  }
});

test('refuses missing credentials and prevents endpoint or model overrides', () => {
  assert.throws(() => createPilotProvider(), /API key/);
  assert.throws(() => createPilotProvider({ apiKey: 'fake\nkey' }), /API key/);
  assert.throws(() => createPilotProvider({ apiKey: 'fake', endpoint: 'https://example.com' }), /unsupported/);
});

test('oversize input and a cap below the API minimum are refused before HTTP', async (t) => {
  const calls = mockRequests(t);
  assert.equal((await drive('界'.repeat(4000))).status, 'budget_exhausted');
  const provider = createPilotProvider({ apiKey: 'synthetic-key' });
  const ceiling = Buffer.byteLength(prompt) + provider.promptOverheadTokens + 15;
  await assert.rejects(drive(prompt, ceiling), /at least 16/);
  assert.equal(calls.length, 0);
});

test('unknown or excessive preflight counts prevent generation', async (t) => {
  const calls = mockRequests(t, { ...count, input_tokens: 9999 }, { input_tokens: 40 });
  await assert.rejects(drive(), /verified input bound/);
  await assert.rejects(drive(), /input token count/);
  assert.equal(calls.length, 2);
  assert.ok(calls.every(({ url }) => url.endsWith('/input_tokens')));
});

test('missing or inconsistent usage and model drift fail closed', async (t) => {
  mockRequests(t,
    count, { ...reply, usage: { ...reply.usage, input_tokens_details: {} } },
    count, { ...reply, usage: { ...reply.usage, input_tokens: 41, total_tokens: 71 } },
    count, { ...reply, model: 'other' },
    count, { ...reply, usage: { ...reply.usage, output_tokens_details: { reasoning_tokens: 31 } } },
  );
  for (let i = 0; i < 4; i++) await assert.rejects(drive(), /invalid OpenAI/);
});

test('HTTP failures are sanitized and generation is never retried', async (t) => {
  const calls = mockRequests(t, count, () => new Response('synthetic-key or prompt', { status: 429 }));
  await assert.rejects(drive(), /^Error: OpenAI generation failed \(HTTP 429\)$/);
  assert.equal(calls.length, 2);
});

test('deadline aborts the transport during preflight and during generation', async (t) => {
  const waitForAbort = ({ signal }) => new Promise((_, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
  const calls = mockRequests(t, waitForAbort, count, waitForAbort);
  assert.equal((await drive(prompt, 10_000, 0.04)).status, 'timeout');
  assert.equal((await drive(prompt, 10_000, 0.04)).status, 'timeout');
  assert.equal(calls.length, 3);
  assert.equal(calls[0].signal.aborted, true);
  assert.equal(calls[2].signal.aborted, true);
});

const evidence = new URL('../../.ocf/', import.meta.url);
const source = 'backend/cmd/server/main.go';

function temporaryRoot(t) {
  const root = mkdtempSync(new URL('pilot-provider-test-', evidence));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function liveFixture(t, factory = createWorkspacePilotProvider) {
  const outDir = join(temporaryRoot(t), 'run');
  const workDir = join(outDir, 'workspace');
  const provider = factory({ apiKey: 'synthetic-key' });
  return { workDir, run: () => runLivePilot('pilot-B-T06-1', { provider, outDir }) };
}

function actionReply(action) {
  return {
    ...reply,
    output: [{
      type: 'message', role: 'assistant', content: [{ type: 'output_text', text: JSON.stringify(action) }],
    }],
  };
}

const readAction = { action: 'read', path: source };
const marker = 'package main\n\n// Synthetic provider fixture.';
const editAction = { action: 'edit', path: source, oldText: 'package main', newText: marker };

function checkRound(preflight, generation) {
  assert.match(preflight.url, /\/input_tokens$/);
  assert.equal(generation.url, 'https://api.openai.com/v1/responses');
  const { max_output_tokens, store, truncation, ...input } = generation.body;
  assert.equal(max_output_tokens, 2000);
  assert.equal(store, false);
  assert.equal(truncation, 'disabled');
  assert.deepEqual(input, preflight.body);
  assert.equal(generation.signal, preflight.signal);
  return input.input[0].content;
}

test('explicit workspace provider reads, edits and completes a real pilot with synthetic fetch', async (t) => {
  const f = liveFixture(t);
  let original;
  const calls = mockRequests(t,
    () => {
      original = readFileSync(join(f.workDir, source), 'utf8');
      return Response.json(count);
    }, actionReply(readAction),
    count, actionReply(editAction),
    count, actionReply({ action: 'complete', text: 'Edited prepared source.' }),
  );
  const { summary, evalPath } = await f.run();
  assert.equal(calls.length, 6);
  const rounds = [0, 2, 4].map((i) => {
    const content = checkRound(calls[i], calls[i + 1]);
    assert.ok(!content.includes(f.workDir));
    return JSON.parse(content);
  });
  assert.match(rounds[0].task, /T06/);
  assert.equal(rounds[0].result, null);
  assert.deepEqual(rounds[1].result, { path: source, text: original });
  assert.deepEqual(rounds[2].result, { path: source, edited: true });
  assert.equal(readFileSync(join(f.workDir, source), 'utf8'), original.replace('package main', marker));
  assert.equal(summary.providerId, 'openai-responses-workspace-pilot-v1');
  assert.equal(summary.status, 'completed');
  assert.equal(summary.text, 'Edited prepared source.');
  assert.equal(summary.rounds, 3);
  assert.equal(summary.toolCalls, 2);
  assert.equal(summary.inputTokens, 120);
  assert.equal(summary.outputTokens, 90);
  assert.equal(summary.cachedInputTokens, 36);
  assert.equal(summary.reasoningTokens, 24);
  const evaluation = JSON.parse(readFileSync(evalPath, 'utf8'));
  assert.equal(evaluation.status, 'not_run');
  assert.equal(evaluation.checks[0].status, 'not_run');
});

test('the default live provider returns a workspace-shaped answer as text without reading source', async (t) => {
  const f = liveFixture(t, createPilotProvider);
  const calls = mockRequests(t, count, actionReply(readAction));
  const { summary } = await f.run();
  assert.equal(calls.length, 2);
  const content = checkRound(calls[0], calls[1]);
  const preparedPrompt = readFileSync(summary.promptPath, 'utf8');
  assert.equal(content, `${preparedPrompt}\nWork only inside this prepared workspace: ${f.workDir}\n`);
  assert.equal(summary.text, JSON.stringify(readAction));
  assert.equal(summary.toolCalls, 0);
});

test('workspace refuses an excessive second preflight count before generation', async (t) => {
  const calls = mockRequests(t, count, actionReply(readAction), { ...count, input_tokens: 99_000 });
  await assert.rejects(liveFixture(t).run(), (error) => {
    assert.match(error.message, /preflight exceeds the verified input bound/);
    const summary = JSON.parse(readFileSync(error.summaryPath, 'utf8'));
    assert.equal(summary.status, 'infrastructure_error');
    assert.equal(summary.toolCalls, 1);
    assert.equal(summary.inputTokens, 40);
    return true;
  });
  assert.equal(calls.length, 3);
  assert.match(calls[2].url, /\/input_tokens$/);
});

test('workspace refuses an over-cap second generation before applying its edit', async (t) => {
  const edit = actionReply(editAction);
  edit.usage = { ...edit.usage, output_tokens: 2001, total_tokens: 2041 };
  const calls = mockRequests(t, count, actionReply(readAction), count, edit);
  const f = liveFixture(t);
  const { summary } = await f.run();
  assert.equal(calls.length, 4);
  checkRound(calls[2], calls[3]);
  assert.equal(summary.status, 'budget_exhausted');
  assert.match(summary.reason, /exceeded its verified request bound/);
  assert.equal(summary.toolCalls, 1);
  assert.equal(readFileSync(join(f.workDir, source), 'utf8'),
    JSON.parse(calls[2].body.input[0].content).result.text);
});

test('workspace refuses an oversized response body before applying its edit', async (t) => {
  const oversized = { ...actionReply(editAction), padding: ' '.repeat(256 * 1024) };
  const calls = mockRequests(t, count, actionReply(readAction), count, oversized);
  const f = liveFixture(t);
  await assert.rejects(f.run(), /generation response exceeds the byte limit/);
  assert.equal(calls.length, 4);
  assert.equal(readFileSync(join(f.workDir, source), 'utf8'),
    JSON.parse(calls[2].body.input[0].content).result.text);
});

test('workspace refuses an incomplete generation before applying its edit', async (t) => {
  const incomplete = { ...actionReply(editAction), status: 'incomplete' };
  const calls = mockRequests(t, count, actionReply(readAction), count, incomplete);
  const f = liveFixture(t);
  await assert.rejects(f.run(), /OpenAI generation did not complete/);
  assert.equal(calls.length, 4);
  assert.equal(readFileSync(join(f.workDir, source), 'utf8'),
    JSON.parse(calls[2].body.input[0].content).result.text);
});

test('the run deadline aborts a later workspace round without retrying', async (t) => {
  const workDir = temporaryRoot(t);
  const provider = validateProvider(createWorkspacePilotProvider({ apiKey: 'synthetic-key' }));
  const calls = mockRequests(t, count, actionReply({ action: 'list', path: '.' }), count,
    ({ signal }) => new Promise((_, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    }));
  const result = await runPilotBudgeted({ tokenCeiling: 10_000, wallSeconds: 0.2, toolCallCeiling: 1 },
    (gate) => provider.run(createLiveSession({ provider, gate }), { prompt, workDir }));
  assert.equal(result.status, 'timeout');
  assert.equal(result.toolCalls, 1);
  assert.equal(calls.length, 4);
  assert.equal(calls[3].signal, calls[0].signal);
  assert.equal(calls[3].signal.aborted, true);
});
