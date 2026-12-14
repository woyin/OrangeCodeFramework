
import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { executeRun, matrix, planPath, prepare, recordRun, runDescriptor } from './pilot-runner.mjs';

const repo = fileURLToPath(new URL('../', import.meta.url));
// Live evidence never lands in the frozen scored trees.
const allowedRoot = resolve(repo, '.ocf');
const frozenEvidence = [resolve(repo, '.ocf/bench'), resolve(repo, 'benchmarks')];
const providerKeys = new Set([
  'providerId', 'provider', 'model', 'maxInputTokens', 'maxOutputTokens',
  'promptOverheadTokens', 'run',
]);
const optionKeys = new Set(['provider', 'outDir', 'limits']);
const json = (value) => JSON.stringify(value, null, 2) + '\n';

/** A refusal is an authorization or verification failure, never a provider result. */
export class LiveRefusal extends Error {
  constructor(message) {
    super(message);
    this.name = 'LiveRefusal';
    this.exitCode = 3;
  }
}

const refuse = (message) => { throw new LiveRefusal(message); };
const positive = (value, label) => {
  if (!Number.isSafeInteger(value) || value < 1) refuse(label + ' must be a positive integer');
  return value;
};
const nonEmpty = (value, label) => {
  if (typeof value !== 'string' || !value.trim()) refuse(label + ' must be a non-empty string');
  return value;
};
const checkKeys = (object, allowed, label) => {
  if (object === null || typeof object !== 'object' || Array.isArray(object)) refuse(label + ' must be an object');
  const unknown = Object.keys(object).filter((key) => !allowed.has(key));
  if (unknown.length > 0) refuse(label + ' has unverified keys: ' + unknown.join(', '));
  return object;
};
const count = (value, label) => {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error('Provider receipt has an invalid ' + label);
  return value;
};

/**
 * Validate a code-injected trusted provider.
 *
 * The provider is a function object supplied by trusted host code. No command,
 * endpoint, environment variable, credential name or model name is ever read
 * from JSON, so an absent provider fails closed.
 */
export function validateProvider(raw) {
  if (raw === undefined || raw === null) {
    refuse('No trusted provider configured; the live CLI fails closed without code-injected provider state');
  }
  checkKeys(raw, providerKeys, 'Provider');
  if (typeof raw.run !== 'function') refuse('Provider run must be an injected async function');
  return {
    providerId: nonEmpty(raw.providerId, 'Provider providerId'),
    provider: nonEmpty(raw.provider, 'Provider provider'),
    model: nonEmpty(raw.model, 'Provider model'),
    maxInputTokens: positive(raw.maxInputTokens, 'Provider maxInputTokens'),
    maxOutputTokens: positive(raw.maxOutputTokens, 'Provider maxOutputTokens'),
    // A zero overhead would claim the provider adds no system prompt or tool schema.
    promptOverheadTokens: positive(raw.promptOverheadTokens, 'Provider promptOverheadTokens'),
    run: raw.run,
  };
}

/**
 * Reliable upper bound for one complete round.
 *
 * A byte-level tokenizer emits at least one byte per token, so UTF-8 bytes is a
 * conservative token ceiling for any tokenizer, and the code-owned overhead
 * covers the fixed system prompt and tool schema. No self-attested ratio is used.
 */
export function boundInputTokens(content, overheadTokens) {
  if (typeof content !== 'string') throw new TypeError('Round content must be a string');
  positive(overheadTokens, 'Prompt overhead');
  return Buffer.byteLength(content, 'utf8') + overheadTokens;
}

/**
 * Normalize one provider receipt.
 *
 * inputTokens/outputTokens are already the provider's full totals: cached input
 * is a subset of input and reasoning is a subset of output, so they are checked
 * and carried as a split, never added again.
 */
export function readReceipt(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Provider receipt must be an object');
  }
  const inputTokens = count(raw.inputTokens, 'input token count');
  const outputTokens = count(raw.outputTokens, 'output token count');
  const split = (key, limit, label) => {
    const value = raw[key];
    if (value === undefined || value === null) return null;
    count(value, label);
    if (value > limit) throw new Error('Provider receipt reports ' + label + ' above its total');
    return value;
  };
  let costUsd = raw.costUsd;
  if (costUsd === undefined) costUsd = null;
  if (costUsd !== null && (!Number.isFinite(costUsd) || costUsd < 0)) {
    throw new Error('Provider receipt has an invalid cost');
  }
  const text = raw.text === undefined ? null : raw.text;
  if (text !== null && typeof text !== 'string') throw new Error('Provider receipt text must be a string');
  return {
    inputTokens,
    outputTokens,
    cachedInputTokens: split('cachedInputTokens', inputTokens, 'cached input tokens'),
    reasoningTokens: split('reasoningTokens', outputTokens, 'reasoning tokens'),
    costUsd,
    text,
  };
}

/**
 * Build the bounded multi-round session handed to the trusted provider.
 *
 * Input and output ceilings cover the complete run: every round's pre-send
 * bound is accumulated, and each granted output cap is reserved, so the whole
 * multi-round request cannot exceed the verified windows. Every tool execution
 * goes through gate.tool, which admits one call at a time against the ceiling.
 */
export function createLiveSession({ provider, gate }) {
  if (!gate || typeof gate.request !== 'function' || typeof gate.tool !== 'function') {
    refuse('A pilot budget gate is required for live sessions');
  }
  let inputBound = 0;
  let outputBound = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let cachedInputTokens = 0;
  let reasoningTokens = 0;
  let costUsd = 0;
  let cachedKnown = true;
  let reasoningKnown = true;
  let costKnown = true;
  let toolCalls = 0;
  let rounds = 0;

  async function request(content, send) {
    if (typeof send !== 'function') refuse('Provider round send must be a function');
    const bound = boundInputTokens(content, provider.promptOverheadTokens);
    if (inputBound + bound > provider.maxInputTokens) {
      refuse('Accumulated round input bound ' + (inputBound + bound)
        + ' exceeds the verified complete-request window ' + provider.maxInputTokens);
    }
    // Each request is capped by the verified per-request output window. The
    // number of rounds is itself bounded by the input window, so the complete
    // multi-round output reservation is bounded by rounds x maxOutputTokens.
    const cap = provider.maxOutputTokens;
    inputBound += bound;
    outputBound += cap;
    rounds += 1;
    const round = rounds;
    const receipt = await gate.request(
      { maxInputTokens: bound, maxOutputTokens: cap },
      async ({ maxOutputTokens, signal }) => {
        const parsed = readReceipt(await send({ maxOutputTokens, signal, round, content }));
        return {
          inputTokens: parsed.inputTokens,
          outputTokens: parsed.outputTokens,
          value: parsed,
        };
      },
    );
    inputTokens += receipt.inputTokens;
    outputTokens += receipt.outputTokens;
    cachedKnown = cachedKnown && receipt.cachedInputTokens !== null;
    reasoningKnown = reasoningKnown && receipt.reasoningTokens !== null;
    costKnown = costKnown && receipt.costUsd !== null;
    if (cachedKnown) cachedInputTokens += receipt.cachedInputTokens;
    if (reasoningKnown) reasoningTokens += receipt.reasoningTokens;
    if (costKnown) costUsd += receipt.costUsd;
    return receipt;
  }

  async function tool(execute) {
    const value = await gate.tool(async (signal) => execute(signal));
    toolCalls += 1;
    return value;
  }

  return {
    provider: provider.provider,
    providerId: provider.providerId,
    model: provider.model,
    maxOutputTokens: provider.maxOutputTokens,
    signal: gate.signal,
    request,
    tool,
    usage: () => ({
      inputTokens,
      outputTokens,
      totalTokens: inputTokens + outputTokens,
      cachedInputTokens: cachedKnown && rounds > 0 ? cachedInputTokens : null,
      reasoningTokens: reasoningKnown && rounds > 0 ? reasoningTokens : null,
      costUsd: costKnown && rounds > 0 ? costUsd : null,
      toolCalls,
      rounds,
      inputBound,
      outputBound,
    }),
  };
}

/**
 * Resolve a path through every existing symlinked ancestor.
 *
 * Refusals must be decided on the real target, so a link inside .ocf cannot
 * redirect live output outside the project. Only the unresolved tail is
 * appended, which keeps the check free of side effects.
 */
function resolvedTarget(target) {
  let ancestor = target;
  while (!existsSync(ancestor)) {
    const parent = dirname(ancestor);
    if (parent === ancestor) return target;
    ancestor = parent;
  }
  return resolve(realpathSync(ancestor), relative(ancestor, target));
}

/**
 * Allocate a fresh live output root inside the project .ocf directory.
 *
 * The default is a new unique directory. A caller-supplied root is accepted
 * only when its real path stays inside .ocf, avoids frozen evidence, and does
 * not exist yet: reusing a directory would overwrite earlier evidence.
 */
function liveWorkspace(root) {
  const allowed = resolvedTarget(allowedRoot);
  if (root === undefined) return mkdtempSync(join(allowed, 'pilot-live-'));
  const requested = resolvedTarget(resolve(root));
  if (requested !== allowed && !requested.startsWith(allowed + sep)) {
    refuse('Live output must stay inside the project .ocf directory: ' + requested);
  }
  for (const frozen of frozenEvidence.map((path) => resolvedTarget(path))) {
    if (requested === frozen || requested.startsWith(frozen + sep)) {
      refuse('Refusing to write live output inside frozen evidence: ' + requested);
    }
  }
  if (existsSync(requested)) {
    refuse('Refusing to reuse an existing live output directory: ' + requested);
  }
  mkdirSync(requested, { recursive: true });
  return requested;
}

const reportStatus = (status) => (status === 'completed' ? 'not_run' : status);

/** Code-owned evaluation report; external eval files or model overrides are refused. */
function writeEvaluation(root, { run, provider, status, reason }) {
  const path = join(root, 'evaluation.json');
  writeFileSync(path, json({
    experimentId: 'stage-1-pilot-live',
    provider: provider.provider,
    model: provider.model,
    status: reportStatus(status),
    checks: [{ id: run.taskId + '.live-adapter', status: 'not_run', weight: 1, critical: false }],
    notes: status === 'completed'
      ? 'Adapter run completed; the frozen evaluator has not scored this work.'
      : 'Adapter run ended without completion (' + status + '); kept as a failure record. ' + (reason ?? ''),
    missingReasons: status === 'completed' ? [] : ['The frozen evaluator did not score this failed adapter run.'],
  }));
  return path;
}

function recordLiveRun({ run, prepared, provider, root, status, reason, wallMs, usage, limits }) {
  const reportPath = writeEvaluation(root, { run, provider, status, reason });
  const options = {
    'run-id': run.runId,
    arm: run.arm,
    task: run.taskId,
    rep: String(run.repetition),
    'work-dir': prepared.workDir,
    model: provider.model,
    'eval-json': reportPath,
    out: join(root, 'record.json'),
    'wall-sec': String(wallMs / 1000),
    'tool-calls': String(usage.toolCalls),
    'prompt-tokens': String(usage.inputTokens),
    'completion-tokens': String(usage.outputTokens),
    ...(usage.costUsd === null ? {} : { 'cost-usd': String(usage.costUsd) }),
    ...(usage.cachedInputTokens === null ? {} : { 'cached-input-tokens': String(usage.cachedInputTokens) }),
    ...(usage.reasoningTokens === null ? {} : { 'reasoning-tokens': String(usage.reasoningTokens) }),
  };
  // recordRun already writes the verified cached-input and reasoning splits.
  const recorded = recordRun(run, limits, options);
  return { recordPath: recorded.out, record: recorded.record, evalPath: reportPath };
}

/**
 * Prepare one frozen run, drive it through the injected provider, and record
 * both successful and failed outcomes.
 */
function resolveLiveContext(options) {
  const planSource = readFileSync(planPath, 'utf8');
  const plan = JSON.parse(planSource);
  const limits = options.limits ?? plan.pilot;
  if (limits === null || typeof limits !== 'object' || Array.isArray(limits)) {
    refuse('Live run limits must be an object');
  }
  return { planSource, plan, limits };
}

async function runLiveRun(run, options, { planSource, plan, limits, provider }) {
  const root = liveWorkspace(options.outDir);
  let prepared;
  try {
    prepared = prepare(run, plan, createHash('sha256').update(planSource).digest('hex'),
      join(root, 'workspace'), { limits });
  } catch (error) {
    // A refused preparation must not leave a half-created live evidence root.
    rmSync(root, { recursive: true, force: true });
    throw error;
  }
  const prompt = readFileSync(prepared.promptPath, 'utf8')
    + '\nWork only inside this prepared workspace: ' + prepared.workDir + '\n';
  let session = null;
  let startedRun = false;
  const started = performance.now();
  let outcome;
  try {
    outcome = await executeRun(run, (_descriptor, budget) => {
      // One driver invocation means one provider run: no extra model request.
      if (startedRun) refuse('A live run may start the provider only once');
      startedRun = true;
      session = createLiveSession({ provider, gate: budget });
      return provider.run(session, {
        prompt,
        workDir: prepared.workDir,
        maxOutputTokens: provider.maxOutputTokens,
        toolCallCeiling: limits.toolCallCeiling,
      });
    }, { plan, limits });
  } catch (error) {
    const wallMs = Math.round(performance.now() - started);
    const usage = session === null
      ? {
        inputTokens: 0, outputTokens: 0, totalTokens: 0, cachedInputTokens: null,
        reasoningTokens: null, costUsd: null, toolCalls: 0, rounds: 0, inputBound: 0, outputBound: 0,
      }
      : session.usage();
    const summary = {
      schemaVersion: 1,
      runId: run.runId,
      providerId: provider.providerId,
      provider: provider.provider,
      model: provider.model,
      status: 'infrastructure_error',
      reason: error.message,
      workspaceRoot: root,
      workDir: prepared.workDir,
      promptPath: prepared.promptPath,
      ...usage,
      wallMs,
      text: null,
      notes: 'A failed adapter run is recorded; the refusal or provider error was preserved.',
    };
    const summaryPath = join(root, 'run-live.json');
    writeFileSync(summaryPath, json(summary));
    const recorded = recordLiveRun({
      run, prepared, provider, root, status: 'infrastructure_error', reason: error.message,
      wallMs, usage, limits,
    });
    error.summaryPath = summaryPath;
    error.recordPath = recorded.recordPath;
    throw error;
  }
  const usage = session === null
    ? {
      inputTokens: 0, outputTokens: 0, totalTokens: 0, cachedInputTokens: null,
      reasoningTokens: null, costUsd: null, toolCalls: 0, rounds: 0, inputBound: 0, outputBound: 0,
    }
    : session.usage();
  const value = outcome.status === 'completed' ? outcome.value : null;
  const summary = {
    schemaVersion: 1,
    runId: run.runId,
    providerId: provider.providerId,
    provider: provider.provider,
    model: provider.model,
    status: outcome.status,
    reason: outcome.reason ?? null,
    workspaceRoot: root,
    workDir: prepared.workDir,
    promptPath: prepared.promptPath,
    ...usage,
    wallMs: outcome.wallMs,
    text: value?.text ?? null,
    notes: 'Cached input and reasoning are real splits already counted inside input and output. '
      + 'Input and output bounds cover the complete multi-round request; every tool execution '
      + 'passed through the per-call gate.',
  };
  const summaryPath = join(root, 'run-live.json');
  writeFileSync(summaryPath, json(summary));
  const recorded = recordLiveRun({
    run, prepared, provider, root, status: outcome.status, reason: outcome.reason,
    wallMs: outcome.wallMs, usage, limits,
  });
  return {
    summary,
    summaryPath,
    recordPath: recorded.recordPath,
    record: recorded.record,
    evalPath: recorded.evalPath,
  };
}

/**
 * Prepare and drive one explicit run descriptor without a pilot matrix lookup.
 *
 * Stage-2 cells outside the pilot matrix use this entry. The caller may supply the frozen cell
 * ceilings; otherwise the frozen pilot limits remain the default. Provider state is still
 * code-injected only.
 */
export async function runLiveDescriptor(run, options = {}) {
  checkKeys(options, optionKeys, 'Live options');
  const provider = validateProvider(options.provider);
  const context = resolveLiveContext(options);
  const descriptor = runDescriptor(run);
  if (descriptor.seed === undefined && Number.isSafeInteger(context.plan.randomizationSeed)) {
    descriptor.seed = context.plan.randomizationSeed;
  }
  return runLiveRun(descriptor, options, { ...context, provider });
}

/** Matrix entry point: resolve a frozen pilot run id and delegate to the explicit descriptor path. */
export async function runLivePilot(runId, options = {}) {
  checkKeys(options, optionKeys, 'Live options');
  const provider = validateProvider(options.provider);
  const context = resolveLiveContext(options);
  const run = matrix(context.plan).find((candidate) => candidate.runId === runId);
  if (!run) throw new Error('Unknown run ID: ' + runId);
  return runLiveRun(runDescriptor(run), options, { ...context, provider });
}

function main(args) {
  parseArgs({
    args,
    options: {
      'run-id': { type: 'string' },
      'out-dir': { type: 'string' },
      json: { type: 'boolean', default: false },
    },
    strict: true,
  });
  // The CLI has no provider source: credentials, endpoints and model names
  // arrive only by code injection, never by flag, file, environment or JSON.
  refuse('No trusted provider configured; import runLivePilot and inject a code-owned provider');
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error('pilot-live: ' + error.message);
    process.exitCode = error.exitCode ?? 1;
  }
}
