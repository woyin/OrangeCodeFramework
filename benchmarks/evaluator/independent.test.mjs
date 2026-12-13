// Tests for the D2 independent acceptance toolchain. No docker, no network, no server.
//
// Covered properties:
//   1. the frozen manifest is deterministic and free of timestamps or host details;
//   2. tampering with a file, an archive or the manifest fails closed;
//   3. a workspace that resolves inside the repository is refused;
//   4. hidden acceptance fixtures inside the workspace are refused;
//   5. an acceptance record can never claim a formal review.

import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import { join } from 'node:path';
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
  EXPECTED_SUITE_CHECKS,
  HIDDEN_TASKS,
  assertNoHiddenFixtures,
  assertOutsideRepository,
  buildAcceptance,
  derivedStatus,
  findHiddenFixtures,
  runAcceptance,
  summarizeChecks,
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
