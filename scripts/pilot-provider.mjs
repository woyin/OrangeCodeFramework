import { Buffer } from 'node:buffer';

import { boundInputTokens } from './pilot-live.mjs';
import { createWorkspaceRun } from './pilot-workspace.mjs';

const endpoint = 'https://api.openai.com/v1/responses';
const model = 'gpt-5-mini-2025-08-07';
const maxInputTokens = 98_000;
const maxOutputTokens = 2_000;
const minimumOutputTokens = 16;
const maxResponseBytes = 256 * 1024;
// Reserve room for the fixed JSON envelope, message framing and escaping. The
// provider's full input count must independently fit this reservation before generation.
const promptOverheadTokens = 1_024;

const isCount = (value) => Number.isSafeInteger(value) && value >= 0;

async function post(url, body, apiKey, signal, step) {
  signal.throwIfAborted();
  let response;
  try {
    response = await fetch(url, {
      method: 'POST',
      redirect: 'error',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body,
      signal,
    });
  } catch {
    signal.throwIfAborted();
    throw new Error(`OpenAI ${step} transport failed`);
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    signal.throwIfAborted();
    throw new Error(`OpenAI ${step} failed (HTTP ${response.status})`);
  }
  const chunks = [];
  let bytes = 0;
  try {
    for await (const chunk of response.body ?? []) {
      signal.throwIfAborted();
      bytes += chunk.byteLength;
      // Leaving the stream iterator early cancels the response body.
      if (bytes > maxResponseBytes) break;
      chunks.push(chunk);
    }
  } catch {
    signal.throwIfAborted();
    throw new Error(`OpenAI ${step} response read failed`);
  }
  signal.throwIfAborted();
  if (bytes > maxResponseBytes) throw new Error(`OpenAI ${step} response exceeds the byte limit`);
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, bytes)));
  } catch {
    throw new Error(`OpenAI ${step} returned invalid JSON`);
  }
}

function readGeneration(response, countedInput) {
  if (response?.object !== 'response' || response.model !== model
      || !Array.isArray(response.output)) {
    throw new Error('OpenAI returned an invalid OpenAI response identity or output');
  }
  const usage = response.usage;
  const inputTokens = usage?.input_tokens;
  const outputTokens = usage?.output_tokens;
  const cachedInputTokens = usage?.input_tokens_details?.cached_tokens;
  const reasoningTokens = usage?.output_tokens_details?.reasoning_tokens;
  if (![inputTokens, outputTokens, cachedInputTokens, reasoningTokens].every(isCount)
      || usage.total_tokens !== inputTokens + outputTokens || inputTokens !== countedInput
      || cachedInputTokens > inputTokens || reasoningTokens > outputTokens) {
    throw new Error('OpenAI returned invalid OpenAI generation usage');
  }
  const text = response.output
    .filter((item) => item?.type === 'message' && item.role === 'assistant' && Array.isArray(item.content))
    .flatMap((item) => item.content)
    .filter((part) => part?.type === 'output_text' && typeof part.text === 'string')
    .map((part) => part.text)
    .join('');
  return { inputTokens, outputTokens, cachedInputTokens, reasoningTokens, text };
}

async function sendRound(apiKey, { content, maxOutputTokens: cap, signal }) {
  if (cap < minimumOutputTokens) throw new Error('OpenAI requires a generation cap of at least 16 tokens');
  const modelInput = { model, input: [{ role: 'user', content }], reasoning: { effort: 'low' } };
  const countBody = JSON.stringify(modelInput);
  const generationBody = JSON.stringify({
    ...modelInput, max_output_tokens: cap, store: false, truncation: 'disabled',
  });
  const inputBound = boundInputTokens(content, promptOverheadTokens);
  if (Buffer.byteLength(generationBody) > inputBound) {
    throw new Error('OpenAI request exceeds the verified input bound after JSON encoding');
  }
  const count = await post(`${endpoint}/input_tokens`, countBody, apiKey, signal, 'input preflight');
  const countedInput = count?.input_tokens;
  if (count?.object !== 'response.input_tokens' || !isCount(countedInput) || countedInput === 0) {
    throw new Error('OpenAI returned an invalid input token count');
  }
  if (countedInput > inputBound) throw new Error('OpenAI preflight exceeds the verified input bound');
  const response = await post(endpoint, generationBody, apiKey, signal, 'generation');
  return { completed: response.status === 'completed', receipt: readGeneration(response, countedInput) };
}

function createProvider(options, providerId, buildRun) {
  if (options === null || typeof options !== 'object' || Array.isArray(options)
      || Object.keys(options).some((key) => key !== 'apiKey')) {
    throw new TypeError('Pilot provider options contain unsupported configuration');
  }
  const { apiKey } = options;
  if (typeof apiKey !== 'string' || !/^[\x21-\x7e]+$/.test(apiKey)) {
    throw new TypeError('An in-memory OpenAI API key is required');
  }
  return Object.freeze({
    providerId,
    provider: 'openai',
    model,
    maxInputTokens,
    maxOutputTokens,
    promptOverheadTokens,
    run: buildRun((round) => sendRound(apiKey, round)),
  });
}

/**
 * Create the code-owned provider for runLivePilot(runId, { provider, outDir }).
 * The authorized host supplies an in-memory OpenAI API key with access to the
 * pinned snapshot and both Responses endpoints. The host needs Node fetch and
 * HTTPS access to api.openai.com, plus approval to send the prepared task prompt
 * and incur API charges. This is a single text round with no workspace access.
 *
 * Public contracts for the matching input count and hard generation limit:
 * https://developers.openai.com/api/reference/resources/responses/subresources/input_tokens/methods/count
 * https://developers.openai.com/api/reference/resources/responses/methods/create
 * max_output_tokens caps visible output and reasoning together.
 */
export function createPilotProvider(options = {}) {
  return createProvider(options, 'openai-responses-pilot-v1', (send) => async (session, { prompt }) => {
    let completed = false;
    const receipt = await session.request(prompt, async (round) => {
      const result = await send(round);
      completed = result.completed;
      return result.receipt;
    });
    if (!completed) throw new Error('OpenAI generation did not complete');
    return { text: receipt.text };
  });
}

/**
 * Opt in to workspace operations for runLivePilot. Only hosts authorized to send
 * eligible workspace source to both OpenAI Responses endpoints may use this
 * factory. The host supplies the in-memory key and an isolated workspace via
 * runLivePilot. Each round uses the same budgeted transport as the single round.
 */
export function createWorkspacePilotProvider(options = {}) {
  return createProvider(options, 'openai-responses-workspace-pilot-v1', (send) =>
    createWorkspaceRun({
      async send(round) {
        const { completed, receipt } = await send(round);
        if (!completed) throw new Error('OpenAI generation did not complete');
        return receipt;
      },
    }));
}
