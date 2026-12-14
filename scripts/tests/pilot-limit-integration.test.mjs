import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import addFormats from 'ajv-formats';
import Ajv2020 from 'ajv/dist/2020.js';

import { runLiveDescriptor } from '../pilot-live.mjs';
import { AdapterFailure, createProvider } from '../pilot-provider-adapter.mjs';
import { planPath } from '../pilot-runner.mjs';

// Integration proof that the enforced limit adapter drives the explicit run entry point:
// every scenario runs through runLiveDescriptor -> executeRun -> budget gate -> adapter -> HTTP.
const repo = fileURLToPath(new URL('../../', import.meta.url));
const readJSON = (path) => JSON.parse(readFileSync(path, 'utf8'));
const plan = readJSON(planPath);
const validateRecord = addFormats(new Ajv2020({ allErrors: true }))
  .compile(readJSON(join(dirname(planPath), 'run.schema.json')));

// In-memory synthetic values only: no real credential, no real endpoint, no paid provider.
const apiKey = 'synthetic-limit-integration-key-not-real';
const model = 'synthetic-limit-model';
const maxOutputTokens = 64;
const promptOverheadTokens = 1024;
const baseLimits = { wallSeconds: 600, tokenCeiling: 100_000, toolCallCeiling: 1 };
// A synthetic task: an existing frozen task id with a non-matrix run id.
const syntheticRun = { runId: 'limit-integration-B-T01-1', arm: 'B', taskId: 'T01', repetition: 1 };

// Every fetch issued by the pilot stack is observed, so "no real network" is an assertion.
const fetchTargets = [];
const realFetch = globalThis.fetch;
globalThis.fetch = (input, init) => {
  fetchTargets.push(input instanceof Request ? input.url : String(input));
  return realFetch(input, init);
};
after(() => { globalThis.fetch = realFetch; });

const countReply = (inputTokens) => ({ object: 'response.input_tokens', input_tokens: inputTokens });

const generationReply = (inputTokens, outputTokens) => ({
  object: 'response',
  model,
  status: 'completed',
  usage: {
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    total_tokens: inputTokens + outputTokens,
    input_tokens_details: { cached_tokens: 0 },
    output_tokens_details: { reasoning_tokens: 0 },
  },
  output: [{
    type: 'message',
    role: 'assistant',
    content: [{ type: 'output_text', text: 'synthetic task acknowledged' }],
  }],
});

// A deterministic count derived from the request itself, so the preflight count and the
// generation count agree and stay far below the byte-level input bound.
const inputCount = (body) => Math.max(1,
  Math.ceil(Buffer.byteLength(JSON.stringify(body.input ?? null), 'utf8') / 64));

const write = (res, payload) => {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify(payload));
};

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

/**
 * A loopback stand-in for the Responses endpoint with four behaviours.
 *
 * Counters are kept per route so the test can prove which requests actually reached the
 * service; a hanging generation keeps its socket open until the harness tidies up.
 */
async function fakeEndpoint(t, mode) {
  const state = {
    preflight: 0, generation: 0, unexpected: 0, countedInput: null, outputCap: null,
  };
  const sockets = new Set();
  const server = createServer(async (req, res) => {
    const body = await readBody(req);
    if (req.url === '/v1/responses/input_tokens') {
      state.preflight += 1;
      if (mode === 'precheck') {
        // Over-reports the input count so the adapter must refuse before generating.
        write(res, countReply(10_000_000));
        return;
      }
      state.countedInput = inputCount(body);
      write(res, countReply(state.countedInput));
      return;
    }
    if (req.url === '/v1/responses') {
      state.generation += 1;
      state.outputCap = body.max_output_tokens;
      if (mode === 'slow') {
        // Never answers: the run must be stopped by its own limit, not by the service.
        return new Promise(() => {});
      }
      const countedInput = state.countedInput ?? inputCount(body);
      const outputTokens = mode === 'overcap' ? body.max_output_tokens + 51 : 30;
      write(res, generationReply(countedInput, outputTokens));
      return;
    }
    state.unexpected += 1;
    write(res, { error: 'unexpected route' });
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => {
    for (const socket of sockets) socket.destroy();
    server.close(() => resolve());
  }));
  const origin = 'http://127.0.0.1:' + server.address().port;
  return { state, origin, endpoint: origin + '/v1/responses' };
}

const providerFor = (endpoint) => createProvider({
  apiKey, endpoint, model, maxInputTokens: 98_000, maxOutputTokens, promptOverheadTokens,
});

/** Live evidence and its workspace stay inside the project .ocf tree and are removed afterwards. */
function workspace(t) {
  const dir = mkdtempSync(join(repo, '.ocf/limit-integration-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const settle = (promise) => promise.then(
  () => { throw new Error('the run must fail, but it resolved'); },
  (error) => error,
);

const assertOnHost = (targets, origin) => {
  for (const target of targets) {
    assert.ok(target.startsWith(origin + '/'), 'request left the fake loopback service: ' + target);
  }
};

// Zero-cost proof: the fake service never reports a price, so a run is either unpriced
// (null) or, when a failed round left the accumulator at zero, unpriced at 0 USD.
const assertOfflineUsage = (record) => {
  assert.ok(record.usage.billedCost === null || record.usage.billedCost === 0,
    'a synthetic run must never be billed, got ' + record.usage.billedCost);
};

test('normal receipt: the explicit descriptor run completes and persists its record', async (t) => {
  const dir = workspace(t);
  const service = await fakeEndpoint(t, 'normal');
  const firstFetch = fetchTargets.length;
  const result = await runLiveDescriptor(syntheticRun, {
    provider: providerFor(service.endpoint), outDir: join(dir, 'normal'), limits: baseLimits,
  });
  const sent = fetchTargets.slice(firstFetch);

  // Exactly one preflight and one generation, both on loopback.
  assert.equal(service.state.preflight, 1);
  assert.equal(service.state.generation, 1);
  assert.equal(service.state.unexpected, 0);
  assert.deepEqual(sent, [service.endpoint + '/input_tokens', service.endpoint]);
  assertOnHost(sent, service.origin);

  // The run itself completes with the adapter's parsed receipt.
  assert.equal(result.summary.status, 'completed');
  assert.equal(result.summary.reason, null);
  assert.equal(result.summary.runId, syntheticRun.runId);
  assert.equal(result.summary.providerId, providerFor(service.endpoint).providerId);
  assert.equal(result.summary.text, 'synthetic task acknowledged');
  assert.equal(result.summary.rounds, 1);
  assert.equal(result.summary.toolCalls, 0);
  assert.equal(result.summary.inputTokens, service.state.countedInput);
  assert.equal(result.summary.outputTokens, 30);
  assert.equal(result.summary.totalTokens, service.state.countedInput + 30);
  assert.equal(result.summary.outputBound, maxOutputTokens);
  assert.ok(existsSync(result.summaryPath));
  assert.ok(existsSync(result.evalPath));
  assert.ok(existsSync(result.recordPath));
  assert.ok(existsSync(join(dir, 'normal', 'workspace')), 'the run owns a prepared workspace');
  // Live evidence and its workspace stay inside the project .ocf tree.
  assert.ok(dir.startsWith(join(repo, '.ocf')), 'temporary evidence root must be under .ocf: ' + dir);
  assert.ok(result.summaryPath.startsWith(join(dir, 'normal')));

  const record = readJSON(result.recordPath);
  assert.ok(validateRecord(record), JSON.stringify(validateRecord.errors));
  assert.equal(record.runId, syntheticRun.runId);
  assert.equal(record.arm, 'B');
  assert.equal(record.taskId, 'T01');
  assert.equal(record.repetition, 1);
  assert.equal(record.seed, plan.randomizationSeed);
  // The frozen evaluator has not scored this run, so the record is not a success claim.
  assert.equal(record.status, 'not_run');
  assert.match(record.notes, /Adapter run completed/);
  assert.equal(record.usage.inputTokens, service.state.countedInput);
  assert.equal(record.usage.outputTokens, 30);
  assert.equal(record.usage.totalTokens, service.state.countedInput + 30);
  // The fake service reports no price, so a completed synthetic run is unpriced, not billed.
  assert.equal(record.usage.billedCost, null);
  assert.equal(record.usage.currency, null);
  assertOfflineUsage(record);
  t.diagnostic('normal: preflight=1 generation=1 fetch=' + sent.length
    + ' inputTokens=' + service.state.countedInput + ' outputTokens=30 cap=' + service.state.outputCap);
});

test('output above the enforced cap aborts the run, keeps the failure record and never retries', async (t) => {
  const dir = workspace(t);
  const service = await fakeEndpoint(t, 'overcap');
  const firstFetch = fetchTargets.length;
  const error = await settle(runLiveDescriptor(syntheticRun, {
    provider: providerFor(service.endpoint), outDir: join(dir, 'overcap'), limits: baseLimits,
  }));

  // The adapter's own limit status is preserved, so a limit is never reported as a completion.
  assert.ok(error instanceof AdapterFailure, 'expected a structured adapter failure, got ' + error);
  assert.equal(error.status, 'output_cap_exceeded');
  assert.match(error.message, new RegExp('above its enforced cap of ' + maxOutputTokens));
  assert.equal(service.state.outputCap, maxOutputTokens);
  assert.ok(existsSync(error.summaryPath));
  assert.ok(existsSync(error.recordPath));

  // The run ends as a non-success record: no token total is invented from the refused receipt.
  const summary = readJSON(error.summaryPath);
  assert.equal(summary.status, 'infrastructure_error');
  assert.match(summary.reason, new RegExp('above its enforced cap of ' + maxOutputTokens));
  assert.equal(summary.inputTokens, 0);
  assert.equal(summary.outputTokens, 0);
  assert.equal(summary.rounds, 1);
  assert.equal(summary.outputBound, maxOutputTokens);
  assert.equal(summary.text, null);

  const record = readJSON(error.recordPath);
  assert.ok(validateRecord(record), JSON.stringify(validateRecord.errors));
  assert.equal(record.status, 'infrastructure_error');
  assert.notEqual(record.fullSuccess, true);
  assert.equal(record.missingReasons.length, 1);
  assert.match(record.notes, /kept as a failure record/);
  assert.equal(record.usage.totalTokens, 0);
  assertOfflineUsage(record);

  // No retry: after the refusal settles, the service still counts one request per route.
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(service.state.preflight, 1);
  assert.equal(service.state.generation, 1);
  assert.equal(service.state.unexpected, 0);
  assert.equal(fetchTargets.length - firstFetch, 2);
  assertOnHost(fetchTargets.slice(firstFetch), service.origin);
  t.diagnostic('overcap: preflight=1 generation=1 retries=0 cap=' + service.state.outputCap
    + ' reportedOutputTokens=' + (service.state.outputCap + 51) + ' record=' + readJSON(error.recordPath).status);
});

test('a preflight above the verified bound stops before any generation request reaches the service', async (t) => {
  const dir = workspace(t);
  const service = await fakeEndpoint(t, 'precheck');
  const firstFetch = fetchTargets.length;
  const error = await settle(runLiveDescriptor(syntheticRun, {
    provider: providerFor(service.endpoint), outDir: join(dir, 'precheck'), limits: baseLimits,
  }));
  const sent = fetchTargets.slice(firstFetch);

  assert.ok(error instanceof AdapterFailure, 'expected a structured adapter failure, got ' + error);
  assert.equal(error.status, 'input_bound_exceeded');
  assert.match(error.message, /preflight counted 10000000 input tokens above the verified bound/);
  // The over-bound count is refused after the count and before the generation: 0 generation requests.
  assert.equal(service.state.preflight, 1);
  assert.equal(service.state.generation, 0, 'the generation request must never reach the service');
  assert.equal(service.state.unexpected, 0);
  assert.deepEqual(sent, [service.endpoint + '/input_tokens']);
  assertOnHost(sent, service.origin);

  const summary = readJSON(error.summaryPath);
  assert.equal(summary.status, 'infrastructure_error');
  assert.match(summary.reason, /above the verified bound/);
  assert.equal(summary.inputTokens, 0);
  assert.equal(summary.outputTokens, 0);

  const record = readJSON(error.recordPath);
  assert.ok(validateRecord(record), JSON.stringify(validateRecord.errors));
  assert.equal(record.status, 'infrastructure_error');
  assert.equal(record.usage.totalTokens, 0);
  assertOfflineUsage(record);
  t.diagnostic('precheck: preflight=1 generation=0 fetch=' + sent.length
    + ' record=' + readJSON(error.recordPath).status);
});

test('a slow generation is aborted at the wall limit and recorded as a timeout', async (t) => {
  const dir = workspace(t);
  const service = await fakeEndpoint(t, 'slow');
  const firstFetch = fetchTargets.length;
  const limits = { ...baseLimits, wallSeconds: 2 };
  const started = Date.now();
  const result = await runLiveDescriptor(syntheticRun, {
    provider: providerFor(service.endpoint), outDir: join(dir, 'timeout'), limits,
  });
  const elapsed = Date.now() - started;

  // The run returns a timeout outcome instead of hanging on the unanswered generation.
  assert.equal(result.summary.status, 'timeout');
  assert.match(result.summary.reason, /Pilot wall limit reached/);
  assert.ok(result.summary.wallMs >= 1900, 'the wall limit stopped the run, wallMs=' + result.summary.wallMs);
  assert.ok(elapsed < 30_000, 'the run must not wait for the slow service, elapsed=' + elapsed);
  assert.equal(result.summary.inputTokens, 0);
  assert.equal(result.summary.outputTokens, 0);
  assert.equal(service.state.preflight, 1);
  assert.equal(service.state.generation, 1, 'the slow generation was attempted exactly once');
  assert.equal(service.state.unexpected, 0);
  assertOnHost(fetchTargets.slice(firstFetch), service.origin);

  const record = readJSON(result.recordPath);
  assert.ok(validateRecord(record), JSON.stringify(validateRecord.errors));
  assert.equal(record.status, 'timeout');
  assert.match(record.notes, /timeout|wall time/);
  assert.notEqual(record.fullSuccess, true);
  assert.equal(record.wallMs, result.summary.wallMs);
  assertOfflineUsage(record);
  t.diagnostic('timeout: preflight=1 generation=1 status=' + record.status);
});
