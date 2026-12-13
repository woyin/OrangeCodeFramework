#!/usr/bin/env node
// Deterministic D3 Stage-2 plan builder.
//
// The plan is a pure function of frozen inputs: the proposal, the D2 arm-snapshot package that
// benchmarks/evaluator/freeze.mjs seals (kind "ocf-cms-arm-snapshot"), the task set frozen beside the
// proposal and, optionally, a frozen provider record that names the model and its prices. The package
// is validated against its own owner rather than a copy of the schema here, and every digest it
// declares is recomputed from repository bytes: the sealed self hash, each archive's sha256 and byte
// length, and each archived entry against the file list. Building a plan makes no model call, opens no
// network connection and writes nothing outside --out. Identical inputs produce byte-identical JSON:
// there is no timestamp, no absolute path and no platform-dependent sort, so two operators on two
// machines can compare the same plan by hash.
import { lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

import { SNAPSHOT_KIND, readTar, sha256, verifyManifest } from '../evaluator/freeze.mjs';

export const STAGE2_SCHEMA_VERSION = '1.0';
export const STAGE2_PLAN_KIND = 'stage2-plan';
// The model/provider/price freeze is a separate record from the D2 arm package, which pins arm bytes
// only. Pricing enters a budget envelope solely through this record; a missing record means no price
// is claimed anywhere in the plan.
export const PROVIDER_FREEZE_KIND = 'stage2-provider-freeze';
// A context ablation arm is the treatment application with graph/context/MCP disabled, so it ships no
// archive of its own. It is pinned through its base arm and the plan records that derivation.
export const CONTEXT_VARIANT_SUFFIX = '-no-context';
// The evaluator is a frozen tree in this repository, not a record of the arm package.
export const EVALUATOR_ROOT = 'benchmarks/evaluator';
export const TASK_SET_FILE = 'tasks.json';
// The order-key salt is versioned, so a protocol revision can never silently reuse the old shuffle.
export const ORDER_SALT = 'stage2:v1';
// The greenfield experiment scores one complete build per cell; its diagnostic subflows are ordered
// steps inside that cell, not separately billed units.
export const BUILD_TASK_ID = 'full-build';
export const EXIT = Object.freeze({ ok: 0, gate: 1, usage: 2 });
export const EXPERIMENT_LABELS = Object.freeze({
  E1: 'greenfield-upper-bound',
  E2: 'maintenance-pooled-primary',
  E3: 'context-ablation',
});

const repo = fileURLToPath(new URL('../../', import.meta.url));
const PROPOSAL_FILENAME = 'plan.json';
// A proposal is the only workspace directory that holds a plan.json declaring these sections. The
// directory is discovered instead of hard-coded, so a renamed source tree cannot silently point the
// plan at a different proposal.
const PROPOSAL_MARKERS = Object.freeze(['primaryControl', 'primaryTreatment', 'greenfield', 'maintenance']);

// Frozen protocol cardinalities. A proposal that drifts from these numbers is a different experiment,
// so the builder refuses instead of quietly emitting a plan nobody approved.
const PROTOCOL_SHAPE = Object.freeze({
  greenfieldRepetitions: 3,
  maintenanceTasks: 12,
  maintenanceRepetitions: 3,
  ablationTasks: 4,
  ablationArms: 2,
  ablationRepetitions: 3,
});

const PROVIDER_FREEZE_KEYS = new Set(['schemaVersion', 'kind', 'frozen', 'provider', 'notes']);
const PROVIDER_KEYS = new Set(['id', 'model', 'pricing']);
const PRICING_KEYS = new Set(['inputPerMillionTokensUsd', 'outputPerMillionTokensUsd']);

export class Stage2PlanError extends Error {
  constructor(message, exitCode = EXIT.gate) {
    super(message);
    this.name = 'Stage2PlanError';
    this.exitCode = exitCode;
  }
}

class UsageError extends Stage2PlanError {
  constructor(message) {
    super(message, EXIT.usage);
    this.name = 'UsageError';
  }
}

const fail = (message) => {
  throw new Stage2PlanError(message);
};
const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
// Output paths stay workspace-relative, so a plan is portable between checkouts.
const posixFrom = (root, path) => relative(root, path).split(sep).join('/');
const json = (value) => JSON.stringify(value, null, 2) + '\n';

/** The generator's digest, re-exported under this module's historical name instead of re-implemented. */
export const sha256Hex = sha256;

function nonEmptyString(value, label) {
  if (typeof value !== 'string' || value.trim() === '') fail(label + ' must be a non-empty string');
  return value;
}

function positiveInteger(value, label) {
  if (!Number.isSafeInteger(value) || value < 1) fail(label + ' must be a positive integer, got ' + String(value));
  return value;
}

function checkKeys(object, allowed, label) {
  if (!isPlainObject(object)) fail(label + ' must be a JSON object');
  const unknown = Object.keys(object).filter((key) => !allowed.has(key));
  if (unknown.length > 0) fail(label + ' has keys this builder does not verify: ' + unknown.join(', '));
  return object;
}

function readJsonFile(path, root, label) {
  const target = resolve(root, path);
  let text;
  try {
    text = readFileSync(target, 'utf8');
  } catch (error) {
    fail('cannot read ' + label + ' at ' + posixFrom(root, target) + ': ' + error.message);
  }
  let value;
  try {
    value = JSON.parse(text);
  } catch (error) {
    fail(label + ' at ' + posixFrom(root, target) + ' is not valid JSON: ' + error.message);
  }
  return { value, sha256: sha256Hex(text), path: posixFrom(root, target) };
}

/**
 * Resolve a workspace-relative path inside the workspace.
 *
 * Every frozen path is workspace-relative. Absolute paths, empty segments, "." and ".." are refused
 * rather than normalised, because a path that resolves outside the workspace would let a record pin
 * bytes nobody can audit.
 */
export function resolveFrozenPath(root, relPath) {
  if (typeof relPath !== 'string' || relPath.trim() === '') fail('Frozen snapshot path must be a non-empty string');
  if (relPath.includes('\\')) fail('Frozen snapshot path must use POSIX separators: ' + relPath);
  if (isAbsolute(relPath)) fail('Frozen snapshot path must be relative to the workspace: ' + relPath);
  const segments = relPath.split('/');
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    fail('Frozen snapshot path must not contain empty, "." or ".." segments: ' + relPath);
  }
  const target = resolve(root, relPath);
  const rel = relative(root, target);
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) {
    fail('Frozen snapshot path escapes the workspace: ' + relPath);
  }
  return target;
}

/**
 * Deterministic digest of a frozen directory.
 *
 * The digest covers each regular file's workspace-tree relative path and content hash, sorted by path.
 * Modification times, inode numbers and iteration order are excluded, so the same bytes hash the same
 * on every platform. Symlinks and special files are refused because they would pin something other
 * than the reviewed bytes.
 */
export function hashTree(treeRoot) {
  const lines = [];
  const walk = (directory, prefix) => {
    for (const name of readdirSync(directory).sort()) {
      const absolute = join(directory, name);
      const entry = prefix === '' ? name : prefix + '/' + name;
      const info = lstatSync(absolute);
      if (info.isSymbolicLink()) fail('Frozen tree ' + posixFrom(repo, treeRoot) + ' contains a symlink: ' + entry);
      if (info.isDirectory()) walk(absolute, entry);
      else if (info.isFile()) lines.push(entry + '\u0000' + sha256Hex(readFileSync(absolute)));
      else fail('Frozen tree ' + posixFrom(repo, treeRoot) + ' contains an unsupported entry: ' + entry);
    }
  };
  walk(treeRoot, '');
  return sha256Hex(lines.map((line) => line + '\n').join(''));
}

/**
 * Verify one sealed archive against its package record and against its own bytes.
 *
 * The record's sha256 and byte length are claims; the archive in the repository is the evidence. The
 * tar entries are then recomputed against the file list the package publishes, so an archive rebuilt
 * with different contents cannot pass by updating the record that describes it.
 */
function verifyArchive({ root, directory, record, label }) {
  const archiveAbsolute = join(directory, record.archive.path);
  const inside = relative(root, archiveAbsolute);
  if (inside === '' || inside.startsWith('..') || isAbsolute(inside)) {
    fail(label + ' archive escapes the repository: ' + record.archive.path);
  }
  const display = posixFrom(root, archiveAbsolute);
  const info = lstatSync(archiveAbsolute, { throwIfNoEntry: false });
  if (info === undefined) fail(label + ' archive is missing on disk: ' + display);
  if (info.isSymbolicLink() || !info.isFile()) fail(label + ' archive must be a regular file: ' + display);
  const buffer = readFileSync(archiveAbsolute);
  const actual = sha256(buffer);
  if (actual !== record.archive.sha256) {
    fail(label + ' archive ' + display + ' hashes to ' + actual
      + ' but the sealed manifest records ' + record.archive.sha256);
  }
  if (buffer.length !== record.archive.bytes) {
    fail(label + ' archive ' + display + ' is ' + buffer.length
      + ' bytes but the sealed manifest records ' + record.archive.bytes);
  }
  let entries;
  try {
    entries = readTar(buffer);
  } catch (error) {
    fail(label + ' archive ' + display + ' is not a sealed ustar archive: ' + error.message);
  }
  const listed = new Map(record.files.map((file) => [file.path, file]));
  if (entries.length !== listed.size) {
    fail(label + ' archive holds ' + entries.length + ' file(s) but its record lists ' + listed.size);
  }
  for (const entry of entries) {
    const file = listed.get(entry.path);
    if (file === undefined) fail(label + ' archive holds a file its record does not list: ' + entry.path);
    if (entry.data.length !== file.bytes) {
      fail(label + ' archive entry ' + entry.path + ' is ' + entry.data.length
        + ' bytes but its record lists ' + file.bytes);
    }
    const entrySha = sha256(entry.data);
    if (entrySha !== file.sha256) {
      fail(label + ' archive entry ' + entry.path + ' hashes to ' + entrySha
        + ' but its record lists ' + file.sha256);
    }
  }
  return { archivePath: display, archiveSha256: actual, archiveBytes: buffer.length };
}

/**
 * Validate the sealed D2 arm-snapshot package and recompute everything it declares.
 *
 * The package shape and its self hash are owned by benchmarks/evaluator/freeze.mjs, so this defers to
 * that module for both instead of restating the schema. It then re-reads the repository bytes: nothing
 * is trusted because the manifest asserts it, so the self hash, each archive digest, each byte length
 * and every archived entry are recomputed before a plan may cite any of them.
 */
export function validateD2Manifest(manifest, { root = repo, manifestPath } = {}) {
  const label = 'D2 arm snapshot manifest' + (manifestPath === undefined ? '' : ' at ' + manifestPath);
  if (!isPlainObject(manifest)) fail(label + ' must be a JSON object');
  if (manifest.kind !== SNAPSHOT_KIND) {
    fail(label + ' kind must be ' + SNAPSHOT_KIND + ', got ' + String(manifest.kind));
  }
  try {
    verifyManifest(manifest);
  } catch (error) {
    fail(label + ' is not a sealed arm snapshot: ' + error.message);
  }
  if (manifestPath === undefined) fail('the manifest path is required to locate the sealed archives');
  const directoryRel = dirname(manifestPath);
  const directory = directoryRel === '.' ? root : resolveFrozenPath(root, directoryRel);
  const arms = manifest.arms.map((record) => {
    const arm = nonEmptyString(record.arm, label + ' arm record arm');
    return {
      arm,
      root: nonEmptyString(record.root, label + ' arm ' + arm + ' root'),
      ...verifyArchive({
        root, directory, record, label: label + ' arm ' + arm,
      }),
    };
  });
  if (new Set(arms.map((record) => record.arm)).size !== arms.length) fail(label + ' pins the same arm twice');
  const linkedModules = manifest.linkedModules.map((record) => {
    const module = nonEmptyString(record.module, label + ' linked module record module');
    return {
      module,
      root: nonEmptyString(record.root, label + ' linked module ' + module + ' root'),
      ...verifyArchive({
        root, directory, record, label: label + ' linked module ' + module,
      }),
    };
  });
  return {
    schemaVersion: manifest.schemaVersion,
    kind: manifest.kind,
    sourceCommit: manifest.sourceCommit,
    sourceRef: nonEmptyString(manifest.sourceRef, label + ' sourceRef'),
    arms,
    linkedModules,
  };
}

export function readD2Manifest(manifestPath, { root = repo } = {}) {
  const read = readJsonFile(manifestPath, root, 'D2 arm snapshot manifest');
  return {
    manifest: validateD2Manifest(read.value, { root, manifestPath: read.path }),
    sha256: read.sha256,
    path: read.path,
  };
}

/**
 * Read the task set frozen beside the proposal and derive the task ids it actually declares.
 *
 * Coverage is read from the pinned bytes, never from a list someone asserts about them: a task set
 * that does not declare a required task cannot cover it.
 */
export function readTaskSet({ root = repo, proposalPath } = {}) {
  const directory = dirname(proposalPath);
  const relPath = directory === '.' ? TASK_SET_FILE : directory + '/' + TASK_SET_FILE;
  const target = resolveFrozenPath(root, relPath);
  const info = lstatSync(target, { throwIfNoEntry: false });
  if (info === undefined) fail('the frozen task set is missing at ' + relPath + '; it must live beside the proposal');
  if (info.isSymbolicLink() || !info.isFile()) fail('the frozen task set must be a regular file: ' + relPath);
  const text = readFileSync(target, 'utf8');
  let value;
  try {
    value = JSON.parse(text);
  } catch (error) {
    fail('the frozen task set at ' + relPath + ' is not valid JSON: ' + error.message);
  }
  const records = Array.isArray(value) ? value : (Array.isArray(value?.tasks) ? value.tasks : null);
  if (records === null) {
    fail('the frozen task set at ' + relPath + ' must be a JSON array of task records, or an object with a tasks array');
  }
  const taskIds = records.map((record, index) => nonEmptyString(record?.id, 'task set record[' + index + '].id'));
  if (new Set(taskIds).size !== taskIds.length) fail('the frozen task set at ' + relPath + ' declares the same task id twice');
  return { path: relPath, sha256: sha256Hex(text), taskIds: taskIds.slice().sort() };
}

/**
 * Digest of the frozen evaluator tree the plan's scoring cites.
 *
 * The D2 arm package pins arm bytes only, so the evaluator is pinned by recomputing its own tree
 * digest here instead of claiming a record that does not exist.
 */
export function hashEvaluatorTree(root = repo) {
  const target = resolveFrozenPath(root, EVALUATOR_ROOT);
  const info = lstatSync(target, { throwIfNoEntry: false });
  if (info === undefined || !info.isDirectory()) fail('the frozen evaluator tree is missing at ' + EVALUATOR_ROOT);
  return { path: EVALUATOR_ROOT, sha256: hashTree(target) };
}

/** Read the optional frozen provider record: the model and prices Stage-2 is allowed to spend on. */
export function readProviderFreeze(path, { root = repo } = {}) {
  const read = readJsonFile(path, root, 'frozen provider record');
  const value = checkKeys(read.value, PROVIDER_FREEZE_KEYS, 'frozen provider record');
  if (value.schemaVersion !== STAGE2_SCHEMA_VERSION) {
    fail('frozen provider record schemaVersion is ' + String(value.schemaVersion)
      + '; this builder reads ' + STAGE2_SCHEMA_VERSION);
  }
  if (value.kind !== PROVIDER_FREEZE_KIND) fail('frozen provider record kind must be ' + PROVIDER_FREEZE_KIND);
  if (value.frozen !== true) {
    fail('the provider record is not frozen: "frozen": true is required before a model or price can be cited');
  }
  const provider = checkKeys(value.provider, PROVIDER_KEYS, 'frozen provider record provider');
  const id = nonEmptyString(provider.id, 'frozen provider record provider.id');
  const model = nonEmptyString(provider.model, 'frozen provider record provider.model');
  let pricing = null;
  if (provider.pricing !== undefined) {
    const prices = checkKeys(provider.pricing, PRICING_KEYS, 'frozen provider record provider.pricing');
    for (const key of PRICING_KEYS) {
      const amount = prices[key];
      if (!Number.isFinite(amount) || amount < 0) {
        fail('frozen provider record provider.pricing.' + key + ' must be a finite non-negative number');
      }
    }
    pricing = {
      inputPerMillionTokensUsd: prices.inputPerMillionTokensUsd,
      outputPerMillionTokensUsd: prices.outputPerMillionTokensUsd,
    };
  }
  if (value.notes !== undefined) nonEmptyString(value.notes, 'frozen provider record notes');
  return { path: read.path, sha256: read.sha256, provider: { id, model, pricing } };
}

/**
 * Find the frozen proposal.
 *
 * Discovery is deterministic and strict: exactly one workspace directory may hold a plan.json that
 * declares the Stage-2 markers. Zero or several candidates is an error, never a guess.
 */
export function discoverProposalPath(root = repo) {
  const candidates = readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
    .map((entry) => join(root, entry.name, PROPOSAL_FILENAME))
    .filter((path) => lstatSync(path, { throwIfNoEntry: false })?.isFile() ?? false);
  const proposals = candidates.filter((path) => {
    try {
      const value = JSON.parse(readFileSync(path, 'utf8'));
      return isPlainObject(value) && PROPOSAL_MARKERS.every((marker) => marker in value);
    } catch {
      return false;
    }
  });
  if (proposals.length !== 1) {
    fail('expected exactly one frozen proposal (a directory holding ' + PROPOSAL_FILENAME + ' with '
      + PROPOSAL_MARKERS.join(', ') + '), found ' + proposals.length
      + (candidates.length === 0 ? '' : ' among ' + candidates.map((path) => posixFrom(root, path)).join(', ')));
  }
  return proposals[0];
}

export function readProposal(proposalPath, { root = repo } = {}) {
  const read = readJsonFile(proposalPath, root, 'frozen proposal');
  return { value: read.value, sha256: read.sha256, path: read.path };
}

function assertCount(actual, expected, label) {
  if (actual !== expected) {
    fail('Frozen proposal field ' + label + ' is ' + String(actual) + ' but the D3 Stage-2 protocol requires '
      + expected + '; change this builder deliberately instead of drifting the protocol');
  }
}

function limitsOf(source, label) {
  return {
    wallSeconds: positiveInteger(source.wallSeconds, label + '.wallSeconds'),
    tokenCeiling: positiveInteger(source.tokenCeiling, label + '.tokenCeiling'),
    toolCallCeiling: positiveInteger(source.toolCallCeiling, label + '.toolCallCeiling'),
  };
}

/**
 * Check that the frozen proposal still describes the Stage-2 protocol this builder implements.
 *
 * Every cardinality below is a human stop-gate decision, not a tunable: E1 is 3 repetitions of the
 * scored greenfield build, E2 is the 12 maintenance tasks x 3 repetitions, E3 is 4 ablation tasks x
 * 3 repetitions. A proposal edit must therefore be accompanied by an edit here.
 */
export function assertProposalShape(proposal) {
  if (!isPlainObject(proposal)) fail('Frozen proposal must be a JSON object');
  const control = nonEmptyString(proposal.primaryControl, 'proposal primaryControl');
  const treatment = nonEmptyString(proposal.primaryTreatment, 'proposal primaryTreatment');
  if (control === treatment) fail('proposal primaryControl and primaryTreatment must differ');
  if (!Array.isArray(proposal.mandatoryQualificationArms) || proposal.mandatoryQualificationArms.length === 0) {
    fail('proposal mandatoryQualificationArms must be a non-empty array');
  }
  for (const arm of [control, treatment]) {
    if (!proposal.mandatoryQualificationArms.includes(arm)) {
      fail('proposal mandatoryQualificationArms does not contain the primary arm ' + arm);
    }
  }
  if (!Number.isSafeInteger(proposal.randomizationSeed) || proposal.randomizationSeed < 0) {
    fail('proposal randomizationSeed must be a non-negative integer');
  }
  for (const key of ['greenfield', 'maintenance', 'contextAblation']) {
    if (!isPlainObject(proposal[key])) fail('proposal ' + key + ' must be an object');
  }
  const { greenfield, maintenance, contextAblation } = proposal;
  if (!Array.isArray(greenfield.diagnosticSubflows) || greenfield.diagnosticSubflows.length === 0) {
    fail('proposal greenfield.diagnosticSubflows must be a non-empty array');
  }
  greenfield.diagnosticSubflows.forEach((taskId, index) => nonEmptyString(taskId, 'proposal greenfield.diagnosticSubflows[' + index + ']'));
  if (!Array.isArray(maintenance.taskIds)) fail('proposal maintenance.taskIds must be an array');
  if (!Array.isArray(contextAblation.taskIds)) fail('proposal contextAblation.taskIds must be an array');
  if (!Array.isArray(contextAblation.arms)) fail('proposal contextAblation.arms must be an array');
  assertCount(greenfield.repetitionsPerPrimaryArm, PROTOCOL_SHAPE.greenfieldRepetitions, 'greenfield.repetitionsPerPrimaryArm');
  assertCount(maintenance.taskIds.length, PROTOCOL_SHAPE.maintenanceTasks, 'maintenance.taskIds length');
  assertCount(maintenance.repetitionsPerPrimaryArmTask, PROTOCOL_SHAPE.maintenanceRepetitions, 'maintenance.repetitionsPerPrimaryArmTask');
  assertCount(contextAblation.taskIds.length, PROTOCOL_SHAPE.ablationTasks, 'contextAblation.taskIds length');
  assertCount(contextAblation.arms.length, PROTOCOL_SHAPE.ablationArms, 'contextAblation.arms length');
  assertCount(contextAblation.repetitionsPerConditionTask, PROTOCOL_SHAPE.ablationRepetitions, 'contextAblation.repetitionsPerConditionTask');
  if (!contextAblation.arms.includes(treatment)) {
    fail('proposal contextAblation.arms must include the primary treatment ' + treatment);
  }
  if (new Set(contextAblation.arms).size !== contextAblation.arms.length) fail('proposal contextAblation.arms repeats an arm');
  limitsOf(greenfield, 'proposal greenfield');
  limitsOf(maintenance, 'proposal maintenance');
  return { control, treatment };
}

/**
 * Describe the three scored experiments without expanding them into cells.
 *
 * E3 has no ceilings of its own in the frozen proposal, so it inherits the maintenance ceilings and
 * records that inheritance instead of inventing a cheaper ablation limit.
 */
export function planExperiments(proposal) {
  const { control, treatment } = assertProposalShape(proposal);
  const { greenfield, maintenance, contextAblation } = proposal;
  return [
    {
      id: 'E1',
      label: EXPERIMENT_LABELS.E1,
      description: 'Scored full greenfield build per primary arm and repetition; the diagnostic subflows run in order inside one cell.',
      arms: [control, treatment],
      // One scored build is one cell: the subflows are steps inside it, so they are cited through
      // subflows and never become separately budgeted cells with their own full-build ceiling.
      taskIds: [BUILD_TASK_ID],
      subflows: greenfield.diagnosticSubflows.slice(),
      repetitions: greenfield.repetitionsPerPrimaryArm,
      limits: limitsOf(greenfield, 'proposal greenfield'),
      limitsSource: 'greenfield',
    },
    {
      id: 'E2',
      label: EXPERIMENT_LABELS.E2,
      description: 'Pooled maintenance protocol: every frozen maintenance task, repeated per primary arm.',
      arms: [control, treatment],
      taskIds: maintenance.taskIds.slice(),
      repetitions: maintenance.repetitionsPerPrimaryArmTask,
      limits: limitsOf(maintenance, 'proposal maintenance'),
      limitsSource: 'maintenance',
    },
    {
      id: 'E3',
      label: EXPERIMENT_LABELS.E3,
      description: 'Context ablation: treatment versus treatment without context on the frozen ablation tasks.',
      arms: contextAblation.arms.slice(),
      taskIds: contextAblation.taskIds.slice(),
      repetitions: contextAblation.repetitionsPerConditionTask,
      limits: limitsOf(maintenance, 'proposal maintenance'),
      limitsSource: 'maintenance',
    },
  ];
}

/**
 * Task snapshots a plan depends on.
 *
 * A subflow-based experiment (the scored greenfield build) depends on its subflow variants; a
 * task-based experiment depends on its task variants. The build cell's own id is never a frozen task.
 */
export function requiredTaskIds(experiments) {
  const ids = new Set();
  for (const experiment of experiments) {
    for (const taskId of experiment.subflows === undefined ? experiment.taskIds : experiment.subflows) ids.add(taskId);
  }
  return [...ids].sort();
}

/** Base arm of a context ablation variant, or null when the arm is not a context variant. */
export function baseArmOf(arm) {
  if (typeof arm !== 'string' || !arm.endsWith(CONTEXT_VARIANT_SUFFIX)) return null;
  const base = arm.slice(0, -CONTEXT_VARIANT_SUFFIX.length);
  return base === '' ? null : base;
}

/**
 * Every arm and task a plan cites must be pinned by verified bytes.
 *
 * Arms come from the sealed package's arm records. A context ablation arm is the treatment
 * application with graph/context/MCP disabled (frozen experiment protocol, comparator matrix), so it
 * ships no archive of its own: it is covered by its base arm and the plan records that derivation
 * instead of pretending an archive exists. Task coverage comes from the ids derived out of the pinned
 * task-set bytes, so nothing can declare coverage it does not hold.
 */
export function assertSnapshotCoverage(experiments, manifest, pinnedTaskIds) {
  const pinned = new Map(manifest.arms.map((record) => [record.arm, record]));
  const requiredArms = [...new Set(experiments.flatMap((experiment) => experiment.arms))].sort();
  const derivedArms = [];
  const unpinned = [];
  for (const arm of requiredArms) {
    if (pinned.has(arm)) continue;
    const baseArm = baseArmOf(arm);
    if (baseArm !== null && pinned.has(baseArm)) {
      derivedArms.push({ arm, baseArm });
      continue;
    }
    unpinned.push(arm);
  }
  if (unpinned.length > 0) {
    fail('the D2 arm snapshot pins no archive for arm(s): ' + unpinned.join(', ')
      + '; freeze each arm, or cite a <pinned-arm>' + CONTEXT_VARIANT_SUFFIX + ' context variant');
  }
  const requiredTasks = requiredTaskIds(experiments);
  const taskSet = new Set(pinnedTaskIds);
  const missingTasks = requiredTasks.filter((taskId) => !taskSet.has(taskId));
  if (missingTasks.length > 0) {
    fail('the frozen task set does not declare task(s): ' + missingTasks.join(', ')
      + '; pin the ' + TASK_SET_FILE + ' that declares every Stage-2 task variant');
  }
  return { requiredArms, requiredTasks, derivedArms };
}

export const cellIdFor = (cell) => 'stage2-' + cell.experiment + '-' + cell.arm + '-' + cell.taskId + '-' + cell.repetition;

/** Seeded order key: a hash of the frozen seed and the cell id, so the shuffle is reproducible everywhere. */
const orderKeyFor = (seed, cellId) => sha256Hex(seed + ':' + ORDER_SALT + ':' + cellId);

/**
 * Expand the experiments into cells and shuffle them with the frozen seed.
 *
 * Cell order is the execution order. It is randomised so an arm is never advantaged by running first or
 * last, and it is reproducible because the sort key is a hash rather than a random draw.
 */
export function planCells(experiments, seed) {
  const cells = [];
  for (const experiment of experiments) {
    for (const arm of experiment.arms) {
      for (const taskId of experiment.taskIds) {
        for (let index = 0; index < experiment.repetitions; index += 1) {
          const partial = { experiment: experiment.id, arm, taskId, repetition: index + 1 };
          const cell = { cellId: cellIdFor(partial), ...partial, seed, limits: experiment.limits };
          if (experiment.subflows !== undefined) cell.subflows = experiment.subflows.slice();
          cells.push({ cell, key: orderKeyFor(seed, cell.cellId) });
        }
      }
    }
  }
  return cells
    .sort((left, right) => {
      if (left.key !== right.key) return left.key < right.key ? -1 : 1;
      return left.cell.cellId < right.cell.cellId ? -1 : 1;
    })
    .map(({ cell }) => cell);
}

/** Independently re-derive the expected cell ids, so a bug in expansion cannot also hide in the check. */
function expectedCellIds(experiments) {
  const expected = new Map();
  for (const experiment of experiments) {
    for (const arm of experiment.arms) {
      for (const taskId of experiment.taskIds) {
        for (let repetition = 1; repetition <= experiment.repetitions; repetition += 1) {
          const cellId = cellIdFor({ experiment: experiment.id, arm, taskId, repetition });
          expected.set(cellId, { experiment: experiment.id, arm, taskId, repetition });
        }
      }
    }
  }
  return expected;
}

/**
 * Verify the plan has exactly one cell per required combination.
 *
 * A duplicated cell would double-count an observation and a missing cell would silently weaken the
 * protocol, so both are refused rather than reported.
 */
export function validateStage2Plan({ experiments, cells }) {
  const expected = expectedCellIds(experiments);
  const seen = new Set();
  const duplicates = [];
  for (const cell of cells) {
    if (seen.has(cell.cellId)) duplicates.push(cell.cellId);
    seen.add(cell.cellId);
    if (cell.cellId !== cellIdFor(cell)) fail('Cell ' + cell.cellId + ' does not encode its own combination');
    const required = expected.get(cell.cellId);
    if (required === undefined) fail('Cell ' + cell.cellId + ' is not part of the frozen protocol');
    if (required.experiment !== cell.experiment || required.arm !== cell.arm
      || required.taskId !== cell.taskId || required.repetition !== cell.repetition) {
      fail('Cell ' + cell.cellId + ' does not match its expected combination');
    }
  }
  const missing = [...expected.keys()].filter((cellId) => !seen.has(cellId));
  if (duplicates.length > 0) fail('Stage-2 plan repeats ' + duplicates.length + ' cell(s): ' + duplicates.slice(0, 5).join(', '));
  if (missing.length > 0) fail('Stage-2 plan is missing ' + missing.length + ' cell(s): ' + missing.slice(0, 5).join(', '));
  return {
    cellCount: cells.length,
    uniqueCellIds: true,
    duplicates: [],
    missing: [],
    complete: true,
  };
}

/**
 * Budget envelope of the plan.
 *
 * Every figure is the sum of the frozen per-cell ceilings, so it is an upper bound on spend, never a
 * forecast. The USD figure exists only when a frozen provider record supplies prices, and it assumes
 * every ceiling token bills at the higher of the two frozen rates. Without that record no amount is
 * claimed at all.
 */
export function computeBudget(experiments, pricing) {
  let cellCount = 0;
  let tokenCeilingTotal = 0;
  let toolCallCeilingTotal = 0;
  let wallSecondsTotal = 0;
  let worstCaseUsdCents = 0;
  for (const experiment of experiments) {
    const cellCountOfExperiment = experiment.arms.length * experiment.taskIds.length * experiment.repetitions;
    cellCount += cellCountOfExperiment;
    tokenCeilingTotal += cellCountOfExperiment * experiment.limits.tokenCeiling;
    toolCallCeilingTotal += cellCountOfExperiment * experiment.limits.toolCallCeiling;
    wallSecondsTotal += cellCountOfExperiment * experiment.limits.wallSeconds;
    if (pricing !== null) {
      const rate = Math.max(pricing.inputPerMillionTokensUsd, pricing.outputPerMillionTokensUsd);
      worstCaseUsdCents += Math.round((cellCountOfExperiment * experiment.limits.tokenCeiling * rate * 100) / 1e6);
    }
  }
  return {
    cellCount,
    tokenCeilingTotal,
    toolCallCeilingTotal,
    wallSecondsTotal,
    wallHoursCeiling: Math.round(wallSecondsTotal / 36) / 100,
    pricing: pricing === null
      ? { frozen: false }
      : {
        frozen: true,
        inputPerMillionTokensUsd: pricing.inputPerMillionTokensUsd,
        outputPerMillionTokensUsd: pricing.outputPerMillionTokensUsd,
      },
    worstCaseUsd: pricing === null ? null : worstCaseUsdCents / 100,
    worstCaseUsdBasis: pricing === null
      ? 'no frozen provider record supplies prices, so no USD figure is claimed'
      : 'every ceiling token billed at the higher frozen rate',
  };
}

/** Compose the plan from verified inputs. Pure: the same inputs always yield the same bytes. */
export function composeStage2Plan(input) {
  const {
    proposal, proposalPath, proposalSha256, manifest, manifestPath, manifestSha256,
    taskSet, evaluator, providerFreeze,
  } = input;
  const experiments = planExperiments(proposal);
  const coverage = assertSnapshotCoverage(experiments, manifest, taskSet.taskIds);
  const seed = proposal.randomizationSeed;
  const cells = planCells(experiments, seed);
  const validation = validateStage2Plan({ experiments, cells });
  const pricing = providerFreeze === null ? null : providerFreeze.provider.pricing;
  const budget = computeBudget(experiments, pricing);
  const provider = providerFreeze === null
    ? {
      frozen: false,
      id: null,
      model: null,
      pricing: null,
      basis: 'the D2 arm snapshot pins arm bytes only, so no provider, model or price is frozen for this plan',
    }
    : { frozen: true, id: providerFreeze.provider.id, model: providerFreeze.provider.model, pricing };
  // Arm evidence is the verified archive, so every arm in the plan traces back to bytes in the repo.
  const arms = manifest.arms.map((record) => ({
    arm: record.arm,
    source: 'arm-snapshot',
    root: record.root,
    archivePath: record.archivePath,
    archiveSha256: record.archiveSha256,
    archiveBytes: record.archiveBytes,
  }));
  for (const variant of coverage.derivedArms) {
    const base = manifest.arms.find((record) => record.arm === variant.baseArm);
    arms.push({
      arm: variant.arm,
      source: 'context-variant',
      baseArm: variant.baseArm,
      context: 'without-context',
      root: base.root,
      archivePath: base.archivePath,
      archiveSha256: base.archiveSha256,
      archiveBytes: base.archiveBytes,
    });
  }
  arms.sort((left, right) => (left.arm < right.arm ? -1 : 1));
  const described = experiments.map((experiment) => ({
    ...experiment,
    cellCount: experiment.arms.length * experiment.taskIds.length * experiment.repetitions,
  }));
  const body = {
    schemaVersion: STAGE2_SCHEMA_VERSION,
    kind: STAGE2_PLAN_KIND,
    seed,
    source: {
      proposal: { path: proposalPath, sha256: proposalSha256 },
      d2Manifest: {
        path: manifestPath,
        sha256: manifestSha256,
        kind: manifest.kind,
        schemaVersion: manifest.schemaVersion,
        sourceCommit: manifest.sourceCommit,
        sourceRef: manifest.sourceRef,
      },
      taskSet,
      evaluator,
      providerFreeze: providerFreeze === null ? null : { path: providerFreeze.path, sha256: providerFreeze.sha256 },
      arms,
      linkedModules: manifest.linkedModules.map((record) => ({
        module: record.module,
        root: record.root,
        archivePath: record.archivePath,
        archiveSha256: record.archiveSha256,
        archiveBytes: record.archiveBytes,
      })),
      verification: 'the sealed manifest self hash, every archive sha256 and byte length, and every archived '
        + 'entry were recomputed from repository bytes before this plan was written',
    },
    protocol: {
      stage: 'D3-stage-2',
      primaryArms: [proposal.primaryControl, proposal.primaryTreatment],
      provider,
      randomization: { seed, salt: ORDER_SALT, method: 'sha256 order key over the cell id' },
      expectedCellCounts: Object.fromEntries(described.map((experiment) => [experiment.id, experiment.cellCount])),
      notes: 'Per-cell ceilings are frozen proposal upper bounds, not forecasts. E3 inherits the maintenance '
        + 'ceilings because the frozen proposal declares no separate ablation ceiling.',
    },
    experiments: described,
    cells,
    budget,
    validation,
  };
  return { ...body, planId: sha256Hex(JSON.stringify(body)) };
}

/** Build a plan from the frozen inputs, re-verifying every pinned byte first. */
export function planStage2({ root = repo, proposalPath, manifestPath, providerFreezePath } = {}) {
  if (manifestPath === undefined) fail('a D2 arm snapshot manifest path is required');
  const proposal = readProposal(proposalPath === undefined ? discoverProposalPath(root) : proposalPath, { root });
  const read = readD2Manifest(manifestPath, { root });
  const taskSet = readTaskSet({ root, proposalPath: proposal.path });
  const evaluator = hashEvaluatorTree(root);
  const providerFreeze = providerFreezePath === undefined ? null : readProviderFreeze(providerFreezePath, { root });
  const plan = composeStage2Plan({
    proposal: proposal.value,
    proposalPath: proposal.path,
    proposalSha256: proposal.sha256,
    manifest: read.manifest,
    manifestPath: read.path,
    manifestSha256: read.sha256,
    taskSet,
    evaluator,
    providerFreeze,
  });
  return { plan, text: json(plan) };
}

const CLI_USAGE = 'usage: node benchmarks/analysis/stage2-plan.mjs --manifest <arm-snapshot-manifest.json> '
  + '[--proposal <plan.json>] [--provider-freeze <provider.json>] [--out <dir>] [--json]';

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
        'provider-freeze': { type: 'string' },
        out: { type: 'string' },
        json: { type: 'boolean', default: false },
      },
    });
  } catch (error) {
    throw new UsageError(error.message);
  }
  if (parsed.values.manifest === undefined) throw new UsageError('--manifest <arm-snapshot-manifest.json> is required');
  return parsed.values;
}

/**
 * CLI entry point.
 *
 * Exit codes follow the repository convention: 0 success, 1 a frozen-input verification failure, 2 an
 * argument error. Nothing is written unless --out is given.
 */
export function main(argv, { root = repo, write = writeFileSync } = {}) {
  let values;
  try {
    values = parseCli(argv);
  } catch (error) {
    return { exitCode: error.exitCode, lines: ['usage error: ' + error.message, CLI_USAGE] };
  }
  let built;
  try {
    built = planStage2({
      root,
      proposalPath: values.proposal === undefined ? undefined : resolve(values.proposal),
      manifestPath: resolve(values.manifest),
      providerFreezePath: values['provider-freeze'] === undefined ? undefined : resolve(values['provider-freeze']),
    });
  } catch (error) {
    return { exitCode: error.exitCode ?? EXIT.gate, lines: ['stage2 plan failed: ' + error.message] };
  }
  const lines = [
    'stage2 plan: ' + built.plan.budget.cellCount + ' cells ('
      + built.plan.experiments.map((experiment) => experiment.id + ' ' + experiment.cellCount).join(', ') + ')',
    'ceiling: ' + built.plan.budget.tokenCeilingTotal + ' tokens, '
      + built.plan.budget.toolCallCeilingTotal + ' tool calls, '
      + built.plan.budget.wallSecondsTotal + ' seconds',
    'budget: ' + (built.plan.budget.worstCaseUsd === null
      ? 'no frozen price, so no USD figure is claimed'
      : 'worst case ' + built.plan.budget.worstCaseUsd + ' USD'),
    'provider: ' + (built.plan.protocol.provider.frozen
      ? built.plan.protocol.provider.id + ' ' + built.plan.protocol.provider.model
      : 'not frozen: no provider, model or price is cited'),
    'plan id: ' + built.plan.planId,
    'reproduce: ' + ['node benchmarks/analysis/stage2-plan.mjs', '--manifest ' + values.manifest]
      .concat(values.proposal === undefined ? [] : ['--proposal ' + values.proposal])
      .concat(values['provider-freeze'] === undefined ? [] : ['--provider-freeze ' + values['provider-freeze']])
      .concat(values.out === undefined ? [] : ['--out ' + values.out]).join(' '),
  ];
  if (values.out !== undefined) {
    const outDir = resolve(values.out);
    mkdirSync(outDir, { recursive: true });
    const path = join(outDir, 'plan.json');
    write(path, built.text);
    lines.push('plan written: ' + posixFrom(root, path));
  }
  if (values.json) lines.push(built.text.trimEnd());
  return { exitCode: EXIT.ok, lines, plan: built.plan, text: built.text };
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const result = main(process.argv.slice(2));
  process.stdout.write(result.lines.join('\n') + '\n');
  process.exitCode = result.exitCode;
}
