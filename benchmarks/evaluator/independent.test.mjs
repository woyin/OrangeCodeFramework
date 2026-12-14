// Tests for the D2 independent acceptance toolchain. No docker, no network, no server.
//
// Covered properties:
//   1. the frozen manifest is deterministic and free of timestamps or host details;
//   2. tampering with a file, an archive or the manifest fails closed;
//   3. a workspace that resolves inside the repository is refused;
//   4. hidden acceptance fixtures inside the workspace are refused;
//   5. an acceptance record can never claim a formal review;
//   6. --scope backend|full|browser parses strictly and never degrades silently;
//   7. a full-scope record passes only when every item passed and reported checks;
//   8. a missing docker/go/node toolchain is refused instead of skipped;
//   9. sub-suite reports (with and without a status field) are normalized for the record;
//  10. linked modules are restored at their repository-relative paths, so the arm's
//      file:../../../../packages/<name> and workspace:* dependencies resolve, and a
//      snapshot that lost one of them fails closed;
//  11. the host dependency cache is reused, never downloaded, for the frozen packages;
//  12. the browser scope parses, aggregates its flows strictly, mirrors the frozen browser
//      scripts' labels and selectors, and refuses a missing playwright/chromium instead of
//      skipping flows. No test in this file launches a browser;
//  13. the manifest records dependency provenance (root lockfile hash, pinned package
//      manager, digest of every frozen linked module's dependency declarations) without
//      freezing node_modules;
//  14. the runner verifies that provenance after unpacking and fails closed on a drifted
//      host lockfile, a changed declaration or a missing node_modules tree;
//  15. a snapshot frozen before provenance existed still verifies and is recorded as
//      "not_recorded", never as a verified dependency set;
//  16. verify checks a frozen package offline (self hash, archive sha256 and bytes, path
//      escapes, dependency provenance) with exit codes 0/2/3, writes nothing, and reports
//      a snapshot frozen before provenance as "not_recorded";
//  17. verify refuses a tampered archive, a tampered self hash, a wrong archive byte
//      length, an archive name or entry that escapes its root, and lists every reason;
//  18. the run subcommand stays the default and keeps its own flag parsing.

import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';

import {
  REPOSITORY_ROOT,
  RefusalError,
  UsageError,
  contentDigest,
  createDependencyProvenance,
  createManifest,
  createTar,
  dependencyDeclarationSummary,
  describePackageManager,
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
  A11Y_AXE_FAILING_IMPACTS,
  A11Y_AXE_MODULE,
  A11Y_AXE_RECORDED_IMPACTS,
  A11Y_BASE_CHECKS,
  A11Y_FORM_PAGES,
  A11Y_KIND,
  A11Y_LIMITATIONS,
  A11Y_MOBILE_VIEWPORT,
  A11Y_PAGES,
  A11Y_REQUIREMENT,
  A11Y_UNCOVERED,
  BACKEND_BUILD_ARGUMENTS,
  BROWSER_FLOWS,
  BROWSER_PROFILES,
  DEPENDENCY_PROVENANCE_MISMATCH,
  DEPENDENCY_PROVENANCE_UNRECORDED,
  DEPENDENCY_PROVENANCE_VERIFIED,
  DIST_CHECK_IDS,
  FRONTEND_DEPENDENCY_SECTIONS,
  BROWSER_REQUIRED_TOOLS,
  BROWSER_SCOPE,
  BROWSER_SEMANTICS_FILES,
  DEFAULT_SCOPE,
  EXPECTED_SUITE_CHECKS,
  FULL_SCOPE_ITEMS,
  HIDDEN_TASKS,
  PLAYWRIGHT_MODULES,
  PRODUCTION_CHECK_IDS,
  REQUIRED_TOOLS,
  SCOPES,
  a11yExpectedChecks,
  a11yFailedChecks,
  a11yPageChecks,
  a11yResult,
  a11ySubmitControl,
  a11yVerdict,
  assertNoHiddenFixtures,
  assertOutsideRepository,
  assertRequiredTools,
  browserProfile,
  browserVerdict,
  buildA11yRecord,
  buildAcceptance,
  buildBrowserRecord,
  buildProductionRecord,
  derivedStatus,
  describeBuildFailure,
  distFindings,
  escapingFileDependencies,
  evaluateAxeViolations,
  findHiddenFixtures,
  linkFrozenWorkspacePackages,
  linkLinkedModuleDependencies,
  fullScopeVerdict,
  hashedAssetName,
  hostedDependencyNames,
  isAxeVersion,
  main,
  missingTools,
  normalizeA11yChecks,
  normalizeBrowserFlows,
  normalizeSubSuiteReport,
  parseAriaSnapshotRoot,
  parseScope,
  probeAxeTooling,
  probeBrowserTooling,
  productionVerdict,
  requiredTools,
  readDistDirectory,
  readLinkedModuleIdentity,
  restoreLinkedModules,
  runA11yChecks,
  runAcceptance,
  runProductionChecks,
  summarizeAxeViolations,
  summarizeChecks,
  trimpathFindings,
  uncoveredFileDependencies,
  VERIFICATION_KIND,
  VERIFICATION_SCHEMA_VERSION,
  verifyDependencyProvenance,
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

/** One passing production check per requirement, with optional per-check overrides. */
function productionResults(overrides = {}) {
  return PRODUCTION_CHECK_IDS.map((id) => ({
    id,
    name: id,
    status: 'pass',
    ...(overrides[id] ?? {}),
  }));
}

/** Builds the production section a passing full-scope record needs. */
function productionSection(overrides = {}) {
  return buildProductionRecord({ results: productionResults(overrides) });
}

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

/** One passing browser flow per required flow, with optional per-flow overrides. */
function browserFlows(overrides = {}) {
  return BROWSER_FLOWS.map((id) => ({
    id,
    name: id,
    status: 'pass',
    durationMs: 1,
    detail: id + ' observed',
    ...(overrides[id] ?? {}),
  }));
}

const AXE_VERSION = '4.14.1';

/** One passing a11y check per expected page/check pair, with optional overrides. */
function a11yChecks(overrides = {}) {
  return a11yExpectedChecks().map(({ page, id }) => ({ page, id, status: 'pass', ...(overrides[page + '/' + id] ?? {}) }));
}

/** One clean per-page axe summary per key page, with optional overrides. */
function a11yAxePages(overrides = {}) {
  return A11Y_PAGES.map((page) => ({
    page,
    passed: true,
    seriousCritical: 0,
    nodes: 0,
    counts: { critical: 0, serious: 0, moderate: 0, minor: 0, unknown: 0 },
    failing: [],
    recorded: [],
    ...(overrides[page] ?? {}),
  }));
}

/** Builds the partial a11y section a passing browser run records. */
function a11ySection(overrides = {}) {
  return buildA11yRecord({
    checks: a11yChecks(overrides),
    axeVersion: AXE_VERSION,
    axePages: a11yAxePages(),
  });
}

/** Builds the scope-specific evidence a passing record needs for one scope. */
function scopeEvidence(scope) {
  if (scope === 'backend') return { full: null, browser: null, a11y: null, production: null };
  if (scope === 'full') {
    return { full: { scope: 'full', items: fullItems() }, browser: null, a11y: null, production: productionSection() };
  }
  return {
    full: { scope: BROWSER_SCOPE, items: fullItems() },
    browser: buildBrowserRecord({ flows: browserFlows() }),
    a11y: a11ySection(),
    production: productionSection(),
  };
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
  assert.deepEqual([...SCOPES], ['backend', 'full', 'browser']);
  assert.equal(DEFAULT_SCOPE, 'backend');
  assert.equal(BROWSER_SCOPE, 'browser');
  assert.equal(parseScope('backend'), 'backend');
  assert.equal(parseScope(' FULL '), 'full');
  assert.equal(parseScope('Browser'), 'browser');
  assert.equal(parseScope(' browser '), 'browser');
  for (const value of ['db', 'backends', 'browsers', '', undefined, null]) {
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
  const production = productionSection();
  const verdict = fullScopeVerdict(passing);
  assert.equal(verdict.status, 'pass');
  assert.equal(verdict.passed, FULL_SCOPE_ITEMS.length * 2);
  assert.equal(verdict.failed, 0);
  assert.deepEqual(verdict.missing, []);
  assert.deepEqual(verdict.failing, []);
  assert.equal(derivedStatus({ suite, hidden, scope: 'full', full: { scope: 'full', items: passing }, production }), 'pass');

  // A single failing sub-suite fails the whole scope, whichever one it is.
  for (const id of FULL_SCOPE_ITEMS) {
    const items = fullItems({ [id]: { status: 'fail', passed: 1, failed: 1 } });
    const one = fullScopeVerdict(items);
    assert.equal(one.status, 'fail');
    assert.deepEqual(one.failing, [id]);
    assert.equal(derivedStatus({ suite, hidden, scope: 'full', full: { scope: 'full', items }, production }), 'fail');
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
  assert.equal(derivedStatus({ suite, hidden, scope: 'full', full: null, production }), 'fail');
  assert.equal(derivedStatus({ suite, hidden, scope: 'full', full: { scope: 'full', items: [] }, production }), 'fail');
  assert.equal(derivedStatus({ suite, hidden, scope: 'full', full: { scope: 'backend', items: passing }, production }), 'fail');

  // The production evidence is mandatory too: a record without it is incomplete, and a
  // record with one failing production check fails the whole scope.
  const measured = { scope: 'full', items: passing };
  assert.equal(derivedStatus({ suite, hidden, scope: 'full', full: measured }), 'fail');
  assert.equal(derivedStatus({ suite, hidden, scope: 'full', full: measured, production: null }), 'fail');
  assert.equal(
    derivedStatus({
      suite,
      hidden,
      scope: 'full',
      full: measured,
      production: productionSection({ 'restart-article-persisted': { status: 'fail', detail: 'version changed' } }),
    }),
    'fail',
  );
  assert.equal(
    derivedStatus({ suite, hidden, scope: 'full', full: measured, production: buildProductionRecord({ results: [] }) }),
    'fail',
  );

  // The backend scope keeps its historical meaning.
  assert.equal(derivedStatus({ suite, hidden }), 'pass');
  assert.equal(derivedStatus({ suite, hidden, scope: 'backend' }), 'pass');
  assert.equal(derivedStatus({ suite, hidden, scope: 'unknown' }), 'fail');
});

test('the 71-check suite stays the qualification baseline in both scopes', () => {
  assert.equal(EXPECTED_SUITE_CHECKS, 71);
  const { suite, hidden } = passingResults();
  for (const scope of SCOPES) {
    const { full, browser, a11y, production } = scopeEvidence(scope);
    assert.equal(derivedStatus({ suite, hidden, scope, full, browser, a11y, production }), 'pass');
    const drift = { ...suite, checks: EXPECTED_SUITE_CHECKS + 1 };
    assert.equal(derivedStatus({ suite: drift, hidden, scope, full, browser, a11y, production }), 'fail');
    const failing = { ...suite, failed: 1, passed: EXPECTED_SUITE_CHECKS - 1 };
    assert.equal(derivedStatus({ suite: failing, hidden, scope, full, browser, a11y, production }), 'fail');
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
    production: productionSection(),
    formal: true,
    independentReview: 'signed',
  });
  assert.equal(acceptance.status, 'pass');
  assert.equal(acceptance.formal, false);
  assert.equal(acceptance.independentReview, 'not_performed');
  assert.equal(acceptance.scope, 'full');
  assert.deepEqual(acceptance.expectedFullItems, [...FULL_SCOPE_ITEMS]);
  assert.deepEqual(acceptance.expectedProductionChecks, [...PRODUCTION_CHECK_IDS]);
  assert.equal(acceptance.production.status, 'pass');
  assert.equal(
    acceptance.totals.passed,
    EXPECTED_SUITE_CHECKS + hidden.length * 4 + FULL_SCOPE_ITEMS.length * 2 + PRODUCTION_CHECK_IDS.length,
  );
  assert.equal(acceptance.totals.failed, 0);
  assert.ok(acceptance.limits.some((limit) => /every item must pass/.test(limit)));
  assert.ok(acceptance.limits.some((limit) => /-trimpath/.test(limit)));

  const failing = buildAcceptance({
    suite,
    hidden,
    scope: 'full',
    full: { scope: 'full', items: fullItems({ 'cms-workflow': { status: 'fail', passed: 3, failed: 1 } }) },
    production: productionSection(),
  });
  assert.equal(failing.status, 'fail');
  assert.equal(failing.formal, false);
  assert.equal(failing.totals.failed, 1);

  const backend = buildAcceptance({ suite, hidden });
  assert.equal(backend.scope, 'backend');
  assert.equal(backend.full, null);
  assert.equal(backend.production, null);
  assert.deepEqual(backend.expectedProductionChecks, []);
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

// ------------------------------------------------------------ browser scope ----

/** docker/go/node probes that are available, so only the browser half can go missing. */
function toolProbes() {
  return Object.fromEntries(REQUIRED_TOOLS.map((name) => [name, { available: true, version: name + ' 1.0' }]));
}

test('the browser scope requires playwright and chromium and never for other scopes', () => {
  assert.deepEqual([...BROWSER_REQUIRED_TOOLS], ['playwright', 'chromium']);
  assert.deepEqual(requiredTools('backend'), [...REQUIRED_TOOLS]);
  assert.deepEqual(requiredTools('full'), [...REQUIRED_TOOLS]);
  assert.deepEqual(requiredTools('browser'), [...REQUIRED_TOOLS, ...BROWSER_REQUIRED_TOOLS]);
  assert.deepEqual(missingTools(null, requiredTools('browser')), [...REQUIRED_TOOLS, ...BROWSER_REQUIRED_TOOLS]);

  const complete = Object.fromEntries(
    requiredTools('browser').map((name) => [name, { available: true, version: name + ' 1.0' }]),
  );
  assert.deepEqual(missingTools(complete, requiredTools('browser')), []);
  assert.doesNotThrow(() => assertRequiredTools(complete, 'browser'));

  // A toolchain missing either half refuses the scope instead of running fewer flows.
  for (const tool of BROWSER_REQUIRED_TOOLS) {
    const probes = { ...complete, [tool]: { available: false, detail: tool + ' is unavailable' } };
    assert.deepEqual(missingTools(probes, requiredTools('browser')), [tool]);
    assert.throws(
      () => assertRequiredTools(probes, 'browser'),
      (error) => error instanceof RefusalError
        && /required tools are unavailable for the browser scope/.test(error.message)
        && error.details.missing.includes(tool)
        && error.details.scope === 'browser'
        && error.details.probes[tool] === tool + ' is unavailable',
    );
  }
  // The backend and full scopes never look at the browser toolchain.
  const withoutBrowser = { ...toolProbes() };
  assert.deepEqual(missingTools(withoutBrowser, requiredTools('full')), []);
  assert.doesNotThrow(() => assertRequiredTools(withoutBrowser, 'full'));
});

test('a missing playwright module or chromium executable fails closed', async () => {
  const nothing = await probeBrowserTooling({ resolveModule: () => null });
  assert.equal(nothing.playwright.available, false);
  assert.equal(nothing.chromium.available, false);
  assert.equal(nothing.driver, null);
  assert.match(nothing.playwright.detail, /not installed/);
  assert.match(nothing.chromium.detail, /not available/);

  // A resolvable module that cannot be imported is reported, never skipped.
  const broken = await probeBrowserTooling({
    resolveModule: () => ({ name: 'playwright', path: join(os.tmpdir(), 'playwright-broken', 'index.js') }),
    load: async () => {
      throw new Error('MODULE_NOT_FOUND');
    },
  });
  assert.equal(broken.playwright.available, false);
  assert.match(broken.playwright.detail, /cannot be imported: MODULE_NOT_FOUND/);

  // A module without a chromium driver is not a browser toolchain.
  const empty = await probeBrowserTooling({
    resolveModule: () => ({ name: 'playwright', path: join(os.tmpdir(), 'ocf-probe', 'index.js') }),
    load: async () => ({}),
  });
  assert.equal(empty.playwright.available, false);
  assert.match(empty.playwright.detail, /exports no chromium driver/);

  // A registered executable that is not on disk is a missing chromium.
  const driver = { launch: async () => {}, executablePath: () => join(os.tmpdir(), 'no-chromium', 'chrome') };
  const missing = await probeBrowserTooling({
    resolveModule: () => ({ name: 'playwright-core', path: join(os.tmpdir(), 'ocf-probe', 'index.js') }),
    load: async () => ({ chromium: driver }),
    executableExists: async () => false,
  });
  assert.equal(missing.playwright.available, true);
  assert.equal(missing.chromium.available, false);
  assert.equal(missing.driver, driver);
  assert.match(missing.chromium.detail, /chromium executable is missing/);
  // A probe of that shape refuses the browser scope, so no flow can be skipped.
  assert.throws(
    () => assertRequiredTools({ ...toolProbes(), playwright: missing.playwright, chromium: missing.chromium }, 'browser'),
    (error) => error instanceof RefusalError && /browser scope: chromium/.test(error.message),
  );

  // An unknown executable path is a missing chromium as well.
  const unknown = await probeBrowserTooling({
    resolveModule: () => ({ name: 'playwright-core', path: join(os.tmpdir(), 'ocf-probe', 'index.js') }),
    load: async () => ({
      chromium: {
        launch: async () => {},
        executablePath: () => {
          throw new Error('no registry entry');
        },
      },
    }),
  });
  assert.equal(unknown.chromium.available, false);
  assert.match(unknown.chromium.detail, /no executable path: no registry entry/);

  // The available half reports the module and the executable it would launch.
  const present = await probeBrowserTooling({
    resolveModule: () => ({ name: 'playwright-core', path: join(os.tmpdir(), 'ocf-probe', 'index.js') }),
    load: async () => ({ chromium: { launch: async () => {}, executablePath: () => join(os.tmpdir(), 'chrome') } }),
    executableExists: async () => true,
  });
  assert.equal(present.playwright.available, true);
  assert.equal(present.chromium.available, true);
  assert.equal(present.chromium.executablePath, join(os.tmpdir(), 'chrome'));
  assert.equal(present.version, null, 'a synthetic module has no package.json to version');
  assert.doesNotThrow(() => assertRequiredTools({
    ...toolProbes(),
    playwright: present.playwright,
    chromium: present.chromium,
  }, 'browser'));
});

test('the browser record strips the live driver and keeps its flows', () => {
  const tooling = {
    module: 'playwright-core',
    version: '1.2.3',
    playwright: { available: true },
    chromium: { available: true, executablePath: '/opt/chromium' },
    executablePath: '/opt/chromium',
    driver: { launch() {} },
  };
  const record = buildBrowserRecord({
    flows: browserFlows(),
    tooling,
    frontend: { origin: 'http://127.0.0.1:1', port: 1 },
    semantics: [{ path: BROWSER_SEMANTICS_FILES[0], sha256: 'a'.repeat(64) }],
    evidence: ['browser-login.png', 'browser-login.png', 'browser.json'],
    pageErrors: ['boom'],
    durationMs: 42,
  });
  assert.equal(record.status, 'pass');
  assert.equal(record.kind, 'ocf-cms-browser-acceptance');
  assert.deepEqual(record.expectedFlows, [...BROWSER_FLOWS]);
  assert.equal(record.tooling.driver, undefined);
  assert.equal(record.tooling.playwright.version, '1.2.3');
  assert.equal(record.tooling.chromium.executablePath, '/opt/chromium');
  // Evidence is de-duplicated so the record names each artifact once.
  assert.deepEqual(record.evidence, ['browser-login.png', 'browser.json']);
  assert.deepEqual(record.pageErrors, ['boom']);
  assert.equal(record.durationMs, 42);
  assert.equal(buildBrowserRecord({}).status, 'fail');
  assert.equal(buildBrowserRecord({ flows: browserFlows(), tooling: null }).tooling, null);
});

test('browser flows aggregate strictly', () => {
  assert.deepEqual([...BROWSER_FLOWS], ['login', 'dashboard', 'editor', 'articles', 'categories', 'users', 'audit']);
  const all = browserVerdict(browserFlows());
  assert.equal(all.status, 'pass');
  assert.equal(all.passed, BROWSER_FLOWS.length);
  assert.equal(all.failed, 0);
  assert.equal(all.checks, BROWSER_FLOWS.length);
  assert.deepEqual(all.missing, []);
  assert.deepEqual(all.unknown, []);
  assert.deepEqual(all.failing, []);

  // One failing flow fails the section, whichever one it is.
  for (const id of BROWSER_FLOWS) {
    const verdict = browserVerdict(browserFlows({ [id]: { status: 'fail', detail: 'x'.repeat(900) } }));
    assert.equal(verdict.status, 'fail');
    assert.deepEqual(verdict.failing, [id]);
    assert.equal(verdict.passed, BROWSER_FLOWS.length - 1);
    assert.equal(verdict.failed, 1);
  }

  // A missing flow is incompleteness, not a pass.
  const partial = browserFlows().filter((flow) => flow.id !== 'audit');
  assert.equal(browserVerdict(partial).status, 'fail');
  assert.deepEqual(browserVerdict(partial).missing, ['audit']);

  // An unknown flow id fails closed instead of padding the count.
  const injected = [...browserFlows(), { id: 'a11y', status: 'pass' }];
  assert.equal(browserVerdict(injected).status, 'fail');
  assert.deepEqual(browserVerdict(injected).unknown, ['a11y']);

  // No flows at all is not evidence.
  assert.equal(browserVerdict([]).status, 'fail');
  assert.equal(browserVerdict(null).status, 'fail');
  assert.deepEqual(normalizeBrowserFlows(null), []);
  assert.deepEqual(normalizeBrowserFlows([{}]), []);

  // A duplicate id keeps the failing observation and never inflates the count.
  const duplicated = [...browserFlows(), { id: 'login', status: 'fail', detail: 'second attempt failed' }];
  const repeated = browserVerdict(duplicated);
  assert.equal(repeated.status, 'fail');
  assert.deepEqual(repeated.failing, ['login']);
  assert.equal(repeated.checks, BROWSER_FLOWS.length);

  // Flows are recorded in the declared order, not in arrival order.
  assert.deepEqual(normalizeBrowserFlows([...browserFlows()].reverse()).map((flow) => flow.id), [...BROWSER_FLOWS]);
  // A failing flow always carries a reason, and long reasons are truncated.
  const truncated = buildBrowserRecord({ flows: browserFlows({ editor: { status: 'fail', detail: 'y'.repeat(900) } }) });
  const editor = truncated.flows.find((flow) => flow.id === 'editor');
  assert.equal(editor.detail.length, 500);
  const silent = buildBrowserRecord({ flows: browserFlows({ users: { status: 'fail', detail: '' } }) });
  assert.match(silent.flows.find((flow) => flow.id === 'users').detail, /did not pass/);
});

test('a browser-scope record passes only when every flow passed', () => {
  const { suite, hidden } = passingResults();
  const full = { scope: BROWSER_SCOPE, items: fullItems() };
  const browser = buildBrowserRecord({ flows: browserFlows() });
  const a11y = a11ySection();
  const production = productionSection();
  const acceptance = buildAcceptance({
    arm: 'E',
    suite,
    hidden,
    scope: BROWSER_SCOPE,
    full,
    browser,
    a11y,
    production,
    formal: true,
    independentReview: 'signed',
  });
  assert.equal(acceptance.status, 'pass');
  assert.equal(acceptance.formal, false);
  assert.equal(acceptance.independentReview, 'not_performed');
  assert.equal(acceptance.scope, BROWSER_SCOPE);
  assert.deepEqual(acceptance.expectedBrowserFlows, [...BROWSER_FLOWS]);
  assert.deepEqual(acceptance.expectedFullItems, [...FULL_SCOPE_ITEMS]);
  assert.deepEqual(acceptance.expectedProductionChecks, [...PRODUCTION_CHECK_IDS]);
  assert.equal(acceptance.browser.status, 'pass');
  assert.equal(acceptance.browser.failed, 0);
  assert.equal(acceptance.production.status, 'pass');
  assert.equal(acceptance.a11y.status, 'pass');
  assert.equal(acceptance.a11y.partial, true);
  assert.equal(acceptance.a11y.axes, AXE_VERSION);
  assert.equal(acceptance.a11y.axe.version, AXE_VERSION);
  assert.equal(acceptance.a11y.checks.length, a11yExpectedChecks().length);
  assert.deepEqual(acceptance.expectedA11yChecks, a11yExpectedChecks().map((entry) => entry.key));
  assert.equal(
    acceptance.totals.passed,
    EXPECTED_SUITE_CHECKS + hidden.length * 4 + FULL_SCOPE_ITEMS.length * 2 + BROWSER_FLOWS.length
      + PRODUCTION_CHECK_IDS.length + a11yExpectedChecks().length,
  );
  assert.equal(acceptance.totals.failed, 0);
  assert.ok(acceptance.limits.some((limit) => /Playwright Chromium/.test(limit)));
  assert.ok(acceptance.limits.some((limit) => /every item must pass/.test(limit)));
  // The backend scope keeps its historical shape: no browser expectations, no browser record.
  const backend = buildAcceptance({ suite, hidden });
  assert.deepEqual(backend.expectedBrowserFlows, []);
  assert.deepEqual(backend.expectedA11yChecks, []);
  assert.equal(backend.browser, null);
  assert.equal(backend.a11y, null);

  // A failing browser flow fails the acceptance and stays in the browser section.
  const failingFlows = browserFlows({ audit: { status: 'fail', detail: 'the audit page does not list category.create' } });
  const failed = buildAcceptance({
    suite,
    hidden,
    scope: BROWSER_SCOPE,
    full,
    browser: buildBrowserRecord({ flows: failingFlows }),
    a11y,
    production,
  });
  assert.equal(failed.status, 'fail');
  assert.equal(failed.formal, false);
  assert.equal(failed.browser.status, 'fail');
  assert.deepEqual(failed.browser.failing, ['audit']);
  assert.match(failed.browser.flows.find((flow) => flow.id === 'audit').detail, /category\.create/);
  assert.equal(failed.totals.failed, 1);
  assert.equal(failed.totals.passed, acceptance.totals.passed - 1);

  // Every supporting part is mandatory for a pass.
  assert.equal(derivedStatus({ suite, hidden, scope: BROWSER_SCOPE, full, browser: null, a11y, production }), 'fail');
  assert.equal(derivedStatus({ suite, hidden, scope: BROWSER_SCOPE, full: null, browser, a11y, production }), 'fail');
  assert.equal(derivedStatus({ suite, hidden, scope: BROWSER_SCOPE, full: { scope: 'full', items: fullItems() }, browser, a11y, production }), 'fail');
  assert.equal(derivedStatus({ suite, hidden, scope: BROWSER_SCOPE, full, browser, a11y, production: null }), 'fail');
  const oneItemFailing = fullItems({ 'cms-users': { status: 'fail', passed: 1, failed: 1 } });
  assert.equal(
    derivedStatus({ suite, hidden, scope: BROWSER_SCOPE, full: { scope: BROWSER_SCOPE, items: oneItemFailing }, browser, a11y, production }),
    'fail',
  );
  const incompleteItems = fullItems().filter((item) => item.id !== 'frontend-build');
  assert.equal(
    derivedStatus({ suite, hidden, scope: BROWSER_SCOPE, full: { scope: BROWSER_SCOPE, items: incompleteItems }, browser, a11y, production }),
    'fail',
  );
  assert.equal(derivedStatus({ suite, hidden, scope: BROWSER_SCOPE, full, browser: { ...browser, status: 'fail' }, a11y, production }), 'fail');
  assert.equal(derivedStatus({ suite, hidden, scope: BROWSER_SCOPE, full, browser: { ...browser, failed: 1 }, a11y, production }), 'fail');
  // A hand-written browser section cannot claim a pass without its flows.
  const claimed = { status: 'pass', passed: BROWSER_FLOWS.length, failed: 0, checks: BROWSER_FLOWS.length, flows: [] };
  assert.equal(buildAcceptance({ suite, hidden, scope: BROWSER_SCOPE, full, browser: claimed, a11y, production }).status, 'fail');
});

// ------------------------------------------------------------------- a11y ----

test('the a11y sweep is partial, covers every key page and aggregates strictly', () => {
  assert.deepEqual([...A11Y_PAGES], ['login', 'dashboard', 'editor', 'categories', 'users', 'audit']);
  assert.deepEqual([...A11Y_FORM_PAGES], ['login', 'editor', 'categories', 'users']);
  assert.equal(A11Y_REQUIREMENT, 'CMS-13');
  assert.equal(A11Y_AXE_MODULE, '@axe-core/playwright');
  assert.deepEqual([...A11Y_AXE_FAILING_IMPACTS], ['serious', 'critical']);
  assert.deepEqual([...A11Y_AXE_RECORDED_IMPACTS], ['minor', 'moderate']);
  assert.equal(isAxeVersion('4.14.1'), true);
  assert.equal(isAxeVersion('not_installed'), false);
  assert.equal(isAxeVersion(''), false);
  assert.equal(isAxeVersion(null), false);
  assert.equal(A11Y_KIND, 'ocf-cms-a11y-partial');
  assert.deepEqual({ ...A11Y_MOBILE_VIEWPORT }, { width: 390, height: 844 });

  const expected = a11yExpectedChecks();
  assert.equal(expected.length, A11Y_PAGES.length * A11Y_BASE_CHECKS.length + A11Y_FORM_PAGES.length);
  for (const page of A11Y_PAGES) {
    const ids = a11yPageChecks(page);
    for (const id of ['accessible-name', 'focus-order', 'no-horizontal-overflow', 'axe-scan']) assert.ok(ids.includes(id), page + ' ' + id);
    // Only a page with a submit control can measure focus recovery.
    assert.equal(ids.includes('focus-after-submit'), A11Y_FORM_PAGES.includes(page), page);
  }
  assert.deepEqual(a11yPageChecks('unknown-page'), []);

  const verdict = a11yVerdict(a11yChecks());
  assert.equal(verdict.status, 'pass');
  assert.equal(verdict.total, expected.length);
  assert.equal(verdict.passed, expected.length);
  assert.equal(verdict.failed, 0);
  assert.deepEqual(verdict.missing, []);
  assert.deepEqual(verdict.unknown, []);
  assert.deepEqual(verdict.failing, []);

  // One failing check fails the sweep, whichever page/check pair it is.
  for (const pair of expected) {
    const one = a11yVerdict(a11yChecks({ [pair.key]: { status: 'fail', detail: 'measured failure' } }));
    assert.equal(one.status, 'fail');
    assert.deepEqual(one.failing, [pair.key]);
    assert.equal(one.passed, expected.length - 1);
    assert.equal(one.failed, 1);
  }

  // A missing check and an unknown page or check id are incompleteness, never a pass.
  const missingOne = a11yChecks().filter((check) => !(check.page === 'audit' && check.id === 'accessible-name'));
  assert.equal(a11yVerdict(missingOne).status, 'fail');
  assert.deepEqual(a11yVerdict(missingOne).missing, ['audit/accessible-name']);
  const injected = [...a11yChecks(), { page: 'audit', id: 'axe-fake', status: 'pass' }];
  assert.equal(a11yVerdict(injected).status, 'fail');
  assert.deepEqual(a11yVerdict(injected).unknown, ['audit/axe-fake']);
  const invented = [...a11yChecks(), { page: 'reports', id: 'accessible-name', status: 'pass' }];
  assert.equal(a11yVerdict(invented).status, 'fail');
  assert.deepEqual(a11yVerdict(invented).unknown, ['reports/accessible-name']);
  assert.equal(a11yVerdict([]).status, 'fail');
  assert.equal(a11yVerdict(null).status, 'fail');

  // A duplicate pair keeps the failing observation and never inflates the count.
  const duplicated = [...a11yChecks(), { page: 'login', id: 'focus-order', status: 'fail', detail: 'second attempt failed' }];
  const repeated = a11yVerdict(duplicated);
  assert.equal(repeated.status, 'fail');
  assert.deepEqual(repeated.failing, ['login/focus-order']);
  assert.equal(repeated.total, expected.length);
  // The record keeps the declared order, not the arrival order.
  assert.deepEqual(normalizeA11yChecks([...a11yChecks()].reverse()).map((check) => check.page + '/' + check.id),
    expected.map((entry) => entry.key));
  // A failing check always carries a reason, and long reasons are truncated.
  const truncated = buildA11yRecord({ checks: a11yChecks({ 'editor/focus-order': { status: 'fail', detail: 'z'.repeat(900) } }) });
  assert.equal(truncated.checks.find((check) => check.page === 'editor' && check.id === 'focus-order').detail.length, 500);
  const silent = buildA11yRecord({ checks: a11yChecks({ 'users/focus-after-submit': { status: 'fail' } }) });
  assert.match(silent.checks.find((check) => check.page === 'users' && check.id === 'focus-after-submit').detail, /did not pass/);

  // The section is partial by construction: no input can promote it to a CMS-13 result.
  const promoted = buildA11yRecord({
    checks: a11yChecks(),
    partial: false,
    axes: 'installed',
    cmsRequirement: 'CMS-13 full',
    axeVersion: AXE_VERSION,
    axePages: a11yAxePages(),
  });
  assert.equal(promoted.status, 'pass');
  assert.equal(promoted.partial, true);
  assert.equal(promoted.axes, AXE_VERSION);
  assert.equal(promoted.axe.version, AXE_VERSION);
  assert.deepEqual(promoted.axe.policy.failingImpacts, ['serious', 'critical']);
  assert.deepEqual(promoted.axe.policy.recordedImpacts, ['minor', 'moderate']);
  assert.equal(promoted.axe.pages.length, A11Y_PAGES.length);
  assert.equal(promoted.cmsRequirement, 'CMS-13');
  assert.deepEqual(promoted.expectedPages, [...A11Y_PAGES]);
  assert.deepEqual(promoted.expectedChecks, expected.map((entry) => entry.key));
  assert.deepEqual(promoted.viewport, { desktop: { width: 1280, height: 900 }, mobile: { width: 390, height: 844 } });
  assert.deepEqual(promoted.limitations, [...A11Y_LIMITATIONS]);
  assert.deepEqual(promoted.uncovered, [...A11Y_UNCOVERED]);
  assert.ok(A11Y_UNCOVERED.length >= 4);
  assert.ok(A11Y_LIMITATIONS.some((limit) => /partial CMS-13 check, not CMS-13/.test(limit)));
  assert.ok(A11Y_LIMITATIONS.some((limit) => /Not covered:/.test(limit)));
  assert.ok(A11Y_LIMITATIONS.some((limit) => /serious and critical violations fail/.test(limit)));

  // An empty or failed sweep fails closed, and a reason forces fail even when every check passed.
  const empty = buildA11yRecord({});
  assert.equal(empty.status, 'fail');
  assert.equal(empty.partial, true);
  assert.equal(empty.axes, 'unavailable');
  assert.equal(empty.axe.version, null);
  assert.equal(empty.total, expected.length);
  assert.equal(empty.missing.length, expected.length);
  const forced = buildA11yRecord({ checks: a11yChecks(), axeVersion: AXE_VERSION, reason: 'the preview did not serve' });
  assert.equal(forced.status, 'fail');
  assert.ok(forced.failed >= 1);
  // Every check can pass, but without a resolved axe version the sweep still fails closed.
  const noAxe = buildA11yRecord({ checks: a11yChecks() });
  assert.equal(noAxe.status, 'fail');
  assert.equal(noAxe.axes, 'unavailable');
  assert.equal(noAxe.axe.version, null);
  assert.match(noAxe.reason, /axe-core/);

  const { suite, hidden } = passingResults();
  const full = { scope: BROWSER_SCOPE, items: fullItems() };
  const browser = buildBrowserRecord({ flows: browserFlows() });
  const production = productionSection();
  const passing = derivedStatus({ suite, hidden, scope: BROWSER_SCOPE, full, browser, a11y: a11ySection(), production });
  assert.equal(passing, 'pass');
  // A browser-scope record without the a11y section is incomplete.
  assert.equal(derivedStatus({ suite, hidden, scope: BROWSER_SCOPE, full, browser, production }), 'fail');
  for (const broken of [
    { ...a11ySection(), partial: false },
    { ...a11ySection(), axes: 'installed' },
    { ...a11ySection(), axes: 'not_installed' },
    { ...a11ySection(), axe: { ...a11ySection().axe, version: '9.9.9' } },
    { ...a11ySection(), status: 'fail' },
    { ...a11ySection(), failed: 1 },
    { ...a11ySection(), checks: a11yChecks().slice(0, 2) },
  ]) {
    assert.equal(derivedStatus({ suite, hidden, scope: BROWSER_SCOPE, full, browser, a11y: broken, production }), 'fail');
  }
  // The a11y section never leaks into the backend or full scope.
  assert.equal(derivedStatus({ suite, hidden, a11y: a11ySection() }), 'pass');

  // One failing check fails the whole acceptance and stays in the a11y section.
  const oneFailing = a11ySection({ 'editor/accessible-name': { status: 'fail', detail: 'the body textarea has no name' } });
  const failed = buildAcceptance({
    suite,
    hidden,
    scope: BROWSER_SCOPE,
    full,
    browser,
    a11y: oneFailing,
    production,
  });
  assert.equal(failed.status, 'fail');
  assert.equal(failed.formal, false);
  assert.equal(failed.a11y.status, 'fail');
  assert.deepEqual(failed.a11y.failing, ['editor/accessible-name']);
  assert.match(failed.a11y.checks.find((check) => check.id === 'accessible-name' && check.status === 'fail').detail, /textarea/);
  assert.equal(failed.totals.failed, 1);
  assert.equal(failed.a11y.partial, true);
  assert.ok(failed.limits.some((limit) => /partial CMS-13 sweep/.test(limit)));
});

test('the a11y checks fail closed without a browser and never claim a full CMS-13 pass', async () => {
  const expected = a11yExpectedChecks();
  // A missing Chromium fails every pair closed with the launch reason.
  const missingChromium = await runA11yChecks({
    driver: { launch: async () => { throw new Error('chromium is missing'); } },
    profile: BROWSER_PROFILES.B,
    frontOrigin: 'http://127.0.0.1:1',
    outDir: os.tmpdir(),
  });
  assert.equal(missingChromium.checks.length, expected.length);
  assert.ok(missingChromium.checks.every((entry) => entry.status === 'fail'));
  assert.ok(missingChromium.checks.every((entry) => /chromium is missing/.test(entry.detail)));
  assert.match(missingChromium.launchError, /chromium is missing/);
  const failedClosed = buildA11yRecord({
    checks: missingChromium.checks,
    evidence: missingChromium.evidence,
    reason: missingChromium.launchError,
  });
  assert.equal(failedClosed.status, 'fail');
  assert.equal(failedClosed.partial, true);
  assert.equal(failedClosed.axes, 'unavailable');
  assert.equal(failedClosed.failed, expected.length);
  // A partial list of checks is never a pass, and no check is ever invented.
  assert.equal(buildA11yRecord({ checks: missingChromium.checks.slice(0, 3) }).status, 'fail');

  // A browser that cannot create a context rejects; the caller records it as fail closed.
  const brokenDriver = {
    launch: async () => ({ newContext: async () => { throw new Error('context refused'); }, close: async () => {} }),
  };
  await assert.rejects(() => runA11yChecks({
    driver: brokenDriver,
    profile: BROWSER_PROFILES.E,
    frontOrigin: 'http://127.0.0.1:1',
    outDir: os.tmpdir(),
  }), /context refused/);

  // a11yFailedChecks names the reason on every expected pair.
  const closed = a11yFailedChecks('playwright is unavailable');
  assert.equal(closed.length, expected.length);
  assert.ok(closed.every((entry) => entry.status === 'fail' && /playwright is unavailable/.test(entry.detail)));

  // The tooling handle never reaches the record.
  const tooling = {
    module: 'playwright-core',
    version: '1.2.3',
    playwright: { available: true },
    chromium: { available: true, executablePath: '/opt/chromium' },
    executablePath: '/opt/chromium',
    driver: { launch() {} },
    axe: {
      available: true,
      module: '@axe-core/playwright',
      version: AXE_VERSION,
      packageVersion: AXE_VERSION,
      detail: '',
      AxeBuilder: class {},
    },
  };
  const record = buildA11yRecord({ checks: a11yChecks(), tooling });
  assert.equal(record.status, 'pass');
  assert.equal(record.axes, AXE_VERSION);
  assert.equal(record.tooling.driver, undefined);
  assert.equal(record.tooling.playwright.version, '1.2.3');
  assert.equal(record.tooling.chromium.executablePath, '/opt/chromium');
  assert.equal(record.tooling.axe.version, AXE_VERSION);
  assert.equal(record.tooling.axe.AxeBuilder, undefined);

  // The aria snapshot parser separates a named control from an unnamed one.
  assert.deepEqual(parseAriaSnapshotRoot('- button "Save"'), { role: 'button', name: 'Save' });
  assert.deepEqual(parseAriaSnapshotRoot('- link "Home":'), { role: 'link', name: 'Home' });
  assert.deepEqual(parseAriaSnapshotRoot('- textbox "Password"'), { role: 'textbox', name: 'Password' });
  assert.deepEqual(parseAriaSnapshotRoot('- button:'), { role: 'button', name: '' });
  assert.equal(parseAriaSnapshotRoot(''), null);
  assert.equal(parseAriaSnapshotRoot('  text without a role'), null);

  // The submit focus check runs only where a declared submit control exists.
  assert.deepEqual(a11ySubmitControl(BROWSER_PROFILES.B, 'login'), { mode: 'selector', value: 'form button[type=submit]' });
  assert.deepEqual(a11ySubmitControl(BROWSER_PROFILES.E, 'editor'), { mode: 'selector', value: 'form button[type=submit]' });
  assert.deepEqual(a11ySubmitControl(BROWSER_PROFILES.B, 'categories'), { mode: 'label', value: 'Create category' });
  assert.deepEqual(a11ySubmitControl(BROWSER_PROFILES.E, 'users'), { mode: 'label', value: 'Create user' });
  assert.equal(a11ySubmitControl(BROWSER_PROFILES.B, 'audit'), null);
  assert.equal(a11ySubmitControl(null, 'login').value, null);
  // A measured check keeps its name and truncates its reason.
  assert.deepEqual(a11yResult('login', 'focus-order', 'pass', 'reached 4 controls'),
    { page: 'login', id: 'focus-order', name: 'Tab moves focus through the interactive controls one at a time and every stop is rendered in the viewport', status: 'pass', detail: 'reached 4 controls' });
  assert.equal(a11yResult('login', 'focus-order', 'fail', 'w'.repeat(900)).detail.length, 500);
});

test('axe violations aggregate by impact, fail on serious/critical and record minor/moderate', () => {
  const clean = evaluateAxeViolations([], AXE_VERSION);
  assert.equal(clean.status, 'pass');
  assert.equal(clean.summary.total, 0);
  assert.equal(clean.summary.seriousCritical, 0);
  assert.match(clean.detail, /axe-core 4\.14\.1: 0 serious\/critical/);

  // Minor and moderate violations are recorded without failing the page.
  const recorded = evaluateAxeViolations([
    { id: 'region', impact: 'moderate', help: 'Ensure all page content is contained by landmarks', nodes: [{}, {}] },
    { id: 'landmark-one-main', impact: 'minor', nodes: [{}] },
  ], AXE_VERSION);
  assert.equal(recorded.status, 'pass');
  assert.equal(recorded.summary.total, 2);
  assert.equal(recorded.summary.nodes, 3);
  assert.equal(recorded.summary.seriousCritical, 0);
  assert.equal(recorded.summary.recordedCount, 2);
  assert.deepEqual(recorded.summary.counts, { critical: 0, serious: 0, moderate: 1, minor: 1, unknown: 0 });
  assert.deepEqual(recorded.summary.recorded.map((entry) => [entry.id, entry.impact, entry.nodes]), [
    ['region', 'moderate', 2],
    ['landmark-one-main', 'minor', 1],
  ]);
  assert.deepEqual(recorded.summary.failing, []);
  assert.match(recorded.detail, /0 serious\/critical violations; recorded 2 minor\/moderate/);
  assert.match(recorded.detail, /region \[moderate, 2 nodes\]/);
  assert.match(recorded.detail, /landmark-one-main \[minor, 1 node\]/);

  // A serious violation fails, even when moderate violations are also present.
  const serious = evaluateAxeViolations([
    { id: 'color-contrast', impact: 'serious', nodes: [{}] },
    { id: 'region', impact: 'moderate', nodes: [{}] },
  ], AXE_VERSION);
  assert.equal(serious.status, 'fail');
  assert.equal(serious.summary.seriousCritical, 1);
  assert.deepEqual(serious.summary.failing.map((entry) => entry.id), ['color-contrast']);
  assert.deepEqual(serious.summary.recorded.map((entry) => entry.id), ['region']);
  assert.match(serious.detail, /1 serious\/critical violation\(s\): color-contrast \[serious, 1 node\]/);
  assert.match(serious.detail, /recorded minor\/moderate: region \[moderate, 1 node\]/);

  // A critical violation fails as well.
  const critical = evaluateAxeViolations([{ id: 'aria-hidden-focus', impact: 'critical', nodes: [{}, {}] }], AXE_VERSION);
  assert.equal(critical.status, 'fail');
  assert.equal(critical.summary.counts.critical, 1);
  assert.equal(critical.summary.seriousCritical, 1);
  assert.equal(critical.summary.nodes, 2);

  // Mixed violations aggregate counts, node totals and both buckets in declaration order.
  const mixed = summarizeAxeViolations([
    { id: 'button-name', impact: 'serious', nodes: [{}, {}] },
    { id: 'aria-hidden-focus', impact: 'critical', nodes: [{}] },
    { id: 'region', impact: 'moderate', nodes: [{}] },
    { id: 'landmark-one-main', impact: 'minor', nodes: [{}] },
  ]);
  assert.deepEqual(mixed.counts, { critical: 1, serious: 1, moderate: 1, minor: 1, unknown: 0 });
  assert.equal(mixed.total, 4);
  assert.equal(mixed.nodes, 5);
  assert.equal(mixed.seriousCritical, 2);
  assert.equal(mixed.recordedCount, 2);
  assert.equal(mixed.passed, false);
  assert.deepEqual(mixed.failing.map((entry) => entry.id), ['button-name', 'aria-hidden-focus']);
  assert.deepEqual(mixed.recorded.map((entry) => entry.id), ['region', 'landmark-one-main']);

  // An unknown or missing impact fails closed instead of being treated as recorded.
  const unknown = evaluateAxeViolations([{ id: 'mystery', impact: null, nodes: [{}] }], AXE_VERSION);
  assert.equal(unknown.status, 'fail');
  assert.equal(unknown.summary.counts.unknown, 1);
  assert.equal(unknown.summary.seriousCritical, 1);
  assert.deepEqual(unknown.summary.failing.map((entry) => entry.id), ['mystery']);
  // Malformed input never throws and never passes.
  assert.equal(evaluateAxeViolations(null, AXE_VERSION).status, 'pass');
  assert.equal(evaluateAxeViolations('not-an-array', AXE_VERSION).summary.total, 0);
});

test('a missing or broken axe module fails the a11y scan closed instead of passing silently', async () => {
  const expected = a11yExpectedChecks();
  const missing = await probeAxeTooling({ resolveModule: () => null });
  assert.equal(missing.available, false);
  assert.equal(missing.version, null);
  assert.match(missing.detail, /not installed/);

  const broken = await probeAxeTooling({
    resolveModule: () => ({ name: '@axe-core/playwright', path: join(os.tmpdir(), 'axe-broken', 'index.js') }),
    load: async () => {
      throw new Error('MODULE_NOT_FOUND');
    },
  });
  assert.equal(broken.available, false);
  assert.match(broken.detail, /cannot be imported: MODULE_NOT_FOUND/);

  const empty = await probeAxeTooling({
    resolveModule: () => ({ name: '@axe-core/playwright', path: join(os.tmpdir(), 'axe-empty', 'index.js') }),
    load: async () => ({}),
  });
  assert.equal(empty.available, false);
  assert.match(empty.detail, /exports no AxeBuilder/);

  const noCore = await probeAxeTooling({
    resolveModule: () => ({ name: '@axe-core/playwright', path: join(os.tmpdir(), 'axe-nocore', 'index.js') }),
    load: async () => ({ AxeBuilder: class {} }),
    resolveCore: () => null,
  });
  assert.equal(noCore.available, false);
  assert.match(noCore.detail, /version cannot be resolved/);

  const unreadable = await probeAxeTooling({
    resolveModule: () => ({ name: '@axe-core/playwright', path: join(os.tmpdir(), 'axe-badver', 'index.js') }),
    load: async () => ({ AxeBuilder: class {} }),
    resolveCore: () => '/tmp/axe-core/package.json',
    versionOf: async () => 'not-a-version',
  });
  assert.equal(unreadable.available, false);
  assert.match(unreadable.detail, /version is unreadable/);

  const present = await probeAxeTooling({
    resolveModule: () => ({ name: '@axe-core/playwright', path: join(os.tmpdir(), 'axe-ok', 'index.js') }),
    load: async () => ({ AxeBuilder: class {} }),
    resolveCore: () => '/tmp/axe-core/package.json',
    versionOf: async (candidate) => (candidate.endsWith('axe-core/package.json') ? AXE_VERSION : '4.14.1'),
  });
  assert.equal(present.available, true);
  assert.equal(present.version, AXE_VERSION);
  assert.equal(present.packageVersion, AXE_VERSION);

  // A real run against a missing axe module fails every pair closed, with the axe reason on axe-scan.
  const stubPage = {
    setDefaultTimeout() {},
    on() {},
    goto: async () => ({ status: () => 200 }),
    waitForSelector: async () => {},
    locator: () => ({
      count: async () => 0,
      first: () => ({ click: async () => { throw new Error('stub click'); } }),
    }),
    evaluate: async () => { throw new Error('stub evaluate'); },
    setViewportSize: async () => {},
    screenshot: async () => {},
    fill: async () => { throw new Error('stub fill'); },
    click: async () => { throw new Error('stub click'); },
    keyboard: { press: async () => {} },
    waitForTimeout: async () => {},
    waitForFunction: async () => { throw new Error('stub wait'); },
  };
  const stubDriver = {
    launch: async () => ({
      newContext: async () => ({ newPage: async () => stubPage }),
      close: async () => {},
    }),
  };
  const missingRun = await runA11yChecks({
    driver: stubDriver,
    axe: missing,
    profile: BROWSER_PROFILES.B,
    frontOrigin: 'http://127.0.0.1:1',
    outDir: os.tmpdir(),
  });
  assert.equal(missingRun.checks.length, expected.length);
  assert.ok(missingRun.checks.every((entry) => entry.status === 'fail'));
  const missingLoginAxe = missingRun.checks.find((entry) => entry.page === 'login' && entry.id === 'axe-scan');
  assert.equal(missingLoginAxe.status, 'fail');
  assert.match(missingLoginAxe.detail, /axe-core scan is unavailable.*not installed/);
  const missingRecord = buildA11yRecord({
    checks: missingRun.checks,
    axeVersion: missing.version,
    axePages: missingRun.axe,
    reason: null,
  });
  assert.equal(missingRecord.status, 'fail');
  assert.equal(missingRecord.axes, 'unavailable');
  assert.equal(missingRecord.axe.version, null);

  // A browser error inside AxeBuilder.analyze also fails the axe-scan check closed.
  const crashing = {
    available: true,
    module: '@axe-core/playwright',
    version: AXE_VERSION,
    packageVersion: AXE_VERSION,
    detail: '',
    AxeBuilder: class {
      async analyze() {
        throw new Error('Target page, context or browser has been closed');
      }
    },
  };
  const crashedRun = await runA11yChecks({
    driver: stubDriver,
    axe: crashing,
    profile: BROWSER_PROFILES.B,
    frontOrigin: 'http://127.0.0.1:1',
    outDir: os.tmpdir(),
  });
  const crashedLoginAxe = crashedRun.checks.find((entry) => entry.page === 'login' && entry.id === 'axe-scan');
  assert.equal(crashedLoginAxe.status, 'fail');
  assert.match(crashedLoginAxe.detail, /axe-core scan failed on the login page.*closed/);
});

// ------------------------------------------------------------- production ----

const PASSING_INDEX_HTML = [
  '<!doctype html>',
  '<html lang="en">',
  '  <head>',
  '    <script type="module" crossorigin src="/assets/index-CSVcNRV1.js"></script>',
  '    <link rel="stylesheet" crossorigin href="/assets/index-DpSIm8PL.css">',
  '    <link rel="modulepreload" crossorigin href="/assets/runtime-core.esm-bundler-B5Xt1ts2.js">',
  '  </head>',
  '  <body><div id="app"></div></body>',
  '</html>',
].join(String.fromCharCode(10));

const PASSING_DIST_ASSETS = {
  'assets/index-CSVcNRV1.js': 'const app = "production bundle";',
  'assets/index-DpSIm8PL.css': 'body{margin:0}',
  'assets/runtime-core.esm-bundler-B5Xt1ts2.js': 'export const runtime = 1;',
};

/** Builds a dist fixture: index.html plus the scanned text of every emitted asset. */
function distFixture({ indexHtml = PASSING_INDEX_HTML, assets = PASSING_DIST_ASSETS } = {}) {
  const contents = { 'index.html': indexHtml, ...assets };
  return { path: 'frontend/dist', files: Object.keys(contents).sort(), contents };
}

function distFinding(findings, id) {
  return findings.find((entry) => entry.id === id);
}

const TRIMMED_BUILD_SETTINGS = [
  'server: go1.27.5',
  String.fromCharCode(9) + 'path' + String.fromCharCode(9) + 'example.com/arm-b/cmd/server',
  String.fromCharCode(9) + 'build' + String.fromCharCode(9) + '-trimpath=true',
  String.fromCharCode(9) + 'build' + String.fromCharCode(9) + 'CGO_ENABLED=0',
].join(String.fromCharCode(10));

test('the production dist passes only as a real production bundle', () => {
  assert.deepEqual([...DIST_CHECK_IDS], [
    'dist-no-dev-source',
    'dist-no-dev-origin',
    'dist-no-model-endpoint',
    'dist-hashed-assets',
  ]);
  assert.deepEqual(distFindings(distFixture()).map((entry) => entry.id), [...DIST_CHECK_IDS]);
  assert.deepEqual(distFindings(distFixture()).filter((entry) => entry.status !== 'pass'), []);
  assert.ok(distFindings(distFixture()).every((entry) => typeof entry.name === 'string' && entry.name.length > 0));

  // A /src/ reference or a vite development client marker means the dev bundle was shipped.
  const sourceRef = distFindings(distFixture({
    indexHtml: PASSING_INDEX_HTML.replace('/assets/index-CSVcNRV1.js', '/src/main.ts'),
  }));
  assert.equal(distFinding(sourceRef, 'dist-no-dev-source').status, 'fail');
  assert.match(distFinding(sourceRef, 'dist-no-dev-source').detail, /\/src\//);
  const viteClient = distFindings(distFixture({ assets: {
    'assets/index-CSVcNRV1.js': 'import "/@vite/client"; if (import.meta.hot) {}',
    'assets/index-DpSIm8PL.css': 'body{margin:0}',
  } }));
  assert.equal(distFinding(viteClient, 'dist-no-dev-source').status, 'fail');
  assert.match(distFinding(viteClient, 'dist-no-dev-source').detail, /@vite\/client/);

  // A loopback origin or a development port has no place in a shipped bundle.
  for (const origin of ['http://localhost:5173/api/v1', 'http://127.0.0.1:8080/api/v1', 'http://0.0.0.0:4173/', 'http://[::1]:5173/']) {
    const findings = distFindings(distFixture({ assets: {
      'assets/index-CSVcNRV1.js': 'const base = "' + origin + '";',
      'assets/index-DpSIm8PL.css': 'body{margin:0}',
    } }));
    assert.equal(distFinding(findings, 'dist-no-dev-origin').status, 'fail', origin);
    assert.equal(distFinding(findings, 'dist-no-dev-source').status, 'pass', origin);
  }

  // A model service endpoint is refused, whichever provider it names.
  for (const endpoint of [
    'https://api.openai.com/v1/chat/completions',
    'https://api.anthropic.com/v1/messages',
    'https://generativelanguage.googleapis.com/v1beta/models',
    'https://openrouter.ai/api/v1/chat',
  ]) {
    const findings = distFindings(distFixture({ assets: {
      'assets/index-CSVcNRV1.js': 'fetch("' + endpoint + '");',
      'assets/index-DpSIm8PL.css': 'body{margin:0}',
    } }));
    assert.equal(distFinding(findings, 'dist-no-model-endpoint').status, 'fail', endpoint);
    assert.match(distFinding(findings, 'dist-no-model-endpoint').detail, /api\.openai\.com|anthropic|generativelanguage|openrouter/);
  }

  // Asset names must carry a content hash, both as emitted files and in index.html.
  const unhashedFile = distFindings(distFixture({ assets: { 'assets/index.js': 'const app = 1;' } }));
  assert.equal(distFinding(unhashedFile, 'dist-hashed-assets').status, 'fail');
  assert.match(distFinding(unhashedFile, 'dist-hashed-assets').detail, /carries no content hash/);
  const unhashedRef = distFindings(distFixture({
    indexHtml: PASSING_INDEX_HTML.replace('/assets/index-CSVcNRV1.js', '/assets/index.js'),
    assets: { 'assets/index.js': 'const app = 1;' },
  }));
  assert.equal(distFinding(unhashedRef, 'dist-hashed-assets').status, 'fail');
  assert.match(distFinding(unhashedRef, 'dist-hashed-assets').detail, /index\.html/);
  assert.equal(hashedAssetName('assets/index-CSVcNRV1.js'), true);
  assert.equal(hashedAssetName('assets/AdminArticlesView-BmNklr6-.css'), true);
  assert.equal(hashedAssetName('index.js'), false);
  assert.equal(hashedAssetName('assets/index-CSVc.js'), false);

  // A dist that was not emitted fails every dist check closed instead of passing vacuously.
  const absent = distFindings({ files: [], contents: {} });
  assert.deepEqual(absent.map((entry) => entry.status), DIST_CHECK_IDS.map(() => 'fail'));
  assert.match(absent[0].detail, /no index\.html/);
  const unreadable = distFindings({ files: [], contents: {}, readError: 'EACCES' });
  assert.match(unreadable[0].detail, /could not be read/);
});

test('the production dist reader reports the emitted files and survives a missing directory', async (t) => {
  const directory = await scratchDirectory(t);
  await mkdir(join(directory, 'assets'), { recursive: true });
  await writeFile(join(directory, 'index.html'), PASSING_INDEX_HTML);
  for (const [relative, text] of Object.entries(PASSING_DIST_ASSETS)) {
    await writeFile(join(directory, relative), text);
  }
  const dist = await readDistDirectory(directory);
  assert.deepEqual(dist.files, ['assets/index-CSVcNRV1.js', 'assets/index-DpSIm8PL.css', 'assets/runtime-core.esm-bundler-B5Xt1ts2.js', 'index.html']);
  assert.equal(dist.contents['index.html'], PASSING_INDEX_HTML);
  assert.deepEqual(distFindings(dist).filter((entry) => entry.status !== 'pass'), []);

  const missing = await readDistDirectory(join(directory, 'absent'));
  assert.deepEqual(missing.files, []);
  assert.equal(distFindings(missing).filter((entry) => entry.status === 'fail').length, DIST_CHECK_IDS.length);
});

test('the backend production checks require -trimpath and an unpathed binary', () => {
  assert.ok(BACKEND_BUILD_ARGUMENTS.includes('-trimpath'));
  assert.equal(BACKEND_BUILD_ARGUMENTS[0], 'build');
  assert.equal(trimpathFindings({ settings: TRIMMED_BUILD_SETTINGS })[0].status, 'pass');

  const untrimmed = trimpathFindings({ settings: TRIMMED_BUILD_SETTINGS.replace('-trimpath=true', '-buildmode=exe') })[0];
  assert.equal(untrimmed.status, 'fail');
  assert.match(untrimmed.detail, /-trimpath/);

  // A missing toolchain or a missing build setting is unmeasurable and fails closed.
  for (const settings of [null, '', '   ']) {
    const unavailable = trimpathFindings({ settings })[0];
    assert.equal(unavailable.id, 'backend-trimpath');
    assert.equal(unavailable.status, 'fail');
    assert.match(unavailable.detail, /unavailable/);
  }

  // Even a trimmed build fails when the binary still carries the absolute workspace path.
  const workspace = '/tmp/ocf-independent-abc/benchmarks/apps/arm-b';
  const leaked = trimpathFindings({
    settings: TRIMMED_BUILD_SETTINGS,
    binary: Buffer.from('stray ' + workspace + '/backend/cmd/server/main.go'),
    workspacePaths: [workspace],
  })[0];
  assert.equal(leaked.status, 'fail');
  assert.match(leaked.detail, /absolute build path/);
  const clean = trimpathFindings({
    settings: TRIMMED_BUILD_SETTINGS,
    binary: Buffer.from('example.com/arm-b/cmd/server'),
    workspacePaths: [workspace],
  })[0];
  assert.equal(clean.status, 'pass');
});

/** A fake backend client: the restart evidence never needs a live server in these tests. */
function fakeProductionClient(options = {}) {
  const article = {
    id: '0f8fad5b-d9cb-469f-a165-70867728950e',
    slug: 'production-restart-test',
    title: 'Production restart test',
    body: 'Restart persistence body test',
    categoryId: '11111111-1111-1111-1111-111111111111',
    tags: ['production', 'restart'],
    status: 'draft',
    version: 1,
  };
  const state = { logins: 0, audits: 0, reads: 0 };
  const beforeEvent = { id: 'audit-create-1', action: 'article.create', targetId: article.id };
  const audits = options.auditAfter ?? [beforeEvent];
  return {
    state,
    article,
    login: async () => {
      state.logins += 1;
      if (options.loginError && state.logins > 1) throw new Error(options.loginError);
      return { id: 'admin' };
    },
    ensureCategory: async () => ({ id: article.categoryId }),
    createArticle: async () => article,
    // The first read is the pre-restart view, the second one the post-restart view.
    article: async () => {
      state.reads += 1;
      if (options.articleMissing) return null;
      return { ...article, ...(state.reads > 1 ? (options.articleAfter ?? {}) : {}) };
    },
    audit: async () => {
      state.audits += 1;
      const items = state.audits === 1 ? (options.auditBefore ?? [beforeEvent]) : audits;
      return { items, total: items.length };
    },
  };
}

function productionFixture(overrides = {}) {
  return {
    dist: distFixture(),
    binary: { sha256: 'a'.repeat(64), bytes: Buffer.from('example.com/arm-b/cmd/server'), settings: TRIMMED_BUILD_SETTINGS },
    workspacePaths: ['/tmp/ocf-independent-abc/benchmarks/apps/arm-b'],
    client: fakeProductionClient(overrides.client),
    restart: async () => {
      if (overrides.restartError) throw new Error(overrides.restartError);
    },
    marker: 'abcdef12',
  };
}

test('the restart persistence checks aggregate strictly', async () => {
  const passing = await runProductionChecks(productionFixture());
  assert.deepEqual(passing.results.map((entry) => entry.id), [...PRODUCTION_CHECK_IDS]);
  assert.deepEqual(passing.results.filter((entry) => entry.status !== 'pass'), []);
  assert.equal(passing.restart.restarted, true);
  assert.equal(passing.restart.versionBefore, 1);
  assert.equal(passing.restart.versionAfter, 1);
  assert.deepEqual(passing.restart.changedFields, []);
  assert.equal(passing.restart.auditIdAfter, passing.restart.auditIdBefore);
  const section = buildProductionRecord(passing);
  assert.equal(section.status, 'pass');
  assert.equal(section.failed, 0);
  assert.equal(section.checks, PRODUCTION_CHECK_IDS.length);

  // A version or content change across the restart fails the article check, not the audit one.
  const changed = await runProductionChecks(productionFixture({ client: { articleAfter: { version: 2, title: 'edited' } } }));
  const changedArticle = changed.results.find((entry) => entry.id === 'restart-article-persisted');
  assert.equal(changedArticle.status, 'fail');
  assert.match(changedArticle.detail, /version 1 -> 2/);
  assert.match(changedArticle.detail, /title/);
  assert.equal(changed.results.find((entry) => entry.id === 'restart-audit-persisted').status, 'pass');
  assert.equal(buildProductionRecord(changed).status, 'fail');
  assert.equal(buildProductionRecord(changed).failed, 1);

  // A vanished audit record fails the audit check only.
  const droppedAudit = await runProductionChecks(productionFixture({ client: { auditAfter: [] } }));
  assert.equal(droppedAudit.results.find((entry) => entry.id === 'restart-article-persisted').status, 'pass');
  const missingAudit = droppedAudit.results.find((entry) => entry.id === 'restart-audit-persisted');
  assert.equal(missingAudit.status, 'fail');
  assert.match(missingAudit.detail, /gone after the restart/);

  // A restart that does not come back fails both restart checks instead of being skipped.
  const failedRestart = await runProductionChecks(productionFixture({ restartError: 'the backend did not come back' }));
  for (const id of ['restart-article-persisted', 'restart-audit-persisted']) {
    const entry = failedRestart.results.find((candidate) => candidate.id === id);
    assert.equal(entry.status, 'fail');
    assert.match(entry.detail, /did not come back/);
  }
  assert.equal(failedRestart.restart.restarted, false);

  // A failed login after the restart also fails both checks.
  const loginFailure = await runProductionChecks(productionFixture({ client: { loginError: 'session store is down' } }));
  assert.equal(loginFailure.results.filter((entry) => entry.id.startsWith('restart-') && entry.status === 'fail').length, 2);

  // Without a client or a restart hook the evidence cannot be measured: fail closed.
  const unmeasured = await runProductionChecks({ dist: distFixture(), binary: productionFixture().binary, client: null, restart: null });
  assert.equal(unmeasured.results.filter((entry) => entry.status === 'fail').length, 2);

  // A section that lost a check or reports a non-passing one can never pass.
  const verdict = productionVerdict({ results: productionResults({ 'dist-hashed-assets': { status: 'fail' } }) });
  assert.equal(verdict.status, 'fail');
  assert.deepEqual(verdict.failing, ['dist-hashed-assets']);
  assert.equal(verdict.passed, PRODUCTION_CHECK_IDS.length - 1);
  const partial = productionVerdict({ results: productionResults().filter((entry) => entry.id !== 'backend-trimpath') });
  assert.equal(partial.status, 'fail');
  assert.deepEqual(partial.missing, ['backend-trimpath']);
  assert.equal(partial.failed, 1);
  assert.equal(productionVerdict(null).status, 'fail');
  assert.equal(productionVerdict({}).status, 'fail');
});

test('the production evidence keeps formal false and stays out of the backend scope', async () => {
  const { suite, hidden } = passingResults();
  const measured = await runProductionChecks(productionFixture());
  const production = buildProductionRecord(measured);
  const acceptance = buildAcceptance({
    arm: 'B',
    suite,
    hidden,
    scope: 'full',
    full: { scope: 'full', items: fullItems() },
    production,
    formal: true,
    independentReview: 'signed',
  });
  assert.equal(acceptance.status, 'pass');
  assert.equal(acceptance.formal, false);
  assert.equal(acceptance.independentReview, 'not_performed');
  assert.deepEqual(acceptance.expectedProductionChecks, [...PRODUCTION_CHECK_IDS]);
  assert.equal(acceptance.production.status, 'pass');
  assert.deepEqual(acceptance.production.results.map((entry) => entry.id), [...PRODUCTION_CHECK_IDS]);
  assert.equal(
    acceptance.totals.passed,
    EXPECTED_SUITE_CHECKS + hidden.length * 4 + FULL_SCOPE_ITEMS.length * 2 + PRODUCTION_CHECK_IDS.length,
  );

  // A failing production section fails the acceptance even when every other item passed.
  const failingProduction = buildProductionRecord(
    await runProductionChecks(productionFixture({ client: { auditAfter: [] } })),
  );
  const failing = buildAcceptance({
    suite,
    hidden,
    scope: 'full',
    full: { scope: 'full', items: fullItems() },
    production: failingProduction,
  });
  assert.equal(failing.status, 'fail');
  assert.equal(failing.formal, false);
  assert.equal(failing.production.status, 'fail');
  assert.equal(failing.totals.failed, 1);

  // The backend scope keeps its historical record: no production section is expected there.
  const backend = buildAcceptance({ suite, hidden });
  assert.equal(backend.production, null);
  assert.deepEqual(backend.expectedProductionChecks, []);
  assert.equal(backend.status, 'pass');
});


test('the browser profiles mirror the frozen browser scripts', async () => {
  const b = browserProfile('B');
  const e = browserProfile('E');
  // cms-dashboard-browser.sh switches on exactly these two selectors.
  assert.equal(b.dashboard, 'main section[aria-labelledby="dashboard-heading"]');
  assert.equal(b.account, 'header .app-header__account span');
  assert.equal(e.dashboard, 'main section[aria-labelledby="dashboard-title"]');
  assert.equal(e.account, 'header .who');
  // cms-article-browser.sh: field ids and the workflow label that submits for review.
  assert.deepEqual([b.editor.title, b.editor.slug, b.editor.category, b.editor.tags, b.editor.body],
    ['#title', '#slug', '#category', '#tags', '#body']);
  assert.deepEqual([e.editor.title, e.editor.slug, e.editor.category, e.editor.tags, e.editor.body],
    ['#article-title', '#article-slug', '#article-category', '#article-tags', '#article-body']);
  assert.equal(b.editor.submitForReview, 'submit');
  assert.equal(e.editor.submitForReview, 'Submit for review');
  // cms-categories-browser.sh: console fields, labels, rows and in-place edit inputs.
  assert.equal(b.categories.name, '#new-name');
  assert.equal(b.categories.create, 'Create category');
  assert.equal(b.categories.edit, 'Edit');
  assert.equal(e.categories.name, '#category-name');
  assert.equal(e.categories.create, 'Create');
  assert.equal(e.categories.edit, 'Rename');
  assert.equal(b.categories.row, 'tbody tr');
  assert.equal(e.categories.row, 'ul li');
  assert.equal(b.categories.editName, 'tbody input[aria-label="Category name"]');
  assert.equal(b.categories.editSlug, 'tbody input[aria-label="Category slug"]');
  assert.equal(e.categories.editName, 'ul li input:first-of-type');
  assert.equal(e.categories.editSlug, 'ul li input:last-of-type');
  // cms-users-browser.sh: user form ids and the state column both arms render.
  assert.equal(b.users.email, '#user-email');
  assert.equal(b.users.name, '#user-name');
  assert.equal(b.users.credential, '#user-secret');
  assert.equal(e.users.email, '#new-user-email');
  assert.equal(e.users.name, '#new-user-name');
  assert.equal(e.users.credential, '#new-user-credential');
  for (const profile of [b, e]) {
    assert.equal(profile.users.create, 'Create user');
    assert.equal(profile.users.stateCell, 3);
    assert.equal(profile.users.row, 'tbody tr');
    assert.equal(profile.audit.actionCell, 1);
    assert.equal(profile.login.email, 'form input[type=email]');
    assert.match(profile.login.credential, /^form input\[type=[a-z]+\]$/);
    assert.equal(profile.login.submit, 'form button[type=submit]');
    assert.equal(profile.editor.submit, 'form button[type=submit]');
  }
  // Both arms are frozen profiles; anything else is a usage error, never a default.
  assert.deepEqual(Object.keys(BROWSER_PROFILES), ['B', 'E']);
  assert.equal(browserProfile('arm-b'), BROWSER_PROFILES.B);
  assert.equal(browserProfile(' e '), BROWSER_PROFILES.E);
  assert.throws(() => browserProfile('Z'), UsageError);
  assert.throws(() => browserProfile(undefined), UsageError);

  // The semantics files are the frozen scripts these selectors come from, and they exist.
  assert.deepEqual([...PLAYWRIGHT_MODULES], ['playwright-core', 'playwright', '@playwright/test']);
  assert.equal(BROWSER_SEMANTICS_FILES.length, 4);
  for (const path of BROWSER_SEMANTICS_FILES) {
    assert.match(path, /^benchmarks\/evaluator\/cms-[a-z-]+-browser\.sh$/);
    assert.ok((await stat(join(REPOSITORY_ROOT, path))).isFile(), path + ' must exist');
  }
});

test('the browser scope refuses an unavailable toolchain instead of skipping flows', async (t) => {
  const scratch = await scratchDirectory(t);
  const { manifestPath } = await writeSnapshot(scratch, {
    files: [{ path: 'backend/cmd/server/main.go', data: 'package main\n' }],
  });
  const emptyBin = join(scratch, 'bin');
  await mkdir(emptyBin, { recursive: true });
  const originalPath = process.env.PATH;
  process.env.PATH = emptyBin;
  try {
    const result = await runAcceptance({
      manifest: manifestPath,
      arm: 'B',
      out: join(scratch, 'evidence'),
      scope: BROWSER_SCOPE,
    });
    assert.equal(result.exitCode, 3);
    assert.equal(result.acceptance.status, 'refused');
    assert.equal(result.acceptance.scope, BROWSER_SCOPE);
    assert.match(result.acceptance.refusal.message, /required tools are unavailable for the browser scope/);
    // node is probed by absolute path, so only the PATH-resolved tools can go missing here.
    assert.ok(result.acceptance.refusal.details.missing.includes('docker'));
    assert.ok(result.acceptance.refusal.details.missing.includes('go'));
    for (const name of result.acceptance.refusal.details.missing) {
      assert.ok(requiredTools(BROWSER_SCOPE).includes(name));
    }
    // A refused run never invents a browser or a11y section, and it never claims a review.
    assert.equal(result.acceptance.browser, null);
    assert.equal(result.acceptance.a11y, null);
    // The expected a11y pairs are declared by scope, like the browser flows, even when refused.
    assert.deepEqual(result.acceptance.expectedA11yChecks, a11yExpectedChecks().map((entry) => entry.key));
    assert.equal(result.acceptance.full, null);
    assert.equal(result.acceptance.formal, false);
    assert.equal(result.acceptance.independentReview, 'not_performed');
    assert.deepEqual(result.acceptance.expectedBrowserFlows, [...BROWSER_FLOWS]);
  } finally {
    process.env.PATH = originalPath;
  }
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

// -------------------------------------------------- dependency provenance ----

/** A linked-module package record, shaped the way freeze.mjs writes one. */
function moduleRecord(module, root, files) {
  return {
    kind: 'linked',
    module,
    root,
    archiveName: 'linked-' + module.replace(/^@[^/]+\//, '') + '.tar',
    files,
    excluded: [],
    totalBytes: files.reduce((sum, file) => sum + file.bytes, 0),
    archiveSha256: 'c'.repeat(64),
    archiveBytes: 1024,
    contentSha256: contentDigest(files),
  };
}

/**
 * A synthetic host and unpacked tree that satisfy one recorded dependency provenance: the
 * frozen declarations, the host lockfile, the pinned package manager and the installed
 * node_modules all agree. Every provenance test below changes exactly one of them.
 */
async function provenanceFixture(t) {
  const scratch = await scratchDirectory(t);
  const repositoryRoot = join(scratch, 'host');
  const unpackedRoot = join(scratch, 'work');
  const armRoot = 'benchmarks/apps/arm-b';
  const lockfileBytes = Buffer.from('lockfileVersion: 9.0\n', 'utf8');
  const rootPackageBytes = Buffer.from(JSON.stringify({ name: 'ocf', packageManager: 'pnpm@10.32.1' }), 'utf8');
  const corePackageBytes = Buffer.from(JSON.stringify({
    name: '@orangecode/core',
    dependencies: { ajv: '8.20.0' },
  }), 'utf8');
  const viewPackageBytes = Buffer.from(JSON.stringify({
    name: '@orangecode/orangeview',
    dependencies: { '@orangecode/core': 'workspace:*', zod: '4.6.7' },
    devDependencies: { vite: '8.0.16' },
  }), 'utf8');
  const frontendPackageBytes = Buffer.from(JSON.stringify({
    name: 'arm-b-view',
    dependencies: { vue: '3.5.42', '@orangecode/orangeview': 'file:../../../../packages/orangeview' },
    devDependencies: { vite: '^7.1.5' },
  }), 'utf8');
  await writeFileTree(unpackedRoot, {
    'packages/core/package.json': corePackageBytes.toString('utf8'),
    'packages/orangeview/package.json': viewPackageBytes.toString('utf8'),
    'go/orangeserve/go.mod': 'module example.com/orangecode/orangeserve\n',
    [armRoot + '/frontend/package.json']: frontendPackageBytes.toString('utf8'),
  });
  await writeFileTree(repositoryRoot, {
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
      { module: '@orangecode/core', root: 'packages/core', packageJsonBytes: corePackageBytes },
      { module: '@orangecode/orangeview', root: 'packages/orangeview', packageJsonBytes: viewPackageBytes },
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
  return {
    scratch,
    repositoryRoot,
    unpackedRoot,
    armRoot,
    manifest,
    provenance,
    lockfileBytes,
    rootPackageBytes,
    corePackageBytes,
    viewPackageBytes,
  };
}

/** Runs the provenance check with the fixture's host and unpacked tree. */
function checkProvenance(fixture, overrides = {}) {
  return verifyDependencyProvenance({
    manifest: fixture.manifest,
    repositoryRoot: fixture.repositoryRoot,
    unpackedRoot: fixture.unpackedRoot,
    scope: 'full',
    armRoot: fixture.armRoot,
    ...overrides,
  });
}

test('a manifest can only seal a complete dependency provenance', () => {
  const lockfileBytes = Buffer.from('lockfileVersion: 9.0\n', 'utf8');
  const rootPackageBytes = Buffer.from(JSON.stringify({ packageManager: 'pnpm@10.32.1' }), 'utf8');
  const declaration = {
    module: '@orangecode/core',
    root: 'packages/core',
    packageJsonBytes: Buffer.from('{"name":"@orangecode/core"}', 'utf8'),
  };
  const provenance = createDependencyProvenance({
    lockfileBytes,
    rootPackageJsonBytes: rootPackageBytes,
    declarations: [declaration],
  });
  assert.equal(provenance.nodeModulesSource, 'host');
  assert.equal(provenance.lockfile.sha256, sha256(lockfileBytes));
  assert.equal(provenance.lockfile.bytes, lockfileBytes.length);
  assert.deepEqual(describePackageManager({ packageManager: 'pnpm@10.32.1' }), {
    field: 'pnpm@10.32.1',
    name: 'pnpm',
    version: '10.32.1',
  });
  assert.throws(() => describePackageManager({}), /declares no usable packageManager/);
  assert.throws(() => createDependencyProvenance({ lockfileBytes: Buffer.alloc(0), rootPackageJsonBytes: rootPackageBytes }), /lockfile is empty/);

  const arm = packageRecord('B', [fileRecord('benchmarks/apps/arm-b/README.md', 'b')]);
  const core = moduleRecord('@orangecode/core', 'packages/core', [
    fileRecord('packages/core/package.json', '{"name":"@orangecode/core"}'),
  ]);
  // A declaration for a module the manifest does not freeze is refused at seal time.
  assert.throws(
    () => createManifest({ sourceCommit: COMMIT, sourceRef: 'HEAD', packages: [arm], dependencyProvenance: provenance }),
    /declares @orangecode\/core at packages\/core but the manifest freezes nothing there/,
  );
  const sealed = createManifest({ sourceCommit: COMMIT, sourceRef: 'HEAD', packages: [arm, core], dependencyProvenance: provenance });
  assert.equal(verifyManifest(sealed).dependencyProvenance.lockfile.sha256, provenance.lockfile.sha256);
  // Reordering the declarations never changes the sealed bytes.
  const reordered = createManifest({
    sourceCommit: COMMIT,
    sourceRef: 'HEAD',
    packages: [core, arm],
    dependencyProvenance: { ...provenance, declarations: [...provenance.declarations] },
  });
  assert.equal(serializeManifest(reordered), serializeManifest(sealed));
  // A provenance record modified after sealing is a tampered manifest.
  const altered = structuredClone(sealed);
  altered.dependencyProvenance.declarations[0].declarations.sha256 = 'd'.repeat(64);
  assert.throws(() => verifyManifest(altered), /self hash does not match/);
  // A manifest without provenance stays valid evidence: older snapshots are not refused.
  const legacy = structuredClone(sealed);
  delete legacy.dependencyProvenance;
  delete legacy.manifestSha256;
  legacy.manifestSha256 = manifestDigest(legacy);
  assert.equal(verifyManifest(legacy).dependencyProvenance, undefined);
  assert.equal(createManifest({ sourceCommit: COMMIT, sourceRef: 'HEAD', packages: [arm] }).dependencyProvenance, undefined);
});

test('the frozen manifest records the lockfile, the package manager and the declarations', async (t) => {
  if (!gitAvailable) return t.skip('git history is not available in this checkout');
  const scratch = await scratchDirectory(t);
  const frozen = await freezeSnapshot({ outDir: join(scratch, 'snapshot') });
  const provenance = frozen.manifest.dependencyProvenance;
  assert.ok(provenance, 'freeze must record dependency provenance');
  assert.equal(provenance.schemaVersion, '1.0');
  assert.equal(provenance.nodeModulesSource, 'host');
  // The lockfile is recorded by hash and never copied into the snapshot.
  const lockBytes = await readFile(join(REPOSITORY_ROOT, 'pnpm-lock.yaml'));
  assert.equal(provenance.lockfile.path, 'pnpm-lock.yaml');
  assert.equal(provenance.lockfile.sha256, sha256(lockBytes));
  assert.equal(provenance.lockfile.bytes, lockBytes.length);
  assert.equal(await stat(join(scratch, 'snapshot', 'pnpm-lock.yaml')).then(() => true, () => false), false);
  const rootPackage = JSON.parse(await readFile(join(REPOSITORY_ROOT, 'package.json'), 'utf8'));
  assert.deepEqual(provenance.packageManager, describePackageManager(rootPackage));
  assert.equal(provenance.packageManager.version, rootPackage.packageManager.slice('pnpm@'.length));
  // One declaration record per frozen node module, computed from the frozen bytes.
  assert.deepEqual(provenance.declarations.map((entry) => entry.root), ['packages/core', 'packages/orangeview']);
  for (const entry of provenance.declarations) {
    const module = frozen.manifest.linkedModules.find((candidate) => candidate.root === entry.root);
    const recorded = module.files.find((file) => file.path === entry.packageJson.path);
    assert.equal(entry.packageJson.sha256, recorded.sha256);
    assert.equal(entry.packageJson.bytes, recorded.bytes);
    const archive = frozen.packages.find((pkg) => pkg.root === entry.root);
    const frozenBytes = readTar(archive.archiveBuffer).find((file) => file.path === entry.packageJson.path).data;
    assert.equal(entry.declarations.sha256, dependencyDeclarationSummary(JSON.parse(frozenBytes.toString('utf8'))).sha256);
    assert.equal(
      entry.declarations.total,
      Object.values(entry.declarations.sections).reduce((sum, count) => sum + count, 0),
    );
  }
  // node_modules is never frozen; only the declarations are recorded.
  for (const module of frozen.manifest.linkedModules) {
    assert.equal(module.files.some((file) => file.path.split('/').includes('node_modules')), false);
  }
  assert.equal(verifyManifest(frozen.manifest).dependencyProvenance.lockfile.sha256, provenance.lockfile.sha256);
  const second = await freezeSnapshot({ outDir: join(scratch, 'second') });
  assert.equal(second.manifestText, frozen.manifestText);
  assert.equal(second.summary.dependencyProvenance.lockfile.sha256, provenance.lockfile.sha256);
});

test('the dependency provenance of a fresh snapshot holds on the host it was frozen from', async (t) => {
  if (!gitAvailable) return t.skip('git history is not available in this checkout');
  // The assertion needs both the workspace packages and the arm frontend installed; a fresh
  // CI checkout has the former but not the latter, so the premise must be checked explicitly.
  const installed = async (path) => stat(join(REPOSITORY_ROOT, path)).then((info) => info.isDirectory(), () => false);
  if (!(await installed('packages/core/node_modules')) || !(await installed('benchmarks/apps/arm-b/frontend/node_modules'))) {
    return t.skip('the host dependency cache is not fully installed in this checkout');
  }
  const scratch = await scratchDirectory(t);
  const frozen = await freezeSnapshot({ outDir: join(scratch, 'snapshot') });
  const unpackedRoot = join(scratch, 'work');
  for (const pkg of frozen.packages) await extractTar(pkg.archiveBuffer, unpackedRoot);
  const record = await verifyDependencyProvenance({
    manifest: frozen.manifest,
    repositoryRoot: REPOSITORY_ROOT,
    unpackedRoot,
    scope: 'full',
    armRoot: 'benchmarks/apps/arm-b',
  });
  assert.equal(record.status, DEPENDENCY_PROVENANCE_VERIFIED);
  assert.deepEqual(record.problems, []);
  assert.equal(record.lockfile.matches, true);
  assert.equal(record.packageManager.matches, true);
  assert.deepEqual(record.declarations.map((entry) => entry.status), ['match', 'match']);
  assert.deepEqual(record.nodeModules.map((entry) => entry.present), [true, true, true]);
  assert.ok(record.nodeModules.every((entry) => entry.missing.length === 0));
});

test('a matching provenance verifies and only covers what the scope resolves', async (t) => {
  const fixture = await provenanceFixture(t);
  const record = await checkProvenance(fixture);
  assert.equal(record.status, DEPENDENCY_PROVENANCE_VERIFIED);
  assert.deepEqual(record.problems, []);
  assert.equal(record.nodeModulesRequired, true);
  assert.equal(record.lockfile.actualSha256, sha256(fixture.lockfileBytes));
  assert.deepEqual(record.declarations.map((entry) => entry.status), ['match', 'match']);
  assert.deepEqual(record.nodeModules.map((entry) => entry.subject), [
    'module @orangecode/core',
    'module @orangecode/orangeview',
    'arm benchmarks/apps/arm-b frontend',
  ]);
  // workspace: siblings and file: targets are frozen, never taken from the host.
  assert.deepEqual(record.nodeModules[1].declared, ['zod']);
  assert.deepEqual(
    hostedDependencyNames({
      dependencies: { a: '1.0.0', b: 'workspace:*', c: 'file:../x', d: 'link:../y' },
    }, ['dependencies', 'devDependencies']),
    ['a'],
  );
  assert.deepEqual(
    hostedDependencyNames({ dependencies: { vue: '3.5.42' }, devDependencies: { vite: '8.0.16' } }, FRONTEND_DEPENDENCY_SECTIONS),
    ['vite', 'vue'],
  );
  // The backend scope resolves no node dependency, so it checks none.
  const backend = await checkProvenance(fixture, { scope: 'backend' });
  assert.equal(backend.status, DEPENDENCY_PROVENANCE_VERIFIED);
  assert.deepEqual(backend.nodeModules, []);
  assert.equal(backend.nodeModulesRequired, false);
});

test('a host lockfile that drifted from the frozen hash is refused', async (t) => {
  const fixture = await provenanceFixture(t);
  await writeFile(join(fixture.repositoryRoot, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n# host drift\n');
  await assert.rejects(
    () => checkProvenance(fixture),
    (error) => error instanceof RefusalError
      && /pnpm-lock\.yaml is [0-9a-f]{64} but the snapshot was frozen against/.test(error.message)
      && error.details.dependencyProvenance.status === DEPENDENCY_PROVENANCE_MISMATCH
      && error.details.dependencyProvenance.lockfile.matches === false
      && error.details.dependencyProvenance.lockfile.expectedSha256 === fixture.provenance.lockfile.sha256,
  );
  // A host without the lockfile at all cannot be compared and is refused as well.
  await rm(join(fixture.repositoryRoot, 'pnpm-lock.yaml'), { force: true });
  await assert.rejects(() => checkProvenance(fixture), /has no pnpm-lock\.yaml/);
});

test('a host package manager that moved away from the frozen one is refused', async (t) => {
  const fixture = await provenanceFixture(t);
  await writeFile(
    join(fixture.repositoryRoot, 'package.json'),
    JSON.stringify({ name: 'ocf', packageManager: 'pnpm@11.0.0' }),
  );
  await assert.rejects(
    () => checkProvenance(fixture),
    (error) => error instanceof RefusalError
      && /the host pins pnpm@11\.0\.0 but the snapshot recorded pnpm@10\.32\.1/.test(error.message)
      && error.details.dependencyProvenance.packageManager.matches === false,
  );
});

test('dependency declarations that changed after the freeze are refused', async (t) => {
  const fixture = await provenanceFixture(t);
  await writeFile(
    join(fixture.unpackedRoot, 'packages/core/package.json'),
    JSON.stringify({ name: '@orangecode/core', dependencies: { ajv: '9.9.9' } }),
  );
  await assert.rejects(
    () => checkProvenance(fixture),
    (error) => error instanceof RefusalError
      && /the dependency declarations of packages\/core changed after the freeze/.test(error.message)
      && /is not the file the manifest recorded/.test(error.message)
      && error.details.dependencyProvenance.declarations[0].status === DEPENDENCY_PROVENANCE_MISMATCH,
  );
  // A frozen node module the provenance never attested is unattributed, not exempt.
  const fixture2 = await provenanceFixture(t);
  fixture2.manifest = {
    ...fixture2.manifest,
    dependencyProvenance: createDependencyProvenance({
      lockfileBytes: fixture2.lockfileBytes,
      rootPackageJsonBytes: fixture2.rootPackageBytes,
      declarations: [{ module: '@orangecode/core', root: 'packages/core', packageJsonBytes: fixture2.corePackageBytes }],
    }),
  };
  await assert.rejects(
    () => checkProvenance(fixture2),
    /freezes the node module packages\/orangeview without a dependency declaration record/,
  );
});

test('missing node_modules fail the provenance check closed', async (t) => {
  const fixture = await provenanceFixture(t);
  await rm(join(fixture.repositoryRoot, 'packages/core/node_modules'), { recursive: true, force: true });
  await assert.rejects(
    () => checkProvenance(fixture),
    (error) => error instanceof RefusalError
      && /the host has no installed dependencies for packages\/core/.test(error.message)
      && error.details.dependencyProvenance.nodeModules[0].present === false
      && error.details.dependencyProvenance.nodeModules[0].missing.includes('ajv'),
  );
  // A directory that exists but lost one dependency is incomplete, not installed.
  const partial = await provenanceFixture(t);
  await rm(join(partial.repositoryRoot, 'packages/orangeview/node_modules/zod'), { recursive: true, force: true });
  await assert.rejects(
    () => checkProvenance(partial),
    (error) => error instanceof RefusalError
      && /the host dependencies of packages\/orangeview are incomplete: zod/.test(error.message),
  );
  // The frontend build of the full scope needs its installed toolchain too.
  const frontend = await provenanceFixture(t);
  await rm(join(frontend.repositoryRoot, frontend.armRoot, 'frontend/node_modules'), { recursive: true, force: true });
  await assert.rejects(
    () => checkProvenance(frontend),
    (error) => error instanceof RefusalError
      && /the host has no installed frontend dependencies for benchmarks\/apps\/arm-b/.test(error.message),
  );
  // The backend scope resolves no node dependency, so the same host still verifies.
  assert.equal((await checkProvenance(frontend, { scope: 'backend' })).status, DEPENDENCY_PROVENANCE_VERIFIED);
});

test('a legacy snapshot without provenance is recorded as not_recorded', async (t) => {
  const scratch = await scratchDirectory(t);
  const fixture = await provenanceFixture(t);
  // Nothing to compare: an empty host and an empty tree are not evidence of drift.
  const record = await verifyDependencyProvenance({
    manifest: { linkedModules: fixture.manifest.linkedModules },
    repositoryRoot: join(scratch, 'empty-host'),
    unpackedRoot: join(scratch, 'empty-tree'),
    scope: 'full',
    armRoot: fixture.armRoot,
  });
  assert.equal(record.status, DEPENDENCY_PROVENANCE_UNRECORDED);
  assert.notEqual(record.status, DEPENDENCY_PROVENANCE_VERIFIED);
  assert.match(record.reason, /no dependency provenance/);
  assert.equal(record.lockfile, null);
  assert.equal(record.packageManager, null);
  assert.deepEqual(record.declarations, []);
  assert.deepEqual(record.problems, []);

  // Through the runner: a legacy snapshot still unpacks and verifies its hashes, and the
  // record says plainly that its dependencies were never pinned.
  const legacy = await writeSnapshot(scratch, {
    files: [{ path: 'backend/cmd/server/main.go', data: 'package main\n' }],
  });
  assert.equal(legacy.manifest.dependencyProvenance, undefined);
  verifyManifest(legacy.manifest);
  const emptyBin = join(scratch, 'bin');
  await mkdir(emptyBin, { recursive: true });
  const originalPath = process.env.PATH;
  process.env.PATH = emptyBin;
  try {
    const result = await runAcceptance({
      manifest: legacy.manifestPath,
      arm: 'B',
      out: join(scratch, 'evidence'),
      scope: 'full',
    });
    assert.equal(result.exitCode, 3);
    assert.equal(result.acceptance.dependencyProvenance.status, DEPENDENCY_PROVENANCE_UNRECORDED);
    assert.match(result.acceptance.dependencyProvenance.reason, /no dependency provenance/);
    // The run is refused for its toolchain, not for a dependency it never checked.
    assert.match(result.acceptance.refusal.message, /required tools are unavailable/);
    assert.ok(result.acceptance.limits.some((limit) => /records no dependency provenance/.test(limit)));
    assert.equal(result.acceptance.formal, false);
    assert.equal(result.acceptance.independentReview, 'not_performed');
  } finally {
    process.env.PATH = originalPath;
  }
});

test('a refused provenance still reaches the acceptance record', async (t) => {
  const scratch = await scratchDirectory(t);
  const files = [{ path: 'backend/cmd/server/main.go', data: 'package main\n' }];
  const root = 'benchmarks/apps/arm-b';
  const entries = files.map((file) => ({
    path: root + '/' + file.path,
    data: Buffer.from(file.data, 'utf8'),
    mode: 0o644,
  }));
  const archive = createTar(entries);
  const records = entries.map((entry) => ({
    path: entry.path,
    bytes: entry.data.length,
    mode: '100644',
    sha256: sha256(entry.data),
  }));
  const packageJsonBytes = Buffer.from(JSON.stringify({ name: '@orangecode/core' }), 'utf8');
  const moduleArchive = createTar([
    { path: 'packages/core/package.json', data: packageJsonBytes, mode: 0o644 },
  ]);
  const packages = [
    {
      kind: 'arm',
      label: 'B',
      root,
      archiveName: 'arm-b.tar',
      files: records,
      excluded: [],
      totalBytes: records.reduce((sum, file) => sum + file.bytes, 0),
      archiveSha256: sha256(archive),
      archiveBytes: archive.length,
      contentSha256: contentDigest(records),
    },
    {
      kind: 'linked',
      module: '@orangecode/core',
      root: 'packages/core',
      archiveName: 'linked-core.tar',
      files: [{ path: 'packages/core/package.json', bytes: packageJsonBytes.length, mode: '100644', sha256: sha256(packageJsonBytes) }],
      excluded: [],
      totalBytes: packageJsonBytes.length,
      archiveSha256: sha256(moduleArchive),
      archiveBytes: moduleArchive.length,
      contentSha256: contentDigest([
        { path: 'packages/core/package.json', bytes: packageJsonBytes.length, mode: '100644', sha256: sha256(packageJsonBytes) },
      ]),
    },
  ];
  const provenance = createDependencyProvenance({
    lockfileBytes: Buffer.from('lockfileVersion: 9.0\n', 'utf8'),
    rootPackageJsonBytes: Buffer.from(JSON.stringify({ packageManager: 'pnpm@10.32.1' }), 'utf8'),
    declarations: [{ module: '@orangecode/core', root: 'packages/core', packageJsonBytes }],
  });
  const manifest = createManifest({ sourceCommit: COMMIT, sourceRef: 'HEAD', packages, dependencyProvenance: provenance });
  await mkdir(scratch, { recursive: true });
  await writeFile(join(scratch, 'arm-b.tar'), archive);
  await writeFile(join(scratch, 'linked-core.tar'), moduleArchive);
  const manifestPath = join(scratch, 'manifest.json');
  await writeFile(manifestPath, serializeManifest(manifest));

  const result = await runAcceptance({ manifest: manifestPath, arm: 'B', out: join(scratch, 'evidence'), scope: 'full' });
  assert.equal(result.exitCode, 3);
  assert.equal(result.acceptance.status, 'refused');
  // This host has no matching lockfile at the frozen hash, so the run is refused on it.
  assert.match(result.acceptance.refusal.message, /dependency provenance does not hold on this host/);
  const recorded = result.acceptance.dependencyProvenance;
  assert.equal(recorded.status, DEPENDENCY_PROVENANCE_MISMATCH);
  assert.equal(recorded.lockfile.matches, false);
  assert.ok(recorded.problems.length > 0);
  assert.ok(result.acceptance.refusal.details.dependencyProvenance);
  assert.equal(result.acceptance.formal, false);
  assert.equal(result.acceptance.independentReview, 'not_performed');
  // Nothing was built: a refused provenance never reaches the build stage.
  assert.equal(result.acceptance.suite, null);
  assert.equal(result.acceptance.environment, null);
  assert.equal(await stat(join(scratch, 'evidence', 'backend-build.log')).then(() => true, () => false), false);
});

// ------------------------------------------------------------ verify CLI ----

/** Runs main() and returns what it printed, without polluting the test log. */
async function captureMain(argv) {
  const { log, error } = console;
  const out = [];
  const err = [];
  console.log = (...args) => out.push(args.join(' '));
  console.error = (...args) => err.push(args.join(' '));
  let code;
  try {
    code = await main(argv);
  } finally {
    console.log = log;
    console.error = error;
  }
  return { code, stdout: out.join('\n'), stderr: err.join('\n') };
}

/**
 * Writes a complete snapshot: arm B, one linked module and, when requested, a sealed
 * dependency provenance record. Returns everything a verify test needs to tamper with it.
 */
async function writeVerifiableSnapshot(directory, { provenance = true } = {}) {
  const root = 'benchmarks/apps/arm-b';
  const armEntries = [
    { path: root + '/README.md', data: Buffer.from('arm b\n', 'utf8') },
    { path: root + '/backend/go.mod', data: Buffer.from('module arm-b\n', 'utf8') },
  ];
  const armRecords = armEntries.map((entry) => ({
    path: entry.path,
    bytes: entry.data.length,
    mode: '100644',
    sha256: sha256(entry.data),
  }));
  const armArchive = createTar(armEntries.map((entry) => ({ path: entry.path, data: entry.data, mode: 0o644 })));
  const packageJsonBytes = Buffer.from(JSON.stringify({ name: '@orangecode/core' }), 'utf8');
  const moduleRecords = [{
    path: 'packages/core/package.json',
    bytes: packageJsonBytes.length,
    mode: '100644',
    sha256: sha256(packageJsonBytes),
  }];
  const moduleArchive = createTar([{ path: 'packages/core/package.json', data: packageJsonBytes, mode: 0o644 }]);
  const base = {
    excluded: [],
    kind: 'arm',
    label: 'B',
    root,
    archiveName: 'arm-b.tar',
    files: armRecords,
    totalBytes: armRecords.reduce((sum, file) => sum + file.bytes, 0),
    archiveSha256: sha256(armArchive),
    archiveBytes: armArchive.length,
    contentSha256: contentDigest(armRecords),
  };
  const module = {
    kind: 'linked',
    module: '@orangecode/core',
    root: 'packages/core',
    archiveName: 'linked-core.tar',
    files: moduleRecords,
    excluded: [],
    totalBytes: packageJsonBytes.length,
    archiveSha256: sha256(moduleArchive),
    archiveBytes: moduleArchive.length,
    contentSha256: contentDigest(moduleRecords),
  };
  const dependencyProvenance = provenance
    ? createDependencyProvenance({
      lockfileBytes: Buffer.from('lockfileVersion: 9.0\n', 'utf8'),
      rootPackageJsonBytes: Buffer.from(JSON.stringify({ packageManager: 'pnpm@10.32.1' }), 'utf8'),
      declarations: [{ module: '@orangecode/core', root: 'packages/core', packageJsonBytes }],
    })
    : undefined;
  const manifest = createManifest({ sourceCommit: COMMIT, sourceRef: 'HEAD', packages: [base, module], dependencyProvenance });
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, 'arm-b.tar'), armArchive);
  await writeFile(join(directory, 'linked-core.tar'), moduleArchive);
  const manifestPath = join(directory, 'manifest.json');
  await writeFile(manifestPath, serializeManifest(manifest));
  return { manifest, manifestPath, armArchive, armRecords, root, directory };
}

/** Re-seals a modified manifest so only the intended check can fail. */
function reseal(manifest) {
  const copy = structuredClone(manifest);
  delete copy.manifestSha256;
  copy.manifestSha256 = manifestDigest(copy);
  return copy;
}

test('verify passes a complete snapshot, writes nothing and reports deterministically', async (t) => {
  const scratch = await scratchDirectory(t);
  const snapshot = join(scratch, 'snapshot');
  const written = await writeVerifiableSnapshot(snapshot);
  const before = (await readdir(snapshot)).sort();

  const first = await captureMain(['verify', '--manifest', written.manifestPath, '--json']);
  const second = await captureMain(['verify', '--manifest', written.manifestPath, '--json']);
  assert.equal(first.code, 0);
  assert.equal(first.stderr, '');
  // Determinism: two runs print byte-identical JSON, with no timestamp or host path inside.
  assert.equal(first.stdout, second.stdout);
  assert.doesNotMatch(first.stdout, /\d{4}-\d\d-\d\dT/);
  assert.equal(first.stdout.includes(scratch), false);

  const report = JSON.parse(first.stdout);
  assert.equal(report.schemaVersion, VERIFICATION_SCHEMA_VERSION);
  assert.equal(report.kind, VERIFICATION_KIND);
  assert.equal(report.status, 'pass');
  assert.deepEqual(report.problems, []);
  assert.equal(report.manifest.file, 'manifest.json');
  assert.equal(report.manifest.sha256, sha256(Buffer.from(serializeManifest(written.manifest), 'utf8')));
  assert.equal(report.manifest.selfSha256, written.manifest.manifestSha256);
  assert.equal(report.sourceCommit, COMMIT);
  for (const check of report.checks) {
    assert.equal(check.status, 'pass', check.id + ' should pass');
  }
  assert.deepEqual(report.checks.map((check) => check.id), [
    'manifest.selfHash',
    'manifest.records',
    'packages.archives',
    'packages.contents',
    'packages.paths',
    'dependencyProvenance',
  ]);
  assert.equal(report.packages.length, 2);
  const [arm, module] = report.packages;
  assert.equal(arm.kind, 'arm');
  assert.equal(arm.label, 'B');
  assert.equal(arm.status, 'pass');
  assert.equal(arm.verifiedFiles, arm.files);
  assert.equal(arm.verifiedBytes, written.armRecords.reduce((sum, file) => sum + file.bytes, 0));
  assert.equal(module.kind, 'module');
  assert.equal(module.label, '@orangecode/core');
  assert.equal(module.status, 'pass');
  assert.equal(module.verifiedFiles, module.files);
  // Recorded provenance: the lockfile hash format and the declarations are checked offline.
  assert.equal(report.dependencyProvenance.status, 'recorded');
  assert.match(report.dependencyProvenance.lockfile.sha256, /^[0-9a-f]{64}$/);
  assert.equal(report.dependencyProvenance.lockfile.path, 'pnpm-lock.yaml');
  assert.equal(report.dependencyProvenance.packageManager.field, 'pnpm@10.32.1');
  assert.deepEqual(report.dependencyProvenance.declarations.map((entry) => entry.root), ['packages/core']);

  // Text output is deterministic too and names each check.
  const text = await captureMain(['verify', '--manifest', written.manifestPath]);
  assert.equal(text.code, 0);
  assert.match(text.stdout, /^verify: pass \(0 problems\)$/m);
  assert.match(text.stdout, /dependencyProvenance: recorded/);
  assert.equal(text.stdout.includes(scratch), false);

  // No writes: the snapshot directory is untouched and no scratch file appeared beside it.
  assert.deepEqual((await readdir(snapshot)).sort(), before);
  assert.deepEqual(await readdir(scratch), ['snapshot']);
});

test('verify refuses a tampered archive and names the reason', async (t) => {
  const scratch = await scratchDirectory(t);
  const snapshot = join(scratch, 'snapshot');
  const written = await writeVerifiableSnapshot(snapshot);
  const archivePath = join(snapshot, 'arm-b.tar');
  const original = await readFile(archivePath);
  const tampered = Buffer.from(original);
  tampered[tampered.length - 1] = tampered[tampered.length - 1] ^ 0x01;
  await writeFile(archivePath, tampered);

  const result = await captureMain(['verify', '--manifest', written.manifestPath]);
  assert.equal(result.code, 3);
  assert.match(result.stdout, /^verify: refused \(1 problems\)$/m);
  assert.match(result.stdout, /^refused: arm B archive sha256 mismatch: the package was modified$/m);
  assert.match(result.stdout, /check packages\.archives: refused/);
  assert.match(result.stdout, /arm B: refused/);
  // The untouched linked module still reports its own verified result.
  assert.match(result.stdout, /module @orangecode\/core: pass/);

  // A shorter archive keeps the byte length check separate from the hash check.
  await writeFile(archivePath, original.subarray(0, original.length - 16));
  const short = await captureMain(['verify', '--manifest', written.manifestPath]);
  assert.equal(short.code, 3);
  assert.match(short.stdout, /refused: arm B archive length mismatch: expected \d+, got \d+/);
  assert.match(short.stdout, /refused: arm B archive sha256 mismatch/);
});

test('verify refuses a tampered self hash and a wrong recorded byte length', async (t) => {
  const scratch = await scratchDirectory(t);
  const snapshot = join(scratch, 'snapshot');
  const written = await writeVerifiableSnapshot(snapshot);
  const manifestPath = join(snapshot, 'manifest.json');
  const sealedText = await readFile(manifestPath, 'utf8');
  const manifest = JSON.parse(sealedText);

  // A file record edited after sealing: the self hash no longer matches, and it is the only reason.
  const alteredFile = structuredClone(manifest);
  alteredFile.arms[0].files[0].sha256 = 'd'.repeat(64);
  await writeFile(manifestPath, JSON.stringify(alteredFile, null, 2) + '\n');
  const selfHash = await captureMain(['verify', '--manifest', manifestPath]);
  assert.equal(selfHash.code, 3);
  // Both consequences are listed: the self hash no longer matches and the recorded file
  // hash no longer describes the archive entry.
  assert.equal((selfHash.stdout.match(/^refused: /gm) ?? []).length, 2);
  assert.match(selfHash.stdout, /^refused: manifest self hash does not match: the manifest was modified after sealing$/m);
  assert.match(selfHash.stdout, /^refused: arm B archive entries do not match the recorded file list: sha256 mismatch /m);
  assert.match(selfHash.stdout, /check manifest\.selfHash: refused/);
  assert.match(selfHash.stdout, /check packages\.contents: refused/);

  // A manifest sealed with a wrong archive byte count: the archive is otherwise intact.
  const wrongBytes = structuredClone(manifest);
  wrongBytes.arms[0].archive.bytes = wrongBytes.arms[0].archive.bytes + 1;
  await writeFile(manifestPath, serializeManifest(reseal(wrongBytes)));
  const bytes = await captureMain(['verify', '--manifest', manifestPath]);
  assert.equal(bytes.code, 3);
  assert.match(bytes.stdout, /^refused: arm B archive length mismatch: expected \d+, got \d+$/m);
  assert.equal(bytes.stdout.includes('sha256 mismatch'), false);
  await writeFile(manifestPath, sealedText);
});

test('verify lists every reason at once', async (t) => {
  const scratch = await scratchDirectory(t);
  const snapshot = join(scratch, 'snapshot');
  const written = await writeVerifiableSnapshot(snapshot);
  // Tamper the archive and the manifest self hash together.
  const manifest = structuredClone(written.manifest);
  manifest.sourceRef = 'refs/heads/other';
  await writeFile(join(snapshot, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  const archivePath = join(snapshot, 'arm-b.tar');
  const tampered = Buffer.from(await readFile(archivePath));
  tampered[0] = tampered[0] ^ 0xff;
  await writeFile(archivePath, tampered);

  const result = await captureMain(['verify', '--manifest', written.manifestPath]);
  assert.equal(result.code, 3);
  const report = JSON.parse((await captureMain(['verify', '--manifest', written.manifestPath, '--json'])).stdout);
  assert.equal(report.status, 'refused');
  assert.equal(report.problems.length >= 2, true);
  assert.equal((result.stdout.match(/^refused: /gm) ?? []).length, report.problems.length);
  assert.equal(report.problems.some((line) => /self hash does not match/.test(line)), true);
  assert.equal(report.problems.some((line) => /archive sha256 mismatch/.test(line)), true);
});

test('verify passes a legacy snapshot and marks its provenance not_recorded', async (t) => {
  const scratch = await scratchDirectory(t);
  const snapshot = join(scratch, 'snapshot');
  const written = await writeVerifiableSnapshot(snapshot, { provenance: false });
  assert.equal(written.manifest.dependencyProvenance, undefined);

  const json = await captureMain(['verify', '--manifest', written.manifestPath, '--json']);
  assert.equal(json.code, 0);
  const report = JSON.parse(json.stdout);
  assert.equal(report.status, 'pass');
  assert.deepEqual(report.problems, []);
  assert.equal(report.dependencyProvenance.status, DEPENDENCY_PROVENANCE_UNRECORDED);
  assert.equal(report.dependencyProvenance.lockfile, null);
  assert.equal(report.dependencyProvenance.packageManager, null);
  assert.deepEqual(report.dependencyProvenance.declarations, []);
  assert.match(report.dependencyProvenance.note, /records no dependency provenance/);
  // Never read as a verified dependency set: no field and no check claims "verified".
  assert.equal(report.checks.some((check) => check.status === DEPENDENCY_PROVENANCE_VERIFIED), false);
  assert.equal(report.checks.some((check) => check.status === 'pass' && check.id === 'dependencyProvenance'), false);
  const provenanceCheck = report.checks.find((check) => check.id === 'dependencyProvenance');
  assert.equal(provenanceCheck.status, DEPENDENCY_PROVENANCE_UNRECORDED);
  for (const check of report.checks.filter((entry) => entry.id !== 'dependencyProvenance')) {
    assert.equal(check.status, 'pass', check.id + ' should pass');
  }

  const text = await captureMain(['verify', '--manifest', written.manifestPath]);
  assert.equal(text.code, 0);
  assert.match(text.stdout, /check dependencyProvenance: not_recorded/);
  assert.match(text.stdout, /dependencyProvenance: not_recorded -- this snapshot records no dependency provenance/);
});

test('verify refuses archive names and entries that escape their root', async (t) => {
  const scratch = await scratchDirectory(t);
  const snapshot = join(scratch, 'snapshot');
  const written = await writeVerifiableSnapshot(snapshot);
  const manifestPath = join(snapshot, 'manifest.json');
  const sealedText = await readFile(manifestPath, 'utf8');

  // 1. An archive name that leaves the snapshot directory, re-sealed so only the path fails.
  const escapingName = structuredClone(written.manifest);
  escapingName.arms[0].archive.path = '../escape.tar';
  await writeFile(manifestPath, serializeManifest(reseal(escapingName)));
  const named = await captureMain(['verify', '--manifest', manifestPath]);
  assert.equal(named.code, 3);
  assert.match(named.stdout, /^refused: arm B archive name escapes the snapshot directory: "\.\.\/escape\.tar"$/m);
  assert.match(named.stdout, /check packages\.paths: refused/);
  await writeFile(manifestPath, sealedText);

  // 2. An archive entry that traverses out of the extraction root, re-sealed with its real hash.
  const traversing = renameEntry(written.armArchive, '../../escape.txt');
  const escapeDir = join(scratch, 'escape');
  await mkdir(escapeDir, { recursive: true });
  await writeFile(join(escapeDir, 'arm-b.tar'), traversing);
  await writeFile(join(escapeDir, 'linked-core.tar'), await readFile(join(snapshot, 'linked-core.tar')));
  const escapeManifest = structuredClone(written.manifest);
  escapeManifest.arms[0].archive.sha256 = sha256(traversing);
  escapeManifest.arms[0].archive.bytes = traversing.length;
  const escapePath = join(escapeDir, 'manifest.json');
  await writeFile(escapePath, serializeManifest(reseal(escapeManifest)));
  const entry = await captureMain(['verify', '--manifest', escapePath]);
  assert.equal(entry.code, 3);
  assert.match(entry.stdout, /^refused: arm B archive cannot be read safely: archive entry path is unsafe: \.\.\/\.\.\/escape\.txt$/m);
  assert.match(entry.stdout, /check packages\.paths: refused/);

  // 3. An archive that is a symlink to a file outside the snapshot directory.
  const linkDir = join(scratch, 'linked');
  await mkdir(linkDir, { recursive: true });
  await writeFile(join(scratch, 'outside.tar'), written.armArchive);
  await symlink(join('..', 'outside.tar'), join(linkDir, 'arm-b.tar'));
  await writeFile(join(linkDir, 'linked-core.tar'), await readFile(join(snapshot, 'linked-core.tar')));
  await writeFile(join(linkDir, 'manifest.json'), sealedText);
  const linked = await captureMain(['verify', '--manifest', join(linkDir, 'manifest.json')]);
  assert.equal(linked.code, 3);
  assert.match(linked.stdout, /^refused: arm B archive resolves outside the snapshot directory: arm-b\.tar$/m);
  assert.match(linked.stdout, /check packages\.paths: refused/);
});

test('verify reports a missing manifest and invalid JSON as refusals', async (t) => {
  const scratch = await scratchDirectory(t);
  const missing = await captureMain(['verify', '--manifest', join(scratch, 'absent.json')]);
  assert.equal(missing.code, 3);
  assert.match(missing.stdout, /^refused: cannot read the snapshot manifest: absent\.json$/m);

  const broken = join(scratch, 'broken.json');
  await writeFile(broken, '{"kind": "ocf-cms-arm-snapshot",');
  const invalid = await captureMain(['verify', '--manifest', broken, '--json']);
  assert.equal(invalid.code, 3);
  const report = JSON.parse(invalid.stdout);
  assert.equal(report.status, 'refused');
  assert.match(report.problems[0], /not valid JSON/);
  assert.equal(report.manifest.sha256, sha256(Buffer.from('{"kind": "ocf-cms-arm-snapshot",', 'utf8')));
});

test('verify rejects unknown flags as usage errors and leaves run as the default', async (t) => {
  const scratch = await scratchDirectory(t);
  const manifestPath = join(scratch, 'manifest.json');
  for (const argv of [
    ['verify'],
    ['verify', '--json'],
    ['verify', '--manifest'],
    ['verify', '--manifest', ''],
    ['verify', '--manifest', manifestPath, '--arm', 'B'],
    ['verify', '--manifest', manifestPath, '--out', scratch],
    ['verify', '--manifest', manifestPath, '--json=1'],
    ['verify', '--bogus'],
  ]) {
    const result = await captureMain(argv);
    assert.equal(result.code, 2, JSON.stringify(argv) + ' should be a usage error');
    assert.match(result.stderr, /Usage: node benchmarks\/evaluator\/independent\.mjs verify/);
    assert.equal(result.stdout, '');
  }
  const help = await captureMain(['verify', '--help']);
  assert.equal(help.code, 0);
  assert.match(help.stdout, /verify --manifest <manifest\.json> \[--json\]/);
  assert.match(help.stdout, /0  every check passed/);
  // The run subcommand still parses its own flags, explicitly and as the default.
  assert.equal(await quietly(() => main(['--help'])), 0);
  assert.equal(await quietly(() => main(['run', '--help'])), 0);
  assert.equal((await captureMain(['run', '--manifest', manifestPath, '--arm', 'Z', '--out', scratch])).code, 2);
  assert.equal((await captureMain(['verify', '--help'])).stderr, '');
});

