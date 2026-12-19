import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, sep } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  contentDigest, createManifest, createTar, serializeManifest, sha256,
} from '../../benchmarks/evaluator/freeze.mjs';
import { PROVIDER_FREEZE_KIND, planStage2 } from '../../benchmarks/analysis/stage2-plan.mjs';
import {
  BUDGET_APPROVAL_KIND, QUALIFICATION_KIND,
  main as recordsMain, describeValidation,
} from '../../benchmarks/analysis/stage2-records.mjs';
import {
  DRAFT_FILE_NAME, buildDraft, describeSignature, main as qualifyMain,
  validateDraft, verifySignature, writeDraft,
} from '../../benchmarks/analysis/stage2-qualify.mjs';
import {
  claimOutputDir, gateIndependentQualification, gateTrustedProvider,
  main as runMain, runStage2, runStage2Execute,
} from '../../benchmarks/analysis/stage2-run.mjs';
import {
  EXIT as E1_EXIT, RefusalError as E1RefusalError, acceptWorkspace,
  checkProviderModuleShape, hiddenTaskIds, main as e1Main, parseCli as e1ParseCli,
  summarizeAcceptance, summarizePrepare,
} from '../../benchmarks/analysis/stage2-e1.mjs';
import {
  CONTEXT_ENTRY_FILE, EXIT as E3_EXIT, RefusalError as E3RefusalError,
  ablationEntrySource, acceptWorkspace as acceptE3Workspace, applyContextAblation,
  contextAblation, describeResult as describeE3Result, main as e3Main,
  prepareCell, verifyContextAblation,
} from '../../benchmarks/analysis/stage2-e3.mjs';

const repo = fileURLToPath(new URL('../../', import.meta.url));
const hex = (c) => c.repeat(64);
const json = (v) => JSON.stringify(v, null, 2) + '\n';
const rel = (root, path) => relative(root, path).split(sep).join('/');
const sha = (text) => createHash('sha256').update(text).digest('hex');

function tempDir(t, label) {
  const dir = mkdtempSync(join(tmpdir(), 'ocf-low2-' + label + '-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function sealedPackage(arm) {
  const root = 'benchmarks/apps/arm-' + arm.toLowerCase();
  const files = [{ path: root + '/main.go', data: 'package main // arm ' + arm + '\n' }];
  const archiveBuffer = createTar(files.map((f) => ({ path: f.path, mode: 0o644, data: f.data })));
  const records = files.map((f) => ({
    path: f.path, bytes: Buffer.byteLength(f.data), mode: '100644', sha256: sha256(f.data),
  }));
  return {
    kind: 'arm', label: arm, root, archiveName: 'arm-' + arm.toLowerCase() + '.tar',
    files: records, excluded: [], totalBytes: records.reduce((s, f) => s + f.bytes, 0),
    archiveBuffer, archiveSha256: sha256(archiveBuffer), archiveBytes: archiveBuffer.length,
    contentSha256: contentDigest(records),
  };
}

/** A minimal workspace root in os.tmpdir() that the frozen plan verifier can actually verify. */
function planRoot(t, { mutateTasks, label = 'root' } = {}) {
  const root = tempDir(t, label);
  mkdirSync(join(root, 'spec'), { recursive: true });
  copyFileSync(join(repo, 'benchmark', 'plan.json'), join(root, 'spec', 'plan.json'));
  const tasks = JSON.parse(readFileSync(join(repo, 'benchmark', 'tasks.json'), 'utf8'));
  if (mutateTasks) mutateTasks(tasks);
  writeFileSync(join(root, 'spec', 'tasks.json'), json(tasks));
  cpSync(join(repo, 'benchmarks', 'evaluator'), join(root, 'benchmarks', 'evaluator'), { recursive: true });
  const snapDir = join(root, 'snapshots', 'cms');
  mkdirSync(snapDir, { recursive: true });
  const packages = ['B', 'E'].map(sealedPackage);
  for (const pkg of packages) writeFileSync(join(snapDir, pkg.archiveName), pkg.archiveBuffer);
  const manifest = createManifest({ sourceCommit: 'a'.repeat(40), sourceRef: 'HEAD', packages });
  const manifestPath = join(snapDir, 'manifest.json');
  writeFileSync(manifestPath, serializeManifest(manifest));
  const freezeRecord = {
    schemaVersion: '1.0', kind: PROVIDER_FREEZE_KIND, frozen: true,
    provider: { id: 'test-provider', model: 'fake/model-1', pricing: { inputPerMillionTokensUsd: 1, outputPerMillionTokensUsd: 5 } },
    notes: 'low2 fixture',
  };
  const providerFreezePath = join(root, 'provider-freeze.json');
  writeFileSync(providerFreezePath, json(freezeRecord));
  const built = planStage2({
    root,
    manifestPath: 'snapshots/cms/manifest.json',
    providerFreezePath: 'provider-freeze.json',
  });
  const plan = built.plan;
  const planPath = join(root, 'plan.json');
  writeFileSync(planPath, json(plan));
  const acceptancePaths = ['B', 'E'].map((arm) => {
    const path = join(root, 'acceptance-' + arm + '.json');
    writeFileSync(path, json({
      schemaVersion: '1.0', kind: 'ocf-cms-independent-acceptance', arm, verifier: 'external@example.test', full: true, notRun: [],
    }));
    return { arm, path: rel(root, path), sha256: sha(readFileSync(path)) };
  });
  const manifestText = readFileSync(manifestPath);
  const qualification = {
    schemaVersion: '1.0', kind: QUALIFICATION_KIND, formal: true,
    independentReview: { signed: true, signedBy: 'reviewer-1', role: 'independent', signedAt: '2026-12-13T00:00:00.000Z' },
    arms: ['B', 'E'],
    citations: {
      d2Manifest: { path: 'snapshots/cms/manifest.json', sha256: sha(manifestText) },
      acceptance: acceptancePaths,
    },
  };
  const qualificationPath = join(root, 'qualification.json');
  writeFileSync(qualificationPath, json(qualification));
  const approval = {
    schemaVersion: '1.0', kind: BUDGET_APPROVAL_KIND, approved: true,
    approvedBy: 'owner-1', approvedAt: '2026-12-13T00:00:00.000Z', planId: plan.planId,
    limits: {
      tokenCeilingTotal: plan.budget.tokenCeilingTotal,
      toolCallCeilingTotal: plan.budget.toolCallCeilingTotal,
      wallSecondsTotal: plan.budget.wallSecondsTotal,
      usdCeiling: plan.budget.worstCaseUsd,
    },
  };
  const approvalPath = join(root, 'approval.json');
  writeFileSync(approvalPath, json(approval));
  return {
    root, plan, planPath, manifestPath, providerFreezePath, qualificationPath, approvalPath,
    relative: {
      manifestPath: 'snapshots/cms/manifest.json', providerFreezePath: 'provider-freeze.json',
      planPath: 'plan.json', qualificationPath: 'qualification.json', approvalPath: 'approval.json',
    },
  };
}

function providerModuleAt(root, name, model, extra = '') {
  const path = join(root, name);
  writeFileSync(path, [
    'export const provider = {',
    "  providerId: 'test', provider: 'test-host',",
    '  model: ' + JSON.stringify(model) + ',',
    '  maxInputTokens: 1000, maxOutputTokens: 100, promptOverheadTokens: 10,',
    '  async run() { return { text: "stub" }; },',
    '};',
    extra,
    '',
  ].join('\n'));
  return path;
}

function runPaths(fixture, overrides = {}) {
  return {
    root: fixture.root,
    planPath: fixture.relative.planPath,
    cellId: fixture.plan.cells[0].cellId,
    manifestPath: fixture.relative.manifestPath,
    qualificationPath: fixture.relative.qualificationPath,
    approvalPath: fixture.relative.approvalPath,
    providerFreezePath: fixture.relative.providerFreezePath,
    providerModulePath: overrides.providerModulePath ?? 'provider.mjs',
    ...overrides,
  };
}

// ------------------------------------------------------------------ stage2-run --

test('run: gates cover read failures, proposal reproduce, qualification and provider branches', async (t) => {
  const dir = tempDir(t, 'run-gates');
  const freezePath = join(dir, 'freeze.json');
  writeFileSync(freezePath, json({
    schemaVersion: '1.0', kind: PROVIDER_FREEZE_KIND, frozen: true,
    provider: { id: 'test-provider', model: 'fake/model-1', pricing: { inputPerMillionTokensUsd: 1, outputPerMillionTokensUsd: 5 } },
  }));
  const plan = { protocol: { primaryArms: ['B', 'E'], provider: { frozen: true, model: 'fake/model-1' } }, source: { d2Manifest: { sha256: hex('a') } } };
  const outDir = join(dir, 'out');
  mkdirSync(outDir, { recursive: true });

  // Proposal pinned in paths makes reproduce echo --proposal.
  const noRecord = gateIndependentQualification({
    root: dir, path: undefined, plan, outDir, paths: { root: dir, proposalPath: 'spec/plan.json' },
  });
  assert.equal(noRecord.ok, false);
  assert.match(noRecord.reproduce, /--proposal spec\/plan\.json/u);

  // A valid qualification record passes and closes the gate branch.
  const qualPath = join(dir, 'qual.json');
  writeFileSync(qualPath, json({
    schemaVersion: '1.0', kind: QUALIFICATION_KIND, formal: true,
    independentReview: { signed: true, signedBy: 'reviewer-1' },
    arms: ['B', 'E'],
    citations: {
      d2Manifest: { path: 'snapshots/cms/manifest.json', sha256: hex('a') },
      acceptance: [{ arm: 'B', path: 'b.json', sha256: hex('b') }, { arm: 'E', path: 'e.json', sha256: hex('c') }],
    },
  }));
  const okQual = gateIndependentQualification({ root: dir, path: qualPath, plan, outDir, paths: { root: dir } });
  assert.equal(okQual.ok, true);

  // An unreadable record file is refused instead of throwing a stack trace.
  if (process.platform !== 'win32' && process.getuid?.() !== 0) {
    const unreadable = join(dir, 'unreadable.json');
    writeFileSync(unreadable, '{}\n');
    chmodSync(unreadable, 0o000);
    const failed = gateIndependentQualification({ root: dir, path: unreadable, plan, outDir, paths: { root: dir } });
    assert.equal(failed.ok, false);
    assert.match(failed.reason, /cannot read independent qualification record/u);
  }

  // Missing provider module path is caught before the frozen record is inspected further.
  const baseArgs = {
    root: dir, providerFreezePath: freezePath, plan, dryRun: false, outDir, paths: { root: dir },
  };
  const missingModule = await gateTrustedProvider({ ...baseArgs, path: 'missing.mjs' });
  assert.equal(missingModule.ok, false);
  assert.match(missingModule.reason, /provider module does not exist/u);

  const broken = providerModuleAt(dir, 'broken.mjs', 'fake/model-1');
  writeFileSync(broken, 'throw new Error("import boom");\n');
  const loadFail = await gateTrustedProvider({ ...baseArgs, path: 'broken.mjs' });
  assert.equal(loadFail.ok, false);
  assert.match(loadFail.reason, /failed to load: import boom/u);

  const wrong = providerModuleAt(dir, 'wrong.mjs', 'other/model-9');
  const wrongGate = await gateTrustedProvider({ ...baseArgs, path: 'wrong.mjs' });
  assert.equal(wrongGate.ok, false);
  assert.match(wrongGate.reason, /is not the frozen model fake\/model-1/u);

  const good = providerModuleAt(dir, 'good.mjs', 'fake/model-1');
  const goodGate = await gateTrustedProvider({ ...baseArgs, path: 'good.mjs' });
  assert.equal(goodGate.ok, true);
  assert.equal(goodGate.loaded, true);
  assert.equal(goodGate.provider, 'test-host/test');

  // A module exporting an invalid provider hits normalizeProvider's refusal.
  writeFileSync(join(dir, 'invalid.mjs'), 'export const provider = { provider: "x" };\n');
  await assert.rejects(
    () => gateTrustedProvider({ ...baseArgs, path: 'invalid.mjs' }),
    (error) => /Provider/u.test(error.message),
  );
});

test('run: claim, dry-run claim checks and CLI argument errors', async (t) => {
  const dir = tempDir(t, 'run-args');
  const out = join(dir, 'claimed');
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, 'claim.json'), '{}\n');
  assert.throws(() => claimOutputDir(out), (error) => error.name === 'Stage2RunError' && error.exitCode === 2);

  // A non-EEXIST write failure propagates unchanged instead of claiming an evidence directory.
  if (process.platform !== 'win32' && process.getuid?.() !== 0) {
    const readOnly = join(dir, 'read-only');
    mkdirSync(readOnly, { recursive: true });
    chmodSync(readOnly, 0o555);
    try {
      assert.throws(() => claimOutputDir(readOnly), (error) => error.code === 'EACCES');
    } finally {
      chmodSync(readOnly, 0o755);
    }
  }

  const dryOut = join(dir, 'dry');
  mkdirSync(dryOut, { recursive: true });
  writeFileSync(join(dryOut, 'claim.json'), '{}\n');
  await assert.rejects(
    () => runStage2({ root: dir, outDir: 'dry', manifestPath: 'manifest.json', dryRun: true }),
    (error) => /refusing to write a dry run into a directory that already holds Stage-2 evidence/u.test(error.message),
  );
  await assert.rejects(
    () => runStage2Execute({ root: dir, outDir: 'dry', planPath: 'plan.json', cellId: 'c', manifestPath: 'm', dryRun: true }),
    (error) => /refusing to write a dry run/u.test(error.message),
  );

  await assert.rejects(
    () => runStage2Execute({ root: dir, outDir: 'fresh', planPath: 'plan.json', manifestPath: 'm' }),
    (error) => /--cell <cellId> is required/u.test(error.message),
  );
  await assert.rejects(
    () => runStage2Execute({ root: dir, outDir: 'fresh', planPath: 'plan.json', cellId: 'c' }),
    (error) => /--manifest <arm-snapshot-manifest\.json> is required/u.test(error.message),
  );

  const parseError = await runMain(['--unknown-flag'], { root: dir });
  assert.equal(parseError.exitCode, 2);
  assert.match(parseError.lines[0], /usage error:/u);

  const unknown = await runMain(['nope'], { root: dir });
  assert.equal(unknown.exitCode, 2);
  assert.match(unknown.lines[0], /unknown command: nope/u);

  // A non-Stage2RunError from the run body is reported as a gate failure line.
  writeFileSync(join(dir, 'blocker'), 'not a directory\n');
  const crashed = await runMain(['--manifest', 'm.json', '--out', 'blocker/out'], { root: dir });
  assert.equal(crashed.exitCode, 1);
  assert.match(crashed.lines[0], /^stage2 run failed:/u);
});

test('run: execute gate and plan-selection failures are recorded without running a provider', async (t) => {
  const fixture = planRoot(t, { label: 'run-exec' });
  const outBase = join(fixture.root, 'outs');
  mkdirSync(outBase, { recursive: true });

  // D2 manifest failure marks the remaining gates not evaluated in execute mode.
  const badManifestOut = join(outBase, 'bad-manifest');
  const badManifest = await runStage2Execute({
    root: fixture.root,
    outDir: badManifestOut,
    planPath: fixture.planPath,
    cellId: fixture.plan.cells[0].cellId,
    manifestPath: join(fixture.root, 'missing-manifest.json'),
    dryRun: true,
  });
  assert.equal(badManifest.exitCode, 3);
  assert.match(badManifest.blockers.join('; '), /not evaluated: the D2 freeze manifest did not verify/u);

  const providerPath = providerModuleAt(fixture.root, 'provider.mjs', 'fake/model-1');
  const base = {
    root: fixture.root,
    manifestPath: fixture.relative.manifestPath,
    qualificationPath: fixture.relative.qualificationPath,
    approvalPath: fixture.relative.approvalPath,
    providerFreezePath: fixture.relative.providerFreezePath,
    providerModulePath: rel(fixture.root, providerPath),
    cellId: fixture.plan.cells[0].cellId,
    dryRun: true,
  };

  // Missing plan file after all gates pass.
  const missingPlan = await runStage2Execute({ ...base, outDir: join(outBase, 'missing-plan'), planPath: 'missing-plan.json' });
  assert.equal(missingPlan.exitCode, 3);
  assert.ok(missingPlan.blockers.some((b) => b.startsWith('plan: ')), JSON.stringify(missingPlan.blockers));

  // Plan that is not a JSON object.
  writeFileSync(join(fixture.root, 'array-plan.json'), '[]\n');
  const arrayPlan = await runStage2Execute({ ...base, outDir: join(outBase, 'array-plan'), planPath: 'array-plan.json' });
  assert.equal(arrayPlan.exitCode, 3);
  assert.ok(arrayPlan.blockers.some((b) => /supplied plan must be a JSON object/u.test(b)));

  // Plan id mismatch after cell selection.
  writeFileSync(join(fixture.root, 'mismatch-plan.json'), json({ ...fixture.plan, planId: hex('0') }));
  const mismatch = await runStage2Execute({ ...base, outDir: join(outBase, 'mismatch-plan'), planPath: 'mismatch-plan.json' });
  assert.equal(mismatch.exitCode, 3);
  assert.ok(mismatch.blockers.some((b) => /does not match the verified plan/u.test(b)));

  // A selected cell that fails validation after the gates pass is refused and writes refusal evidence.
  const badCell = fixture.plan.cells[0];
  const brokenPlan = { ...fixture.plan, cells: [{ ...badCell, experiment: '' }, ...fixture.plan.cells.slice(1)] };
  writeFileSync(join(fixture.root, 'broken-cell-plan.json'), json(brokenPlan));
  const brokenCell = await runStage2Execute({
    ...base, outDir: join(outBase, 'broken-cell'), planPath: 'broken-cell-plan.json',
  });
  assert.equal(brokenCell.exitCode, 3);
  assert.ok(brokenCell.blockers.some((b) => /missing a non-empty experiment/u.test(b)));
  assert.equal(existsSync(join(outBase, 'broken-cell', 'dry-run.json')), true);

  // Deferred provider load fails when the injected module names another model.
  const wrongProvider = providerModuleAt(fixture.root, 'wrong-provider.mjs', 'other/model-9');
  const deferredFail = await runStage2Execute({
    ...base,
    dryRun: false,
    outDir: join(outBase, 'deferred-fail'),
    planPath: fixture.relative.planPath,
    providerModulePath: rel(fixture.root, wrongProvider),
  });
  assert.equal(deferredFail.exitCode, 3);
  assert.equal(deferredFail.ready, false);
  assert.match(deferredFail.blockers[0], /is not the frozen model fake\/model-1/u);
  assert.equal(existsSync(join(outBase, 'deferred-fail', 'refusal.json')), true);
});

test('run: dry-run ready, refused and deferred-provider refusal all write evidence', async (t) => {
  const fixture = planRoot(t, { label: 'run-flow' });
  const providerPath = providerModuleAt(fixture.root, 'provider.mjs', 'fake/model-1');
  const outBase = join(fixture.root, 'outs');
  mkdirSync(outBase, { recursive: true });

  const ready = await runStage2({
    root: fixture.root,
    outDir: join(outBase, 'dry-ready'),
    manifestPath: fixture.relative.manifestPath,
    qualificationPath: fixture.relative.qualificationPath,
    approvalPath: fixture.relative.approvalPath,
    providerFreezePath: fixture.relative.providerFreezePath,
    providerModulePath: rel(fixture.root, providerPath),
    dryRun: true,
  });
  assert.equal(ready.exitCode, 0, JSON.stringify(ready.blockers ?? ready.gates?.map((g) => [g.gate, g.reason])));
  assert.equal(ready.ready, true);
  assert.equal(existsSync(join(outBase, 'dry-ready', 'dry-run.json')), true);

  // A missing qualification refuses a non-dry run before any provider import.
  const refused = await runStage2({
    root: fixture.root,
    outDir: join(outBase, 'refused'),
    manifestPath: fixture.relative.manifestPath,
    approvalPath: fixture.relative.approvalPath,
    providerFreezePath: fixture.relative.providerFreezePath,
    providerModulePath: rel(fixture.root, providerPath),
  });
  assert.equal(refused.exitCode, 3);
  assert.equal(refused.ready, false);
  assert.equal(existsSync(join(outBase, 'refused', 'refusal.json')), true);

  // All gates pass deferring import, then loadTrustedProvider refuses the wrong model.
  const wrongProvider = providerModuleAt(fixture.root, 'wrong-provider.mjs', 'other/model-9');
  const deferred = await runStage2({
    root: fixture.root,
    outDir: join(outBase, 'deferred'),
    manifestPath: fixture.relative.manifestPath,
    qualificationPath: fixture.relative.qualificationPath,
    approvalPath: fixture.relative.approvalPath,
    providerFreezePath: fixture.relative.providerFreezePath,
    providerModulePath: rel(fixture.root, wrongProvider),
  });
  assert.equal(deferred.exitCode, 3);
  assert.equal(deferred.ready, false);
  assert.match(deferred.gates[3].reason, /is not the frozen model/u);
});

// -------------------------------------------------------------- stage2-qualify --

function qualifyWorkspace(t) {
  const root = tempDir(t, 'qualify');
  const commit = 'f'.repeat(40);
  const armPackage = (arm) => {
    const packageRoot = 'benchmarks/apps/arm-' + arm.toLowerCase();
    const files = [{ path: packageRoot + '/package.json', bytes: 12, sha256: sha('package-' + arm) }];
    return {
      kind: 'arm', label: arm, root: packageRoot, archiveName: 'arm-' + arm.toLowerCase() + '.tar',
      archiveSha256: sha('archive-' + arm), archiveBytes: 4096, contentSha256: contentDigest(files),
      totalBytes: files.reduce((s, f) => s + f.bytes, 0), files, excluded: [],
    };
  };
  const manifest = createManifest({ sourceCommit: commit, sourceRef: 'refs/heads/main', packages: ['B', 'E'].map(armPackage) });
  const manifestPath = join(root, 'manifest.json');
  writeFileSync(manifestPath, serializeManifest(manifest));
  const manifestSha256 = sha(readFileSync(manifestPath));
  const record = (arm, overrides = {}) => ({
    schemaVersion: '1.0', kind: 'ocf-cms-independent-acceptance', status: 'pass', formal: false,
    independentReview: 'not_performed', arm,
    evaluator: { commit, dirty: false, files: [{ path: 'benchmarks/evaluator/cms-suite.mjs', sha256: hex('e') }] },
    manifest: { path: 'snapshot/manifest.json', verified: true, sha256: manifestSha256, selfSha256: manifest.manifestSha256 },
    package: { archive: 'arm-' + arm.toLowerCase() + '.tar', sha256: sha('archive-' + arm), contentSha256: hex('a') },
    ...overrides,
  });
  const acceptances = {};
  for (const arm of ['B', 'E']) {
    acceptances[arm] = join(root, 'arm-' + arm + '-acceptance.json');
    writeFileSync(acceptances[arm], json(record(arm)));
  }
  return { root, commit, manifestPath, manifestSha256, acceptances, record };
}

test('qualify: validation and build refusal branches', (t) => {
  const env = qualifyWorkspace(t);
  const valid = buildDraft({
    root: env.root, manifestPath: 'manifest.json',
    acceptancePaths: ['arm-B-acceptance.json', 'arm-E-acceptance.json'],
  });

  // resolveInside refuses a manifest outside the workspace root.
  assert.throws(
    () => buildDraft({ root: env.root, manifestPath: '../outside.json', acceptancePaths: [] }),
    (error) => /must stay inside the workspace/u.test(error.message),
  );
  assert.throws(
    () => buildDraft({
      root: env.root, manifestPath: 'manifest.json', acceptancePaths: ['arm-B-acceptance.json', 'arm-E-acceptance.json'], arms: ['X'],
    }),
    (error) => /--arm must be one of/u.test(error.message),
  );

  const brokenDraft = structuredClone(valid.draft);
  brokenDraft.citations.acceptance = [null];
  const nullEntry = validateDraft(brokenDraft);
  assert.ok(nullEntry.problems.some((p) => /must be an object with arm, path and sha256/u.test(p)));

  const noArms = structuredClone(valid.draft);
  noArms.coverage.arms = [];
  const emptyCoverage = validateDraft(noArms);
  assert.ok(emptyCoverage.problems.some((p) => /coverage\.arms must list the covered arms/u.test(p)));

  const badAcceptanceCases = [
    ['not object', null, /must be a JSON object/u],
    ['schema', env.record('B', { schemaVersion: '2.0' }), /schemaVersion is "2\.0"/u],
    ['kind', env.record('B', { kind: 'other' }), /kind is "other"/u],
    ['status', env.record('B', { status: 'fail' }), /status is "fail"/u],
    ['arm missing', env.record('B', { arm: '' }), /arm must name the arm it accepted/u],
    ['arm outside', env.record('B', { arm: 'Z' }), /which --arm does not include/u],
    ['manifest unverified', env.record('B', { manifest: { ...env.record('B').manifest, verified: false } }), /manifest\.verified is false/u],
    ['self digest', env.record('B', { manifest: { ...env.record('B').manifest, selfSha256: hex('0') } }), /cites manifest self digest/u],
    ['commit', env.record('B', { evaluator: { ...env.record('B').evaluator, commit: 'x' } }), /evaluator\.commit is "x"/u],
    ['dirty', env.record('B', { evaluator: { ...env.record('B').evaluator, dirty: 'no' } }), /evaluator\.dirty must be a boolean/u],
    ['files', env.record('B', { evaluator: { ...env.record('B').evaluator, files: [] } }), /evaluator\.files must list/u],
  ];
  for (const [name, record, pattern] of badAcceptanceCases) {
    const badPath = join(env.root, 'bad-' + name.replace(/[^a-z0-9]+/gi, '-') + '.json');
    writeFileSync(badPath, json(record));
    assert.throws(
      () => buildDraft({
        root: env.root, manifestPath: 'manifest.json',
        acceptancePaths: [rel(env.root, badPath), 'arm-E-acceptance.json'],
      }),
      (error) => error.problems.some((p) => pattern.test(p)),
      name + ' must report ' + pattern,
    );
  }

  // Duplicate arm claims are refused.
  const duplicatePath = join(env.root, 'arm-B-duplicate.json');
  writeFileSync(duplicatePath, json(env.record('B')));
  assert.throws(
    () => buildDraft({
      root: env.root, manifestPath: 'manifest.json',
      acceptancePaths: ['arm-B-acceptance.json', 'arm-B-duplicate.json', 'arm-E-acceptance.json'],
    }),
    (error) => error.problems.some((p) => /two acceptance records claim arm B/u.test(p)),
  );

  // Different evaluator commits across arms are refused.
  const otherCommit = join(env.root, 'arm-E-other-commit.json');
  writeFileSync(otherCommit, json(env.record('E', { evaluator: { ...env.record('E').evaluator, commit: '0'.repeat(40) } })));
  assert.throws(
    () => buildDraft({
      root: env.root, manifestPath: 'manifest.json',
      acceptancePaths: ['arm-B-acceptance.json', 'arm-E-other-commit.json'],
    }),
    (error) => error.problems.some((p) => /different evaluator commits or file digests/u.test(p)),
  );

  // writeDraft refuses a non-file target, an unparsable previous file and a sign-off draft.
  const out = join(env.root, 'out');
  mkdirSync(join(out, DRAFT_FILE_NAME), { recursive: true });
  assert.throws(
    () => writeDraft({ draft: valid.draft, outDir: 'out', root: env.root }),
    (error) => /target is not a regular file/u.test(error.message),
  );
  const outBadJson = join(env.root, 'out-bad-json');
  mkdirSync(outBadJson, { recursive: true });
  writeFileSync(join(outBadJson, DRAFT_FILE_NAME), '{not json\n');
  assert.throws(
    () => writeDraft({ draft: valid.draft, outDir: 'out-bad-json', root: env.root }),
    (error) => /refusing to overwrite/u.test(error.message),
  );
  const outSigned = join(env.root, 'out-signed');
  mkdirSync(outSigned, { recursive: true });
  assert.throws(
    () => writeDraft({ draft: { ...valid.draft, formal: true }, outDir: 'out-signed', root: env.root }),
    (error) => /refusing to write a draft that claims a sign-off/u.test(error.message),
  );

  // verifySignature field branches.
  const signedBase = {
    schemaVersion: '1.0', kind: valid.draft.kind, formal: true, arms: [...valid.draft.arms],
    independentReview: { signed: true, reviewer: 'reviewer-1', signedAt: '2026-12-14T00:00:00.000Z' },
    draft: { path: rel(env.root, join(out, DRAFT_FILE_NAME)), sha256: valid.draft.sha256 },
    citations: structuredClone(valid.draft.citations),
  };
  const draftPath = rel(env.root, join(out, DRAFT_FILE_NAME));
  const verify = (signed) => verifySignature({
    draft: valid.draft, draftSha256: valid.draft.sha256, draftPath,
    signed, signedSha256: hex('9'), signedPath: 'signed.json',
  });
  const noReview = verify({ ...signedBase, independentReview: null });
  assert.ok(noReview.problems.some((p) => /independentReview must be a JSON object/u.test(p)));
  const noPath = verify({ ...signedBase, draft: { path: '', sha256: valid.draft.sha256 } });
  assert.ok(noPath.problems.some((p) => /draft\.path must name the draft/u.test(p)));
  const badSha = verify({ ...signedBase, draft: { path: draftPath, sha256: 'bad' } });
  assert.ok(badSha.problems.some((p) => /draft\.sha256 must be the 64-character hash/u.test(p)));
  const noManifest = verify({ ...signedBase, citations: { d2Manifest: null, acceptance: valid.draft.citations.acceptance } });
  assert.ok(noManifest.problems.some((p) => /citations\.d2Manifest is missing/u.test(p)));

  const described = describeSignature({
    verification: { ok: false, problems: ['p1', 'p2'] }, draftPath: 'd.json', signedPath: 's.json', draftSha256: hex('1'),
  });
  assert.match(described[0], /refused signature s\.json for draft d\.json: 2 field\(s\) failed/u);
});

test('qualify: CLI build --json, build failure and verify read failure paths', (t) => {
  const env = qualifyWorkspace(t);
  const built = qualifyMain([
    'build', '--manifest', 'manifest.json',
    '--acceptance', 'arm-B-acceptance.json', '--acceptance', 'arm-E-acceptance.json',
    '--arm', 'B', '--arm', 'E', '--out', 'out-json', '--json',
  ], { root: env.root });
  assert.equal(built.exitCode, 0, built.lines.join('\n'));
  assert.equal(existsSync(join(env.root, 'out-json', DRAFT_FILE_NAME)), true);
  assert.ok(built.lines.some((line) => line.includes('"draft"')));

  const failed = qualifyMain([
    'build', '--manifest', 'manifest.json', '--acceptance', 'missing.json', '--out', 'out-fail',
  ], { root: env.root });
  assert.equal(failed.exitCode, 2);
  assert.match(failed.lines[0], /does not exist/u);

  const verifyMissing = qualifyMain(['verify', '--draft', 'missing-draft.json', '--signed', 'signed.json'], { root: env.root });
  assert.equal(verifyMissing.exitCode, 2);
  assert.match(verifyMissing.lines[0], /does not exist/u);
});

// -------------------------------------------------------------- stage2-records --

test('records: describeValidation budget/provider success and CLI usage error', (t) => {
  const dir = tempDir(t, 'records');
  const budgetLine = describeValidation({
    kind: BUDGET_APPROVAL_KIND, recordPath: 'approval.json',
    validation: { ok: true, values: { planId: 'plan-1', approvedBy: 'owner-1' } },
  });
  assert.match(budgetLine[0], /approved approval\.json: plan plan-1, approved by owner-1/u);
  const providerLine = describeValidation({
    kind: PROVIDER_FREEZE_KIND, recordPath: 'freeze.json',
    validation: {
      ok: true,
      values: { providerId: 'p', model: 'm', pricing: { inputPerMillionTokensUsd: 1, outputPerMillionTokensUsd: 2 } },
    },
  });
  assert.match(providerLine[0], /frozen freeze\.json: p m at 1\/2 USD per Mtok/u);

  const unknown = recordsMain(['--kind', 'bogus', '--record', 'x.json'], { root: dir });
  assert.equal(unknown.exitCode, 2);
  assert.match(unknown.lines[0], /usage error: --kind must be one of/u);
});

// ------------------------------------------------------------------- stage2-e1 --

function e1Root(t, { hiddenSource } = {}) {
  const root = tempDir(t, 'e1-root');
  mkdirSync(join(root, 'spec'), { recursive: true });
  copyFileSync(join(repo, 'benchmark', 'plan.json'), join(root, 'spec', 'plan.json'));
  copyFileSync(join(repo, 'benchmark', 'tasks.json'), join(root, 'spec', 'tasks.json'));
  mkdirSync(join(root, 'benchmarks', 'evaluator'), { recursive: true });
  if (hiddenSource === undefined) {
    copyFileSync(join(repo, 'benchmarks', 'evaluator', 'pilot-hidden.mjs'), join(root, 'benchmarks', 'evaluator', 'pilot-hidden.mjs'));
  } else {
    writeFileSync(join(root, 'benchmarks', 'evaluator', 'pilot-hidden.mjs'), hiddenSource);
  }
  return root;
}

function e1Workspace(root, name = 'ws') {
  const ws = join(root, '.ocf', name);
  mkdirSync(join(ws, 'backend', 'cmd', 'server'), { recursive: true });
  writeFileSync(join(ws, 'backend', 'go.mod'), 'module example.com/test\n');
  writeFileSync(join(ws, 'backend', 'cmd', 'server', 'main.go'), 'package main\n');
  return ws;
}

function fakeToolchain(handler) {
  return {
    probe: async () => ({ available: true, version: 'test' }),
    run: async (command, args) => {
      const result = handler(command, args);
      return {
        code: result.code ?? 0,
        stdout: Buffer.from(result.stdout ?? ''),
        stderr: Buffer.from(result.stderr ?? ''),
        timedOut: false,
      };
    },
  };
}

test('e1: hidden evaluator empty map, provider module shape and CLI helpers', async (t) => {
  const root = e1Root(t, { hiddenSource: 'const evaluators = {};\n' });
  assert.throws(
    () => hiddenTaskIds({ root }),
    (error) => error instanceof E1RefusalError && /empty evaluators map/u.test(error.message),
  );

  const other = tempDir(t, 'e1-external');
  const external = join(other, 'provider.mjs');
  writeFileSync(external, 'export async function run() { return "ok"; }\n');
  const shape = checkProviderModuleShape(external, join(other, 'inside-root'));
  assert.equal(shape.file, 'external:provider.mjs');

  assert.throws(
    () => e1ParseCli(['prepare', '--nope', 'value']),
    (error) => error instanceof Error && /Unknown option|not allowed|nope/u.test(error.message),
  );
  const parsed = e1ParseCli(['accept', '--workspace', '.ocf/ws', '--task', 'T01', '--out', '.ocf/out', '--build-timeout-ms', '25']);
  assert.equal(parsed.buildTimeoutMs, 25);

  const record = {
    task: { id: 'T01', title: 'Auth' }, stack: 'full',
    workspace: { treeHash: hex('a'), fileCount: 2, totalBytes: 10, hashExcluded: ['node_modules'] },
    capabilities: [{ id: 'stack:full' }, { id: 'backend:postgres' }],
  };
  const lines = summarizePrepare(record, { workspaceDir: 'ws', preparePath: 'p.json' });
  assert.match(lines[0], /prepared T01 \(Auth\) as a fresh full workspace/u);
  assert.match(lines[4], /capabilities: 2 \(stack:full, backend:postgres\)/u);

  const acceptLines = summarizeAcceptance({
    task: { id: 'T01' }, status: 'refused', reason: 'missing tools',
    workspace: { treeHash: hex('b'), commitSource: 'enclosing' },
    source: { repository: { commit: 'c'.repeat(40) } },
    public: null,
    hidden: { covered: false, status: 'not_covered', reason: 'no hidden assertions' },
  }, 'a.json');
  assert.ok(acceptLines.some((line) => /hidden: not_covered — no hidden assertions/u.test(line)));

  const usage = await e1Main(['bogus']);
  assert.equal(usage, E1_EXIT.usage);
});

test('e1: accept drives the database failure branches through the injected toolchain', async (t) => {
  const root = e1Root(t);
  const ws = e1Workspace(root);
  const scenarios = [
    {
      name: 'docker-run-fails',
      handler: (command, args) => {
        if (command === 'git') return { code: 0, stdout: args[0] === 'status' ? '' : 'abc\n' };
        if (command === 'docker' && args[0] === 'run') return { code: 1, stderr: 'no daemon\n' };
        return { code: 0 };
      },
      pattern: /docker run failed for postgres:17\.12: no daemon/u,
    },
    {
      name: 'database-never-ready',
      handler: (command, args) => {
        if (command === 'git') return { code: 0, stdout: args[0] === 'status' ? '' : 'abc\n' };
        if (command === 'docker' && args[0] === 'run') return { code: 0, stdout: 'container-id\n' };
        if (command === 'docker' && args[0] === 'exec') return { code: 1 };
        return { code: 0 };
      },
      pattern: /did not become ready/u,
    },
    {
      name: 'docker-port-unexpected',
      handler: (command, args) => {
        if (command === 'git') return { code: 0, stdout: args[0] === 'status' ? '' : 'abc\n' };
        if (command === 'docker' && args[0] === 'run') return { code: 0, stdout: 'container-id\n' };
        if (command === 'docker' && args[0] === 'exec') return { code: 0 };
        if (command === 'docker' && args[0] === 'port') return { code: 0, stdout: 'not-a-binding\n' };
        return { code: 0 };
      },
      pattern: /docker port returned an unexpected binding/u,
    },
    {
      name: 'migrate-fails',
      handler: (command, args) => {
        if (command === 'git') return { code: 0, stdout: args[0] === 'status' ? '' : 'abc\n' };
        if (command === 'docker' && args[0] === 'run') return { code: 0, stdout: 'container-id\n' };
        if (command === 'docker' && args[0] === 'exec') return { code: 0 };
        if (command === 'docker' && args[0] === 'port') return { code: 0, stdout: '127.0.0.1:54321\n' };
        if (args[0] === 'migrate') return { code: 1, stderr: 'migration failed\n' };
        return { code: 0 };
      },
      pattern: /workspace migrate job failed/u,
    },
  ];
  for (const scenario of scenarios) {
    const out = join(root, '.ocf', 'accept-' + scenario.name);
    const result = await acceptWorkspace({
      root, workspace: ws, task: 'T01', out, toolchain: fakeToolchain(scenario.handler),
      readyTimeoutMs: 1, buildTimeoutMs: 1000, requestTimeoutMs: 1000,
    });
    assert.equal(result.record.status, 'fail', scenario.name);
    assert.match(result.record.failure.message, scenario.pattern, scenario.name);
    assert.equal(existsSync(result.acceptancePath), true);
  }
});

// ------------------------------------------------------------------- stage2-e3 --

test('e3: ablation replacement, refusal proof and describeResult branches', async (t) => {
  const dir = tempDir(t, 'e3-ablation');
  const armRoot = join(dir, 'arm');
  mkdirSync(join(armRoot, 'tools'), { recursive: true });
  writeFileSync(join(armRoot, CONTEXT_ENTRY_FILE), '#!/usr/bin/env node\nprocess.exit(0);\n');
  const policy = contextAblation('E-no-context');
  const changes = applyContextAblation(armRoot, policy);
  assert.deepEqual(changes, { written: [CONTEXT_ENTRY_FILE], removed: [CONTEXT_ENTRY_FILE] });
  assert.equal(readFileSync(join(armRoot, CONTEXT_ENTRY_FILE), 'utf8'), ablationEntrySource(policy));

  const dirEntryRoot = join(dir, 'arm-dir-entry');
  mkdirSync(join(dirEntryRoot, CONTEXT_ENTRY_FILE), { recursive: true });
  assert.throws(
    () => applyContextAblation(dirEntryRoot, policy),
    (error) => error instanceof E3RefusalError && /not a regular file/u.test(error.message),
  );

  const nonRefusingRoot = join(dir, 'arm-non-refusing');
  mkdirSync(join(nonRefusingRoot, 'tools'), { recursive: true });
  writeFileSync(join(nonRefusingRoot, CONTEXT_ENTRY_FILE), 'process.exit(0);\n');
  await assert.rejects(
    () => verifyContextAblation(nonRefusingRoot, policy),
    (error) => error instanceof E3RefusalError && /did not refuse context/u.test(error.message),
  );

  const prepareLines = describeE3Result('prepare', {
    record: {
      cell: { cellId: 'stage2-E3-E-no-context-T06-1' }, status: 'ablated',
      baseline: { treeHash: hex('a') }, workspace: { treeHash: hex('b') },
      difference: { hash: hex('c'), entryCount: 1 },
      ablation: { verified: { refused: ['context', 'inspect'] } },
    },
    preparePath: 'e3-prepare.json',
  });
  assert.ok(prepareLines.some((line) => /refused entry points: context, inspect/u.test(line)));

  const acceptLines = describeE3Result('accept', {
    record: {
      task: { id: 'T13' }, status: 'not_covered', reason: 'hidden missing',
      evidence: { hidden: { covered: false, reason: 'no hidden assertions for T13' } },
      verdictSource: 'delegated refusal', cost: { modelCalls: 0, usd: 0 },
    },
    acceptancePath: 'e3-acceptance.json',
  });
  assert.ok(acceptLines.some((line) => /hidden: not covered — no hidden assertions for T13/u.test(line)));
  assert.ok(acceptLines.some((line) => /^accept T13 \(not_covered\): hidden missing$/u.test(line)));

  const usage = await e3Main(['bogus'], { root: dir });
  assert.equal(usage.exitCode, E3_EXIT.usage);
  assert.match(usage.lines[0], /usage error: unknown subcommand/u);
});

test('e3: prepareCell ablates a synthetic sealed snapshot and writes its record', async (t) => {
  const fixture = planRoot(t, { label: 'e3-prepare' });
  const out = tempDir(t, 'e3-prepare-out');
  // The output directory must be absent for claimOutput.
  rmSync(out, { recursive: true, force: true });
  const cell = fixture.plan.cells.find((candidate) => candidate.experiment === 'E3' && candidate.arm === 'E-no-context');
  const result = await prepareCell({
    root: fixture.root, cell: cell.cellId, snapshot: fixture.relative.manifestPath, out,
  });
  assert.equal(result.record.status, 'ablated');
  assert.equal(result.record.ablation.applied, true);
  assert.deepEqual(result.record.ablation.written, [CONTEXT_ENTRY_FILE]);
  assert.equal(result.record.difference.differs, true);
  assert.equal(existsSync(result.preparePath), true);
});

test('e3: acceptWorkspace and main accept propagate a delegated refusal and cross-check cells', async (t) => {
  const fixture = planRoot(t, { label: 'e3-accept' });
  const emptyWorkspace = tempDir(t, 'e3-empty-ws');
  const out = join(tempDir(t, 'e3-out-parent'), 'accept');
  const result = await acceptE3Workspace({
    root: fixture.root, workspace: emptyWorkspace, task: 'T13', out,
    toolchain: fakeToolchain((command, args) => {
      if (command === 'git') return { code: 0, stdout: args[0] === 'status' ? '' : 'abc\n' };
      return { code: 0 };
    }),
  });
  assert.equal(result.record.status, 'refused');
  assert.equal(result.record.evidence.hidden.covered, false);
  assert.equal(existsSync(result.acceptancePath), true);

  const outMain = join(tempDir(t, 'e3-out-main'), 'accept');
  const cli = await e3Main([
    'accept', '--workspace', emptyWorkspace, '--task', 'T13', '--out', outMain, '--json',
  ], { root: fixture.root });
  assert.equal(cli.exitCode, E3_EXIT.refusal);
  assert.ok(cli.lines.some((line) => /hidden: not covered/u.test(line)));
  assert.equal(existsSync(join(outMain, 'e3-acceptance.json')), true);

  // A cell that belongs to another task or arm is refused before any acceptance work.
  const variantCell = fixture.plan.cells.find((c) => c.experiment === 'E3' && c.arm === 'E-no-context' && c.taskId === 'T06');
  const base = {
    root: fixture.root, workspace: emptyWorkspace, out: join(tempDir(t, 'e3-mismatch'), 'out'),
    snapshot: fixture.relative.manifestPath,
  };
  const otherTaskCell = fixture.plan.cells.find((c) => c.experiment === 'E3' && c.taskId === 'T08');
  await assert.rejects(
    () => acceptE3Workspace({ ...base, task: 'T06', cell: otherTaskCell.cellId }),
    (error) => /is task T08, not T06/u.test(error.message),
  );
  const wrongArmCell = fixture.plan.cells.find((c) => c.experiment === 'E3' && c.arm === 'E-no-context' && c.taskId === 'T06');
  await assert.rejects(
    () => acceptE3Workspace({ ...base, task: 'T06', arm: 'E', cell: wrongArmCell.cellId }),
    (error) => /is arm E-no-context, not E/u.test(error.message),
  );
});

test('e3: prepare and accept surface a broken frozen task set', async (t) => {
  const fixture = planRoot(t, {
    label: 'e3-bad-tasks',
    mutateTasks: (tasks) => {
      const t06 = tasks.find((record) => record.id === 'T06');
      if (t06) t06.phase = 'greenfield';
    },
  });
  const cell = fixture.plan.cells.find((candidate) => candidate.experiment === 'E3' && candidate.taskId === 'T06');
  const out = tempDir(t, 'e3-bad-out');
  rmSync(out, { recursive: true, force: true });
  await assert.rejects(
    () => prepareCell({ root: fixture.root, cell: cell.cellId, snapshot: fixture.relative.manifestPath, out }),
    (error) => /the frozen task set did not verify/u.test(error.message),
  );
  const emptyWorkspace = tempDir(t, 'e3-bad-ws');
  const acceptOut = join(tempDir(t, 'e3-bad-accept'), 'out');
  await assert.rejects(
    () => acceptE3Workspace({ root: fixture.root, workspace: emptyWorkspace, task: 'T06', out: acceptOut }),
    (error) => /the frozen task set did not verify/u.test(error.message),
  );
});
