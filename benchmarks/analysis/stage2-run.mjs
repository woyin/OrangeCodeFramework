#!/usr/bin/env node
// D3 Stage-2 executor skeleton.
//
// This module starts the execution path without spending anything. Four independent gates must pass
// before a single cell may run:
//
//   1. d2-manifest          the sealed D2 arm snapshot re-verifies: self hash, archives and their entries
//   2. independent-qualification  a signed independent review record with formal: true, a named reviewer,
//                          coverage of B and E, and the verified D2 manifest plus acceptance hashes cited
//   3. budget-approval      a signed approval names this exact plan id and every ceiling in it, within $100
//   4. trusted-provider     a frozen provider/model/price record with explicit unit prices AND the host
//                          injected provider module, whose model is the frozen model
//
// Any missing gate exits 3 with the reason and a copy-pasteable command that reproduces the refusal. A
// plan that freezes no provider/model/price can never pass gate 4: the D2 arm package pins arm bytes
// only, so an unfrozen model is refused rather than priced by guesswork.
// --dry-run writes the plan and the refusal record, imports no provider module and makes no model call.
//
// The skeleton deliberately stops short of scoring: it expands cells, enforces each cell's frozen
// ceilings through the shared pilot budget gate, records one receipt per cell and always reports
// label "not-formal", because prompt assembly, workspace preparation, scoring and the independent
// analysis are not implemented here. Evidence is never replaced: a real run claims a fresh --out and
// refuses a directory that already holds Stage-2 evidence.
import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

import { runPilotBudgeted } from '../../scripts/pilot-budget.mjs';
import { validateProvider } from '../../scripts/pilot-live.mjs';
import { PROVIDER_FREEZE_KIND, planStage2 } from './stage2-plan.mjs';
import {
  BUDGET_APPROVAL_KIND,
  MAX_BUDGET_USD,
  QUALIFICATION_KIND,
  validateBudgetApproval,
  validateProviderFreeze,
  validateQualification,
} from './stage2-records.mjs';

export { BUDGET_APPROVAL_KIND, QUALIFICATION_KIND };

export const RUN_SCHEMA_VERSION = '1.0';
export const DRY_RUN_KIND = 'stage2-run-dry-run';
export const REFUSAL_KIND = 'stage2-run-refusal';
export const SUMMARY_KIND = 'stage2-run-summary';
export const CLAIM_KIND = 'stage2-run-claim';
export const EXIT = Object.freeze({ ok: 0, gate: 1, usage: 2, refusal: 3 });
export const GATES = Object.freeze(['d2-manifest', 'independent-qualification', 'budget-approval', 'trusted-provider']);
export const SKELETON_BLOCKER = 'executor skeleton: prompt assembly, workspace preparation, cell scoring and the '
  + 'independent analysis are not implemented, so no Stage-2 result is claimed';

const repo = fileURLToPath(new URL('../../', import.meta.url));
const json = (value) => JSON.stringify(value, null, 2) + '\n';

export class Stage2RunError extends Error {
  constructor(message, exitCode = EXIT.usage) {
    super(message);
    this.name = 'Stage2RunError';
    this.exitCode = exitCode;
  }
}

class GateFailure extends Error {}

const fail = (message) => {
  throw new GateFailure(message);
};
const posixFrom = (root, path) => relative(root, path).split(sep).join('/');

const gateOk = (gate, detail = {}) => ({ gate, ok: true, reason: null, hint: null, reproduce: null, ...detail });
const gateFail = (gate, reason, reproduce, hint) => ({ gate, ok: false, reason, reproduce, hint });

/** Resolve a host-supplied path inside the workspace and refuse anything outside it. */
function workspaceFile(root, path, label) {
  const target = resolve(root, path);
  const rel = relative(root, target);
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) {
    throw new Stage2RunError(label + ' must stay inside the workspace: ' + path);
  }
  const info = lstatSync(target, { throwIfNoEntry: false });
  if (info === undefined) throw new Stage2RunError(label + ' does not exist: ' + posixFrom(root, target));
  if (!info.isFile()) throw new Stage2RunError(label + ' must be a regular file: ' + posixFrom(root, target));
  return { absolute: target, display: posixFrom(root, target) };
}

function readRecord(root, path, label) {
  const file = workspaceFile(root, path, label);
  let text;
  try {
    text = readFileSync(file.absolute, 'utf8');
  } catch (error) {
    throw new Stage2RunError('cannot read ' + label + ' at ' + file.display + ': ' + error.message);
  }
  let value;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw new Stage2RunError(label + ' at ' + file.display + ' is not valid JSON: ' + error.message);
  }
  return { value, path: file.display };
}

/** Build the exact command an operator can re-run to observe the same refusal. */
function reproduceCommand(paths, outDir, extra) {
  const show = (value) => (value === undefined ? '<required>' : posixFrom(paths.root, resolve(paths.root, value)));
  // An omitted --proposal means auto-discovery, so it is only echoed when the operator pinned one. A
  // missing gate flag is echoed as <required>, which is exactly what the hint says to supply.
  const proposal = paths.proposalPath === undefined
    ? []
    : ['--proposal ' + show(paths.proposalPath)];
  return [
    'node benchmarks/analysis/stage2-run.mjs',
    '--manifest ' + show(paths.manifestPath),
    ...proposal,
    '--qualification ' + show(paths.qualificationPath),
    '--budget-approval ' + show(paths.approvalPath),
    '--provider-module ' + show(paths.providerModulePath),
    ...(paths.providerFreezePath === undefined ? [] : ['--provider-freeze ' + show(paths.providerFreezePath)]),
    '--out ' + posixFrom(paths.root, outDir),
    extra === undefined ? '' : extra,
  ].filter((part) => part !== '').join(' ');
}

/**
 * Gate 1: verify the frozen D2 manifest and derive the plan.
 *
 * The plan is rebuilt from the frozen proposal and the manifest, and every pinned digest is recomputed,
 * so a stale or edited snapshot fails here instead of during a paid run.
 */
export function gateFrozenManifest({ root, proposalPath, manifestPath, providerFreezePath, outDir, paths }) {
  try {
    const built = planStage2({
      root, proposalPath, manifestPath, providerFreezePath,
    });
    return gateOk('d2-manifest', { plan: built.plan });
  } catch (error) {
    return gateFail('d2-manifest', error.message,
      reproduceCommand(paths, outDir),
      're-freeze the D2 arm snapshot or restore the pinned bytes, then confirm with '
        + 'node benchmarks/analysis/stage2-plan.mjs --manifest ' + posixFrom(root, resolve(root, manifestPath)));
  }
}

/**
 * Gate 2: a signed independent qualification record.
 *
 * A record that is unsigned, not formal, self-produced or silent about an arm cannot qualify the
 * experiment. Independence itself is a human assertion; this gate refuses the mechanical shortcuts a
 * host can detect (missing signature, formal false, missing arm coverage).
 */
export function gateIndependentQualification({ root, path, plan, outDir, paths }) {
  const reproduce = reproduceCommand(paths, outDir);
  const requiredArms = plan.protocol.primaryArms;
  const hint = 'obtain a signed independent qualification record (kind ' + QUALIFICATION_KIND
    + ', formal true, independentReview.signed true, independentReview.signedBy naming the reviewer) covering arms '
    + requiredArms.join(', ') + ', and citing the verified D2 manifest sha256 plus one acceptance sha256 per arm'
    + ' (node benchmarks/analysis/stage2-records.mjs --kind qualify)';
  if (path === undefined) {
    return gateFail('independent-qualification', 'no independent qualification record was supplied', reproduce, hint);
  }
  try {
    const record = readRecord(root, path, 'independent qualification record');
    const validation = validateQualification(record.value, {
      requiredArms,
      manifestSha256: plan.source.d2Manifest.sha256,
    });
    // Every failing field is reported at once, so an operator sees the whole contract rather than the
    // first missing key. The validator owns the contract; this gate only reads its verdict.
    if (!validation.ok) fail(validation.problems.join('; '));
    return gateOk('independent-qualification', {
      record: record.path,
      reviewer: validation.values.reviewer,
      arms: validation.values.arms,
    });
  } catch (error) {
    // A supplied record that cannot be read or validated is a refusal, never a usage error: the gate
    // fails closed and the operator sees the reason instead of a stack trace.
    return gateFail('independent-qualification', error.message, reproduce, hint);
  }
}

/**
 * Gate 3: a signed budget approval for this exact plan.
 *
 * The approval names the plan id it approved and must cover every ceiling the plan can consume, so a
 * re-frozen manifest or a wider protocol invalidates the earlier approval instead of inheriting it.
 */
export function gateBudgetApproval({ root, path, plan, outDir, paths }) {
  const reproduce = reproduceCommand(paths, outDir);
  const budget = plan.budget;
  const required = 'token ceiling ' + budget.tokenCeilingTotal + ', tool call ceiling ' + budget.toolCallCeilingTotal
    + ', wall ceiling ' + budget.wallSecondsTotal + 's'
    + (budget.worstCaseUsd === null
      ? ''
      : ', USD ceiling between ' + budget.worstCaseUsd + ' and ' + MAX_BUDGET_USD + ' USD');
  const hint = 'obtain a signed budget approval (kind ' + BUDGET_APPROVAL_KIND + ', approved true, planId ' + plan.planId
    + ') covering ' + required + ' (node benchmarks/analysis/stage2-records.mjs --kind budget --plan <plan.json>)';
  if (path === undefined) {
    return gateFail('budget-approval', 'no budget approval record was supplied', reproduce, hint);
  }
  try {
    const record = readRecord(root, path, 'budget approval record');
    const validation = validateBudgetApproval(record.value, { plan });
    if (!validation.ok) fail(validation.problems.join('; '));
    return gateOk('budget-approval', {
      record: record.path,
      approvedBy: validation.values.approvedBy,
      limits: validation.values.limits,
    });
  } catch (error) {
    return gateFail('budget-approval', error.message, reproduce, hint);
  }
}

/** Shape of a code-injected provider is owned by the pilot adapter; reuse that contract instead of copying it. */
function normalizeProvider(raw) {
  try {
    return validateProvider(raw);
  } catch (error) {
    fail(error.message);
  }
  return null;
}

/**
 * Gate 4: the host-injected trusted provider.
 *
 * Nothing about a provider is read from JSON, an environment variable or a model name: the host must
 * supply a module exporting a provider object with an injected run function. A dry run only checks that
 * the module is present, because importing it could already cost money.
 *
 * The plan must also freeze which model and prices were approved. The D2 arm package pins arm bytes
 * only, so a plan without a frozen provider record is refused here instead of running an unpriced
 * model; that refusal is the gate doing its job, not a configuration detail to relax. Two independent
 * artifacts are required and neither implies the other: the freeze record is content-validated (fixed
 * provider and model, both unit prices written out as numbers) and the host must inject a provider
 * module whose model is that frozen model.
 */
export async function gateTrustedProvider({
  root, path, providerFreezePath, plan, dryRun, outDir, paths,
}) {
  const reproduce = reproduceCommand(paths, outDir, dryRun ? '--dry-run' : undefined);
  const freezeHint = 'freeze the provider, model and both unit prices in a ' + PROVIDER_FREEZE_KIND
    + ' record and rebuild the plan with --provider-freeze; a missing price is never inferred from a model name';
  if (providerFreezePath === undefined) {
    return gateFail('trusted-provider', 'no provider, model or price is frozen for this plan', reproduce, freezeHint);
  }
  let freeze;
  try {
    const record = readRecord(root, providerFreezePath, 'frozen provider record');
    const validation = validateProviderFreeze(record.value);
    if (!validation.ok) fail(validation.problems.join('; '));
    if (plan.protocol.provider.frozen !== true) {
      fail('the plan cites no frozen provider even though a freeze record was supplied; rebuild the plan with '
        + '--provider-freeze ' + record.path);
    }
    if (plan.protocol.provider.model !== validation.values.model) {
      fail('the plan freezes model ' + plan.protocol.provider.model + ' but the record freezes '
        + validation.values.model + '; rebuild the plan from this exact record');
    }
    freeze = { record: record.path, ...validation.values };
  } catch (error) {
    return gateFail('trusted-provider', error.message, reproduce, freezeHint);
  }
  const frozenModel = freeze.model;
  const hint = 'inject the trusted provider module from the host process; it must export a provider whose model is '
    + frozenModel + ' (the model named by the frozen provider record)';
  if (path === undefined) {
    return gateFail('trusted-provider', 'no host-injected provider module was supplied', reproduce, hint);
  }
  let file;
  try {
    file = workspaceFile(root, path, 'provider module');
  } catch (error) {
    return gateFail('trusted-provider', error.message, reproduce, hint);
  }
  if (dryRun) {
    return gateOk('trusted-provider', {
      module: file.display, loaded: false, model: null, providerFreeze: freeze.record,
    });
  }
  let namespace;
  try {
    namespace = await import(pathToFileURL(file.absolute).href);
  } catch (error) {
    return gateFail('trusted-provider', 'provider module ' + file.display + ' failed to load: ' + error.message, reproduce, hint);
  }
  const provider = normalizeProvider(namespace.provider ?? namespace.default);
  if (provider.model !== frozenModel) {
    return gateFail('trusted-provider', 'injected provider model ' + provider.model + ' is not the frozen model '
      + frozenModel + '; a paid run may never substitute an unpriced model', reproduce, hint);
  }
  return gateOk('trusted-provider', {
    module: file.display,
    loaded: true,
    model: provider.model,
    provider: provider.provider + '/' + provider.providerId,
    providerFreeze: freeze.record,
    private: { provider },
  });
}

/** Strip the non-serializable parts of a gate result before it becomes evidence. */
const serializeGates = (gates) => gates.map((gate) => ({
  gate: gate.gate,
  ok: gate.ok,
  reason: gate.reason,
  hint: gate.hint,
  reproduce: gate.reproduce,
  ...(gate.record === undefined ? {} : { record: gate.record }),
  ...(gate.reviewer === undefined ? {} : { reviewer: gate.reviewer }),
  ...(gate.module === undefined ? {} : { module: gate.module, loaded: gate.loaded ?? null, model: gate.model ?? null }),
  ...(gate.providerFreeze === undefined ? {} : { providerFreeze: gate.providerFreeze }),
  ...(gate.limits === undefined ? {} : { limits: gate.limits }),
}));

/**
 * Run one cell through the injected provider under the cell's frozen ceilings.
 *
 * The session exposes only the budget-gated request and tool paths, so a provider cannot spend past the
 * cell ceiling. Aggregate usage comes from the budget gate's validated receipts, never from the
 * provider's own claims.
 */
export async function executeStage2Cell({ cell, provider }) {
  const outcome = await runPilotBudgeted(cell.limits, (budget) => {
    const session = {
      provider: provider.provider,
      providerId: provider.providerId,
      model: provider.model,
      cell: cell.cellId,
      signal: budget.signal,
      request: (bounds, send) => budget.request(bounds, send),
      tool: (execute) => budget.tool(async (signal) => execute(signal)),
    };
    return provider.run(session, {
      cell: {
        cellId: cell.cellId,
        experiment: cell.experiment,
        arm: cell.arm,
        taskId: cell.taskId,
        repetition: cell.repetition,
      },
      limits: cell.limits,
      maxOutputTokens: provider.maxOutputTokens,
      toolCallCeiling: cell.limits.toolCallCeiling,
    });
  });
  return {
    cellId: cell.cellId,
    experiment: cell.experiment,
    arm: cell.arm,
    taskId: cell.taskId,
    repetition: cell.repetition,
    status: outcome.status,
    reason: outcome.reason ?? null,
    inputTokens: outcome.inputTokens ?? 0,
    outputTokens: outcome.outputTokens ?? 0,
    toolCalls: outcome.toolCalls ?? 0,
    wallMs: outcome.wallMs ?? 0,
  };
}

/** Execute every planned cell in the frozen randomised order, recording failures instead of hiding them. */
export async function executeStage2Plan({ plan, provider }) {
  const receipts = [];
  for (const cell of plan.cells) {
    try {
      receipts.push(await executeStage2Cell({ cell, provider }));
    } catch (error) {
      receipts.push({
        cellId: cell.cellId,
        experiment: cell.experiment,
        arm: cell.arm,
        taskId: cell.taskId,
        repetition: cell.repetition,
        status: 'error',
        reason: error.message,
        inputTokens: 0,
        outputTokens: 0,
        toolCalls: 0,
        wallMs: 0,
      });
    }
  }
  return receipts;
}

/** Claim an output directory for a real run so no later run can replace evidence already cited. */
export function claimOutputDir(outDir) {
  mkdirSync(outDir, { recursive: true });
  const claimPath = join(outDir, 'claim.json');
  try {
    writeFileSync(claimPath, json({ schemaVersion: RUN_SCHEMA_VERSION, kind: CLAIM_KIND }), { flag: 'wx' });
  } catch (error) {
    if (error.code === 'EEXIST') {
      throw new Stage2RunError('refusing to reuse an output directory that already holds Stage-2 evidence: ' + outDir);
    }
    throw error;
  }
  return claimPath;
}

function writeArtifact(root, outDir, name, value) {
  const path = join(outDir, name);
  writeFileSync(path, json(value));
  return posixFrom(root, path);
}

/**
 * Evaluate the four gates and, only when all of them pass, execute the plan.
 *
 * A dry run never imports the provider module and never executes a cell. It exits 0 when every gate is
 * satisfied (the run is ready), and 3 otherwise, so readiness is never inferred from a zero exit code
 * alone.
 */
export async function runStage2(options) {
  const root = options.root ?? repo;
  if (options.outDir === undefined) throw new Stage2RunError('--out <dir> is required');
  const outDir = resolve(root, options.outDir);
  const dryRun = options.dryRun === true;
  const paths = {
    root,
    proposalPath: options.proposalPath,
    manifestPath: options.manifestPath,
    qualificationPath: options.qualificationPath,
    approvalPath: options.approvalPath,
    providerModulePath: options.providerModulePath,
    providerFreezePath: options.providerFreezePath,
  };
  if (paths.manifestPath === undefined) throw new Stage2RunError('--manifest <arm-snapshot-manifest.json> is required');

  if (dryRun) {
    if (existsSync(join(outDir, 'claim.json'))) {
      throw new Stage2RunError('refusing to write a dry run into a directory that already holds Stage-2 evidence: ' + outDir);
    }
    mkdirSync(outDir, { recursive: true });
  } else {
    claimOutputDir(outDir);
  }

  const gates = [];
  const manifestGate = gateFrozenManifest({
    root,
    proposalPath: paths.proposalPath,
    manifestPath: paths.manifestPath,
    providerFreezePath: paths.providerFreezePath,
    outDir,
    paths,
  });
  gates.push(manifestGate);
  const plan = manifestGate.plan ?? null;
  if (plan === null) {
    for (const gate of GATES.slice(1)) {
      gates.push(gateFail(gate, 'not evaluated: the D2 freeze manifest did not verify',
        reproduceCommand(paths, outDir, dryRun ? '--dry-run' : undefined)));
    }
  } else {
    gates.push(gateIndependentQualification({ root, path: paths.qualificationPath, plan, outDir, paths }));
    gates.push(gateBudgetApproval({ root, path: paths.approvalPath, plan, outDir, paths }));
    gates.push(await gateTrustedProvider({
      root,
      path: paths.providerModulePath,
      providerFreezePath: paths.providerFreezePath,
      plan,
      dryRun,
      outDir,
      paths,
    }));
  }
  const ready = gates.every((gate) => gate.ok);
  const artifacts = [];
  if (plan !== null) artifacts.push(writeArtifact(root, outDir, 'plan.json', plan));

  if (dryRun) {
    artifacts.push(writeArtifact(root, outDir, 'dry-run.json', {
      schemaVersion: RUN_SCHEMA_VERSION,
      kind: DRY_RUN_KIND,
      planId: plan?.planId ?? null,
      ready,
      modelCalls: 0,
      providerLoaded: false,
      provider: {
        frozen: plan?.protocol.provider.frozen ?? null,
        model: plan?.protocol.provider.model ?? null,
      },
      gates: serializeGates(gates),
      blockers: gates.filter((gate) => !gate.ok).map((gate) => gate.gate + ': ' + gate.reason),
      notes: 'A dry run writes the plan and the refusal reasons. It imports no provider module and makes no model call.',
    }));
    return { exitCode: ready ? EXIT.ok : EXIT.refusal, ready, gates, plan, artifacts, receipts: null };
  }

  if (!ready) {
    artifacts.push(writeArtifact(root, outDir, 'refusal.json', {
      schemaVersion: RUN_SCHEMA_VERSION,
      kind: REFUSAL_KIND,
      planId: plan?.planId ?? null,
      ready: false,
      gates: serializeGates(gates),
      blockers: gates.filter((gate) => !gate.ok).map((gate) => gate.gate + ': ' + gate.reason),
    }));
    return { exitCode: EXIT.refusal, ready: false, gates, plan, artifacts, receipts: null };
  }

  const provider = gates.find((gate) => gate.gate === 'trusted-provider').private.provider;
  const receipts = await executeStage2Plan({ plan, provider });
  const failed = receipts.filter((receipt) => receipt.status !== 'completed');
  const totals = receipts.reduce((accumulated, receipt) => ({
    inputTokens: accumulated.inputTokens + receipt.inputTokens,
    outputTokens: accumulated.outputTokens + receipt.outputTokens,
    toolCalls: accumulated.toolCalls + receipt.toolCalls,
    wallMs: accumulated.wallMs + receipt.wallMs,
  }), { inputTokens: 0, outputTokens: 0, toolCalls: 0, wallMs: 0 });
  const summary = {
    schemaVersion: RUN_SCHEMA_VERSION,
    kind: SUMMARY_KIND,
    planId: plan.planId,
    dryRun: false,
    provider: { provider: provider.provider, providerId: provider.providerId, model: provider.model },
    cells: { total: receipts.length, completed: receipts.length - failed.length, failed: failed.map((receipt) => receipt.cellId) },
    totals,
    formal: false,
    label: 'not-formal',
    formalBlockers: [SKELETON_BLOCKER].concat(failed.length === 0 ? [] : [failed.length + ' of ' + receipts.length + ' cells did not complete']),
    gates: serializeGates(gates).map((gate) => ({ gate: gate.gate, ok: gate.ok })),
  };
  artifacts.push(writeArtifact(root, outDir, 'receipts.json', {
    schemaVersion: RUN_SCHEMA_VERSION,
    kind: 'stage2-run-receipts',
    planId: plan.planId,
    receipts,
  }));
  artifacts.push(writeArtifact(root, outDir, 'summary.json', summary));
  return {
    exitCode: failed.length === 0 ? EXIT.ok : EXIT.gate,
    ready: true,
    gates,
    plan,
    artifacts,
    receipts,
    summary,
  };
}

const CLI_USAGE = 'usage: node benchmarks/analysis/stage2-run.mjs --manifest <d2-manifest.json> '
  + '--qualification <record.json> --budget-approval <approval.json> --provider-module <module.mjs> '
  + '--out <dir> [--proposal <plan.json>] [--provider-freeze <provider.json>] [--dry-run]';

function parseCli(argv) {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: false,
      strict: true,
      options: {
        manifest: { type: 'string' },
        proposal: { type: 'string' },
        qualification: { type: 'string' },
        'budget-approval': { type: 'string' },
        'provider-module': { type: 'string' },
        'provider-freeze': { type: 'string' },
        out: { type: 'string' },
        'dry-run': { type: 'boolean', default: false },
      },
    });
  } catch (error) {
    throw new Stage2RunError(error.message);
  }
  if (parsed.values.out === undefined) throw new Stage2RunError('--out <dir> is required');
  return parsed.values;
}

/** Render the outcome as operator-facing lines. Every refusal prints its reason and its reproduce command. */
export function describeResult(result) {
  if (result.exitCode === EXIT.usage) return [];
  const lines = [];
  const ready = result.gates.filter((gate) => gate.ok).length;
  lines.push('stage2 run: ' + ready + '/' + result.gates.length + ' gates passed'
    + (result.ready ? '' : ' (refused)') + (result.receipts === null ? '' : ', ' + result.receipts.length + ' cells executed'));
  // Every gate is listed, passed or refused, so an operator reads the whole gate set instead of
  // inferring the missing ones from the count.
  for (const gate of result.gates) {
    if (gate.ok) {
      lines.push('passed ' + gate.gate);
      continue;
    }
    lines.push('refused ' + gate.gate + ': ' + gate.reason);
    if (gate.hint !== null && gate.hint !== undefined) lines.push('  fix: ' + gate.hint);
    if (gate.reproduce !== null && gate.reproduce !== undefined) lines.push('  reproduce: ' + gate.reproduce);
  }
  if (result.summary !== undefined && result.summary !== null) {
    lines.push('label: ' + result.summary.label + ' (' + result.summary.formalBlockers.join('; ') + ')');
  }
  if (result.artifacts.length > 0) lines.push('evidence: ' + result.artifacts.join(', '));
  return lines;
}

/**
 * CLI entry point.
 *
 * Exit codes: 0 every gate passed (and every executed cell completed), 1 an executed cell failed, 2 an
 * argument error, 3 a gate refusal. A refusal is never a model result.
 */
export async function main(argv, { root = repo } = {}) {
  let values;
  try {
    values = parseCli(argv);
  } catch (error) {
    return { exitCode: error.exitCode ?? EXIT.usage, lines: ['usage error: ' + error.message, CLI_USAGE] };
  }
  let result;
  try {
    result = await runStage2({
      root,
      outDir: values.out,
      proposalPath: values.proposal === undefined ? undefined : resolve(values.proposal),
      manifestPath: resolve(values.manifest),
      qualificationPath: values.qualification === undefined ? undefined : resolve(values.qualification),
      approvalPath: values['budget-approval'] === undefined ? undefined : resolve(values['budget-approval']),
      providerModulePath: values['provider-module'] === undefined ? undefined : resolve(values['provider-module']),
      providerFreezePath: values['provider-freeze'] === undefined ? undefined : resolve(values['provider-freeze']),
      dryRun: values['dry-run'],
    });
  } catch (error) {
    if (error instanceof Stage2RunError) return { exitCode: error.exitCode, lines: ['usage error: ' + error.message, CLI_USAGE] };
    return { exitCode: EXIT.gate, lines: ['stage2 run failed: ' + error.message] };
  }
  return { exitCode: result.exitCode, lines: describeResult(result), result };
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const outcome = await main(process.argv.slice(2));
  process.stdout.write(outcome.lines.join('\n') + '\n');
  process.exitCode = outcome.exitCode;
}
