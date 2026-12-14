import { Buffer } from 'node:buffer';

import { boundInputTokens } from './pilot-live.mjs';

// An OpenAI-compatible Responses endpoint. Everything that gates spending is
// code-owned: the host injects the in-memory credential and the endpoint, and no
// credential, endpoint or model name is ever read from argv, the environment or a
// file. The returned provider exposes neither the endpoint nor the credential.
const defaultEndpoint = 'https://api.openai.com/v1/responses';
const defaultModel = 'gpt-5-mini-2025-08-07';
const defaultProviderId = 'openai-responses-enforced-pilot-v1';
const defaultMaxInputTokens = 98_000;
const defaultMaxOutputTokens = 2_000;
const defaultPromptOverheadTokens = 1_024;
const defaultMaxResponseBytes = 256 * 1024;
// The Responses API rejects a smaller visible-output cap.
const minimumOutputTokens = 16;
// Cleartext is only acceptable when the request cannot leave the host.
const loopbackHosts = new Set(['127.0.0.1', '::1', '[::1]', 'localhost']);
const optionKeys = new Set([
  'apiKey', 'endpoint', 'model', 'provider', 'providerId', 'maxInputTokens', 'maxOutputTokens',
  'promptOverheadTokens', 'maxResponseBytes', 'maxToolCalls', 'maxRounds', 'deadlineMs', 'tools',
]);
const runKeys = new Set(['prompt', 'workDir', 'toolCallCeiling', 'maxOutputTokens', 'signal']);
const toolName = /^[A-Za-z0-9_-]{1,64}$/;

const isCount = (value) => Number.isSafeInteger(value) && value >= 0;

/**
 * Structured pilot adapter failure.
 *
 * The adapter's own limits must never look like a completed run, so they are
 * thrown as this error instead of being returned as a value: pilot-live records
 * a thrown error as `infrastructure_error` with its reason, while a resolved
 * value would be recorded as a completed run with no text. The `status` field is
 * machine-readable, and the instance is credential-free by construction.
 */
export class AdapterFailure extends Error {
  constructor(status, message, details = {}) {
    super(message);
    this.name = 'AdapterFailure';
    this.status = status;
    this.rounds = isCount(details.rounds) ? details.rounds : 0;
    this.toolCalls = isCount(details.toolCalls) ? details.toolCalls : 0;
  }

  /** Credential-free, serializable view for records and test assertions. */
  toJSON() {
    return {
      name: this.name,
      status: this.status,
      reason: this.message,
      rounds: this.rounds,
      toolCalls: this.toolCalls,
    };
  }
}

function hostCount(value, label, minimum) {
  if (!Number.isSafeInteger(value) || value < minimum) {
    throw new TypeError('Pilot adapter ' + label + ' must be an integer >= ' + minimum);
  }
  return value;
}

function hostName(value, label) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new TypeError('Pilot adapter ' + label + ' must be a non-empty string');
  }
  return value;
}

function readEndpoint(raw) {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new TypeError('Pilot adapter endpoint must be a non-empty string');
  }
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new TypeError('Pilot adapter endpoint must be an absolute URL');
  }
  if (url.username || url.password) {
    throw new TypeError('Pilot adapter endpoint must not embed credentials; inject them in memory');
  }
  if (url.search || url.hash) throw new TypeError('Pilot adapter endpoint must not carry a query or fragment');
  // Without https the credential would travel in cleartext off the host.
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopbackHosts.has(url.hostname))) {
    throw new TypeError('Pilot adapter endpoint must use https, or http only on a loopback host');
  }
  return raw.replace(/\/+$/, '');
}

function readApiKey(raw) {
  if (typeof raw !== 'string' || !/^[\x21-\x7e]+$/.test(raw)) {
    throw new TypeError('Pilot adapter requires an in-memory API key injected by the host');
  }
  return raw;
}

function readTools(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new TypeError('Pilot adapter tools must be a name-to-handler object');
  }
  const tools = new Map();
  for (const [name, handler] of Object.entries(raw)) {
    if (!toolName.test(name)) throw new TypeError('Pilot adapter tool name is unsupported: ' + name);
    if (typeof handler !== 'function') {
      throw new TypeError('Pilot adapter tool ' + name + ' must be an injected handler function');
    }
    tools.set(name, handler);
  }
  return tools;
}

function readOptions(options) {
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError('Pilot adapter options must be an object');
  }
  const unknown = Object.keys(options).filter((key) => !optionKeys.has(key));
  if (unknown.length > 0) {
    throw new TypeError('Pilot adapter options have unsupported keys: ' + unknown.join(', '));
  }
  return {
    apiKey: readApiKey(options.apiKey),
    endpoint: readEndpoint(options.endpoint ?? defaultEndpoint),
    model: hostName(options.model ?? defaultModel, 'model'),
    provider: hostName(options.provider ?? 'openai', 'provider'),
    providerId: hostName(options.providerId ?? defaultProviderId, 'providerId'),
    maxInputTokens: hostCount(options.maxInputTokens ?? defaultMaxInputTokens, 'maxInputTokens', 1),
    maxOutputTokens: hostCount(options.maxOutputTokens ?? defaultMaxOutputTokens, 'maxOutputTokens',
      minimumOutputTokens),
    promptOverheadTokens: hostCount(options.promptOverheadTokens ?? defaultPromptOverheadTokens,
      'promptOverheadTokens', 1),
    maxResponseBytes: hostCount(options.maxResponseBytes ?? defaultMaxResponseBytes, 'maxResponseBytes', 1),
    maxToolCalls: hostCount(options.maxToolCalls ?? 0, 'maxToolCalls', 0),
    maxRounds: hostCount(options.maxRounds ?? 4, 'maxRounds', 1),
    deadlineMs: options.deadlineMs === undefined ? null : hostCount(options.deadlineMs, 'deadlineMs', 1),
    tools: readTools(options.tools ?? {}),
  };
}

function readRunRequest(request) {
  if (request === null || typeof request !== 'object' || Array.isArray(request)) {
    throw new TypeError('Pilot adapter run request must be an object');
  }
  const unknown = Object.keys(request).filter((key) => !runKeys.has(key));
  if (unknown.length > 0) {
    throw new TypeError('Pilot adapter run request has unsupported keys: ' + unknown.join(', '));
  }
  if (typeof request.prompt !== 'string' || request.prompt.length === 0) {
    throw new TypeError('Pilot adapter run request requires a prompt string');
  }
  if (request.toolCallCeiling !== undefined) {
    hostCount(request.toolCallCeiling, 'toolCallCeiling', 1);
  }
  if (request.signal !== undefined && !(request.signal instanceof AbortSignal)) {
    throw new TypeError('Pilot adapter run request signal must be an AbortSignal');
  }
  return request;
}

/**
 * One bounded HTTP exchange.
 *
 * Redirects are refused so the credential can never be forwarded to another
 * origin, and every response is read through a byte ceiling. An abort is always
 * surfaced as the signal's own reason, so the outer budget keeps its status.
 */
async function post(config, suffix, body, signal, step) {
  signal.throwIfAborted();
  let response;
  try {
    response = await fetch(config.endpoint + suffix, {
      method: 'POST',
      redirect: 'error',
      headers: { Authorization: 'Bearer ' + config.apiKey, 'Content-Type': 'application/json' },
      body,
      signal,
    });
  } catch {
    signal.throwIfAborted();
    throw new Error('Pilot ' + step + ' transport failed');
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    signal.throwIfAborted();
    throw new Error('Pilot ' + step + ' failed (HTTP ' + response.status + ')');
  }
  const chunks = [];
  let bytes = 0;
  try {
    for await (const chunk of response.body ?? []) {
      signal.throwIfAborted();
      bytes += chunk.byteLength;
      // Leaving the iterator early cancels the response body.
      if (bytes > config.maxResponseBytes) break;
      chunks.push(chunk);
    }
  } catch {
    signal.throwIfAborted();
    throw new Error('Pilot ' + step + ' response read failed');
  }
  signal.throwIfAborted();
  if (bytes > config.maxResponseBytes) throw new Error('Pilot ' + step + ' response exceeds the byte limit');
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, bytes)));
  } catch {
    throw new Error('Pilot ' + step + ' returned invalid JSON');
  }
}

function readSplit(value, label) {
  if (value === undefined || value === null) return null;
  if (!isCount(value)) throw new Error('Pilot adapter received invalid ' + label);
  return value;
}

function readText(output) {
  return output
    .filter((item) => item?.type === 'message' && item.role === 'assistant' && Array.isArray(item.content))
    .flatMap((item) => item.content)
    .filter((part) => part?.type === 'output_text' && typeof part.text === 'string')
    .map((part) => part.text)
    .join('');
}

function readCalls(output) {
  return output.filter((item) => item?.type === 'function_call').map((item) => {
    if (typeof item.name !== 'string' || item.name.length === 0
        || typeof item.call_id !== 'string' || item.call_id.length === 0
        || typeof item.arguments !== 'string') {
      throw new Error('Pilot adapter received an invalid function call');
    }
    return { name: item.name, call_id: item.call_id, arguments: item.arguments };
  });
}

function readArguments(call) {
  let args;
  try {
    args = JSON.parse(call.arguments);
  } catch {
    throw new Error('Pilot generation returned unparsable arguments for tool ' + call.name);
  }
  if (args === null || typeof args !== 'object' || Array.isArray(args)) {
    throw new Error('Pilot generation returned non-object arguments for tool ' + call.name);
  }
  return args;
}

/**
 * Parse one completed generation and enforce its output cap.
 *
 * The reported input count must equal the preflight count, which proves the
 * preflight measured the request that was actually sent; the reported output
 * count is judged against the cap that was sent, not against a provider claim.
 */
function readGeneration(config, response, { countedInput, cap, state }) {
  if (response === null || typeof response !== 'object' || response.object !== 'response'
      || response.model !== config.model || !Array.isArray(response.output)) {
    throw new Error('Pilot adapter received an invalid response identity or output');
  }
  if (response.status !== 'completed') {
    throw new Error('Pilot generation did not complete (status ' + String(response.status) + ')');
  }
  const usage = response.usage;
  const inputTokens = usage?.input_tokens;
  const outputTokens = usage?.output_tokens;
  if (!isCount(inputTokens) || !isCount(outputTokens)) {
    throw new Error('Pilot adapter received invalid generation usage');
  }
  if (usage.total_tokens !== undefined && usage.total_tokens !== inputTokens + outputTokens) {
    throw new Error('Pilot adapter received inconsistent generation usage');
  }
  if (inputTokens !== countedInput) {
    throw new Error('Pilot generation usage disagrees with its verified input count');
  }
  if (outputTokens > cap) {
    throw new AdapterFailure('output_cap_exceeded',
      'Pilot generation returned ' + outputTokens + ' output tokens above its enforced cap of ' + cap, state);
  }
  return {
    receipt: {
      inputTokens,
      outputTokens,
      cachedInputTokens: readSplit(usage.input_tokens_details?.cached_tokens, 'cached input tokens'),
      reasoningTokens: readSplit(usage.output_tokens_details?.reasoning_tokens, 'reasoning tokens'),
      costUsd: null,
      text: readText(response.output),
    },
    calls: readCalls(response.output),
  };
}

/**
 * Send one round: verify the complete input, then request the capped generation.
 *
 * The preflight body is the exact serialized request that the session already
 * bounded, so a preflight count above that bound aborts before the generation
 * request exists. Nothing here retries: a refused round stays refused.
 */
async function sendRound(config, { body, content, grant, state, stop }) {
  const cap = grant.maxOutputTokens;
  if (!Number.isSafeInteger(cap) || cap < minimumOutputTokens) {
    throw new Error('Pilot adapter requires an enforced generation cap of at least '
      + minimumOutputTokens + ' tokens');
  }
  grant.signal.throwIfAborted();
  stop.signal.throwIfAborted();
  const inputBound = boundInputTokens(content, config.promptOverheadTokens);
  const generationBody = JSON.stringify({
    ...body, max_output_tokens: cap, store: false, truncation: 'disabled',
  });
  // The bound is derived from the exact serialized request, so an encoded
  // generation body larger than the bound already proves it cannot fit: no
  // request of any kind is sent.
  if (Buffer.byteLength(generationBody, 'utf8') > inputBound) {
    throw new AdapterFailure('input_bound_exceeded',
      'Pilot request exceeds its verified input bound of ' + inputBound + ' tokens after encoding', state);
  }
  const count = await post(config, '/input_tokens', content, stop.signal, 'input preflight');
  stop.signal.throwIfAborted();
  const countedInput = count?.input_tokens;
  if (count?.object !== 'response.input_tokens' || !isCount(countedInput) || countedInput === 0) {
    throw new Error('Pilot adapter received an invalid input token count');
  }
  if (countedInput > inputBound) {
    throw new AdapterFailure('input_bound_exceeded',
      'Pilot preflight counted ' + countedInput + ' input tokens above the verified bound of '
      + inputBound, state);
  }
  const response = await post(config, '', generationBody, stop.signal, 'generation');
  return readGeneration(config, response, { countedInput, cap, state });
}

/**
 * Drive the bounded multi-round loop.
 *
 * Tool calls are admitted one at a time against the frozen pilot ceiling and the
 * adapter's own budget before the handler runs, so an over-budget call never
 * executes and never reaches the network. Errors from the budget gate, the
 * transport or the handler propagate unchanged.
 */
async function runAdapter(config, toolDefinitions, session, request) {
  const input = readRunRequest(request);
  if (session === null || typeof session !== 'object' || typeof session.request !== 'function'
      || typeof session.tool !== 'function') {
    throw new TypeError('Pilot adapter requires a coded pilot session with request() and tool()');
  }
  if (input.maxOutputTokens !== undefined && input.maxOutputTokens !== config.maxOutputTokens) {
    throw new TypeError('Pilot adapter run request may not change the enforced output cap');
  }
  const external = input.signal ?? session.signal;
  if (!(external instanceof AbortSignal)) {
    throw new TypeError('Pilot adapter requires an AbortSignal bound to the pilot budget');
  }
  const toolCeiling = Math.min(config.maxToolCalls, input.toolCallCeiling ?? Number.MAX_SAFE_INTEGER);
  const state = { rounds: 0, toolCalls: 0 };
  const stop = new AbortController();
  const relay = () => stop.abort(external.reason
    ?? new AdapterFailure('aborted', 'Pilot budget signal aborted the adapter run', state));
  if (external.aborted) relay();
  else external.addEventListener('abort', relay, { once: true });
  let timer = null;
  if (config.deadlineMs !== null) {
    timer = setTimeout(() => stop.abort(new AdapterFailure('timeout',
      'Pilot adapter deadline of ' + config.deadlineMs + ' ms reached', state)), config.deadlineMs);
    timer.unref?.();
  }
  const checkStop = () => {
    if (stop.signal.aborted) throw stop.signal.reason;
  };
  const items = [{ role: 'user', content: input.prompt }];
  try {
    for (let round = 1; round <= config.maxRounds; round += 1) {
      state.rounds = round;
      checkStop();
      const body = {
        model: config.model,
        input: [...items],
        ...(toolDefinitions.length > 0 ? { tools: toolDefinitions } : {}),
      };
      const content = JSON.stringify(body);
      let calls = [];
      const receipt = await session.request(content, async (grant) => {
        const result = await sendRound(config, { body, content, grant, state, stop });
        calls = result.calls;
        return result.receipt;
      });
      checkStop();
      if (calls.length === 0) {
        return Object.freeze({
          ok: true,
          status: 'completed',
          text: receipt.text,
          rounds: round,
          toolCalls: state.toolCalls,
        });
      }
      for (const call of calls) {
        // A tool the host never injected is a verification failure, not a limit.
        const handler = config.tools.get(call.name);
        if (handler === undefined) throw new Error('Pilot generation called an unknown tool: ' + call.name);
        if (state.toolCalls >= toolCeiling) {
          throw new AdapterFailure('tool_budget_exceeded',
            'Pilot tool call budget of ' + toolCeiling + ' is exhausted at call ' + (state.toolCalls + 1),
            state);
        }
        const args = readArguments(call);
        state.toolCalls += 1;
        items.push({ type: 'function_call', call_id: call.call_id, name: call.name, arguments: call.arguments });
        // The handler runs under the same abort signal as the transport.
        const output = await session.tool((signal) => handler(args, signal));
        checkStop();
        items.push({
          type: 'function_call_output',
          call_id: call.call_id,
          output: JSON.stringify(output ?? null),
        });
      }
    }
    throw new AdapterFailure('round_budget_exceeded',
      'Pilot round budget of ' + config.maxRounds + ' is exhausted', state);
  } finally {
    if (timer !== null) clearTimeout(timer);
    external.removeEventListener('abort', relay);
  }
}

/**
 * Create the enforced live pilot provider for runLivePilot(runId, { provider }).
 *
 * The host injects the credential and endpoint in memory. The returned object
 * carries only the fields validateProvider accepts, so the credential and the
 * endpoint cannot leak through it. Every round preflights the complete request
 * against the endpoint's own input count, sends an enforceable output cap, and
 * judges the returned count against that cap. Tool calls, rounds and the whole
 * run are additionally bounded, and each breach is a structured AdapterFailure.
 *
 * Public contracts:
 * https://developers.openai.com/api/reference/resources/responses/subresources/input_tokens/methods/count
 * https://developers.openai.com/api/reference/resources/responses/methods/create
 * max_output_tokens caps visible output and reasoning together.
 */
export function createProvider(options) {
  const config = readOptions(options);
  const toolDefinitions = [...config.tools.keys()].sort().map((name) => ({
    type: 'function',
    name,
    description: 'Host-injected pilot tool',
    parameters: { type: 'object', additionalProperties: true },
  }));
  return Object.freeze({
    providerId: config.providerId,
    provider: config.provider,
    model: config.model,
    maxInputTokens: config.maxInputTokens,
    maxOutputTokens: config.maxOutputTokens,
    promptOverheadTokens: config.promptOverheadTokens,
    run: (session, request) => runAdapter(config, toolDefinitions, session, request),
  });
}
