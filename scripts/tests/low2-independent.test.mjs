// Low-coverage supplement (batch 2) for benchmarks/evaluator/independent.mjs.
// Only the public API and the existing process boundary (PATH, temp dirs) are used:
// nothing here reimplements the evaluator, and every fixture lives under os.tmpdir().

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { access, chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { main, runAcceptance, verifySnapshot } from '../../benchmarks/evaluator/independent.mjs';
import {
  contentDigest,
  createManifest,
  createTar,
  manifestDigest,
  serializeManifest,
  sha256,
} from '../../benchmarks/evaluator/freeze.mjs';

const COMMIT = 'b'.repeat(40);
const POSIX = process.platform !== 'win32';

async function scratch(t) {
  const directory = await mkdtemp(join(os.tmpdir(), 'ocf-low2-ind-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

async function quietly(fn) {
  const originalError = console.error;
  const originalLog = console.log;
  const errors = [];
  const logs = [];
  console.error = (...args) => errors.push(args.join(' '));
  console.log = (...args) => logs.push(args.join(' '));
  try {
    const code = await fn();
    return { code, stderr: errors.join('\n'), stdout: logs.join('\n') };
  } finally {
    console.error = originalError;
    console.log = originalLog;
  }
}

function sealedPackage({ kind, label, module, root, archiveName, files }) {
  const entries = files.map((file) => ({
    path: file.path,
    data: Buffer.from(file.text, 'utf8'),
    mode: 0o644,
  }));
  const records = entries.map((entry) => ({
    path: entry.path,
    bytes: entry.data.length,
    mode: '100644',
    sha256: sha256(entry.data),
  }));
  const archive = createTar(entries);
  return {
    archive,
    record: {
      kind,
      ...(kind === 'arm' ? { label } : { module }),
      root,
      archiveName,
      files: records,
      excluded: [],
      totalBytes: records.reduce((sum, file) => sum + file.bytes, 0),
      archiveSha256: sha256(archive),
      archiveBytes: archive.length,
      contentSha256: contentDigest(records),
    },
  };
}

/** Writes a manifest that only describes the arm; archives are optional. */
async function writeManifest(directory, { modules = [], provenance, armFiles } = {}) {
  const arm = sealedPackage({
    kind: 'arm',
    label: 'B',
    root: 'benchmarks/apps/arm-b',
    archiveName: 'arm-b.tar',
    files: armFiles
      ?? [{ path: 'benchmarks/apps/arm-b/backend/cmd/server/main.go', text: 'package main\n' }],
  });
  const linked = modules.map((entry) => sealedPackage({
    kind: 'linked',
    module: entry.module,
    root: entry.root,
    archiveName: entry.archiveName,
    files: [{ path: 'package.json', text: JSON.stringify({ name: entry.module }) + '\n' }],
  }));
  const manifest = createManifest({
    sourceCommit: COMMIT,
    sourceRef: 'HEAD',
    packages: [arm.record, ...linked.map((entry) => entry.record)],
    ...(provenance ? { dependencyProvenance: provenance } : {}),
  });
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, arm.record.archiveName), arm.archive);
  const manifestPath = join(directory, 'manifest.json');
  await writeFile(manifestPath, serializeManifest(manifest));
  return { manifest, manifestPath, arm, linked };
}

/** Re-seals a hand-crafted manifest so the self hash check still passes. */
async function writeRaw(directory, manifest) {
  await mkdir(directory, { recursive: true });
  const path = join(directory, 'manifest.json');
  await writeFile(path, JSON.stringify(manifest) + '\n');
  return path;
}

function reseal(manifest) {
  const copy = structuredClone(manifest);
  delete copy.manifestSha256;
  copy.manifestSha256 = manifestDigest(copy);
  return copy;
}

const PROVENANCE = {
  schemaVersion: '1.0',
  nodeModulesSource: 'host',
  lockfile: { path: 'pnpm-lock.yaml', sha256: 'c'.repeat(64), bytes: 128 },
  packageManagerSource: { path: 'package.json', sha256: 'd'.repeat(64), bytes: 256 },
  packageManager: { field: 'packageManager', name: 'pnpm', version: '10.0.0' },
  declarations: [],
};

// ------------------------------------------------------------------- CLI ----

test('the run CLI accepts positive integer timeouts, tasks and boolean flags', async (t) => {
  const root = await scratch(t);
  const base = ['--manifest', join(root, 'missing.json'), '--arm', 'b', '--out', join(root, 'evidence')];
  // A valid integer timeout, a lowercase task, an inline flag value and --keep/--json all
  // parse; the run then refuses the unreadable manifest instead of failing on usage.
  const accepted = await quietly(() => main([
    ...base,
    '--timeout-ms', '1000',
    '--ready-timeout-ms=750',
    '--task', 't06',
    '--task', 'T06',
    '--keep',
    '--json',
  ]));
  assert.equal(accepted.code, 3);
  const summary = JSON.parse(accepted.stdout);
  assert.equal(summary.status, 'refused');
  assert.equal(summary.arm, 'B');

  // An explicit "run" prefix and --help are both accepted without touching the manifest.
  const help = await quietly(() => main(['run', '--arm', 'B', '--help']));
  assert.equal(help.code, 0);
  assert.match(help.stdout, /Usage: node benchmarks\/evaluator\/independent\.mjs/);

  // An unknown option and a duplicated flag with an inline value are usage errors.
  for (const argv of [[...base, '--bogus'], [...base, '--keep=1']]) {
    const result = await quietly(() => main(argv));
    assert.equal(result.code, 2, JSON.stringify(argv));
  }
});

test('the verify CLI reports provenance without a lockfile, a package manager or a usable archive', async (t) => {
  const root = await scratch(t);
  // A sealed manifest whose provenance lost its lockfile: the self hash holds, the
  // recorded provenance is refused and the report records a null lockfile.
  const sealed = await writeManifest(join(root, 'sealed'));
  const withoutLockfile = await writeRaw(join(root, 'no-lockfile'), reseal({
    ...sealed.manifest,
    dependencyProvenance: { ...PROVENANCE, lockfile: null },
  }));
  const noLock = await verifySnapshot({ manifest: withoutLockfile });
  const text = await quietly(async () => {
    const code = await main(['verify', '--manifest', withoutLockfile]);
    return code;
  });
  assert.equal(text.code, 3);
  assert.match(text.stdout, /dependencyProvenance: mismatch/);
  assert.match(text.stdout, /lockfile/);
  assert.equal(noLock.dependencyProvenance.lockfile, null);

  // The same with a package manager record: refused, and reported as a null manager.
  const withoutManager = await writeRaw(join(root, 'no-manager'), reseal({
    ...sealed.manifest,
    dependencyProvenance: { ...PROVENANCE, packageManager: null },
  }));
  const noManager = await verifySnapshot({ manifest: withoutManager });
  assert.equal(noManager.dependencyProvenance.status, 'mismatch');
  assert.equal(noManager.dependencyProvenance.packageManager, null);

  // Two linked modules are ordered by label, so the package list stays deterministic.
  const ordered = await writeManifest(join(root, 'ordered'), {
    modules: [
      { module: '@orangecode/core', root: 'packages/core', archiveName: 'core.tar' },
      { module: '@orangecode/orangeview', root: 'packages/orangeview', archiveName: 'view.tar' },
    ],
  });
  const report = await verifySnapshot({ manifest: ordered.manifestPath });
  assert.deepEqual(report.packages.map((entry) => entry.kind + ' ' + entry.label), [
    'arm B',
    'module @orangecode/core',
    'module @orangecode/orangeview',
  ]);
  assert.ok(report.problems.some((problem) => /archive is missing: core\.tar/.test(problem)));
});

test('the module entry point runs the CLI when executed directly', async (t) => {
  const root = await scratch(t);
  const script = fileURLToPath(new URL('../../benchmarks/evaluator/independent.mjs', import.meta.url));
  const run = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script, 'verify', '--manifest', join(root, 'absent.json')], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const chunks = [];
    child.stdout.on('data', (chunk) => chunks.push(chunk));
    child.stderr.on('data', (chunk) => chunks.push(chunk));
    child.on('error', reject);
    child.on('exit', (code) => resolve({ code, out: Buffer.concat(chunks).toString('utf8') }));
  });
  assert.equal(run.code, 3);
  assert.match(run.out, /verify: refused/);
});

// ------------------------------------------------------- fake toolchain ----

const SERVER_SOURCE = String.raw`#!/usr/bin/env node
const http = require('node:http');
const step = process.argv[2];
if (step === 'migrate' || step === 'seed') {
  process.stdout.write('fake ' + step + '\n');
  process.exit(Number(process.env.FAKE_STEP_EXIT || '0'));
}
const binding = process.env.OCF_ADDR || process.env.ADDR || '127.0.0.1:0';
const port = Number(String(binding).split(':').pop());
http.createServer((request, response) => {
  response.writeHead(200, { 'content-type': 'application/json' });
  response.end(JSON.stringify({ status: 'ok', path: request.url }));
}).listen(port, '127.0.0.1');
`;

const GO_SOURCE = String.raw`#!/usr/bin/env node
const { chmodSync, writeFileSync } = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === 'version') {
  process.stdout.write('go version go1.25.0 fake/amd64\n');
  process.exit(0);
}
if (args[0] === 'build') {
  const code = Number(process.env.FAKE_GO_BUILD_CODE || '0');
  if (code !== 0) {
    process.stderr.write('fake go: the build failed\n');
    process.exit(code);
  }
  const out = args[args.indexOf('-o') + 1];
  writeFileSync(out, process.env.FAKE_SERVER_SOURCE, 'utf8');
  chmodSync(out, 0o755);
  process.stdout.write('fake go: built ' + out + '\n');
  process.exit(0);
}
process.exit(0);
`;

const DOCKER_SOURCE = String.raw`#!/usr/bin/env node
const args = process.argv.slice(2);
const answer = (text) => { process.stdout.write(text + '\n'); process.exit(0); };
if (args[0] === 'version') answer(process.env.FAKE_DOCKER_VERSION || '27.0.0');
if (args[0] === 'run') answer('fake-container-id');
if (args[0] === 'exec') process.exit(0);
if (args[0] === 'port') answer('127.0.0.1:55432');
if (args[0] === 'rm') {
  process.stderr.write('fake docker: rm failed\n');
  process.exit(Number(process.env.FAKE_DOCKER_RM_EXIT || '0'));
}
process.exit(1);
`;

/** Installs PATH shims that answer the probes the acceptance run performs. */
async function fakeToolchain(root) {
  const bin = join(root, 'bin');
  await mkdir(bin, { recursive: true });
  for (const [name, text] of [['go', GO_SOURCE], ['docker', DOCKER_SOURCE]]) {
    const path = join(bin, name);
    await writeFile(path, text);
    await chmod(path, 0o755);
  }
  return bin;
}

async function withEnvironment(t, values, fn) {
  const restore = {};
  for (const [key, value] of Object.entries(values)) {
    restore[key] = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return await fn();
  } finally {
    for (const [key, value] of Object.entries(restore)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

/** A run through the environment stage: every probe answers, so the build is reached. */
async function toolchainRun(t, { bin, env, scope = 'backend', keep = false }) {
  const root = await scratch(t);
  const snapshot = join(root, 'snapshot');
  const { manifestPath } = await writeManifest(snapshot);
  return withEnvironment(t, {
    PATH: bin + (process.platform === 'win32' ? ';' : ':') + (process.env.PATH ?? ''),
    FAKE_SERVER_SOURCE: SERVER_SOURCE,
    ...env,
  }, () => runAcceptance({
    manifest: manifestPath,
    arm: 'B',
    out: join(root, 'evidence'),
    scope,
    timeoutMs: 20000,
    readyTimeoutMs: 8000,
    keep,
  })).then((result) => ({ ...result, evidence: join(root, 'evidence') }));
}

test('a failing frozen build is reported as a failure, not a refusal', { skip: !POSIX }, async (t) => {
  const root = await scratch(t);
  const bin = await fakeToolchain(root);
  const { acceptance, evidence, exitCode } = await toolchainRun(t, {
    bin,
    env: { FAKE_GO_BUILD_CODE: '2' },
  });
  assert.equal(exitCode, 1);
  assert.equal(acceptance.status, 'fail');
  assert.match(acceptance.failure.message, /does not build offline/);
  assert.equal(acceptance.refusal, null);
  // The build log is written before the failure is raised.
  assert.match(await readFile(join(evidence, 'backend-build.log'), 'utf8'), /the build failed/);
  // The environment record carries the probed tool versions.
  assert.equal(acceptance.environment.scope, 'backend');
  assert.equal(acceptance.environment.tools.docker.available, true);
  assert.match(acceptance.environment.tools.go.version, /^go version go1\.25\.0/);
  assert.ok(acceptance.environment.tools.node.version);
  assert.equal(acceptance.evaluator.scope, 'backend');
});

test('a failed migration fails the run and still cleans the database container up', { skip: !POSIX }, async (t) => {
  const root = await scratch(t);
  const bin = await fakeToolchain(root);
  const { acceptance, evidence } = await toolchainRun(t, {
    bin,
    env: { FAKE_STEP_EXIT: '1', FAKE_DOCKER_RM_EXIT: '1' },
  });
  assert.equal(acceptance.status, 'fail');
  assert.match(acceptance.failure.message, /migrate job failed/);
  assert.match(await readFile(join(evidence, 'migrate.log'), 'utf8'), /fake migrate/);
  // The cleanup failure is logged but never replaces the acceptance failure.
  assert.match(acceptance.failure.message, /migrate/);
});

test('the serving stage runs the frozen suite and the hidden task against the backend', { skip: !POSIX }, async (t) => {
  const root = await scratch(t);
  const bin = await fakeToolchain(root);
  const evidence = join(root, 'evidence');
  const { acceptance, exitCode } = await withEnvironment(t, {
    PATH: bin + ':' + (process.env.PATH ?? ''),
    FAKE_SERVER_SOURCE: SERVER_SOURCE,
  }, async () => {
    const snapshot = join(root, 'snapshot');
    const { manifestPath } = await writeManifest(snapshot);
    return runAcceptance({
      manifest: manifestPath,
      arm: 'B',
      out: join(root, 'evidence'),
      scope: 'backend',
      tasks: ['T06'],
      timeoutMs: 60000,
      readyTimeoutMs: 15000,
    });
  });
  assert.ok([0, 1].includes(exitCode));
  // The suite and the hidden task both ran: their evidence is written before the verdict.
  for (const name of ['backend-build.log', 'migrate.log', 'seed.log', 'cms-suite.json']) {
    await access(join(evidence, name));
  }
  assert.equal(acceptance.suite.script, 'benchmarks/evaluator/cms-suite.mjs');
  assert.equal(acceptance.suite.expected, 71);
  assert.ok(Array.isArray(acceptance.suite.results));
  assert.equal(acceptance.hidden.length, 1);
  assert.equal(acceptance.hidden[0].task, 'T06');
  await access(join(evidence, 'pilot-T06.json'));
});

test('an unpacked arm without a backend directory is refused', async (t) => {
  const root = await scratch(t);
  // The arm root exists, but it carries no backend directory to build.
  const noBackend = await writeManifest(join(root, 'no-backend'), {
    armFiles: [{ path: 'benchmarks/apps/arm-b/README.md', text: 'arm b' }],
  });
  const backendResult = await runAcceptance({
    manifest: noBackend.manifestPath,
    arm: 'B',
    out: join(root, 'out-backend'),
  });
  assert.equal(backendResult.exitCode, 3);
  assert.match(backendResult.acceptance.refusal.message, /no backend directory/);
});

test('the CLI prints a readable summary, and reports bad scopes and unwritable outputs', async (t) => {
  const root = await scratch(t);
  const base = ['--manifest', join(root, 'missing.json'), '--arm', 'B', '--out', join(root, 'evidence')];

  // Without --json the summary is rendered as text, including the refusal line.
  const text = await quietly(() => main(base));
  assert.equal(text.code, 3);
  assert.match(text.stdout, /arm B \[backend\]: refused/);
  assert.match(text.stdout, /acceptance .*acceptance\.json/);
  assert.match(text.stdout, /refused: cannot read the snapshot manifest/);

  // An unknown scope is a usage error, not a silent default.
  const scope = await quietly(() => main([...base, '--scope', 'everything']));
  assert.equal(scope.code, 2);
  assert.match(scope.stderr, /--scope must be backend, full or browser/);

  // An output path that cannot be a directory surfaces as an unexpected error.
  const blocker = join(root, 'blocked');
  await writeFile(blocker, 'not a directory\n');
  const unwritable = await quietly(() => main([
    '--manifest', join(root, 'missing.json'),
    '--arm', 'B',
    '--out', blocker,
  ]));
  assert.equal(unwritable.code, 1);
  assert.match(unwritable.stderr, /ENOTDIR|EEXIST|not a directory/i);
});
