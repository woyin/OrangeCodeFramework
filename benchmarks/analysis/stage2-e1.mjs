#!/usr/bin/env node
// Stage-2 E1 (greenfield-upper-bound) execution and acceptance scaffolding.
//
// E1 scores one complete greenfield build per primary arm and repetition; the frozen proposal's
// greenfield.diagnosticSubflows (T01..T04 today) are ordered steps inside that single cell, not
// separately billed units. This tool builds the mechanical scaffolding that cell needs and nothing
// that spends money:
//
//   prepare  Runs this repository's own scaffolder (packages/create-ocf) into a scratch directory and
//            records every authored byte as a sorted path/sha256/byte-count list plus the capabilities
//            the generated stack enables. Two prepares of the same task produce a byte-identical
//            record: no timestamp, no absolute path and no hash of node_modules, .ocf or dist.
//   accept   Builds the workspace backend, starts a disposable PostgreSQL 17.12 container, migrates,
//            seeds, serves, then runs the public acceptance groups cms-suite.mjs holds for the task
//            and the hidden assertions pilot-hidden.mjs holds for it. A task without hidden
//            assertions is reported not_covered, never pass: an empty hidden suite is missing
//            evidence, not passing evidence.
//   run      Refuses unconditionally. No model, provider or network call is made by this tool; a
//            --provider-module argument is shape-checked from its source text and never imported, so
//            the zero-cost guarantee holds by construction rather than by trust.
//
// Exit codes: 0 pass, 1 acceptance failure, 2 usage error, 3 refusal (missing tool, unusable
// workspace, refused run), 4 not covered (acceptance cases do not exist for the task).
//
// Scratch files stay inside .ocf/ in this repository; both --out and --workspace are refused
// elsewhere, so a run can never touch the framework source tree.

import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync,
} from 'node:fs';
import net from 'node:net';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { createProject, isStack } from '../../packages/create-ocf/scaffold.ts';
import { discoverProposalPath, readProposal, readTaskSet } from './stage2-plan.mjs';

export const E1_SCHEMA_VERSION = '1.0';
export const PREPARE_KIND = 'stage2-e1-prepare';
export const ACCEPTANCE_KIND = 'stage2-e1-acceptance';
export const RUN_REFUSAL_KIND = 'stage2-e1-run-refusal';
export const EXIT = Object.freeze({ ok: 0, gate: 1, usage: 2, refusal: 3, notCovered: 4 });
// Provisioned support for one E1 cell is a real PostgreSQL 17.12 container, an offline Go build and
// the frozen HTTP suites; a missing tool is a refusal, never a silently reduced scope.
export const DEFAULT_DOCKER_IMAGE = 'postgres:17.12';
export const DEFAULT_BUILD_TIMEOUT_MS = 900000;
export const DEFAULT_READY_TIMEOUT_MS = 120000;
export const DEFAULT_REQUEST_TIMEOUT_MS = 60000;
export const DEFAULT_RUN_TIMEOUT_MS = 300000;
// Derived artifacts are excluded from the workspace digest so a dependency install or a build output
// cannot change the hash of the authored tree the record pins.
export const HASH_EXCLUDED = Object.freeze(['node_modules', '.ocf', 'dist']);
export const SCRATCH_DIRECTORY = '.ocf';
export const WORKSPACE_DIRECTORY = 'workspace';
export const PREPARE_FILE = 'e1-prepare.json';
export const ACCEPTANCE_FILE = 'e1-acceptance.json';
export const RUN_REFUSAL_FILE = 'e1-run-refusal.json';
export const SUITE_SCRIPT = 'benchmarks/evaluator/cms-suite.mjs';
export const HIDDEN_SCRIPT = 'benchmarks/evaluator/pilot-hidden.mjs';
export const TASK_SET_FILE = 'tasks.json';
export const REQUIRED_TOOLS = Object.freeze(['docker', 'go']);
export const READINESS_PROBES = Object.freeze(['/api/v1/health/ready', '/api/articles']);
export const FULL_STACK = 'full';
export const MAX_PROVIDER_SOURCE_BYTES = 1024 * 1024;
export const PROVIDER_ENTRY_POINTS = Object.freeze(['run', 'createProvider', 'createAdapter', 'complete', 'default']);
export const RUN_REFUSAL_REASON = 'stage2-e1 never invokes a model, provider or paid endpoint: this tool only '
  + 'prepares workspaces and runs local acceptance. Score a cell with the approved budgeted Stage-2 runner.';

const repo = fileURLToPath(new URL('../../', import.meta.url));
const TASK_ID_PATTERN = /^T\d{2}$/u;
const json = (value) => JSON.stringify(value, null, 2) + '\n';
const sha256 = (content) => createHash('sha256').update(content).digest('hex');
const posixFrom = (root, path) => relative(root, path).split(sep).join('/');
const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

export class E1Error extends Error {
  constructor(message, { exitCode = EXIT.gate, details = {} } = {}) {
    super(message);
    this.name = new.target.name;
    this.exitCode = exitCode;
    this.details = details;
  }
}

/** Bad arguments: nothing was attempted. */
export class UsageError extends E1Error {
  constructor(message) {
    super(message, { exitCode: EXIT.usage });
  }
}

/** The run was refused before any acceptance work: a missing tool, an unusable workspace, no model. */
export class RefusalError extends E1Error {
  constructor(message, { details = {} } = {}) {
    super(message, { exitCode: EXIT.refusal, details });
  }
}

/** Acceptance work ran and failed. */
export class GateError extends E1Error {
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

// ------------------------------------------------------------------ inputs ----

/**
 * Only .ocf/ in this repository is a legal scratch location.
 *
 * Both the prepared workspace and the evidence directory are scratch by definition, so a mistyped
 * path cannot rewrite the framework tree the E1 cell is supposed to be measured against.
 */
export function assertScratchPath(target, root = repo, label = 'path') {
  if (typeof target !== 'string' || target.trim() === '') throw new UsageError(label + ' requires a directory path');
  const resolved = resolve(root, target);
  const scratch = join(root, SCRATCH_DIRECTORY);
  const inside = relative(scratch, resolved);
  if (inside === '' || inside === '..' || inside.startsWith('..' + sep) || isAbsolute(inside)) {
    throw new UsageError(label + ' must stay inside ' + SCRATCH_DIRECTORY + '/ in this repository: '
      + posixFrom(root, resolved));
  }
  return resolved;
}

/**
 * The frozen task records declared beside the frozen proposal.
 *
 * readTaskSet owns the rule that the task set lives beside the proposal and is pinned by its own
 * digest, so the ids are taken from there and the records are read from the same pinned file.
 */
function readTaskRecords(root, proposalPath) {
  const taskSet = readTaskSet({ root, proposalPath });
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(resolve(root, taskSet.path), 'utf8'));
  } catch (error) {
    throw new GateError('the frozen task set at ' + taskSet.path + ' is not readable JSON: ' + error.message);
  }
  const records = Array.isArray(parsed) ? parsed : parsed?.tasks;
  if (!Array.isArray(records)) throw new GateError('the frozen task set at ' + taskSet.path + ' must be a JSON array');
  const byId = new Map();
  for (const record of records) {
    if (!isPlainObject(record)) throw new GateError('the frozen task set at ' + taskSet.path + ' holds a non-object record');
    byId.set(record.id, record);
  }
  return { taskSet, records: byId };
}

/** The E1 subflow task ids the frozen proposal declares, in proposal order. */
export function e1TaskIds(proposal) {
  const subflows = proposal?.greenfield?.diagnosticSubflows;
  if (!Array.isArray(subflows) || subflows.length === 0) {
    throw new GateError('the frozen proposal declares no greenfield.diagnosticSubflows; E1 has no work to prepare');
  }
  for (const taskId of subflows) {
    if (typeof taskId !== 'string' || !TASK_ID_PATTERN.test(taskId)) {
      throw new GateError('frozen proposal greenfield.diagnosticSubflows holds an invalid task id: ' + JSON.stringify(taskId));
    }
  }
  if (new Set(subflows).size !== subflows.length) {
    throw new GateError('frozen proposal greenfield.diagnosticSubflows repeats a task id');
  }
  return subflows.slice();
}

/**
 * Resolve one E1 task against the frozen proposal and task set.
 *
 * A task id outside the frozen greenfield subflows is refused instead of prepared: preparing work the
 * proposal does not score would produce evidence nobody can cite.
 */
export function resolveE1Task(taskId, { root = repo } = {}) {
  const proposalPath = discoverProposalPath(root);
  const proposal = readProposal(proposalPath, { root });
  const subflows = e1TaskIds(proposal.value);
  if (typeof taskId !== 'string' || !subflows.includes(taskId)) {
    throw new UsageError('--task must be one of the frozen E1 greenfield subflows ('
      + subflows.join(', ') + '), got ' + JSON.stringify(taskId ?? null));
  }
  const { taskSet, records } = readTaskRecords(root, proposal.path);
  const record = records.get(taskId);
  if (!isPlainObject(record)) throw new GateError('the frozen task set declares no record for ' + taskId);
  if (record.phase !== 'greenfield') {
    throw new GateError(taskId + ' is not a greenfield task: the frozen task set records phase ' + JSON.stringify(record.phase));
  }
  if (record.stack !== FULL_STACK) {
    throw new GateError(taskId + ' does not declare the full stack: ' + JSON.stringify(record.stack));
  }
  const regressionIds = record.regressionIds;
  if (!Array.isArray(regressionIds) || regressionIds.length === 0) {
    throw new GateError(taskId + ' declares no regressionIds; accepted public evidence would be empty');
  }
  for (const group of regressionIds) {
    if (typeof group !== 'string' || !/^CMS-\d{2}$/u.test(group)) {
      throw new GateError(taskId + '.regressionIds holds an invalid group id: ' + JSON.stringify(group));
    }
  }
  return {
    task: {
      id: record.id,
      title: record.title,
      phase: record.phase,
      stack: record.stack,
      publicRequirement: record.publicRequirement,
      evaluatorIntent: record.evaluatorIntent ?? null,
      regressionIds: regressionIds.slice(),
    },
    e1: { label: 'greenfield-upper-bound', taskIds: subflows },
    proposal: { path: proposal.path, sha256: proposal.sha256 },
    taskSet: { path: taskSet.path, sha256: taskSet.sha256, taskIds: [...records.keys()].sort() },
  };
}

// ------------------------------------------------------------------- hashes ----

/**
 * Deterministic digest of an authored workspace tree.
 *
 * Each regular file contributes its POSIX relative path and content hash, sorted by path, so the same
 * bytes hash the same on every platform. Derived directories are skipped by name at any depth. A
 * symlink or special file is refused because a hash cannot pin what it actually points at.
 */
export function hashWorkspace(treeRoot) {
  const info = lstatSync(treeRoot, { throwIfNoEntry: false });
  if (!info || !info.isDirectory() || info.isSymbolicLink()) {
    throw new RefusalError('the workspace is not a directory: ' + String(treeRoot));
  }
  const files = [];
  const walk = (directory, prefix) => {
    for (const name of readdirSync(directory).sort()) {
      if (HASH_EXCLUDED.includes(name)) continue;
      const absolute = join(directory, name);
      const entry = lstatSync(absolute);
      const path = prefix === '' ? name : prefix + '/' + name;
      if (entry.isSymbolicLink()) {
        throw new RefusalError('the workspace holds a symlink, which no digest can pin: ' + path);
      }
      if (entry.isDirectory()) {
        walk(absolute, path);
        continue;
      }
      if (!entry.isFile()) throw new RefusalError('the workspace holds an unsupported entry: ' + path);
      const content = readFileSync(absolute);
      files.push({ path, sha256: sha256(content), bytes: content.length });
    }
  };
  walk(treeRoot, '');
  return {
    files,
    treeHash: sha256(files.map((file) => file.path + '\u0000' + file.sha256 + '\n').join('')),
    fileCount: files.length,
    totalBytes: files.reduce((total, file) => total + file.bytes, 0),
    excluded: HASH_EXCLUDED.slice(),
  };
}

// -------------------------------------------------------------- capabilities ----

// A capability is reported only when every evidence file it names is present in the generated tree,
// so the list describes the workspace the record pins instead of the template it came from.
const CAPABILITY_RULES = Object.freeze([
  ['backend:contract-test', ['backend/tests/integration/contract_test.go']],
  ['backend:embedded-migrations', ['backend/migrations/migrate.go']],
  ['backend:feature-manifest', ['backend/internal/features/articles/feature.json']],
  ['backend:generated-types', ['backend/internal/generated/articles.gen.go']],
  ['backend:go-server', ['backend/go.mod', 'backend/cmd/server/main.go']],
  ['backend:go-tests', ['backend/cmd/server/main_test.go', 'backend/internal/features/articles/http_test.go']],
  ['backend:postgres', ['backend/migrations/001_articles.sql', 'backend/go.sum']],
  ['backend:sqlc', ['backend/sqlc.yaml', 'backend/internal/platform/db/storage/articles.sql.go']],
  ['contract:openapi', ['api/openapi.json']],
  ['frontend:generated-client', ['frontend/src/generated/api.ts']],
  ['frontend:playwright', ['frontend/tests/playwright.config.ts']],
  ['frontend:vitest', ['frontend/src/app/main.test.ts']],
  ['frontend:vue', ['frontend/index.html', 'frontend/src/app/App.vue']],
]);

export function detectCapabilities(files, config = {}) {
  const present = new Set((files ?? []).map((file) => file.path));
  const found = new Map();
  if (isStack(config.stack)) found.set('stack:' + config.stack, ['ocf.config.json']);
  for (const [id, evidence] of CAPABILITY_RULES) {
    if (evidence.every((path) => present.has(path))) found.set(id, evidence.slice());
  }
  return [...found.entries()]
    .map(([id, evidence]) => ({ id, evidence }))
    .sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
}

// ------------------------------------------------------------------ process ----

/**
 * Run one local process to completion.
 *
 * Output is bounded to the tail so a noisy build log cannot displace the record it belongs to. The
 * command, working directory and environment are always supplied by this module; no argument text
 * ever comes from a model answer.
 */
export function runProcess(command, args, { cwd, env, timeoutMs = DEFAULT_RUN_TIMEOUT_MS } = {}) {
  return new Promise((settle) => {
    let stdout = Buffer.alloc(0);
    let stderr = Buffer.alloc(0);
    let timedOut = false;
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      settle({ ...value, stdout, stderr, timedOut });
    };
    const child = spawn(command, args, {
      cwd, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
    });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);
    const collect = (chunk, previous) => {
      const merged = Buffer.concat([previous, chunk]);
      return merged.length > 65536 ? merged.subarray(merged.length - 65536) : merged;
    };
    child.stdout.on('data', (chunk) => { stdout = collect(chunk, stdout); });
    child.stderr.on('data', (chunk) => { stderr = collect(chunk, stderr); });
    child.on('error', (error) => finish({ code: null, error: error.message }));
    child.on('close', (code) => finish({ code }));
  });
}

async function probeTool(run, command, args) {
  const result = await run(command, args, { timeoutMs: 15000 });
  if (result.code === 0) return { available: true, version: result.stdout.toString('utf8').trim() };
  return {
    available: false,
    version: null,
    detail: result.error ?? result.stderr.toString('utf8').trim().split('\n')[0] ?? 'exited ' + String(result.code),
  };
}

const TOOL_PROBES = Object.freeze({
  docker: ['version', '--format', '{{.Server.Version}}'],
  go: ['version'],
  node: ['--version'],
});

// The frozen evaluators are imported when acceptance actually needs them, so preparing a workspace
// or refusing a run never depends on an unrelated evaluator module being loadable.
export function frozenSuite() {
  return {
    runSuite: async (options) => {
      const module = await import('../evaluator/cms-suite.mjs');
      return module.runSuite(options);
    },
  };
}

export function frozenHiddenEvaluator() {
  return {
    evaluatePilot: async (options) => {
      const module = await import('../evaluator/pilot-hidden.mjs');
      return module.evaluatePilot(options);
    },
  };
}

/** The local toolchain, injectable so a test can prove the refusal paths without Docker. */
export function createToolchain() {
  return {
    run: (command, args, options = {}) => runProcess(command, args, options),
    probe: (name) => {
      const args = TOOL_PROBES[name];
      if (args === undefined) throw new UsageError('unknown tool: ' + String(name));
      return probeTool((command, toolArgs, options) => runProcess(command, toolArgs, options), name, args);
    },
  };
}

export async function probeTools(toolchain, names = REQUIRED_TOOLS) {
  const probes = {};
  for (const name of names) probes[name] = await toolchain.probe(name);
  const missing = names.filter((name) => probes[name]?.available !== true);
  return { probes, missing };
}

/**
 * Commit and cleanliness of the work tree that contains a directory.
 *
 * A scratch workspace sits inside this repository but is not its own work tree, so the enclosing
 * work tree is named explicitly instead of letting its commit look like the workspace's own commit.
 */
export async function gitState(directory, run) {
  const head = await run('git', ['rev-parse', 'HEAD'], { cwd: directory, timeoutMs: 15000 });
  if (head.code !== 0) {
    const detail = (head.error ?? head.stderr.toString('utf8')).trim().split('\n')[0];
    return { commit: null, dirty: null, workTree: null, workTreeRoot: null, reason: 'no git work tree: ' + (detail || 'git unavailable') };
  }
  const topLevel = await run('git', ['rev-parse', '--show-toplevel'], { cwd: directory, timeoutMs: 15000 });
  const status = await run('git', ['status', '--porcelain'], { cwd: directory, timeoutMs: 15000 });
  const root = topLevel.code === 0 ? topLevel.stdout.toString('utf8').trim() : null;
  const inside = root === null ? null : relative(root, directory);
  return {
    commit: head.stdout.toString('utf8').trim(),
    dirty: status.code === 0 ? status.stdout.toString('utf8').trim() !== '' : null,
    workTree: root === null ? null : (inside === '' ? 'self' : 'enclosing'),
    workTreeRoot: root === null ? null : (root.split(sep).at(-1) ?? null),
    reason: null,
  };
}

/** A free loopback port for the prepared backend. */
export function freePort() {
  return new Promise((settle, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => settle(port));
    });
  });
}

export async function waitFor(probe, { timeoutMs, intervalMs = 500 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await probe();
    if (value) return value;
    await sleep(intervalMs);
  }
  return null;
}

// ------------------------------------------------------------------ prepare ----

/**
 * Prepare one fresh E1 workspace from this repository's own scaffolder.
 *
 * The generated tree is left exactly as the scaffolder wrote it: no dependency install, no build and
 * no edit, so the record describes the starting point an E1 cell is measured from.
 */
export async function prepareWorkspace({ task, out, root = repo } = {}) {
  const resolvedOut = assertScratchPath(out, root, '--out');
  const info = resolveE1Task(task, { root });
  if (!isStack(FULL_STACK)) throw new GateError('the E1 stack selection is not a supported stack');
  if (existsSync(resolvedOut) && readdirSync(resolvedOut).length > 0) {
    throw new UsageError('--out must be empty or absent: ' + posixFrom(root, resolvedOut));
  }
  let created = null;
  try {
    created = createProject(resolvedOut, WORKSPACE_DIRECTORY, FULL_STACK);
  } catch (error) {
    if (existsSync(resolvedOut) && readdirSync(resolvedOut).length === 0) rmSync(resolvedOut, { recursive: true, force: true });
    throw new GateError('the workspace scaffolder refused: ' + error.message);
  }
  const workspaceDir = resolve(resolvedOut, created);
  let config;
  try {
    config = JSON.parse(readFileSync(join(workspaceDir, 'ocf.config.json'), 'utf8'));
  } catch (error) {
    throw new GateError('the scaffolder wrote no readable ocf.config.json: ' + error.message);
  }
  const hashed = hashWorkspace(workspaceDir);
  const record = {
    schemaVersion: E1_SCHEMA_VERSION,
    kind: PREPARE_KIND,
    task: info.task,
    e1: info.e1,
    proposal: info.proposal,
    taskSet: info.taskSet,
    stack: FULL_STACK,
    workspace: {
      directory: posixFrom(resolvedOut, workspaceDir),
      treeHash: hashed.treeHash,
      fileCount: hashed.fileCount,
      totalBytes: hashed.totalBytes,
      hashExcluded: hashed.excluded,
    },
    config,
    capabilities: detectCapabilities(hashed.files, config),
    files: hashed.files,
    cost: { usd: 0, modelCalls: 0, providerCalls: 0 },
  };
  const preparePath = join(resolvedOut, PREPARE_FILE);
  writeFileSync(preparePath, json(record), { flag: 'wx' });
  return { record, preparePath, workspaceDir, exitCode: EXIT.ok };
}

// ------------------------------------------------------ hidden task coverage ----

/**
 * The task ids the frozen hidden evaluator actually defines assertions for.
 *
 * pilot-hidden.mjs is frozen and exports only evaluatePilot, so its mapping is read from its source
 * instead of being restated here. A file that no longer declares that map is refused: an unreadable
 * mapping would otherwise look like full coverage.
 */
export function hiddenTaskIds({ root = repo } = {}) {
  let text;
  try {
    text = readFileSync(join(root, HIDDEN_SCRIPT), 'utf8');
  } catch (error) {
    throw new RefusalError('cannot read the frozen hidden evaluator: ' + error.message);
  }
  const block = /const\s+evaluators\s*=\s*\{([^}]*)\}/u.exec(text);
  if (!block) {
    throw new RefusalError('the frozen hidden evaluator no longer declares an evaluators map; hidden coverage cannot be derived');
  }
  const ids = [...new Set([...block[1].matchAll(/([A-Z]\d{2})\s*:/gu)].map((match) => match[1]))];
  if (ids.length === 0) {
    throw new RefusalError('the frozen hidden evaluator declares an empty evaluators map; every task would be not_covered');
  }
  for (const id of ids) {
    if (!TASK_ID_PATTERN.test(id)) throw new RefusalError('the frozen hidden evaluator maps an invalid task id: ' + JSON.stringify(id));
  }
  return ids.sort();
}

/**
 * Whether the frozen evaluator can score this task at all.
 *
 * tasks.json states its intent is public and that hidden assertions must be authored separately, so a
 * task without them is recorded as not_covered: absent evidence is never passing evidence.
 */
export function hiddenCoverage(taskId, { root = repo, taskIds: declared } = {}) {
  const taskIds = hiddenTaskIds({ root });
  // A mapping that names a task the frozen task set does not declare is drift, not coverage.
  const unknown = declared === undefined ? [] : taskIds.filter((id) => !declared.includes(id));
  if (unknown.length > 0) {
    throw new RefusalError('the frozen hidden evaluator maps task(s) the frozen task set does not declare: ' + unknown.join(', '));
  }
  if (taskIds.includes(taskId)) return { covered: true, taskIds, reason: null };
  return {
    covered: false,
    taskIds,
    reason: HIDDEN_SCRIPT + ' defines no hidden assertions for ' + String(taskId)
      + '; it covers ' + taskIds.join(', ') + ' only',
  };
}

// ------------------------------------------------------------ public checks ----

const groupOf = (id) => (typeof id === 'string' ? id.split('.')[0] : '');

/**
 * Select the public acceptance evidence a task declares.
 *
 * The groups come from the frozen task set; every group must actually appear in the frozen suite, so
 * a task whose evidence the suite does not hold is a coverage gap instead of a silent pass.
 */
export function selectTaskChecks(report, regressionIds) {
  const checks = Array.isArray(report?.checks) ? report.checks : [];
  const present = new Set(checks.map((check) => groupOf(check.id)));
  const uncoveredGroups = regressionIds.filter((group) => !present.has(group));
  const selected = checks.filter((check) => regressionIds.includes(groupOf(check.id)));
  const results = selected.map((check) => {
    const entry = { id: check.id, name: check.name, status: check.status === 'pass' ? 'pass' : 'fail' };
    if (entry.status === 'fail' && check.detail !== undefined) entry.detail = String(check.detail).slice(0, 500);
    return entry;
  });
  const failed = results.filter((entry) => entry.status === 'fail').length;
  return {
    suite: {
      script: SUITE_SCRIPT,
      checks: checks.length,
      passed: Number.isSafeInteger(report?.passed) ? report.passed : null,
      failed: Number.isSafeInteger(report?.failed) ? report.failed : null,
      status: report?.status === 'pass' ? 'pass' : 'fail',
    },
    groups: regressionIds.slice(),
    uncoveredGroups,
    counts: { checks: results.length, passed: results.length - failed, failed },
    status: failed === 0 ? 'pass' : 'fail',
    results,
  };
}

/**
 * The acceptance verdict of one cell.
 *
 * Public failure dominates: a known failure is reported even when other evidence is missing. A
 * coverage gap then yields not_covered, and pass requires both suites to exist and pass.
 */
export function decideVerdict({ public: publicResult, hidden, task }) {
  if (!publicResult) return { status: 'not_covered', reason: 'no public acceptance evidence was produced', uncovered: ['public'] };
  if (publicResult.status === 'fail') {
    return { status: 'fail', reason: 'public acceptance checks failed (' + publicResult.counts.failed + ' of '
      + publicResult.counts.checks + ')', uncovered: [] };
  }
  const uncovered = (publicResult.uncoveredGroups ?? []).map((group) =>
    'the frozen suite holds no checks for public group ' + group);
  if (!hidden || hidden.covered !== true) {
    uncovered.push((hidden?.reason) ?? HIDDEN_SCRIPT + ' defines no hidden assertions for ' + String(task));
  }
  if (uncovered.length > 0) {
    return { status: 'not_covered', reason: 'acceptance evidence is incomplete: ' + uncovered.join(' | '), uncovered };
  }
  if (hidden.status !== 'pass') {
    return { status: 'fail', reason: 'hidden acceptance checks failed (' + hidden.counts.failed + ' of ' + hidden.counts.checks + ')', uncovered: [] };
  }
  return { status: 'pass', reason: null, uncovered: [] };
}

// --------------------------------------------------------------- acceptance ----

async function startDatabase({ toolchain, image, readyTimeoutMs }) {
  const container = 'ocf-stage2-e1-' + randomUUID().slice(0, 8);
  const started = await toolchain.run('docker', [
    'run', '--rm', '-d', '--name', container,
    '-e', 'POSTGRES_USER=ocf', '-e', 'POSTGRES_PASSWORD=ocf', '-e', 'POSTGRES_DB=cms',
    '-p', '127.0.0.1::5432', image,
  ], { timeoutMs: DEFAULT_RUN_TIMEOUT_MS });
  if (started.code !== 0) {
    throw new GateError('docker run failed for ' + image + ': ' + started.stderr.toString('utf8').trim().split('\n')[0]);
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
  const binding = published.stdout.toString('utf8').trim().split('\n')[0] ?? '';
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

/**
 * Assemble the acceptance record.
 *
 * Kept pure so the record shape, the verdict and the zero-cost fields are testable without Docker or
 * a model, and so every field of e1-acceptance.json has exactly one producer.
 */
export function composeAcceptance({
  task, e1, proposal, taskSet, workspace, source, environment, build, database, serve,
  public: publicResult, hidden, startedAt, endedAt, failure, refusal, evidence,
}) {
  const verdict = refusal
    ? { status: 'refused', reason: refusal.message, uncovered: [] }
    : failure
      ? { status: 'fail', reason: failure.message, uncovered: [] }
      : decideVerdict({ public: publicResult, hidden, task: task.id });
  return {
    schemaVersion: E1_SCHEMA_VERSION,
    kind: ACCEPTANCE_KIND,
    status: verdict.status,
    reason: verdict.reason,
    uncovered: verdict.uncovered,
    // This toolchain produces structured evidence for a human reviewer, never a formal sign-off.
    formal: false,
    independentReview: 'not_performed',
    task,
    e1,
    proposal,
    taskSet,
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
    evidence: evidence ?? {},
    failure: failure ? { message: failure.message, exitCode: failure.exitCode ?? null, details: failure.details ?? {} } : null,
    refusal: refusal ? { message: refusal.message, exitCode: refusal.exitCode ?? EXIT.refusal, details: refusal.details ?? {} } : null,
    // The whole point of this scaffolding: proving that preparing and accepting cost nothing.
    cost: { usd: 0, modelCalls: 0, providerCalls: 0 },
    startedAt: startedAt ?? null,
    endedAt: endedAt ?? null,
  };
}

/**
 * Build, serve and accept one prepared workspace.
 *
 * Every stage records what it observed. A missing tool or unusable workspace refuses the run before
 * any acceptance work (exit 3); work that ran and failed is an acceptance failure (exit 1); missing
 * acceptance evidence is not_covered (exit 4).
 */
export async function acceptWorkspace(options = {}) {
  const root = options.root ?? repo;
  const out = assertScratchPath(options.out, root, 'accept --out');
  const workspaceDir = assertScratchPath(options.workspace, root, 'accept --workspace');
  const info = resolveE1Task(options.task, { root });
  const image = options.image ?? DEFAULT_DOCKER_IMAGE;
  const buildTimeoutMs = options.buildTimeoutMs ?? DEFAULT_BUILD_TIMEOUT_MS;
  const readyTimeoutMs = options.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS;
  const requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const toolchain = options.toolchain ?? createToolchain();
  const suite = options.suite ?? frozenSuite();
  const hiddenEvaluator = options.hiddenEvaluator ?? frozenHiddenEvaluator();
  if (existsSync(out) && readdirSync(out).length > 0) {
    throw new UsageError('accept --out must be empty or absent: ' + posixFrom(root, out));
  }
  mkdirSync(out, { recursive: true });

  const startedAt = new Date().toISOString();
  const context = {
    task: info.task,
    e1: info.e1,
    proposal: info.proposal,
    taskSet: info.taskSet,
    workspace: null,
    source: null,
    environment: null,
    build: null,
    database: null,
    serve: null,
    public: null,
    hidden: null,
    evidence: {},
    failure: null,
    refusal: null,
  };
  const evidencePath = (name) => posixFrom(out, join(out, name));
  const writeEvidence = (name, text) => {
    writeFileSync(join(out, name), text);
    context.evidence[name] = evidencePath(name);
  };
  let server = null;

  try {
    // Coverage is decided from the frozen evaluator before any server exists, so a task without
    // hidden assertions is never reported as passing at the end of a long run.
    const coverage = hiddenCoverage(info.task.id, { root, taskIds: info.taskSet.taskIds });
    context.hidden = coverage.covered
      ? null
      : { covered: false, status: 'not_covered', task: info.task.id, reason: coverage.reason, counts: null, results: [] };

    const backendDir = join(workspaceDir, 'backend');
    const backendInfo = lstatSync(backendDir, { throwIfNoEntry: false });
    if (!backendInfo || !backendInfo.isDirectory() || backendInfo.isSymbolicLink()) {
      throw new RefusalError('the workspace has no backend directory: ' + WORKSPACE_DIRECTORY + '/backend');
    }
    for (const required of ['go.mod', join('cmd', 'server')]) {
      if (!existsSync(join(backendDir, required))) {
        throw new RefusalError('the workspace backend is missing ' + required.split(sep).join('/'));
      }
    }
    const hashed = hashWorkspace(workspaceDir);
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
        details: { missing, probes: Object.fromEntries(missing.map((name) => [name, probes[name]?.detail ?? 'unavailable'])) },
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
      env: { ...process.env, GOWORK: 'off', GOFLAGS: '', CGO_ENABLED: '0', GOTOOLCHAIN: 'local' },
      timeoutMs: buildTimeoutMs,
    });
    writeEvidence('backend-build.log', build.stdout.toString('utf8') + build.stderr.toString('utf8'));
    context.build = { status: build.code === 0 ? 'pass' : 'fail', exitCode: build.code, timedOut: build.timedOut, binary: 'server', log: evidencePath('backend-build.log') };
    if (build.code !== 0) throw new GateError('the workspace backend does not build (see backend-build.log)');

    context.database = await startDatabase({ toolchain, image, readyTimeoutMs });
    const database = context.database;
    const runtimeEnv = { ...process.env, DATABASE_URL: database.url };
    for (const step of ['migrate', 'seed']) {
      const result = await toolchain.run(binary, [step], { cwd: backendDir, env: runtimeEnv, timeoutMs: DEFAULT_RUN_TIMEOUT_MS });
      writeEvidence(step + '.log', result.stdout.toString('utf8') + result.stderr.toString('utf8'));
      if (result.code !== 0) throw new GateError('the workspace ' + step + ' job failed (see ' + step + '.log)');
    }
    context.database.prepared = ['migrate', 'seed'];

    const port = await freePort();
    const origin = 'http://127.0.0.1:' + port;
    server = startServer({
      binary, cwd: backendDir, env: { ...runtimeEnv, OCF_ADDR: '127.0.0.1:' + port, ALLOW_INSECURE_COOKIE: '1' },
    });
    const readiness = await awaitReady(server, { origin, readyTimeoutMs });
    context.serve = { origin, readiness, status: 'ready' };

    const report = await suite.runSuite({ baseUrl: origin, timeoutMs: requestTimeoutMs });
    writeEvidence('public-checks.json', json(report));
    context.public = selectTaskChecks(report, info.task.regressionIds);
    context.public.suite.evidence = evidencePath('public-checks.json');
    context.public.command = ['node', SUITE_SCRIPT, '--base-url', origin, '--json'];

    if (context.hidden === null) {
      const hiddenReport = await hiddenEvaluator.evaluatePilot({ task: info.task.id, baseUrl: origin, armDir: workspaceDir });
      writeEvidence('hidden-' + info.task.id + '.json', json(hiddenReport));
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
        task: info.task.id,
        reason: null,
        counts: { checks: results.length, passed: results.length - failed, failed },
        results,
        command: ['node', HIDDEN_SCRIPT, '--task', info.task.id, '--base-url', origin, '--arm-dir', '<workspace>', '--json'],
        evidence: evidencePath('hidden-' + info.task.id + '.json'),
      };
    }
  } catch (error) {
    if (error instanceof RefusalError) context.refusal = error;
    else context.failure = error instanceof E1Error ? error : new E1Error(error.message);
  } finally {
    const log = await stopServer(server);
    // Evidence is written even when the backend logged nothing, so the record never hides a stage.
    if (server !== null) writeEvidence('server.log', log);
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

// ----------------------------------------------------------------- zero cost ----

/**
 * Shape-check a provider module without executing it.
 *
 * Importing a provider module would run its top-level code, which is exactly the cost this tool must
 * never incur, so only the file's own source text is inspected. The run is refused afterwards
 * regardless of the shape.
 */
export function checkProviderModuleShape(target, root = repo) {
  if (typeof target !== 'string' || target.trim() === '') throw new UsageError('--provider-module requires a file path');
  const resolved = resolve(root, target);
  const info = lstatSync(resolved, { throwIfNoEntry: false });
  if (!info || !info.isFile() || info.isSymbolicLink()) {
    throw new UsageError('--provider-module is not a regular file: ' + target);
  }
  if (info.size > MAX_PROVIDER_SOURCE_BYTES) {
    throw new UsageError('--provider-module is larger than ' + MAX_PROVIDER_SOURCE_BYTES + ' bytes: ' + target);
  }
  const text = readFileSync(resolved, 'utf8');
  const declared = new Set();
  for (const match of text.matchAll(/export\s+default\b/gu)) declared.add('default');
  for (const match of text.matchAll(/export\s+(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/gu)) declared.add(match[1]);
  for (const match of text.matchAll(/export\s+(?:const|let|var)\s+([A-Za-z_$][\w$]*)/gu)) declared.add(match[1]);
  const entryPoints = [...declared].filter((name) => PROVIDER_ENTRY_POINTS.includes(name)).sort();
  if (entryPoints.length === 0) {
    throw new UsageError('--provider-module declares no provider entry point (' + PROVIDER_ENTRY_POINTS.join(', ')
      + '); declared exports: ' + ([...declared].sort().join(', ') || 'none'));
  }
  const inside = relative(root, resolved);
  const file = inside === '' || inside === '..' || inside.startsWith('..' + sep) || isAbsolute(inside)
    ? 'external:' + resolved.split(sep).at(-1)
    : inside.split(sep).join('/');
  return {
    file,
    bytes: info.size,
    sha256: sha256(text),
    exports: [...declared].sort(),
    entryPoints,
    imported: false,
    executed: false,
  };
}

/**
 * Refuse to run an E1 cell.
 *
 * E1 scoring needs an approved budget, a frozen provider record and a run record; none of that is
 * this tool's job. The refusal is written as evidence so the zero-cost property is auditable.
 */
export function runRefusal({ root = repo, task, providerModule, out } = {}) {
  const resolvedOut = out === undefined ? null : assertScratchPath(out, root, 'run --out');
  const provider = providerModule === undefined ? null : checkProviderModuleShape(providerModule, root);
  const covered = task === undefined ? null : resolveE1Task(task, { root }).task.id;
  const record = {
    schemaVersion: E1_SCHEMA_VERSION,
    kind: RUN_REFUSAL_KIND,
    status: 'refused',
    task: covered,
    provider,
    reason: RUN_REFUSAL_REASON,
    cost: { usd: 0, modelCalls: 0, providerCalls: 0 },
    createdAt: new Date().toISOString(),
  };
  let refusalPath = null;
  if (resolvedOut !== null) {
    mkdirSync(resolvedOut, { recursive: true });
    refusalPath = join(resolvedOut, RUN_REFUSAL_FILE);
    writeFileSync(refusalPath, json(record), { flag: 'wx' });
  }
  return { record, refusalPath, exitCode: EXIT.refusal };
}

// ------------------------------------------------------------------------ cli ----

export const USAGE = [
  'usage:',
  '  node benchmarks/analysis/stage2-e1.mjs prepare --task <T01..T04> --out <dir> [--json]',
  '  node benchmarks/analysis/stage2-e1.mjs accept --workspace <dir> --task <T01..T04> --out <dir> [--json]',
  '        [--docker-image postgres:17.12] [--build-timeout-ms <ms>] [--ready-timeout-ms <ms>] [--request-timeout-ms <ms>]',
  '  node benchmarks/analysis/stage2-e1.mjs run [--task <id>] [--provider-module <file>] [--out <dir>] [--json]  (always refused)',
  '',
  'Every directory this tool writes must be inside .ocf/ in this repository.',
].join('\n');

const COMMANDS = Object.freeze({
  prepare: { required: ['task', 'out'], optional: ['json'] },
  accept: {
    required: ['workspace', 'task', 'out'],
    optional: ['json', 'docker-image', 'build-timeout-ms', 'ready-timeout-ms', 'request-timeout-ms'],
  },
  run: { required: [], optional: ['task', 'provider-module', 'out', 'json'] },
});

const CLI_OPTIONS = Object.freeze({
  task: { type: 'string' },
  out: { type: 'string' },
  workspace: { type: 'string' },
  json: { type: 'boolean' },
  'docker-image': { type: 'string' },
  'build-timeout-ms': { type: 'string' },
  'ready-timeout-ms': { type: 'string' },
  'request-timeout-ms': { type: 'string' },
  'provider-module': { type: 'string' },
});

function positiveIntegerOption(values, key, fallback) {
  const raw = values[key];
  if (raw === undefined) return fallback;
  if (!/^\d+$/u.test(raw.trim()) || Number(raw) <= 0) throw new UsageError('--' + key + ' requires a positive integer, got ' + JSON.stringify(raw));
  return Number(raw);
}

export function parseCli(argv) {
  let parsed;
  try {
    parsed = parseArgs({ args: argv, options: CLI_OPTIONS, allowPositionals: true, strict: true });
  } catch (error) {
    throw new UsageError(error.message);
  }
  if (parsed.positionals.length !== 1) {
    throw new UsageError('expected exactly one command (prepare, accept or run)');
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
    buildTimeoutMs: positiveIntegerOption(parsed.values, 'build-timeout-ms', DEFAULT_BUILD_TIMEOUT_MS),
    readyTimeoutMs: positiveIntegerOption(parsed.values, 'ready-timeout-ms', DEFAULT_READY_TIMEOUT_MS),
    requestTimeoutMs: positiveIntegerOption(parsed.values, 'request-timeout-ms', DEFAULT_REQUEST_TIMEOUT_MS),
  };
}

const capabilityLine = (capabilities) => capabilities.map(({ id }) => id).join(', ');

export function summarizePrepare(record, paths) {
  return [
    'prepared ' + record.task.id + ' (' + record.task.title + ') as a fresh ' + record.stack + ' workspace',
    'workspace: ' + paths.workspaceDir,
    'treeHash: sha256:' + record.workspace.treeHash,
    'files: ' + record.workspace.fileCount + ', bytes: ' + record.workspace.totalBytes
      + ' (excluded: ' + record.workspace.hashExcluded.join(', ') + ')',
    'capabilities: ' + record.capabilities.length + ' (' + capabilityLine(record.capabilities) + ')',
    'record: ' + paths.preparePath,
  ];
}

export function summarizeAcceptance(record, acceptancePath) {
  const lines = [
    'acceptance ' + record.task.id + ': ' + record.status.toUpperCase()
      + (record.reason ? ' — ' + record.reason : ''),
    'workspace treeHash: sha256:' + (record.workspace?.treeHash ?? 'unavailable'),
    'source commit: ' + (record.source?.repository?.commit ?? 'unavailable')
      + ' (workspace commit source: ' + (record.workspace?.commitSource ?? 'none') + ')',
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
    + (record.hidden?.covered === true ? ' (' + record.hidden.counts.passed + '/' + record.hidden.counts.checks + ' checks)'
      : record.hidden?.reason ? ' — ' + record.hidden.reason : ''));
  if (record.hidden?.covered === true) {
    for (const item of record.hidden.results) {
      lines.push('  [' + (item.status === 'pass' ? 'PASS' : 'FAIL') + '] ' + item.id + ' ' + item.name
        + (item.detail ? ' — ' + item.detail : ''));
    }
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
    console.error(error.message + '\n\n' + USAGE);
    return error.exitCode ?? EXIT.usage;
  }
  const { values } = parsed;
  try {
    if (parsed.command === 'prepare') {
      const result = await prepareWorkspace({ task: values.task, out: values.out });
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
    const result = runRefusal({ task: values.task, providerModule: values['provider-module'], out: values.out });
    if (parsed.json) console.log(json(result.record).trimEnd());
    else {
      console.error('refused: ' + result.record.reason);
      if (result.refusalPath) console.error('refusal record: ' + result.refusalPath);
    }
    return result.exitCode;
  } catch (error) {
    console.error(parsed.command + ': ' + error.message);
    if (error instanceof E1Error && Object.keys(error.details).length > 0) console.error(json(error.details).trimEnd());
    return error.exitCode ?? EXIT.gate;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main();
}
