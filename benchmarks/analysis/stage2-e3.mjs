#!/usr/bin/env node
// Stage-2 E3 (context-ablation) execution scaffolding: plan, prepare and accept.
//
// E3 is the mandatory ablation E vs E-no-context on the frozen ablation tasks (T06/T08/T13/T15), three
// repetitions per condition and task: 24 cells. This tool builds the mechanical scaffolding those cells
// need and nothing that spends money. No model, provider or paid endpoint is contacted anywhere below;
// the only processes it starts are local (unpack verification, a workspace entry probe, go build,
// Docker PostgreSQL, the frozen HTTP suites).
//
//   plan     Derives the E3 cells from the verified Stage-2 plan, which itself re-verifies the frozen
//            proposal, the sealed D2 arm snapshot and the task set. The 24 cells are ordered by the
//            frozen seed through the same sha256 order key the full plan uses, so the order is
//            reproducible on any machine. Uniqueness and completeness are re-derived here, independently
//            of the derivation that produced them, and the JSON is byte-identical for identical inputs.
//   prepare  Unpacks the base arm of the sealed snapshot into a directory OUTSIDE this repository,
//            re-verifies every archive entry against the manifest, and records the starting tree hash.
//            The treatment arm is unpacked unchanged. The context variant additionally has its OCF
//            entry point replaced by one that refuses the entry points the frozen pilot convention
//            disables (context, inspect, graph, impact, mcp) while still delegating check and scan; the
//            record publishes the difference hash between the frozen bytes and the ablated tree.
//   accept   Delegates to the frozen E2 acceptance runner (build, disposable PostgreSQL 17.12, migrate,
//            seed, serve, frozen public suite, frozen hidden evaluator), re-derives the verdict from the
//            delegated evidence and refuses when the two disagree. A task the frozen hidden evaluator
//            does not cover is reported not_covered, never pass.
//
// Path rule (two rules, because the two kinds of output are different risks):
//   - plan writes evidence JSON only: it may write inside .ocf/ or outside this repository, and any
//     other repository path is refused.
//   - prepare and accept create runnable trees and build outputs: every directory they write must
//     resolve outside this repository, because a workspace inside the tree it is measured against can
//     rewrite that tree.
//   Frozen inputs (the D2 manifest, its archives, the proposal and the task set) stay inside the
//   repository and are read-only.
//
// Determinism: plan and prepare records hold no timestamp, no absolute path and no platform-dependent
// ordering, so the same inputs hash to the same bytes. accept observes a live run, so it records when it
// ran and what it saw.
//
// Exit codes: 0 pass, 1 acceptance failure, 2 usage error, 3 refusal (unusable input, missing tool,
// refused run), 4 not covered (the frozen evidence cannot score the task).

import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

import { decideVerdict, runProcess } from './stage2-e1.mjs';
import {
  ACCEPTANCE_FILE as DELEGATED_ACCEPTANCE_FILE,
  acceptWorkspace as acceptE2Workspace,
  assertOutsideRepository,
  claimOutput,
  digestTree,
  readMaintenancePlan,
  readSealedSnapshot,
  resolveE2Task,
  snapshotArm,
  unpackArm,
  unpackLinkedModule,
} from './stage2-e2.mjs';
import {
  CONTEXT_VARIANT_SUFFIX,
  baseArmOf,
  discoverProposalPath,
  planExperiments,
  planStage2,
  readProposal,
} from './stage2-plan.mjs';

export const E3_SCHEMA_VERSION = '1.0';
export const PLAN_KIND = 'stage2-e3-plan';
export const PREPARE_KIND = 'stage2-e3-prepare';
export const ACCEPTANCE_KIND = 'stage2-e3-acceptance';
export const PLAN_FILE = 'e3-plan.json';
export const PREPARE_FILE = 'e3-prepare.json';
export const ACCEPTANCE_FILE = 'e3-acceptance.json';
export const EXPERIMENT_ID = 'E3';
export const EXPERIMENT_LABEL = 'context-ablation';
// 4 frozen ablation tasks x 3 repetitions x 2 arms. A plan that drifts from this is a different
// experiment, so the builder refuses instead of emitting a matrix nobody approved.
export const EXPECTED_CELL_COUNT = 24;
export const EXPECTED_TASK_IDS = Object.freeze(['T06', 'T08', 'T13', 'T15']);
export const EXPECTED_ARMS = Object.freeze(['E', 'E' + CONTEXT_VARIANT_SUFFIX]);
export const EXPECTED_REPETITIONS = 3;
// The frozen pilot convention (scripts/pilot-runner.mjs#promptFor) is the authority for what the
// ablation removes: check and scan stay available, the five context entry points do not.
export const ABLATION_CONVENTION = 'scripts/pilot-runner.mjs#promptFor';
export const CONTEXT_ENTRY_POINTS = Object.freeze(['context', 'inspect', 'graph', 'impact', 'mcp']);
export const ALLOWED_ENTRY_POINTS = Object.freeze(['check', 'scan']);
export const CONTEXT_ENTRY_FILE = 'tools/ocf.mjs';
export const SCRATCH_DIRECTORY = '.ocf';
export const SNAPSHOT_DIRECTORY = 'snapshot';
export const ZERO_COST = Object.freeze({ usd: 0, modelCalls: 0, providerCalls: 0 });
export const EXIT = Object.freeze({
  ok: 0, gate: 1, usage: 2, refusal: 3, notCovered: 4,
});

const repo = fileURLToPath(new URL('../../', import.meta.url));
const json = (value) => JSON.stringify(value, null, 2) + String.fromCharCode(10);
const sha256 = (content) => createHash('sha256').update(content).digest('hex');
const posixFrom = (root, path) => relative(root, path).split(sep).join('/');
const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const sorted = (values) => [...values].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));

export class E3Error extends Error {
  constructor(message, { exitCode = EXIT.gate, details = {} } = {}) {
    super(message);
    this.name = new.target.name;
    this.exitCode = exitCode;
    this.details = details;
  }
}

/** Bad arguments: nothing was attempted. */
export class UsageError extends E3Error {
  constructor(message) {
    super(message, { exitCode: EXIT.usage });
  }
}

/** Refused before any work: unusable input, missing dependency or a refused run. */
export class RefusalError extends E3Error {
  constructor(message, { details = {} } = {}) {
    super(message, { exitCode: EXIT.refusal, details });
  }
}

/** Work ran and failed. */
export class GateError extends E3Error {
  constructor(message, { details = {} } = {}) {
    super(message, { exitCode: EXIT.gate, details });
  }
}

export const exitCodeFor = (status) => {
  if (status === 'pass') return EXIT.ok;
  if (status === 'not_covered') return EXIT.notCovered;
  if (status === 'refused') return EXIT.refusal;
  return EXIT.gate;
};

/**
 * Re-class a delegated module's error into this module's error contract, keeping its message.
 *
 * The delegated modules keep their exit code and their reason; only the class changes, so a caller of
 * this module can catch one error type without losing which rule refused the input.
 */
function reclassify(error) {
  if (error instanceof E3Error) return error;
  const exitCode = typeof error?.exitCode === 'number' ? error.exitCode : EXIT.refusal;
  const message = error?.message ?? String(error);
  if (exitCode === EXIT.usage) return new UsageError(message);
  if (exitCode === EXIT.refusal) return new RefusalError(message);
  return new GateError(message);
}

/** Re-class a delegated error and say which input it belongs to. */
function translate(error, label) {
  const reclassified = reclassify(error);
  reclassified.message = label + ': ' + reclassified.message;
  return reclassified;
}

// ------------------------------------------------------------------- paths ----

function isInside(parent, child) {
  const leftover = relative(resolve(parent), resolve(child));
  if (leftover === '') return true;
  return !isAbsolute(leftover) && leftover !== '..' && !leftover.startsWith('..' + sep);
}

/**
 * Resolve a directory this tool may write a plan into.
 *
 * A plan is evidence JSON, so .ocf/ in this repository is a legal place for it and so is any directory
 * outside the repository. Any other repository path is refused: the plan must never be written into the
 * source tree it describes.
 */
export function assertPlanOut(target, { root = repo, label = 'plan --out' } = {}) {
  if (typeof target !== 'string' || target.trim() === '') throw new UsageError(label + ' requires a directory path');
  const resolvedTarget = resolve(root, target);
  if (!isInside(resolve(root), resolvedTarget)) return resolvedTarget;
  if (isInside(join(resolve(root), SCRATCH_DIRECTORY), resolvedTarget)) return resolvedTarget;
  throw new UsageError(label + ' must resolve inside ' + SCRATCH_DIRECTORY + '/ or outside this repository: '
    + resolvedTarget);
}

/**
 * Resolve a directory a prepared workspace may live in.
 *
 * Re-exported under this module's name so callers and tests read one rule: a workspace inside the
 * repository could rewrite the tree it is measured against, and a directory containing the repository
 * could do the same through a relative child path.
 */
export function assertWorkspaceOut(target, { root = repo, label = 'path' } = {}) {
  try {
    return assertOutsideRepository(target, { root, label });
  } catch (error) {
    throw reclassify(error);
  }
}

// -------------------------------------------------------------------- plan ----

/**
 * Re-derive the E3 matrix from the frozen experiment description and check it cell by cell.
 *
 * The derivation is deliberately independent of the expansion that produced the cells: every required
 * combination is rebuilt here from arms x tasks x repetitions, so a duplicated or missing cell cannot
 * hide behind a bug in the expansion it is supposed to validate.
 */
export function validateE3Cells(cells, experiment) {
  if (!Array.isArray(cells)) throw new GateError('E3 cells must be an array');
  const arms = experiment?.arms;
  const taskIds = experiment?.taskIds;
  const repetitions = experiment?.repetitions;
  if (!Array.isArray(arms) || arms.length !== EXPECTED_ARMS.length || sorted(arms).join(',') !== sorted(EXPECTED_ARMS).join(',')) {
    throw new GateError('the frozen proposal declares E3 arms ' + JSON.stringify(arms ?? null)
      + '; this builder implements ' + EXPECTED_ARMS.join(', '));
  }
  if (!Array.isArray(taskIds) || taskIds.length !== EXPECTED_TASK_IDS.length
    || sorted(taskIds).join(',') !== sorted(EXPECTED_TASK_IDS).join(',')) {
    throw new GateError('the frozen proposal declares E3 tasks ' + JSON.stringify(taskIds ?? null)
      + '; this builder implements ' + EXPECTED_TASK_IDS.join(', '));
  }
  if (repetitions !== EXPECTED_REPETITIONS) {
    throw new GateError('the frozen proposal declares ' + String(repetitions) + ' E3 repetition(s) per condition and task; '
      + 'this builder implements ' + EXPECTED_REPETITIONS);
  }
  const expected = new Map();
  for (const arm of arms) {
    for (const taskId of taskIds) {
      for (let repetition = 1; repetition <= repetitions; repetition += 1) {
        expected.set('stage2-' + EXPERIMENT_ID + '-' + arm + '-' + taskId + '-' + repetition, { arm, taskId, repetition });
      }
    }
  }
  const seen = new Set();
  const duplicates = [];
  for (const cell of cells) {
    const required = expected.get(cell?.cellId);
    if (required === undefined) throw new GateError('E3 plan holds a cell outside the frozen protocol: ' + String(cell?.cellId));
    if (cell.arm !== required.arm || cell.taskId !== required.taskId || cell.repetition !== required.repetition) {
      throw new GateError('E3 cell ' + cell.cellId + ' does not match its own combination');
    }
    if (seen.has(cell.cellId)) duplicates.push(cell.cellId);
    seen.add(cell.cellId);
  }
  const missing = [...expected.keys()].filter((cellId) => !seen.has(cellId));
  if (duplicates.length > 0) throw new GateError('E3 plan repeats ' + duplicates.length + ' cell(s): ' + duplicates.slice(0, 5).join(', '));
  if (missing.length > 0) throw new GateError('E3 plan is missing ' + missing.length + ' cell(s): ' + missing.slice(0, 5).join(', '));
  if (cells.length !== EXPECTED_CELL_COUNT) {
    throw new GateError('E3 plan holds ' + cells.length + ' cells but the frozen protocol requires ' + EXPECTED_CELL_COUNT);
  }
  const countBy = (key) => Object.fromEntries(sorted([...new Set(cells.map((cell) => cell[key]))])
    .map((value) => [value, cells.filter((cell) => cell[key] === value).length]));
  return {
    cellCount: cells.length,
    uniqueCellIds: true,
    duplicates: [],
    missing: [],
    complete: true,
    perArm: countBy('arm'),
    perTask: countBy('taskId'),
    perRepetition: countBy('repetition'),
    derivation: 'arms x tasks x repetitions, rebuilt independently of the expansion under test',
  };
}

/**
 * Build the E3 plan from frozen inputs.
 *
 * The Stage-2 plan builder owns the verification chain (sealed manifest self hash, every archive digest,
 * every archived entry, the task set bytes and the evaluator tree), so E3 cites that verified plan
 * instead of repeating the checks. Only the E3 cells are kept; nothing here is a forecast or a price.
 */
export function buildE3Plan({ root = repo, snapshotPath } = {}) {
  if (typeof snapshotPath !== 'string' || snapshotPath.trim() === '') {
    throw new UsageError('--snapshot requires a D2 arm-snapshot manifest path');
  }
  let built;
  try {
    built = planStage2({ root, manifestPath: snapshotPath });
  } catch (error) {
    throw translate(error, 'the frozen inputs did not verify');
  }
  const stage2 = built.plan;
  const experiment = stage2.experiments.find((entry) => entry.id === EXPERIMENT_ID);
  if (experiment === undefined) throw new RefusalError('the verified Stage-2 plan declares no ' + EXPERIMENT_ID + ' experiment');
  const cells = stage2.cells.filter((cell) => cell.experiment === EXPERIMENT_ID);
  const validation = validateE3Cells(cells, experiment);
  const arms = stage2.source.arms.filter((record) => experiment.arms.includes(record.arm));
  if (arms.length !== EXPECTED_ARMS.length) {
    throw new RefusalError('the verified Stage-2 plan cites ' + arms.length + ' E3 arm(s); '
      + EXPECTED_ARMS.length + ' are required');
  }
  const variant = arms.find((record) => baseArmOf(record.arm) !== null);
  if (variant === undefined) throw new RefusalError('the verified Stage-2 plan derives no context variant arm for E3');
  const body = {
    schemaVersion: E3_SCHEMA_VERSION,
    kind: PLAN_KIND,
    seed: stage2.seed,
    randomization: stage2.protocol.randomization,
    experiment: {
      id: experiment.id,
      label: experiment.label,
      description: experiment.description,
      arms: experiment.arms.slice(),
      taskIds: experiment.taskIds.slice(),
      repetitions: experiment.repetitions,
      limits: experiment.limits,
      limitsSource: experiment.limitsSource,
    },
    ablation: {
      controlArm: variant.baseArm,
      treatmentArm: variant.arm,
      derivation: 'the context variant is the control arm with its OCF context entry points disabled, so it ships no archive of its own',
      disabledEntryPoints: CONTEXT_ENTRY_POINTS.slice(),
      allowedEntryPoints: ALLOWED_ENTRY_POINTS.slice(),
      convention: ABLATION_CONVENTION,
    },
    source: {
      proposal: stage2.source.proposal,
      d2Manifest: stage2.source.d2Manifest,
      taskSet: stage2.source.taskSet,
      evaluator: stage2.source.evaluator,
      arms,
      linkedModules: stage2.source.linkedModules,
      verification: stage2.source.verification,
      stage2PlanId: stage2.planId,
    },
    cells,
    validation,
    cost: { ...ZERO_COST },
    notes: 'Cell order is the execution order and follows the frozen seed through the sha256 order key the '
      + 'Stage-2 plan uses. Preparing a cell contacts no provider; accepting one runs local tools only.',
  };
  const text = json({ ...body, planId: sha256(JSON.stringify(body)) });
  return { plan: JSON.parse(text), text, planId: JSON.parse(text).planId };
}

/**
 * Write the plan, refusing to replace different bytes.
 *
 * Rewriting an identical plan is idempotent, which is what determinism should look like; replacing a
 * different plan would silently invalidate whatever cited it.
 */
export function writePlan(root, outDir, text) {
  mkdirSync(outDir, { recursive: true });
  const path = join(outDir, PLAN_FILE);
  if (existsSync(path)) {
    const existing = readFileSync(path, 'utf8');
    if (existing !== text) {
      throw new RefusalError('refusing to overwrite ' + posixFrom(root, path) + ' with a different E3 plan');
    }
    return { path, display: posixFrom(root, path), written: false };
  }
  writeFileSync(path, text, { flag: 'wx' });
  return { path, display: posixFrom(root, path), written: true };
}

/** Resolve one planned cell; anything outside the verified 24 is refused instead of prepared. */
export function resolveE3Cell(cellId, plan) {
  if (typeof cellId !== 'string' || cellId.trim() === '') throw new UsageError('--cell requires a planned cell id');
  const cells = Array.isArray(plan?.cells) ? plan.cells : [];
  const cell = cells.find((candidate) => candidate.cellId === cellId);
  if (cell === undefined) {
    throw new UsageError('--cell must be one of the ' + cells.length + ' planned E3 cells (for example '
      + (cells[0]?.cellId ?? '<cell>') + '), got ' + JSON.stringify(cellId));
  }
  return cell;
}

// --------------------------------------------------------------- ablation ----

/**
 * The context-ablation policy of one arm.
 *
 * The treatment arm keeps every byte of the frozen archive. A context variant is the same arm with the
 * context entry points the frozen pilot convention disables, and the policy states exactly which those
 * are so the record and the generated entry point cannot drift apart.
 */
export function contextAblation(arm, { arms = EXPECTED_ARMS } = {}) {
  if (typeof arm !== 'string' || !arms.includes(arm)) {
    throw new UsageError('--arm must be one of the frozen E3 arms (' + arms.join(', ') + '), got '
      + JSON.stringify(arm ?? null));
  }
  const baseArm = baseArmOf(arm);
  if (baseArm === null) {
    return {
      applied: false,
      arm,
      baseArm,
      context: 'enabled',
      disabledEntryPoints: [],
      allowedEntryPoints: [],
      entryFile: null,
      convention: ABLATION_CONVENTION,
    };
  }
  return {
    applied: true,
    arm,
    baseArm,
    context: 'disabled',
    disabledEntryPoints: CONTEXT_ENTRY_POINTS.slice(),
    allowedEntryPoints: ALLOWED_ENTRY_POINTS.slice(),
    entryFile: CONTEXT_ENTRY_FILE,
    convention: ABLATION_CONVENTION,
  };
}

/**
 * Source of the workspace OCF entry point for an ablated arm.
 *
 * The bytes are a pure function of the policy: no path, no timestamp and no host name, so two prepares
 * of the same arm produce the same file and therefore the same tree hash. Disabled entry points exit 1;
 * an allowed entry point delegates to the CLI named by OCF_CLI and exits 2 when none is configured, so
 * the ablation never pretends a tool ran.
 */
export function ablationEntrySource(policy) {
  const list = (values) => '[' + values.map((value) => JSON.stringify(value)).join(', ') + ']';
  return [
    '#!/usr/bin/env node',
    '// Generated by benchmarks/analysis/stage2-e3.mjs. Do not edit: the prepare record pins these bytes.',
    '// Condition: ' + policy.arm + ' (context ' + policy.context + ').',
    '// The frozen pilot convention (' + ABLATION_CONVENTION + ') allows ' + policy.allowedEntryPoints.join('/')
      + ' and forbids ' + policy.disabledEntryPoints.join('/') + '; this entry point enforces it.',
    'const DISABLED = ' + list(policy.disabledEntryPoints) + ';',
    'const ALLOWED = ' + list(policy.allowedEntryPoints) + ';',
    'const command = process.argv[2];',
    'if (DISABLED.includes(command)) {',
    '  process.stderr.write("ocf: " + command + " is disabled in this context-ablation workspace (allowed: "',
    '    + ALLOWED.join(", ") + ")\\n");',
    '  process.exit(1);',
    '}',
    'const cli = process.env.OCF_CLI;',
    'if (typeof cli !== "string" || cli === "") {',
    '  process.stderr.write("ocf: set OCF_CLI to the framework CLI to run " + (command ?? "") + "\\n");',
    '  process.exit(2);',
    '}',
    'const { spawnSync } = await import("node:child_process");',
    'const result = spawnSync(process.execPath, [cli, ...process.argv.slice(2)], { stdio: "inherit" });',
    'process.exit(typeof result.status === "number" ? result.status : 1);',
    '',
  ].join(String.fromCharCode(10));
}

/**
 * Apply the ablation to an unpacked arm: replace the workspace OCF entry point.
 *
 * A workspace that already ships an entry point is a different starting point, so the file is removed
 * first and the removal is recorded; the replacement then refuses the disabled entry points. Nothing
 * else in the tree is touched, which keeps the difference hash equal to the manipulated variable.
 */
export function applyContextAblation(armRoot, policy) {
  if (policy.applied !== true) return { written: [], removed: [] };
  const target = join(armRoot, ...CONTEXT_ENTRY_FILE.split('/'));
  const removed = [];
  const existing = lstatSync(target, { throwIfNoEntry: false });
  if (existing !== undefined) {
    if (existing.isSymbolicLink() || !existing.isFile()) {
      throw new RefusalError('the workspace OCF entry is not a regular file: ' + CONTEXT_ENTRY_FILE);
    }
    rmSync(target);
    removed.push(CONTEXT_ENTRY_FILE);
  }
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, ablationEntrySource(policy), { flag: 'wx' });
  return { written: [CONTEXT_ENTRY_FILE], removed };
}

/**
 * Prove the ablation behaves as recorded, not merely that a file was written.
 *
 * Each disabled entry point must exit 1 without reaching any CLI, and an allowed entry point must
 * demand OCF_CLI instead of silently succeeding. Both observations are local process exits; no network
 * and no model is involved.
 */
export async function verifyContextAblation(armRoot, policy) {
  if (policy.applied !== true) return null;
  const entry = join(armRoot, ...CONTEXT_ENTRY_FILE.split('/'));
  if (!existsSync(entry)) throw new RefusalError('the ablated workspace has no OCF entry point: ' + CONTEXT_ENTRY_FILE);
  const env = { ...process.env, OCF_CLI: '' };
  const refused = [];
  for (const command of policy.disabledEntryPoints) {
    const result = await runProcess(process.execPath, [entry, command], { cwd: armRoot, env, timeoutMs: 15000 });
    if (result.code !== 1) {
      throw new RefusalError('the ablated entry point did not refuse ' + command + ' (exit '
        + String(result.code) + ', timed out: ' + String(result.timedOut) + ')');
    }
    refused.push(command);
  }
  const allowed = policy.allowedEntryPoints[0];
  const delegated = await runProcess(process.execPath, [entry, allowed], { cwd: armRoot, env, timeoutMs: 15000 });
  if (delegated.code !== 2) {
    throw new RefusalError('the ablated entry point did not require OCF_CLI for the allowed command ' + allowed
      + ' (exit ' + String(delegated.code) + ')');
  }
  return { refused, allowedRequiresCli: true, entrySha256: sha256(readFileSync(entry)) };
}

/**
 * Difference between two digests of the same tree.
 *
 * The hash covers sorted (path, change, baseline sha256, workspace sha256) lines, so it changes when a
 * file is added, removed or edited and stays stable across platforms and runs. An untouched tree hashes
 * the empty string, which is a value a reader can recognise rather than a null that hides a mistake.
 */
export function diffTrees(baseline, workspace) {
  const before = new Map((baseline?.files ?? []).map((file) => [file.path, file]));
  const after = new Map((workspace?.files ?? []).map((file) => [file.path, file]));
  const entries = [];
  for (const path of sorted(new Set([...before.keys(), ...after.keys()]))) {
    const left = before.get(path);
    const right = after.get(path);
    if (left !== undefined && right !== undefined && left.sha256 === right.sha256 && left.bytes === right.bytes) continue;
    entries.push({
      path,
      change: left === undefined ? 'added' : right === undefined ? 'removed' : 'modified',
      baselineSha256: left?.sha256 ?? null,
      workspaceSha256: right?.sha256 ?? null,
    });
  }
  const lines = entries.map((entry) => [
    entry.path, entry.change, entry.baselineSha256 ?? '-', entry.workspaceSha256 ?? '-',
  ].join(String.fromCharCode(0)) + String.fromCharCode(10));
  return {
    differs: entries.length > 0,
    hash: sha256(lines.join('')),
    entryCount: entries.length,
    entries,
    basis: 'sha256 over sorted (path, change, baseline sha256, workspace sha256) lines',
  };
}

// ----------------------------------------------------------------- prepare ----

/**
 * Prepare one E3 cell: unpack its base arm outside the repository and apply the ablation it names.
 *
 * Verification happens before anything is created: the plan (and therefore the sealed manifest, the
 * archives and the task set) must verify, and the cell must be one of the planned 24. The unpacked tree
 * is then checked entry by entry against the manifest, so the recorded baseline is byte-level evidence
 * rather than a claim. A failure removes the output directory, so no half-prepared workspace survives.
 */
export async function prepareCell({ cell: cellId, snapshot, out, root = repo } = {}) {
  // A missing cell id is an argument error, so it is refused before the frozen inputs are read.
  if (typeof cellId !== 'string' || cellId.trim() === '') throw new UsageError('--cell requires a planned cell id');
  const resolvedOut = assertWorkspaceOut(out, { root, label: 'prepare --out' });
  const built = buildE3Plan({ root, snapshotPath: snapshot });
  const cell = resolveE3Cell(cellId, built.plan);
  const policy = contextAblation(cell.arm, { arms: built.plan.experiment.arms });
  let sealed;
  try {
    sealed = readSealedSnapshot(snapshot, { root });
  } catch (error) {
    throw translate(error, 'the sealed snapshot did not verify');
  }
  const baseArm = policy.baseArm ?? cell.arm;
  let entry;
  try {
    entry = snapshotArm(sealed, baseArm);
  } catch (error) {
    throw translate(error, 'the sealed snapshot pins no base arm for ' + cell.arm);
  }
  let taskRecord;
  try {
    taskRecord = resolveE2Task(cell.taskId, readMaintenancePlan({ root }));
  } catch (error) {
    throw translate(error, 'the frozen task set did not verify');
  }
  claimOutput(resolvedOut, 'prepare --out');
  try {
    const unpackRoot = join(resolvedOut, SNAPSHOT_DIRECTORY);
    await unpackArm(entry, unpackRoot);
    // The arm builds against workspace modules through relative replace directives, so every sealed
    // linked module is unpacked at its repository-relative path before the tree is digested.
    const linkedModules = [];
    for (const moduleId of sorted([...sealed.modules.keys()])) {
      const moduleEntry = sealed.modules.get(moduleId);
      const verified = await unpackLinkedModule(moduleEntry, unpackRoot);
      linkedModules.push({
        module: moduleId,
        root: moduleEntry.record.root,
        archive: {
          path: moduleEntry.archive.path,
          sha256: moduleEntry.archive.sha256,
          bytes: moduleEntry.archive.bytes,
        },
        verified: { files: verified.files, bytes: verified.bytes },
      });
    }
    const armRoot = join(unpackRoot, ...entry.record.root.split('/'));
    if (!existsSync(armRoot)) throw new RefusalError('the unpacked snapshot holds no ' + entry.record.root);
    const baseline = digestTree(armRoot);
    const changes = applyContextAblation(armRoot, policy);
    const verified = await verifyContextAblation(armRoot, policy);
    const workspace = digestTree(armRoot);
    const difference = diffTrees(baseline, workspace);
    if (policy.applied === true && difference.differs !== true) {
      throw new RefusalError('the context ablation changed no byte of ' + cell.arm + '; the arm would measure the control condition');
    }
    if (policy.applied !== true && difference.differs !== false) {
      throw new RefusalError('the control arm ' + cell.arm + ' does not match the frozen bytes it was unpacked from');
    }
    const record = {
      schemaVersion: E3_SCHEMA_VERSION,
      kind: PREPARE_KIND,
      status: policy.applied ? 'ablated' : 'prepared',
      experiment: {
        id: built.plan.experiment.id,
        label: built.plan.experiment.label,
        arms: built.plan.experiment.arms.slice(),
        taskIds: built.plan.experiment.taskIds.slice(),
        repetitions: built.plan.experiment.repetitions,
        limits: built.plan.experiment.limits,
      },
      plan: {
        planId: built.planId,
        sha256: sha256(built.text),
        cellCount: built.plan.validation.cellCount,
        seed: built.plan.seed,
      },
      cell: {
        cellId: cell.cellId,
        arm: cell.arm,
        taskId: cell.taskId,
        repetition: cell.repetition,
      },
      task: taskRecord,
      snapshot: {
        path: sealed.path,
        sha256: sealed.sha256,
        kind: sealed.kind,
        schemaVersion: sealed.schemaVersion,
        sourceCommit: sealed.sourceCommit,
        sourceRef: sealed.sourceRef,
      },
      archive: {
        path: entry.archive.path,
        sha256: entry.archive.sha256,
        bytes: entry.archive.bytes,
        root: entry.record.root,
      },
      derivation: policy.applied
        ? { source: 'context-variant', baseArm, context: 'disabled', archiveOwner: baseArm }
        : { source: 'arm-snapshot', baseArm: null, context: 'enabled', archiveOwner: cell.arm },
      linkedModules,
      ablation: {
        applied: policy.applied,
        context: policy.context,
        convention: policy.convention,
        disabledEntryPoints: policy.disabledEntryPoints,
        allowedEntryPoints: policy.allowedEntryPoints,
        entryFile: policy.entryFile,
        written: changes.written,
        removed: changes.removed,
        verified,
      },
      baseline: {
        directory: posixFrom(resolvedOut, armRoot),
        treeHash: baseline.treeHash,
        fileCount: baseline.fileCount,
        totalBytes: baseline.totalBytes,
        hashExcluded: baseline.excluded,
        files: baseline.files,
      },
      workspace: {
        directory: posixFrom(resolvedOut, armRoot),
        treeHash: workspace.treeHash,
        fileCount: workspace.fileCount,
        totalBytes: workspace.totalBytes,
        hashExcluded: workspace.excluded,
        files: workspace.files,
      },
      difference,
      frozenBytesPreserved: difference.differs === false,
      cost: { ...ZERO_COST },
    };
    const preparePath = join(resolvedOut, PREPARE_FILE);
    writeFileSync(preparePath, json(record), { flag: 'wx' });
    return {
      record, preparePath, armRoot, exitCode: EXIT.ok,
    };
  } catch (error) {
    rmSync(resolvedOut, { recursive: true, force: true });
    throw error instanceof E3Error ? error : translate(error, 'prepare failed');
  }
}

// ------------------------------------------------------------------ accept ----

/**
 * The E3 verdict of a delegated acceptance record.
 *
 * A delegated refusal or a delegated pre-evidence failure is propagated as what it is: re-deriving a
 * verdict from evidence that was never produced would turn "no build" into "not covered". Otherwise the
 * verdict is recomputed from the delegated public and hidden evidence and compared with the delegated
 * status, so a disagreement is a refusal instead of a quietly copied label.
 */
export function e3Verdict({ delegated, task }) {
  if (!isPlainObject(delegated)) throw new GateError('the delegated acceptance record is not a JSON object');
  const status = delegated.status;
  if (!['pass', 'fail', 'not_covered', 'refused'].includes(status)) {
    throw new GateError('the delegated acceptance record has an unknown status: ' + JSON.stringify(status ?? null));
  }
  if (status === 'refused') {
    return { status, reason: delegated.reason ?? null, uncovered: [], source: 'delegated refusal' };
  }
  if (delegated.failure !== null && delegated.failure !== undefined) {
    return {
      status: 'fail',
      reason: delegated.failure.message ?? delegated.reason ?? null,
      uncovered: [],
      source: 'delegated failure before acceptance evidence',
    };
  }
  const recomputed = decideVerdict({ public: delegated.public, hidden: delegated.hidden, task });
  if (recomputed.status !== status) {
    throw new RefusalError('the delegated acceptance record reports ' + status + ' but the frozen verdict rules derive '
      + recomputed.status + ' (' + (recomputed.reason ?? 'no reason given') + ')');
  }
  return { ...recomputed, source: 'recomputed from the delegated public and hidden evidence' };
}

/** Compact view of the delegated evidence: the detail stays in the delegated record, which is cited. */
function summarizeDelegated(delegated) {
  const counts = (value) => (isPlainObject(value?.counts)
    ? { checks: value.counts.checks ?? null, passed: value.counts.passed ?? null, failed: value.counts.failed ?? null }
    : null);
  return {
    public: isPlainObject(delegated.public)
      ? {
        status: delegated.public.status ?? null,
        counts: counts(delegated.public),
        uncoveredGroups: delegated.public.uncoveredGroups ?? [],
      }
      : null,
    hidden: isPlainObject(delegated.hidden)
      ? {
        covered: delegated.hidden.covered ?? null,
        status: delegated.hidden.status ?? null,
        reason: delegated.hidden.reason ?? null,
        counts: counts(delegated.hidden),
      }
      : null,
    build: delegated.build?.status ?? null,
    database: delegated.database === null || delegated.database === undefined ? null : 'postgresql',
    serve: delegated.serve?.status ?? null,
    environment: delegated.environment ?? null,
  };
}

/**
 * Assemble the E3 acceptance record.
 *
 * Pure, so the record shape, the verdict and the zero-cost fields are testable without Docker or a
 * model, and so every field of e3-acceptance.json has exactly one producer.
 */
export function composeAcceptance({
  experiment, cell, arm, task, proposal, workspace, delegated, delegatedSha256,
  verdict, startedAt, endedAt,
}) {
  const evidence = summarizeDelegated(delegated);
  return {
    schemaVersion: E3_SCHEMA_VERSION,
    kind: ACCEPTANCE_KIND,
    status: verdict.status,
    reason: verdict.reason,
    uncovered: verdict.uncovered,
    verdictSource: verdict.source,
    // Structured evidence for a human reviewer, never a formal sign-off.
    formal: false,
    independentReview: 'not_performed',
    experiment,
    cell: cell ?? null,
    arm: arm ?? null,
    task,
    proposal,
    workspace: workspace ?? null,
    acceptance: {
      tool: 'benchmarks/analysis/stage2-e2.mjs',
      record: DELEGATED_ACCEPTANCE_FILE,
      sha256: delegatedSha256,
      status: delegated.status,
      reason: delegated.reason ?? null,
    },
    evidence,
    notes: 'E3 applies no fault injection, so the delegated runner was asked for no fault observation. '
      + 'This record cites the delegated acceptance rather than restating its evidence.',
    cost: { ...ZERO_COST },
    startedAt: startedAt ?? null,
    endedAt: endedAt ?? null,
  };
}

/**
 * Accept one prepared E3 workspace against the frozen suites.
 *
 * The delegated runner owns the build, the disposable PostgreSQL instance, the migrations, the server and
 * both frozen suites, so E3 cannot drift from E2 in how a cell is scored. This wrapper owns the E3
 * identity, the verdict cross-check and the record. Every path is checked before a tool is probed, and a
 * missing dependency refuses (exit 3) instead of producing a partial result.
 */
export async function acceptWorkspace(options = {}) {
  const root = options.root ?? repo;
  const out = assertWorkspaceOut(options.out, { root, label: 'accept --out' });
  const workspaceDir = assertWorkspaceOut(options.workspace, { root, label: 'accept --workspace' });
  if (typeof options.task !== 'string' || options.task.trim() === '') throw new UsageError('--task requires a frozen E3 task id');
  const proposalPath = discoverProposalPath(root);
  const proposal = readProposal(proposalPath, { root });
  const experiment = planExperiments(proposal.value).find((entry) => entry.id === EXPERIMENT_ID);
  if (experiment === undefined) throw new RefusalError('the frozen proposal declares no ' + EXPERIMENT_ID + ' experiment');
  const taskId = options.task;
  if (typeof taskId !== 'string' || !experiment.taskIds.includes(taskId)) {
    throw new UsageError('--task must be one of the frozen E3 tasks (' + experiment.taskIds.join(', ') + '), got '
      + JSON.stringify(taskId ?? null));
  }
  const arm = options.arm === undefined ? null : options.arm;
  if (arm !== null && !experiment.arms.includes(arm)) {
    throw new UsageError('--arm must be one of the frozen E3 arms (' + experiment.arms.join(', ') + '), got '
      + JSON.stringify(arm));
  }
  let cell = null;
  if (options.cell !== undefined) {
    const plan = buildE3Plan({ root, snapshotPath: options.snapshot });
    cell = resolveE3Cell(options.cell, plan.plan);
    if (cell.taskId !== taskId) {
      throw new UsageError('--cell ' + cell.cellId + ' is task ' + cell.taskId + ', not ' + taskId);
    }
    if (arm !== null && cell.arm !== arm) {
      throw new UsageError('--cell ' + cell.cellId + ' is arm ' + cell.arm + ', not ' + arm);
    }
  }
  let taskRecord;
  try {
    taskRecord = resolveE2Task(taskId, readMaintenancePlan({ root }));
  } catch (error) {
    throw translate(error, 'the frozen task set did not verify');
  }
  const startedAt = new Date().toISOString();
  let delegated;
  let delegatedPath;
  try {
    const result = await acceptE2Workspace({
      root,
      workspace: workspaceDir,
      task: taskId,
      out,
      // E3 arms are not fault-injected: asking for the E2 fault observation would report a defect that
      // was never introduced, so the catalog is empty and the observation is null.
      catalog: {},
      toolchain: options.toolchain,
      suite: options.suite,
      hiddenEvaluator: options.hiddenEvaluator,
      image: options.image,
      buildTimeoutMs: options.buildTimeoutMs,
      readyTimeoutMs: options.readyTimeoutMs,
      requestTimeoutMs: options.requestTimeoutMs,
    });
    delegated = result.record;
    delegatedPath = result.acceptancePath;
  } catch (error) {
    throw translate(error, 'accept failed before any acceptance evidence was produced');
  }
  const delegatedText = readFileSync(delegatedPath, 'utf8');
  const verdict = e3Verdict({ delegated, task: taskRecord });
  let digest;
  try {
    digest = digestTree(workspaceDir);
  } catch (error) {
    throw translate(error, 'the accepted workspace could not be digested');
  }
  const record = composeAcceptance({
    experiment: {
      id: experiment.id,
      label: experiment.label,
      arms: experiment.arms.slice(),
      taskIds: experiment.taskIds.slice(),
      repetitions: experiment.repetitions,
      limits: experiment.limits,
    },
    cell: cell === null ? null : { cellId: cell.cellId, arm: cell.arm, taskId: cell.taskId, repetition: cell.repetition },
    arm,
    task: taskRecord,
    proposal: { path: proposal.path, sha256: proposal.sha256 },
    workspace: {
      treeHashBefore: delegated.workspace?.treeHash ?? null,
      treeHashAfter: digest.treeHash,
      fileCount: digest.fileCount,
      totalBytes: digest.totalBytes,
      hashExcluded: digest.excluded,
      unchanged: delegated.workspace?.treeHash === digest.treeHash,
    },
    delegated,
    delegatedSha256: sha256(delegatedText),
    verdict,
    startedAt,
    endedAt: new Date().toISOString(),
  });
  const acceptancePath = join(out, ACCEPTANCE_FILE);
  writeFileSync(acceptancePath, json(record), { flag: 'wx' });
  return {
    record, acceptancePath, delegatedPath, exitCode: exitCodeFor(record.status),
  };
}

// --------------------------------------------------------------------- cli ----

export const USAGE = [
  'usage:',
  '  node benchmarks/analysis/stage2-e3.mjs plan --snapshot <manifest.json> --out <dir> [--json]',
  '  node benchmarks/analysis/stage2-e3.mjs prepare --cell <cellId> --snapshot <manifest.json> --out <dir> [--json]',
  '  node benchmarks/analysis/stage2-e3.mjs accept --workspace <dir> --task <T06|T08|T13|T15> --out <dir>',
  '        [--arm <E|E-no-context>] [--cell <cellId> --snapshot <manifest.json>] [--json]',
  '',
  'plan may write inside .ocf/ or outside this repository; prepare and accept must write outside it.',
  'No subcommand contacts a model, a provider or a paid endpoint.',
].join(String.fromCharCode(10));

const COMMANDS = Object.freeze({
  plan: ['snapshot', 'out'],
  prepare: ['cell', 'snapshot', 'out'],
  accept: ['workspace', 'task', 'out', 'arm', 'cell', 'snapshot', 'docker-image'],
});

export function parseCli(argv) {
  const [command, ...rest] = argv;
  if (command === undefined) throw new UsageError('a subcommand is required: plan, prepare or accept');
  const allowed = COMMANDS[command];
  if (allowed === undefined) throw new UsageError('unknown subcommand ' + JSON.stringify(command) + ': expected plan, prepare or accept');
  const options = Object.fromEntries(allowed.map((key) => [key, { type: 'string' }]));
  options.json = { type: 'boolean', default: false };
  let parsed;
  try {
    parsed = parseArgs({ args: rest, allowPositionals: false, strict: true, options });
  } catch (error) {
    throw new UsageError(error.message);
  }
  if (parsed.values.out === undefined) throw new UsageError(command + ' requires --out <dir>');
  return { command, values: parsed.values };
}

/** Render the outcome as operator-facing lines. */
export function describeResult(command, result) {
  const lines = [];
  if (command === 'plan') {
    const { plan } = result;
    lines.push('stage2 E3 plan: ' + plan.validation.cellCount + ' cells ('
      + plan.experiment.arms.join(' vs ') + ' x ' + plan.experiment.taskIds.join('/') + ' x '
      + plan.experiment.repetitions + ' reps)');
    lines.push('order: seed ' + plan.seed + ' via ' + plan.randomization.salt + ' (' + plan.randomization.method + ')');
    lines.push('plan id: ' + plan.planId);
    lines.push((result.written ? 'plan written: ' : 'plan already identical: ') + result.display);
  } else if (command === 'prepare') {
    const { record } = result;
    lines.push('prepared ' + record.cell.cellId + ' (' + record.status + ')');
    lines.push('baseline tree: ' + record.baseline.treeHash);
    lines.push('workspace tree: ' + record.workspace.treeHash);
    lines.push('difference: ' + record.difference.hash + ' (' + record.difference.entryCount + ' file(s) changed)');
    if (record.ablation.verified !== null) {
      lines.push('refused entry points: ' + record.ablation.verified.refused.join(', '));
    }
    lines.push('record: ' + result.preparePath);
  } else {
    const { record } = result;
    lines.push('accept ' + record.task.id + ' (' + record.status + ')' + (record.reason === null ? '' : ': ' + record.reason));
    if (record.evidence.hidden !== null && record.evidence.hidden.covered === false) {
      lines.push('hidden: not covered — ' + String(record.evidence.hidden.reason));
    }
    lines.push('verdict: ' + record.verdictSource);
    lines.push('cost: ' + record.cost.modelCalls + ' model call(s), ' + record.cost.usd + ' USD');
    lines.push('record: ' + result.acceptancePath);
  }
  return lines;
}

/**
 * CLI entry point.
 *
 * Exit codes: 0 success, 1 an acceptance failure, 2 an argument error, 3 a refusal, 4 not covered. A
 * refusal is never a model result and never a partial acceptance.
 */
export async function main(argv, { root = repo } = {}) {
  let command;
  let values;
  try {
    ({ command, values } = parseCli(argv));
  } catch (error) {
    return { exitCode: error.exitCode ?? EXIT.usage, lines: ['usage error: ' + error.message, USAGE] };
  }
  try {
    if (command === 'plan') {
      const outDir = assertPlanOut(values.out, { root, label: 'plan --out' });
      const built = buildE3Plan({ root, snapshotPath: values.snapshot });
      const written = writePlan(root, outDir, built.text);
      const result = {
        exitCode: EXIT.ok, plan: built.plan, written: written.written, display: written.display, path: written.path,
      };
      const lines = describeResult(command, result);
      if (values.json) lines.push(built.text.trimEnd());
      return { ...result, lines };
    }
    if (command === 'prepare') {
      const result = await prepareCell({
        cell: values.cell, snapshot: values.snapshot, out: values.out, root,
      });
      const lines = describeResult(command, result);
      if (values.json) lines.push(json(result.record).trimEnd());
      return { ...result, lines };
    }
    const result = await acceptWorkspace({
      root,
      workspace: values.workspace,
      task: values.task,
      out: values.out,
      arm: values.arm,
      cell: values.cell,
      snapshot: values.snapshot,
      image: values['docker-image'],
    });
    const lines = describeResult(command, result);
    if (values.json) lines.push(json(result.record).trimEnd());
    return { ...result, lines };
  } catch (error) {
    const exitCode = error instanceof E3Error ? error.exitCode : EXIT.gate;
    const lines = [command + ' failed: ' + (error?.message ?? String(error))];
    if (exitCode === EXIT.usage) lines.push(USAGE);
    return { exitCode, lines };
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const outcome = await main(process.argv.slice(2));
  process.stdout.write(outcome.lines.join(String.fromCharCode(10)) + String.fromCharCode(10));
  process.exitCode = outcome.exitCode;
}
