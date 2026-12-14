import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { runPilotBudgeted } from '../pilot-budget.mjs';
import { createLiveSession, validateProvider } from '../pilot-live.mjs';
import { AdapterFailure, createProvider } from '../pilot-provider-adapter.mjs';

const source = readFileSync(fileURLToPath(new URL('../pilot-provider-adapter.mjs', import.meta.url)), 'utf8');
const secret = 'synthetic-adapter-key-not-real';
const model = 'fake-model-under-test';
const prompt = 'synthetic task prompt';

const countReply = (inputTokens) => ({ object: 'response.input_tokens', input_tokens: inputTokens });

const reply = (overrides = {}) => ({
  object: 'response',
  model,
  status: 'completed',
  usage: {
    input_tokens: 40,
    output_tokens: 30,
    total_tokens: 70,
    input_tokens_details: { cached_tokens: 12 },
    output_tokens_details: { reasoning_tokens: 8 },
  },
  output: [
    { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'done' }] },
  ],
  ...overrides,
});

const write = (res, payload, status = 200) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(payload));
};

/** A loopback stand-in for the endpoint: nothing leaves the host and nothing is billed. */
async function endpointServer(t, routes) {
  const requests = [];
  const sockets = new Set();
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString('utf8');
    const entry = { path: req.url, auth: req.headers.authorization, body, json: JSON.parse(body) };
    requests.push(entry);
    const handler = routes[req.url];
    if (typeof handler !== 'function') {
      write(res, { error: 'no route' }, 404);
      return;
    }
    await handler(entry, res);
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
  return { requests, endpoint: 'http://127.0.0.1:' + server.address().port + '/v1/responses' };
}

function providerFor(endpoint, options = {}) {
  return createProvider({
    apiKey: secret,
    endpoint,
    model,
    maxInputTokens: 98_000,
    maxOutputTokens: 2_000,
    promptOverheadTokens: 1_024,
    ...options,
  });
}

function drive(provider, input = prompt, limits = {}) {
  const accepted = validateProvider(provider);
  return runPilotBudgeted(
    { tokenCeiling: 10_000, wallSeconds: 5, toolCallCeiling: 1, ...limits },
    (gate) => accepted.run(createLiveSession({ provider: accepted, gate }), {
      prompt: input,
      workDir: '/unused',
    }),
  );
}

const failWith = (status) => (error) => {
  assert.ok(error instanceof AdapterFailure, 'expected a structured adapter failure, got ' + error);
  assert.equal(error.status, status);
  assert.deepEqual(error.toJSON(), {
    name: 'AdapterFailure',
    status,
    reason: error.message,
    rounds: error.rounds,
    toolCalls: error.toolCalls,
  });
  assert.doesNotMatch(error.message, new RegExp(secret));
  return true;
};

test('a completed round preflights the identical input and reports a parsed receipt', async (t) => {
  const service = await endpointServer(t, {
    '/v1/responses/input_tokens': (entry, res) => write(res, countReply(40)),
    '/v1/responses': (entry, res) => write(res, reply()),
  });
  const provider = providerFor(service.endpoint);
  assert.deepEqual(Object.keys(provider), [
    'providerId', 'provider', 'model', 'maxInputTokens', 'maxOutputTokens', 'promptOverheadTokens', 'run',
  ]);
  assert.doesNotMatch(JSON.stringify(provider), new RegExp(secret));

  const result = await drive(provider);
  assert.equal(result.status, 'completed');
  assert.equal(result.value.status, 'completed');
  assert.equal(result.value.text, 'done');
  assert.equal(result.value.rounds, 1);
  assert.equal(result.value.toolCalls, 0);
  assert.equal(result.inputTokens, 40);
  assert.equal(result.outputTokens, 30);
  assert.deepEqual(service.requests.map(({ path }) => path), [
    '/v1/responses/input_tokens', '/v1/responses',
  ]);
  for (const request of service.requests) assert.equal(request.auth, 'Bearer ' + secret);
  const [count, generation] = service.requests;
  assert.equal(count.json.max_output_tokens, undefined);
  assert.deepEqual(count.json.input, generation.json.input);
  assert.deepEqual(JSON.parse(count.body), {
    model,
    input: [{ role: 'user', content: prompt }],
  });
  assert.equal(generation.json.max_output_tokens, 2_000);
  assert.equal(generation.json.store, false);
  assert.equal(generation.json.truncation, 'disabled');
});

test('a preflight above the verified input bound aborts before the generation request', async (t) => {
  const service = await endpointServer(t, {
    '/v1/responses/input_tokens': (entry, res) => write(res, countReply(1_000_000)),
    '/v1/responses': (entry, res) => write(res, reply()),
  });
  await assert.rejects(drive(providerFor(service.endpoint)), failWith('input_bound_exceeded'));
  assert.deepEqual(service.requests.map(({ path }) => path), ['/v1/responses/input_tokens']);
});

test('an encoded request above its bound is refused before any request is sent', async (t) => {
  const service = await endpointServer(t, {
    '/v1/responses/input_tokens': (entry, res) => write(res, countReply(40)),
    '/v1/responses': (entry, res) => write(res, reply()),
  });
  const provider = providerFor(service.endpoint, { promptOverheadTokens: 1 });
  await assert.rejects(drive(provider, 'x'.repeat(4_096)), failWith('input_bound_exceeded'));
  assert.equal(service.requests.length, 0);
});

test('a receipt above the enforced output cap fails the round', async (t) => {
  const service = await endpointServer(t, {
    '/v1/responses/input_tokens': (entry, res) => write(res, countReply(40)),
    '/v1/responses': (entry, res) => write(res, reply({
      usage: { input_tokens: 40, output_tokens: 17, total_tokens: 57 },
    })),
  });
  const provider = providerFor(service.endpoint, { maxOutputTokens: 16 });
  await assert.rejects(drive(provider), (error) => {
    failWith('output_cap_exceeded')(error);
    assert.match(error.message, /above its enforced cap of 16/);
    return true;
  });
  assert.equal(service.requests.length, 2);
  assert.equal(service.requests[1].json.max_output_tokens, 16);
});

test('a tool round inside the budget runs the injected handler and returns its text', async (t) => {
  const calls = [];
  const handler = async (args) => {
    calls.push(args);
    return { text: 'note body', path: args.path };
  };
  const service = await endpointServer(t, {
    '/v1/responses/input_tokens': (entry, res) => write(res, countReply(40)),
    '/v1/responses': (entry, res) => {
      const toolRequests = service.requests.filter(({ path }) => path === '/v1/responses');
      if (toolRequests.length === 1) {
        write(res, reply({
          output: [{
            type: 'function_call',
            call_id: 'call_1',
            name: 'read_note',
            arguments: JSON.stringify({ path: 'a.txt' }),
          }],
        }));
        return;
      }
      write(res, reply());
    },
  });
  const provider = providerFor(service.endpoint, { tools: { read_note: handler }, maxToolCalls: 2 });
  const result = await drive(provider, prompt, { toolCallCeiling: 5 });
  assert.equal(result.status, 'completed');
  assert.equal(result.value.text, 'done');
  assert.equal(result.value.toolCalls, 1);
  assert.equal(result.value.rounds, 2);
  assert.deepEqual(calls, [{ path: 'a.txt' }]);
  assert.equal(service.requests.length, 4);
  const second = service.requests[3].json;
  assert.deepEqual(second.tools, [{
    type: 'function',
    name: 'read_note',
    description: 'Host-injected pilot tool',
    parameters: { type: 'object', additionalProperties: true },
  }]);
  assert.equal(second.input.length, 3);
  assert.deepEqual(second.input[1], {
    type: 'function_call',
    call_id: 'call_1',
    name: 'read_note',
    arguments: JSON.stringify({ path: 'a.txt' }),
  });
  assert.deepEqual(second.input[2], {
    type: 'function_call_output',
    call_id: 'call_1',
    output: JSON.stringify({ text: 'note body', path: 'a.txt' }),
  });
});

test('a tool call above the budget is never executed and stops the run', async (t) => {
  const calls = [];
  const handler = async (args) => {
    calls.push(args);
    return { ok: true };
  };
  const service = await endpointServer(t, {
    '/v1/responses/input_tokens': (entry, res) => write(res, countReply(40)),
    '/v1/responses': (entry, res) => write(res, reply({
      output: [{ type: 'function_call', call_id: 'call_1', name: 'read_note', arguments: '{}' }],
    })),
  });
  const provider = providerFor(service.endpoint, { tools: { read_note: handler }, maxToolCalls: 1 });
  await assert.rejects(drive(provider, prompt, { toolCallCeiling: 5 }), (error) => {
    failWith('tool_budget_exceeded')(error);
    assert.equal(error.toolCalls, 1);
    assert.equal(error.rounds, 2);
    assert.match(error.message, /budget of 1 is exhausted at call 2/);
    return true;
  });
  assert.deepEqual(calls, [{}]);
  assert.equal(service.requests.length, 4);
});

test('the adapter deadline aborts a hanging generation as a structured timeout', async (t) => {
  const service = await endpointServer(t, {
    '/v1/responses/input_tokens': (entry, res) => write(res, countReply(40)),
    '/v1/responses': () => new Promise(() => {}),
  });
  const provider = providerFor(service.endpoint, { deadlineMs: 60 });
  const started = Date.now();
  await assert.rejects(drive(provider), (error) => {
    failWith('timeout')(error);
    assert.match(error.message, /deadline of 60 ms/);
    return true;
  });
  assert.ok(Date.now() - started < 2_000, 'the deadline must stop the run promptly');
  assert.equal(service.requests.length, 2);
});

test('an external budget abort stops the run and keeps its own status', async (t) => {
  const service = await endpointServer(t, {
    '/v1/responses/input_tokens': (entry, res) => write(res, countReply(40)),
    '/v1/responses': () => new Promise(() => {}),
  });
  const result = await drive(providerFor(service.endpoint), prompt, { wallSeconds: 0.2 });
  assert.equal(result.status, 'timeout');
  assert.match(result.reason, /Pilot wall limit reached/);
  assert.equal(result.toolCalls, 0);
  assert.equal(service.requests.length, 2);
});

test('protocol violations are surfaced as errors, never as a completed run', async (t) => {
  const incomplete = await endpointServer(t, {
    '/v1/responses/input_tokens': (entry, res) => write(res, countReply(40)),
    '/v1/responses': (entry, res) => write(res, reply({ status: 'incomplete' })),
  });
  await assert.rejects(drive(providerFor(incomplete.endpoint)), /Pilot generation did not complete/);

  const unknownTool = await endpointServer(t, {
    '/v1/responses/input_tokens': (entry, res) => write(res, countReply(40)),
    '/v1/responses': (entry, res) => write(res, reply({
      output: [{ type: 'function_call', call_id: 'call_1', name: 'forged_tool', arguments: '{}' }],
    })),
  });
  await assert.rejects(drive(providerFor(unknownTool.endpoint)), /unknown tool: forged_tool/);

  const disagreeing = await endpointServer(t, {
    '/v1/responses/input_tokens': (entry, res) => write(res, countReply(40)),
    '/v1/responses': (entry, res) => write(res, reply({
      usage: { input_tokens: 90, output_tokens: 30, total_tokens: 120 },
    })),
  });
  await assert.rejects(drive(providerFor(disagreeing.endpoint)),
    /usage disagrees with its verified input count/);

  const failing = await endpointServer(t, {
    '/v1/responses/input_tokens': (entry, res) => write(res, countReply(40)),
    '/v1/responses': (entry, res) => write(res, { error: 'boom' }, 500),
  });
  await assert.rejects(drive(providerFor(failing.endpoint)),
    /Pilot generation failed \(HTTP 500\)/);

  const closed = await endpointServer(t, {});
  await new Promise((resolve) => setTimeout(resolve, 0));
  await assert.rejects(drive(providerFor(closed.endpoint.replace(/:\d+\//, ':1/'))),
    /Pilot input preflight transport failed/);
});

test('the credential stays injected in memory and never reaches argv, env or files', () => {
  assert.doesNotMatch(source, /process\.env/);
  assert.doesNotMatch(source, /process\.argv/);
  assert.doesNotMatch(source, /readFileSync|createReadStream|readFile\(/);
  assert.doesNotMatch(source, /console\./);

  assert.throws(() => createProvider({ endpoint: 'https://example.test/v1/responses' }),
    /requires an in-memory API key injected by the host/);
  assert.throws(() => createProvider({ apiKey: secret, endpoint: 'http://example.test/v1/responses' }),
    /https, or http only on a loopback host/);
  assert.throws(() => createProvider({ apiKey: secret, endpoint: 'https://user:pass@example.test/v1' }),
    /must not embed credentials/);
  assert.throws(() => createProvider({ apiKey: secret, endpoint: 'http://127.0.0.1:1/v1?x=1' }),
    /must not carry a query or fragment/);
  assert.throws(() => createProvider({ apiKey: secret, model: 'm', charsPerToken: 2 }),
    /unsupported keys: charsPerToken/);
  assert.throws(() => createProvider({ apiKey: secret, maxOutputTokens: 8 }),
    /maxOutputTokens must be an integer >= 16/);
  assert.throws(() => createProvider({ apiKey: secret, tools: { 'bad name': () => ({}) } }),
    /tool name is unsupported: bad name/);
  assert.throws(() => createProvider({ apiKey: secret, tools: { ok: 'not-a-function' } }),
    /tool ok must be an injected handler function/);
});

test('a run request cannot widen the enforced cap or the tool budget', async (t) => {
  const service = await endpointServer(t, {
    '/v1/responses/input_tokens': (entry, res) => write(res, countReply(40)),
    '/v1/responses': (entry, res) => write(res, reply()),
  });
  const provider = validateProvider(providerFor(service.endpoint));
  const gate = {
    signal: new AbortController().signal,
    request: async () => { throw new Error('unused'); },
    tool: async () => { throw new Error('unused'); },
  };
  const session = { ...createLiveSession({ provider, gate }) };
  await assert.rejects(provider.run(session, { prompt, maxOutputTokens: 9_999 }),
    /may not change the enforced output cap/);
  await assert.rejects(provider.run(session, { prompt, extra: 1 }),
    /run request has unsupported keys: extra/);
  await assert.rejects(provider.run(null, { prompt }), /coded pilot session/);
  assert.equal(service.requests.length, 0);
});

const countOk = (entry, res) => write(res, countReply(40));
const replyOk = (entry, res) => write(res, reply());

test('malformed host configuration is refused before any credential is used', () => {
  assert.throws(() => createProvider(), /options must be an object/);
  assert.throws(() => createProvider({ apiKey: secret, model: '  ' }), /model must be a non-empty string/);
  assert.throws(() => createProvider({ apiKey: secret, endpoint: '' }),
    /endpoint must be a non-empty string/);
  assert.throws(() => createProvider({ apiKey: secret, endpoint: 'not a url' }),
    /endpoint must be an absolute URL/);
  assert.throws(() => createProvider({ apiKey: secret, tools: [] }),
    /tools must be a name-to-handler object/);
});

test('the run request shape and the enforced cap are validated before any request', async () => {
  const signal = new AbortController().signal;
  const provider = validateProvider(createProvider({
    apiKey: secret, endpoint: 'http://127.0.0.1:1/v1/responses', model,
  }));
  const session = {
    signal,
    request: async () => { throw new Error('unused'); },
    tool: async () => { throw new Error('unused'); },
  };
  await assert.rejects(provider.run(session, null), /run request must be an object/);
  await assert.rejects(provider.run(session, {}), /requires a prompt string/);
  await assert.rejects(provider.run(session, { prompt, toolCallCeiling: 0 }),
    /toolCallCeiling must be an integer >= 1/);
  await assert.rejects(provider.run(session, { prompt, signal: {} }),
    /signal must be an AbortSignal/);
  await assert.rejects(provider.run({ request: async () => {}, tool: async () => {} }, { prompt }),
    /requires an AbortSignal bound to the pilot budget/);
  const smallCap = {
    signal,
    tool: async () => { throw new Error('unused'); },
    request: async (content, send) => send({ maxOutputTokens: 8, signal }),
  };
  await assert.rejects(provider.run(smallCap, { prompt }),
    /enforced generation cap of at least 16 tokens/);
  const aborted = { signal: AbortSignal.abort(new Error('pilot stopped')), request: async () => {}, tool: async () => {} };
  await assert.rejects(provider.run(aborted, { prompt }), /pilot stopped/);
});

test('malformed provider responses are refusals, not silent completions', async (t) => {
  const cases = [
    {
      label: 'an endpoint preflight without a valid count',
      count: (entry, res) => write(res, { object: 'response.input_tokens', input_tokens: 0 }),
      gen: replyOk,
      pattern: /invalid input token count/,
    },
    {
      label: 'a body that is not JSON',
      count: countOk,
      gen: (entry, res) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('not json');
      },
      pattern: /generation returned invalid JSON/,
    },
    {
      label: 'a body truncated mid-stream',
      count: countOk,
      gen: (entry, res) => {
        res.writeHead(200, { 'content-type': 'application/json', 'content-length': '512' });
        res.write('{"object":"response"');
        setTimeout(() => res.destroy(), 5);
      },
      pattern: /generation response read failed|generation returned invalid JSON/,
    },
    {
      label: 'a response for another model',
      count: countOk,
      gen: (entry, res) => write(res, reply({ model: 'other-model' })),
      pattern: /invalid response identity or output/,
    },
    {
      label: 'usage that is not a count',
      count: countOk,
      gen: (entry, res) => write(res, reply({
        usage: { input_tokens: 40, output_tokens: 'thirty', total_tokens: 70 },
      })),
      pattern: /invalid generation usage/,
    },
    {
      label: 'inconsistent usage totals',
      count: countOk,
      gen: (entry, res) => write(res, reply({
        usage: { input_tokens: 40, output_tokens: 30, total_tokens: 99 },
      })),
      pattern: /inconsistent generation usage/,
    },
    {
      label: 'an invalid cached-input split',
      count: countOk,
      gen: (entry, res) => write(res, reply({
        usage: { input_tokens: 40, output_tokens: 30, total_tokens: 70, input_tokens_details: { cached_tokens: 'x' } },
      })),
      pattern: /invalid cached input tokens/,
    },
    {
      label: 'a function call without an id',
      count: countOk,
      gen: (entry, res) => write(res, reply({
        output: [{ type: 'function_call', name: 'read_note', arguments: '{}' }],
      })),
      pattern: /invalid function call/,
    },
    {
      label: 'unparsable tool arguments',
      count: countOk,
      gen: (entry, res) => write(res, reply({
        output: [{ type: 'function_call', call_id: 'c1', name: 'read_note', arguments: '{' }],
      })),
      pattern: /unparsable arguments for tool read_note/,
    },
    {
      label: 'non-object tool arguments',
      count: countOk,
      gen: (entry, res) => write(res, reply({
        output: [{ type: 'function_call', call_id: 'c1', name: 'read_note', arguments: '[1]' }],
      })),
      pattern: /non-object arguments for tool read_note/,
    },
  ];
  const tools = { read_note: async () => ({ ok: true }) };
  for (const { label, count, gen, pattern } of cases) {
    const service = await endpointServer(t, {
      '/v1/responses/input_tokens': count,
      '/v1/responses': gen,
    });
    await assert.rejects(drive(providerFor(service.endpoint, { tools, maxToolCalls: 2 })), pattern, label);
  }
});
