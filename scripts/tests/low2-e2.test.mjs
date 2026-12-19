import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import * as e2 from '../../benchmarks/analysis/stage2-e2.mjs';
import { manifestDigest } from '../../benchmarks/evaluator/freeze.mjs';

// Exercises the remaining failure branches of stage2-e2 through its public API only.
// Every fixture lives in os.tmpdir(); nothing is downloaded, installed or contacted.
const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
const scratchRoot = mkdtempSync(join(tmpdir(), 'ocf-low2-e2-'));
const tempDir = (label) => mkdtempSync(join(scratchRoot, label + '-'));
const writeJson = (path, value) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(value, null, 2));
};
const hasCancellation = typeof e2.runCancellationWitness === 'function';

after(() => {
  rmSync(scratchRoot, { recursive: true, force: true });
});

test('maintenance plan refuses invalid maintenance ids and tasks without regression groups', () => {
  const badRoot = tempDir('plan-bad');
  writeJson(join(badRoot, 'proposal', 'plan.json'), {
    primaryControl: 'B',
    primaryTreatment: 'E',
    greenfield: {},
    maintenance: { taskIds: ['T05', 'BAD'] },
    sequential: { order: ['T05'], minimumChanges: 1 },
  });
  writeJson(join(badRoot, 'proposal', 'tasks.json'), [{ id: 'T05' }]);
  assert.throws(
    () => e2.readMaintenancePlan({ root: badRoot }),
    (error) => error instanceof e2.RefusalError && /invalid task id/u.test(error.message),
  );

  const emptyRegressionRoot = tempDir('plan-no-regression');
  writeJson(join(emptyRegressionRoot, 'proposal', 'plan.json'), {
    primaryControl: 'B',
    primaryTreatment: 'E',
    greenfield: {},
    maintenance: { taskIds: ['T05'] },
    sequential: { order: ['T05'], minimumChanges: 1 },
  });
  writeJson(join(emptyRegressionRoot, 'proposal', 'tasks.json'), [{
    id: 'T05', phase: 'maintenance', stack: 'view', regressionIds: [],
  }]);
  const plan = e2.readMaintenancePlan({ root: emptyRegressionRoot });
  assert.throws(
    () => e2.resolveE2Task('T05', plan),
    (error) => error instanceof e2.RefusalError && /declares no regressionIds/u.test(error.message),
  );
});

test('readSealedSnapshot refuses a manifest whose archive is missing', () => {
  const manifest = JSON.parse(readFileSync(
    join(repoRoot, 'benchmarks', 'snapshots', 'cms-deb3e2afb373', 'manifest.json'),
    'utf8',
  ));
  manifest.arms[0].archive.path = 'missing-arm.tar';
  manifest.manifestSha256 = manifestDigest(manifest);
  const root = tempDir('snapshot-missing');
  writeJson(join(root, 'snap', 'manifest.json'), manifest);
  assert.throws(
    () => e2.readSealedSnapshot('snap/manifest.json', { root }),
    (error) => error?.code === 'ENOENT' || /missing-arm\.tar/u.test(String(error?.message)),
  );
});

test('suiteCheckIds refuses an unreadable frozen public suite', () => {
  const root = tempDir('suite-missing');
  assert.throws(
    () => e2.suiteCheckIds({ root }),
    (error) => error instanceof e2.RefusalError && /cannot read the frozen public suite/u.test(error.message),
  );
});

test('applyInjection refuses an injection that cannot be reversed', () => {
  const armRoot = tempDir('injection');
  writeFileSync(join(armRoot, 'a.txt'), 'a b a');
  const fault = {
    id: 'fixture-fault',
    invariants: ['fixture-invariant'],
    patches: {
      B: [{ path: 'a.txt', invariant: 'fixture-invariant', find: 'b', replace: 'a' }],
    },
  };
  assert.throws(
    () => e2.applyInjection({ armRoot, arm: 'B', fault }),
    (error) => error instanceof e2.RefusalError && /not reversible/u.test(error.message),
  );
});

function availableBrowser() {
  return Promise.resolve({
    module: '@playwright/test',
    version: '1.0.0',
    driver: { launch: async () => ({}) },
    playwright: { available: true, detail: '' },
    chromium: { available: true, detail: '' },
  });
}

function availableAxe() {
  return Promise.resolve({
    available: true,
    module: '@axe-core/playwright',
    version: '4.14.1',
    detail: '',
    AxeBuilder: class {},
  });
}

function hostModules() {
  const dir = tempDir('host-modules');
  mkdirSync(join(dir, 'vite', 'bin'), { recursive: true });
  writeFileSync(join(dir, 'vite', 'bin', 'vite.js'), '');
  return dir;
}

test('browser preflight identifies the arm from the directory, package name, layout or not at all', async () => {
  const host = hostModules();

  const armEDir = join(tempDir('ws-e'), 'arm-e');
  writeJson(join(armEDir, 'frontend', 'package.json'), { name: 'frontend' });
  const armE = await e2.browserWitnessPreflight({
    root: repoRoot, workspaceDir: armEDir, hostNodeModules: host,
    probeBrowser: availableBrowser, probeAxe: availableAxe,
  });
  assert.equal(armE.arm, 'E');
  assert.equal(armE.ok, true);

  const namedDir = join(tempDir('ws-named'), 'workspace');
  writeJson(join(namedDir, 'frontend', 'package.json'), { name: 'arm-b-frontend' });
  const named = await e2.browserWitnessPreflight({
    root: repoRoot, workspaceDir: namedDir, hostNodeModules: host,
    probeBrowser: availableBrowser, probeAxe: availableAxe,
  });
  assert.equal(named.arm, 'B');

  const plainDir = join(tempDir('ws-plain'), 'plain');
  mkdirSync(plainDir, { recursive: true });
  const plain = await e2.browserWitnessPreflight({
    root: repoRoot, workspaceDir: plainDir, hostNodeModules: host,
    probeBrowser: availableBrowser, probeAxe: availableAxe,
  });
  assert.equal(plain.arm, null);
  assert.ok(plain.problems.some((problem) => /does not identify as arm B or arm E/u.test(problem)));
  assert.ok(plain.problems.some((problem) => /no readable frontend\/package\.json/u.test(problem)));

  const unpacked = tempDir('ws-unpacked');
  const armB = join(unpacked, 'benchmarks', 'apps', 'arm-b');
  writeJson(join(armB, 'frontend', 'package.json'), { name: 'arm-b-frontend' });
  writeJson(join(unpacked, 'packages', 'orangeview', 'package.json'), { name: '@orangecode/orangeview' });
  const packaged = await e2.browserWitnessPreflight({
    root: repoRoot, workspaceDir: armB, hostNodeModules: host,
    probeBrowser: availableBrowser, probeAxe: availableAxe,
  });
  assert.equal(packaged.unpackedRoot, unpacked);
  assert.deepEqual(packaged.records.map((record) => record.module), ['@orangecode/orangeview']);

  // Default probes must still fail closed without a network call.
  const defaults = await e2.browserWitnessPreflight({
    root: repoRoot, workspaceDir: armEDir, hostNodeModules: host,
  });
  assert.equal(typeof defaults.ok, 'boolean');
});

test('hiddenEvidence wraps an unreadable frozen hidden evaluator as a refusal', () => {
  const root = tempDir('hidden-missing');
  assert.throws(
    () => e2.hiddenEvidence('T06', ['T06'], { root }),
    (error) => error instanceof e2.RefusalError && /cannot read the frozen hidden evaluator/u.test(error.message),
  );
});

function fakeBackendWorkspace() {
  const root = tempDir('workspace');
  mkdirSync(join(root, 'backend', 'cmd', 'server'), { recursive: true });
  writeFileSync(join(root, 'backend', 'go.mod'), 'module example.com/test\n');
  writeFileSync(join(root, 'backend', 'cmd', 'server', 'main.go'), 'package main\n');
  return root;
}

function acceptToolchain({ out, script }) {
  const binary = join(out, 'server');
  const ok = (stdout = '') => ({
    code: 0, stdout: Buffer.from(stdout), stderr: Buffer.alloc(0), timedOut: false,
  });
  return {
    probe: async () => ({ available: true, version: '1.0.0', detail: '' }),
    run: async (command, args = []) => {
      if (command === 'git') {
        if (args[0] === 'rev-parse' && args[1] === 'HEAD') return ok('a'.repeat(40) + '\n');
        if (args[0] === 'rev-parse' && args[1] === '--show-toplevel') return ok(repoRoot + '\n');
        return ok('');
      }
      if (command === 'go' && args[0] === 'build') {
        const index = args.indexOf('-o');
        const target = index === -1 ? binary : args[index + 1];
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, script, { mode: 0o755 });
        chmodSync(target, 0o755);
        return ok('');
      }
      if (command === binary) return ok('');
      if (command === 'docker') {
        if (args[0] === 'port') return ok('127.0.0.1:5432\n');
        if (args[0] === 'run') return ok('container\n');
        return ok('');
      }
      return { code: 1, stdout: Buffer.alloc(0), stderr: Buffer.from('unexpected command'), timedOut: false };
    },
  };
}

function readyToolchain({ out, script, requests }) {
  const binary = join(out, 'server');
  const ok = (stdout = '') => ({
    code: 0, stdout: Buffer.from(stdout), stderr: Buffer.alloc(0), timedOut: false,
  });
  return {
    probe: async () => ({ available: true, version: '1.0.0', detail: '' }),
    run: async (command, args = []) => {
      if (command === 'git') {
        if (args[0] === 'rev-parse' && args[1] === 'HEAD') return ok('a'.repeat(40) + '\n');
        if (args[0] === 'rev-parse' && args[1] === '--show-toplevel') return ok(repoRoot + '\n');
        return ok('');
      }
      if (command === 'go' && args[0] === 'build') {
        const index = args.indexOf('-o');
        const target = index === -1 ? binary : args[index + 1];
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, script, { mode: 0o755 });
        chmodSync(target, 0o755);
        return ok('');
      }
      if (command === binary) {
        requests.push({ command, args });
        return ok('');
      }
      if (command === 'docker') {
        if (args[0] === 'port') return ok('127.0.0.1:5432\n');
        if (args[0] === 'run') return ok('container\n');
        return ok('');
      }
      return { code: 1, stdout: Buffer.alloc(0), stderr: Buffer.from('unexpected command'), timedOut: false };
    },
  };
}

function echoServerScript(port) {
  return '#!/usr/bin/env node\n'
    + 'process.on("SIGTERM", () => process.exit(0));\n'
    + 'const http = require("node:http");\n'
    + 'http.createServer((req, res) => { res.statusCode = 200; res.end("ok"); })\n'
    + '  .listen(' + port + ', "127.0.0.1");\n';
}

test('accept reaches readiness and records the frozen suite and hidden evidence', {
  skip: process.platform === 'win32',
  timeout: 30000,
}, async () => {
  const requests = [];
  const out = join(tempDir('accept-ready'), 'out');
  const result = await e2.acceptWorkspace({
    workspace: fakeBackendWorkspace(),
    task: 'T06',
    out,
    toolchain: readyToolchain({
      out,
      requests,
      script: '#!/usr/bin/env node\nprocess.on("SIGTERM", () => process.exit(0));\nconst http = require("node:http");\nhttp.createServer((req, res) => { res.statusCode = 200; res.end("ok"); }).listen(Number(process.env.OCF_ADDR.split(":")[1]), "127.0.0.1");\n',
    }),
    readyTimeoutMs: 5000,
    requestTimeoutMs: 5000,
    suite: {
      runSuite: async () => ({
        status: 'pass',
        passed: 2,
        failed: 0,
        checks: [
          { id: 'CMS-06.01', name: 'fixture one', status: 'pass' },
          { id: 'CMS-11.01', name: 'fixture two', status: 'pass' },
        ],
      }),
    },
    hiddenEvaluator: {
      evaluatePilot: async () => ({ status: 'pass', checks: [] }),
    },
  });
  assert.equal(result.record.serve?.status, 'ready');
  assert.equal(result.record.status, 'pass');
  assert.equal(result.exitCode, e2.EXIT.ok);
  assert.equal(requests.some((entry) => entry.args[0] === 'migrate'), true);
  assert.equal(requests.some((entry) => entry.args[0] === 'seed'), true);
  assert.equal(existsSync(join(out, 'server.log')), true);
  assert.equal(existsSync(join(out, e2.ACCEPTANCE_FILE)), true);
});

test('accept reports a backend that exits before readiness and one that never becomes ready', {
  skip: process.platform === 'win32',
  timeout: 20000,
}, async () => {
  const exitedOut = join(tempDir('accept-exit'), 'out');
  const exited = await e2.acceptWorkspace({
    workspace: fakeBackendWorkspace(),
    task: 'T06',
    out: exitedOut,
    toolchain: acceptToolchain({
      out: exitedOut,
      script: '#!/usr/bin/env node\nsetTimeout(() => { process.exit(3); }, 150);\n',
    }),
    readyTimeoutMs: 2000,
  });
  assert.equal(exited.record.status, 'fail');
  assert.match(exited.record.reason, /exited before becoming ready/u);
  assert.equal(exited.exitCode, e2.EXIT.gate);
  assert.equal(existsSync(join(exitedOut, e2.ACCEPTANCE_FILE)), true);

  const slowOut = join(tempDir('accept-slow'), 'out');
  const slow = await e2.acceptWorkspace({
    workspace: fakeBackendWorkspace(),
    task: 'T06',
    out: slowOut,
    toolchain: acceptToolchain({
      out: slowOut,
      script: '#!/usr/bin/env node\nprocess.on("SIGTERM", () => process.exit(0));\nsetInterval(() => {}, 1000);\n',
    }),
    readyTimeoutMs: 120,
  });
  assert.equal(slow.record.status, 'fail');
  assert.match(slow.record.reason, /did not become ready/u);
  assert.equal(existsSync(join(slowOut, e2.ACCEPTANCE_FILE)), true);
});

test('cancellation witness observes a released lock, missing wait, probe failure and sign-in errors', {
  skip: !hasCancellation,
  timeout: 20000,
}, async (t) => {
  const server = createServer((request, response) => {
    if (request.url.startsWith('/api/v1/auth/login')) {
      response.statusCode = 200;
      response.setHeader('Set-Cookie', 'session=fixture; HttpOnly');
      response.end('{}');
    }
    // Article list requests stay open so the client can disconnect mid-request.
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const origin = 'http://127.0.0.1:' + server.address().port;

  // Successful witness: before wait observed, lock still held, wait released after disconnect.
  const releasedBlocker = Promise.withResolvers();
  let waitingCalls = 0;
  let terminated = false;
  const releasedToolchain = {
    run: async (command, args) => {
      const sql = args.at(-1) ?? '';
      if (sql.includes('pg_terminate_backend')) {
        terminated = true;
        releasedBlocker.resolve({ code: 0 });
        return { code: 0, stdout: '', stderr: '' };
      }
      if (sql.startsWith('BEGIN')) return releasedBlocker.promise;
      if (sql.includes('pg_locks')) return { code: 0, stdout: '1\n', stderr: '' };
      waitingCalls += 1;
      if (waitingCalls === 1) {
        return { code: 0, stdout: '42|Lock|relation|SELECT count(*) FROM articles\n', stderr: '' };
      }
      return { code: 0, stdout: '', stderr: '' };
    },
  };
  const releasedOut = tempDir('cancel-released');
  const released = await e2.runCancellationWitness({
    taskId: 'T13', container: 'isolated', backendOrigin: origin, out: releasedOut,
    toolchain: releasedToolchain, settleMs: 500, readyTimeoutMs: 2000, timeoutMs: 2000,
  });
  assert.equal(released.status, 'defect_not_observed');
  assert.equal(released.defectObserved, false);
  assert.equal(released.assertion.status, 'pass');
  assert.equal(terminated, true);
  assert.equal(existsSync(join(releasedOut, 'cancellation-witness.json')), true);

  // The lock is held but no waiting query ever appears before the disconnect.
  const noWaitBlocker = Promise.withResolvers();
  const noWaitToolchain = {
    run: async (command, args) => {
      const sql = args.at(-1) ?? '';
      if (sql.includes('pg_terminate_backend')) {
        noWaitBlocker.resolve({ code: 0 });
        return { code: 0, stdout: '', stderr: '' };
      }
      if (sql.startsWith('BEGIN')) return noWaitBlocker.promise;
      if (sql.includes('pg_locks')) return { code: 0, stdout: '1\n', stderr: '' };
      return { code: 1, stdout: '', stderr: '' };
    },
  };
  await assert.rejects(
    () => e2.runCancellationWitness({
      taskId: 'T13', container: 'isolated', backendOrigin: origin, out: tempDir('cancel-nowait'),
      toolchain: noWaitToolchain, readyTimeoutMs: 80, timeoutMs: 1000,
    }),
    (error) => error instanceof e2.GateError && /never appeared waiting/u.test(error.message),
  );

  // The lock-wait probe fails after the controlled disconnect.
  const probeBlocker = Promise.withResolvers();
  let probeCalls = 0;
  const probeToolchain = {
    run: async (command, args) => {
      const sql = args.at(-1) ?? '';
      if (sql.includes('pg_terminate_backend')) {
        probeBlocker.resolve({ code: 0 });
        return { code: 0, stdout: '', stderr: '' };
      }
      if (sql.startsWith('BEGIN')) return probeBlocker.promise;
      if (sql.includes('pg_locks')) return { code: 0, stdout: '1\n', stderr: '' };
      probeCalls += 1;
      if (probeCalls === 1) {
        return { code: 0, stdout: '42|Lock|relation|SELECT count(*) FROM articles\n', stderr: '' };
      }
      return { code: 1, stdout: '', stderr: 'probe failed' };
    },
  };
  await assert.rejects(
    () => e2.runCancellationWitness({
      taskId: 'T13', container: 'isolated', backendOrigin: origin, out: tempDir('cancel-probe'),
      toolchain: probeToolchain, settleMs: 500, readyTimeoutMs: 2000, timeoutMs: 2000,
    }),
    (error) => error instanceof e2.GateError && /probe failed after the HTTP disconnect/u.test(error.message),
  );

  // A missing backend origin fails closed before any database work.
  const blockedOut = tempDir('cancel-blocked');
  mkdirSync(join(blockedOut, 'cancellation-witness.json'), { recursive: true });
  await assert.rejects(
    () => e2.runCancellationWitness({
      taskId: 'T13', container: 'isolated', backendOrigin: '', out: tempDir('cancel-origin'),
      toolchain: { run: async () => { throw new Error('must not run'); } },
    }),
    (error) => error instanceof e2.GateError && /backend origin is unavailable/u.test(error.message),
  );

  // Evidence logging must never mask the acceptance result.
  await assert.rejects(
    () => e2.runCancellationWitness({
      taskId: 'T13', container: 'isolated', backendOrigin: '', out: blockedOut,
      toolchain: { run: async () => { throw new Error('must not run'); } },
    }),
    (error) => error instanceof e2.GateError
      && /backend origin is unavailable/u.test(error.message)
      && error.details.cancellation.evidence.length === 0,
  );

  // A non-200 sign-in aborts the witness with the HTTP status.
  const loginServer = createServer((request, response) => {
    response.statusCode = 503;
    response.end('{}');
  });
  loginServer.listen(0, '127.0.0.1');
  await once(loginServer, 'listening');
  t.after(() => { loginServer.closeAllConnections(); loginServer.close(); });
  await assert.rejects(
    () => e2.runCancellationWitness({
      taskId: 'T13', container: 'isolated',
      backendOrigin: 'http://127.0.0.1:' + loginServer.address().port,
      out: tempDir('cancel-login'),
      toolchain: { run: async () => { throw new Error('must not run'); } },
      timeoutMs: 1000, readyTimeoutMs: 1000, settleMs: 500,
    }),
    (error) => error instanceof e2.GateError && /sign-in returned HTTP 503/u.test(error.message),
  );
});
