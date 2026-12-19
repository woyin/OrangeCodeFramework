
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import {
  DEPENDENCY_PROVENANCE_VERSION,
  MANIFEST_FILE_NAME,
  NODE_MODULES_SOURCE,
  TAR_BLOCK_BYTES,
  RefusalError,
  UsageError,
  assertSafeTarPath,
  contentDigest,
  createDependencyProvenance,
  createManifest,
  createTar,
  extractTar,
  freezeSnapshot,
  listFiles,
  main,
  manifestDigest,
  parseArgs,
  readTar,
  runProcess,
  serializeManifest,
  sha256,
  splitTarPath,
  tarChecksum,
  verifyDependencyProvenanceRecord,
  verifyExtractedTree,
  verifyManifest,
  verifyPackageRecord,
  selectArm,
} from '../../benchmarks/evaluator/freeze.mjs';

function tmp(t, prefix = 'ocf-freeze-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const HEX = 'a'.repeat(64);
const COMMIT = 'c'.repeat(40);

function provenance(overrides = {}) {
  return createDependencyProvenance({
    lockfileBytes: 'lockfileVersion: 9\n',
    rootPackageJsonBytes: JSON.stringify({ name: 'root', packageManager: 'pnpm@10.0.0', dependencies: { a: '1.0.0' } }),
    declarations: [{
      module: '@x/y',
      root: 'packages/y',
      packageJsonBytes: JSON.stringify({ name: '@x/y', dependencies: { b: 'workspace:*' } }),
    }],
    ...overrides,
  });
}

function packageSpec({ arm, module, root, files }) {
  const entries = files.map((file) => ({ path: file.path, mode: 0o644, data: file.data }));
  const archiveBuffer = createTar(entries);
  const records = files.map((file) => ({
    path: file.path,
    bytes: Buffer.byteLength(file.data),
    mode: '100644',
    sha256: sha256(file.data),
  }));
  return {
    kind: arm ? 'arm' : 'linked',
    label: arm,
    module,
    root,
    archiveName: arm ? 'arm-' + arm.toLowerCase() + '.tar' : 'linked-' + module.replace(/[^a-z0-9]+/gi, '-') + '.tar',
    files: records,
    excluded: [],
    totalBytes: records.reduce((sum, file) => sum + file.bytes, 0),
    archiveBuffer,
    archiveSha256: sha256(archiveBuffer),
    archiveBytes: archiveBuffer.length,
    contentSha256: contentDigest(records),
  };
}

function packageSpecs() {
  return [
    packageSpec({ arm: 'B', root: 'benchmarks/apps/arm-b', files: [{ path: 'benchmarks/apps/arm-b/main.go', data: 'package main\n' }] }),
    packageSpec({ module: '@x/y', root: 'packages/y', files: [{ path: 'packages/y/package.json', data: '{"name":"@x/y"}\n' }] }),
  ];
}

function baseManifest() {
  return createManifest({
    sourceCommit: COMMIT,
    sourceRef: 'HEAD',
    packages: packageSpecs(),
    dependencyProvenance: provenance(),
  });
}

function retype(tar, type) {
  const block = Buffer.from(tar.subarray(0, TAR_BLOCK_BYTES));
  const size = Number.parseInt(block.subarray(124, 136).toString('latin1').replace(/\\0/g, '').trim(), 8);
  const used = TAR_BLOCK_BYTES + Math.ceil(size / TAR_BLOCK_BYTES) * TAR_BLOCK_BYTES;
  block.fill(0x20, 148, 156);
  block.write(type, 156, 1, 'latin1');
  block.write(tarChecksum(block).toString(8).padStart(6, '0'), 148, 6, 'latin1');
  block.write('\0', 154, 1, 'latin1');
  block.write(' ', 155, 1, 'latin1');
  return Buffer.concat([block, tar.subarray(TAR_BLOCK_BYTES, used)]);
}

function paxRecord(key, value) {
  const tail = ' ' + key + '=' + value + '\n';
  let length = tail.length + 1;
  while (String(length).length + tail.length !== length) length += 1;
  return String(length) + tail;
}

test('parseArgs parses documented flags and rejects malformed usage', () => {
  assert.deepEqual(parseArgs([]), { revision: 'HEAD', out: undefined, force: false, json: false, help: false });
  assert.deepEqual(parseArgs(['--out', 'dir', '--revision', 'abc', '--force', '--json']), {
    revision: 'abc', out: 'dir', force: true, json: true, help: false,
  });
  assert.deepEqual(parseArgs(['--out=dir', '--revision=abc', '-h']), {
    revision: 'abc', out: 'dir', force: false, json: false, help: true,
  });
  for (const argv of [['--out'], ['--out='], ['--revision'], ['--force=1'], ['--json=x'], ['--help=1'], ['--bogus']]) {
    assert.throws(() => parseArgs(argv), UsageError, argv.join(' '));
  }
});

test('main maps usage, refusal and success paths to exit codes', async (t) => {
  const dir = tmp(t);
  const logs = [];
  const errors = [];
  const originalLog = console.log;
  const originalError = console.error;
  console.log = (...args) => logs.push(args.join(' '));
  console.error = (...args) => errors.push(args.join(' '));
  t.after(() => {
    console.log = originalLog;
    console.error = originalError;
  });

  assert.equal(await main(['--help']), 0);
  assert.match(logs.at(-1), /Usage: node benchmarks\/evaluator\/freeze\.mjs/);
  assert.equal(await main(['--nope']), 2);
  assert.match(errors.at(-1), /unknown option: --nope/);
  assert.equal(await main(['--revision', 'no-such-revision-xyz', '--out', join(dir, 'x')]), 3);
  assert.match(errors.at(-1), /^refused: cannot resolve git revision no-such-revision-xyz/);

  const plainOut = join(dir, 'cli-plain');
  const beforePlain = logs.length;
  assert.equal(await main(['--out', plainOut]), 0);
  assert.match(logs[beforePlain], /^frozen [0-9a-f]{40} into /);
  assert.ok(logs.slice(beforePlain).some((line) => /^  arm [BE]: \d+ files, archive /.test(line)));
  assert.equal(await main(['--out', plainOut]), 2);
  assert.match(errors.at(-1), /snapshot output already exists/);

  const jsonOut = join(dir, 'cli-json');
  assert.equal(await main(['--revision=HEAD', '--out=' + jsonOut, '--json']), 0);
  const summary = JSON.parse(logs.at(-1));
  assert.equal(summary.status, 'frozen');
  assert.ok(summary.arms.length > 0);
  assert.ok(summary.linkedModules.length > 0);
});

test('freezeSnapshot freezes HEAD deterministically and refuses unsafe targets', async (t) => {
  const dir = tmp(t);
  const outDir = join(dir, 'snap');
  const first = await freezeSnapshot({ revision: 'HEAD', outDir });
  assert.deepEqual(verifyManifest(first.manifest), first.manifest);
  assert.match(first.manifest.sourceCommit, /^[0-9a-f]{40}$/);
  assert.deepEqual(JSON.parse(readFileSync(join(outDir, MANIFEST_FILE_NAME), 'utf8')), first.manifest);
  assert.equal(first.summary.dependencyProvenance.packageManager.name, 'pnpm');
  assert.equal(first.manifest.dependencyProvenance.nodeModulesSource, NODE_MODULES_SOURCE);

  const second = await freezeSnapshot({ revision: 'HEAD', outDir: join(dir, 'snap2') });
  assert.equal(second.manifestText, first.manifestText);
  assert.deepEqual(second.summary.arms, first.summary.arms);

  const arm = first.manifest.arms[0];
  const pkg = first.packages.find((candidate) => candidate.archiveName === arm.archive.path);
  const extractDir = join(dir, 'extract');
  const entries = await extractTar(pkg.archiveBuffer, extractDir);
  assert.equal(entries.length, arm.files.length);
  assert.deepEqual(await verifyExtractedTree(extractDir, arm.files), {
    files: arm.files.length,
    bytes: arm.files.reduce((sum, file) => sum + file.bytes, 0),
  });

  await assert.rejects(freezeSnapshot({ revision: 'HEAD', outDir }), /snapshot output already exists/);
  const forced = await freezeSnapshot({ revision: 'HEAD', outDir, force: true });
  assert.equal(forced.manifestText, first.manifestText);

  const fileTarget = join(dir, 'file-target');
  writeFileSync(fileTarget, 'x');
  await assert.rejects(freezeSnapshot({ revision: 'HEAD', outDir: fileTarget, force: true }), /not a directory/);
});

test('splitTarPath and assertSafeTarPath enforce the ustar path limits', () => {
  assert.deepEqual(splitTarPath('short/path.txt'), { name: 'short/path.txt', prefix: '' });
  const long = 'a'.repeat(90) + '/' + 'b'.repeat(90);
  assert.deepEqual(splitTarPath(long), { name: 'b'.repeat(90), prefix: 'a'.repeat(90) });
  assert.throws(() => splitTarPath('c'.repeat(200)), /path is too long/);
  assert.throws(() => splitTarPath('x'.repeat(10) + '/' + 'y'.repeat(120)), /path is too long/);
  assert.throws(() => splitTarPath('caf\u00e9.txt'), /non-ASCII path/);
  assert.equal(assertSafeTarPath('a/b.txt'), 'a/b.txt');
  for (const bad of ['', '/abs', 'a\\b', 'C:drive', 'a//b', 'a/./b', 'a/../b']) {
    assert.throws(() => assertSafeTarPath(bad), RefusalError, bad);
  }
});

test('tar archives round-trip deterministically and refuse tampering', () => {
  const entries = [
    { path: 'b/two.txt', mode: 0o755, data: 'two\n' },
    { path: 'a/one.txt', data: Buffer.from('one\n') },
  ];
  const tar = createTar(entries);
  assert.deepEqual(createTar([...entries].reverse()), tar);
  const read = readTar(tar);
  assert.deepEqual(read.map((entry) => entry.path), ['a/one.txt', 'b/two.txt']);
  assert.equal(read[0].mode, 0o644);
  assert.equal(read[1].mode, 0o755);
  assert.equal(read[0].data.toString(), 'one\n');

  const corrupt = Buffer.from(tar);
  corrupt[0] ^= 0xff;
  assert.throws(() => readTar(corrupt), /checksum mismatch/);
  assert.throws(
    () => readTar(createTar([{ path: 'a.txt', data: 'hello' }]).subarray(0, TAR_BLOCK_BYTES + 2)),
    /truncated/,
  );
  for (const type of ['1', '2']) assert.throws(() => readTar(retype(tar, type)), /links are not supported/);
  assert.throws(() => readTar(retype(tar, 'Z')), /unsupported archive entry type "Z"/);
  assert.throws(() => createTar([{ path: '../escape', data: 'x' }]), /unsafe/);

  const pax = Buffer.concat([
    retype(createTar([{ path: 'pax', data: paxRecord('path', 'deep/real.txt') }]), 'x'),
    createTar([{ path: 'placeholder.txt', data: 'body' }]),
  ]);
  assert.deepEqual(readTar(pax).map((entry) => [entry.path, entry.data.toString()]), [['deep/real.txt', 'body']]);

  const badPax = Buffer.concat([
    retype(createTar([{ path: 'pax', data: 'zz path=deep/x\n' }]), 'x'),
    createTar([{ path: 'p.txt', data: 'd' }]),
  ]);
  assert.throws(() => readTar(badPax), /invalid pax extended header record/);

  const ignoredPax = Buffer.concat([
    retype(createTar([{ path: 'pax', data: '7 note\n' }]), 'x'),
    createTar([{ path: 'fallback.txt', data: 'z' }]),
  ]);
  assert.deepEqual(readTar(ignoredPax).map((entry) => entry.path), ['fallback.txt']);

  const longName = Buffer.concat([
    retype(createTar([{ path: 'L', data: 'deep/long.txt\0' }]), 'L'),
    createTar([{ path: 'short.txt', data: 'x' }]),
  ]);
  assert.deepEqual(readTar(longName).map((entry) => entry.path), ['deep/long.txt']);

  const global = Buffer.concat([
    retype(createTar([{ path: 'g', data: 'ignore\n' }]), 'g'),
    createTar([{ path: 'ok.txt', data: 'y' }]),
  ]);
  assert.deepEqual(readTar(global).map((entry) => entry.path), ['ok.txt']);
});

test('extractTar writes a temp tree and verifyExtractedTree reports drift', async (t) => {
  const dir = tmp(t);
  const tar = createTar([
    { path: 'nested/a.txt', mode: 0o644, data: 'alpha' },
    { path: 'b.txt', mode: 0o644, data: 'beta' },
  ]);
  const root = join(dir, 'tree');
  assert.equal((await extractTar(tar, root)).length, 2);
  const files = [
    { path: 'nested/a.txt', sha256: sha256('alpha'), bytes: 5 },
    { path: 'b.txt', sha256: sha256('beta'), bytes: 4 },
  ];
  assert.deepEqual(await verifyExtractedTree(root, files), { files: 2, bytes: 9 });
  assert.deepEqual(await listFiles(join(dir, 'absent')), []);
  await assert.rejects(listFiles(join(root, 'b.txt')), (error) => error.code === 'ENOTDIR');

  writeFileSync(join(root, 'extra.txt'), 'x');
  await assert.rejects(verifyExtractedTree(root, files), /unexpected file: extra\.txt/);
  await assert.rejects(
    verifyExtractedTree(root, [...files, { path: 'missing.txt', sha256: sha256('x'), bytes: 1 }]),
    /missing file: missing\.txt/,
  );
  writeFileSync(join(root, 'b.txt'), 'BETA');
  await assert.rejects(verifyExtractedTree(root, files), /sha256 mismatch: b\.txt/);
  writeFileSync(join(root, 'b.txt'), 'beta');
  await assert.rejects(
    verifyExtractedTree(root, [{ path: 'nested/a.txt', sha256: sha256('alpha'), bytes: 5 }, { path: 'b.txt', sha256: sha256('beta'), bytes: 99 }]),
    /byte length mismatch: b\.txt/,
  );

  if (process.platform !== 'win32') {
    symlinkSync(join(root, 'nested/a.txt'), join(root, 'link.txt'));
    await assert.rejects(listFiles(root), /symbolic link inside the extracted tree: link\.txt/);
  }
});

const BAD_PROVENANCE = [
  ['is not an object', () => null, /not an object/],
  ['is an array', () => [], /not an object/],
  ['schema version', (p) => { p.schemaVersion = '2.0'; }, /unsupported dependencyProvenance schemaVersion: 2\.0/],
  ['node_modules source', (p) => { p.nodeModulesSource = 'cache'; }, /node_modules stays on the host, not "cache"/],
  ['absolute lockfile', (p) => { p.lockfile.path = '/etc/lock'; }, /lockfile path is missing or absolute/],
  ['unsafe lockfile', (p) => { p.lockfile.path = 'a/../b'; }, /lockfile path is unsafe/],
  ['lockfile digest', (p) => { p.lockfile.sha256 = 'xyz'; }, /lockfile sha256 is missing/],
  ['lockfile bytes', (p) => { p.lockfile.bytes = 0; }, /lockfile byte length is missing/],
  ['missing packageManagerSource', (p) => { delete p.packageManagerSource; }, /packageManagerSource is missing/],
  ['bad packageManager', (p) => { p.packageManager = 'pnpm@1'; }, /has no packageManager record/],
  ['packageManager field', (p) => { p.packageManager.field = ''; }, /packageManager field is missing/],
  ['packageManager version', (p) => { delete p.packageManager.version; }, /packageManager version is missing/],
  ['declarations list', (p) => { p.declarations = {}; }, /has no declarations list/],
  ['declaration entry', (p) => { p.declarations = [null]; }, /declaration record that is not an object/],
  ['declaration module', (p) => { p.declarations[0].module = ''; }, /declaration has no module identity/],
  ['declaration root', (p) => { p.declarations[0].root = ''; }, /declaration has no root/],
  ['declaration absolute root', (p) => { p.declarations[0].root = '/packages/y'; }, /declaration path is missing or absolute/],
  ['declaration unsafe root', (p) => { p.declarations[0].root = 'packages/../y'; }, /declaration path is unsafe/],
  ['declaration root mismatch', (p) => { p.declarations[0].root = 'packages/z'; }, /declares @x\/y at packages\/z but the manifest freezes nothing there/],
  ['duplicate declaration', (p) => { p.declarations.push(structuredClone(p.declarations[0])); }, /declares packages\/y twice/],
  ['packageJson record', (p) => { p.declarations[0].packageJson = []; }, /has no package\.json record/],
  ['packageJson path', (p) => { p.declarations[0].packageJson.path = 'packages/z/package.json'; }, /package\.json path does not sit in its module/],
  ['declaration summary', (p) => { p.declarations[0].declarations = null; }, /has no dependency summary/],
  ['declaration digest', (p) => { p.declarations[0].declarations.sha256 = 'x'; }, /has no sha256/],
  ['declaration total', (p) => { p.declarations[0].declarations.total = -1; }, /has no total count/],
  ['section counts', (p) => { p.declarations[0].declarations.sections = []; }, /has no section counts/],
  ['section count', (p) => { delete p.declarations[0].declarations.sections.peerDependencies; }, /has no peerDependencies count/],
  ['section sum', (p) => { p.declarations[0].declarations.total += 1; }, /counts of packages\/y do not add up/],
  ['workspace list', (p) => { p.declarations[0].declarations.workspaceDependencies = [1]; }, /has no workspaceDependencies list/],
];

test('verifyDependencyProvenanceRecord fails closed on incomplete records', () => {
  const manifest = baseManifest();
  const valid = manifest.dependencyProvenance;
  assert.equal(
    verifyDependencyProvenanceRecord(structuredClone(valid), manifest).schemaVersion,
    DEPENDENCY_PROVENANCE_VERSION,
  );
  for (const [name, mutate, pattern] of BAD_PROVENANCE) {
    const copy = structuredClone(valid);
    const replaced = mutate(copy);
    const candidate = replaced === undefined ? copy : replaced;
    assert.throws(
      () => verifyDependencyProvenanceRecord(candidate, manifest),
      (error) => error instanceof RefusalError && pattern.test(error.message),
      name,
    );
  }
  assert.throws(() => verifyDependencyProvenanceRecord(structuredClone(valid), {}), /freezes nothing there/);
});

test('createDependencyProvenance refuses unreadable inputs and missing packageManager', () => {
  assert.throws(() => createDependencyProvenance({ lockfileBytes: '', rootPackageJsonBytes: '{}' }), /root lockfile is empty/);
  assert.throws(
    () => createDependencyProvenance({ lockfileBytes: 'x', rootPackageJsonBytes: '{oops' }),
    /root package\.json is not readable JSON/,
  );
  assert.throws(
    () => createDependencyProvenance({ lockfileBytes: 'x', rootPackageJsonBytes: '{}' }),
    /declares no usable packageManager field/,
  );
  assert.throws(
    () => createDependencyProvenance({
      lockfileBytes: 'x',
      rootPackageJsonBytes: '{"packageManager":"pnpm@1.0.0"}',
      declarations: [{ module: '@x/y', root: 'packages/y', packageJsonBytes: '{oops' }],
    }),
    /package\.json of packages\/y is not readable JSON/,
  );
  const sorted = createDependencyProvenance({
    lockfileBytes: 'x',
    rootPackageJsonBytes: '{"packageManager":"pnpm@1.0.0"}',
    declarations: [
      { module: '@x/z', root: 'packages/z', packageJsonBytes: '{"name":"@x/z"}' },
      { module: '@x/a', root: 'packages/a', packageJsonBytes: '{"name":"@x/a"}' },
    ],
  });
  assert.deepEqual(sorted.declarations.map((entry) => entry.root), ['packages/a', 'packages/z']);
});

const BAD_PACKAGE = [
  ['missing record', () => null, /package record is missing/],
  ['absolute root', (r) => { r.root = '/abs'; }, /package root is missing or absolute/],
  ['empty root', (r) => { r.root = ''; }, /package root is missing or absolute/],
  ['unsafe root', (r) => { r.root = 'benchmarks/../apps'; }, /package root is unsafe/],
  ['archive path', (r) => { r.archive.path = 'sub/arm-b.tar'; }, /archive name is missing or unsafe/],
  ['archive digest', (r) => { r.archive.sha256 = 'x'; }, /archive sha256 is missing/],
  ['archive bytes', (r) => { r.archive.bytes = 0; }, /archive byte length is missing/],
  ['content digest', (r) => { r.content.sha256 = 'x'; }, /content sha256 is missing/],
  ['empty files', (r) => { r.files = []; }, /file list is empty/],
  ['file path', (r) => { r.files[0].path = ''; }, /file entry has no path/],
  ['file digest', (r) => { r.files[0].sha256 = 'x'; }, /file entry has no sha256/],
  ['file outside root', (r) => { r.files[0].path = 'benchmarks/apps/arm-e/main.go'; }, /file entry is outside its root/],
  ['file unsafe path', (r) => { r.files[0].path = 'benchmarks/apps/arm-b/../main.go'; }, /file entry has an unsafe path/],
  ['file bytes', (r) => { r.files[0].bytes = -1; }, /file entry has no byte length/],
  ['file count', (r) => { r.content.files = 2; }, /content file count does not match/],
  ['content hash mismatch', (r) => { r.content.sha256 = 'b'.repeat(64); }, /content sha256 does not match/],
];

test('verifyPackageRecord rejects malformed package records', () => {
  const manifest = baseManifest();
  const arm = manifest.arms[0];
  assert.equal(verifyPackageRecord(structuredClone(arm), 'arm B').arm, 'B');
  for (const [name, mutate, pattern] of BAD_PACKAGE) {
    const copy = structuredClone(arm);
    const replaced = mutate(copy);
    const candidate = replaced === undefined ? copy : replaced;
    assert.throws(
      () => verifyPackageRecord(candidate, 'arm B'),
      (error) => error instanceof RefusalError && pattern.test(error.message),
      name,
    );
  }
});

const BAD_MANIFEST = [
  ['schema version', (m) => { m.schemaVersion = '9.9'; }, /unsupported manifest schemaVersion/],
  ['kind', (m) => { m.kind = 'other'; }, /unexpected manifest kind/],
  ['source commit', (m) => { m.sourceCommit = 'abc'; }, /sourceCommit is missing/],
  ['arms', (m) => { m.arms = []; }, /manifest has no arms/],
  ['linkedModules', (m) => { m.linkedModules = {}; }, /manifest has no linkedModules list/],
  ['provenance', (m) => { m.dependencyProvenance = { schemaVersion: '9' }; }, /unsupported dependencyProvenance schemaVersion/],
];

test('verifyManifest rejects tampering and malformed manifests', () => {
  const manifest = baseManifest();
  assert.deepEqual(verifyManifest(structuredClone(manifest)), manifest);
  const unsealed = structuredClone(manifest);
  unsealed.manifestSha256 = 'x';
  assert.throws(() => verifyManifest(unsealed), /manifest self hash is missing/);
  const tampered = structuredClone(manifest);
  tampered.sourceRef = 'other';
  assert.throws(() => verifyManifest(tampered), /manifest self hash does not match/);
  for (const [name, mutate, pattern] of BAD_MANIFEST) {
    const copy = structuredClone(manifest);
    mutate(copy);
    copy.manifestSha256 = manifestDigest(copy);
    assert.throws(() => verifyManifest(copy), pattern, name);
  }

  const legacy = createManifest({ sourceCommit: COMMIT, sourceRef: 'HEAD', packages: packageSpecs() });
  assert.equal(legacy.dependencyProvenance, undefined);
  assert.deepEqual(verifyManifest(legacy), legacy);
  assert.throws(
    () => createManifest({
      sourceCommit: COMMIT,
      sourceRef: 'HEAD',
      packages: packageSpecs(),
      dependencyProvenance: { schemaVersion: '9' },
    }),
    /unsupported dependencyProvenance schemaVersion/,
  );
  assert.equal(serializeManifest(legacy), JSON.stringify(legacy, null, 2) + '\n');
});

test('runProcess captures stdio, exit codes and timeouts', async () => {
  const echo = await runProcess(process.execPath, ['-e', 'process.stdin.pipe(process.stdout)'], { input: 'ping' });
  assert.equal(echo.code, 0);
  assert.equal(echo.stdout.toString(), 'ping');
  assert.equal(echo.timedOut, false);

  const failed = await runProcess(process.execPath, ['-e', 'console.error("boom"); process.exit(4)']);
  assert.equal(failed.code, 4);
  assert.match(failed.stderr, /boom/);

  const timed = await runProcess(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], { timeoutMs: 50 });
  assert.equal(timed.timedOut, true);
  assert.notEqual(timed.code, 0);

  await assert.rejects(runProcess('ocf-freeze-no-such-command-xyz', []), (error) => error.code === 'ENOENT');
});

test('selectArm normalizes labels and refuses unknown arms', () => {
  const manifest = baseManifest();
  assert.equal(selectArm(manifest, 'b').arm, 'B');
  assert.equal(selectArm(manifest, ' ARM-B ').arm, 'B');
  assert.throws(() => selectArm(manifest, 'Z'), (error) => error instanceof UsageError && /manifest has no arm "Z" \(available: B\)/.test(error.message));
  assert.throws(() => selectArm({ arms: [] }, 'B'), UsageError);
});
