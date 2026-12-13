import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  contentDigest,
  createManifest,
  createTar,
  manifestDigest,
  serializeManifest,
  sha256,
} from '../../benchmarks/evaluator/freeze.mjs';
import {
  BUILD_TASK_ID,
  discoverProposalPath,
  planStage2,
  validateStage2Plan,
} from '../../benchmarks/analysis/stage2-plan.mjs';

const repo = fileURLToPath(new URL('../../', import.meta.url));
const script = join(repo, 'benchmarks/analysis/stage2-plan.mjs');
const repoSnapshot = join(repo, 'benchmarks/snapshots/cms-deb3e2afb373/manifest.json');
const proposalPath = discoverProposalPath(repo);
const proposal = JSON.parse(readFileSync(proposalPath, 'utf8'));
const tasksPath = join(dirname(proposalPath), 'tasks.json');
const ALL_TASK_IDS = JSON.parse(readFileSync(tasksPath, 'utf8')).map((record) => record.id);
const json = (value) => JSON.stringify(value, null, 2) + '\n';
const rel = (path) => relative(repo, path).split(sep).join('/');

function scratch(t) {
  const root = join(repo, '.ocf');
  mkdirSync(root, { recursive: true });
  const dir = mkdtempSync(join(root, 'stage2-plan-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/**
 * One package exactly as benchmarks/evaluator/freeze.mjs builds it.
 *
 * Reusing the generator's own tar writer, content digest and manifest writer keeps this fixture honest:
 * the test cannot invent a schema shape the real freeze tool never emits.
 */
function sealedPackage({ kind, label, module, root, archiveName, files }) {
  const entries = files.map((file) => ({ path: file.path, mode: 0o644, data: file.data }));
  const archiveBuffer = createTar(entries);
  const records = files.map((file) => ({
    path: file.path,
    bytes: Buffer.byteLength(file.data),
    mode: '100644',
    sha256: sha256(file.data),
  }));
  return {
    kind,
    label,
    module,
    root,
    archiveName,
    files: records,
    excluded: [],
    totalBytes: records.reduce((sum, file) => sum + file.bytes, 0),
    archiveBuffer,
    archiveSha256: sha256(archiveBuffer),
    archiveBytes: archiveBuffer.length,
    contentSha256: contentDigest(records),
  };
}

function armPackage(arm) {
  const root = 'benchmarks/apps/arm-' + arm.toLowerCase();
  return sealedPackage({
    kind: 'arm',
    label: arm,
    root,
    archiveName: 'arm-' + arm.toLowerCase() + '.tar',
    files: [{ path: root + '/main.go', data: 'package main // sealed arm ' + arm + '\n' }],
  });
}

function modulePackage() {
  return sealedPackage({
    kind: 'linked',
    module: 'example.com/orangecode/orangeserve',
    root: 'go/orangeserve',
    archiveName: 'linked-orangeserve.tar',
    files: [{ path: 'go/orangeserve/go.mod', data: 'module example.com/orangecode/orangeserve\n' }],
  });
}

/** A sealed D2 arm-snapshot package written the way freeze.mjs writes it. */
function freeze(t, { arms = ['B', 'E'], mutate } = {}) {
  const dir = scratch(t);
  const packageDir = join(dir, 'snapshots', 'cms-test');
  mkdirSync(packageDir, { recursive: true });
  const packages = arms.map(armPackage).concat([modulePackage()]);
  for (const pkg of packages) writeFileSync(join(packageDir, pkg.archiveName), pkg.archiveBuffer);
  const manifest = createManifest({ sourceCommit: 'a'.repeat(40), sourceRef: 'HEAD', packages });
  if (mutate !== undefined) mutate(manifest, { packageDir, packages });
  const manifestPath = join(packageDir, 'manifest.json');
  writeFileSync(manifestPath, serializeManifest(manifest));
  return { dir, packageDir, manifestPath, manifest, packages };
}

/** Re-seal a manifest after editing it, so a tampered claim still carries a valid self hash. */
function reseal(fixture, mutate) {
  mutate(fixture.manifest);
  fixture.manifest.manifestSha256 = manifestDigest(fixture.manifest);
  writeFileSync(fixture.manifestPath, serializeManifest(fixture.manifest));
}

function providerFreeze(t, mutate = () => {}) {
  const dir = scratch(t);
  const record = {
    schemaVersion: '1.0',
    kind: 'stage2-provider-freeze',
    frozen: true,
    provider: {
      id: 'test-provider',
      model: 'fake/model-1',
      pricing: { inputPerMillionTokensUsd: 3, outputPerMillionTokensUsd: 15 },
    },
    notes: 'stage2 plan test fixture',
  };
  mutate(record);
  const path = join(dir, 'provider-freeze.json');
  writeFileSync(path, json(record));
  return { dir, path };
}

function build(fixture, extra = {}) {
  return planStage2({ root: repo, manifestPath: fixture.manifestPath, ...extra });
}

function cli(args) {
  const result = spawnSync(process.execPath, [script, ...args], { cwd: repo, encoding: 'utf8', timeout: 60000 });
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  return result;
}

/** A proposal copy in a scratch directory, with the frozen task set copied beside it. */
function proposalVariant(fixture, mutate) {
  const path = join(fixture.dir, 'proposal-variant.json');
  copyFileSync(tasksPath, join(fixture.dir, 'tasks.json'));
  writeFileSync(path, json(mutate(structuredClone(proposal))));
  return path;
}

test('the repository D2 arm snapshot verifies and yields the frozen Stage-2 protocol', () => {
  const { plan } = planStage2({ root: repo, manifestPath: repoSnapshot });
  assert.equal(plan.source.d2Manifest.kind, 'ocf-cms-arm-snapshot');
  assert.equal(plan.source.d2Manifest.schemaVersion, '1.0');
  assert.deepEqual(plan.source.arms.map((arm) => arm.arm), ['B', 'E', 'E-no-context']);
  assert.equal(plan.validation.cellCount, 102);
  // No frozen provider record exists, so the plan claims no model and no money.
  assert.equal(plan.protocol.provider.frozen, false);
  assert.equal(plan.budget.worstCaseUsd, null);
  assert.equal(plan.source.providerFreeze, null);
});

test('identical frozen inputs always produce byte-identical plans', (t) => {
  const fixture = freeze(t);
  const first = build(fixture);
  const second = build(fixture);
  assert.equal(first.text, second.text);
  assert.equal(first.plan.planId, second.plan.planId);

  const firstOut = join(fixture.dir, 'out-a');
  const secondOut = join(fixture.dir, 'out-b');
  for (const out of [firstOut, secondOut]) {
    const result = cli(['--manifest', fixture.manifestPath, '--out', out]);
    assert.equal(result.status, 0, result.stdout);
  }
  assert.equal(readFileSync(join(firstOut, 'plan.json'), 'utf8'), readFileSync(join(secondOut, 'plan.json'), 'utf8'));
  assert.equal(readFileSync(join(firstOut, 'plan.json'), 'utf8'), first.text);
});

test('the plan carries no timestamp, no absolute path and no unfrozen money', (t) => {
  const fixture = freeze(t);
  const { plan, text } = build(fixture);
  assert.doesNotMatch(text, /\d{4}-\d{2}-\d{2}T/);
  assert.equal(text.includes('frozenAt'), false);
  assert.equal(text.includes(repo), false);
  assert.equal(text.includes(fixture.dir), false);
  assert.equal(plan.budget.pricing.frozen, false);
  assert.equal(plan.budget.worstCaseUsd, null);
  assert.match(plan.budget.worstCaseUsdBasis, /no frozen provider record supplies prices/);
});

test('E1, E2 and E3 expand to every frozen combination exactly once', (t) => {
  const fixture = freeze(t);
  const { plan } = build(fixture);
  assert.deepEqual(plan.experiments.map((experiment) => [experiment.id, experiment.cellCount]), [
    ['E1', 6],
    ['E2', 72],
    ['E3', 24],
  ]);
  assert.deepEqual(plan.protocol.expectedCellCounts, { E1: 6, E2: 72, E3: 24 });
  assert.equal(plan.budget.cellCount, 102);
  assert.equal(plan.budget.tokenCeilingTotal, 12600000);
  assert.equal(plan.budget.toolCallCeilingTotal, 11400);
  assert.equal(plan.budget.wallSecondsTotal, 216000);
  assert.equal(plan.budget.worstCaseUsd, null);
  assert.deepEqual(plan.validation, {
    cellCount: 102,
    uniqueCellIds: true,
    duplicates: [],
    missing: [],
    complete: true,
  });

  const ids = new Set(plan.cells.map((cell) => cell.cellId));
  assert.equal(ids.size, plan.cells.length);
  for (const cell of plan.cells) {
    assert.equal(cell.cellId, 'stage2-' + cell.experiment + '-' + cell.arm + '-' + cell.taskId + '-' + cell.repetition);
  }

  // E1 scores one full build per arm and repetition: the diagnostic subflows are ordered steps inside
  // that cell, never separately budgeted cells.
  const greenfield = plan.cells.filter((cell) => cell.experiment === 'E1');
  assert.equal(greenfield.length, 6);
  for (const cell of greenfield) {
    assert.equal(cell.taskId, BUILD_TASK_ID);
    assert.equal(cell.subflows.length, 4);
    assert.equal(cell.limits.tokenCeiling, 500000);
  }

  const maintenanceTasks = new Set(plan.cells.filter((cell) => cell.experiment === 'E2').map((cell) => cell.taskId));
  assert.deepEqual([...maintenanceTasks].sort(), proposal.maintenance.taskIds.slice().sort());
  const ablationTasks = new Set(plan.cells.filter((cell) => cell.experiment === 'E3').map((cell) => cell.taskId));
  assert.deepEqual([...ablationTasks].sort(), proposal.contextAblation.taskIds.slice().sort());
  const ablationArms = new Set(plan.cells.filter((cell) => cell.experiment === 'E3').map((cell) => cell.arm));
  assert.deepEqual([...ablationArms].sort(), proposal.contextAblation.arms.slice().sort());

  // The task set is derived from the frozen bytes, and every arm traces back to a verified archive.
  assert.deepEqual(plan.source.taskSet.taskIds, ALL_TASK_IDS.slice().sort());
  assert.equal(plan.source.taskSet.path, rel(tasksPath));
  assert.equal(plan.source.evaluator.path, 'benchmarks/evaluator');
  assert.match(plan.source.evaluator.sha256, /^[0-9a-f]{64}$/);
  for (const arm of plan.source.arms) {
    assert.match(arm.archiveSha256, /^[0-9a-f]{64}$/);
    assert.ok(arm.archiveBytes > 0);
    assert.equal(readFileSync(join(repo, arm.archivePath)).length, arm.archiveBytes);
  }
  assert.deepEqual(plan.source.linkedModules.map((module) => module.module), ['example.com/orangecode/orangeserve']);
});

test('the frozen seed randomises cell order and a different seed reorders the same cells', (t) => {
  const fixture = freeze(t);
  const { plan } = build(fixture);
  const arms = plan.cells.slice(0, 24).map((cell) => cell.arm);
  const switches = arms.filter((arm, index) => index > 0 && arm !== arms[index - 1]).length;
  assert.ok(switches > 8, 'expected an interleaved arm order, saw ' + switches + ' switches');

  const variant = proposalVariant(fixture, (copy) => ({
    ...copy,
    randomizationSeed: proposal.randomizationSeed + 1,
  }));
  const { plan: reseeded } = build(fixture, { proposalPath: variant });
  assert.deepEqual(
    reseeded.cells.map((cell) => cell.cellId).sort(),
    plan.cells.map((cell) => cell.cellId).sort(),
    'the reseeded plan must contain exactly the same cells',
  );
  assert.notDeepEqual(reseeded.cells.map((cell) => cell.cellId), plan.cells.map((cell) => cell.cellId));
  assert.equal(reseeded.seed, proposal.randomizationSeed + 1);
});

test('a duplicate or a missing cell is refused instead of reported', (t) => {
  const fixture = freeze(t);
  const { plan } = build(fixture);
  assert.throws(
    () => validateStage2Plan({ experiments: plan.experiments, cells: [...plan.cells, plan.cells[0]] }),
    /repeats 1 cell/,
  );
  assert.throws(
    () => validateStage2Plan({ experiments: plan.experiments, cells: plan.cells.slice(1) }),
    /missing 1 cell/,
  );
  assert.throws(
    () => validateStage2Plan({
      experiments: plan.experiments,
      cells: [...plan.cells, {
        cellId: 'stage2-E9-B-T99-1',
        experiment: 'E9',
        arm: 'B',
        taskId: 'T99',
        repetition: 1,
        seed: plan.seed,
        limits: plan.cells[0].limits,
      }],
    }),
    /not part of the frozen protocol/,
  );
});

test('a tampered archive sha256 or manifest self hash is refused', (t) => {
  // The archive bytes still hash to their real digest; only the sealed claim was edited and re-sealed.
  const archiveClaim = freeze(t);
  reseal(archiveClaim, (manifest) => {
    manifest.arms[0].archive.sha256 = 'f'.repeat(64);
  });
  assert.throws(() => build(archiveClaim), /arm-b\.tar hashes to [0-9a-f]{64} but the sealed manifest records f{64}/);

  // The self hash no longer covers the manifest, so the package was modified after sealing.
  const selfHash = freeze(t);
  selfHash.manifest.manifestSha256 = '0'.repeat(64);
  writeFileSync(selfHash.manifestPath, serializeManifest(selfHash.manifest));
  assert.throws(() => build(selfHash), /manifest self hash does not match/);

  // The recorded byte length disagrees with the archive on disk.
  const byteClaim = freeze(t);
  reseal(byteClaim, (manifest) => {
    manifest.arms[0].archive.bytes += 1;
  });
  assert.throws(() => build(byteClaim), /is \d+ bytes but the sealed manifest records \d+/);

  // An archive rebuilt with different contents cannot pass by re-sealing its own record.
  const rebuilt = freeze(t);
  const rebuiltArm = rebuilt.packages[0];
  // Same length, different bytes, so only the recomputed entry digest can catch the substitution.
  const replacement = createTar([{ path: rebuiltArm.files[0].path, mode: 0o644, data: 'package main // sealed arm Z\n' }]);
  writeFileSync(join(rebuilt.packageDir, rebuiltArm.archiveName), replacement);
  reseal(rebuilt, (manifest) => {
    manifest.arms[0].archive.sha256 = sha256(replacement);
    manifest.arms[0].archive.bytes = replacement.length;
  });
  assert.throws(() => build(rebuilt), /archive entry .* hashes to .* but its record lists/);
});

test('an archive that is missing from disk or escapes the package is refused', (t) => {
  const missing = freeze(t);
  rmSync(join(missing.packageDir, 'arm-b.tar'));
  assert.throws(() => build(missing), /arm B archive is missing on disk: .*arm-b\.tar/);

  const escapes = freeze(t);
  reseal(escapes, (manifest) => {
    manifest.arms[0].archive.path = '../arm-b.tar';
  });
  assert.throws(() => build(escapes), /is not a sealed arm snapshot: arm B archive name is missing or unsafe/);

  const foreignKind = freeze(t);
  foreignKind.manifest.kind = 'd2-freeze-manifest';
  foreignKind.manifest.manifestSha256 = manifestDigest(foreignKind.manifest);
  writeFileSync(foreignKind.manifestPath, serializeManifest(foreignKind.manifest));
  assert.throws(() => build(foreignKind), /kind must be ocf-cms-arm-snapshot|unexpected manifest kind/);
});

test('an arm that the package does not freeze is refused instead of assumed', (t) => {
  const fixture = freeze(t, { arms: ['B'] });
  assert.throws(() => build(fixture), /pins no archive for arm\(s\): E, E-no-context/);
});

test('the context ablation arm is pinned through its base arm', (t) => {
  const fixture = freeze(t);
  const { plan } = build(fixture);
  const variant = plan.source.arms.find((arm) => arm.arm === 'E' + '-no-context');
  assert.equal(variant.source, 'context-variant');
  assert.equal(variant.baseArm, 'E');
  assert.equal(variant.context, 'without-context');
  const base = plan.source.arms.find((arm) => arm.arm === 'E');
  assert.equal(variant.archiveSha256, base.archiveSha256);
});

test('a task set that does not declare a required task is refused', (t) => {
  const fixture = freeze(t);
  const variant = proposalVariant(fixture, (copy) => copy);
  writeFileSync(join(fixture.dir, 'tasks.json'), json(
    ALL_TASK_IDS.filter((id) => id !== 'T10').map((id) => ({ id })),
  ));
  assert.throws(() => build(fixture, { proposalPath: variant }), /does not declare task\(s\): T10/);
});

test('a frozen provider record pins the model and the price envelope', (t) => {
  const fixture = freeze(t);
  const frozen = providerFreeze(t);
  const first = build(fixture, { providerFreezePath: frozen.path });
  const second = build(fixture, { providerFreezePath: frozen.path });
  assert.equal(first.text, second.text);
  const { plan } = first;
  assert.deepEqual(plan.protocol.provider, {
    frozen: true,
    id: 'test-provider',
    model: 'fake/model-1',
    pricing: { inputPerMillionTokensUsd: 3, outputPerMillionTokensUsd: 15 },
  });
  assert.equal(plan.source.providerFreeze.path, rel(frozen.path));
  assert.match(plan.source.providerFreeze.sha256, /^[0-9a-f]{64}$/);
  assert.equal(plan.budget.pricing.frozen, true);
  // Upper bound only: every ceiling token billed at the higher frozen rate.
  assert.equal(plan.budget.worstCaseUsd, 189);
  assert.match(plan.budget.worstCaseUsdBasis, /higher frozen rate/);
});

test('an unfrozen provider record is refused', (t) => {
  const fixture = freeze(t);
  const unfrozen = providerFreeze(t, (record) => {
    record.frozen = false;
  });
  assert.throws(
    () => build(fixture, { providerFreezePath: unfrozen.path }),
    /is not frozen/,
  );
});

test('a proposal that drifts from the frozen protocol is refused', (t) => {
  const fixture = freeze(t);
  const variant = proposalVariant(fixture, (copy) => ({
    ...copy,
    maintenance: { ...copy.maintenance, taskIds: copy.maintenance.taskIds.slice(0, 11) },
  }));
  assert.throws(() => build(fixture, { proposalPath: variant }), /maintenance\.taskIds length is 11/);
});

test('the CLI separates a usage error from a verification failure', (t) => {
  const fixture = freeze(t);
  const usage = cli([]);
  assert.equal(usage.status, 2);
  assert.match(usage.stdout, /^usage error: --manifest/);

  const unknown = cli(['--manifest', fixture.manifestPath, '--bogus']);
  assert.equal(unknown.status, 2);
  assert.match(unknown.stdout, /^usage error: Unknown option/);

  const missing = cli(['--manifest', join(fixture.dir, 'absent.json')]);
  assert.equal(missing.status, 1);
  assert.match(missing.stdout, /^stage2 plan failed: cannot read D2 arm snapshot manifest/);

  const tampered = freeze(t);
  writeFileSync(join(tampered.packageDir, 'arm-b.tar'), 'rewritten after freezing\n');
  const refused = cli(['--manifest', tampered.manifestPath]);
  assert.equal(refused.status, 1);
  assert.match(refused.stdout, /^stage2 plan failed: D2 arm snapshot manifest .*arm-b\.tar hashes to/);
});

test('the CLI refuses a resealed archive claim and a broken self hash', (t) => {
  const archiveClaim = freeze(t);
  reseal(archiveClaim, (manifest) => {
    manifest.arms[0].archive.sha256 = 'e'.repeat(64);
  });
  const claimed = cli(['--manifest', archiveClaim.manifestPath]);
  assert.equal(claimed.status, 1);
  assert.match(claimed.stdout, /arm-b\.tar hashes to/);

  const selfHash = freeze(t);
  selfHash.manifest.manifestSha256 = '1'.repeat(64);
  writeFileSync(selfHash.manifestPath, serializeManifest(selfHash.manifest));
  const broken = cli(['--manifest', selfHash.manifestPath]);
  assert.equal(broken.status, 1);
  assert.match(broken.stdout, /manifest self hash does not match/);
});
