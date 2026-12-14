#!/usr/bin/env node
// Independent CMS acceptance runner (D2).
//
// Reads a frozen snapshot manifest, verifies every hash, unpacks the package into a
// temporary workspace outside this repository, refuses when the workspace would sit
// inside the repository or when hidden fixtures are reachable from it, restores every
// linked module at its repository-relative path, then builds the arm backend from the
// frozen source only, starts a disposable PostgreSQL 17.12 container, migrates and seeds
// it, and runs the frozen evaluators:
//
//   benchmarks/evaluator/cms-suite.mjs   (71 acceptance checks)
//   benchmarks/evaluator/pilot-hidden.mjs --task T06|T08|T15  (only with --task)
//
// With --scope full the runner additionally executes the arm's workflow, categories, users
// and audit-db acceptance suites (psql runs read-only inside the disposable container) and
// the arm frontend vite production build inside the unpacked copy. Every full-scope item
// must pass, a missing docker/go/node toolchain is refused, and an item is never skipped:
// the frozen snapshot stays the only source that is built.
//
// The snapshot never carries node_modules, so dependency trees come from the host cache
// without any install or download: the frontend keeps the historical host copy, and the
// frozen node workspace packages (packages/orangeview, packages/core) get their installed
// dependencies linked in, with every workspace sibling pointing at the frozen copy. A
// frontend that depends on a workspace path the snapshot does not freeze is refused.
//
// The result is an acceptance.json that always records formal: false and
// independentReview: "not_performed": this toolchain produces structured evidence for a
// human reviewer, never a formal sign-off.
//
// Usage: node benchmarks/evaluator/independent.mjs --manifest <manifest.json> --arm <B|E> --out <dir>
//          [--scope backend|full] [--task T06|T08|T15 ...]
//          [--docker-image postgres:17.12] [--timeout-ms <ms>] [--ready-timeout-ms <ms>] [--keep] [--json]
// Exit codes: 0 pass, 1 acceptance failure, 2 usage error, 3 refusal (integrity guard).

import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { cp, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import {
  ARMS,
  REPOSITORY_ROOT,
  RefusalError,
  UsageError,
  comparePaths,
  extractTar,
  listFiles,
  runProcess,
  selectArm,
  sha256,
  verifyExtractedTree,
  verifyManifest,
} from './freeze.mjs';

export const ACCEPTANCE_SCHEMA_VERSION = '1.0';
export const ACCEPTANCE_KIND = 'ocf-cms-independent-acceptance';
export const EXPECTED_SUITE_CHECKS = 71;
export const HIDDEN_TASKS = Object.freeze(['T06', 'T08', 'T15']);
export const HIDDEN_FIXTURE_BASENAMES = Object.freeze(['pilot-hidden.mjs', 'pilot-hidden.test.mjs']);
export const HIDDEN_FIXTURE_PATTERNS = Object.freeze([/(^|\/)evaluator\//]);
export const DEFAULT_DOCKER_IMAGE = 'postgres:17.12';
export const DEFAULT_TIMEOUT_MS = 1800000;
export const DEFAULT_READY_TIMEOUT_MS = 120000;
export const EVALUATOR_FILES = Object.freeze([
  'benchmarks/evaluator/cms-suite.mjs',
  'benchmarks/evaluator/pilot-hidden.mjs',
]);

/** Acceptance scopes. "backend" is the historical 71-check run; "full" adds the rest. */
export const SCOPES = Object.freeze(['backend', 'full']);
export const DEFAULT_SCOPE = 'backend';

/** Every item a full-scope run must execute and pass. */
export const FULL_SCOPE_ITEMS = Object.freeze([
  'cms-workflow',
  'cms-categories',
  'cms-users',
  'cms-audit-db',
  'frontend-build',
]);

/** Frozen evaluators a full-scope run executes against the arm. */
export const FULL_SCOPE_SUITES = Object.freeze([
  Object.freeze({
    id: 'cms-workflow',
    script: 'benchmarks/evaluator/cms-workflow.mjs',
    args: ({ origin }) => ['--base-url', origin, '--json'],
  }),
  Object.freeze({
    id: 'cms-categories',
    script: 'benchmarks/evaluator/cms-categories.mjs',
    args: ({ origin }) => ['--base-url', origin, '--json'],
  }),
  Object.freeze({
    id: 'cms-users',
    // cms-users.mjs takes the origin positionally and always prints JSON on stdout.
    script: 'benchmarks/evaluator/cms-users.mjs',
    args: ({ origin }) => [origin],
  }),
  Object.freeze({
    id: 'cms-audit-db',
    script: 'benchmarks/evaluator/cms-audit-db.mjs',
    args: ({ origin, container }) => ['--base-url', origin, '--container', container, '--json'],
  }),
]);

export const FULL_SCOPE_EVALUATOR_FILES = Object.freeze(FULL_SCOPE_SUITES.map((suite) => suite.script));

/** Tools that must exist before anything is measured; a missing one fails the run closed. */
export const REQUIRED_TOOLS = Object.freeze(['docker', 'go', 'node']);

export const USAGE = [
  'Usage: node benchmarks/evaluator/independent.mjs --manifest <manifest.json> --arm <B|E> --out <dir> [--scope backend|full] [--task T06|T08|T15 ...]',
  '         [--docker-image postgres:17.12] [--timeout-ms <ms>] [--ready-timeout-ms <ms>] [--keep] [--json]',
  '',
  'Verifies a frozen snapshot, unpacks it outside the repository and runs the frozen',
  'evaluators against the arm backend on a disposable PostgreSQL container.',
  '',
  'Scopes',
  '  backend  the 71-check CMS suite (plus --task pilot checks when requested)',
  '  full     backend plus cms-workflow, cms-categories, cms-users, cms-audit-db',
  '           (read-only psql via docker exec) and the frontend vite build;',
  '           every item must pass and a missing docker/go/node is refused',
  '',
  'Options',
  '  --manifest <path>          snapshot manifest produced by freeze.mjs (required)',
  '  --arm <B|E>                arm to accept (required)',
  '  --out <dir>                evidence directory for acceptance.json (required)',
  '  --scope <backend|full>     acceptance scope (default backend); full also runs the',
  '                             workflow, categories, users and audit-db suites and the',
  '                             frontend vite production build inside the unpacked copy',
  '  --docker-image <image>     PostgreSQL image tag (default ' + DEFAULT_DOCKER_IMAGE + ')',
  '  --timeout-ms <ms>          per-evaluator timeout (default ' + DEFAULT_TIMEOUT_MS + ')',
  '  --ready-timeout-ms <ms>    server readiness timeout (default ' + DEFAULT_READY_TIMEOUT_MS + ')',
  '  --keep                     keep the unpacked workspace for inspection',
  '  --json                     print the acceptance summary as JSON',
  '',
  'Exit codes',
  '  0  acceptance passed',
  '  1  acceptance failed',
  '  2  usage error',
  '  3  refused: missing hash, tampered package, workspace inside the repository,',
  '     hidden fixtures reachable from the workspace, or another integrity guard',
].join('\n');

export class AcceptanceError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = 'AcceptanceError';
    this.details = details;
  }
}

// ------------------------------------------------------------------ guards ----

function isInside(parent, child) {
  const leftover = relative(resolve(parent), resolve(child));
  if (leftover === '') return true;
  return !isAbsolute(leftover) && leftover !== '..' && !leftover.startsWith('..' + sep);
}

/** Fails closed when a workspace would resolve inside the repository under test. */
export function assertOutsideRepository(target, repositoryRoot) {
  const resolvedTarget = resolve(target);
  const resolvedRoot = resolve(repositoryRoot);
  if (isInside(resolvedRoot, resolvedTarget)) {
    throw new RefusalError('workspace resolves inside the repository: ' + resolvedTarget, {
      target: resolvedTarget,
      repositoryRoot: resolvedRoot,
    });
  }
  return resolvedTarget;
}

export function findHiddenFixtures(paths) {
  const found = [];
  for (const path of paths) {
    const segments = path.split('/');
    const name = segments[segments.length - 1] ?? '';
    if (HIDDEN_FIXTURE_BASENAMES.includes(name) || HIDDEN_FIXTURE_PATTERNS.some((pattern) => pattern.test(path))) {
      found.push(path);
    }
  }
  return found;
}

/** Fails closed when hidden acceptance fixtures are reachable from the workspace. */
export function assertNoHiddenFixtures(paths) {
  const found = findHiddenFixtures(paths);
  if (found.length > 0) {
    throw new RefusalError(
      'hidden acceptance fixtures are inside the workspace: ' + found.slice(0, 5).join(', '),
      { paths: found },
    );
  }
  return paths;
}

// -------------------------------------------------------------- acceptance ----

/**
 * Aggregates the full-scope items. A missing item counts as a failure: a scope that did
 * not run everything can never pass, and one failing item fails the whole scope.
 */
export function fullScopeVerdict(items) {
  const list = Array.isArray(items) ? items : [];
  const counts = (key) => list.reduce((sum, item) => sum + (Number.isFinite(item?.[key]) ? item[key] : 0), 0);
  const missing = FULL_SCOPE_ITEMS.filter((id) => !list.some((item) => item?.id === id));
  const failing = list
    .filter((item) => !FULL_SCOPE_ITEMS.includes(item?.id)
      || item?.status !== 'pass'
      || (item?.failed ?? 1) !== 0
      // An item that reported no passing check is not evidence of anything.
      || !(item?.passed > 0))
    .map((item) => (typeof item?.id === 'string' ? item.id : 'unknown'));
  return {
    status: missing.length === 0 && failing.length === 0 ? 'pass' : 'fail',
    passed: counts('passed'),
    failed: counts('failed'),
    missing,
    failing,
  };
}

/**
 * Derives the acceptance verdict from measured results. A drift in the number of suite
 * checks counts as a failure, never as a pass.
 */
export function derivedStatus({ suite, hidden, scope = DEFAULT_SCOPE, full = null }) {
  if (!SCOPES.includes(scope)) return 'fail';
  if (!suite || suite.status !== 'pass') return 'fail';
  if (suite.checks !== EXPECTED_SUITE_CHECKS) return 'fail';
  if ((suite.failed ?? 1) !== 0 || (suite.passed ?? 0) !== EXPECTED_SUITE_CHECKS) return 'fail';
  // Hidden pilot checks are optional: baseline qualification is the 71-check CMS suite.
  // When tasks are requested, every one of them must pass.
  if (!Array.isArray(hidden)) return 'fail';
  for (const task of hidden) {
    if (!HIDDEN_TASKS.includes(task.task)) return 'fail';
    if (task.status !== 'pass' || (task.failed ?? 1) !== 0 || !(task.passed > 0)) return 'fail';
  }
  // A full-scope record without its measured items is an incomplete run, not a pass.
  if (scope === 'full') {
    if (!full || full.scope !== 'full' || !Array.isArray(full.items)) return 'fail';
    if (fullScopeVerdict(full.items).status !== 'pass') return 'fail';
  }
  return 'pass';
}

/**
 * Builds the acceptance record. formal and independentReview are hard-coded so no caller
 * or input field can turn this evidence into a formal sign-off.
 */
export function buildAcceptance({
  arm = null,
  sourceCommit = null,
  manifest = null,
  packageInfo = null,
  evaluator = null,
  workspace = null,
  environment = null,
  suite = null,
  hidden = [],
  scope = DEFAULT_SCOPE,
  full = null,
  refusal = null,
  failure = null,
} = {}) {
  const totals = { passed: suite?.passed ?? 0, failed: suite?.failed ?? 0 };
  for (const task of hidden) {
    totals.passed += task.passed ?? 0;
    totals.failed += task.failed ?? 0;
  }
  for (const item of full?.items ?? []) {
    totals.passed += item.passed ?? 0;
    totals.failed += item.failed ?? 0;
  }
  const status = refusal ? 'refused' : failure ? 'fail' : derivedStatus({ suite, hidden, scope, full });
  return {
    schemaVersion: ACCEPTANCE_SCHEMA_VERSION,
    kind: ACCEPTANCE_KIND,
    status,
    formal: false,
    independentReview: 'not_performed',
    scope,
    expectedFullItems: [...FULL_SCOPE_ITEMS],
    arm,
    sourceCommit,
    manifest,
    package: packageInfo,
    evaluator,
    workspace,
    environment,
    suite,
    hidden,
    full,
    totals,
    refusal: refusal ? { message: refusal.message, details: refusal.details ?? {} } : null,
    failure: failure ? { message: failure.message, details: failure.details ?? {} } : null,
    limits: [
      'This record is structured evidence for a human reviewer; formal independent review was not performed.',
      'formal is always false: a passing run proves the frozen package builds and passes the frozen checks.',
      'The hidden checks are the three preregistered pilot tasks T06, T08 and T15, not a full CMS-13 or a11y review.',
      ...(scope === 'full'
        ? [
          'The full scope adds cms-workflow, cms-categories, cms-users, cms-audit-db and the frontend build; every item must pass.',
          'The frontend build runs inside the unpacked copy with the host-installed node_modules for the frozen lockfile.',
          'Workspace packages that the frozen snapshot does not contain cannot be rebuilt; each item reports them explicitly.',
        ]
        : []),
    ],
  };
}

// --------------------------------------------------------------- utilities ----

function log(message) {
  process.stderr.write('[independent] ' + message + '\n');
}

async function freePort() {
  return new Promise((settle, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => settle(port));
    });
  });
}

async function waitFor(probe, { timeoutMs, intervalMs = 500 }) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await probe()) return true;
    await sleep(intervalMs);
  }
  return false;
}

/** Keeps per-item results in acceptance.json; long failure details are truncated. */
export function summarizeChecks(report) {
  const checks = Array.isArray(report?.checks) ? report.checks : [];
  return checks.map((check) => {
    const entry = { id: check.id, name: check.name, status: check.status };
    if (check.status !== 'pass' && check.detail !== undefined) entry.detail = String(check.detail).slice(0, 500);
    return entry;
  });
}

/**
 * Normalizes the report of an additional acceptance suite. cms-workflow, cms-categories and
 * cms-audit-db record {status, passed, failed, checks[]}; cms-users records expected/actual
 * pairs without a status, so the status is derived from the pair.
 */
export function normalizeSubSuiteReport(report) {
  if (!report || typeof report !== 'object' || Array.isArray(report)) return null;
  const checks = Array.isArray(report.checks) ? report.checks : [];
  const results = checks.map((check, index) => {
    const identifier = typeof check?.id === 'string' && check.id !== '' ? check.id : 'check-' + (index + 1);
    const entry = { id: identifier, name: typeof check?.name === 'string' ? check.name : identifier };
    if (typeof check?.status === 'string') {
      entry.status = check.status === 'pass' ? 'pass' : 'fail';
    } else if (check && Object.hasOwn(check, 'expected')) {
      entry.status = String(check.actual) === String(check.expected) ? 'pass' : 'fail';
      entry.expected = check.expected;
      entry.actual = check.actual;
    } else {
      // Observations without an expectation (for example the competing-disable pair of
      // cms-users) are recorded but neither verified nor counted as failures; the exits
      // code and the suite verdict decide the item.
      entry.status = 'unverified';
    }
    if (entry.status !== 'pass' && entry.status !== 'unverified' && check?.detail !== undefined) {
      entry.detail = String(check.detail).slice(0, 500);
    }
    return entry;
  });
  const status = report.status === 'pass' ? 'pass' : 'fail';
  const passed = results.filter((entry) => entry.status === 'pass').length;
  const failed = results.filter((entry) => entry.status === 'fail').length;
  return {
    status,
    passed,
    failed,
    unverified: results.filter((entry) => entry.status === 'unverified').length,
    checks: results.length,
    results,
    reason: typeof report.reason === 'string' ? report.reason.slice(0, 500) : null,
    // A failing run whose recorded checks all matched failed on an unrecorded assertion.
    unattributed: status === 'fail' && failed === 0,
  };
}

/** Tools a run cannot do without. A missing tool fails the run closed, never silently. */
export function missingTools(probes) {
  const available = probes ?? {};
  return REQUIRED_TOOLS.filter((name) => available[name]?.available !== true);
}

export function assertRequiredTools(probes, scope = DEFAULT_SCOPE) {
  const missing = missingTools(probes);
  if (missing.length > 0) {
    const details = Object.fromEntries(missing.map((name) => [name, probes?.[name]?.detail ?? 'unavailable']));
    throw new RefusalError(
      'required tools are unavailable for the ' + scope + ' scope: ' + missing.join(', '),
      { scope, missing, probes: details },
    );
  }
  return probes;
}

/**
 * File/link dependencies of the frozen frontend that resolve outside the frozen arm
 * workspace. They cannot be rebuilt from the snapshot, so they are reported per item
 * instead of failing silently.
 */
export function escapingFileDependencies(packageJson, { frontendDir, workspaceRoot }) {
  const found = [];
  for (const section of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) {
    const dependencies = packageJson?.[section];
    if (!dependencies || typeof dependencies !== 'object') continue;
    for (const [name, spec] of Object.entries(dependencies)) {
      const text = String(spec ?? '');
      const match = /^(?:file|link):(.+)$/.exec(text);
      if (!match) continue;
      const target = resolve(frontendDir, match[1]);
      if (isInside(workspaceRoot, target)) continue;
      found.push({ name, section, spec: text, target });
    }
  }
  return found;
}

// --------------------------------------------------------- linked modules ----

/** Dependency entries that are CLI shims or tool caches, never an importable package. */
const SKIPPED_DEPENDENCY_KEYS = Object.freeze(['.bin', '.cache', '.vite']);

const LINK_TYPE = process.platform === 'win32' ? 'junction' : 'dir';

/**
 * Points destination at target without ever replacing an installed copy: a real directory
 * already present in the tree wins, a link to the same target is left alone, and a stale
 * link is replaced. Returns true when a link was written.
 */
async function linkDependency(destination, target) {
  const existing = await lstat(destination).catch(() => null);
  if (existing) {
    if (!existing.isSymbolicLink()) return false;
    const current = await realpath(destination).catch(() => null);
    const wanted = await realpath(target).catch(() => null);
    if (current !== null && current === wanted) return false;
    await rm(destination, { force: true });
  }
  await symlink(target, destination, LINK_TYPE);
  return true;
}

/** Lists the installed dependency names of one node_modules directory, scoped packages expanded. */
export async function dependencyEntryNames(directory) {
  const entries = await readdir(directory, { withFileTypes: true }).catch((error) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  const names = [];
  for (const entry of [...entries].sort((left, right) => comparePaths(left.name, right.name))) {
    if (SKIPPED_DEPENDENCY_KEYS.includes(entry.name)) continue;
    if (!entry.name.startsWith('@')) {
      names.push(entry.name);
      continue;
    }
    const scoped = await readdir(join(directory, entry.name), { withFileTypes: true }).catch(() => []);
    for (const inner of [...scoped].sort((left, right) => comparePaths(left.name, right.name))) {
      names.push(entry.name + '/' + inner.name);
    }
  }
  return names;
}

function readJsonText(text, label) {
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new RefusalError(label + ' is not valid JSON: ' + error.message);
  }
}

/**
 * Identifies a restored linked module from its own tree: the go module path, the npm
 * package name, or "files" for a plain data tree (the shared contracts) that has neither.
 */
export async function readLinkedModuleIdentity(packageRoot) {
  const goMod = await readFile(join(packageRoot, 'go.mod'), 'utf8').catch(() => null);
  if (goMod !== null) {
    const match = /^module\s+(\S+)\s*$/m.exec(goMod);
    return { kind: 'go', name: match ? match[1] : null };
  }
  const text = await readFile(join(packageRoot, 'package.json'), 'utf8').catch(() => null);
  if (text !== null) {
    const parsed = readJsonText(text, 'a frozen workspace package.json');
    if (typeof parsed?.name !== 'string' || parsed.name === '') {
      throw new RefusalError('a frozen workspace package has no name: ' + packageRoot);
    }
    return { kind: 'node', name: parsed.name };
  }
  return { kind: 'files', name: null };
}

/**
 * Asserts every linked module of the manifest sits at its repository-relative path inside
 * the unpacked tree, with the identity the manifest recorded. A snapshot that lost a linked
 * module is refused instead of building the arm against a different tree.
 */
export async function restoreLinkedModules({ unpackedRoot, records = [] }) {
  const restored = [];
  const missing = [];
  for (const record of records) {
    const path = join(unpackedRoot, record.root);
    const info = await stat(path).catch(() => null);
    if (!info || !info.isDirectory()) {
      missing.push(record.root);
      continue;
    }
    const identity = await readLinkedModuleIdentity(path);
    if (identity.name !== null && identity.name !== record.module) {
      throw new RefusalError(
        'linked module ' + record.root + ' identifies as ' + identity.name + ' but the manifest records ' + record.module,
        { root: record.root, expected: record.module, actual: identity.name },
      );
    }
    restored.push({
      module: record.module,
      root: record.root,
      kind: identity.kind,
      files: Array.isArray(record.files) ? record.files.length : 0,
    });
  }
  if (missing.length > 0) {
    throw new RefusalError(
      'the snapshot did not restore linked module(s): ' + missing.join(', '),
      { missing, restored: restored.map((entry) => entry.root) },
    );
  }
  return { restored, missing };
}

/**
 * A file:/link: dependency of the frozen frontend is only buildable when the snapshot
 * restores the target inside a frozen linked module. Returns the entries nothing covers, so
 * an incomplete package fails closed instead of building against a half tree.
 */
export function uncoveredFileDependencies(packageJson, { frontendDir, workspaceRoot, unpackedRoot, records = [] }) {
  return escapingFileDependencies(packageJson, { frontendDir, workspaceRoot })
    .filter((entry) => !records.some((record) => isInside(join(unpackedRoot, record.root), entry.target)))
    // Evidence and manifests use POSIX separators on every platform.
    .map((entry) => ({ ...entry, resolved: relative(unpackedRoot, entry.target).split(sep).join('/') }));
}

/**
 * Restores the installed dependencies of the frozen node workspace packages. The snapshot
 * never carries node_modules, so the host cache supplies them under the same rule the
 * frontend toolchain follows: sibling workspace packages are linked to the frozen copies,
 * every other dependency to the one the host actually installed. Nothing is downloaded and
 * nothing is installed. A workspace: specifier without a frozen sibling fails closed.
 */
export async function linkLinkedModuleDependencies({ repositoryRoot, unpackedRoot, records = [] }) {
  const frozen = [];
  for (const record of records) {
    const packageRoot = join(unpackedRoot, record.root);
    const identity = await readLinkedModuleIdentity(packageRoot);
    if (identity.kind !== 'node') continue;
    const declared = readJsonText(await readFile(join(packageRoot, 'package.json'), 'utf8'), 'a frozen workspace package.json');
    frozen.push({ record, packageRoot, name: identity.name, declared });
  }
  const byName = new Map(frozen.map((entry) => [entry.name, entry]));
  const modules = [];
  const uncovered = [];
  for (const entry of frozen) {
    const hostDeps = join(repositoryRoot, entry.record.root, 'node_modules');
    const target = join(entry.packageRoot, 'node_modules');
    await mkdir(target, { recursive: true });
    const workspaceLinks = [];
    const hostLinks = [];
    const missing = [];
    for (const name of await dependencyEntryNames(hostDeps)) {
      const installed = await realpath(join(hostDeps, name)).catch(() => null);
      if (installed === null) {
        missing.push(name);
        continue;
      }
      const sibling = byName.get(name);
      const destination = join(target, ...name.split('/'));
      await mkdir(dirname(destination), { recursive: true });
      if (sibling) {
        await linkDependency(destination, sibling.packageRoot);
        workspaceLinks.push(name);
        continue;
      }
      await linkDependency(destination, installed);
      hostLinks.push({ name, host: relative(repositoryRoot, installed) });
    }
    for (const [name, spec] of Object.entries(entry.declared?.dependencies ?? {})) {
      if (!String(spec).startsWith('workspace:')) continue;
      if (!byName.has(name)) uncovered.push({ module: entry.name, dependency: name, root: entry.record.root });
    }
    modules.push({
      module: entry.name,
      root: entry.record.root,
      workspaceLinks,
      hostLinks: hostLinks.length,
      missing,
    });
  }
  if (uncovered.length > 0) {
    throw new RefusalError(
      'the snapshot does not freeze the workspace dependencies of '
        + uncovered.map((entry) => entry.module + ' -> ' + entry.dependency).join(', '),
      { uncovered },
    );
  }
  return { modules, uncovered, source: 'host' };
}

/** Links the frozen workspace packages into a node_modules directory that lacks them. */
export async function linkFrozenWorkspacePackages({ dependenciesRoot, unpackedRoot, records = [] }) {
  const linked = [];
  for (const record of records) {
    const packageRoot = join(unpackedRoot, record.root);
    const identity = await readLinkedModuleIdentity(packageRoot);
    // Only npm packages are resolvable by name; a Go module or a plain data tree is not.
    if (identity.kind !== 'node' || identity.name === null) continue;
    const destination = join(dependenciesRoot, ...identity.name.split('/'));
    const installed = await stat(join(destination, 'package.json')).then(() => true, () => false);
    if (installed) continue;
    await mkdir(dirname(destination), { recursive: true });
    await linkDependency(destination, packageRoot);
    linked.push({ name: identity.name, root: record.root });
  }
  return { linked };
}

function parseEvaluatorOutput(result, label) {
  const stdout = result.stdout.toString('utf8').trim();
  if (stdout === '') {
    throw new AcceptanceError(label + ' produced no JSON output', { stderr: result.stderr.slice(-2000) });
  }
  try {
    return JSON.parse(stdout);
  } catch (error) {
    throw new AcceptanceError(label + ' output is not JSON: ' + error.message, {
      stdout: stdout.slice(0, 2000),
      stderr: result.stderr.slice(-2000),
    });
  }
}

async function describeEvaluator(repositoryRoot, scope = DEFAULT_SCOPE) {
  const tracked = scope === 'full' ? [...EVALUATOR_FILES, ...FULL_SCOPE_EVALUATOR_FILES] : [...EVALUATOR_FILES];
  const commit = await runProcess('git', ['rev-parse', 'HEAD'], { cwd: repositoryRoot });
  // Scope the dirty flag to the frozen evaluator files that actually ran, so other
  // untracked files in the directory cannot mark the evaluator as modified.
  const status = await runProcess('git', ['status', '--porcelain', '--', ...tracked], { cwd: repositoryRoot });
  const files = [];
  for (const path of tracked) {
    files.push({ path, sha256: sha256(await readFile(join(repositoryRoot, path))) });
  }
  return {
    commit: commit.code === 0 ? commit.stdout.toString('utf8').trim() : null,
    dirty: status.code === 0 && status.stdout.toString('utf8').trim() !== '',
    files,
    expectedSuiteChecks: EXPECTED_SUITE_CHECKS,
    hiddenTasks: [...HIDDEN_TASKS],
    scope,
    fullScopeItems: scope === 'full' ? [...FULL_SCOPE_ITEMS] : [],
  };
}

// ------------------------------------------------------------- full scope ----

function pathExists(path) {
  return stat(path).then(() => true, () => false);
}

async function probeTool(command, args) {
  try {
    const result = await runProcess(command, args, { timeoutMs: 30000 });
    const text = (result.stdout.toString('utf8') + String(result.stderr ?? '')).trim();
    if (result.code !== 0) {
      return { available: false, detail: text.slice(0, 500) || 'exit code ' + result.code };
    }
    return { available: true, version: (text.split(/\r?\n/)[0] ?? '').trim(), detail: text.slice(0, 500) };
  } catch (error) {
    return { available: false, detail: error.message };
  }
}

async function recordSubSuite({ definition, run, args, outDir }) {
  const evidence = definition.id + '.json';
  const item = {
    id: definition.id,
    script: definition.script,
    command: ['node', definition.script, ...args],
    exitCode: run.code,
    timedOut: run.timedOut === true,
    durationMs: run.durationMs ?? null,
    status: 'fail',
    passed: 0,
    failed: 1,
    checks: 0,
    results: [],
    evidence,
    reason: null,
  };
  const stdout = run.stdout.toString('utf8').trim();
  let report = null;
  if (stdout === '') {
    item.reason = 'the suite produced no JSON output';
  } else {
    try {
      report = JSON.parse(stdout);
    } catch (error) {
      item.reason = 'the suite output is not JSON: ' + error.message;
    }
  }
  if (report !== null) await writeFile(join(outDir, evidence), JSON.stringify(report, null, 2) + '\n');
  const stderr = String(run.stderr ?? '').trim();
  if (stderr !== '') await writeFile(join(outDir, definition.id + '.log'), stderr + '\n');
  const normalized = normalizeSubSuiteReport(report);
  if (normalized) {
    item.passed = normalized.passed;
    item.failed = normalized.failed;
    item.checks = normalized.checks;
    item.results = normalized.results;
    if (normalized.reason) item.reason = normalized.reason;
    if (normalized.unattributed) item.unattributed = true;
    if (normalized.unverified > 0) item.unverified = normalized.unverified;
  }
  item.status = normalized && normalized.status === 'pass' && run.code === 0 && !run.timedOut ? 'pass' : 'fail';
  if (item.status === 'fail' && item.failed === 0) item.failed = 1;
  return item;
}

// ESC, a literal "[", the parameters, then "m". String.fromCharCode avoids escape soup.
const BUILD_CAUSE_PATTERN = new RegExp([
  'UNRESOLVED_IMPORT',
  'ERR_[A-Z_]+',
  'Cannot find',
  'Could not resolve',
  'Module not found',
  'Failed to resolve',
  'error during build',
].join('|'), 'i');
const ANSI_PATTERN = new RegExp(
  String.fromCharCode(27) + String.fromCharCode(91) + '[0-9;]*m',
  'g',
);
const BOX_DECORATION = [' ', '│', '╭', '╰', '─', '╯', '╮', '┌', '┐', '├', '┤', '┬', '┴', '┼', '>'];

function trimDecoration(line) {
  let index = 0;
  while (index < line.length && BOX_DECORATION.includes(line[index])) index += 1;
  return line.slice(index).trim();
}

/**
 * Picks the lines that explain a failed build. vite renders the cause inside an ANSI box and
 * ends with a stack, so neither the head nor the tail alone names the reason.
 */
export function describeBuildFailure(output) {
  const text = String(output ?? '').replace(ANSI_PATTERN, '');
  const readable = text.split(String.fromCharCode(10))
    .map((line) => trimDecoration(line))
    .filter((line) => line !== '' && !line.startsWith('at ') && /[A-Za-z0-9]/.test(line));
  const primary = readable.filter((line) => BUILD_CAUSE_PATTERN.test(line));
  const secondary = readable.filter((line) => /error|failed|cannot|resolve|not found/i.test(line));
  const picked = (primary.length > 0 ? primary : secondary.length > 0 ? secondary : readable).slice(0, 3).join(' | ');
  return picked.slice(0, 500);
}

/**
 * Builds the frozen frontend with vite inside the unpacked copy. Dependencies are the only
 * thing taken from the host; the source, the config and the output stay in the workspace.
 */
async function runFrontendBuild({ repositoryRoot, armRoot, workspace, unpackedRoot, records, outDir, timeoutMs }) {
  const startedAt = Date.now();
  const frontendDir = join(workspace, 'frontend');
  const item = {
    id: 'frontend-build',
    script: 'frontend',
    command: [],
    exitCode: null,
    timedOut: false,
    durationMs: 0,
    status: 'fail',
    passed: 0,
    failed: 2,
    checks: 2,
    results: [],
    evidence: 'frontend-build.log',
    reason: null,
    dependencies: null,
    unfrozenWorkspaceDependencies: [],
    restoredWorkspaceDependencies: [],
    workspaceDependencies: null,
    dist: null,
  };
  const finish = async (reason) => {
    item.durationMs = Date.now() - startedAt;
    if (reason) item.reason = reason;
    if (item.results.length === 0) {
      item.results = [
        { id: 'vite-build', name: 'vite build exits 0', status: 'fail', ...(reason ? { detail: reason.slice(0, 500) } : {}) },
        { id: 'dist-entry', name: 'frontend/dist/index.html is emitted', status: 'fail' },
      ];
    }
    item.checks = item.results.length;
    item.passed = item.results.filter((entry) => entry.status === 'pass').length;
    item.failed = item.results.length - item.passed;
    item.status = item.failed === 0 && item.results.length > 0 ? 'pass' : 'fail';
    await writeFile(join(outDir, 'frontend-build.json'), JSON.stringify(item, null, 2) + '\n').catch(() => {});
    return item;
  };

  let packageJson;
  try {
    packageJson = JSON.parse(await readFile(join(frontendDir, 'package.json'), 'utf8'));
  } catch (error) {
    return finish('the frozen arm has no readable frontend/package.json: ' + error.message);
  }
  const escaping = escapingFileDependencies(packageJson, { frontendDir, workspaceRoot: workspace });
  const uncovered = uncoveredFileDependencies(packageJson, { frontendDir, workspaceRoot: workspace, unpackedRoot, records });
  item.unfrozenWorkspaceDependencies = uncovered;
  item.restoredWorkspaceDependencies = escaping
    .filter((entry) => !uncovered.some((candidate) => candidate.name === entry.name && candidate.section === entry.section))
    .map((entry) => ({ name: entry.name, section: entry.section, spec: entry.spec, resolved: relative(unpackedRoot, entry.target) }));
  const lockfile = await readFile(join(frontendDir, 'pnpm-lock.yaml')).then((buffer) => sha256(buffer), () => null);
  const hostNodeModules = join(repositoryRoot, armRoot, 'frontend', 'node_modules');
  const dependencyRoot = join(frontendDir, 'node_modules');
  const viteCli = join(dependencyRoot, 'vite', 'bin', 'vite.js');
  if (await pathExists(viteCli)) {
    item.dependencies = { source: 'snapshot', path: 'frontend/node_modules', lockfileSha256: lockfile };
  } else {
    if (!(await pathExists(hostNodeModules))) {
      return finish('frontend dependencies are not installed on this host: ' + relative(repositoryRoot, hostNodeModules));
    }
    try {
      await cp(hostNodeModules, dependencyRoot, { recursive: true, verbatimSymlinks: true, force: true });
    } catch (error) {
      return finish('copying the frontend dependencies into the workspace failed: ' + error.message);
    }
    item.dependencies = {
      source: 'host',
      path: relative(repositoryRoot, hostNodeModules),
      lockfileSha256: lockfile,
      copiedIntoWorkspace: true,
    };
    if (!(await pathExists(viteCli))) {
      return finish('the frontend toolchain has no vite entry point after copying the dependencies');
    }
  }

  // A frontend that imports a workspace path the snapshot does not freeze cannot be built
  // from the frozen package; refusing is the only honest outcome.
  if (uncovered.length > 0) {
    throw new RefusalError(
      'the frozen arm frontend depends on workspace paths the snapshot does not freeze: '
        + uncovered.map((entry) => entry.name + ' (' + entry.resolved + ')').join(', '),
      { root: armRoot, uncovered },
    );
  }
  item.workspaceDependencies = await linkLinkedModuleDependencies({ repositoryRoot, unpackedRoot, records });
  item.workspacePackages = await linkFrozenWorkspacePackages({ dependenciesRoot: dependencyRoot, unpackedRoot, records });
  log('arm frontend: ' + item.workspaceDependencies.modules.length + ' frozen workspace package(s) restored');

  const distDir = join(frontendDir, 'dist');
  await rm(distDir, { recursive: true, force: true });
  log('arm frontend: vite build in ' + relative(workspace, frontendDir));
  const run = await runProcess(process.execPath, [viteCli, 'build', '--logLevel', 'warn'], {
    cwd: frontendDir,
    env: { ...process.env, CI: '1', NODE_ENV: 'production', NO_COLOR: '1', FORCE_COLOR: '0' },
    timeoutMs,
  });
  item.command = ['node', 'frontend/node_modules/vite/bin/vite.js', 'build', '--logLevel', 'warn'];
  item.exitCode = run.code;
  item.timedOut = run.timedOut === true;
  const output = run.stdout.toString('utf8') + String(run.stderr ?? '');
  await writeFile(join(outDir, 'frontend-build.log'), output);
  const files = await listFiles(distDir).catch(() => []);
  item.dist = { path: 'frontend/dist', files: files.length, hasIndexHtml: files.includes('index.html') };
  item.results = [
    {
      id: 'vite-build',
      name: 'vite build exits 0',
      status: run.code === 0 && !run.timedOut ? 'pass' : 'fail',
      ...(run.code === 0 && !run.timedOut
        ? {}
        : { detail: describeBuildFailure(output) || 'exit code ' + run.code }),
    },
    {
      id: 'dist-entry',
      name: 'frontend/dist/index.html is emitted',
      status: item.dist.hasIndexHtml ? 'pass' : 'fail',
    },
  ];
  const failed = item.results.find((entry) => entry.status === 'fail');
  return finish(failed?.detail ?? null);
}

async function runFullScope({ origin, container, repositoryRoot, armRoot, workspace, unpackedRoot, records, outDir, timeoutMs }) {
  const items = [];
  for (const definition of FULL_SCOPE_SUITES) {
    const args = definition.args({ origin, container });
    log('arm full scope: ' + definition.id);
    const run = await runProcess(process.execPath, [join(repositoryRoot, definition.script), ...args], {
      cwd: repositoryRoot,
      timeoutMs,
    });
    const item = await recordSubSuite({ definition, run, args, outDir });
    items.push(item);
    log('arm full scope: ' + definition.id + ' ' + item.status + ' (' + item.passed + ' passed, ' + item.failed + ' failed)');
  }
  const frontend = await runFrontendBuild({ repositoryRoot, armRoot, workspace, unpackedRoot, records, outDir, timeoutMs });
  items.push(frontend);
  log('arm full scope: frontend-build ' + frontend.status + ' (' + frontend.passed + ' passed, ' + frontend.failed + ' failed)');
  return { scope: 'full', items, ...fullScopeVerdict(items) };
}

// ---------------------------------------------------------------- database ----

async function startDatabase({ image, readyTimeoutMs }) {
  const container = 'ocf-independent-' + randomUUID().slice(0, 8);
  const started = await runProcess('docker', [
    'run', '--rm', '-d', '--name', container,
    '-e', 'POSTGRES_USER=ocf', '-e', 'POSTGRES_PASSWORD=ocf', '-e', 'POSTGRES_DB=cms',
    '-p', '127.0.0.1::5432', image,
  ]);
  if (started.code !== 0) {
    throw new AcceptanceError('docker run failed for ' + image + ': ' + started.stderr.trim());
  }
  const ready = await waitFor(async () => {
    const probe = await runProcess('docker', ['exec', container, 'pg_isready', '-h', '127.0.0.1', '-U', 'ocf', '-d', 'cms'], { timeoutMs: 15000 });
    return probe.code === 0;
  }, { timeoutMs: readyTimeoutMs, intervalMs: 1000 });
  const cleanup = () => runProcess('docker', ['rm', '-f', container]);
  if (!ready) {
    await cleanup();
    throw new AcceptanceError('PostgreSQL ' + image + ' did not become ready');
  }
  const published = await runProcess('docker', ['port', container, '5432/tcp']);
  const binding = (published.stdout.toString('utf8').trim().split('\n')[0] ?? '').trim();
  const separator = binding.lastIndexOf(':');
  if (separator === -1) {
    await cleanup();
    throw new AcceptanceError('docker port returned an unexpected binding: ' + JSON.stringify(binding));
  }
  const port = binding.slice(separator + 1);
  if (!/^[0-9]+$/.test(port)) {
    await cleanup();
    throw new AcceptanceError('docker port returned an unexpected port: ' + JSON.stringify(binding));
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

// ------------------------------------------------------------------- server ----

async function startServer({ binary, backendDir, env, origin, readyTimeoutMs }) {
  const child = spawn(binary, ['serve'], { cwd: backendDir, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const chunks = [];
  child.stdout.on('data', (chunk) => chunks.push(chunk));
  child.stderr.on('data', (chunk) => chunks.push(chunk));
  const state = { child, chunks, exited: null };
  child.on('error', (error) => {
    state.exited = { code: null, signal: null, error: error.message };
  });
  child.on('exit', (code, signal) => {
    state.exited = { code, signal };
  });
  const ready = await waitFor(async () => {
    if (state.exited) return true;
    try {
      const response = await fetch(origin + '/api/v1/health/ready', { signal: AbortSignal.timeout(2000) });
      return response.status === 200;
    } catch {
      return false;
    }
  }, { timeoutMs: readyTimeoutMs, intervalMs: 250 });
  if (state.exited) {
    throw new AcceptanceError('the backend exited before becoming ready', {
      exit: state.exited,
      log: Buffer.concat(state.chunks).toString('utf8').slice(-4000),
    });
  }
  if (!ready) throw new AcceptanceError('the backend did not become ready at ' + origin);
  return state;
}

async function stopServer(state, logPath) {
  if (!state) return;
  if (!state.exited) {
    state.child.kill('SIGTERM');
    await waitFor(() => Promise.resolve(Boolean(state.exited)), { timeoutMs: 5000, intervalMs: 100 });
    if (!state.exited) state.child.kill('SIGKILL');
  }
  try {
    await writeFile(logPath, Buffer.concat(state.chunks).toString('utf8'));
  } catch {
    // Evidence logging must never mask the acceptance result.
  }
}

// --------------------------------------------------------------- runner ----

/** Reads the acceptance scope. Unknown scopes are a usage error, never a silent default. */
export function parseScope(value) {
  const scope = String(value ?? '').trim().toLowerCase();
  if (!SCOPES.includes(scope)) {
    throw new UsageError('--scope must be backend or full, got ' + JSON.stringify(value));
  }
  return scope;
}

function parseArgs(argv) {
  const options = {
    manifest: undefined,
    arm: undefined,
    out: undefined,
    scope: undefined,
    dockerImage: DEFAULT_DOCKER_IMAGE,
    timeoutMs: DEFAULT_TIMEOUT_MS,
    readyTimeoutMs: DEFAULT_READY_TIMEOUT_MS,
    tasks: [],
    keep: false,
    json: false,
    help: false,
  };
  const names = {
    '--manifest': 'manifest',
    '--arm': 'arm',
    '--out': 'out',
    '--scope': 'scope',
    '--docker-image': 'dockerImage',
    '--timeout-ms': 'timeoutMs',
    '--ready-timeout-ms': 'readyTimeoutMs',
  };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    const equals = argument.indexOf('=');
    const flag = equals === -1 ? argument : argument.slice(0, equals);
    const inline = equals === -1 ? undefined : argument.slice(equals + 1);
    if (Object.hasOwn(names, flag)) {
      const value = inline ?? argv[(index += 1)];
      if (value === undefined || value === '') throw new UsageError(flag + ' requires a value');
      const key = names[flag];
      if (key === 'timeoutMs' || key === 'readyTimeoutMs') {
        const parsed = Number.parseInt(value, 10);
        if (!Number.isSafeInteger(parsed) || parsed <= 0) throw new UsageError(flag + ' requires a positive integer');
        options[key] = parsed;
      } else {
        options[key] = value;
      }
      continue;
    }
    if (flag === '--task') {
      const value = inline ?? argv[(index += 1)];
      if (value === undefined || value === '') throw new UsageError('--task requires T06, T08 or T15');
      const task = value.trim().toUpperCase();
      if (!HIDDEN_TASKS.includes(task)) throw new UsageError('--task must be T06, T08 or T15, got ' + JSON.stringify(value));
      if (!options.tasks.includes(task)) options.tasks.push(task);
      continue;
    }
    if (flag === '--keep' || flag === '--json' || flag === '--help' || flag === '-h') {
      if (inline !== undefined) throw new UsageError(flag + ' does not take a value');
      if (flag === '--help' || flag === '-h') options.help = true;
      else options[flag.slice(2)] = true;
      continue;
    }
    throw new UsageError('unknown option: ' + argument);
  }
  if (options.help) return options;
  for (const required of ['manifest', 'arm', 'out']) {
    if (options[required] === undefined) throw new UsageError('missing --' + required);
  }
  const wanted = options.arm.trim().toUpperCase().replace(/^ARM-/, '');
  if (!Object.hasOwn(ARMS, wanted)) throw new UsageError('--arm must be B or E, got ' + JSON.stringify(options.arm));
  options.arm = wanted;
  options.scope = options.scope === undefined ? DEFAULT_SCOPE : parseScope(options.scope);
  return options;
}

/**
 * Runs the full independent acceptance for one arm and always writes acceptance.json.
 * Integrity guards throw RefusalError, which becomes status "refused" and exit code 3.
 */
export async function runAcceptance(options) {
  const outDir = resolve(options.out);
  await mkdir(outDir, { recursive: true });
  const repositoryRoot = await realpath(REPOSITORY_ROOT);
  const manifestPath = resolve(options.manifest);
  const scope = options.scope === undefined ? DEFAULT_SCOPE : parseScope(options.scope);
  const context = {
    stage: 'manifest',
    arm: options.arm,
    scope,
    workspace: null,
    database: null,
    server: null,
    tempRoot: null,
    keep: options.keep === true,
    manifestSha256: null,
    manifestSelfSha256: null,
    packageInfo: null,
    evaluator: null,
    environment: null,
    suite: null,
    hidden: [],
    full: null,
    tools: null,
    sourceCommit: null,
  };
  let refusal = null;
  let failure = null;
  try {
    context.stage = 'manifest';
    log('arm ' + options.arm + ': reading ' + manifestPath);
    const manifestText = await readFile(manifestPath, 'utf8').catch(() => {
      throw new RefusalError('cannot read the snapshot manifest: ' + manifestPath);
    });
    context.manifestSha256 = sha256(manifestText);
    let manifest;
    try {
      manifest = JSON.parse(manifestText);
    } catch (error) {
      throw new RefusalError('the snapshot manifest is not valid JSON: ' + error.message);
    }
    verifyManifest(manifest);
    context.manifestSelfSha256 = manifest.manifestSha256;
    context.sourceCommit = manifest.sourceCommit;
    const arm = selectArm(manifest, options.arm);
    const manifestDir = dirname(manifestPath);

    context.stage = 'package';
    const archives = [];
    const records = [
      { record: arm, label: 'arm ' + arm.arm },
      ...manifest.linkedModules.map((module) => ({ record: module, label: 'module ' + module.module })),
    ];
    for (const { record, label } of records) {
      const buffer = await readFile(join(manifestDir, record.archive.path)).catch(() => {
        throw new RefusalError(label + ' archive is missing: ' + record.archive.path);
      });
      if (buffer.length !== record.archive.bytes) {
        throw new RefusalError(label + ' archive length mismatch: expected ' + record.archive.bytes + ', got ' + buffer.length);
      }
      if (sha256(buffer) !== record.archive.sha256) {
        throw new RefusalError(label + ' archive sha256 mismatch: the package was modified');
      }
      archives.push({ record, label, buffer });
    }

    context.stage = 'unpack';
    const tempRoot = await mkdtemp(join(os.tmpdir(), 'ocf-independent-'));
    context.tempRoot = tempRoot;
    const resolvedTemp = await realpath(tempRoot);
    assertOutsideRepository(resolvedTemp, repositoryRoot);
    const extracted = [];
    for (const archive of archives) {
      const entries = await extractTar(archive.buffer, resolvedTemp);
      extracted.push(...entries.map((entry) => entry.path));
    }
    assertNoHiddenFixtures(extracted);
    const expectedFiles = [...arm.files, ...manifest.linkedModules.flatMap((module) => module.files)];
    const verified = await verifyExtractedTree(resolvedTemp, expectedFiles);
    // Linked modules must reappear at their repository-relative paths: arm-e resolves
    // file:../../../../packages/orangeview and workspace:* @orangecode/core there.
    const linked = await restoreLinkedModules({ unpackedRoot: resolvedTemp, records: manifest.linkedModules });

    const workspace = await realpath(join(resolvedTemp, arm.root)).catch(() => {
      throw new RefusalError('the frozen arm root is missing after unpacking: ' + arm.root);
    });
    assertOutsideRepository(workspace, repositoryRoot);
    const backendDir = join(workspace, 'backend');
    const backendInfo = await stat(backendDir).catch(() => {
      throw new RefusalError('the frozen arm has no backend directory: ' + backendDir);
    });
    if (!backendInfo.isDirectory()) throw new RefusalError('the frozen arm backend is not a directory: ' + backendDir);
    context.workspace = {
      outsideRepository: true,
      hiddenFixturesAbsent: true,
      root: workspace,
      backend: 'backend',
      filesVerified: verified.files,
      bytesVerified: verified.bytes,
      kept: options.keep === true,
    };
    context.packageInfo = {
      archive: arm.archive.path,
      sha256: arm.archive.sha256,
      bytes: arm.archive.bytes,
      files: arm.files.length,
      contentSha256: arm.content.sha256,
      linkedModules: manifest.linkedModules.map((module) => ({
        module: module.module,
        root: module.root,
        files: module.files.length,
        sha256: module.archive.sha256,
      })),
      restoredLinkedModules: linked.restored,
    };

    context.stage = 'environment';
    // Missing docker, go or node must fail closed: a scope is never reduced silently.
    const probes = {
      docker: await probeTool('docker', ['version', '--format', '{{.Server.Version}}']),
      go: await probeTool('go', ['version']),
      node: await probeTool(process.execPath, ['--version']),
    };
    assertRequiredTools(probes, scope);
    context.tools = Object.fromEntries(REQUIRED_TOOLS.map((name) => [name, {
      available: probes[name].available === true,
      version: probes[name].version ?? null,
    }]));
    context.evaluator = await describeEvaluator(repositoryRoot, scope);
    context.environment = {
      runtime: options.dockerImage,
      docker: probes.docker.version,
      go: probes.go.version,
      node: probes.node.version ?? process.version,
      platform: process.platform + '/' + process.arch,
      scope,
      tools: context.tools,
    };

    context.stage = 'build';
    const binary = join(resolvedTemp, 'server');
    const buildEnv = { ...process.env, GOWORK: 'off', GOPROXY: 'off', GOFLAGS: '', CGO_ENABLED: '0', GOTOOLCHAIN: 'local' };
    log('arm ' + options.arm + ': building the frozen backend');
    const build = await runProcess('go', ['build', '-trimpath', '-mod=readonly', '-o', binary, './cmd/server'], {
      cwd: backendDir,
      env: buildEnv,
      timeoutMs: 600000,
    });
    await writeFile(join(outDir, 'backend-build.log'), build.stdout.toString('utf8') + build.stderr);
    if (build.code !== 0) {
      throw new AcceptanceError('the frozen backend does not build offline (see backend-build.log)', {
        exit: build.code,
        timedOut: build.timedOut,
        stderr: build.stderr.slice(-2000),
      });
    }

    context.stage = 'database';
    log('arm ' + options.arm + ': starting ' + options.dockerImage);
    context.database = await startDatabase({ image: options.dockerImage, readyTimeoutMs: options.readyTimeoutMs });
    const runtimeEnv = { ...process.env, DATABASE_URL: context.database.url };
    for (const step of ['migrate', 'seed']) {
      context.stage = step;
      const result = await runProcess(binary, [step], { cwd: backendDir, env: runtimeEnv, timeoutMs: 300000 });
      await writeFile(join(outDir, step + '.log'), result.stdout.toString('utf8') + result.stderr);
      if (result.code !== 0) throw new AcceptanceError('the frozen ' + step + ' job failed (see ' + step + '.log)');
    }

    context.stage = 'serve';
    const port = await freePort();
    const origin = 'http://127.0.0.1:' + port;
    const addressEnv = Object.fromEntries(ARMS[options.arm].addressKeys.map((key) => [key, '127.0.0.1:' + port]));
    log('arm ' + options.arm + ': serving on ' + origin);
    context.server = await startServer({
      binary,
      backendDir,
      env: { ...runtimeEnv, ...addressEnv, ALLOW_INSECURE_COOKIE: '1' },
      origin,
      readyTimeoutMs: options.readyTimeoutMs,
    });

    context.stage = 'suite';
    const suitePath = join(repositoryRoot, 'benchmarks/evaluator/cms-suite.mjs');
    log('arm ' + options.arm + ': running cms-suite.mjs');
    const suiteRun = await runProcess(process.execPath, [suitePath, '--base-url', origin, '--json'], {
      cwd: repositoryRoot,
      timeoutMs: options.timeoutMs,
    });
    const suiteReport = parseEvaluatorOutput(suiteRun, 'cms-suite.mjs');
    await writeFile(join(outDir, 'cms-suite.json'), JSON.stringify(suiteReport, null, 2) + '\n');
    context.suite = {
      script: 'benchmarks/evaluator/cms-suite.mjs',
      command: ['node', 'benchmarks/evaluator/cms-suite.mjs', '--base-url', origin, '--json'],
      exitCode: suiteRun.code,
      timedOut: suiteRun.timedOut,
      expected: EXPECTED_SUITE_CHECKS,
      status: suiteReport.status,
      checks: Array.isArray(suiteReport.checks) ? suiteReport.checks.length : 0,
      passed: suiteReport.passed ?? 0,
      failed: suiteReport.failed ?? 0,
      evidence: 'cms-suite.json',
      results: summarizeChecks(suiteReport),
    };

    for (const task of options.tasks ?? []) {
      context.stage = 'pilot ' + task;
      log('arm ' + options.arm + ': running hidden task ' + task);
      const run = await runProcess(process.execPath, [
        join(repositoryRoot, 'benchmarks/evaluator/pilot-hidden.mjs'),
        '--task', task,
        '--base-url', origin,
        '--arm-dir', workspace,
        '--json',
      ], { cwd: repositoryRoot, timeoutMs: options.timeoutMs });
      const report = parseEvaluatorOutput(run, 'pilot-hidden.mjs ' + task);
      await writeFile(join(outDir, 'pilot-' + task + '.json'), JSON.stringify(report, null, 2) + '\n');
      context.hidden.push({
        task,
        status: report.status,
        checks: Array.isArray(report.checks) ? report.checks.length : 0,
        passed: report.passed ?? 0,
        failed: report.failed ?? 0,
        evidence: 'pilot-' + task + '.json',
        results: summarizeChecks(report),
      });
    }

    if (scope === 'full') {
      context.stage = 'full';
      context.full = await runFullScope({
        origin,
        container: context.database.container,
        repositoryRoot,
        armRoot: ARMS[options.arm].root,
        workspace,
        unpackedRoot: resolvedTemp,
        records: manifest.linkedModules,
        outDir,
        timeoutMs: options.timeoutMs,
      });
      log('arm ' + options.arm + ': full scope ' + context.full.status
        + ' (' + context.full.passed + ' passed, ' + context.full.failed + ' failed)');
    }
  } catch (error) {
    if (error instanceof RefusalError) refusal = error;
    else failure = error;
    log('arm ' + options.arm + ': ' + (refusal ? 'refused at ' : 'failed at ') + context.stage + ': ' + error.message);
  } finally {
    await stopServer(context.server, join(outDir, 'server.log'));
    context.server = null;
    if (context.database) {
      const stopped = await context.database.cleanup();
      if (stopped.code !== 0) log('cleanup: docker rm failed for ' + context.database.container);
      context.database = null;
    }
    if (context.tempRoot && !context.keep) {
      await rm(context.tempRoot, { recursive: true, force: true });
    }
  }

  const acceptance = buildAcceptance({
    arm: options.arm,
    sourceCommit: context.sourceCommit,
    manifest: {
      path: manifestPath,
      file: basename(manifestPath),
      sha256: context.manifestSha256,
      selfSha256: context.manifestSelfSha256,
      verified: context.manifestSelfSha256 !== null,
    },
    packageInfo: context.packageInfo,
    evaluator: context.evaluator,
    workspace: context.workspace,
    environment: context.environment,
    suite: context.suite,
    hidden: context.hidden,
    scope,
    full: context.full,
    refusal,
    failure: failure ? { message: failure.message, details: failure.details ?? {} } : null,
  });
  const acceptancePath = join(outDir, 'acceptance.json');
  await writeFile(acceptancePath, JSON.stringify(acceptance, null, 2) + '\n');
  const exitCode = acceptance.status === 'pass' ? 0 : acceptance.status === 'refused' ? 3 : 1;
  return { acceptance, acceptancePath, exitCode };
}

export async function main(argv = process.argv.slice(2)) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    console.error(error.message + '\n\n' + USAGE);
    return 2;
  }
  if (options.help) {
    console.log(USAGE);
    return 0;
  }
  try {
    const { acceptance, acceptancePath, exitCode } = await runAcceptance(options);
    const summary = {
      status: acceptance.status,
      scope: acceptance.scope,
      arm: acceptance.arm,
      sourceCommit: acceptance.sourceCommit,
      totals: acceptance.totals,
      full: acceptance.full
        ? {
          status: acceptance.full.status,
          passed: acceptance.full.passed,
          failed: acceptance.full.failed,
          items: acceptance.full.items.map((item) => ({
            id: item.id,
            status: item.status,
            passed: item.passed,
            failed: item.failed,
          })),
        }
        : null,
      formal: acceptance.formal,
      independentReview: acceptance.independentReview,
      acceptance: acceptancePath,
      refusal: acceptance.refusal?.message ?? null,
      failure: acceptance.failure?.message ?? null,
    };
    if (options.json) console.log(JSON.stringify(summary, null, 2));
    else {
      console.log('arm ' + acceptance.arm + ' [' + acceptance.scope + ']: ' + acceptance.status
        + ' (' + acceptance.totals.passed + ' passed, ' + acceptance.totals.failed + ' failed)');
      for (const item of acceptance.full?.items ?? []) {
        console.log('  ' + item.id + ': ' + item.status + ' (' + item.passed + ' passed, ' + item.failed + ' failed)'
          + (item.reason ? ' -- ' + item.reason : ''));
      }
      console.log('acceptance ' + acceptancePath);
      if (summary.refusal) console.log('refused: ' + summary.refusal);
      if (summary.failure) console.log('failed: ' + summary.failure);
    }
    return exitCode;
  } catch (error) {
    if (error instanceof UsageError) {
      console.error(error.message + '\n\n' + USAGE);
      return 2;
    }
    console.error(error.stack ?? error.message);
    return 1;
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  process.exitCode = await main();
}
