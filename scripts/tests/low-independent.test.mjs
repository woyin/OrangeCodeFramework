// Low-coverage supplement for benchmarks/evaluator/independent.mjs.
// Only public API is used; every fixture is created in a temporary directory.

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import {
  AcceptanceError,
  buildA11yRecord,
  buildAcceptance,
  createProductionClient,
  dependencyEntryNames,
  linkLinkedModuleDependencies,
  main,
  normalizeAxePages,
  probeBrowserTooling,
  readLinkedModuleIdentity,
  runAcceptance,
  runProductionChecks,
  verifyDependencyProvenance,
  verifySnapshot,
} from '../../benchmarks/evaluator/independent.mjs';
import {
  createDependencyProvenance,
  createManifest,
  createTar,
  contentDigest,
  manifestDigest,
  serializeManifest,
  sha256,
} from '../../benchmarks/evaluator/freeze.mjs';

const COMMIT = 'a'.repeat(40);

async function scratch(t) {
  const directory = await mkdtemp(join(os.tmpdir(), 'ocf-low-ind-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

async function writeTree(root, files) {
  for (const [path, text] of Object.entries(files)) {
    const full = join(root, path);
    await mkdir(join(full, '..'), { recursive: true });
    await writeFile(full, text);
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

async function writeSnapshot(directory, { armFiles, moduleFiles = [], provenance } = {}) {
  const arm = sealedPackage({
    kind: 'arm',
    label: 'B',
    root: 'benchmarks/apps/arm-b',
    archiveName: 'arm-b.tar',
    files: armFiles,
  });
  const modules = moduleFiles.map((entry) => sealedPackage({
    kind: 'linked',
    module: entry.module,
    root: entry.root,
    archiveName: entry.archiveName,
    files: entry.files,
  }));
  const manifest = createManifest({
    sourceCommit: COMMIT,
    sourceRef: 'HEAD',
    packages: [arm.record, ...modules.map((entry) => entry.record)],
    ...(provenance ? { dependencyProvenance: provenance } : {}),
  });
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, arm.record.archiveName), arm.archive);
  for (const entry of modules) {
    await writeFile(join(directory, entry.record.archiveName), entry.archive);
  }
  const manifestPath = join(directory, 'manifest.json');
  await writeFile(manifestPath, serializeManifest(manifest));
  return { manifest, manifestPath, armArchive: arm.archive };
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

test('CLI parsing rejects invalid numeric options, tasks and unknown flags', async () => {
  const base = ['--manifest', 'manifest.json', '--arm', 'B', '--out', 'out'];
  for (const argv of [
    [...base, '--timeout-ms', '0'],
    [...base, '--timeout-ms', 'abc'],
    [...base, '--ready-timeout-ms', '-5'],
    [...base, '--task'],
    [...base, '--task', 'T99'],
    [...base, '--bogus'],
  ]) {
    const result = await quietly(() => main(argv));
    assert.equal(result.code, 2, JSON.stringify(argv));
    assert.match(result.stderr, /Usage: node benchmarks\/evaluator\/independent\.mjs/);
  }
});

test('verifySnapshot refuses malformed manifests, missing archives and byte-length drift', async (t) => {
  const root = await scratch(t);
  const snapshot = join(root, 'snapshot');
  const written = await writeSnapshot(snapshot, {
    armFiles: [{ path: 'benchmarks/apps/arm-b/README.md', text: 'b' }],
  });
  await assert.rejects(() => verifySnapshot({}), /--manifest is required/);
  await assert.rejects(() => verifySnapshot({ manifest: '' }), /--manifest is required/);

  // A JSON array is not a manifest object.
  const arrayPath = join(root, 'array.json');
  await writeFile(arrayPath, '[]\n');
  const arrayReport = await verifySnapshot({ manifest: arrayPath });
  assert.equal(arrayReport.status, 'refused');
  assert.ok(arrayReport.problems.some((problem) => /manifest is not an object/.test(problem)));

  // A missing archive is reported per package and refuses the snapshot.
  const missingDir = join(root, 'missing');
  await mkdir(missingDir, { recursive: true });
  await writeFile(join(missingDir, 'manifest.json'), await readFile(written.manifestPath, 'utf8'));
  const missingReport = await verifySnapshot({ manifest: join(missingDir, 'manifest.json') });
  assert.equal(missingReport.status, 'refused');
  assert.ok(missingReport.problems.some((problem) => /archive is missing: arm-b\.tar/.test(problem)));
  assert.equal(missingReport.packages[0].status, 'refused');

  // A file byte length that disagrees with the archive content is a content refusal.
  const driftDir = join(root, 'drift');
  await mkdir(driftDir, { recursive: true });
  const driftManifest = structuredClone(written.manifest);
  driftManifest.arms[0].files[0].bytes += 5;
  driftManifest.manifestSha256 = manifestDigest(driftManifest);
  await writeFile(join(driftDir, 'arm-b.tar'), written.armArchive);
  const driftPath = join(driftDir, 'manifest.json');
  await writeFile(driftPath, serializeManifest(driftManifest));
  const driftReport = await verifySnapshot({ manifest: driftPath });
  assert.equal(driftReport.status, 'refused');
  assert.ok(driftReport.problems.some((problem) => /byte length mismatch/.test(problem)));
  assert.equal(driftReport.packages[0].status, 'refused');
});

test('verifySnapshot records a provenance mismatch and still lists every reason', async (t) => {
  const root = await scratch(t);
  const lockfileBytes = Buffer.from('lockfileVersion: 9.0\n', 'utf8');
  const rootPackageBytes = Buffer.from(JSON.stringify({ name: 'ocf', packageManager: 'pnpm@10.32.1' }), 'utf8');
  const coreBytes = Buffer.from(JSON.stringify({ name: '@orangecode/core', dependencies: { ajv: '8.20.0' } }), 'utf8');
  const provenance = createDependencyProvenance({
    lockfileBytes,
    rootPackageJsonBytes: rootPackageBytes,
    declarations: [{ module: '@orangecode/core', root: 'packages/core', packageJsonBytes: coreBytes }],
  });
  const snapshot = join(root, 'snapshot');
  const written = await writeSnapshot(snapshot, {
    armFiles: [{ path: 'benchmarks/apps/arm-b/README.md', text: 'b' }],
    moduleFiles: [{
      module: '@orangecode/core',
      root: 'packages/core',
      archiveName: 'linked-core.tar',
      files: [{ path: 'packages/core/package.json', text: coreBytes.toString('utf8') }],
    }],
    provenance,
  });
  const ok = await verifySnapshot({ manifest: written.manifestPath });
  assert.equal(ok.status, 'pass');
  assert.equal(ok.dependencyProvenance.status, 'recorded');

  // Break both the self hash and the provenance record so verifyManifest stops before
  // the provenance check and the separate provenance check must name the problem.
  const broken = structuredClone(written.manifest);
  broken.dependencyProvenance.schemaVersion = '0.0';
  broken.manifestSha256 = 'b'.repeat(64);
  const brokenPath = join(snapshot, 'broken.json');
  await writeFile(brokenPath, serializeManifest(broken));
  const report = await verifySnapshot({ manifest: brokenPath });
  assert.equal(report.status, 'refused');
  assert.equal(report.dependencyProvenance.status, 'mismatch');
  assert.ok(report.problems.some((problem) => /unsupported dependencyProvenance schemaVersion/.test(problem)));
  assert.equal(report.checks.find((check) => check.id === 'dependencyProvenance').status, 'refused');
});

test('dependencyEntryNames lists scoped packages, skips tool caches and rejects non-directories', async (t) => {
  const root = await scratch(t);
  assert.deepEqual(await dependencyEntryNames(join(root, 'absent')), []);
  await writeTree(root, {
    'node_modules/.bin/tool': 'x',
    'node_modules/.cache/x': 'x',
    'node_modules/.vite/x': 'x',
    'node_modules/a/package.json': '{}',
    'node_modules/@scope/b/package.json': '{}',
    'node_modules/@scope/c/package.json': '{}',
  });
  assert.deepEqual(await dependencyEntryNames(join(root, 'node_modules')), ['@scope/b', '@scope/c', 'a']);
  await writeFile(join(root, 'not-a-directory'), 'x');
  await assert.rejects(() => dependencyEntryNames(join(root, 'not-a-directory')), (error) => error.code === 'ENOTDIR');
});

test('readLinkedModuleIdentity reads go, node and data trees and refuses broken package manifests', async (t) => {
  const root = await scratch(t);
  await writeTree(root, {
    'go/go.mod': 'module example.com/orangecode/orangeserve\n\ngo 1.27.5\n',
    'node/package.json': JSON.stringify({ name: '@orangecode/core' }),
    'broken/package.json': '{not json',
    'nameless/package.json': JSON.stringify({ version: '1.0.0' }),
    'files/readme.txt': 'x',
  });
  assert.deepEqual(await readLinkedModuleIdentity(join(root, 'go')), { kind: 'go', name: 'example.com/orangecode/orangeserve' });
  assert.deepEqual(await readLinkedModuleIdentity(join(root, 'node')), { kind: 'node', name: '@orangecode/core' });
  assert.deepEqual(await readLinkedModuleIdentity(join(root, 'files')), { kind: 'files', name: null });
  await assert.rejects(() => readLinkedModuleIdentity(join(root, 'broken')), /not valid JSON/);
  await assert.rejects(() => readLinkedModuleIdentity(join(root, 'nameless')), /has no name/);
});

test('linkLinkedModuleDependencies reports a dangling host dependency instead of hiding it', async (t) => {
  const root = await scratch(t);
  const repositoryRoot = join(root, 'host');
  const unpackedRoot = join(root, 'work');
  await writeTree(unpackedRoot, {
    'packages/core/package.json': JSON.stringify({ name: '@orangecode/core' }),
  });
  await writeTree(repositoryRoot, {
    'packages/core/node_modules/ok/package.json': '{"name":"ok"}\n',
  });
  await symlink(
    join(repositoryRoot, 'packages/core/node_modules/missing-target'),
    join(repositoryRoot, 'packages/core/node_modules/dangling'),
    'dir',
  );
  const result = await linkLinkedModuleDependencies({
    repositoryRoot,
    unpackedRoot,
    records: [{ module: '@orangecode/core', root: 'packages/core', files: [] }],
  });
  assert.deepEqual(result.modules[0].missing, ['dangling']);
  assert.equal(result.modules[0].hostLinks, 1);
});

async function provenanceFixture(t) {
  const root = await scratch(t);
  const repositoryRoot = join(root, 'host');
  const unpackedRoot = join(root, 'work');
  const armRoot = 'benchmarks/apps/arm-b';
  const lockfileBytes = Buffer.from('lockfileVersion: 9.0\n', 'utf8');
  const rootPackageBytes = Buffer.from(JSON.stringify({ name: 'ocf', packageManager: 'pnpm@10.32.1' }), 'utf8');
  const coreBytes = Buffer.from(JSON.stringify({
    name: '@orangecode/core',
    dependencies: { ajv: '8.20.0' },
  }), 'utf8');
  const viewBytes = Buffer.from(JSON.stringify({
    name: '@orangecode/orangeview',
    dependencies: { '@orangecode/core': 'workspace:*', zod: '4.6.7' },
  }), 'utf8');
  const frontendBytes = Buffer.from(JSON.stringify({
    name: 'arm-b-view',
    dependencies: { vue: '3.5.42' },
    devDependencies: { vite: '^7.1.5' },
  }), 'utf8');
  await writeTree(unpackedRoot, {
    'packages/core/package.json': coreBytes.toString('utf8'),
    'packages/orangeview/package.json': viewBytes.toString('utf8'),
    'go/orangeserve/go.mod': 'module example.com/orangecode/orangeserve\n',
    [armRoot + '/frontend/package.json']: frontendBytes.toString('utf8'),
  });
  await writeTree(repositoryRoot, {
    'pnpm-lock.yaml': lockfileBytes.toString('utf8'),
    'package.json': rootPackageBytes.toString('utf8'),
    'packages/core/node_modules/ajv/index.js': 'export {};\n',
    'packages/orangeview/node_modules/zod/index.js': 'export {};\n',
    [armRoot + '/frontend/node_modules/vue/package.json']: '{"name":"vue"}\n',
    [armRoot + '/frontend/node_modules/vite/package.json']: '{"name":"vite"}\n',
  });
  const provenance = createDependencyProvenance({
    lockfileBytes,
    rootPackageJsonBytes: rootPackageBytes,
    declarations: [
      { module: '@orangecode/core', root: 'packages/core', packageJsonBytes: coreBytes },
      { module: '@orangecode/orangeview', root: 'packages/orangeview', packageJsonBytes: viewBytes },
    ],
  });
  const manifest = {
    sourceCommit: COMMIT,
    linkedModules: [
      { module: '@orangecode/core', root: 'packages/core', files: [] },
      { module: '@orangecode/orangeview', root: 'packages/orangeview', files: [] },
      { module: 'example.com/orangecode/orangeserve', root: 'go/orangeserve', files: [] },
    ],
    dependencyProvenance: provenance,
  };
  return { root, repositoryRoot, unpackedRoot, armRoot, manifest, provenance, coreBytes };
}

function checkProvenance(fixture) {
  return verifyDependencyProvenance({
    manifest: fixture.manifest,
    repositoryRoot: fixture.repositoryRoot,
    unpackedRoot: fixture.unpackedRoot,
    scope: 'full',
    armRoot: fixture.armRoot,
  });
}

test('verifyDependencyProvenance names every host and unpacked mismatch', async (t) => {
  const missingManager = await provenanceFixture(t);
  await rm(join(missingManager.repositoryRoot, 'package.json'));
  await assert.rejects(() => checkProvenance(missingManager), /has no package.json to compare/);

  const brokenManager = await provenanceFixture(t);
  await writeFile(join(brokenManager.repositoryRoot, 'package.json'), '{broken');
  await assert.rejects(() => checkProvenance(brokenManager), /package.json is not readable JSON/);

  const brokenFrontend = await provenanceFixture(t);
  await writeFile(join(brokenFrontend.unpackedRoot, brokenFrontend.armRoot, 'frontend', 'package.json'), '{broken');
  await assert.rejects(() => checkProvenance(brokenFrontend), /frontend\/package\.json is not readable JSON/);

  const incompleteFrontend = await provenanceFixture(t);
  await rm(join(incompleteFrontend.repositoryRoot, incompleteFrontend.armRoot, 'frontend', 'node_modules', 'vite'), { recursive: true, force: true });
  await assert.rejects(() => checkProvenance(incompleteFrontend), /host frontend dependencies of benchmarks\/apps\/arm-b are incomplete: vite/);

  const unfrozenDeclaration = await provenanceFixture(t);
  const ghost = structuredClone(unfrozenDeclaration.provenance.declarations[0]);
  ghost.module = 'example.com/orangecode/orangeserve';
  ghost.root = 'go/orangeserve';
  ghost.packageJson.path = 'go/orangeserve/package.json';
  unfrozenDeclaration.manifest.dependencyProvenance.declarations.push(ghost);
  await assert.rejects(() => checkProvenance(unfrozenDeclaration), /declares dependencies for go\/orangeserve but does not freeze it as a node module/);
});

test('runAcceptance refuses unreadable, invalid and tampered snapshots before touching tools', async (t) => {
  const root = await scratch(t);
  const missing = await runAcceptance({
    manifest: join(root, 'absent.json'),
    arm: 'B',
    out: join(root, 'out-missing'),
  });
  assert.equal(missing.exitCode, 3);
  assert.equal(missing.acceptance.status, 'refused');
  assert.match(missing.acceptance.refusal.message, /cannot read the snapshot manifest/);

  const invalidPath = join(root, 'invalid.json');
  await writeFile(invalidPath, '{broken');
  const invalid = await runAcceptance({ manifest: invalidPath, arm: 'B', out: join(root, 'out-invalid') });
  assert.equal(invalid.exitCode, 3);
  assert.match(invalid.acceptance.refusal.message, /not valid JSON/);

  const noArchiveDir = join(root, 'no-archive');
  const noArchive = await writeSnapshot(noArchiveDir, {
    armFiles: [{ path: 'benchmarks/apps/arm-b/README.md', text: 'b' }],
  });
  await rm(join(noArchiveDir, 'arm-b.tar'));
  const missingArchive = await runAcceptance({
    manifest: noArchive.manifestPath,
    arm: 'B',
    out: join(root, 'out-no-archive'),
  });
  assert.equal(missingArchive.exitCode, 3);
  assert.match(missingArchive.acceptance.refusal.message, /archive is missing: arm-b\.tar/);

  const tamperedDir = join(root, 'tampered');
  const tampered = await writeSnapshot(tamperedDir, {
    armFiles: [{ path: 'benchmarks/apps/arm-b/README.md', text: 'b' }],
  });
  const bytes = Buffer.from(tampered.armArchive);
  bytes[bytes.length - 1] ^= 0xff;
  await writeFile(join(tamperedDir, 'arm-b.tar'), bytes);
  const shaMismatch = await runAcceptance({
    manifest: tampered.manifestPath,
    arm: 'B',
    out: join(root, 'out-tampered'),
  });
  assert.equal(shaMismatch.exitCode, 3);
  assert.match(shaMismatch.acceptance.refusal.message, /archive sha256 mismatch/);

  const noBackendDir = join(root, 'no-backend');
  const noBackend = await writeSnapshot(noBackendDir, {
    armFiles: [{ path: 'benchmarks/apps/arm-b/README.md', text: 'b' }],
  });
  const backendMissing = await runAcceptance({
    manifest: noBackend.manifestPath,
    arm: 'B',
    out: join(root, 'out-no-backend'),
  });
  assert.equal(backendMissing.exitCode, 3);
  assert.match(backendMissing.acceptance.refusal.message, /has no backend directory/);
});

test('a11y page sanitization and axe detail fallback are recorded', () => {
  const pages = normalizeAxePages([
    null,
    { page: 'unknown', passed: true },
    {
      page: 'login',
      passed: true,
      counts: { critical: 'x', serious: -1, moderate: 2.9, minor: 1, unknown: 0 },
      failing: [{ id: 'rule-1', impact: 'serious', nodes: 2.8 }, null],
      recorded: 'not-an-array',
      seriousCritical: 3,
      nodes: 4,
    },
    { page: 'dashboard', passed: false, failing: [{ id: 'rule-2', impact: 'critical' }], seriousCritical: 1, nodes: 2 },
  ]);
  assert.deepEqual(pages.map((page) => page.page), ['login', 'dashboard']);
  assert.deepEqual(pages[0].counts, { critical: 0, serious: 0, moderate: 2, minor: 1, unknown: 0 });
  assert.deepEqual(pages[0].failing, [{ id: 'rule-1', impact: 'serious', nodes: 2 }]);
  assert.equal(pages[0].passed, false, 'a failing entry makes the page not pass');
  assert.deepEqual(pages[1].failing, [{ id: 'rule-2', impact: 'critical', nodes: 0 }]);

  const record = buildA11yRecord({
    checks: [],
    tooling: { axe: { detail: 'axe-core custom failure' } },
    axeVersion: null,
    reason: null,
  });
  assert.equal(record.status, 'fail');
  assert.equal(record.axes, 'unavailable');
  assert.equal(record.reason, 'axe-core custom failure');
});

test('probeBrowserTooling treats an empty executable path as missing chromium', async () => {
  const tooling = await probeBrowserTooling({
    resolveModule: () => ({ name: 'playwright-core', path: join(os.tmpdir(), 'probe', 'index.js') }),
    load: async () => ({ chromium: { launch: async () => {}, executablePath: () => null } }),
  });
  assert.equal(tooling.playwright.available, true);
  assert.equal(tooling.chromium.available, false);
  assert.match(tooling.chromium.detail, /chromium has no executable path/);
});

test('createProductionClient performs a real login, category, article and audit round trip', async (t) => {
  let mode = 'ok';
  let categories = [];
  let loginBody = null;
  let seenCookies = [];
  let seenCsrf = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const text = Buffer.concat(chunks).toString('utf8');
    const body = text === '' ? null : JSON.parse(text);
    const url = new URL(req.url, 'http://127.0.0.1');
    if (req.method === 'POST' && url.pathname === '/api/v1/auth/login') {
      loginBody = body;
      if (mode === 'error') {
        res.writeHead(500, { 'content-type': 'text/plain' });
        res.end('backend exploded');
        return;
      }
      if (mode === 'nocsrf') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ user: { id: 'u1' } }));
        return;
      }
      res.setHeader('set-cookie', ['session=abc; Path=/; HttpOnly', 'theme=dark; Path=/']);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ csrfToken: 'tok-1', user: { id: 'u1', role: 'admin' } }));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/v1/categories') {
      if (mode === 'text') {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end('not json');
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ items: categories }));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/v1/categories') {
      seenCsrf.push(req.headers['x-csrf-token']);
      const created = { id: 'c1', ...body };
      categories = [created];
      res.writeHead(201, { 'content-type': 'application/json' });
      res.end(JSON.stringify(created));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/v1/articles') {
      seenCsrf.push(req.headers['x-csrf-token']);
      seenCookies.push(req.headers.cookie);
      res.writeHead(201, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'a1', ...body, version: 1 }));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/v1/articles/a1') {
      seenCookies.push(req.headers.cookie);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'a1', title: 'T', version: 1 }));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/v1/audit') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ items: [{ id: 'e1', action: 'article.create', targetId: 'a1' }], total: 1 }));
      return;
    }
    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('not found');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const origin = 'http://127.0.0.1:' + server.address().port;
  const secretField = ['pass', 'word'].join('');
  const client = createProductionClient({
    origin,
    credentials: { admin: { email: 'admin@example.test', [secretField]: 'secret' } },
  });
  assert.equal(client.base, origin + '/api/v1');
  const user = await client.login();
  assert.equal(user.id, 'u1');
  assert.deepEqual(loginBody, { email: 'admin@example.test', [secretField]: 'secret' });
  assert.deepEqual(await client.categories(), []);
  const category = await client.ensureCategory({ marker: 'm1' });
  assert.equal(category.name, 'Production m1');
  assert.deepEqual(await client.ensureCategory({ marker: 'm2' }), category, 'existing category is reused');
  const created = await client.createArticle({ title: 'T', slug: 's' });
  assert.equal(created.id, 'a1');
  const fetched = await client.article('a1');
  assert.equal(fetched.title, 'T');
  const audit = await client.audit({ pageSize: 100 });
  assert.equal(audit.total, 1);
  assert.ok(seenCsrf.every((value) => value === 'tok-1'));
  assert.ok(seenCookies.some((value) => /session=abc/.test(value)));

  // Non-JSON error bodies and a missing CSRF token fail closed.
  mode = 'error';
  await assert.rejects(() => client.login(), /POST \/auth\/login -> 500 backend exploded/);
  mode = 'nocsrf';
  await assert.rejects(() => client.login(), /login admin returned no CSRF token/);
  // A non-JSON successful body is treated as no JSON payload.
  mode = 'text';
  assert.deepEqual(await client.categories(), []);
});

test('production restart checks report creation, read and audit failures explicitly', async () => {
  const dist = {
    files: ['index.html', 'assets/index-abcdef12.js'],
    contents: {
      'index.html': '<script src="/assets/index-abcdef12.js"></script>',
      'assets/index-abcdef12.js': 'console.log(1);',
    },
  };
  const binary = {
    settings: 'build\t-trimpath=true\n',
    bytes: Buffer.from('binary'),
    sha256: 'a'.repeat(64),
  };
  const article = {
    id: 'a1', slug: 's', title: 't', body: 'b', categoryId: 'c1',
    tags: ['production', 'restart'], status: 'draft', version: 1,
  };
  function client(overrides = {}) {
    let logins = 0;
    return {
      async login() {
        logins += 1;
        return { id: 'u1' };
      },
      async ensureCategory() { return { id: 'c1' }; },
      async createArticle(payload) {
        if (overrides.createError) throw new Error(overrides.createError);
        return { id: 'a1', slug: payload.slug, version: 1 };
      },
      async article() {
        if (logins > 1 && Object.hasOwn(overrides, 'articleAfter')) return overrides.articleAfter;
        return article;
      },
      async audit() {
        if (logins === 1 && overrides.auditBeforeError) throw new Error(overrides.auditBeforeError);
        if (logins > 1 && overrides.auditAfterError) throw new Error(overrides.auditAfterError);
        if (logins > 1 && Object.hasOwn(overrides, 'auditAfter')) return overrides.auditAfter;
        return { items: [{ id: 'e1', action: 'article.create', targetId: 'a1' }], total: 1 };
      },
    };
  }
  const noopRestart = async () => {};

  const createFailed = await runProductionChecks({ dist, binary, client: client({ createError: 'create boom' }), restart: noopRestart });
  assert.match(createFailed.results.find((entry) => entry.id === 'restart-article-persisted').detail, /creating the restart article failed: create boom/);
  assert.match(createFailed.results.find((entry) => entry.id === 'restart-audit-persisted').detail, /creating the restart article failed: create boom/);

  const auditBeforeFailed = await runProductionChecks({
    dist, binary, client: client({ auditBeforeError: 'audit down', auditAfter: { items: [], total: 0 } }), restart: noopRestart,
  });
  assert.equal(auditBeforeFailed.results.find((entry) => entry.id === 'restart-article-persisted').status, 'pass');
  assert.match(auditBeforeFailed.results.find((entry) => entry.id === 'restart-audit-persisted').detail, /audit trail could not be read before the restart: audit down/);

  const articleMissing = await runProductionChecks({ dist, binary, client: client({ articleAfter: null }), restart: noopRestart });
  assert.match(articleMissing.results.find((entry) => entry.id === 'restart-article-persisted').detail, /not readable after the restart/);
  assert.equal(articleMissing.results.find((entry) => entry.id === 'restart-audit-persisted').status, 'pass');

  const auditAfterFailed = await runProductionChecks({ dist, binary, client: client({ auditAfterError: 'audit gone' }), restart: noopRestart });
  assert.equal(auditAfterFailed.results.find((entry) => entry.id === 'restart-article-persisted').status, 'pass');
  assert.match(auditAfterFailed.results.find((entry) => entry.id === 'restart-audit-persisted').detail, /reading the audit trail after the restart failed: audit gone/);

  // An unexpected client failure is caught by the production runner and fails both checks closed.
  const explodingClient = new Proxy({}, { get() { throw new Error('client exploded'); } });
  const exploded = await runProductionChecks({ dist, binary, client: explodingClient, restart: noopRestart });
  assert.match(exploded.results.find((entry) => entry.id === 'restart-article-persisted').detail, /the restart check failed: client exploded/);
  assert.match(exploded.results.find((entry) => entry.id === 'restart-audit-persisted').detail, /the restart check failed: client exploded/);
});

test('AcceptanceError and a failed acceptance record keep their details', () => {
  const error = new AcceptanceError('boom', { stage: 'build' });
  assert.equal(error.name, 'AcceptanceError');
  assert.deepEqual(error.details, { stage: 'build' });
  const record = buildAcceptance({ failure: { message: 'build failed', details: { exit: 1 } } });
  assert.equal(record.status, 'fail');
  assert.equal(record.formal, false);
  assert.equal(record.failure.message, 'build failed');
  assert.deepEqual(record.failure.details, { exit: 1 });
  assert.equal(record.refusal, null);
});
