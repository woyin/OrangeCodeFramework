
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs';
import { join, relative, sep } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { DRAFT_FILE_NAME, buildDraft, verifySignature } from '../../benchmarks/analysis/stage2-qualify.mjs';
import { contentDigest, createManifest, serializeManifest } from '../../benchmarks/evaluator/freeze.mjs';

const repo = fileURLToPath(new URL('../../', import.meta.url));
const script = join(repo, 'benchmarks/analysis/stage2-qualify.mjs');
const COMMIT = 'f16723e906da2aa14d3d48de3aaca03113921cb1';
const ARMS = ['B', 'E'];
const sha = (text) => createHash('sha256').update(text).digest('hex');
const hex = (character) => character.repeat(64);
const jsonText = (value) => JSON.stringify(value, null, 2) + '\n';
const relOf = (path) => relative(repo, path).split(sep).join('/');

/** A sealed manifest built by the same generator the D2 snapshot uses, so the seal check is real. */
function armPackage(arm) {
  const root = 'benchmarks/apps/arm-' + arm.toLowerCase();
  const files = [{ path: root + '/package.json', bytes: 12, sha256: sha('package-' + arm) }];
  return {
    kind: 'arm',
    label: arm,
    root,
    archiveName: 'arm-' + arm.toLowerCase() + '.tar',
    archiveSha256: sha('archive-' + arm),
    archiveBytes: 4096,
    contentSha256: contentDigest(files),
    totalBytes: files.reduce((sum, file) => sum + file.bytes, 0),
    files,
    excluded: [],
  };
}

function sealedManifest() {
  return createManifest({
    sourceCommit: COMMIT,
    sourceRef: 'refs/heads/main',
    packages: ARMS.map((arm) => armPackage(arm)),
  });
}

function acceptanceRecord(arm, { manifestSha256, selfSha256 }) {
  return {
    schemaVersion: '1.0',
    kind: 'ocf-cms-independent-acceptance',
    status: 'pass',
    formal: false,
    independentReview: 'not_performed',
    arm,
    evaluator: {
      commit: COMMIT,
      dirty: false,
      files: [{ path: 'benchmarks/evaluator/cms-suite.mjs', sha256: hex('e') }],
    },
    manifest: {
      path: 'snapshot/manifest.json', verified: true, sha256: manifestSha256, selfSha256,
    },
    package: {
      archive: 'arm-' + arm.toLowerCase() + '.tar', sha256: sha('archive-' + arm), contentSha256: hex('a'),
    },
  };
}

function workspace(t) {
  const root = join(repo, '.ocf');
  mkdirSync(root, { recursive: true });
  const dir = mkdtempSync(join(root, 'stage2-qualify-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const manifest = sealedManifest();
  const manifestText = serializeManifest(manifest);
  const manifestPath = join(dir, 'manifest.json');
  writeFileSync(manifestPath, manifestText);
  const manifestSha256 = sha(manifestText);
  const acceptances = {};
  for (const arm of ARMS) {
    acceptances[arm] = join(dir, 'arm-' + arm + '-acceptance.json');
    writeFileSync(acceptances[arm], jsonText(acceptanceRecord(arm, {
      manifestSha256,
      selfSha256: manifest.manifestSha256,
    })));
  }
  return {
    dir, manifest, manifestPath, manifestSha256, acceptances,
  };
}

function cli(args) {
  const result = spawnSync(process.execPath, [script, ...args], { cwd: repo, encoding: 'utf8', timeout: 120000 });
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  return result;
}

function buildArgs(env, { out = join(env.dir, 'out'), arms = ARMS, acceptances = ARMS.map((arm) => env.acceptances[arm]) } = {}) {
  const args = ['build', '--manifest', env.manifestPath, '--out', out];
  for (const arm of arms) args.push('--arm', arm);
  for (const path of acceptances) args.push('--acceptance', path);
  return args;
}

function buildDraftCli(env, options = {}) {
  const result = cli(buildArgs(env, options));
  assert.equal(result.status, 0, 'build must succeed: ' + result.stdout + result.stderr);
  const out = options.out ?? join(env.dir, 'out');
  const draftPath = join(out, DRAFT_FILE_NAME);
  const text = readFileSync(draftPath, 'utf8');
  return {
    out, draftPath, text, draft: JSON.parse(text), sha256: sha(readFileSync(draftPath)),
  };
}

function signedRecord({ draftPath, sha256, draft }, overrides = {}, reviewOverrides = {}) {
  return {
    schemaVersion: '1.0',
    kind: 'stage2-qualification',
    formal: true,
    arms: [...draft.arms],
    independentReview: {
      signed: true, reviewer: 'external-reviewer-1', signedAt: '2026-12-14T00:00:00.000Z', ...reviewOverrides,
    },
    draft: { path: relOf(draftPath), sha256 },
    citations: draft.citations,
    ...overrides,
  };
}

function writeSigned(env, name, record) {
  const path = join(env.dir, name);
  writeFileSync(path, jsonText(record));
  return path;
}

test('build writes one deterministic unsigned draft covering B and E', (t) => {
  const env = workspace(t);
  const out = join(env.dir, 'out');
  const first = cli(buildArgs(env, { out }));
  assert.equal(first.status, 0, first.stdout + first.stderr);
  const firstText = readFileSync(join(out, DRAFT_FILE_NAME), 'utf8');
  const second = cli(buildArgs(env, { out }));
  assert.equal(second.status, 0, second.stdout + second.stderr);
  assert.equal(readFileSync(join(out, DRAFT_FILE_NAME), 'utf8'), firstText,
    'a rebuild from the same evidence must be byte-identical');

  const draft = JSON.parse(firstText);
  assert.equal(draft.kind, 'stage2-qualification');
  assert.equal(draft.draft, true);
  assert.equal(draft.formal, false);
  assert.deepEqual(draft.independentReview, { signed: false, reviewer: null });
  assert.deepEqual(draft.arms, ['B', 'E']);
  assert.deepEqual(draft.citations.acceptance.map((entry) => [entry.arm, entry.sha256]), [
    ['B', sha(readFileSync(env.acceptances.B))],
    ['E', sha(readFileSync(env.acceptances.E))],
  ]);
  assert.equal(draft.coverage.snapshot.sha256, env.manifestSha256);
  assert.equal(draft.coverage.snapshot.selfSha256, env.manifest.manifestSha256);
  for (const item of draft.coverage.evidence) assert.equal(item.evaluatorCommit, COMMIT);
  assert.doesNotMatch(firstText, /"formal":\s*true/);
  assert.doesNotMatch(firstText, /"signed":\s*true/);
  assert.match(first.stdout, /qualification draft .*qualification-draft\.json/);
  assert.match(first.stdout, /draft sha256 [0-9a-f]{64}/);
  assert.match(first.stdout, /arm B acceptance .* sha256 [0-9a-f]{64}/);

  const built = buildDraft({ acceptancePaths: [env.acceptances.B, env.acceptances.E], manifestPath: env.manifestPath, root: repo });
  const reordered = buildDraft({ acceptancePaths: [env.acceptances.E, env.acceptances.B], manifestPath: env.manifestPath, root: repo });
  assert.deepEqual(built.draft, reordered.draft, 'acceptance order must not change the draft');
  assert.equal(jsonText(built.draft), firstText);
});

test('build refuses a tampered acceptance manifest hash instead of citing it', (t) => {
  const env = workspace(t);
  const tampered = join(env.dir, 'arm-B-acceptance-tampered.json');
  const record = JSON.parse(readFileSync(env.acceptances.B, 'utf8'));
  record.manifest.sha256 = hex('0');
  writeFileSync(tampered, jsonText(record));

  const result = cli(buildArgs(env, { acceptances: [tampered, env.acceptances.E] }));
  assert.equal(result.status, 3, result.stdout + result.stderr);
  assert.match(result.stdout, /cites manifest sha256/);
  assert.match(result.stdout, /hashes to/);
  assert.equal(existsSync(join(env.dir, 'out', DRAFT_FILE_NAME)), false, 'a refused build writes no draft');
});

test('build refuses an arm set that cannot cover both primary arms', (t) => {
  const env = workspace(t);
  const result = cli(buildArgs(env, { arms: ['B'], acceptances: [env.acceptances.B] }));
  assert.equal(result.status, 3, result.stdout + result.stderr);
  assert.match(result.stdout, /no acceptance record covers arm E/);
  assert.equal(existsSync(join(env.dir, 'out', DRAFT_FILE_NAME)), false);
});

test('build refuses to overwrite a record that is not an unsigned draft', (t) => {
  const env = workspace(t);
  const out = join(env.dir, 'out');
  mkdirSync(out, { recursive: true });
  const signed = signedRecord({
    draftPath: join(out, DRAFT_FILE_NAME),
    sha256: hex('1'),
    draft: { arms: ARMS, citations: { d2Manifest: { path: 'x', sha256: hex('2') }, acceptance: [] } },
  });
  writeFileSync(join(out, DRAFT_FILE_NAME), jsonText(signed));

  const result = cli(buildArgs(env, { out }));
  assert.equal(result.status, 3, result.stdout + result.stderr);
  assert.match(result.stdout, /refusing to overwrite/);
  assert.deepEqual(JSON.parse(readFileSync(join(out, DRAFT_FILE_NAME), 'utf8')), signed,
    'the signed record must survive untouched');
});

test('verify accepts a signature that cites the draft bytes and hashes', (t) => {
  const env = workspace(t);
  const built = buildDraftCli(env);
  const signedPath = writeSigned(env, 'signed.json', signedRecord(built));

  const result = cli(['verify', '--draft', built.draftPath, '--signed', signedPath]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /verified signature/);
  assert.match(result.stdout, /reviewer external-reviewer-1/);
  assert.match(result.stdout, /arms B, E/);
});

test('verify refuses a signature whose acceptance hash differs from the draft', (t) => {
  const env = workspace(t);
  const built = buildDraftCli(env);
  const citations = {
    ...built.draft.citations,
    acceptance: built.draft.citations.acceptance.map((entry) => (entry.arm === 'B' ? { ...entry, sha256: hex('9') } : entry)),
  };
  const signedPath = writeSigned(env, 'signed.json', signedRecord({ ...built, draft: { ...built.draft, citations } }));

  const result = cli(['verify', '--draft', built.draftPath, '--signed', signedPath]);
  assert.equal(result.status, 3, result.stdout + result.stderr);
  assert.match(result.stdout, /acceptance hash for arm B is [0-9a-f]{64} but the draft records/);
  assert.match(result.stdout, /field\(s\) failed/);
});

test('verify refuses a signature with no reviewer', (t) => {
  const env = workspace(t);
  const built = buildDraftCli(env);
  const signed = signedRecord(built, { independentReview: { signed: true, signedAt: '2026-12-14T00:00:00.000Z' } });
  const signedPath = writeSigned(env, 'signed.json', signed);

  const result = cli(['verify', '--draft', built.draftPath, '--signed', signedPath]);
  assert.equal(result.status, 3, result.stdout + result.stderr);
  assert.match(result.stdout, /independentReview\.reviewer is missing/);
});

test('verify refuses an unsigned review and a draft presented as its own signature', (t) => {
  const env = workspace(t);
  const built = buildDraftCli(env);
  const unsigned = signedRecord(built, {}, { signed: false, reviewer: 'external-reviewer-1' });
  const unsignedPath = writeSigned(env, 'unsigned.json', unsigned);

  const unsignedResult = cli(['verify', '--draft', built.draftPath, '--signed', unsignedPath]);
  assert.equal(unsignedResult.status, 3, unsignedResult.stdout + unsignedResult.stderr);
  assert.match(unsignedResult.stdout, /independentReview\.signed is false/);

  const draftResult = cli(['verify', '--draft', built.draftPath, '--signed', built.draftPath]);
  assert.equal(draftResult.status, 3, draftResult.stdout + draftResult.stderr);
  assert.match(draftResult.stdout, /byte-identical to the draft/);
  assert.match(draftResult.stdout, /carries the draft marker/);
  assert.match(draftResult.stdout, /status is awaiting-independent-review/);
  assert.match(draftResult.stdout, /formal is false/);
  assert.match(draftResult.stdout, /independentReview\.signed is false/);
  assert.match(draftResult.stdout, /independentReview\.reviewer is missing/);
});

test('verifySignature reports every inconsistency in one pass', (t) => {
  const env = workspace(t);
  const built = buildDraftCli(env);
  const signed = signedRecord(built, {
    formal: false,
    arms: ['B'],
    draft: { path: 'elsewhere.json', sha256: hex('7') },
    citations: {
      d2Manifest: { path: 'other/manifest.json', sha256: hex('8') },
      acceptance: [{ arm: 'B', path: 'other-B.json', sha256: hex('9') }],
    },
  }, { signed: false, reviewer: '  ' });

  const verification = verifySignature({
    draft: built.draft,
    draftSha256: built.sha256,
    draftPath: relOf(built.draftPath),
    signed,
    signedSha256: hex('3'),
    signedPath: 'signed.json',
  });
  assert.equal(verification.ok, false);
  assert.equal(verification.values, null);
  const problems = verification.problems.join('\n');
  assert.match(problems, /formal is false/);
  assert.match(problems, /cover no signature for draft arm\(s\) E/);
  assert.match(problems, /draft\.path is elsewhere\.json/);
  assert.match(problems, /draft\.sha256 is 7777/);
  assert.match(problems, /does not match the draft [0-9a-f]{64}/);
  assert.match(problems, /carry no acceptance hash for arm E/);
  assert.match(problems, /independentReview\.reviewer is missing/);
  assert.match(problems, /independentReview\.signed is false/);
});
