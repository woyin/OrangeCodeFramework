#!/usr/bin/env node
// Independent CMS acceptance runner (D2).
//
// Reads a frozen snapshot manifest, verifies every hash, unpacks the package into a
// temporary workspace outside this repository, refuses when the workspace would sit
// inside the repository or when hidden fixtures are reachable from it, then builds the
// arm backend from the frozen source only, starts a disposable PostgreSQL 17.12
// container, migrates and seeds it, and runs the frozen evaluators:
//
//   benchmarks/evaluator/cms-suite.mjs   (71 acceptance checks)
//   benchmarks/evaluator/pilot-hidden.mjs --task T06|T08|T15  (only with --task)
//
// The result is an acceptance.json that always records formal: false and
// independentReview: "not_performed": this toolchain produces structured evidence for a
// human reviewer, never a formal sign-off.
//
// Usage: node benchmarks/evaluator/independent.mjs --manifest <manifest.json> --arm <B|E> --out <dir>
//          [--docker-image postgres:17.12] [--timeout-ms <ms>] [--ready-timeout-ms <ms>] [--keep] [--json]
// Exit codes: 0 pass, 1 acceptance failure, 2 usage error, 3 refusal (integrity guard).

import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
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
  extractTar,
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

export const USAGE = [
  'Usage: node benchmarks/evaluator/independent.mjs --manifest <manifest.json> --arm <B|E> --out <dir> [--task T06|T08|T15 ...]',
  '         [--docker-image postgres:17.12] [--timeout-ms <ms>] [--ready-timeout-ms <ms>] [--keep] [--json]',
  '',
  'Verifies a frozen snapshot, unpacks it outside the repository and runs the frozen',
  'evaluators against the arm backend on a disposable PostgreSQL container.',
  '',
  'Options',
  '  --manifest <path>          snapshot manifest produced by freeze.mjs (required)',
  '  --arm <B|E>                arm to accept (required)',
  '  --out <dir>                evidence directory for acceptance.json (required)',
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
 * Derives the acceptance verdict from measured results. A drift in the number of suite
 * checks counts as a failure, never as a pass.
 */
export function derivedStatus({ suite, hidden }) {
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
  refusal = null,
  failure = null,
} = {}) {
  const totals = { passed: suite?.passed ?? 0, failed: suite?.failed ?? 0 };
  for (const task of hidden) {
    totals.passed += task.passed ?? 0;
    totals.failed += task.failed ?? 0;
  }
  const status = refusal ? 'refused' : failure ? 'fail' : derivedStatus({ suite, hidden });
  return {
    schemaVersion: ACCEPTANCE_SCHEMA_VERSION,
    kind: ACCEPTANCE_KIND,
    status,
    formal: false,
    independentReview: 'not_performed',
    arm,
    sourceCommit,
    manifest,
    package: packageInfo,
    evaluator,
    workspace,
    environment,
    suite,
    hidden,
    totals,
    refusal: refusal ? { message: refusal.message, details: refusal.details ?? {} } : null,
    failure: failure ? { message: failure.message, details: failure.details ?? {} } : null,
    limits: [
      'This record is structured evidence for a human reviewer; formal independent review was not performed.',
      'formal is always false: a passing run proves the frozen package builds and passes the frozen checks.',
      'The hidden checks are the three preregistered pilot tasks T06, T08 and T15, not a full CMS-13 or a11y review.',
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

async function describeEvaluator(repositoryRoot) {
  const commit = await runProcess('git', ['rev-parse', 'HEAD'], { cwd: repositoryRoot });
  // Scope the dirty flag to the frozen evaluator files that actually ran, so other
  // untracked files in the directory cannot mark the evaluator as modified.
  const status = await runProcess('git', ['status', '--porcelain', '--', ...EVALUATOR_FILES], { cwd: repositoryRoot });
  const files = [];
  for (const path of EVALUATOR_FILES) {
    files.push({ path, sha256: sha256(await readFile(join(repositoryRoot, path))) });
  }
  return {
    commit: commit.code === 0 ? commit.stdout.toString('utf8').trim() : null,
    dirty: status.code === 0 && status.stdout.toString('utf8').trim() !== '',
    files,
    expectedSuiteChecks: EXPECTED_SUITE_CHECKS,
    hiddenTasks: [...HIDDEN_TASKS],
  };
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

function parseArgs(argv) {
  const options = {
    manifest: undefined,
    arm: undefined,
    out: undefined,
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
  const context = {
    stage: 'manifest',
    arm: options.arm,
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
    };

    context.stage = 'environment';
    const dockerVersion = await runProcess('docker', ['version', '--format', '{{.Server.Version}}'], { timeoutMs: 30000 });
    if (dockerVersion.code !== 0) {
      throw new RefusalError('docker is required for the independent acceptance: ' + dockerVersion.stderr.trim());
    }
    const goVersion = await runProcess('go', ['version'], { timeoutMs: 30000 });
    if (goVersion.code !== 0) throw new RefusalError('the go toolchain is required: ' + goVersion.stderr.trim());
    context.evaluator = await describeEvaluator(repositoryRoot);
    context.environment = {
      runtime: options.dockerImage,
      docker: dockerVersion.stdout.toString('utf8').trim(),
      go: goVersion.stdout.toString('utf8').trim(),
      node: process.version,
      platform: process.platform + '/' + process.arch,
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
      arm: acceptance.arm,
      sourceCommit: acceptance.sourceCommit,
      totals: acceptance.totals,
      formal: acceptance.formal,
      independentReview: acceptance.independentReview,
      acceptance: acceptancePath,
      refusal: acceptance.refusal?.message ?? null,
      failure: acceptance.failure?.message ?? null,
    };
    if (options.json) console.log(JSON.stringify(summary, null, 2));
    else {
      console.log('arm ' + acceptance.arm + ': ' + acceptance.status + ' (' + acceptance.totals.passed + ' passed, ' + acceptance.totals.failed + ' failed)');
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
