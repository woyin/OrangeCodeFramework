// Tests for the D2 independent acceptance toolchain. No docker, no network, no server.
//
// Covered properties:
//   1. the frozen manifest is deterministic and free of timestamps or host details;
//   2. tampering with a file, an archive or the manifest fails closed;
//   3. a workspace that resolves inside the repository is refused;
//   4. hidden acceptance fixtures inside the workspace are refused;
//   5. an acceptance record can never claim a formal review;
//   6. --scope backend|full parses strictly and never degrades silently;
//   7. a full-scope record passes only when every item passed and reported checks;
//   8. a missing docker/go/node toolchain is refused instead of skipped;
//   9. sub-suite reports (with and without a status field) are normalized for the record;
//  10. linked modules are restored at their repository-relative paths, so the arm's
//      file:../../../../packages/<name> and workspace:* dependencies resolve, and a
//      snapshot that lost one of them fails closed;
//  11. the host dependency cache is reused, never downloaded, for the frozen packages.

import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';

import {
  REPOSITORY_ROOT,
  RefusalError,
  UsageError,
  contentDigest,
  createManifest,
  createTar,
  exclusionReason,
  extractTar,
  freezeSnapshot,
  manifestDigest,
  readTar,
  runProcess,
  selectArm,
  serializeManifest,
  sha256,
  tarChecksum,
  verifyExtractedTree,
  verifyManifest,
} from './freeze.mjs';
import {
  DEFAULT_SCOPE,
  EXPECTED_SUITE_CHECKS,
  FULL_SCOPE_ITEMS,
  HIDDEN_TASKS,
  REQUIRED_TOOLS,
  SCOPES,
  assertNoHiddenFixtures,
  assertOutsideRepository,
  assertRequiredTools,
  buildAcceptance,
  derivedStatus,
  describeBuildFailure,
  escapingFileDependencies,
  findHiddenFixtures,
  linkFrozenWorkspacePackages,
  linkLinkedModuleDependencies,
  fullScopeVerdict,
  main,
  missingTools,
  normalizeSubSuiteReport,
  parseScope,
  readLinkedModuleIdentity,
  restoreLinkedModules,
  runAcceptance,
  summarizeChecks,
  uncoveredFileDependencies,
} from './independent.mjs';

const COMMIT = 'a'.repeat(40);

function fileRecord(path, text) {
  const data = Buffer.from(text, 'utf8');
  return { path, bytes: data.length, mode: '100644', sha256: sha256(data) };
}

function packageRecord(label, files) {
  return {
    kind: 'arm',
    label,
    root: 'benchmarks/apps/arm-' + label.toLowerCase(),
    archiveName: 'arm-' + label.toLowerCase() + '.tar',
    files,
    excluded: [],
    totalBytes: files.reduce((sum, file) => sum + file.bytes, 0),
    archiveSha256: 'c'.repeat(64),
    archiveBytes: 1024,
    contentSha256: contentDigest(files),
  };
}

function passingResults() {
  const suite = { status: 'pass', checks: EXPECTED_SUITE_CHECKS, passed: EXPECTED_SUITE_CHECKS, failed: 0 };
  const hidden = HIDDEN_TASKS.map((task) => ({ task, status: 'pass', checks: 4, passed: 4, failed: 0 }));
  return { suite, hidden };
}

async function scratchDirectory(t) {
  const directory = await mkdtemp(join(os.tmpdir(), 'ocf-d2-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

/** Recomputes the header checksum so a corrupted path exercises the reader, not the CRC. */
function renameEntry(tarBuffer, name) {
  const copy = Buffer.from(tarBuffer);
  copy.fill(0, 0, 100);
  copy.write(name, 0, 100, 'latin1');
  copy.fill(0x20, 148, 156);
  copy.write(tarChecksum(copy.subarray(0, 512)).toString(8).padStart(6, '0'), 148, 6, 'latin1');
  copy.write('\0', 154, 1, 'latin1');
  copy.write(' ', 155, 1, 'latin1');
  return copy;
}

/** Writes a minimal snapshot whose archive contains exactly the given files. */
async function writeSnapshot(directory, { armLabel = 'B', files }) {
  const root = 'benchmarks/apps/arm-' + armLabel.toLowerCase();
  const entries = files.map((file) => ({ path: root + '/' + file.path, data: Buffer.from(file.data, 'utf8'), mode: 0o644 }));
  const archive = createTar(entries);
  const records = entries.map((entry) => ({
    path: entry.path,
    bytes: entry.data.length,
    mode: '100644',
    sha256: sha256(entry.data),
  }));
  const pkg = {
    kind: 'arm',
    label: armLabel,
    root,
    archiveName: 'arm-' + armLabel.toLowerCase() + '.tar',
    files: records,
    excluded: [],
    totalBytes: records.reduce((sum, file) => sum + file.bytes, 0),
    archiveSha256: sha256(archive),
    archiveBytes: archive.length,
    contentSha256: contentDigest(records),
  };
  const manifest = createManifest({ sourceCommit: COMMIT, sourceRef: 'HEAD', packages: [pkg] });
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, pkg.archiveName), archive);
  await writeFile(join(directory, 'manifest.json'), serializeManifest(manifest));
  return { manifest, manifestPath: join(directory, 'manifest.json') };
}

const gitAvailable = await (async () => {
  const probe = await runProcess('git', ['rev-parse', '--verify', 'HEAD^{commit}'], { cwd: REPOSITORY_ROOT });
  return probe.code === 0;
})();

test('the manifest is deterministic: input order never changes the sealed bytes', () => {
  const armB = packageRecord('B', [
    fileRecord('benchmarks/apps/arm-b/README.md', 'b'),
    fileRecord('benchmarks/apps/arm-b/backend/go.mod', 'module b'),
  ]);
  const armE = packageRecord('E', [fileRecord('benchmarks/apps/arm-e/README.md', 'e')]);
  const forward = createManifest({ sourceCommit: COMMIT, sourceRef: 'HEAD', packages: [armB, armE] });
  const reversed = createManifest({ sourceCommit: COMMIT, sourceRef: 'HEAD', packages: [armE, armB] });
  assert.equal(serializeManifest(forward), serializeManifest(reversed));
  assert.equal(forward.manifestSha256, reversed.manifestSha256);
  assert.deepEqual(forward.arms.map((arm) => arm.arm), ['B', 'E']);
  const text = serializeManifest(forward);
  assert.doesNotMatch(text, /\d{4}-\d\d-\d\dT/);
  assert.doesNotMatch(text, /generatedAt|createdAt|printedAt|timestamp|hostname|username/i);
  assert.equal(verifyManifest(forward).manifestSha256, forward.manifestSha256);
});

test('file order inside one package does not change the sealed bytes', () => {
  const files = [
    fileRecord('benchmarks/apps/arm-b/backend/go.mod', 'module b'),
    fileRecord('benchmarks/apps/arm-b/README.md', 'b'),
  ];
  const forward = createManifest({ sourceCommit: COMMIT, sourceRef: 'HEAD', packages: [packageRecord('B', files)] });
  const reversed = createManifest({ sourceCommit: COMMIT, sourceRef: 'HEAD', packages: [packageRecord('B', [...files].reverse())] });
  assert.equal(serializeManifest(forward), serializeManifest(reversed));
});

test('freezing the same commit twice yields identical archives and manifest', async (t) => {
  if (!gitAvailable) return t.skip('git history is not available in this checkout');
  const scratch = await scratchDirectory(t);
  const first = await freezeSnapshot({ outDir: join(scratch, 'first') });
  const second = await freezeSnapshot({ outDir: join(scratch, 'second') });
  assert.equal(first.manifestText, second.manifestText);
  assert.deepEqual(
    first.packages.map((pkg) => [pkg.archiveName, pkg.archiveSha256, pkg.archiveBytes]),
    second.packages.map((pkg) => [pkg.archiveName, pkg.archiveSha256, pkg.archiveBytes]),
  );
  assert.equal((await readFile(join(scratch, 'first', 'manifest.json'), 'utf8')), first.manifestText);
  verifyManifest(first.manifest);
  assert.ok(first.manifest.arms.length >= 2);
});

test('a frozen package unpacks to exactly the recorded tree', async (t) => {
  if (!gitAvailable) return t.skip('git history is not available in this checkout');
  const scratch = await scratchDirectory(t);
  const frozen = await freezeSnapshot({ outDir: join(scratch, 'snapshot') });
  const target = join(scratch, 'work');
  for (const pkg of frozen.packages) {
    await extractTar(pkg.archiveBuffer, target);
  }
  const files = [
    ...frozen.manifest.arms.flatMap((arm) => arm.files),
    ...frozen.manifest.linkedModules.flatMap((module) => module.files),
  ];
  const verified = await verifyExtractedTree(target, files);
  assert.equal(verified.files, files.length);
  assert.equal(findHiddenFixtures(files.map((file) => file.path)).length, 0);
});

test('a modified manifest is refused', () => {
  const manifest = createManifest({
    sourceCommit: COMMIT,
    sourceRef: 'HEAD',
    packages: [packageRecord('B', [fileRecord('benchmarks/apps/arm-b/README.md', 'b')])],
  });
  const altered = structuredClone(manifest);
  altered.arms[0].files[0].sha256 = 'd'.repeat(64);
  assert.throws(() => verifyManifest(altered), /self hash does not match/);
  const missing = structuredClone(manifest);
  delete missing.manifestSha256;
  assert.throws(() => verifyManifest(missing), /self hash is missing/);
  const noHash = structuredClone(manifest);
  delete noHash.arms[0].files[0].sha256;
  noHash.manifestSha256 = undefined;
  assert.throws(() => verifyManifest(noHash), RefusalError);
});

test('a package with a missing archive hash is refused', () => {
  const manifest = createManifest({
    sourceCommit: COMMIT,
    sourceRef: 'HEAD',
    packages: [packageRecord('B', [fileRecord('benchmarks/apps/arm-b/README.md', 'b')])],
  });
  const altered = structuredClone(manifest);
  delete altered.arms[0].archive.sha256;
  delete altered.manifestSha256;
  altered.manifestSha256 = manifestDigest(altered);
  assert.throws(() => verifyManifest(altered), /archive sha256 is missing/);
});

test('tampered archive bytes are refused before anything runs', async (t) => {
  const scratch = await scratchDirectory(t);
  const { manifestPath } = await writeSnapshot(scratch, {
    files: [{ path: 'backend/cmd/server/main.go', data: 'package main\n' }],
  });
  const archivePath = join(scratch, 'arm-b.tar');
  const archive = await readFile(archivePath);
  await writeFile(archivePath, Buffer.concat([archive, Buffer.from('tampered')]));
  const result = await runAcceptance({ manifest: manifestPath, arm: 'B', out: join(scratch, 'evidence') });
  assert.equal(result.exitCode, 3);
  assert.equal(result.acceptance.status, 'refused');
  assert.match(result.acceptance.refusal.message, /length mismatch|sha256 mismatch/);
  assert.equal(result.acceptance.formal, false);
  assert.equal(result.acceptance.independentReview, 'not_performed');
});

test('a modified file inside the unpacked workspace is refused', async (t) => {
  const scratch = await scratchDirectory(t);
  const path = 'benchmarks/apps/arm-b/README.md';
  const data = Buffer.from('original', 'utf8');
  const files = [{ path, bytes: data.length, mode: '100644', sha256: sha256(data) }];
  const archive = createTar([{ path, data: Buffer.from('tampered', 'utf8'), mode: 0o644 }]);
  await extractTar(archive, scratch);
  await assert.rejects(() => verifyExtractedTree(scratch, files), /sha256 mismatch/);
  await writeFile(join(scratch, 'extra.txt'), 'unexpected');
  await assert.rejects(() => verifyExtractedTree(scratch, files), /unexpected file|sha256 mismatch/);
});

test('hidden acceptance fixtures inside the workspace are refused', async (t) => {
  assert.deepEqual(findHiddenFixtures(['benchmarks/apps/arm-b/README.md']), []);
  assert.throws(() => assertNoHiddenFixtures(['benchmarks/apps/arm-b/pilot-hidden.mjs']), /hidden acceptance fixtures/);
  assert.throws(() => assertNoHiddenFixtures(['benchmarks/evaluator/fixtures/pass.json']), /hidden acceptance fixtures/);

  const scratch = await scratchDirectory(t);
  const { manifestPath } = await writeSnapshot(scratch, {
    files: [
      { path: 'backend/cmd/server/main.go', data: 'package main\n' },
      { path: 'pilot-hidden.mjs', data: 'export {};\n' },
    ],
  });
  const result = await runAcceptance({ manifest: manifestPath, arm: 'B', out: join(scratch, 'evidence') });
  assert.equal(result.exitCode, 3);
  assert.equal(result.acceptance.status, 'refused');
  assert.match(result.acceptance.refusal.message, /hidden acceptance fixtures/);
});

test('a workspace that resolves inside the repository is refused', () => {
  assert.throws(
    () => assertOutsideRepository(join(REPOSITORY_ROOT, 'benchmarks', 'apps', 'arm-b'), REPOSITORY_ROOT),
    /resolves inside the repository/,
  );
  assert.throws(() => assertOutsideRepository(REPOSITORY_ROOT, REPOSITORY_ROOT), /resolves inside the repository/);
  assert.equal(assertOutsideRepository(os.tmpdir(), REPOSITORY_ROOT), os.tmpdir());
  assert.throws(() => assertOutsideRepository('/tmp/ocf', '/tmp/ocf'), /resolves inside the repository/);
  assert.throws(() => assertOutsideRepository('/tmp/ocf/work', '/tmp/ocf'), /resolves inside the repository/);
});

test('archives keep a stable format and refuse traversal paths', async (t) => {
  const entries = [
    { path: 'benchmarks/apps/arm-b/b.txt', data: Buffer.from('b'), mode: 0o644 },
    { path: 'benchmarks/apps/arm-b/a.txt', data: Buffer.from('a'), mode: 0o644 },
  ];
  const archive = createTar(entries);
  assert.deepEqual(createTar([...entries].reverse()), archive);
  assert.deepEqual(readTar(archive).map((entry) => entry.path), [
    'benchmarks/apps/arm-b/a.txt',
    'benchmarks/apps/arm-b/b.txt',
  ]);
  assert.throws(() => createTar([{ path: '../escape.txt', data: Buffer.from('x'), mode: 0o644 }]), /unsafe/);
  assert.throws(() => createTar([{ path: '/etc/passwd', data: Buffer.from('x'), mode: 0o644 }]), /absolute/);
  const renamed = renameEntry(archive, '../escape.txt');
  assert.throws(() => readTar(renamed), /unsafe|checksum/);
  const corrupted = Buffer.from(archive);
  corrupted[1024 + 5] ^= 0xff;
  assert.throws(() => readTar(corrupted), /checksum/);
  const scratch = await scratchDirectory(t);
  await assert.rejects(() => extractTar(renamed, scratch), RefusalError);
});

test('obvious build artifacts and binaries are excluded from a snapshot', () => {
  const reasons = [
    exclusionReason('benchmarks/apps/arm-b/frontend/node_modules/vue/index.js', Buffer.from('x')),
    exclusionReason('benchmarks/apps/arm-b/frontend/dist/index.html', Buffer.from('x')),
    exclusionReason('benchmarks/apps/arm-b/.ocf/build/app.js', Buffer.from('x')),
    exclusionReason('benchmarks/apps/arm-b/backend/coverage/lcov.info', Buffer.from('x')),
    exclusionReason('benchmarks/apps/arm-b/backend/server.exe', Buffer.from('x')),
    exclusionReason('benchmarks/apps/arm-b/backend/server', Buffer.from([0x00, 0x01, 0x02])),
  ];
  for (const reason of reasons) assert.ok(reason, 'expected an exclusion reason');
  assert.match(reasons[0], /^directory:node_modules$/);
  assert.match(reasons[4], /^binary-suffix:/);
  assert.equal(reasons[5], 'binary-content');
  assert.equal(exclusionReason('benchmarks/apps/arm-b/README.md', Buffer.from('text')), null);
});

test('the acceptance record can never claim a formal review', () => {
  const { suite, hidden } = passingResults();
  const acceptance = buildAcceptance({
    arm: 'B',
    suite,
    hidden,
    formal: true,
    independentReview: 'approved',
    status: 'pass',
  });
  assert.equal(acceptance.formal, false);
  assert.equal(acceptance.independentReview, 'not_performed');
  assert.equal(acceptance.status, 'pass');
  assert.equal(acceptance.totals.failed, 0);
  assert.equal(acceptance.totals.passed, EXPECTED_SUITE_CHECKS + hidden.length * 4);
  assert.ok(Array.isArray(acceptance.limits) && acceptance.limits.length > 0);

  assert.equal(buildAcceptance({}).status, 'fail');
  assert.equal(buildAcceptance({ suite: { ...suite, checks: EXPECTED_SUITE_CHECKS - 1 }, hidden }).status, 'fail');
  assert.equal(buildAcceptance({ suite: { ...suite, failed: 1 }, hidden }).status, 'fail');
  // Baseline qualification runs the CMS suite only; hidden pilot checks are opt-in.
  assert.equal(buildAcceptance({ suite, hidden: [] }).status, 'pass');
  assert.equal(buildAcceptance({ suite, hidden: hidden.slice(0, 1) }).status, 'pass');
  assert.equal(buildAcceptance({ suite, hidden: [hidden[0], { ...hidden[1], status: 'fail' }] }).status, 'fail');
  const refused = buildAcceptance({ refusal: new RefusalError('tampered package') });
  assert.equal(refused.status, 'refused');
  assert.equal(refused.formal, false);
  assert.match(refused.refusal.message, /tampered package/);
  assert.equal(derivedStatus({ suite, hidden }), 'pass');
});

test('per-item results are kept in the acceptance evidence', () => {
  const report = {
    checks: [
      { id: 'CMS-01.01', name: 'Liveness', status: 'pass' },
      { id: 'CMS-06.01', name: 'If-Match required', status: 'fail', detail: 'x'.repeat(900) },
    ],
  };
  const summary = summarizeChecks(report);
  assert.deepEqual(summary.map((entry) => entry.id), ['CMS-01.01', 'CMS-06.01']);
  assert.deepEqual(summary[0], { id: 'CMS-01.01', name: 'Liveness', status: 'pass' });
  assert.equal(summary[1].detail.length, 500);
  assert.deepEqual(summarizeChecks({}), []);
});

test('an unknown arm is a usage error, not a silent acceptance', () => {
  const manifest = createManifest({
    sourceCommit: COMMIT,
    sourceRef: 'HEAD',
    packages: [packageRecord('B', [fileRecord('benchmarks/apps/arm-b/README.md', 'b')])],
  });
  assert.throws(() => selectArm(manifest, 'Z'), UsageError);
  assert.equal(selectArm(manifest, 'arm-b').arm, 'B');
});

// ------------------------------------------------------------- full scope ----

/** Builds one passing item per full-scope requirement, with optional overrides. */
function fullItems(overrides = {}) {
  return FULL_SCOPE_ITEMS.map((id) => ({
    id,
    status: 'pass',
    passed: 2,
    failed: 0,
    checks: 2,
    results: [],
    ...(overrides[id] ?? {}),
  }));
}

/** Runs main() without letting its usage/help output pollute the test log. */
async function quietly(run) {
  const { log, error } = console;
  console.log = () => {};
  console.error = () => {};
  try {
    return await run();
  } finally {
    console.log = log;
    console.error = error;
  }
}

test('the scope defaults to backend and unknown scopes are usage errors', async () => {
  assert.deepEqual([...SCOPES], ['backend', 'full']);
  assert.equal(DEFAULT_SCOPE, 'backend');
  assert.equal(parseScope('backend'), 'backend');
  assert.equal(parseScope(' FULL '), 'full');
  for (const value of ['db', 'backends', '', undefined, null]) {
    assert.throws(() => parseScope(value), UsageError);
  }
  // The CLI rejects an unknown or incomplete scope before any tool is probed.
  const base = ['--manifest', 'missing-manifest.json', '--arm', 'B', '--out', join(os.tmpdir(), 'ocf-d2-scope')];
  assert.equal(await quietly(() => main([...base, '--scope', 'db'])), 2);
  assert.equal(await quietly(() => main([...base, '--scope'])), 2);
  assert.equal(await quietly(() => main(['--help'])), 0);
});

test('full scope passes only when every item passed and reported checks', () => {
  const { suite, hidden } = passingResults();
  const passing = fullItems();
  const verdict = fullScopeVerdict(passing);
  assert.equal(verdict.status, 'pass');
  assert.equal(verdict.passed, FULL_SCOPE_ITEMS.length * 2);
  assert.equal(verdict.failed, 0);
  assert.deepEqual(verdict.missing, []);
  assert.deepEqual(verdict.failing, []);
  assert.equal(derivedStatus({ suite, hidden, scope: 'full', full: { scope: 'full', items: passing } }), 'pass');

  // A single failing sub-suite fails the whole scope, whichever one it is.
  for (const id of FULL_SCOPE_ITEMS) {
    const items = fullItems({ [id]: { status: 'fail', passed: 1, failed: 1 } });
    const one = fullScopeVerdict(items);
    assert.equal(one.status, 'fail');
    assert.deepEqual(one.failing, [id]);
    assert.equal(derivedStatus({ suite, hidden, scope: 'full', full: { scope: 'full', items } }), 'fail');
  }

  // Missing items are incompleteness, not a pass.
  const partial = passing.filter((item) => item.id !== 'cms-audit-db');
  assert.equal(fullScopeVerdict(partial).status, 'fail');
  assert.deepEqual(fullScopeVerdict(partial).missing, ['cms-audit-db']);
  const injected = [...passing, { id: 'unexpected-suite', status: 'pass', passed: 1, failed: 0 }];
  assert.equal(fullScopeVerdict(injected).status, 'fail');

  // An item that reported no passing check is not evidence.
  const silent = fullItems({ 'cms-users': { status: 'pass', passed: 0, failed: 0 } });
  assert.equal(fullScopeVerdict(silent).status, 'fail');
  // A failing item that reported no failing check still fails closed.
  const quietFailure = fullItems({ 'cms-workflow': { status: 'fail', passed: 3, failed: 0 } });
  assert.equal(fullScopeVerdict(quietFailure).status, 'fail');

  // A full-scope record without measured items is incomplete, never a pass.
  assert.equal(derivedStatus({ suite, hidden, scope: 'full', full: null }), 'fail');
  assert.equal(derivedStatus({ suite, hidden, scope: 'full', full: { scope: 'full', items: [] } }), 'fail');
  assert.equal(derivedStatus({ suite, hidden, scope: 'full', full: { scope: 'backend', items: passing } }), 'fail');

  // The backend scope keeps its historical meaning.
  assert.equal(derivedStatus({ suite, hidden }), 'pass');
  assert.equal(derivedStatus({ suite, hidden, scope: 'backend' }), 'pass');
  assert.equal(derivedStatus({ suite, hidden, scope: 'unknown' }), 'fail');
});

test('the 71-check suite stays the qualification baseline in both scopes', () => {
  assert.equal(EXPECTED_SUITE_CHECKS, 71);
  const { suite, hidden } = passingResults();
  for (const scope of SCOPES) {
    const full = scope === 'full' ? { scope: 'full', items: fullItems() } : null;
    assert.equal(derivedStatus({ suite, hidden, scope, full }), 'pass');
    assert.equal(derivedStatus({ suite: { ...suite, checks: EXPECTED_SUITE_CHECKS + 1 }, hidden, scope, full }), 'fail');
    assert.equal(derivedStatus({ suite: { ...suite, failed: 1, passed: EXPECTED_SUITE_CHECKS - 1 }, hidden, scope, full }), 'fail');
  }
});

test('the full-scope record stays informal evidence', () => {
  const { suite, hidden } = passingResults();
  const items = fullItems();
  const acceptance = buildAcceptance({
    arm: 'B',
    suite,
    hidden,
    scope: 'full',
    full: { scope: 'full', items },
    formal: true,
    independentReview: 'signed',
  });
  assert.equal(acceptance.status, 'pass');
  assert.equal(acceptance.formal, false);
  assert.equal(acceptance.independentReview, 'not_performed');
  assert.equal(acceptance.scope, 'full');
  assert.deepEqual(acceptance.expectedFullItems, [...FULL_SCOPE_ITEMS]);
  assert.equal(acceptance.totals.passed, EXPECTED_SUITE_CHECKS + hidden.length * 4 + FULL_SCOPE_ITEMS.length * 2);
  assert.equal(acceptance.totals.failed, 0);
  assert.ok(acceptance.limits.some((limit) => /every item must pass/.test(limit)));

  const failing = buildAcceptance({
    suite,
    hidden,
    scope: 'full',
    full: { scope: 'full', items: fullItems({ 'cms-workflow': { status: 'fail', passed: 3, failed: 1 } }) },
  });
  assert.equal(failing.status, 'fail');
  assert.equal(failing.formal, false);
  assert.equal(failing.totals.failed, 1);

  const backend = buildAcceptance({ suite, hidden });
  assert.equal(backend.scope, 'backend');
  assert.equal(backend.full, null);
  assert.equal(backend.status, 'pass');
  assert.equal(backend.formal, false);
});

test('missing tools fail the acceptance closed', () => {
  const complete = Object.fromEntries(REQUIRED_TOOLS.map((name) => [name, { available: true, version: name + ' 1.0' }]));
  assert.deepEqual(missingTools(complete), []);
  assert.doesNotThrow(() => assertRequiredTools(complete, 'full'));
  for (const tool of REQUIRED_TOOLS) {
    const probes = { ...complete, [tool]: { available: false, detail: tool + ' is not installed' } };
    assert.deepEqual(missingTools(probes), [tool]);
    assert.throws(
      () => assertRequiredTools(probes, 'full'),
      (error) => error instanceof RefusalError
        && error.message.includes(tool)
        && error.details.missing.includes(tool),
    );
  }
  assert.deepEqual(missingTools({}), [...REQUIRED_TOOLS]);
  assert.deepEqual(missingTools(null), [...REQUIRED_TOOLS]);
  assert.throws(() => assertRequiredTools({}), /required tools are unavailable/);
});

test('an unavailable toolchain refuses the run instead of skipping items', async (t) => {
  const scratch = await scratchDirectory(t);
  const { manifestPath } = await writeSnapshot(scratch, {
    files: [{ path: 'backend/cmd/server/main.go', data: 'package main\n' }],
  });
  const emptyBin = join(scratch, 'bin');
  await mkdir(emptyBin, { recursive: true });
  const originalPath = process.env.PATH;
  process.env.PATH = emptyBin;
  try {
    const result = await runAcceptance({ manifest: manifestPath, arm: 'B', out: join(scratch, 'evidence'), scope: 'full' });
    assert.equal(result.exitCode, 3);
    assert.equal(result.acceptance.status, 'refused');
    assert.match(result.acceptance.refusal.message, /required tools are unavailable/);
    // node is probed by absolute path, so only the PATH-resolved tools can go missing here.
    assert.ok(result.acceptance.refusal.details.missing.includes('docker'));
    assert.ok(result.acceptance.refusal.details.missing.includes('go'));
    for (const name of result.acceptance.refusal.details.missing) assert.ok(REQUIRED_TOOLS.includes(name));
    assert.equal(result.acceptance.formal, false);
    assert.equal(result.acceptance.independentReview, 'not_performed');
    assert.equal(result.acceptance.scope, 'full');
    assert.equal(result.acceptance.full, null);
  } finally {
    process.env.PATH = originalPath;
  }
});

test('sub-suite reports are normalized without a running server', () => {
  const workflow = normalizeSubSuiteReport({
    status: 'pass',
    passed: 2,
    failed: 0,
    checks: [
      { id: 'W-01', name: 'draft to review', status: 'pass' },
      { id: 'W-02', name: 'rejection keeps the draft', status: 'pass' },
    ],
  });
  assert.equal(workflow.status, 'pass');
  assert.equal(workflow.passed, 2);
  assert.equal(workflow.failed, 0);
  assert.equal(workflow.checks, 2);
  assert.deepEqual(workflow.results.map((entry) => entry.id), ['W-01', 'W-02']);

  const failing = normalizeSubSuiteReport({
    status: 'fail',
    checks: [
      { id: 'W-01', name: 'draft to review', status: 'pass' },
      { id: 'W-02', name: 'rejection keeps the draft', status: 'fail', detail: 'x'.repeat(900) },
    ],
  });
  assert.equal(failing.status, 'fail');
  assert.equal(failing.passed, 1);
  assert.equal(failing.failed, 1);
  assert.equal(failing.results[1].detail.length, 500);

  // cms-users.mjs records expected/actual pairs instead of a status field.
  const users = normalizeSubSuiteReport({
    status: 'pass',
    checks: [
      { id: 'editor-denied', expected: 403, actual: 403, code: 'FORBIDDEN' },
      { id: 'admin-creates', expected: 201, actual: 201 },
    ],
  });
  assert.equal(users.status, 'pass');
  assert.equal(users.passed, 2);
  assert.equal(users.failed, 0);
  assert.equal(users.results[0].status, 'pass');
  assert.equal(users.results[0].expected, 403);

  // Observations without an expectation are recorded but never counted as failures.
  const observations = normalizeSubSuiteReport({
    status: 'pass',
    checks: [
      { id: 'admin-creates', expected: 201, actual: 201 },
      { id: 'competing-disable-0', actual: 200, code: 'LAST_ADMIN_FORBIDDEN' },
      { id: 'competing-disable-1', actual: 409, code: 'LAST_ADMIN_FORBIDDEN' },
    ],
  });
  assert.equal(observations.status, 'pass');
  assert.equal(observations.passed, 1);
  assert.equal(observations.failed, 0);
  assert.equal(observations.unverified, 2);
  assert.equal(observations.checks, 3);
  assert.equal(observations.results[1].status, 'unverified');
  assert.equal(observations.unattributed, false);

  const mismatch = normalizeSubSuiteReport({ status: 'fail', checks: [{ id: 'admin-creates', expected: 201, actual: 409 }] });
  assert.equal(mismatch.status, 'fail');
  assert.equal(mismatch.failed, 1);
  assert.equal(mismatch.results[0].status, 'fail');
  assert.equal(mismatch.unattributed, false);

  // A failing run whose recorded checks all matched failed on an unrecorded assertion.
  const unattributed = normalizeSubSuiteReport({ status: 'fail', reason: 'boom', checks: [{ id: 'a', expected: 200, actual: 200 }] });
  assert.equal(unattributed.failed, 0);
  assert.equal(unattributed.unattributed, true);
  assert.equal(unattributed.reason, 'boom');

  assert.equal(normalizeSubSuiteReport(null), null);
  assert.equal(normalizeSubSuiteReport('nope'), null);
  assert.equal(normalizeSubSuiteReport([]), null);
});

test('a failed frontend build reports its cause, not the stack tail', () => {
  const ansi = String.fromCharCode(27);
  const newline = String.fromCharCode(10);
  const quote = String.fromCharCode(39);
  const output = [
    'vite.config.ts (2:35) ' + ansi + '[33m[UNRESOLVED_IMPORT] ' + ansi + '[0m'
      + 'Could not resolve ' + quote + '@orangecode/orangeview/vite' + quote + ' in vite.config.ts',
    '   ' + ansi + '[38;5;246m│' + ansi + '[0m',
    '   ' + ansi + '[38;5;246m╰' + ansi + '[0m──────────── Module not found',
    '    at ModuleLoader.resolveSync (node:internal/modules/esm/loader:765:52)',
    "  code: 'ERR_MODULE_NOT_FOUND'",
  ].join(newline);
  const detail = describeBuildFailure(output);
  assert.match(detail, /UNRESOLVED_IMPORT/);
  assert.match(detail, /Could not resolve/);
  assert.doesNotMatch(detail, /ModuleLoader.resolveSync/);
  assert.equal(detail.includes(String.fromCharCode(27)), false, 'escape sequences must be stripped');
  assert.ok(detail.length <= 500);
  assert.equal(describeBuildFailure(''), '');
  assert.equal(describeBuildFailure(null), '');
});

test('frontend dependencies outside the frozen workspace are reported, not resolved', () => {
  const workspace = join(os.tmpdir(), 'ocf-independent-x', 'benchmarks', 'apps', 'arm-e');
  const frontendDir = join(workspace, 'frontend');
  const found = escapingFileDependencies({
    dependencies: { '@orangecode/orangeview': 'file:../../../../packages/orangeview', vue: '3.5.42' },
    devDependencies: { vite: '^8.0.0' },
  }, { frontendDir, workspaceRoot: workspace });
  assert.equal(found.length, 1);
  assert.equal(found[0].name, '@orangecode/orangeview');
  assert.equal(found[0].section, 'dependencies');
  assert.equal(found[0].target, join(os.tmpdir(), 'ocf-independent-x', 'packages', 'orangeview'));
  // A file: dependency inside the arm workspace stays inside the frozen snapshot.
  assert.deepEqual(
    escapingFileDependencies({ dependencies: { local: 'file:./local' } }, { frontendDir, workspaceRoot: workspace }),
    [],
  );
  assert.deepEqual(
    escapingFileDependencies({ dependencies: { vue: '3.5.42', zod: 'workspace:*' } }, { frontendDir, workspaceRoot: workspace }),
    [],
  );
  assert.deepEqual(escapingFileDependencies(null, { frontendDir, workspaceRoot: workspace }), []);
});


/** Writes a synthetic unpacked tree: path -> text, creating parents on demand. */
async function writeFileTree(root, files) {
  for (const [path, text] of Object.entries(files)) {
    const target = join(root, path);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, text);
  }
}

test('linked modules are restored at their repository-relative paths', async (t) => {
  if (!gitAvailable) return t.skip('git history is not available in this checkout');
  const scratch = await scratchDirectory(t);
  const frozen = await freezeSnapshot({ outDir: join(scratch, 'snapshot') });
  const unpackedRoot = join(scratch, 'work');
  for (const pkg of frozen.packages) await extractTar(pkg.archiveBuffer, unpackedRoot);
  const { restored } = await restoreLinkedModules({ unpackedRoot, records: frozen.manifest.linkedModules });
  const byRoot = new Map(restored.map((entry) => [entry.root, entry]));
  // arm-e/frontend depends on file:../../../../packages/orangeview, which needs core.
  assert.equal(byRoot.get('packages/orangeview').kind, 'node');
  assert.equal(byRoot.get('packages/orangeview').module, '@orangecode/orangeview');
  assert.equal(byRoot.get('packages/core').module, '@orangecode/core');
  // packages/core loads its validator from contracts/feature.schema.json next to the tree.
  assert.equal(byRoot.get('contracts').kind, 'files');
  assert.equal(byRoot.get('go/orangeserve').kind, 'go');
  assert.ok((await stat(join(unpackedRoot, 'packages/orangeview/src/vite.ts'))).isFile());
  assert.ok((await stat(join(unpackedRoot, 'packages/core/src/generate.ts'))).isFile());
  assert.ok((await stat(join(unpackedRoot, 'contracts/feature.schema.json'))).isFile());
  for (const module of frozen.manifest.linkedModules) {
    assert.match(module.archive.sha256, /^[0-9a-f]{64}$/);
    assert.match(module.archive.path, /^linked-[a-z-]+\.tar$/);
    assert.equal(module.files.every((file) => file.path.startsWith(module.root + '/')), true);
    assert.equal(module.files.every((file) => /^[0-9a-f]{64}$/.test(file.sha256)), true);
    // node_modules, dist, .ocf and coverage never enter a frozen archive.
    const excludedSegments = ['node_modules', 'dist', '.ocf', 'coverage'];
    assert.deepEqual(
      module.files.filter((file) => file.path.split('/').slice(0, -1).some((segment) => excludedSegments.includes(segment))),
      [],
    );
  }
  assert.deepEqual(
    frozen.manifest.linkedModules.map((module) => module.root).sort(),
    ['contracts', 'go/orangeserve', 'packages/core', 'packages/orangeview'],
  );
});

test('a snapshot that lost a linked module is refused', async (t) => {
  const scratch = await scratchDirectory(t);
  const unpackedRoot = join(scratch, 'work');
  await writeFileTree(unpackedRoot, {
    'packages/orangeview/package.json': JSON.stringify({ name: '@orangecode/orangeview' }),
  });
  const records = [
    { module: '@orangecode/orangeview', root: 'packages/orangeview', files: [] },
    { module: '@orangecode/core', root: 'packages/core', files: [] },
  ];
  await assert.rejects(
    () => restoreLinkedModules({ unpackedRoot, records }),
    (error) => error instanceof RefusalError && /did not restore linked module\(s\): packages\/core/.test(error.message),
  );
});

test('a linked module restored under a different identity is refused', async (t) => {
  const scratch = await scratchDirectory(t);
  const unpackedRoot = join(scratch, 'work');
  await writeFileTree(unpackedRoot, {
    'packages/core/package.json': JSON.stringify({ name: '@orangecode/orangeview' }),
  });
  await assert.rejects(
    () => restoreLinkedModules({
      unpackedRoot,
      records: [{ module: '@orangecode/core', root: 'packages/core', files: [] }],
    }),
    /identifies as @orangecode\/orangeview but the manifest records @orangecode\/core/,
  );
  assert.deepEqual(await readLinkedModuleIdentity(join(scratch, 'missing')), { kind: 'files', name: null });
});

test('a frontend file: dependency is covered only by a frozen linked module', async (t) => {
  const scratch = await scratchDirectory(t);
  const unpackedRoot = join(scratch, 'work');
  const workspaceRoot = join(unpackedRoot, 'benchmarks', 'apps', 'arm-e');
  const frontendDir = join(workspaceRoot, 'frontend');
  await mkdir(frontendDir, { recursive: true });
  const packageJson = {
    dependencies: { '@orangecode/orangeview': 'file:../../../../packages/orangeview', vue: '3.5.42' },
  };
  const records = [{ module: '@orangecode/orangeview', root: 'packages/orangeview', files: [] }];
  assert.deepEqual(
    uncoveredFileDependencies(packageJson, { frontendDir, workspaceRoot, unpackedRoot, records }),
    [],
  );
  const uncovered = uncoveredFileDependencies(packageJson, { frontendDir, workspaceRoot, unpackedRoot, records: [] });
  assert.equal(uncovered.length, 1);
  assert.equal(uncovered[0].name, '@orangecode/orangeview');
  assert.equal(uncovered[0].resolved, 'packages/orangeview');
  // a target inside the arm itself travels with the arm archive
  assert.deepEqual(
    uncoveredFileDependencies(
      { dependencies: { local: 'file:./local' } },
      { frontendDir, workspaceRoot, unpackedRoot, records },
    ),
    [],
  );
});

test('frozen workspace packages reuse the host dependency cache', async (t) => {
  const scratch = await scratchDirectory(t);
  const unpackedRoot = join(scratch, 'work');
  const repositoryRoot = join(scratch, 'host');
  await writeFileTree(unpackedRoot, {
    'packages/core/package.json': JSON.stringify({ name: '@orangecode/core', dependencies: { ajv: '8.20.0' } }),
    'packages/orangeview/package.json': JSON.stringify({
      name: '@orangecode/orangeview',
      dependencies: { '@orangecode/core': 'workspace:*', zod: '4.6.7' },
    }),
    'go/orangeserve/go.mod': 'module example.com/orangecode/orangeserve\n\ngo 1.27.5\n',
    'benchmarks/apps/arm-e/frontend/package.json': JSON.stringify({ name: 'arm-e-view' }),
  });
  await writeFileTree(repositoryRoot, {
    'packages/core/node_modules/ajv/index.js': 'export {};\n',
    'packages/orangeview/node_modules/zod/index.js': 'export {};\n',
  });
  await mkdir(join(repositoryRoot, 'packages/orangeview/node_modules/@orangecode'), { recursive: true });
  await symlink(
    join(repositoryRoot, 'packages/core'),
    join(repositoryRoot, 'packages/orangeview/node_modules/@orangecode/core'),
    'dir',
  );
  const records = [
    { module: '@orangecode/core', root: 'packages/core', files: [] },
    { module: '@orangecode/orangeview', root: 'packages/orangeview', files: [] },
    { module: 'example.com/orangecode/orangeserve', root: 'go/orangeserve', files: [] },
  ];
  const result = await linkLinkedModuleDependencies({ repositoryRoot, unpackedRoot, records });
  // a Go module has no node_modules and must never be linked into one
  assert.deepEqual(result.modules.map((entry) => entry.module), ['@orangecode/core', '@orangecode/orangeview']);
  assert.deepEqual(result.modules[1].workspaceLinks, ['@orangecode/core']);
  assert.deepEqual(result.modules[1].missing, []);
  // the workspace sibling resolves to the frozen copy, never to the host checkout
  assert.equal(
    await realpath(join(unpackedRoot, 'packages/orangeview/node_modules/@orangecode/core')),
    await realpath(join(unpackedRoot, 'packages/core')),
  );
  assert.ok((await stat(join(unpackedRoot, 'packages/orangeview/node_modules/zod/index.js'))).isFile());
  assert.ok((await stat(join(unpackedRoot, 'packages/core/node_modules/ajv/index.js'))).isFile());
  // linking twice stays idempotent
  await linkLinkedModuleDependencies({ repositoryRoot, unpackedRoot, records });
  // the arm frontend receives the frozen workspace packages as well
  const frontend = await linkFrozenWorkspacePackages({
    dependenciesRoot: join(unpackedRoot, 'benchmarks/apps/arm-e/frontend/node_modules'),
    unpackedRoot,
    records,
  });
  assert.deepEqual(frontend.linked.map((entry) => entry.name), ['@orangecode/core', '@orangecode/orangeview']);
  assert.equal(
    await realpath(join(unpackedRoot, 'benchmarks/apps/arm-e/frontend/node_modules/@orangecode/orangeview')),
    await realpath(join(unpackedRoot, 'packages/orangeview')),
  );
  // a workspace: dependency without a frozen sibling fails closed
  await assert.rejects(
    () => linkLinkedModuleDependencies({ repositoryRoot, unpackedRoot, records: [records[1]] }),
    /does not freeze the workspace dependencies of @orangecode\/orangeview -> @orangecode\/core/,
  );
});
