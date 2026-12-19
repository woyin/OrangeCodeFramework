#!/usr/bin/env node
// Stage-2 E2 (maintenance-pooled-primary) execution and acceptance scaffolding.
//
// E2 scores the frozen maintenance set (plan.json#maintenance.taskIds, T05..T16) per primary arm and
// repetition. This module builds the mechanical scaffolding such a cell needs and nothing that spends
// money:
//
//   prepare  Unpacks ONE arm of the sealed D2 snapshot into a directory OUTSIDE this repository,
//            re-verifies every archive entry against the manifest, and records the starting tree as the
//            task's baseline together with its position in plan.json#sequential.order. For the
//            fault-injection tasks (T06/T09/T10/T13/T14) the frozen fault catalog is injected into both
//            arms, and the two injections are refused unless they implement the same invariant set,
//            the same observable witness checks and reversible single-site anchors.
//   accept   Builds the prepared workspace backend, starts a disposable PostgreSQL 17.12 container,
//            migrates, seeds, serves, then runs the frozen public suite and the frozen hidden
//            evaluator. T09, T13 and T14 also probe the local application for injected faults.
//            A missing hidden assertion never earns a pass. No model provider is contacted.
//   evolve   Chains the frozen sequential order (T05->T07->T08->T11->T12->T15->T16->T18) and emits the
//            per-step plan plus a deterministic cumulative receipt hash. A shortened or reordered chain
//            is refused, and so is a run without --dry-run: this tool never applies a task, so no
//            evolution result can be claimed from it.
//
// Path rule (deliberate, and stricter than stage2-e1): every directory this tool writes must resolve
// OUTSIDE this repository and must not contain it. The frozen snapshot manifest and its archives are
// read-only inputs that must stay inside the repository; nothing is ever written next to them.
//
// Determinism: prepare and evolve records contain no timestamp, no absolute path, no host name and no
// platform-dependent ordering, so the same inputs hash to the same bytes everywhere. Acceptance is an
// observation of a live run, so it records when it ran and what it saw.
//
// Exit codes: 0 pass, 1 acceptance failure, 2 usage error, 3 refusal (unusable input, refused run),
// 4 not covered (the frozen evidence cannot score the task).

import { spawn } from 'node:child_process';
import { request as httpRequest } from 'node:http';
import {
  cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync,
} from 'node:fs';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

import {
  extractTar, listFiles, readTar, sha256, verifyExtractedTree, verifyManifest,
} from '../evaluator/freeze.mjs';
import {
  createToolchain, decideVerdict, freePort, frozenHiddenEvaluator, frozenSuite, gitState, hashWorkspace,
  hiddenCoverage, probeTools, selectTaskChecks, waitFor,
} from './stage2-e1.mjs';
import {
  browserCredentials, browserProfile, describeBrowserTooling, describeBuildFailure,
  linkFrozenWorkspacePackages, linkLinkedModuleDependencies, probeAxeTooling, probeBrowserTooling,
  uncoveredFileDependencies,
} from '../evaluator/independent.mjs';
import { discoverProposalPath, readProposal, readTaskSet, resolveFrozenPath } from './stage2-plan.mjs';

export const E2_SCHEMA_VERSION = '1.0';
export const PREPARE_KIND = 'stage2-e2-prepare';
export const EVOLVE_KIND = 'stage2-e2-evolve';
export const ACCEPTANCE_KIND = 'stage2-e2-acceptance';
export const EXIT = Object.freeze({ ok: 0, gate: 1, usage: 2, refusal: 3, notCovered: 4 });

export const PREPARE_FILE = 'e2-prepare.json';
export const EVOLVE_FILE = 'e2-evolve.json';
export const ACCEPTANCE_FILE = 'e2-acceptance.json';
export const SNAPSHOT_DIRECTORY = 'snapshot';
export const BASELINE_DIRECTORY = 'baseline';
export const CHAIN_ALGORITHM = 'sha256(previous + task id + frozen task record + stack)';
// Frozen experiment identity: the proposal, not this module, owns the task list and its order.
export const EXPERIMENT_LABEL = 'maintenance-pooled-primary';
// The fault-injection set the frozen experiment protocol names; a catalog entry outside it is drift.
export const FAULT_TASK_IDS = Object.freeze(['T06', 'T09', 'T10', 'T13', 'T14']);
export const TASK_STACKS = Object.freeze(['view', 'serve', 'full']);
export const ZERO_COST = Object.freeze({ usd: 0, modelCalls: 0, providerCalls: 0 });
export const DEFAULT_DOCKER_IMAGE = 'postgres:17.12';
export const DEFAULT_BUILD_TIMEOUT_MS = 900000;
export const DEFAULT_READY_TIMEOUT_MS = 120000;
export const DEFAULT_REQUEST_TIMEOUT_MS = 60000;
export const DEFAULT_RUN_TIMEOUT_MS = 300000;
export const REQUIRED_TOOLS = Object.freeze(['docker', 'go']);
export const READINESS_PROBES = Object.freeze(['/api/v1/health/ready', '/api/articles']);
export const SUITE_SCRIPT = 'benchmarks/evaluator/cms-suite.mjs';
export const HIDDEN_SCRIPT = 'benchmarks/evaluator/pilot-hidden.mjs';
export const BROWSER_WITNESS_KIND = 'stage2-e2-browser-witness';
export const BROWSER_WITNESS_ASSERTION = 'editor-title-accessible-name';
export const T09_BROWSER_WITNESS_ASSERTION = 'articles-list-error-loading-cleared';
export const CANCELLATION_WITNESS_KIND = 'stage2-e2-cancellation-witness';
export const CANCELLATION_WITNESS_ASSERTION = 'cancelled-list-query-stops-waiting';

const repo = fileURLToPath(new URL('../../', import.meta.url));
const TASK_ID_PATTERN = /^T\d{2}$/u;
const GROUP_PATTERN = /^CMS-\d{2}$/u;
const json = (value) => JSON.stringify(value, null, 2) + String.fromCharCode(10);
const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const posixFrom = (root, path) => relative(root, path).split(sep).join('/');
const sorted = (values) => [...values].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));

export class E2Error extends Error {
  constructor(message, { exitCode = EXIT.gate, details = {} } = {}) {
    super(message);
    this.name = new.target.name;
    this.exitCode = exitCode;
    this.details = details;
  }
}

/** Bad arguments: nothing was attempted. */
export class UsageError extends E2Error {
  constructor(message) {
    super(message, { exitCode: EXIT.usage });
  }
}

/** Refused before acceptance work: unusable input, unpinnable bytes or a refused execution. */
export class RefusalError extends E2Error {
  constructor(message, { details = {} } = {}) {
    super(message, { exitCode: EXIT.refusal, details });
  }
}

/** Acceptance work ran and failed. */
export class GateError extends E2Error {
  constructor(message, { details = {} } = {}) {
    super(message, { exitCode: EXIT.gate, details });
  }
}

export const exitCodeFor = (status) => {
  if (status === 'pass') return EXIT.ok;
  if (status === 'not_covered') return EXIT.notCovered;
  if (status === 'refused') return EXIT.refusal;
  // A browser witness that observed no defect is not a pass: the acceptance failed to
  // observe the injected view-a11y fault it was meant to witness.
  if (status === 'not_observed') return EXIT.gate;
  return EXIT.gate;
};

// ------------------------------------------------------------------- paths ----

function isInside(parent, child) {
  const leftover = relative(resolve(parent), resolve(child));
  if (leftover === '') return true;
  return !isAbsolute(leftover) && leftover !== '..' && !leftover.startsWith('..' + sep);
}

/**
 * Resolve a directory this tool may write to.
 *
 * Two refusals, both fail-closed: a target inside the repository would let a run rewrite the tree it is
 * measured against, and a target that CONTAINS the repository would let a relative child path do the
 * same by accident.
 */
export function assertOutsideRepository(target, { root = repo, label = 'path' } = {}) {
  if (typeof target !== 'string' || target.trim() === '') {
    throw new UsageError(label + ' requires a directory path');
  }
  const resolvedTarget = resolve(root, target);
  const resolvedRoot = resolve(root);
  if (isInside(resolvedRoot, resolvedTarget)) {
    throw new UsageError(label + ' must resolve outside this repository: ' + resolvedTarget);
  }
  if (isInside(resolvedTarget, resolvedRoot)) {
    throw new UsageError(label + ' must not contain this repository: ' + resolvedTarget);
  }
  return resolvedTarget;
}

/** An output directory this tool may claim: absent, or present and empty. */
export function claimOutput(target, label) {
  if (!existsSync(target)) {
    mkdirSync(target, { recursive: true });
    return { created: true };
  }
  const info = lstatSync(target);
  if (!info.isDirectory() || info.isSymbolicLink()) throw new UsageError(label + ' must be a directory: ' + target);
  if (readdirSync(target).length > 0) throw new UsageError(label + ' must be empty or absent: ' + target);
  return { created: false };
}

// ------------------------------------------------------------ frozen inputs ----

/** Read the frozen task records beside the frozen proposal, keyed by task id. */
function readTaskRecords(root, taskSetPath) {
  const absolute = resolve(root, ...taskSetPath.split('/'));
  let text;
  try {
    text = readFileSync(absolute, 'utf8');
  } catch (error) {
    throw new RefusalError('cannot read the frozen task set at ' + taskSetPath + ': ' + error.message);
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new RefusalError('the frozen task set at ' + taskSetPath + ' is not valid JSON: ' + error.message);
  }
  const records = Array.isArray(parsed) ? parsed : parsed?.tasks;
  if (!Array.isArray(records)) throw new RefusalError('the frozen task set at ' + taskSetPath + ' must be a JSON array');
  const byId = new Map();
  for (const record of records) {
    if (!isPlainObject(record)) throw new RefusalError('the frozen task set at ' + taskSetPath + ' holds a non-object record');
    byId.set(record.id, record);
  }
  return byId;
}

function nonEmptyArray(value, label) {
  if (!Array.isArray(value) || value.length === 0) throw new RefusalError(label + ' must be a non-empty array');
  return value;
}

/**
 * Read the frozen proposal, task set, maintenance list and sequential order.
 *
 * Both lists come from the pinned proposal bytes; this module never restates them. A proposal that
 * cites a task the frozen task set does not declare, or repeats a task id, is refused instead of
 * producing a plan nobody can count.
 */
export function readMaintenancePlan({ root = repo } = {}) {
  const proposalPath = discoverProposalPath(root);
  const proposal = readProposal(proposalPath, { root });
  const value = proposal.value;
  const control = value?.primaryControl;
  const treatment = value?.primaryTreatment;
  if (typeof control !== 'string' || control === '' || typeof treatment !== 'string' || treatment === '') {
    throw new RefusalError('the frozen proposal must declare primaryControl and primaryTreatment');
  }
  if (control === treatment) throw new RefusalError('the frozen proposal declares the same primary arm twice');
  const taskSet = readTaskSet({ root, proposalPath: proposal.path });
  const records = readTaskRecords(root, taskSet.path);
  const declared = new Set(taskSet.taskIds);
  const maintenanceTaskIds = nonEmptyArray(value?.maintenance?.taskIds, 'proposal maintenance.taskIds');
  for (const taskId of maintenanceTaskIds) {
    if (typeof taskId !== 'string' || !TASK_ID_PATTERN.test(taskId)) {
      throw new RefusalError('proposal maintenance.taskIds holds an invalid task id: ' + JSON.stringify(taskId));
    }
    if (!declared.has(taskId)) {
      throw new RefusalError('proposal maintenance.taskIds cites ' + taskId + ', which the frozen task set does not declare');
    }
  }
  if (new Set(maintenanceTaskIds).size !== maintenanceTaskIds.length) {
    throw new RefusalError('proposal maintenance.taskIds repeats a task id');
  }
  const order = nonEmptyArray(value?.sequential?.order, 'proposal sequential.order');
  const minimumChanges = value?.sequential?.minimumChanges;
  if (!Number.isSafeInteger(minimumChanges) || minimumChanges < 1) {
    throw new RefusalError('proposal sequential.minimumChanges must be a positive integer');
  }
  if (order.length < minimumChanges) {
    throw new RefusalError('proposal sequential.order holds ' + order.length + ' step(s) but minimumChanges is ' + minimumChanges);
  }
  for (const taskId of order) {
    if (typeof taskId !== 'string' || !TASK_ID_PATTERN.test(taskId)) {
      throw new RefusalError('proposal sequential.order holds an invalid task id: ' + JSON.stringify(taskId));
    }
    if (!declared.has(taskId)) {
      throw new RefusalError('proposal sequential.order cites ' + taskId + ', which the frozen task set does not declare');
    }
  }
  if (new Set(order).size !== order.length) throw new RefusalError('proposal sequential.order repeats a task id');
  return {
    proposal: { path: proposal.path, sha256: proposal.sha256 },
    taskSet: { path: taskSet.path, sha256: taskSet.sha256, taskIds: taskSet.taskIds },
    records,
    maintenanceTaskIds: maintenanceTaskIds.slice(),
    order: order.slice(),
    minimumChanges,
    arms: { control, treatment },
  };
}

/**
 * Resolve one maintenance task against the frozen proposal and task set.
 *
 * A task outside the frozen maintenance list, or one whose frozen record is not a maintenance task on
 * a supported stack, is a usage error: preparing work the proposal does not score would produce
 * evidence nobody can cite.
 */
export function resolveE2Task(taskId, plan) {
  const maintenance = plan?.maintenanceTaskIds ?? [];
  if (typeof taskId !== 'string' || !maintenance.includes(taskId)) {
    throw new UsageError('--task must be one of the frozen maintenance tasks (' + maintenance.join(', ')
      + '), got ' + JSON.stringify(taskId ?? null));
  }
  const record = plan.records.get(taskId);
  if (!isPlainObject(record)) throw new RefusalError('the frozen task set declares no record for ' + taskId);
  if (record.phase !== 'maintenance') {
    throw new RefusalError(taskId + ' is not a maintenance task: the frozen task set records phase '
      + JSON.stringify(record.phase));
  }
  if (!TASK_STACKS.includes(record.stack)) {
    throw new RefusalError(taskId + ' declares an unsupported stack: ' + JSON.stringify(record.stack));
  }
  const regressionIds = record.regressionIds;
  if (!Array.isArray(regressionIds) || regressionIds.length === 0) {
    throw new RefusalError(taskId + ' declares no regressionIds; accepted public evidence would be empty');
  }
  for (const group of regressionIds) {
    if (typeof group !== 'string' || !GROUP_PATTERN.test(group)) {
      throw new RefusalError(taskId + '.regressionIds holds an invalid group id: ' + JSON.stringify(group));
    }
  }
  return {
    id: record.id,
    title: record.title,
    phase: record.phase,
    stack: record.stack,
    publicRequirement: record.publicRequirement,
    evaluatorIntent: record.evaluatorIntent ?? null,
    regressionIds: regressionIds.slice(),
  };
}

/** Resolve which primary arm a label names; anything else is refused instead of guessed. */
export function resolveArm(arm, plan) {
  const label = typeof arm === 'string' ? arm.trim().toUpperCase() : '';
  const known = [plan?.arms?.control, plan?.arms?.treatment];
  if (!known.includes(label)) {
    throw new UsageError('--arm must be one of the frozen primary arms (' + known.join(', ')
      + '), got ' + JSON.stringify(arm ?? null));
  }
  return label;
}

/**
 * Read and re-verify the sealed D2 arm snapshot.
 *
 * The manifest's own shape and self hash are owned by benchmarks/evaluator/freeze.mjs. On top of that
 * this reads the repository bytes: each archive's sha256 and length, then every archived entry against
 * the file list the manifest publishes. A manifest the repository no longer matches is refused before
 * any directory is created.
 */
export function readSealedSnapshot(snapshotPath, { root = repo } = {}) {
  if (typeof snapshotPath !== 'string' || snapshotPath.trim() === '') {
    throw new UsageError('--snapshot requires a D2 arm-snapshot manifest path');
  }
  const absolute = resolve(root, snapshotPath);
  if (!isInside(root, absolute)) {
    throw new RefusalError('the frozen snapshot manifest must stay inside this repository: ' + absolute);
  }
  const display = posixFrom(root, absolute);
  let text;
  try {
    text = readFileSync(absolute, 'utf8');
  } catch (error) {
    throw new RefusalError('cannot read the snapshot manifest at ' + display + ': ' + error.message);
  }
  let manifest;
  try {
    manifest = JSON.parse(text);
  } catch (error) {
    throw new RefusalError('the snapshot manifest at ' + display + ' is not valid JSON: ' + error.message);
  }
  try {
    verifyManifest(manifest);
  } catch (error) {
    throw new RefusalError('the snapshot manifest at ' + display + ' is not sealed: ' + error.message);
  }
  const directory = join(absolute, '..');
  const arms = new Map();
  for (const record of manifest.arms) {
    arms.set(record.arm, verifySealedArchive(record, directory, root, 'arm ' + record.arm));
  }
  const modules = new Map();
  for (const record of manifest.linkedModules) {
    modules.set(record.module, verifySealedArchive(record, directory, root, 'linked module ' + record.module));
  }
  return {
    manifest,
    path: display,
    sha256: sha256(text),
    sourceCommit: manifest.sourceCommit,
    sourceRef: manifest.sourceRef,
    schemaVersion: manifest.schemaVersion,
    kind: manifest.kind,
    arms,
    modules,
  };
}

/**
 * Re-verify one sealed archive against its record and against its own archived entries.
 *
 * The record's sha256 and byte length are claims; the archive in the repository is the evidence. Each
 * entry is then recomputed against the published file list, so an archive rebuilt with different
 * contents cannot pass by editing the record that describes it.
 */
function verifySealedArchive(record, directory, root, label) {
  const archiveRelative = posixFrom(root, join(directory, record.archive.path));
  const archiveAbsolute = resolveFrozenPath(root, archiveRelative);
  const buffer = readFileSync(archiveAbsolute);
  const actual = sha256(buffer);
  if (actual !== record.archive.sha256 || buffer.length !== record.archive.bytes) {
    throw new RefusalError(label + ' archive ' + archiveRelative + ' no longer matches the sealed manifest');
  }
  let entries;
  try {
    entries = readTar(buffer);
  } catch (error) {
    throw new RefusalError(label + ' archive is not a sealed ustar archive: ' + error.message);
  }
  const listed = new Map(record.files.map((file) => [file.path, file]));
  if (entries.length !== listed.size) {
    throw new RefusalError(label + ' archive holds ' + entries.length + ' file(s) but its record lists '
      + listed.size);
  }
  for (const entry of entries) {
    const file = listed.get(entry.path);
    if (file === undefined) throw new RefusalError(label + ' archive holds an unlisted file: ' + entry.path);
    if (entry.data.length !== file.bytes || sha256(entry.data) !== file.sha256) {
      throw new RefusalError(label + ' archive entry no longer matches its record: ' + entry.path);
    }
  }
  return {
    record: { ...record, files: record.files.map((file) => ({ ...file })) },
    buffer,
    archive: { path: archiveRelative, sha256: record.archive.sha256, bytes: record.archive.bytes },
  };
}

/** The sealed arm record for a validated label; a snapshot that pins no archive is refused. */
export function snapshotArm(sealed, arm) {
  const entry = sealed.arms.get(arm);
  if (entry === undefined) {
    throw new RefusalError('the sealed snapshot pins no archive for arm ' + arm + ' (available: '
      + sorted([...sealed.arms.keys()]).join(', ') + ')');
  }
  return entry;
}

/**
 * Unpack one sealed arm and verify the extracted tree against the manifest file list.
 *
 * The extraction root is the manifest's own repository-relative layout, so every recorded path stays
 * meaningful after unpacking. verifyExtractedTree refuses an unexpected file, a missing file, a hash
 * mismatch or a byte-length mismatch, so a successful return is byte-level evidence.
 */
export async function unpackArm(entry, targetRoot) {
  mkdirSync(targetRoot, { recursive: true });
  await extractTar(entry.buffer, targetRoot);
  return verifyExtractedTree(targetRoot, entry.record.files);
}

/**
 * Unpack one sealed linked module beside the arm and verify only that package's own files.
 *
 * A module archive shares the extraction root with the arm, so the arm's files are expected extras; the
 * package root itself may hold nothing but the files the manifest lists. arm-e builds against
 * go/orangeserve through a relative replace directive, which only resolves when the module is extracted
 * at its repository-relative path.
 */
export async function unpackLinkedModule(entry, targetRoot) {
  mkdirSync(targetRoot, { recursive: true });
  await extractTar(entry.buffer, targetRoot);
  let bytes = 0;
  for (const file of entry.record.files) {
    const absolute = resolve(targetRoot, ...file.path.split('/'));
    if (!isInside(targetRoot, absolute)) {
      throw new RefusalError('linked module file escapes the extraction root: ' + file.path);
    }
    const info = lstatSync(absolute, { throwIfNoEntry: false });
    if (!info || !info.isFile() || info.isSymbolicLink()) {
      throw new RefusalError('linked module file is missing or not a regular file: ' + file.path);
    }
    const data = readFileSync(absolute);
    if (data.length !== file.bytes || sha256(data) !== file.sha256) {
      throw new RefusalError('linked module file does not match the sealed manifest: ' + file.path);
    }
    bytes += data.length;
  }
  const prefix = entry.record.root + '/';
  const listed = new Set(entry.record.files.map((file) => file.path.slice(prefix.length)));
  const moduleRoot = join(targetRoot, ...entry.record.root.split('/'));
  for (const relative of await listFiles(moduleRoot)) {
    if (!listed.has(relative)) {
      throw new RefusalError('linked module holds an unlisted file: ' + entry.record.root + '/' + relative);
    }
  }
  return { files: entry.record.files.length, bytes };
}

/** Digest of the unpacked arm tree; derived directories are excluded, symlinks are refused. */
export function digestTree(treeRoot) {
  try {
    return hashWorkspace(treeRoot);
  } catch (error) {
    throw new RefusalError(error.message);
  }
}
// ------------------------------------------------------- frozen fault catalog ----

/** Exact source anchor from [indentDepth, text] lines, so injected whitespace is explicit. */
const anchor = (...lines) => lines.map(([depth, text]) => '	'.repeat(depth) + text).join(String.fromCharCode(10));

const op = (path, invariant, find, replace) => Object.freeze({ path, invariant, find, replace });

/** Exact space-indented anchor, for templates where the source uses spaces instead of tabs. */
const spaced = (indent, ...texts) => texts.map((text) => ' '.repeat(indent) + text).join(String.fromCharCode(10));

/**
 * Equivalent faults for the five fault-injection maintenance tasks.
 *
 * The frozen baseline is the corrected application, so the evaluator has to reintroduce the defect the
 * task asks the agent to fix (02-experiment.md section 3: "evaluator injects equivalent faults per arm
 * and verifies identical observable failure before task start"). Each patch removes exactly one guard
 * on one site; the two arms implement the same invariant id even though their source differs, which is
 * what makes the injections equivalent. Nothing here is executed: this catalog is data, and the tool
 * must never run a task result.
 */
export const FAULT_CATALOG = Object.freeze({
  T06: Object.freeze({
    id: 'lost-update',
    class: 'write-invariant',
    invariants: Object.freeze(['article-update-cas']),
    witnessGroups: Object.freeze(['CMS-06', 'CMS-11']),
    patches: Object.freeze({
      B: Object.freeze([
        op('backend/internal/store/articles.go', 'article-update-cas',
          anchor([2, 'if current.Version != in.ExpectedVersion {'], [3, 'return ErrVersionConflict'],
            [2, '}'], [2, 'if err := categoryExists(ctx, tx, in.CategoryID); err != nil {']),
          anchor([2, 'if current.Version != in.ExpectedVersion && false {'], [3, 'return ErrVersionConflict'],
            [2, '}'], [2, 'if err := categoryExists(ctx, tx, in.CategoryID); err != nil {'])),
        op('backend/internal/store/articles.go', 'article-update-cas',
          anchor([4, 'version = version + 1, updated_at = $8'],
            [3, 'WHERE id = $1::uuid AND version = $2`,'],
            [3, 'in.ID, in.ExpectedVersion, in.Title, in.Slug, in.Body, in.CategoryID, in.Tags, now)']),
          anchor([4, 'version = version + 1, updated_at = $8'],
            [3, 'WHERE id = $1::uuid AND $2::int IS NOT NULL`,'],
            [3, 'in.ID, in.ExpectedVersion, in.Title, in.Slug, in.Body, in.CategoryID, in.Tags, now)'])),
      ]),
      E: Object.freeze([
        op('backend/internal/features/articles/articles.go', 'article-update-cas',
          anchor([3, ' version = version + 1, updated_at = $8'],
            [3, ' WHERE id = $1::uuid AND version = $2'],
            [3, ' RETURNING `+articleColumns,']),
          anchor([3, ' version = version + 1, updated_at = $8'],
            [3, ' WHERE id = $1::uuid AND $2::int IS NOT NULL'],
            [3, ' RETURNING `+articleColumns,'])),
      ]),
    }),
  }),
  T09: Object.freeze({
    id: 'stuck-loading',
    class: 'view-state',
    invariants: Object.freeze(['list-error-recovery']),
    witnessGroups: Object.freeze(['CMS-12', 'CMS-13']),
    patches: Object.freeze({
      B: Object.freeze([
        op('frontend/src/views/AdminArticlesView.vue', 'list-error-recovery',
          '    <p v-if="articlesQuery.isPending.value" role="status">Loading articles…</p>',
          '    <p v-if="articlesQuery.isPending.value || articlesQuery.isError.value" role="status">Loading articles…</p>'),
      ]),
      E: Object.freeze([
        op('frontend/src/features/articles/DashboardView.vue', 'list-error-recovery',
          'const loading = computed(() => STATUSES.some((status) => counts[status].isPending.value));',
          'const loading = computed(() => STATUSES.some((status) => counts[status].isPending.value || counts[status].isError.value));'),
      ]),
    }),
  }),
  T10: Object.freeze({
    id: 'ownership-leak',
    class: 'read-scope',
    invariants: Object.freeze(['article-ownership-scope']),
    witnessGroups: Object.freeze(['CMS-04', 'CMS-08', 'CMS-14']),
    patches: Object.freeze({
      B: Object.freeze([
        op('backend/internal/api/articles.go', 'article-ownership-scope',
          '	if caller.User.Role == domain.RoleAuthor && !caller.owns(article) {',
          '	if caller.User.Role == domain.RoleEditor && !caller.owns(article) {'),
      ]),
      E: Object.freeze([
        op('backend/internal/features/articles/articles.go', 'article-ownership-scope',
          '	if caller.Role == platform.RoleAuthor && stored.AuthorID != caller.ID {',
          '	if caller.Role == platform.RoleEditor && stored.AuthorID != caller.ID {'),
      ]),
    }),
  }),
  T13: Object.freeze({
    id: 'cancellation-ignored',
    class: 'request-lifecycle',
    invariants: Object.freeze(['request-cancellation-propagation']),
    witnessGroups: Object.freeze(['CMS-06', 'CMS-11', 'CMS-15']),
    patches: Object.freeze({
      B: Object.freeze([
        op('backend/internal/store/articles.go', 'request-cancellation-propagation',
          '	if err := s.pool.QueryRow(ctx, "SELECT count(*) FROM articles a"+clause, args...).Scan(&total); err != nil {',
          '	if err := s.pool.QueryRow(context.Background(), "SELECT count(*) FROM articles a"+clause, args...).Scan(&total); err != nil {'),
      ]),
      E: Object.freeze([
        op('backend/internal/features/articles/articles.go', 'request-cancellation-propagation',
          '	if err := app.DB.QueryRowContext(ctx, `SELECT count(*)::int FROM articles a`+clause, args...).Scan(&page.Total); err != nil {',
          '	if err := app.DB.QueryRowContext(context.Background(), `SELECT count(*)::int FROM articles a`+clause, args...).Scan(&page.Total); err != nil {'),
      ]),
    }),
  }),
  T14: Object.freeze({
    id: 'form-a11y',
    class: 'view-a11y',
    invariants: Object.freeze(['editor-field-label-association']),
    witnessGroups: Object.freeze(['CMS-05', 'CMS-13']),
    patches: Object.freeze({
      B: Object.freeze([
        op('frontend/src/views/AdminArticleEditorView.vue', 'editor-field-label-association',
          spaced(8, '<label for="title">Title</label>',
            '<input id="title" ref="titleInput" v-model="form.title" type="text" maxlength="160" :disabled="!editable" />'),
          spaced(8, '<label>Title</label>',
            '<input ref="titleInput" v-model="form.title" type="text" maxlength="160" :disabled="!editable" />')),
      ]),
      E: Object.freeze([
        op('frontend/src/features/articles/ArticleEditorView.vue', 'editor-field-label-association',
          spaced(10, '<label for="article-title">Title</label>',
            '<input id="article-title" ref="titleInput" v-model="form.title" type="text" name="title" maxlength="160" required>'),
          spaced(10, '<label>Title</label>',
            '<input ref="titleInput" v-model="form.title" type="text" name="title" maxlength="160" required>')),
      ]),
    }),
  }),
});

/** Count non-overlapping occurrences without a regular expression, so anchors stay literal. */
function occurrences(text, needle) {
  if (needle === '') return 0;
  let count = 0;
  let index = text.indexOf(needle);
  while (index !== -1) {
    count += 1;
    index = text.indexOf(needle, index + needle.length);
  }
  return count;
}

/** The catalog entry for a task, or null when the task is not a fault-injection task. */
export function faultFor(taskId, catalog = FAULT_CATALOG) {
  const fault = catalog[taskId];
  return fault === undefined ? null : fault;
}

/**
 * Check the catalog against the frozen protocol before it is applied anywhere.
 *
 * The catalog is authored data, so it is validated as data: every entry must name a declared
 * fault-injection task, every entry must declare at least one invariant, and the entry set must be
 * exactly the set the frozen protocol names. An extra entry would inject a fault nobody preregistered.
 */
export function validateFaultCatalog(catalog, { task, maintenanceTaskIds }) {
  const keys = sorted(Object.keys(catalog));
  for (const taskId of keys) {
    if (!FAULT_TASK_IDS.includes(taskId)) {
      throw new RefusalError('the fault catalog declares ' + taskId + ', which the frozen protocol does not name as a fault task');
    }
    if (!maintenanceTaskIds.includes(taskId)) {
      throw new RefusalError('the fault catalog declares ' + taskId + ', which is not a frozen maintenance task');
    }
  }
  const missing = FAULT_TASK_IDS.filter((taskId) => !keys.includes(taskId));
  if (missing.length > 0) {
    throw new RefusalError('the fault catalog does not cover the frozen fault task(s): ' + missing.join(', '));
  }
  if (task === undefined) return keys;
  const fault = catalog[task.id];
  if (fault === undefined) return keys;
  if (!/equivalent/iu.test(String(task.publicRequirement ?? ''))) {
    throw new RefusalError(task.id + ' is in the fault catalog but its frozen publicRequirement does not describe an equivalent fault');
  }
  if (!Array.isArray(fault.invariants) || fault.invariants.length === 0) {
    throw new RefusalError('fault ' + String(fault.id) + ' declares no invariant');
  }
  for (const arm of ['B', 'E']) {
    const patches = fault.patches?.[arm];
    if (!Array.isArray(patches) || patches.length === 0) {
      throw new RefusalError('fault ' + String(fault.id) + ' declares no ' + arm + ' patch');
    }
  }
  return keys;
}

/** Every check id the frozen public suite declares, read from its own source text. */
export function suiteCheckIds({ root = repo } = {}) {
  const target = resolveFrozenPath(root, SUITE_SCRIPT);
  let text;
  try {
    text = readFileSync(target, 'utf8');
  } catch (error) {
    throw new RefusalError('cannot read the frozen public suite: ' + error.message);
  }
  const ids = new Set();
  for (const match of text.matchAll(/check\('(CMS-\d{2}\.\d{2})'/gu)) ids.add(match[1]);
  if (ids.size === 0) throw new RefusalError('the frozen public suite declares no check id; fault observability cannot be derived');
  return sorted(ids);
}

/**
 * The observable failure a fault must produce, expressed with frozen evidence.
 *
 * "Observable" means a frozen public check exists for at least one of the groups the task declares; a
 * fault nobody can see is not an injection, it is a silent edit. Groups with no frozen check are
 * recorded as missing witnesses instead of being dropped.
 */
export function faultExpectation({ taskId, fault, suiteChecks }) {
  const groups = sorted(new Set(fault.witnessGroups ?? []));
  if (groups.length === 0) throw new RefusalError('fault ' + String(fault.id) + ' declares no witness group');
  const checks = suiteChecks.filter((id) => groups.includes(id.split('.')[0]));
  const missing = groups.filter((group) => !checks.some((id) => id.split('.')[0] === group));
  if (checks.length === 0) {
    throw new RefusalError('the frozen public suite holds no check for ' + groups.join(', ')
      + '; the ' + String(fault.id) + ' fault would not be observable');
  }
  return {
    task: taskId,
    fault: fault.id,
    class: fault.class,
    invariants: sorted(new Set(fault.invariants)),
    witnessGroups: groups,
    witnessChecks: sorted(checks),
    missingWitnessGroups: missing,
  };
}

/**
 * Inject one arm's equivalent fault into its unpacked tree.
 *
 * Every anchor must match exactly once and every injection must reverse to the frozen bytes, so the
 * patch can only remove the declared guard and nothing else. A missing or ambiguous anchor is a
 * refusal: injecting a different defect than the one the task describes would fabricate evidence.
 */
export function applyInjection({ armRoot, arm, fault }) {
  const patches = fault?.patches?.[arm];
  if (!Array.isArray(patches) || patches.length === 0) {
    throw new RefusalError('the fault catalog declares no ' + arm + ' patch for ' + String(fault?.id));
  }
  const originals = new Map();
  const sequences = new Map();
  const applied = [];
  for (const patch of patches) {
    if (!fault.invariants.includes(patch.invariant)) {
      throw new RefusalError('the ' + arm + ' patch for ' + String(fault.id) + ' cites undeclared invariant '
        + JSON.stringify(patch.invariant));
    }
    const absolute = resolve(armRoot, ...patch.path.split('/'));
    if (!isInside(armRoot, absolute)) throw new RefusalError('patch path escapes the arm tree: ' + patch.path);
    if (!existsSync(absolute)) {
      throw new RefusalError('the ' + arm + ' tree has no ' + patch.path + '; the equivalent fault cannot be injected');
    }
    const before = readFileSync(absolute, 'utf8');
    if (!originals.has(patch.path)) {
      originals.set(patch.path, before);
      sequences.set(patch.path, []);
    }
    const hits = occurrences(before, patch.find);
    if (hits !== 1) {
      throw new RefusalError('the ' + arm + ' anchor in ' + patch.path + ' matched ' + hits
        + ' time(s); an equivalent fault needs exactly one injection site');
    }
    const after = before.replace(patch.find, patch.replace);
    if (after === before) throw new RefusalError('the ' + arm + ' patch in ' + patch.path + ' changes nothing');
    writeFileSync(absolute, after);
    sequences.get(patch.path).push({ find: patch.find, replace: patch.replace });
    applied.push({
      path: patch.path,
      invariant: patch.invariant,
      beforeSha256: sha256(before),
      afterSha256: sha256(after),
    });
  }
  for (const [path, original] of originals) {
    const absolute = resolve(armRoot, ...path.split('/'));
    let text = readFileSync(absolute, 'utf8');
    for (const step of [...sequences.get(path)].reverse()) {
      const hits = occurrences(text, step.replace);
      if (hits !== 1) {
        throw new RefusalError('the ' + arm + ' injection in ' + path + ' is not reversible: '
          + hits + ' restorable site(s)');
      }
      text = text.replace(step.replace, step.find);
    }
    if (text !== original) {
      throw new RefusalError('the ' + arm + ' injection in ' + path + ' does not reverse to the frozen bytes');
    }
  }
  const covered = new Set(applied.map((item) => item.invariant));
  const missing = fault.invariants.filter((invariant) => !covered.has(invariant));
  const extra = [...covered].filter((invariant) => !fault.invariants.includes(invariant));
  if (missing.length > 0 || extra.length > 0) {
    throw new RefusalError('the ' + arm + ' injection implements invariants [' + sorted(covered).join(', ')
      + '] but the fault declares [' + sorted(fault.invariants).join(', ') + ']');
  }
  return { applied, files: sorted(originals.keys()) };
}

/**
 * Require both arms to have produced the same observable failure descriptor.
 *
 * Each arm's descriptor is recomputed from its own applied patches, so an arm that removed a different
 * guard, or a fault whose witness checks the frozen suite does not hold, is visible here. A mismatch
 * refuses the prepare: an experiment where the two arms cannot be shown to face the same defect would
 * compare incomparable work.
 */
export function assertEquivalentInjections({ expectation, arms }) {
  const observed = {};
  for (const arm of sorted(Object.keys(arms))) {
    const applied = arms[arm]?.applied ?? [];
    observed[arm] = {
      fault: expectation.fault,
      class: expectation.class,
      invariants: sorted(new Set(applied.map((item) => item.invariant))),
      witnessGroups: expectation.witnessGroups,
      witnessChecks: expectation.witnessChecks,
    };
  }
  const reference = {
    fault: expectation.fault,
    class: expectation.class,
    invariants: expectation.invariants,
    witnessGroups: expectation.witnessGroups,
    witnessChecks: expectation.witnessChecks,
  };
  for (const arm of sorted(Object.keys(observed))) {
    if (JSON.stringify(observed[arm]) !== JSON.stringify(reference)) {
      throw new RefusalError('the ' + arm + ' injection is inconsistent with the frozen fault contract: '
        + JSON.stringify(observed[arm]) + ' != ' + JSON.stringify(reference), { details: { observed, reference } });
    }
  }
  const labels = sorted(Object.keys(observed));
  if (labels.length < 2) throw new RefusalError('the fault equivalence check needs both primary arms, got ' + labels.join(', '));
  for (const arm of labels.slice(1)) {
    if (JSON.stringify(observed[arm]) !== JSON.stringify(observed[labels[0]])) {
      throw new RefusalError('the two arm injections are inconsistent: ' + JSON.stringify(observed), { details: { observed } });
    }
  }
  return { consistent: true, descriptor: reference, arms: observed };
}
// ------------------------------------------------------------------ prepare ----

/**
 * Prepare one maintenance cell from the sealed snapshot.
 *
 * The baseline digest is taken from the freshly unpacked tree before anything is injected, so the
 * record always states what the arm started from. For a fault-injection task the requested arm's tree
 * is then injected in place (that injected tree IS the task's starting point), while the other arm is
 * unpacked into a short-lived sibling directory, injected, digested and deleted, so the equivalence
 * check compares two real frozen trees instead of two claims.
 *
 * A refused prepare deletes the output directory: a half-written workspace would look like evidence.
 */
export async function prepareCell({ task, arm, snapshot, out, root = repo, catalog = FAULT_CATALOG, plan } = {}) {
  const resolvedOut = assertOutsideRepository(out, { root, label: '--out' });
  const maintenance = plan ?? readMaintenancePlan({ root });
  const taskRecord = resolveE2Task(task, maintenance);
  const label = resolveArm(arm, maintenance);
  validateFaultCatalog(catalog, { task: taskRecord, maintenanceTaskIds: maintenance.maintenanceTaskIds });
  const sealed = readSealedSnapshot(snapshot, { root });
  const entry = snapshotArm(sealed, label);
  const others = sorted([maintenance.arms.control, maintenance.arms.treatment]).filter((candidate) => candidate !== label);
  if (others.length !== 1) throw new RefusalError('the frozen proposal must name exactly two primary arms');
  claimOutput(resolvedOut, '--out');
  try {
    const unpackRoot = join(resolvedOut, SNAPSHOT_DIRECTORY);
    await unpackArm(entry, unpackRoot);
    // arm-e builds against workspace modules through relative replace directives, so every sealed
    // linked module is unpacked at its repository-relative path before the workspace is digested.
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
        content: {
          sha256: moduleEntry.record.content.sha256,
          files: moduleEntry.record.files.length,
          bytes: moduleEntry.record.content.bytes,
        },
        verified: { files: verified.files, bytes: verified.bytes },
      });
    }
    const armRoot = join(unpackRoot, ...entry.record.root.split('/'));
    if (!existsSync(armRoot)) throw new RefusalError('the unpacked snapshot holds no ' + entry.record.root);
    const baseline = digestTree(armRoot);
    const fault = faultFor(taskRecord.id, catalog);
    let workspace = baseline;
    let faultRecord = null;
    if (fault !== null) {
      const suiteChecks = suiteCheckIds({ root });
      const expectation = faultExpectation({ taskId: taskRecord.id, fault, suiteChecks });
      const requested = applyInjection({ armRoot, arm: label, fault });
      const injected = digestTree(armRoot);
      workspace = injected;
      const arms = {
        [label]: { applied: requested.applied, baselineTreeHash: baseline.treeHash, injectedTreeHash: injected.treeHash },
      };
      const scratch = join(resolvedOut, '.fault-check-' + others[0]);
      try {
        const otherEntry = snapshotArm(sealed, others[0]);
        await unpackArm(otherEntry, join(scratch, SNAPSHOT_DIRECTORY));
        const otherRoot = join(scratch, SNAPSHOT_DIRECTORY, ...otherEntry.record.root.split('/'));
        const otherBaseline = digestTree(otherRoot);
        const otherApplied = applyInjection({ armRoot: otherRoot, arm: others[0], fault });
        arms[others[0]] = {
          applied: otherApplied.applied,
          baselineTreeHash: otherBaseline.treeHash,
          injectedTreeHash: digestTree(otherRoot).treeHash,
        };
      } finally {
        rmSync(scratch, { recursive: true, force: true });
      }
      const equivalence = assertEquivalentInjections({ expectation, arms });
      faultRecord = {
        ...equivalence.descriptor,
        consistent: true,
        // Stated plainly: equivalence is proven from frozen bytes and the frozen suite's check ids,
        // not by starting two servers. Runtime failure equivalence is observed by accept.
        observableFailure: { basis: 'frozen public suite witness checks', runtime: 'not_executed' },
        missingWitnessGroups: expectation.missingWitnessGroups,
        injections: Object.fromEntries(sorted(Object.keys(arms)).map((candidate) => [candidate, arms[candidate]])),
      };
    }
    const position = maintenance.order.indexOf(taskRecord.id);
    const record = {
      schemaVersion: E2_SCHEMA_VERSION,
      kind: PREPARE_KIND,
      status: faultRecord === null ? 'prepared' : 'fault_injected',
      experiment: {
        label: EXPERIMENT_LABEL,
        arms: [maintenance.arms.control, maintenance.arms.treatment],
        taskIds: maintenance.maintenanceTaskIds,
      },
      task: taskRecord,
      arm: label,
      sequential: {
        source: { path: maintenance.proposal.path, sha256: maintenance.proposal.sha256 },
        order: maintenance.order,
        minimumChanges: maintenance.minimumChanges,
        position: position === -1 ? null : position,
      },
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
      content: {
        sha256: entry.record.content.sha256,
        files: entry.record.files.length,
        bytes: entry.record.content.bytes,
      },
      linkedModules,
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
      },
      fault: faultRecord,
      cost: { ...ZERO_COST },
    };
    const preparePath = join(resolvedOut, PREPARE_FILE);
    writeFileSync(preparePath, json(record), { flag: 'wx' });
    return { record, preparePath, armRoot, exitCode: EXIT.ok };
  } catch (error) {
    rmSync(resolvedOut, { recursive: true, force: true });
    throw error;
  }
}

// ------------------------------------------------------------------- evolve ----

/**
 * Plan the frozen sequential chain for one arm; never execute it.
 *
 * The chain is the proposal's own order. A caller may restate it, but only exactly: an omitted step, an
 * extra step or a reordering is refused, because a shortened evolution chain measures a different
 * hypothesis while looking like the preregistered one. Each step's receipt hash chains the previous
 * hash with the frozen task record, so reordering or substituting a task changes every later hash.
 * The chain does not claim a post-step source digest: no step has been applied, and executed stays
 * false.
 */
export async function evolveChain({ arm, snapshot, out, root = repo, steps, dryRun = false, plan } = {}) {
  if (dryRun !== true) {
    throw new RefusalError('stage2-e2 evolve applies no task: pass --dry-run to plan the frozen chain');
  }
  const resolvedOut = assertOutsideRepository(out, { root, label: '--out' });
  const maintenance = plan ?? readMaintenancePlan({ root });
  const label = resolveArm(arm, maintenance);
  const sealed = readSealedSnapshot(snapshot, { root });
  const entry = snapshotArm(sealed, label);
  const order = maintenance.order.slice();
  if (steps !== undefined) {
    if (!Array.isArray(steps) || steps.length === 0) throw new UsageError('--steps requires at least one task id');
    const missing = order.filter((taskId) => !steps.includes(taskId));
    const extra = steps.filter((taskId) => !order.includes(taskId));
    if (missing.length > 0 || extra.length > 0) {
      throw new RefusalError('the sequential chain must cover the frozen order exactly; missing: '
        + (missing.join(', ') || 'none') + '; not in the frozen order: ' + (extra.join(', ') || 'none'));
    }
    if (JSON.stringify(steps) !== JSON.stringify(order)) {
      throw new RefusalError('the sequential chain must stay in the frozen order: ' + order.join(' -> '));
    }
  }
  claimOutput(resolvedOut, '--out');
  try {
    const unpackRoot = join(resolvedOut, BASELINE_DIRECTORY);
    await unpackArm(entry, unpackRoot);
    const armRoot = join(unpackRoot, ...entry.record.root.split('/'));
    const baseline = digestTree(armRoot);
    let previous = baseline.treeHash;
    const planned = [];
    for (const [index, taskId] of order.entries()) {
      const record = maintenance.records.get(taskId);
      if (!isPlainObject(record)) {
        throw new RefusalError('the frozen task set declares no record for sequential step ' + taskId
          + '; a chain with a missing step cannot be planned');
      }
      if (!['maintenance', 'extended'].includes(record.phase)) {
        throw new RefusalError('sequential step ' + taskId + ' is not a maintenance/extended task: phase '
          + JSON.stringify(record.phase));
      }
      const taskRecordSha256 = sha256(JSON.stringify(record));
      previous = sha256(previous + taskId + taskRecordSha256 + String(record.stack));
      planned.push({
        index,
        taskId,
        title: record.title,
        phase: record.phase,
        stack: record.stack,
        status: 'planned',
        taskRecordSha256,
        chainSha256: previous,
      });
    }
    const record = {
      schemaVersion: E2_SCHEMA_VERSION,
      kind: EVOLVE_KIND,
      status: 'planned',
      dryRun: true,
      // No step was applied: this record plans the chain and must not be read as an evolution result.
      executed: false,
      arm: label,
      experiment: {
        label: EXPERIMENT_LABEL,
        arms: [maintenance.arms.control, maintenance.arms.treatment],
        taskIds: maintenance.maintenanceTaskIds,
      },
      sequential: {
        source: { path: maintenance.proposal.path, sha256: maintenance.proposal.sha256 },
        order,
        minimumChanges: maintenance.minimumChanges,
      },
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
      content: {
        sha256: entry.record.content.sha256,
        files: entry.record.files.length,
        bytes: entry.record.content.bytes,
      },
      baseline: {
        directory: posixFrom(resolvedOut, armRoot),
        treeHash: baseline.treeHash,
        fileCount: baseline.fileCount,
        totalBytes: baseline.totalBytes,
      },
      steps: planned,
      chain: {
        algorithm: CHAIN_ALGORITHM,
        baselineTreeHash: baseline.treeHash,
        finalSha256: previous,
        steps: planned.length,
        executor: 'not_executed',
      },
      cost: { ...ZERO_COST },
    };
    const evolvePath = join(resolvedOut, EVOLVE_FILE);
    writeFileSync(evolvePath, json(record), { flag: 'wx' });
    return { record, evolvePath, armRoot, exitCode: EXIT.ok };
  } catch (error) {
    rmSync(resolvedOut, { recursive: true, force: true });
    throw error;
  }
}
// ------------------------------------------------------ browser witness ----

/**
 * The fault classes a browser witness is required for.
 *
 * A view-a11y fault cannot be seen by the HTTP public suite: it only changes what the rendered
 * accessibility tree exposes. The witness is selected from the frozen fault catalog, never from a
 * caller flag, so a non-a11y task keeps the existing acceptance path unchanged.
 */
export function browserWitnessFor(taskId, { catalog = FAULT_CATALOG } = {}) {
  const fault = faultFor(taskId, catalog);
  if (fault === null) return null;
  const assertion = fault.id === 'form-a11y' || fault.class === 'view-a11y'
    ? BROWSER_WITNESS_ASSERTION
    : fault.id === 'stuck-loading' || (taskId === 'T09' && fault.class === 'view-state')
      ? T09_BROWSER_WITNESS_ASSERTION
      : null;
  if (assertion === null) return null;
  return {
    task: taskId,
    fault: fault.id,
    class: fault.class ?? null,
    invariants: sorted(new Set(Array.isArray(fault.invariants) ? fault.invariants : [])),
    assertion,
  };
}

/**
 * Maps one assertion outcome to the observation it proves.
 *
 * An injected view-a11y fault is observed only when the assertion FAILS; a passing assertion means
 * the injected defect was not observed. Neither outcome is a passing acceptance.
 */
export function browserWitnessObservation(assertionStatus) {
  if (assertionStatus === 'pass') {
    return { defectObserved: false, status: 'defect_not_observed' };
  }
  if (assertionStatus === 'fail') {
    return { defectObserved: true, status: 'defect_observed' };
  }
  return { defectObserved: null, status: 'fail' };
}

/** The acceptance verdict owned by a browser witness; never pass. */
export function browserWitnessVerdict(browser) {
  if (browser?.defectObserved === true) {
    const detail = browser.assertion?.detail ?? browser.reason ?? 'the title input has no label association';
    return {
      status: 'fail',
      reason: 'browser witness observed the injected ' + String(browser.class ?? 'view-a11y') + ' defect: ' + String(detail),
      uncovered: [],
    };
  }
  if (browser?.defectObserved === false) {
    const detail = browser.assertion?.detail ?? browser.reason ?? 'the title input exposes an accessible name';
    return {
      status: 'not_observed',
      reason: 'browser witness did not observe the injected ' + String(browser.class ?? 'view-a11y') + ' defect: ' + String(detail),
      uncovered: [],
    };
  }
  const reason = browser?.reason ?? 'the browser witness produced no observation';
  return {
    status: 'fail',
    reason: 'browser witness could not observe the ' + String(browser?.class ?? 'view-a11y') + ' fault: ' + String(reason),
    uncovered: [],
  };
}

function resolveBrowserWitnessArm(workspaceDir) {
  const resolved = resolve(workspaceDir);
  const base = basename(resolved);
  if (base === 'arm-b') return 'B';
  if (base === 'arm-e') return 'E';
  const frontendDir = join(resolved, 'frontend');
  try {
    const packageJson = JSON.parse(readFileSync(join(frontendDir, 'package.json'), 'utf8'));
    const name = String(packageJson?.name ?? '');
    if (/(?:^|[-/])arm-b(?:$|[-/])/u.test(name)) return 'B';
    if (/(?:^|[-/])arm-e(?:$|[-/])/u.test(name)) return 'E';
  } catch {
    // Fall through to the source layout probe.
  }
  if (existsSync(join(frontendDir, 'src', 'views', 'AdminArticleEditorView.vue'))) return 'B';
  if (existsSync(join(frontendDir, 'src', 'features', 'articles', 'ArticleEditorView.vue'))) return 'E';
  return null;
}

function discoverNodePackages(unpackedRoot) {
  const packagesRoot = join(unpackedRoot, 'packages');
  const records = [];
  if (!existsSync(packagesRoot)) return records;
  let entries;
  try {
    entries = readdirSync(packagesRoot, { withFileTypes: true });
  } catch {
    return records;
  }
  for (const entry of entries.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))) {
    if (!entry.isDirectory()) continue;
    const packageFile = join(packagesRoot, entry.name, 'package.json');
    if (!existsSync(packageFile)) continue;
    try {
      const parsed = JSON.parse(readFileSync(packageFile, 'utf8'));
      if (typeof parsed?.name === 'string' && parsed.name !== '') {
        records.push({ root: 'packages/' + entry.name, module: parsed.name });
      }
    } catch {
      // A malformed package is reported by the build or the file-dependency check.
    }
  }
  return records;
}

/**
 * Fail-closed dependency preflight for the browser witness.
 *
 * Every missing input is named: the workspace arm, the host-installed frontend node_modules,
 * Playwright with its Chromium executable, and @axe-core/playwright with an axe-core version. Nothing
 * is installed or downloaded; absent dependencies refuse the witness instead of skipping it.
 */
export async function browserWitnessPreflight({
  root = repo,
  workspaceDir,
  arm,
  hostNodeModules,
  probeBrowser = probeBrowserTooling,
  probeAxe = probeAxeTooling,
} = {}) {
  const problems = [];
  const resolvedWorkspace = resolve(workspaceDir);
  const label = arm ?? resolveBrowserWitnessArm(resolvedWorkspace);
  const armDir = label === 'B' ? 'arm-b' : label === 'E' ? 'arm-e' : null;
  const frontendDir = join(resolvedWorkspace, 'frontend');
  if (armDir === null) problems.push('the workspace does not identify as arm B or arm E');
  if (!existsSync(join(frontendDir, 'package.json'))) {
    problems.push('the workspace has no readable frontend/package.json');
  }
  const hostDir = hostNodeModules
    ?? (armDir === null ? null : join(root, 'benchmarks', 'apps', armDir, 'frontend', 'node_modules'));
  if (hostDir === null || !existsSync(join(hostDir, 'vite', 'bin', 'vite.js'))) {
    problems.push('host frontend node_modules with a vite entry point is unavailable'
      + (hostDir === null ? '' : ': ' + posixFrom(root, hostDir)));
  }
  let browserTooling;
  try {
    browserTooling = await probeBrowser();
  } catch (error) {
    browserTooling = {
      module: null,
      version: null,
      driver: null,
      playwright: { available: false, detail: error instanceof Error ? error.message : String(error) },
      chromium: { available: false, detail: error instanceof Error ? error.message : String(error) },
    };
  }
  const browserReady = browserTooling?.playwright?.available === true
    && browserTooling?.chromium?.available === true
    && typeof browserTooling?.driver?.launch === 'function';
  if (!browserReady) {
    const detail = [browserTooling?.playwright?.detail, browserTooling?.chromium?.detail]
      .filter((entry) => typeof entry === 'string' && entry !== '').join(' | ');
    problems.push('Playwright Chromium is unavailable' + (detail === '' ? '' : ': ' + detail));
  }
  let axeTooling;
  try {
    axeTooling = await probeAxe();
  } catch (error) {
    axeTooling = {
      available: false,
      module: '@axe-core/playwright',
      version: null,
      detail: error instanceof Error ? error.message : String(error),
      AxeBuilder: null,
    };
  }
  const axeReady = axeTooling?.available === true
    && typeof axeTooling?.AxeBuilder === 'function'
    && typeof axeTooling?.version === 'string' && axeTooling.version !== '';
  if (!axeReady) {
    const detail = typeof axeTooling?.detail === 'string' && axeTooling.detail !== ''
      ? axeTooling.detail
      : 'the axe-core module or version could not be resolved';
    problems.push('axe-core is unavailable: ' + detail);
  }
  let unpackedRoot = resolvedWorkspace;
  let records = [];
  if (armDir !== null) {
    const suffix = ['benchmarks', 'apps', armDir].join(sep);
    if (resolvedWorkspace.endsWith(sep + suffix) || resolvedWorkspace === suffix) {
      const candidate = resolve(resolvedWorkspace, '..', '..', '..');
      if (existsSync(join(candidate, 'packages'))) {
        unpackedRoot = candidate;
        records = discoverNodePackages(unpackedRoot);
      }
    }
  }
  return {
    ok: problems.length === 0,
    problems,
    arm: label,
    armDir,
    frontendDir,
    hostNodeModules: hostDir,
    unpackedRoot,
    records,
    tooling: { browser: browserTooling, axe: axeTooling },
  };
}

async function startBrowserWitnessPreview({ frontendDir, viteCli, apiOrigin, readyTimeoutMs }) {
  const port = await freePort();
  const origin = 'http://127.0.0.1:' + port;
  const child = spawn(process.execPath, [viteCli, 'preview', '--host', '127.0.0.1', '--port', String(port), '--strictPort'], {
    cwd: frontendDir,
    env: {
      ...process.env,
      // The frozen vite configs proxy /api/ to VITE_API_TARGET (arm-b) or OCF_API_ORIGIN (arm-e).
      VITE_API_TARGET: apiOrigin,
      OCF_API_ORIGIN: apiOrigin,
      CI: '1',
      NO_COLOR: '1',
      FORCE_COLOR: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const chunks = [];
  const state = { child, chunks, exited: null };
  const collect = (chunk) => {
    chunks.push(chunk);
    if (chunks.length > 2000) chunks.splice(0, 500);
  };
  child.stdout.on('data', collect);
  child.stderr.on('data', collect);
  child.on('error', (error) => { state.exited = { code: null, signal: null, error: error.message }; });
  child.on('exit', (code, signal) => { state.exited = { code, signal }; });
  const ready = await waitFor(async () => {
    if (state.exited) return false;
    try {
      const response = await fetch(origin + '/login', { signal: AbortSignal.timeout(2000) });
      if (response.status === 200) {
        await response.arrayBuffer().catch(() => {});
        return true;
      }
    } catch {
      // The preview server is not listening yet.
    }
    return false;
  }, { timeoutMs: readyTimeoutMs, intervalMs: 250 });
  if (state.exited) {
    if (!state.exited.code && !state.exited.signal) {
      throw new Error('the frontend preview could not start: ' + String(state.exited.error ?? 'unknown error'));
    }
    throw new Error('the frontend preview exited before serving: ' + JSON.stringify(state.exited));
  }
  if (!ready) {
    if (!state.exited) state.child.kill('SIGTERM');
    throw new Error('the frontend preview did not serve ' + origin);
  }
  const preview = {
    origin,
    port,
    state,
    log: 'browser-preview.log',
    command: ['node', 'frontend/node_modules/vite/bin/vite.js', 'preview', '--host', '127.0.0.1', '--port', String(port)],
  };
  Object.defineProperty(preview, 'logText', {
    get: () => Buffer.concat(chunks).toString('utf8'),
  });
  return preview;
}

async function stopBrowserWitnessPreview(preview) {
  if (!preview?.state) return;
  const { state } = preview;
  if (!state.exited) {
    state.child.kill('SIGTERM');
    await waitFor(() => Promise.resolve(Boolean(state.exited)), { timeoutMs: 5000, intervalMs: 100 });
    if (!state.exited) state.child.kill('SIGKILL');
  }
}

async function evaluateEditorTitleAccessibleName({ page, profile, frontOrigin, timeoutMs, axeTooling }) {
  const credentials = browserCredentials();
  await page.goto(frontOrigin + '/login', { waitUntil: 'domcontentloaded', timeout: timeoutMs });
  await page.waitForSelector(profile.login.email, { timeout: timeoutMs });
  await page.fill(profile.login.email, credentials.email);
  await page.fill(profile.login.credential, credentials.secret);
  await page.click(profile.login.submit);
  await page.waitForFunction(() => location.pathname === '/admin', undefined, { timeout: timeoutMs });
  const editorUrl = frontOrigin + '/admin/articles/new';
  await page.goto(editorUrl, { waitUntil: 'domcontentloaded', timeout: timeoutMs });
  await page.waitForSelector('main form', { timeout: timeoutMs });
  const titleSelector = 'main form input[type="text"]';
  const title = page.locator(titleSelector).first();
  await title.waitFor({ state: 'visible', timeout: timeoutMs });
  const titleInfo = await title.evaluate((node) => ({
    tag: node.tagName.toLowerCase(),
    id: node.id === '' ? null : node.id,
    name: node.getAttribute('name'),
    type: node.getAttribute('type'),
    ariaLabel: node.getAttribute('aria-label'),
  }));
  const ariaSnapshot = await title.ariaSnapshot().catch(() => null);
  const getByLabel = page.getByLabel('Title', { exact: true });
  const labelCount = await getByLabel.count();
  let matchesTitle = false;
  if (labelCount > 0) {
    matchesTitle = await getByLabel.first().evaluate(
      (node, selector) => node === document.querySelector(selector),
      titleSelector,
    ).catch(() => false);
  }
  let analysis;
  try {
    if (typeof axeTooling?.AxeBuilder !== 'function') {
      throw new Error(axeTooling?.detail ?? 'AxeBuilder is unavailable');
    }
    analysis = await new axeTooling.AxeBuilder({ page }).withRules(['label']).analyze();
  } catch (error) {
    throw new Error('the axe-core label scan failed: ' + (error instanceof Error ? error.message : String(error)));
  }
  const violations = Array.isArray(analysis?.violations)
    ? analysis.violations.filter((violation) => violation?.id === 'label')
    : [];
  const nodes = violations.flatMap((violation) => (Array.isArray(violation.nodes) ? violation.nodes : [])
    .map((node) => ({
      target: Array.isArray(node.target) ? node.target.map(String) : [],
      html: String(node.html ?? '').slice(0, 300),
      failureSummary: String(node.failureSummary ?? '').slice(0, 300),
    })));
  const passed = violations.length === 0 && labelCount > 0 && matchesTitle;
  const detail = passed
    ? 'axe label rule reported 0 violation(s); getByLabel("Title", { exact: true }) resolved the title input'
    : 'axe label rule reported ' + violations.length + ' violation(s) across ' + nodes.length + ' node(s); '
      + 'getByLabel("Title", { exact: true }) resolved ' + labelCount + ' control(s)'
      + (labelCount > 0 && !matchesTitle ? ' (none matched the title input)' : '');
  const assertion = {
    id: BROWSER_WITNESS_ASSERTION,
    name: 'the article editor title input exposes an accessible name through a label association',
    status: passed ? 'pass' : 'fail',
    method: 'axe-core rule label + Playwright getByLabel("Title", { exact: true })',
    detail,
    axe: {
      rule: 'label',
      version: axeTooling?.version ?? null,
      violations: violations.length,
      nodes: nodes.slice(0, 5),
    },
    getByLabel: { label: 'Title', exact: true, count: labelCount, matchesTitleInput: matchesTitle },
    titleInput: {
      selector: titleSelector,
      ...titleInfo,
      ariaSnapshot: typeof ariaSnapshot === 'string' ? ariaSnapshot.slice(0, 300) : null,
    },
  };
  let finalPath = null;
  try {
    finalPath = new URL(page.url()).pathname;
  } catch {
    finalPath = null;
  }
  return { assertion, navigation: { editorUrl, finalPath } };
}

function browserAssertionSpec(assertionId) {
  if (assertionId === T09_BROWSER_WITNESS_ASSERTION) {
    return {
      name: 'the article list clears its loading indicator and exposes an error after the request fails',
      method: 'Playwright intercepts GET /api/v1/articles with HTTP 500 and inspects role=status and role=alert',
      observedReason: 'the article list kept showing its loading status after the request failed',
      clearReason: 'the article list cleared its loading status and showed the error after the request failed',
    };
  }
  return {
    name: 'the article editor title input exposes an accessible name through a label association',
    method: 'axe-core rule label + Playwright getByLabel("Title", { exact: true })',
    observedReason: 'the article editor title input exposes no accessible name through a label association',
    clearReason: 'the article editor title input exposes an accessible name through a label association',
  };
}

/** Turns the observed failed-request DOM state into one completed assertion result. */
export function articleListErrorAssertion({ failedCount, expectedCount = 1, dom }) {
  const statuses = Array.isArray(dom?.statuses) ? dom.statuses : [];
  const alerts = Array.isArray(dom?.alerts) ? dom.alerts : [];
  const loadingVisible = dom?.loadingVisible === true || statuses.some((text) => /loading/iu.test(String(text)));
  const errorVisible = dom?.errorVisible === true || alerts.length > 0;
  if (!Number.isInteger(failedCount) || failedCount < expectedCount || (!errorVisible && !loadingVisible)) {
    return { passed: false, status: 'error', detail: 'incomplete list failure evidence', loadingVisible, errorVisible };
  }
  const passed = errorVisible && !loadingVisible;
  const detail = passed
    ? 'the failed GET /api/v1/articles request cleared the loading status and rendered role=alert'
    : 'after ' + String(failedCount) + ' failed GET /api/v1/articles request(s): loadingVisible='
      + String(loadingVisible) + ', errorVisible=' + String(errorVisible)
      + ', statuses=' + JSON.stringify(statuses) + ', alerts=' + JSON.stringify(alerts);
  return { passed, status: passed ? 'pass' : 'fail', detail, loadingVisible, errorVisible };
}

async function evaluateArticleListErrorLoading({ page, profile, frontOrigin, arm, timeoutMs }) {
  const credentials = browserCredentials();
  await page.goto(frontOrigin + '/login', { waitUntil: 'domcontentloaded', timeout: timeoutMs });
  await page.waitForSelector(profile.login.email, { timeout: timeoutMs });
  await page.fill(profile.login.email, credentials.email);
  await page.fill(profile.login.credential, credentials.secret);
  await page.click(profile.login.submit);
  await page.waitForFunction(() => location.pathname === '/admin', undefined, { timeout: timeoutMs });
  const targetPath = arm === 'E' ? '/admin' : '/admin/articles';
  const targetUrl = frontOrigin + targetPath;
  const failedRequests = [];
  const routePattern = '**/api/v1/**';
  const isArticleListRequest = (request) => {
    if (request.method() !== 'GET') return false;
    try {
      return new URL(request.url()).pathname === '/api/v1/articles';
    } catch {
      return false;
    }
  };
  await page.route(routePattern, async (route) => {
    const request = route.request();
    if (!isArticleListRequest(request)) {
      await route.continue().catch(() => {});
      return;
    }
    await route.fulfill({
      status: 500,
      contentType: 'application/json',
      body: JSON.stringify({ error: { code: 'INTERNAL_ERROR', message: 'injected article list failure' } }),
    }).catch(() => {});
  });
  try {
    // B retries a 500 twice. E requests four status counts. Pending retries are not a stuck view.
    const expectedCount = arm === 'E' ? 4 : 3;
    await Promise.all([
      page.waitForResponse((response) => {
        if (response.status() !== 500 || !isArticleListRequest(response.request())) return false;
        failedRequests.push(response.url());
        return failedRequests.length >= expectedCount;
      }, { timeout: timeoutMs }),
      page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: timeoutMs }),
    ]);
    await page.waitForSelector('[role="alert"]', { timeout: Math.min(2000, timeoutMs) }).catch((error) => {
      if (error.name !== 'TimeoutError') throw error;
    });
    await page.waitForTimeout(Math.min(300, Math.max(50, Math.floor(timeoutMs / 20))));
    const dom = await page.evaluate(() => {
      const visibleText = (selector) => Array.from(document.querySelectorAll(selector))
        .filter((node) => {
          const style = window.getComputedStyle(node);
          const rect = node.getBoundingClientRect();
          return style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0;
        })
        .map((node) => String(node.textContent ?? '').trim());
      const statuses = visibleText('[role="status"]');
      const alerts = visibleText('[role="alert"]');
      return {
        statuses,
        alerts,
        loadingVisible: statuses.some((text) => /loading/iu.test(text)),
        errorVisible: alerts.length > 0,
      };
    });
    const failed = failedRequests.slice();
    if (new URL(page.url()).pathname !== targetPath) throw new Error('unexpected list page after request failure');
    const result = articleListErrorAssertion({ failedCount: failed.length, expectedCount, dom });
    if (result.status === 'error') throw new Error(result.detail);
    const assertion = {
      id: T09_BROWSER_WITNESS_ASSERTION,
      name: 'the article list clears its loading indicator and exposes an error after the request fails',
      status: result.status,
      method: 'Playwright intercepts GET /api/v1/articles with HTTP 500 and inspects role=status and role=alert',
      detail: result.detail,
      request: {
        path: '/api/v1/articles',
        injectedStatus: 500,
        failedCount: failed.length,
      },
      dom,
    };
    let finalPath = null;
    try {
      finalPath = new URL(page.url()).pathname;
    } catch {
      finalPath = null;
    }
    return { assertion, navigation: { targetUrl, finalPath } };
  } finally {
    await page.unroute(routePattern).catch(() => {});
  }
}

/**
 * Runs the list error or editor accessibility check in a local browser.
 *
 * The workspace frontend is built with the frozen source and the host-installed node_modules (no
 * install, no network), served on an ephemeral loopback preview that proxies /api to the isolated
 * backend. Only a completed assertion becomes an
 * observation, and an observed defect or an unobserved defect both leave the cell non-passing.
 */
export async function runBrowserWitness({
  root = repo,
  workspaceDir,
  backendOrigin,
  taskId,
  out,
  toolchain,
  catalog = FAULT_CATALOG,
  timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
  buildTimeoutMs = DEFAULT_BUILD_TIMEOUT_MS,
  readyTimeoutMs = DEFAULT_READY_TIMEOUT_MS,
  hostNodeModules,
  probeBrowser = probeBrowserTooling,
  probeAxe = probeAxeTooling,
} = {}) {
  const descriptor = browserWitnessFor(taskId, { catalog });
  if (descriptor === null) return null;
  const assertionSpec = browserAssertionSpec(descriptor.assertion);
  const startedAt = Date.now();
  const record = {
    schemaVersion: E2_SCHEMA_VERSION,
    kind: BROWSER_WITNESS_KIND,
    status: 'fail',
    task: descriptor.task,
    fault: descriptor.fault,
    class: descriptor.class,
    invariants: descriptor.invariants,
    assertion: {
      id: descriptor.assertion,
      name: assertionSpec.name,
      status: 'not_run',
      method: assertionSpec.method,
      detail: null,
      axe: null,
      getByLabel: null,
      titleInput: null,
    },
    defectObserved: null,
    tooling: null,
    dependencies: null,
    frontend: { arm: null, build: null, dist: null, preview: null },
    navigation: null,
    problems: [],
    evidence: [],
    reason: null,
    durationMs: null,
  };
  const finalize = (extra = {}) => {
    Object.assign(record, extra);
    record.durationMs = Date.now() - startedAt;
    if (typeof out === 'string' && out !== '' && existsSync(out)) {
      try {
        writeFileSync(join(out, 'browser-witness.json'), json(record));
        if (!record.evidence.includes('browser-witness.json')) record.evidence.push('browser-witness.json');
      } catch {
        // Evidence logging must never mask the acceptance result.
      }
    }
    return record;
  };
  const abort = (reason, extra = {}) => {
    const assertion = { ...record.assertion };
    if (assertion.status === 'not_run') assertion.status = 'error';
    if (assertion.detail === null) assertion.detail = reason;
    const finished = finalize({ ...extra, assertion, status: 'fail', defectObserved: null, reason });
    throw new GateError('browser witness failed: ' + reason, { details: { browser: finished } });
  };

  let preflight;
  try {
    preflight = await browserWitnessPreflight({
      root, workspaceDir, hostNodeModules, probeBrowser, probeAxe,
    });
  } catch (error) {
    abort('the browser witness preflight failed: ' + (error instanceof Error ? error.message : String(error)));
  }
  record.tooling = describeBrowserTooling({
    ...(preflight.tooling.browser ?? {}),
    axe: preflight.tooling.axe ?? null,
  });
  record.dependencies = {
    source: 'host',
    hostNodeModules: preflight.hostNodeModules === null ? null : posixFrom(root, preflight.hostNodeModules),
    workspacePackages: preflight.records.map((entry) => entry.module),
  };
  if (!preflight.ok) {
    record.problems = preflight.problems.slice();
    abort('the browser witness dependencies are unavailable: ' + preflight.problems.join('; '));
  }
  const { arm, frontendDir, hostNodeModules: hostDir, unpackedRoot, records } = preflight;
  record.frontend.arm = arm;
  const dependencyRoot = join(frontendDir, 'node_modules');
  const viteCli = join(dependencyRoot, 'vite', 'bin', 'vite.js');
  try {
    if (!existsSync(viteCli)) {
      if (existsSync(dependencyRoot)) rmSync(dependencyRoot, { recursive: true, force: true });
      cpSync(hostDir, dependencyRoot, { recursive: true, verbatimSymlinks: true, force: true });
    }
    const packageJson = JSON.parse(readFileSync(join(frontendDir, 'package.json'), 'utf8'));
    const uncovered = uncoveredFileDependencies(packageJson, {
      frontendDir, workspaceRoot: resolve(workspaceDir), unpackedRoot, records,
    });
    if (uncovered.length > 0) {
      abort('the workspace frontend depends on workspace paths the snapshot does not freeze: '
        + uncovered.map((entry) => entry.name + ' (' + entry.resolved + ')').join(', '));
    }
    await linkLinkedModuleDependencies({ repositoryRoot: root, unpackedRoot, records });
    await linkFrozenWorkspacePackages({ dependenciesRoot: dependencyRoot, unpackedRoot, records });
  } catch (error) {
    if (error instanceof GateError) throw error;
    abort('preparing the workspace frontend dependencies failed: '
      + (error instanceof Error ? error.message : String(error)));
  }
  if (!existsSync(viteCli)) abort('the workspace frontend has no vite entry point after restoring host dependencies');

  const distDir = join(frontendDir, 'dist');
  rmSync(distDir, { recursive: true, force: true });
  const buildRunner = toolchain ?? createToolchain();
  let buildRun;
  try {
    buildRun = await buildRunner.run(process.execPath, [viteCli, 'build', '--logLevel', 'warn'], {
      cwd: frontendDir,
      env: { ...process.env, CI: '1', NODE_ENV: 'production', NO_COLOR: '1', FORCE_COLOR: '0' },
      timeoutMs: buildTimeoutMs,
    });
  } catch (error) {
    buildRun = {
      code: null, timedOut: false, stdout: Buffer.alloc(0),
      stderr: Buffer.from(error instanceof Error ? error.message : String(error)),
    };
  }
  const buildOutput = String(buildRun.stdout ?? '') + String(buildRun.stderr ?? '');
  if (typeof out === 'string' && out !== '' && existsSync(out)) {
    try {
      writeFileSync(join(out, 'browser-frontend-build.log'), buildOutput);
      if (!record.evidence.includes('browser-frontend-build.log')) record.evidence.push('browser-frontend-build.log');
    } catch {
      // Evidence logging must never mask the acceptance result.
    }
  }
  const hasIndex = existsSync(join(distDir, 'index.html'));
  record.frontend.build = {
    status: buildRun.code === 0 && buildRun.timedOut !== true && hasIndex ? 'pass' : 'fail',
    exitCode: buildRun.code ?? null,
    timedOut: buildRun.timedOut === true,
    command: ['node', 'frontend/node_modules/vite/bin/vite.js', 'build', '--logLevel', 'warn'],
    log: 'browser-frontend-build.log',
  };
  record.frontend.dist = { path: 'frontend/dist', hasIndexHtml: hasIndex };
  if (record.frontend.build.status !== 'pass') {
    abort('the workspace frontend does not build: '
      + (describeBuildFailure(buildOutput) || 'exit code ' + String(buildRun.code)));
  }

  const actionTimeoutMs = Math.min(
    Number(timeoutMs) > 0 ? Number(timeoutMs) : DEFAULT_REQUEST_TIMEOUT_MS,
    60000,
  );
  const previewTimeoutMs = Math.min(
    Number(readyTimeoutMs) > 0 ? Number(readyTimeoutMs) : DEFAULT_READY_TIMEOUT_MS,
    120000,
  );
  let preview = null;
  let browser = null;
  let failure = null;
  let assertion = null;
  let navigation = null;
  try {
    preview = await startBrowserWitnessPreview({
      frontendDir, viteCli, apiOrigin: backendOrigin, readyTimeoutMs: previewTimeoutMs,
    });
    record.frontend.preview = {
      origin: preview.origin,
      port: preview.port,
      command: preview.command,
      status: 'ready',
      log: 'browser-preview.log',
    };
    const driver = preflight.tooling.browser.driver;
    browser = await driver.launch({ headless: true });
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const page = await context.newPage();
    page.setDefaultTimeout(actionTimeoutMs);
    page.on('dialog', (dialog) => {
      Promise.resolve(dialog.dismiss()).catch(() => {});
    });
    const outcome = descriptor.assertion === T09_BROWSER_WITNESS_ASSERTION
      ? await evaluateArticleListErrorLoading({
        page,
        profile: browserProfile(arm),
        frontOrigin: preview.origin,
        arm,
        timeoutMs: actionTimeoutMs,
      })
      : await evaluateEditorTitleAccessibleName({
        page,
        profile: browserProfile(arm),
        frontOrigin: preview.origin,
        timeoutMs: actionTimeoutMs,
        axeTooling: preflight.tooling.axe,
      });
    assertion = outcome.assertion;
    navigation = outcome.navigation;
  } catch (error) {
    failure = error instanceof Error ? error.message : String(error);
  } finally {
    if (browser) await browser.close().catch(() => {});
    if (preview) {
      await stopBrowserWitnessPreview(preview);
      if (typeof out === 'string' && out !== '' && existsSync(out)) {
        try {
          writeFileSync(join(out, 'browser-preview.log'), preview.logText);
          if (!record.evidence.includes('browser-preview.log')) record.evidence.push('browser-preview.log');
        } catch {
          // Evidence logging must never mask the acceptance result.
        }
      }
    }
  }
  if (failure !== null) abort('the browser witness could not complete: ' + failure);
  const observation = browserWitnessObservation(assertion?.status);
  if (assertion === null || observation.defectObserved === null) {
    abort('the browser witness returned no assertion result');
  }
  record.assertion = assertion;
  record.navigation = navigation;
  record.status = observation.status;
  record.defectObserved = observation.defectObserved;
  record.reason = observation.defectObserved
    ? assertionSpec.observedReason
    : assertionSpec.clearReason;
  return finalize();
}

// ---------------------------------------------------- cancellation witness ----

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * The fault classes a PostgreSQL lock-wait witness is required for.
 *
 * A request-lifecycle fault changes whether a cancelled HTTP request keeps waiting in the database,
 * which neither the frozen public suite nor a browser page can see. The witness is selected from the
 * frozen fault catalog, never from a caller flag, so an uninjected or unrelated task keeps the old
 * acceptance path unchanged.
 */
export function cancellationWitnessFor(taskId, { catalog = FAULT_CATALOG } = {}) {
  const fault = faultFor(taskId, catalog);
  if (fault === null) return null;
  if (fault.id !== 'cancellation-ignored' && fault.class !== 'request-lifecycle') return null;
  return {
    task: taskId,
    fault: fault.id,
    class: fault.class ?? null,
    invariants: sorted(new Set(Array.isArray(fault.invariants) ? fault.invariants : [])),
    assertion: CANCELLATION_WITNESS_ASSERTION,
  };
}

/** Maps one assertion outcome to the observation it proves; infrastructure failures are never a detection. */
export function cancellationWitnessObservation(assertionStatus) {
  if (assertionStatus === 'pass') {
    return { defectObserved: false, status: 'defect_not_observed' };
  }
  if (assertionStatus === 'fail') {
    return { defectObserved: true, status: 'defect_observed' };
  }
  return { defectObserved: null, status: 'fail' };
}

/** The acceptance verdict owned by a cancellation witness; never pass. */
export function cancellationWitnessVerdict(cancellation) {
  if (cancellation?.defectObserved === true) {
    const detail = cancellation.assertion?.detail ?? cancellation.reason ?? 'the cancelled query kept waiting';
    return {
      status: 'fail',
      reason: 'cancellation witness observed the injected request-lifecycle defect: ' + String(detail),
      uncovered: [],
    };
  }
  if (cancellation?.defectObserved === false) {
    const detail = cancellation.assertion?.detail ?? cancellation.reason ?? 'the cancelled query stopped waiting';
    return {
      status: 'not_observed',
      reason: 'cancellation witness did not observe the injected request-lifecycle defect: ' + String(detail),
      uncovered: [],
    };
  }
  const reason = cancellation?.reason ?? 'the cancellation witness produced no observation';
  return {
    status: 'fail',
    reason: 'cancellation witness could not observe the request-lifecycle fault: ' + String(reason),
    uncovered: [],
  };
}

const LOCK_HELD_SQL = "SELECT count(*) FROM pg_locks l JOIN pg_class c ON c.oid = l.relation "
  + "WHERE c.relname = 'articles' AND l.mode = 'AccessExclusiveLock' AND l.granted "
  + 'AND l.pid <> pg_backend_pid()';

const WAITING_QUERY_SQL = "SELECT pid::text || '|' || coalesce(wait_event_type,'') || '|' || "
  + "coalesce(wait_event,'') || '|' || left(replace(ltrim(query), chr(10), ' '), 300) "
  + "FROM pg_stat_activity WHERE state = 'active' AND wait_event_type = 'Lock' "
  + "AND ltrim(query) ILIKE 'SELECT count(*)%FROM articles%' AND pid <> pg_backend_pid() "
  + "AND application_name <> 'ocf-t13-blocker' LIMIT 1";

async function psqlQuery({ toolchain, container, sql, timeoutMs = 15000, applicationName }) {
  const args = ['exec', '-e', 'PGPASSWORD=ocf'];
  if (typeof applicationName === 'string' && applicationName !== '') {
    args.push('-e', 'PGAPPNAME=' + applicationName);
  }
  args.push(container, 'psql', '-h', '127.0.0.1', '-U', 'ocf', '-d', 'cms', '-At',
    '-v', 'ON_ERROR_STOP=1', '-c', sql);
  let result;
  try {
    result = await toolchain.run('docker', args, { timeoutMs });
  } catch (error) {
    return { code: null, timedOut: false, stdout: '', stderr: error instanceof Error ? error.message : String(error) };
  }
  return {
    code: result.code ?? null,
    timedOut: result.timedOut === true,
    stdout: String(result.stdout ?? ''),
    stderr: String(result.stderr ?? ''),
  };
}

function startLockBlocker({ toolchain, container, holdSeconds = 120 }) {
  const sql = 'BEGIN; LOCK TABLE articles IN ACCESS EXCLUSIVE MODE; SELECT pg_sleep('
    + String(Math.max(1, Math.floor(holdSeconds))) + '); COMMIT;';
  const args = ['exec', '-e', 'PGPASSWORD=ocf', '-e', 'PGAPPNAME=ocf-t13-blocker', container,
    'psql', '-h', '127.0.0.1', '-U', 'ocf', '-d', 'cms', '-At', '-v', 'ON_ERROR_STOP=1', '-c', sql];
  const state = { settled: false, result: null };
  const promise = toolchain.run('docker', args, { timeoutMs: (holdSeconds + 10) * 1000 }).then((result) => {
    state.settled = true;
    state.result = { code: result.code ?? null, timedOut: result.timedOut === true };
    return state.result;
  }, (error) => {
    state.settled = true;
    state.result = { code: null, error: error instanceof Error ? error.message : String(error) };
    return state.result;
  });
  return { promise, state };
}

function parseWaitingQuery(text) {
  const line = String(text ?? '').trim().split(String.fromCharCode(10))
    .map((entry) => entry.trim()).find((entry) => entry !== '');
  if (line === undefined) return null;
  const parts = line.split('|');
  if (parts.length < 4) return null;
  const [pid, waitEventType, waitEvent, ...rest] = parts;
  return {
    pid: /^[0-9]+$/u.test(pid) ? Number(pid) : pid,
    waitEventType,
    waitEvent,
    query: rest.join('|'),
  };
}

async function loginForWitness(origin, timeoutMs) {
  const credentials = browserCredentials();
  const response = await fetch(origin + '/api/v1/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: credentials.email, password: credentials.secret }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (response.status !== 200) {
    throw new Error('sign-in returned HTTP ' + response.status);
  }
  const cookies = typeof response.headers.getSetCookie === 'function'
    ? response.headers.getSetCookie()
    : [];
  const raw = response.headers.get('set-cookie');
  if (cookies.length === 0 && typeof raw === 'string' && raw !== '') cookies.push(raw);
  const cookie = cookies
    .map((line) => String(line).split(';')[0].trim())
    .filter((entry) => entry.includes('='))
    .join('; ');
  if (cookie === '') throw new Error('sign-in returned no session cookie');
  await response.arrayBuffer().catch(() => {});
  return { authCookie: cookie };
}

function openListRequest({ origin, cookie, timeoutMs }) {
  const url = new URL('/api/v1/articles?page=1&pageSize=20', origin);
  const request = httpRequest(url, {
    headers: { cookie, accept: 'application/json', connection: 'close' },
  });
  // A valid probe never receives headers while the count query is blocked.
  let completed = false;
  request.once('response', (response) => {
    completed = true;
    response.resume();
  });
  // Disconnecting an in-flight request also emits ECONNRESET on the client.
  request.once('error', () => { completed = true; });
  request.setTimeout(timeoutMs, () => request.destroy());
  request.end();
  return {
    pending: () => !completed && !request.destroyed,
    destroy: () => request.destroy(),
  };
}

/**
 * Runs the PostgreSQL lock-wait witness for a request-lifecycle task.
 *
 * A transactional session holds ACCESS EXCLUSIVE on articles, an authenticated GET /api/v1/articles
 * blocks on the count query, and the client socket is destroyed once pg_stat_activity shows that
 * wait. The assertion passes only when the cancelled query stops waiting within the observation
 * window. Missing tools, a lock that cannot be taken, an unobserved pre-disconnect wait or a probe
 * failure abort fail-closed with defectObserved null, so infrastructure failure is never a detection.
 */
export async function runCancellationWitness({
  root = repo,
  container,
  backendOrigin,
  taskId,
  out,
  toolchain = createToolchain(),
  catalog = FAULT_CATALOG,
  timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
  readyTimeoutMs = DEFAULT_READY_TIMEOUT_MS,
  settleMs = 1500,
} = {}) {
  const descriptor = cancellationWitnessFor(taskId, { catalog });
  if (descriptor === null) return null;
  const startedAt = Date.now();
  const record = {
    schemaVersion: E2_SCHEMA_VERSION,
    kind: CANCELLATION_WITNESS_KIND,
    status: 'fail',
    task: descriptor.task,
    fault: descriptor.fault,
    class: descriptor.class,
    invariants: descriptor.invariants,
    assertion: {
      id: descriptor.assertion,
      name: 'after an HTTP client disconnects, the cancelled article list count query stops waiting on a PostgreSQL lock',
      status: 'not_run',
      method: 'transactional ACCESS EXCLUSIVE lock on articles + pg_stat_activity lock-wait check before and after HTTP disconnect',
      detail: null,
      before: null,
      after: null,
      observationWindowMs: null,
    },
    defectObserved: null,
    database: null,
    request: null,
    problems: [],
    evidence: [],
    reason: null,
    durationMs: null,
  };
  const finalize = (extra = {}) => {
    Object.assign(record, extra);
    record.durationMs = Date.now() - startedAt;
    if (typeof out === 'string' && out !== '' && existsSync(out)) {
      try {
        writeFileSync(join(out, 'cancellation-witness.json'), json(record));
        if (!record.evidence.includes('cancellation-witness.json')) record.evidence.push('cancellation-witness.json');
      } catch {
        // Evidence logging must never mask the acceptance result.
      }
    }
    return record;
  };
  const abort = (reason, extra = {}) => {
    const assertion = { ...record.assertion };
    if (assertion.status === 'not_run') assertion.status = 'error';
    if (assertion.detail === null) assertion.detail = reason;
    const finished = finalize({ ...extra, assertion, status: 'fail', defectObserved: null, reason });
    throw new GateError('cancellation witness failed: ' + reason, { details: { cancellation: finished } });
  };

  if (typeof container !== 'string' || container.trim() === '') {
    abort('the acceptance database container is unavailable');
  }
  if (typeof backendOrigin !== 'string' || backendOrigin.trim() === '') {
    abort('the backend origin is unavailable for the cancellation witness');
  }
  const actionTimeoutMs = Math.min(
    Number(timeoutMs) > 0 ? Number(timeoutMs) : DEFAULT_REQUEST_TIMEOUT_MS,
    60000,
  );
  const waitTimeoutMs = Math.min(
    Number(readyTimeoutMs) > 0 ? Number(readyTimeoutMs) : DEFAULT_READY_TIMEOUT_MS,
    15000,
  );
  const observationMs = Math.min(
    Math.max(Number(settleMs) > 0 ? Number(settleMs) : 1500, 500),
    3000,
  );

  let session;
  try {
    session = await loginForWitness(backendOrigin, actionTimeoutMs);
  } catch (error) {
    abort('the witness could not sign in to request the article list: '
      + (error instanceof Error ? error.message : String(error)));
  }
  record.request = { method: 'GET', path: '/api/v1/articles', authenticated: true };
  record.database = { container, lock: { table: 'articles', mode: 'AccessExclusiveLock', held: false } };

  let blocker = null;
  let listRequest = null;
  try {
    blocker = startLockBlocker({
      toolchain,
      container,
      holdSeconds: Math.max(30, Math.ceil(actionTimeoutMs / 1000) + 15),
    });
    const locked = await waitFor(async () => {
      if (blocker.state.settled && blocker.state.result?.code !== 0) {
        return { failed: true, result: blocker.state.result };
      }
      const probe = await psqlQuery({ toolchain, container, sql: LOCK_HELD_SQL, timeoutMs: 10000 });
      if (probe.code !== 0) return null;
      return Number(probe.stdout.trim()) > 0 ? { locked: true } : null;
    }, { timeoutMs: waitTimeoutMs, intervalMs: 150 });
    if (locked?.failed) {
      abort('the PostgreSQL lock blocker exited before taking the lock: '
        + JSON.stringify(locked.result));
    }
    if (!locked) {
      abort('the PostgreSQL lock on articles was not observed within ' + waitTimeoutMs + ' ms');
    }
    record.database.lock.held = true;
    const { authCookie } = session;

    listRequest = openListRequest({
      origin: backendOrigin,
      cookie: authCookie,
      timeoutMs: actionTimeoutMs,
    });
    const before = await waitFor(async () => {
      const probe = await psqlQuery({ toolchain, container, sql: WAITING_QUERY_SQL, timeoutMs: 10000 });
      if (probe.code !== 0) return null;
      return parseWaitingQuery(probe.stdout);
    }, { timeoutMs: waitTimeoutMs, intervalMs: 100 });
    if (!before) {
      abort('the article list count query never appeared waiting on the PostgreSQL lock');
    }
    record.assertion.before = before;

    if (!listRequest.pending()) abort('the list request ended before the controlled disconnect');
    const disconnectAt = Date.now();
    listRequest.destroy();
    let stillWaiting = true;
    let lastWaiting = before;
    const deadline = disconnectAt + observationMs;
    while (Date.now() < deadline) {
      await delay(150);
      const probe = await psqlQuery({ toolchain, container, sql: WAITING_QUERY_SQL, timeoutMs: 5000 });
      if (probe.code !== 0) {
        abort('the PostgreSQL lock-wait probe failed after the HTTP disconnect: ' + probe.stderr.trim());
      }
      const found = parseWaitingQuery(probe.stdout);
      if (found && found.pid !== before.pid) abort('the waiting database session changed during observation');
      if (found === null) {
        if (probe.stdout.trim()) abort('invalid lock-wait probe response');
        stillWaiting = false;
        lastWaiting = null;
        break;
      }
      lastWaiting = found;
    }
    const lockCheck = await psqlQuery({ toolchain, container, sql: LOCK_HELD_SQL, timeoutMs: 5000 });
    if (blocker.state.settled || lockCheck.code !== 0 || Number(lockCheck.stdout.trim()) !== 1) {
      abort('cannot confirm that the article lock remained held after disconnect');
    }
    record.database.lock.heldAfterDisconnect = true;
    const assertionPassed = !stillWaiting;
    const assertion = {
      ...record.assertion,
      status: assertionPassed ? 'pass' : 'fail',
      detail: assertionPassed
        ? 'the article list count query stopped waiting on the PostgreSQL lock within '
          + observationMs + ' ms after the HTTP client disconnected'
        : 'the article list count query was still waiting on the PostgreSQL lock '
          + observationMs + ' ms after the HTTP client disconnected',
      before,
      after: stillWaiting ? lastWaiting : null,
      observationWindowMs: observationMs,
      httpDisconnect: { elapsedMs: Date.now() - disconnectAt },
    };
    record.assertion = assertion;
    const observation = cancellationWitnessObservation(assertion.status);
    record.status = observation.status;
    record.defectObserved = observation.defectObserved;
    record.reason = observation.defectObserved
      ? 'the article list count query was still waiting on the PostgreSQL lock after the HTTP client disconnected'
      : 'the article list count query stopped waiting on the PostgreSQL lock after the HTTP client disconnected';
    return finalize();
  } catch (error) {
    if (error instanceof GateError) throw error;
    abort('the cancellation witness failed during observation: '
      + (error instanceof Error ? error.message : String(error)));
  } finally {
    if (listRequest) listRequest.destroy();
    if (blocker) {
      await psqlQuery({
        toolchain,
        container,
        sql: "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = 'ocf-t13-blocker'",
        timeoutMs: 5000,
      });
      await Promise.race([blocker.promise, delay(2000)]);
    }
  }
}

// ------------------------------------------------------------------- accept ----

async function startDatabase({ toolchain, image, readyTimeoutMs }) {
  const container = 'ocf-stage2-e2-' + sha256(String(Date.now()) + String(process.pid)).slice(0, 8);
  const started = await toolchain.run('docker', [
    'run', '--rm', '-d', '--name', container,
    '-e', 'POSTGRES_USER=ocf', '-e', 'POSTGRES_PASSWORD=ocf', '-e', 'POSTGRES_DB=cms',
    '-p', '127.0.0.1::5432', image,
  ], { timeoutMs: DEFAULT_RUN_TIMEOUT_MS });
  if (started.code !== 0) {
    throw new GateError('docker run failed for ' + image + ': '
      + started.stderr.toString('utf8').trim().split(String.fromCharCode(10))[0]);
  }
  const cleanup = () => toolchain.run('docker', ['rm', '-f', container], { timeoutMs: DEFAULT_RUN_TIMEOUT_MS });
  const ready = await waitFor(async () => {
    const probe = await toolchain.run('docker', [
      'exec', container, 'pg_isready', '-h', '127.0.0.1', '-U', 'ocf', '-d', 'cms',
    ], { timeoutMs: 15000 });
    return probe.code === 0;
  }, { timeoutMs: readyTimeoutMs, intervalMs: 1000 });
  if (!ready) {
    await cleanup();
    throw new GateError('PostgreSQL ' + image + ' did not become ready');
  }
  const published = await toolchain.run('docker', ['port', container, '5432/tcp'], { timeoutMs: 15000 });
  const binding = published.stdout.toString('utf8').trim().split(String.fromCharCode(10))[0] ?? '';
  const port = binding.slice(binding.lastIndexOf(':') + 1);
  if (!/^[0-9]+$/u.test(port)) {
    await cleanup();
    throw new GateError('docker port returned an unexpected binding: ' + JSON.stringify(binding));
  }
  return {
    container,
    image,
    port,
    host: '127.0.0.1',
    url: 'postgres://ocf:ocf@127.0.0.1:' + port + '/cms?sslmode=disable',
    cleanup,
  };
}

function startServer({ binary, cwd, env }) {
  const child = spawn(binary, ['serve'], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const chunks = [];
  const state = { child, chunks, exited: null };
  const collect = (chunk) => {
    chunks.push(chunk);
    if (chunks.length > 2000) chunks.splice(0, 500);
  };
  child.stdout.on('data', collect);
  child.stderr.on('data', collect);
  child.on('error', (error) => { state.exited = { code: null, signal: null, error: error.message }; });
  child.on('exit', (code, signal) => { state.exited = { code, signal }; });
  return state;
}

async function probeOrigin(origin) {
  for (const path of READINESS_PROBES) {
    try {
      const response = await fetch(origin + path, { signal: AbortSignal.timeout(2000) });
      if (response.status === 200) {
        await response.arrayBuffer().catch(() => {});
        return { path, status: response.status };
      }
    } catch {
      // The server is not listening yet, or this path is not part of the workspace contract.
    }
  }
  return null;
}

async function awaitReady(state, { origin, readyTimeoutMs }) {
  const reached = await waitFor(async () => {
    if (state.exited) return { exited: true };
    return probeOrigin(origin);
  }, { timeoutMs: readyTimeoutMs, intervalMs: 250 });
  if (reached?.exited) {
    throw new GateError('the backend exited before becoming ready', {
      details: { exit: state.exited, log: Buffer.concat(state.chunks).toString('utf8').slice(-4000) },
    });
  }
  if (!reached) throw new GateError('the backend did not become ready at ' + origin);
  return reached;
}

async function stopServer(state) {
  if (!state) return '';
  if (!state.exited) {
    state.child.kill('SIGTERM');
    await waitFor(() => Boolean(state.exited), { timeoutMs: 5000, intervalMs: 100 });
    if (!state.exited) state.child.kill('SIGKILL');
  }
  return Buffer.concat(state.chunks).toString('utf8');
}

/** Hidden coverage of one task, using the frozen evaluator's own declared task map. */
export function hiddenEvidence(taskId, taskIds, { root = repo } = {}) {
  try {
    return hiddenCoverage(taskId, { root, taskIds });
  } catch (error) {
    throw new RefusalError(error.message);
  }
}

/**
 * What a prepared fault task should make the frozen public suite show.
 *
 * This is an observation, not a verdict: accept records which witness checks failed, so a reviewer can
 * see whether the injected defect was actually visible in the run. A task whose fault is absent from
 * the catalog is reported as null instead of a fabricated "not observed".
 */
export function faultObservation(taskId, publicResult, { root = repo, catalog = FAULT_CATALOG } = {}) {
  const fault = faultFor(taskId, catalog);
  if (fault === null) return null;
  const expectation = faultExpectation({ taskId, fault, suiteChecks: suiteCheckIds({ root }) });
  const results = publicResult?.results ?? [];
  const observed = results.filter((item) => expectation.witnessChecks.includes(item.id));
  const failing = observed.filter((item) => item.status !== 'pass').map((item) => item.id);
  return {
    basis: 'frozen public suite witness checks',
    fault: expectation.fault,
    class: expectation.class,
    invariants: expectation.invariants,
    witnessChecks: expectation.witnessChecks,
    missingWitnessGroups: expectation.missingWitnessGroups,
    observed: observed.map((item) => ({ id: item.id, status: item.status })),
    failing,
    status: failing.length > 0 ? 'defect_observed' : 'defect_not_observed',
  };
}

/**
 * Assemble the acceptance record.
 *
 * Pure, so the record shape, the verdict and the zero-cost fields are testable without Docker or a
 * model, and so every field of e2-acceptance.json has exactly one producer.
 */
export function composeAcceptance({
  task, experiment, snapshot, workspace, source, environment, build, database, serve,
  public: publicResult, hidden, fault, browser, cancellation, startedAt, endedAt, failure, refusal, evidence,
}) {
  // A runtime witness owns the verdict: an observed defect is a fail detection, an unobserved
  // defect is not_observed, and an unavailable witness fails closed. None is a pass.
  const witnessVerdict = browser
    ? browserWitnessVerdict(browser)
    : cancellation
      ? cancellationWitnessVerdict(cancellation)
      : null;
  const verdict = refusal
    ? { status: 'refused', reason: refusal.message, uncovered: [] }
    : failure
      ? { status: 'fail', reason: failure.message, uncovered: [] }
      : witnessVerdict ?? decideVerdict({ public: publicResult, hidden, task: task.id });
  return {
    schemaVersion: E2_SCHEMA_VERSION,
    kind: ACCEPTANCE_KIND,
    status: verdict.status,
    reason: verdict.reason,
    uncovered: verdict.uncovered,
    // Structured evidence for a human reviewer, never a formal sign-off.
    formal: false,
    independentReview: 'not_performed',
    task,
    experiment: experiment ?? null,
    snapshot: snapshot ?? null,
    workspace: workspace
      ? {
        treeHash: workspace.treeHash,
        fileCount: workspace.fileCount,
        totalBytes: workspace.totalBytes,
        hashExcluded: workspace.excluded,
        commit: workspace.commit ?? null,
        commitSource: workspace.commitSource ?? null,
      }
      : null,
    source: source ?? null,
    environment: environment ?? null,
    build: build ?? null,
    database: database ?? null,
    serve: serve ?? null,
    public: publicResult ?? null,
    hidden: hidden ?? null,
    browser: browser ?? null,
    cancellation: cancellation ?? null,
    fault: fault ?? null,
    evidence: evidence ?? {},
    failure: failure
      ? { message: failure.message, exitCode: failure.exitCode ?? null, details: failure.details ?? {} }
      : null,
    refusal: refusal
      ? { message: refusal.message, exitCode: refusal.exitCode ?? EXIT.refusal, details: refusal.details ?? {} }
      : null,
    // The whole point of this scaffolding: proving that preparing and accepting cost nothing.
    cost: { ...ZERO_COST },
    startedAt: startedAt ?? null,
    endedAt: endedAt ?? null,
  };
}

/**
 * Build, serve and accept one prepared workspace.
 *
 * Every stage records what it observed. A missing tool or unusable workspace refuses before any
 * acceptance work (exit 3); work that ran and failed is an acceptance failure (exit 1); missing
 * acceptance evidence is not_covered (exit 4). Hidden coverage is decided before a server exists, so a
 * task without hidden assertions is never reported as passing at the end of a long run.
 */
export async function acceptWorkspace(options = {}) {
  const root = options.root ?? repo;
  const out = assertOutsideRepository(options.out, { root, label: 'accept --out' });
  const workspaceDir = assertOutsideRepository(options.workspace, { root, label: 'accept --workspace' });
  const maintenance = options.plan ?? readMaintenancePlan({ root });
  const taskRecord = resolveE2Task(options.task, maintenance);
  const image = options.image ?? DEFAULT_DOCKER_IMAGE;
  const buildTimeoutMs = options.buildTimeoutMs ?? DEFAULT_BUILD_TIMEOUT_MS;
  const readyTimeoutMs = options.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS;
  const requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const catalog = options.catalog ?? FAULT_CATALOG;
  const toolchain = options.toolchain ?? createToolchain();
  const suite = options.suite ?? frozenSuite();
  const hiddenEvaluator = options.hiddenEvaluator ?? frozenHiddenEvaluator();
  claimOutput(out, 'accept --out');

  const startedAt = new Date().toISOString();
  const context = {
    task: taskRecord,
    experiment: { label: EXPERIMENT_LABEL, arms: [maintenance.arms.control, maintenance.arms.treatment] },
    snapshot: null,
    workspace: null,
    source: null,
    environment: null,
    build: null,
    database: null,
    serve: null,
    public: null,
    hidden: null,
    browser: null,
    cancellation: null,
    fault: null,
    evidence: {},
    failure: null,
    refusal: null,
  };
  const writeEvidence = (name, text) => {
    writeFileSync(join(out, name), text);
    context.evidence[name] = name;
  };
  let server = null;

  try {
    const coverage = hiddenEvidence(taskRecord.id, maintenance.taskSet.taskIds, { root });
    context.hidden = coverage.covered
      ? null
      : { covered: false, status: 'not_covered', task: taskRecord.id, reason: coverage.reason, counts: null, results: [] };

    const backendDir = join(workspaceDir, 'backend');
    const backendInfo = lstatSync(backendDir, { throwIfNoEntry: false });
    if (!backendInfo || !backendInfo.isDirectory() || backendInfo.isSymbolicLink()) {
      throw new RefusalError('the workspace has no backend directory: ' + backendDir);
    }
    for (const required of ['go.mod', join('cmd', 'server')]) {
      if (!existsSync(join(backendDir, required))) {
        throw new RefusalError('the workspace backend is missing ' + required.split(sep).join('/'));
      }
    }
    const hashed = digestTree(workspaceDir);
    context.workspace = hashed;

    // A missing tool refuses before any process is started: no container, no build, no git probe.
    const { probes, missing } = await probeTools(toolchain);
    context.environment = {
      image,
      platform: process.platform + '/' + process.arch,
      node: process.version,
      tools: Object.fromEntries(REQUIRED_TOOLS.map((name) => [name, {
        available: probes[name]?.available === true,
        version: probes[name]?.version ?? null,
      }])),
    };
    if (missing.length > 0) {
      throw new RefusalError('required tools are unavailable for acceptance: ' + missing.join(', '), {
        details: {
          missing,
          probes: Object.fromEntries(missing.map((name) => [name, probes[name]?.detail ?? 'unavailable'])),
        },
      });
    }

    context.source = {
      repository: await gitState(root, toolchain.run),
      workspace: await gitState(workspaceDir, toolchain.run),
    };
    context.workspace.commit = context.source.workspace.commit;
    context.workspace.commitSource = context.source.workspace.workTree;

    const binary = join(out, 'server');
    const build = await toolchain.run('go', ['build', '-trimpath', '-mod=readonly', '-o', binary, './cmd/server'], {
      cwd: backendDir,
      // GOPROXY=off: an unpinned dependency must fail the build instead of downloading at run time.
      env: {
        ...process.env,
        GOWORK: 'off',
        GOFLAGS: '',
        GOPROXY: 'off',
        CGO_ENABLED: '0',
        GOTOOLCHAIN: 'local',
      },
      timeoutMs: buildTimeoutMs,
    });
    writeEvidence('backend-build.log', build.stdout.toString('utf8') + build.stderr.toString('utf8'));
    context.build = {
      status: build.code === 0 ? 'pass' : 'fail',
      exitCode: build.code,
      timedOut: build.timedOut,
      binary: 'server',
      log: 'backend-build.log',
    };
    if (build.code !== 0) throw new GateError('the workspace backend does not build (see backend-build.log)');

    context.database = await startDatabase({ toolchain, image, readyTimeoutMs });
    const database = context.database;
    const runtimeEnv = { ...process.env, DATABASE_URL: database.url };
    for (const step of ['migrate', 'seed']) {
      const result = await toolchain.run(binary, [step], {
        cwd: backendDir, env: runtimeEnv, timeoutMs: DEFAULT_RUN_TIMEOUT_MS,
      });
      writeEvidence(step + '.log', result.stdout.toString('utf8') + result.stderr.toString('utf8'));
      if (result.code !== 0) throw new GateError('the workspace ' + step + ' job failed (see ' + step + '.log)');
    }
    context.database.prepared = ['migrate', 'seed'];

    const port = await freePort();
    const origin = 'http://127.0.0.1:' + port;
    server = startServer({
      binary,
      cwd: backendDir,
      env: { ...runtimeEnv, OCF_ADDR: '127.0.0.1:' + port, ALLOW_INSECURE_COOKIE: '1' },
    });
    const readiness = await awaitReady(server, { origin, readyTimeoutMs });
    context.serve = { origin, readiness, status: 'ready' };

    const report = await suite.runSuite({ baseUrl: origin, timeoutMs: requestTimeoutMs });
    writeEvidence('public-checks.json', json(report));
    context.public = selectTaskChecks(report, taskRecord.regressionIds);
    context.public.suite.evidence = 'public-checks.json';
    context.public.command = ['node', SUITE_SCRIPT, '--base-url', origin, '--json'];
    context.fault = faultObservation(taskRecord.id, context.public, { root, catalog });

    if (context.hidden === null) {
      const hiddenReport = await hiddenEvaluator.evaluatePilot({
        task: taskRecord.id, baseUrl: origin, armDir: workspaceDir,
      });
      writeEvidence('hidden-' + taskRecord.id + '.json', json(hiddenReport));
      const checks = Array.isArray(hiddenReport?.checks) ? hiddenReport.checks : [];
      const results = checks.map((check) => {
        const entry = { id: check.id, name: check.name, status: check.status === 'pass' ? 'pass' : 'fail' };
        if (entry.status === 'fail' && check.detail !== undefined) entry.detail = String(check.detail).slice(0, 500);
        return entry;
      });
      const failed = results.filter((entry) => entry.status === 'fail').length;
      context.hidden = {
        covered: true,
        status: hiddenReport?.status === 'pass' && failed === 0 ? 'pass' : 'fail',
        task: taskRecord.id,
        reason: null,
        counts: { checks: results.length, passed: results.length - failed, failed },
        results,
        command: ['node', HIDDEN_SCRIPT, '--task', taskRecord.id, '--base-url', origin, '--arm-dir', '<workspace>', '--json'],
        evidence: 'hidden-' + taskRecord.id + '.json',
      };
    }

    if (browserWitnessFor(taskRecord.id, { catalog }) !== null) {
      // The backend is still serving on its isolated loopback origin; the witness builds and
      // previews the workspace frontend and proxies /api to this same server.
      context.browser = await runBrowserWitness({
        root,
        workspaceDir,
        backendOrigin: origin,
        taskId: taskRecord.id,
        out,
        toolchain,
        catalog,
        buildTimeoutMs,
        readyTimeoutMs,
        timeoutMs: requestTimeoutMs,
      });
    }
    if (cancellationWitnessFor(taskRecord.id, { catalog }) !== null) {
      // The backend and its disposable PostgreSQL are still running; the witness drives one
      // authenticated list request and observes the database lock wait before and after disconnect.
      context.cancellation = await runCancellationWitness({
        root,
        container: context.database?.container,
        backendOrigin: origin,
        taskId: taskRecord.id,
        out,
        toolchain,
        catalog,
        timeoutMs: requestTimeoutMs,
        readyTimeoutMs,
      });
    }
  } catch (error) {
    if (error instanceof RefusalError) context.refusal = error;
    else context.failure = error instanceof E2Error ? error : new E2Error(error.message);
    if (error?.details?.browser) context.browser = error.details.browser;
    if (error?.details?.cancellation) context.cancellation = error.details.cancellation;
  } finally {
    const log = await stopServer(server);
    // Evidence is written even when the backend logged nothing, so the record never hides a stage.
    if (server !== null) writeEvidence('server.log', log);
    for (const witness of [context.browser, context.cancellation]) {
      if (witness && Array.isArray(witness.evidence)) {
        for (const name of witness.evidence) {
          if (typeof name === 'string' && existsSync(join(out, name))) context.evidence[name] = name;
        }
      }
    }
    if (context.database) {
      await context.database.cleanup();
      delete context.database.url;
    }
  }

  const record = composeAcceptance({ ...context, startedAt, endedAt: new Date().toISOString() });
  const acceptancePath = join(out, ACCEPTANCE_FILE);
  writeFileSync(acceptancePath, json(record), { flag: 'wx' });
  return { record, acceptancePath, exitCode: exitCodeFor(record.status) };
}


// ------------------------------------------------------------------------ cli ----

export const USAGE = [
  'usage:',
  '  node benchmarks/analysis/stage2-e2.mjs prepare --task <T05..T16> --arm <B|E>',
  '        --snapshot <manifest.json> --out <dir> [--json]',
  '  node benchmarks/analysis/stage2-e2.mjs accept --workspace <dir> --task <T05..T16> --out <dir>',
  '        [--docker-image postgres:17.12] [--build-timeout-ms <ms>] [--ready-timeout-ms <ms>]',
  '        [--request-timeout-ms <ms>] [--json]',
  '  node benchmarks/analysis/stage2-e2.mjs evolve --arm <B|E> --snapshot <manifest.json> --out <dir>',
  '        --dry-run [--steps <T05,T07,...>] [--json]',
  '',
  'Every directory this tool writes must resolve outside this repository.',
  'evolve never applies a task: it requires --dry-run and records executed: false.',
].join(String.fromCharCode(10));

const COMMANDS = Object.freeze({
  prepare: { required: ['task', 'arm', 'snapshot', 'out'], optional: ['json'] },
  accept: {
    required: ['workspace', 'task', 'out'],
    optional: ['json', 'docker-image', 'build-timeout-ms', 'ready-timeout-ms', 'request-timeout-ms'],
  },
  evolve: { required: ['arm', 'snapshot', 'out'], optional: ['json', 'dry-run', 'steps'] },
});

const CLI_OPTIONS = Object.freeze({
  task: { type: 'string' },
  arm: { type: 'string' },
  snapshot: { type: 'string' },
  out: { type: 'string' },
  workspace: { type: 'string' },
  steps: { type: 'string' },
  json: { type: 'boolean' },
  'dry-run': { type: 'boolean' },
  'docker-image': { type: 'string' },
  'build-timeout-ms': { type: 'string' },
  'ready-timeout-ms': { type: 'string' },
  'request-timeout-ms': { type: 'string' },
});

function positiveIntegerOption(values, key, fallback) {
  const raw = values[key];
  if (raw === undefined) return fallback;
  if (!/^[0-9]+$/u.test(raw.trim()) || Number(raw) <= 0) {
    throw new UsageError('--' + key + ' requires a positive integer, got ' + JSON.stringify(raw));
  }
  return Number(raw);
}

function stepList(raw) {
  const steps = raw.split(',').map((entry) => entry.trim());
  if (steps.some((entry) => entry === '')) throw new UsageError('--steps holds an empty task id: ' + JSON.stringify(raw));
  return steps;
}

export function parseCli(argv) {
  let parsed;
  try {
    parsed = parseArgs({ args: argv, options: CLI_OPTIONS, allowPositionals: true, strict: true });
  } catch (error) {
    throw new UsageError(error.message);
  }
  if (parsed.positionals.length !== 1) {
    throw new UsageError('expected exactly one command (prepare, accept or evolve)');
  }
  const command = parsed.positionals[0];
  const config = COMMANDS[command];
  if (!config) throw new UsageError('unknown command: ' + JSON.stringify(command));
  const allowed = new Set([...config.required, ...config.optional]);
  for (const key of Object.keys(parsed.values)) {
    if (!allowed.has(key)) throw new UsageError(command + ' does not accept --' + key);
  }
  for (const key of config.required) {
    if (typeof parsed.values[key] !== 'string' || parsed.values[key].trim() === '') {
      throw new UsageError(command + ' requires --' + key);
    }
  }
  return {
    command,
    values: parsed.values,
    json: parsed.values.json === true,
    dryRun: parsed.values['dry-run'] === true,
    steps: parsed.values.steps === undefined ? undefined : stepList(parsed.values.steps),
    buildTimeoutMs: positiveIntegerOption(parsed.values, 'build-timeout-ms', DEFAULT_BUILD_TIMEOUT_MS),
    readyTimeoutMs: positiveIntegerOption(parsed.values, 'ready-timeout-ms', DEFAULT_READY_TIMEOUT_MS),
    requestTimeoutMs: positiveIntegerOption(parsed.values, 'request-timeout-ms', DEFAULT_REQUEST_TIMEOUT_MS),
  };
}

export function summarizePrepare(record, paths) {
  const lines = [
    'prepared ' + record.task.id + ' (' + record.task.title + ') for arm ' + record.arm
      + ' as a ' + record.task.stack + ' workspace',
    'baseline: sha256:' + record.baseline.treeHash + ' (' + record.baseline.fileCount + ' files, '
      + record.baseline.totalBytes + ' bytes, excluded: ' + record.baseline.hashExcluded.join(', ') + ')',
    'sequential position: ' + (record.sequential.position === null
      ? 'not in the sequential order'
      : (record.sequential.position + 1) + ' of ' + record.sequential.order.length)
      + ' (' + record.sequential.order.join(' -> ') + ')',
    'archive: ' + record.archive.path + ' sha256:' + record.archive.sha256,
    'linked modules: ' + record.linkedModules.length + ' verified beside the arm ('
      + record.linkedModules.map((module) => module.module).join(', ') + ')',
  ];
  if (record.fault === null) {
    lines.push('fault: none (the frozen baseline is the starting tree)');
  } else {
    lines.push('fault: ' + record.fault.fault + ' [' + record.fault.class + '] injected on both arms, consistent'
      + ' (invariants: ' + record.fault.invariants.join(', ') + ')');
    lines.push('observable failure: ' + record.fault.witnessChecks.length + ' frozen check(s), missing groups: '
      + (record.fault.missingWitnessGroups.join(', ') || 'none') + '; runtime not executed here');
    for (const arm of sorted(Object.keys(record.fault.injections))) {
      lines.push('  ' + arm + ': ' + record.fault.injections[arm].applied.length + ' site(s), injected sha256:'
        + record.fault.injections[arm].injectedTreeHash);
    }
  }
  lines.push('workspace: ' + paths.armRoot);
  lines.push('record: ' + paths.preparePath);
  return lines;
}

export function summarizeEvolve(record, evolvePath) {
  const lines = [
    'planned the sequential chain for arm ' + record.arm + ' (dry run: executed ' + String(record.executed) + ')',
    'baseline: sha256:' + record.baseline.treeHash,
  ];
  for (const step of record.steps) {
    lines.push('  [' + step.status.toUpperCase() + '] ' + step.index + ' ' + step.taskId + ' ' + step.title
      + ' -> chain sha256:' + step.chainSha256);
  }
  lines.push('final chain hash: sha256:' + record.chain.finalSha256 + ' over ' + record.chain.steps + ' step(s)');
  lines.push('record: ' + evolvePath);
  return lines;
}

export function summarizeAcceptance(record, acceptancePath) {
  const lines = [
    'acceptance ' + record.task.id + ': ' + record.status.toUpperCase()
      + (record.reason ? ' — ' + record.reason : ''),
    'workspace treeHash: sha256:' + (record.workspace?.treeHash ?? 'unavailable')
      + ' (commit ' + (record.workspace?.commit ?? 'unavailable') + ', source '
      + (record.workspace?.commitSource ?? 'none') + ')',
  ];
  if (record.public) {
    lines.push('public ' + record.public.groups.join(',') + ': ' + record.public.status
      + ' (' + record.public.counts.passed + '/' + record.public.counts.checks + ' checks'
      + (record.public.uncoveredGroups.length ? ', uncovered: ' + record.public.uncoveredGroups.join(',') : '') + ')');
    for (const item of record.public.results) {
      lines.push('  [' + (item.status === 'pass' ? 'PASS' : 'FAIL') + '] ' + item.id + ' ' + item.name
        + (item.detail ? ' — ' + item.detail : ''));
    }
  }
  lines.push('hidden: ' + (record.hidden ? record.hidden.status : 'not run')
    + (record.hidden?.covered === true
      ? ' (' + record.hidden.counts.passed + '/' + record.hidden.counts.checks + ' checks)'
      : record.hidden?.reason ? ' — ' + record.hidden.reason : ''));
  if (record.hidden?.covered === true) {
    for (const item of record.hidden.results) {
      lines.push('  [' + (item.status === 'pass' ? 'PASS' : 'FAIL') + '] ' + item.id + ' ' + item.name
        + (item.detail ? ' — ' + item.detail : ''));
    }
  }
  if (record.fault !== null && record.fault !== undefined) {
    lines.push('fault observation: ' + record.fault.status + ' (' + record.fault.failing.length + '/'
      + record.fault.witnessChecks.length + ' witness checks failed; missing groups: '
      + (record.fault.missingWitnessGroups.join(', ') || 'none') + ')');
  }
  if (record.browser !== null && record.browser !== undefined) {
    lines.push('browser witness: ' + record.browser.status + ' — assertion ' + record.browser.assertion?.status
      + (record.browser.assertion?.detail ? ': ' + record.browser.assertion.detail : ''));
  }
  if (record.cancellation !== null && record.cancellation !== undefined) {
    lines.push('cancellation witness: ' + record.cancellation.status + ' — assertion '
      + record.cancellation.assertion?.status
      + (record.cancellation.assertion?.detail ? ': ' + record.cancellation.assertion.detail : ''));
  }
  lines.push('cost: 0 model calls, 0 provider calls');
  lines.push('record: ' + acceptancePath);
  return lines;
}

export async function main(argv = process.argv.slice(2)) {
  let parsed;
  try {
    parsed = parseCli(argv);
  } catch (error) {
    console.error(error.message + String.fromCharCode(10, 10) + USAGE);
    return error.exitCode ?? EXIT.usage;
  }
  const { values } = parsed;
  try {
    if (parsed.command === 'prepare') {
      const result = await prepareCell({
        task: values.task, arm: values.arm, snapshot: values.snapshot, out: values.out,
      });
      if (parsed.json) console.log(json(result.record).trimEnd());
      else for (const line of summarizePrepare(result.record, result)) console.log(line);
      return result.exitCode;
    }
    if (parsed.command === 'accept') {
      const result = await acceptWorkspace({
        workspace: values.workspace,
        task: values.task,
        out: values.out,
        image: values['docker-image'] ?? DEFAULT_DOCKER_IMAGE,
        buildTimeoutMs: parsed.buildTimeoutMs,
        readyTimeoutMs: parsed.readyTimeoutMs,
        requestTimeoutMs: parsed.requestTimeoutMs,
      });
      if (parsed.json) console.log(json(result.record).trimEnd());
      else for (const line of summarizeAcceptance(result.record, result.acceptancePath)) console.log(line);
      return result.exitCode;
    }
    const result = await evolveChain({
      arm: values.arm,
      snapshot: values.snapshot,
      out: values.out,
      steps: parsed.steps,
      dryRun: parsed.dryRun,
    });
    if (parsed.json) console.log(json(result.record).trimEnd());
    else for (const line of summarizeEvolve(result.record, result.evolvePath)) console.log(line);
    return result.exitCode;
  } catch (error) {
    const prefix = error instanceof RefusalError ? 'refused: ' : 'stage2-e2 ' + parsed.command + ' failed: ';
    console.error(prefix + error.message);
    return error.exitCode ?? EXIT.gate;
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = await main();
}

