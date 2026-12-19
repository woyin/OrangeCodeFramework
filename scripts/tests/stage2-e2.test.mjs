
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  ACCEPTANCE_FILE,
  BROWSER_WITNESS_ASSERTION,
  BROWSER_WITNESS_KIND,
  CANCELLATION_WITNESS_ASSERTION,
  CANCELLATION_WITNESS_KIND,
  EVOLVE_FILE,
  EXIT,
  FAULT_CATALOG,
  FAULT_TASK_IDS,
  GateError,
  PREPARE_FILE,
  RefusalError,
  T09_BROWSER_WITNESS_ASSERTION,
  UsageError,
  acceptWorkspace,
  assertEquivalentInjections,
  articleListErrorAssertion,
  assertOutsideRepository,
  browserWitnessFor,
  browserWitnessObservation,
  browserWitnessPreflight,
  browserWitnessVerdict,
  cancellationWitnessFor,
  cancellationWitnessObservation,
  cancellationWitnessVerdict,
  composeAcceptance,
  evolveChain,
  exitCodeFor,
  faultExpectation,
  faultObservation,
  hiddenEvidence,
  main,
  parseCli,
  prepareCell,
  readMaintenancePlan,
  readSealedSnapshot,
  resolveArm,
  resolveE2Task,
  runBrowserWitness,
  runCancellationWitness,
  suiteCheckIds,
  validateFaultCatalog,
} from '../../benchmarks/analysis/stage2-e2.mjs';

// Exercises the real Stage-2 E2 scaffolding against the frozen D2 snapshot and the frozen proposal.
// No Docker, no server and no model is required: the acceptance path is driven through an injected
// toolchain so the refusal is proven without starting anything.
const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
const manifestPath = 'benchmarks/snapshots/cms-deb3e2afb373/manifest.json';
const cli = join(repoRoot, 'benchmarks/analysis/stage2-e2.mjs');
const scratch = { path: null };
const plan = { value: null };
const prepared = { task: 'T05', arm: 'B', out: null, record: null, armRoot: null };

const sha256 = (value) => createHash('sha256').update(value).digest('hex');
const json = (value) => JSON.stringify(value, null, 2) + String.fromCharCode(10);

function scratchDir(label) {
  return mkdtempSync(join(scratch.path, label + '-'));
}

function invoke(args) {
  const result = spawnSync(process.execPath, [cli, ...args], {
    cwd: repoRoot, encoding: 'utf8', timeout: 120000,
  });
  if (result.error) throw result.error;
  return result;
}

/** A workspace shaped like an unpacked arm: backend/go.mod plus cmd/server, nothing else. */
function fakeWorkspace() {
  const root = scratchDir('workspace');
  mkdirSync(join(root, 'backend', 'cmd', 'server'), { recursive: true });
  writeFileSync(join(root, 'backend', 'go.mod'), 'module example.com/test\n');
  writeFileSync(join(root, 'backend', 'cmd', 'server', 'main.go'), 'package main\n');
  return root;
}

function fakeToolchain() {
  const commands = [];
  return {
    commands,
    probe: async () => ({ available: false, version: null, detail: 'not installed' }),
    run: async (command) => {
      commands.push(command);
      return { code: 1, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), timedOut: false };
    },
  };
}

before(() => {
  scratch.path = mkdtempSync(join(tmpdir(), 'ocf-e2-test-'));
  plan.value = readMaintenancePlan();
  prepared.out = join(scratchDir('prepare'), 'out');
});

after(() => {
  if (scratch.path) rmSync(scratch.path, { recursive: true, force: true });
});

// ------------------------------------------------------------- frozen inputs ----

test('the frozen plan and task set own the maintenance list and the sequential order', () => {
  assert.deepEqual(plan.value.maintenanceTaskIds, [
    'T05', 'T06', 'T07', 'T08', 'T09', 'T10', 'T11', 'T12', 'T13', 'T14', 'T15', 'T16',
  ]);
  assert.deepEqual(plan.value.order, ['T05', 'T07', 'T08', 'T11', 'T12', 'T15', 'T16', 'T18']);
  assert.equal(plan.value.minimumChanges, 8);
  assert.deepEqual(plan.value.arms, { control: 'B', treatment: 'E' });
  assert.match(plan.value.proposal.sha256, /^[0-9a-f]{64}$/u);
  assert.match(plan.value.taskSet.sha256, /^[0-9a-f]{64}$/u);

  const task = resolveE2Task('T05', plan.value);
  assert.equal(task.stack, 'view');
  assert.equal(task.phase, 'maintenance');
  assert.deepEqual(task.regressionIds, ['CMS-05', 'CMS-06', 'CMS-13']);
});

test('task and arm validation refuses anything outside the frozen sets', async () => {
  for (const task of ['T01', 'T04', 'T17', 'T18', 'T20', 't05', 'T5', 'T05x', '']) {
    assert.throws(() => resolveE2Task(task, plan.value), (error) => error instanceof UsageError
      && /frozen maintenance tasks/u.test(error.message), 'task ' + JSON.stringify(task) + ' must be refused');
  }
  assert.equal(resolveArm('b', plan.value), 'B');
  assert.equal(resolveArm('E', plan.value), 'E');
  for (const arm of ['A', 'C', 'D', 'F', 'BE', '']) {
    assert.throws(() => resolveArm(arm, plan.value), (error) => error instanceof UsageError
      && /frozen primary arms/u.test(error.message), 'arm ' + JSON.stringify(arm) + ' must be refused');
  }

  const out = join(scratchDir('reject'), 'out');
  await assert.rejects(
    () => prepareCell({ task: 'T01', arm: 'B', snapshot: manifestPath, out }),
    (error) => error instanceof UsageError && /frozen maintenance tasks/u.test(error.message),
  );
  await assert.rejects(
    () => prepareCell({ task: 'T05', arm: 'C', snapshot: manifestPath, out }),
    (error) => error instanceof UsageError && /frozen primary arms/u.test(error.message),
  );
  assert.equal(existsSync(out), false, 'a refused prepare writes nothing');
});

test('every output path must resolve outside the repository', () => {
  for (const target of ['.ocf/e2-test', 'docs/e2', 'benchmarks/e2', '.']) {
    assert.throws(() => assertOutsideRepository(target, { root: repoRoot }), (error) => error instanceof UsageError
      && /outside this repository/u.test(error.message), target + ' must be refused');
  }
  // The repository itself is refused as "inside", and its parent as "would contain it".
  assert.throws(() => assertOutsideRepository(repoRoot, { root: repoRoot }), (error) => error instanceof UsageError
    && /outside this repository/u.test(error.message));
  assert.throws(() => assertOutsideRepository(join(repoRoot, '..'), { root: repoRoot }),
    (error) => error instanceof UsageError && /must not contain this repository/u.test(error.message));
  assert.equal(assertOutsideRepository(scratch.path, { root: repoRoot }), scratch.path);
});

test('a tampered snapshot manifest is refused before anything is unpacked', () => {
  // The frozen manifest is a repository input, so the tampered copy stays in the sanctioned scratch
  // area (.ocf) and is removed before the test ends.
  const directory = join(repoRoot, '.ocf', 'stage2-e2-test-' + sha256(String(Date.now())).slice(0, 8));
  mkdirSync(directory, { recursive: true });
  try {
    const manifest = JSON.parse(readFileSync(join(repoRoot, manifestPath), 'utf8'));
    manifest.sourceRef = 'WORKING-TREE';
    const tampered = join(directory, 'manifest.json');
    writeFileSync(tampered, json(manifest));
    assert.throws(() => readSealedSnapshot(tampered, { root: repoRoot }), (error) => error instanceof RefusalError
      && /not sealed/u.test(error.message));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }

  // A manifest outside the repository is refused too: frozen evidence is a repository input.
  assert.throws(() => readSealedSnapshot(join(scratch.path, 'manifest.json'), { root: repoRoot }),
    (error) => error instanceof RefusalError && /must stay inside this repository/u.test(error.message));
});

// ------------------------------------------------------------------ prepare ----

test('prepare unpacks the sealed arm, records the baseline and repeats byte-identically', async () => {
  const first = await prepareCell({ task: prepared.task, arm: prepared.arm, snapshot: manifestPath, out: prepared.out });
  prepared.record = first.record;
  prepared.armRoot = first.armRoot;

  const record = prepared.record;
  assert.equal(record.kind, 'stage2-e2-prepare');
  assert.equal(record.status, 'prepared');
  assert.equal(record.arm, 'B');
  assert.equal(record.fault, null);
  assert.equal(record.task.id, 'T05');
  assert.deepEqual(record.cost, { usd: 0, modelCalls: 0, providerCalls: 0 });
  assert.equal(record.sequential.position, 0);
  assert.deepEqual(record.sequential.order, plan.value.order);
  assert.match(record.snapshot.sha256, /^[0-9a-f]{64}$/u);

  // The baseline digest is recomputed from the unpacked bytes, never copied from the manifest claim.
  assert.equal(record.baseline.fileCount, 67);
  assert.equal(record.baseline.treeHash, record.workspace.treeHash);
  const paths = record.baseline.files.map((file) => file.path);
  assert.deepEqual(paths, paths.slice().sort(), 'the file list is ordered by path');
  for (const file of record.baseline.files) {
    const actual = readFileSync(join(prepared.armRoot, file.path));
    assert.equal(sha256(actual), file.sha256, file.path + ' must match its recorded hash');
    assert.equal(actual.length, file.bytes, file.path + ' must match its recorded length');
  }
  const sealed = JSON.parse(readFileSync(join(repoRoot, manifestPath), 'utf8'));
  const arm = sealed.arms.find((candidate) => candidate.arm === 'B');
  assert.equal(record.archive.sha256, arm.archive.sha256);
  assert.equal(record.content.sha256, arm.content.sha256);
  // arm-e builds against workspace modules through relative replace directives, so every sealed
  // linked module must be unpacked and verified beside the arm.
  assert.deepEqual(record.linkedModules.map((module) => module.module),
    sealed.linkedModules.map((module) => module.module).slice().sort());
  for (const module of record.linkedModules) {
    assert.equal(module.verified.files, module.content.files);
    assert.equal(module.verified.bytes, module.content.bytes);
    assert.match(module.archive.sha256, /^[0-9a-f]{64}$/u);
    assert.ok(existsSync(join(prepared.out, 'snapshot', ...module.root.split('/'))), module.module + ' must be unpacked');
  }
  assert.ok(existsSync(join(prepared.out, 'snapshot', 'go', 'orangeserve', 'go.mod')));
  const recorded = arm.files.map((file) => file.path.slice((arm.root + '/').length)).sort();
  assert.deepEqual(paths.slice().sort(), recorded);

  const again = await prepareCell({
    task: prepared.task, arm: prepared.arm, snapshot: manifestPath, out: join(scratchDir('prepare-again'), 'out'),
  });
  assert.equal(readFileSync(join(prepared.out, PREPARE_FILE), 'utf8'),
    readFileSync(join(again.preparePath), 'utf8'), 'two prepares of the same cell must record identical bytes');
});

test('prepare refuses a non-empty output directory', async () => {
  const out = join(scratchDir('occupied'), 'out');
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, 'leftover.txt'), 'not evidence');
  await assert.rejects(
    () => prepareCell({ task: 'T05', arm: 'B', snapshot: manifestPath, out }),
    (error) => error instanceof UsageError && /empty or absent/u.test(error.message),
  );
  assert.equal(readFileSync(join(out, 'leftover.txt'), 'utf8'), 'not evidence');
});

// -------------------------------------------------------------------- faults ----

test('the fault catalog covers exactly the frozen fault tasks and stays observable', () => {
  assert.deepEqual(Object.keys(FAULT_CATALOG).sort(), FAULT_TASK_IDS.slice().sort());
  assert.deepEqual(validateFaultCatalog(FAULT_CATALOG, plan.value), FAULT_TASK_IDS.slice().sort());
  assert.throws(() => validateFaultCatalog({ ...FAULT_CATALOG, T05: FAULT_CATALOG.T06 }, plan.value),
    (error) => error instanceof RefusalError && /does not name as a fault task/u.test(error.message));

  const checks = suiteCheckIds();
  const t13 = faultExpectation({ taskId: 'T13', fault: FAULT_CATALOG.T13, suiteChecks: checks });
  assert.deepEqual(t13.witnessGroups, ['CMS-06', 'CMS-11', 'CMS-15']);
  assert.deepEqual(t13.missingWitnessGroups, ['CMS-15'], 'a group the frozen suite lacks is recorded, not dropped');
  assert.throws(
    () => faultExpectation({ taskId: 'T06', fault: { ...FAULT_CATALOG.T06, witnessGroups: ['CMS-99'] }, suiteChecks: checks }),
    (error) => error instanceof RefusalError && /would not be observable/u.test(error.message),
  );
});

test('a fault prepare injects both arms and records the equivalence', async () => {
  const out = join(scratchDir('fault-t06'), 'out');
  const result = await prepareCell({ task: 'T06', arm: 'B', snapshot: manifestPath, out });
  const record = result.record;
  assert.equal(record.status, 'fault_injected');
  assert.equal(record.fault.consistent, true);
  assert.equal(record.fault.fault, 'lost-update');
  assert.deepEqual(record.fault.invariants, ['article-update-cas']);
  assert.deepEqual(Object.keys(record.fault.injections).sort(), ['B', 'E']);
  assert.equal(record.fault.injections.B.applied.length, 2);
  assert.equal(record.fault.injections.E.applied.length, 1);
  assert.notEqual(record.workspace.treeHash, record.baseline.treeHash, 'the injected tree differs from the baseline');
  assert.equal(record.fault.observableFailure.runtime, 'not_executed');

  // The injected update keeps the placeholder referenced but no longer compares versions.
  const injected = readFileSync(join(result.armRoot, 'backend/internal/store/articles.go'), 'utf8');
  assert.ok(injected.includes('AND $2::int IS NOT NULL'));
  assert.ok(injected.includes('if current.Version != in.ExpectedVersion && false {'));
  // The other arm's throwaway tree is deleted: only the workspace and the record remain.
  assert.deepEqual(readdirSync(out).sort(), [PREPARE_FILE, 'snapshot']);
});

test('an inconsistent arm injection is refused and leaves no workspace', async () => {
  const out = join(scratchDir('fault-inconsistent'), 'out');
  const consistent = FAULT_CATALOG.T06;
  const catalog = {
    ...FAULT_CATALOG,
    T06: {
      ...consistent,
      patches: {
        ...consistent.patches,
        E: consistent.patches.E.map((patch) => ({ ...patch, invariant: 'some-other-invariant' })),
      },
    },
  };
  await assert.rejects(
    () => prepareCell({ task: 'T06', arm: 'B', snapshot: manifestPath, out, catalog }),
    (error) => error instanceof RefusalError
      && /does not implement invariants|cites undeclared invariant|is inconsistent/u.test(error.message),
  );
  assert.equal(existsSync(out), false, 'a refused fault prepare writes nothing');

  // The same comparison also refuses an arm that quietly drops one invariant of the pair.
  assert.throws(() => assertEquivalentInjections({
    expectation: { fault: 'x', class: 'y', invariants: ['a', 'b'], witnessGroups: ['CMS-06'], witnessChecks: ['CMS-06.01'] },
    arms: { B: { applied: [{ invariant: 'a' }] }, E: { applied: [{ invariant: 'a' }, { invariant: 'b' }] } },
  }), (error) => error instanceof RefusalError && /inconsistent/u.test(error.message));
});

test('a drifted anchor or a missing arm patch is refused before injection', async () => {
  const drifted = {
    ...FAULT_CATALOG,
    T09: {
      ...FAULT_CATALOG.T09,
      patches: {
        ...FAULT_CATALOG.T09.patches,
        B: FAULT_CATALOG.T09.patches.B.map((patch) => ({ ...patch, find: 'this text is not in the frozen arm' })),
      },
    },
  };
  const first = join(scratchDir('fault-drift'), 'out');
  await assert.rejects(
    () => prepareCell({ task: 'T09', arm: 'B', snapshot: manifestPath, out: first, catalog: drifted }),
    (error) => error instanceof RefusalError && /matched 0 time/u.test(error.message),
  );
  assert.equal(existsSync(first), false);

  const missingPatch = { ...FAULT_CATALOG, T14: { ...FAULT_CATALOG.T14, patches: { B: [] } } };
  assert.throws(() => validateFaultCatalog(missingPatch, {
    task: resolveE2Task('T14', plan.value),
    maintenanceTaskIds: plan.value.maintenanceTaskIds,
  }), (error) => error instanceof RefusalError && /declares no B patch/u.test(error.message));
});

// -------------------------------------------------------------------- evolve ----

test('evolve plans the frozen chain, chains the hashes and repeats byte-identically', async () => {
  const out = join(scratchDir('evolve-b'), 'out');
  const result = await evolveChain({ arm: 'B', snapshot: manifestPath, out, dryRun: true });
  const record = result.record;
  assert.equal(record.kind, 'stage2-e2-evolve');
  assert.equal(record.status, 'planned');
  assert.equal(record.dryRun, true);
  assert.equal(record.executed, false);
  assert.deepEqual(record.steps.map((step) => step.taskId), plan.value.order);
  assert.deepEqual(record.steps.map((step) => step.index), [0, 1, 2, 3, 4, 5, 6, 7]);
  for (const step of record.steps) assert.equal(step.status, 'planned');
  assert.match(record.chain.finalSha256, /^[0-9a-f]{64}$/u);
  assert.equal(record.chain.finalSha256, record.steps[record.steps.length - 1].chainSha256);
  assert.equal(record.chain.steps, 8);
  assert.deepEqual(record.cost, { usd: 0, modelCalls: 0, providerCalls: 0 });

  const again = await evolveChain({
    arm: 'B', snapshot: manifestPath, out: join(scratchDir('evolve-again'), 'out'), dryRun: true,
  });
  assert.equal(readFileSync(join(out, EVOLVE_FILE), 'utf8'), readFileSync(again.evolvePath, 'utf8'));

  // A different arm starts from different frozen bytes, so its chain cannot match.
  const other = await evolveChain({
    arm: 'E', snapshot: manifestPath, out: join(scratchDir('evolve-e'), 'out'), dryRun: true,
  });
  assert.notEqual(other.record.chain.finalSha256, record.chain.finalSha256);
});

test('evolve refuses a shortened or reordered chain, and refuses to run without --dry-run', async () => {
  const noDryRun = join(scratchDir('evolve-nodry'), 'out');
  await assert.rejects(
    () => evolveChain({ arm: 'B', snapshot: manifestPath, out: noDryRun }),
    (error) => error instanceof RefusalError && /pass --dry-run/u.test(error.message),
  );
  assert.equal(existsSync(noDryRun), false, 'a refused evolve writes nothing');

  const shortened = join(scratchDir('evolve-short'), 'out');
  await assert.rejects(
    () => evolveChain({ arm: 'B', snapshot: manifestPath, out: shortened, dryRun: true, steps: ['T05', 'T07'] }),
    (error) => error instanceof RefusalError && /missing: T08/u.test(error.message),
  );
  assert.equal(existsSync(shortened), false);

  const reordered = join(scratchDir('evolve-order'), 'out');
  const order = plan.value.order;
  await assert.rejects(
    () => evolveChain({
      arm: 'B', snapshot: manifestPath, out: reordered, dryRun: true, steps: [order[1], order[0], ...order.slice(2)],
    }),
    (error) => error instanceof RefusalError && /must stay in the frozen order/u.test(error.message),
  );
  assert.equal(existsSync(reordered), false);

  const extra = join(scratchDir('evolve-extra'), 'out');
  await assert.rejects(
    () => evolveChain({
      arm: 'B', snapshot: manifestPath, out: extra, dryRun: true, steps: ['T06', ...order],
    }),
    (error) => error instanceof RefusalError && /not in the frozen order: T06/u.test(error.message),
  );
});

// -------------------------------------------------------------------- accept ----

test('accept refuses a workspace without a backend or outside the scratch rule', async () => {
  const empty = scratchDir('empty-workspace');
  const refusal = await acceptWorkspace({
    workspace: empty, task: 'T05', out: join(scratchDir('accept-empty'), 'out'), toolchain: fakeToolchain(),
  });
  assert.equal(refusal.record.status, 'refused');
  assert.equal(refusal.exitCode, EXIT.refusal);
  assert.match(refusal.record.refusal.message, /no backend directory/u);
  assert.deepEqual(refusal.record.cost, { usd: 0, modelCalls: 0, providerCalls: 0 });

  await assert.rejects(
    () => acceptWorkspace({
      workspace: repoRoot, task: 'T05', out: join(scratchDir('accept-repo'), 'out'), toolchain: fakeToolchain(),
    }),
    (error) => error instanceof UsageError && /outside this repository/u.test(error.message),
  );
  await assert.rejects(
    () => acceptWorkspace({
      workspace: fakeWorkspace(), task: 'T01', out: join(scratchDir('accept-task'), 'out'), toolchain: fakeToolchain(),
    }),
    (error) => error instanceof UsageError && /frozen maintenance tasks/u.test(error.message),
  );
});

test('a missing toolchain refuses before any process starts and keeps the zero-cost record', async () => {
  const workspace = fakeWorkspace();
  const out = join(scratchDir('accept-missing'), 'out');
  const toolchain = fakeToolchain();
  const result = await acceptWorkspace({ workspace, task: 'T05', out, toolchain });
  const record = result.record;
  assert.equal(record.status, 'refused');
  assert.equal(result.exitCode, EXIT.refusal);
  assert.match(record.refusal.message, /docker, go/u);
  assert.deepEqual(record.refusal.details.missing, ['docker', 'go']);
  assert.deepEqual(toolchain.commands, [], 'a missing tool must not start docker, go or git');
  assert.equal(record.hidden.covered, false);
  assert.equal(record.hidden.status, 'not_covered');
  assert.equal(record.public, null);
  assert.equal(record.formal, false);
  assert.equal(record.independentReview, 'not_performed');
  assert.deepEqual(record.cost, { usd: 0, modelCalls: 0, providerCalls: 0 });
  const written = JSON.parse(readFileSync(join(out, ACCEPTANCE_FILE), 'utf8'));
  assert.deepEqual(written, record);
});

test('not_covered: a task without frozen hidden assertions can never be reported as passing', () => {
  assert.equal(hiddenEvidence('T06', plan.value.taskSet.taskIds).covered, true);
  const missing = hiddenEvidence('T05', plan.value.taskSet.taskIds);
  assert.equal(missing.covered, false);
  assert.match(missing.reason, /pilot-hidden\.mjs/u);

  const task = { id: 'T05' };
  const passingPublic = {
    status: 'pass', groups: ['CMS-05'], uncoveredGroups: [], counts: { checks: 8, passed: 8, failed: 0 }, results: [],
  };
  const notCovered = composeAcceptance({
    task,
    public: passingPublic,
    hidden: { covered: false, status: 'not_covered', task: 'T05', reason: missing.reason, counts: null, results: [] },
  });
  assert.equal(notCovered.status, 'not_covered');
  assert.ok(notCovered.uncovered.length > 0);
  assert.equal(EXIT.notCovered, 4);

  const passingHidden = { covered: true, status: 'pass', counts: { checks: 2, passed: 2, failed: 0 }, results: [] };
  assert.equal(composeAcceptance({ task, public: passingPublic, hidden: passingHidden }).status, 'pass');
  assert.equal(composeAcceptance({
    task, public: { ...passingPublic, status: 'fail', counts: { checks: 8, passed: 7, failed: 1 } }, hidden: passingHidden,
  }).status, 'fail');
});

test('acceptance records the fault observation without turning it into a verdict', () => {
  const failing = faultObservation('T06', { results: [
    { id: 'CMS-06.01', status: 'fail' },
    { id: 'CMS-02.01', status: 'pass' },
  ] });
  assert.equal(failing.status, 'defect_observed');
  assert.deepEqual(failing.failing, ['CMS-06.01']);
  assert.ok(failing.witnessChecks.includes('CMS-11.01'));
  assert.equal(faultObservation('T06', { results: [] }).status, 'defect_not_observed');
  assert.equal(faultObservation('T05', { results: [] }), null);
});

test('the browser witness selects view faults and never reports pass', () => {
  const selected = browserWitnessFor('T14');
  assert.equal(selected.task, 'T14');
  assert.equal(selected.fault, 'form-a11y');
  assert.equal(selected.class, 'view-a11y');
  assert.equal(selected.assertion, BROWSER_WITNESS_ASSERTION);
  assert.deepEqual(selected.invariants, ['editor-field-label-association']);
  const stuck = browserWitnessFor('T09');
  assert.equal(stuck.task, 'T09');
  assert.equal(stuck.fault, 'stuck-loading');
  assert.equal(stuck.class, 'view-state');
  assert.equal(stuck.assertion, T09_BROWSER_WITNESS_ASSERTION);
  assert.deepEqual(stuck.invariants, ['list-error-recovery']);
  for (const taskId of ['T05', 'T06', 'T10', 'T13']) {
    assert.equal(browserWitnessFor(taskId), null, taskId + ' must not select the browser witness');
  }

  const formFault = FAULT_CATALOG.T14;
  const classOnly = { ...FAULT_CATALOG, T14: { ...formFault, id: 'field-label', class: 'view-a11y' } };
  assert.equal(browserWitnessFor('T14', { catalog: classOnly }).fault, 'field-label');
  const formIdOnly = { ...FAULT_CATALOG, T14: { ...formFault, id: 'form-a11y', class: 'view-state' } };
  assert.equal(browserWitnessFor('T14', { catalog: formIdOnly }).class, 'view-state');
  const neither = { ...FAULT_CATALOG, T14: { ...formFault, id: 'other', class: 'view-state' } };
  assert.equal(browserWitnessFor('T14', { catalog: neither }), null);

  const failedRequestDom = {
    statuses: ['Loading articles\u2026'], alerts: [], loadingVisible: true, errorVisible: false,
  };
  const clearedDom = {
    statuses: [], alerts: ['Article counts could not load.'], loadingVisible: false, errorVisible: true,
  };
  const stuckAssertion = articleListErrorAssertion({ failedCount: 1, dom: failedRequestDom });
  assert.equal(stuckAssertion.status, 'fail');
  assert.equal(stuckAssertion.loadingVisible, true);
  const clearedAssertion = articleListErrorAssertion({ failedCount: 1, dom: clearedDom });
  assert.equal(clearedAssertion.status, 'pass');
  assert.equal(clearedAssertion.errorVisible, true);
  for (const input of [
    { failedCount: 0, dom: clearedDom },
    { failedCount: 1, dom: {} },
    { failedCount: 1, expectedCount: 3, dom: failedRequestDom },
  ]) {
    const result = articleListErrorAssertion(input);
    assert.equal(result.status, 'error');
    assert.equal(browserWitnessObservation(result.status).defectObserved, null);
  }
  assert.equal(articleListErrorAssertion({ failedCount: 3, expectedCount: 3, dom: failedRequestDom }).status, 'fail');

  assert.deepEqual(browserWitnessObservation('fail'), { defectObserved: true, status: 'defect_observed' });
  assert.deepEqual(browserWitnessObservation('pass'), { defectObserved: false, status: 'defect_not_observed' });
  assert.deepEqual(browserWitnessObservation('error'), { defectObserved: null, status: 'fail' });

  const task = { id: 'T14' };
  const passingPublic = {
    status: 'pass', groups: ['CMS-05'], uncoveredGroups: ['CMS-13'],
    counts: { checks: 8, passed: 8, failed: 0 }, results: [],
  };
  const missingHidden = {
    covered: false, status: 'not_covered', task: 'T14',
    reason: 'pilot-hidden.mjs defines no hidden assertions for T14', counts: null, results: [],
  };
  const passingHidden = { covered: true, status: 'pass', counts: { checks: 2, passed: 2, failed: 0 }, results: [] };

  const observed = composeAcceptance({
    task, public: passingPublic, hidden: missingHidden,
    browser: {
      kind: BROWSER_WITNESS_KIND, status: 'defect_observed', defectObserved: true,
      assertion: { id: BROWSER_WITNESS_ASSERTION, status: 'fail', detail: 'axe label rule reported 1 violation' },
    },
  });
  assert.equal(observed.status, 'fail');
  assert.equal(observed.browser.defectObserved, true);
  assert.ok(observed.reason.includes('observed the injected view-a11y defect'));
  assert.notEqual(observed.status, 'not_covered');

  const notObserved = composeAcceptance({
    task, public: passingPublic, hidden: missingHidden,
    browser: {
      kind: BROWSER_WITNESS_KIND, status: 'defect_not_observed', defectObserved: false,
      assertion: { id: BROWSER_WITNESS_ASSERTION, status: 'pass', detail: 'title input has a label association' },
    },
  });
  assert.equal(notObserved.status, 'not_observed');
  assert.notEqual(notObserved.status, 'pass');
  assert.notEqual(notObserved.status, 'not_covered');
  assert.equal(exitCodeFor('not_observed'), EXIT.gate);

  const unavailable = composeAcceptance({
    task, public: passingPublic, hidden: missingHidden,
    browser: { kind: BROWSER_WITNESS_KIND, status: 'fail', defectObserved: null, reason: 'Playwright is unavailable' },
  });
  assert.equal(unavailable.status, 'fail');
  assert.notEqual(unavailable.status, 'pass');
  assert.notEqual(unavailable.status, 'not_covered');
  assert.equal(browserWitnessVerdict(unavailable.browser).status, 'fail');

  // Non-view-a11y tasks keep the existing verdict path and carry no browser section.
  const completePublic = { ...passingPublic, uncoveredGroups: [] };
  const plain = composeAcceptance({ task: { id: 'T05' }, public: completePublic, hidden: passingHidden });
  assert.equal(plain.status, 'pass');
  assert.equal(plain.browser, null);
  const gap = composeAcceptance({ task: { id: 'T06' }, public: passingPublic, hidden: missingHidden });
  assert.equal(gap.status, 'not_covered');
  assert.equal(gap.browser, null);
});

test('the browser witness fails closed when playwright, axe or host dependencies are missing', async () => {
  const workspace = join(scratchDir('witness-ws'), 'arm-b');
  mkdirSync(join(workspace, 'frontend'), { recursive: true });
  writeFileSync(join(workspace, 'frontend', 'package.json'), json({ name: 'arm-b-frontend', dependencies: {} }));
  const hostModules = scratchDir('witness-host');
  mkdirSync(join(hostModules, 'vite', 'bin'), { recursive: true });
  writeFileSync(join(hostModules, 'vite', 'bin', 'vite.js'), '');

  const missingPlaywright = async () => ({
    module: null, version: null, driver: null,
    playwright: { available: false, detail: 'the playwright module is not installed' },
    chromium: { available: false, detail: 'the chromium executable is missing' },
  });
  const availablePlaywright = async () => ({
    module: '@playwright/test', version: '1.65.2', driver: { launch: async () => ({}) },
    playwright: { available: true, version: '1.65.2' },
    chromium: { available: true, executablePath: '/usr/bin/true' },
  });
  const availableAxe = async () => ({
    available: true, module: '@axe-core/playwright', version: '4.14.1', packageVersion: '4.14.1',
    detail: '', AxeBuilder: class { withRules() { return this; } async analyze() { return { violations: [] }; } },
  });
  const missingAxe = async () => ({
    available: false, module: '@axe-core/playwright', version: null,
    detail: 'the @axe-core/playwright module is not installed', AxeBuilder: null,
  });

  const browserMissing = await browserWitnessPreflight({
    root: repoRoot, workspaceDir: workspace, hostNodeModules: hostModules,
    probeBrowser: missingPlaywright, probeAxe: availableAxe,
  });
  assert.equal(browserMissing.ok, false);
  assert.ok(browserMissing.problems.some((problem) => /Playwright Chromium/u.test(problem)));

  const axeMissing = await browserWitnessPreflight({
    root: repoRoot, workspaceDir: workspace, hostNodeModules: hostModules,
    probeBrowser: availablePlaywright, probeAxe: missingAxe,
  });
  assert.equal(axeMissing.ok, false);
  assert.ok(axeMissing.problems.some((problem) => /axe-core/u.test(problem)));

  const hostMissing = await browserWitnessPreflight({
    root: repoRoot, workspaceDir: workspace, hostNodeModules: join(workspace, 'absent-node_modules'),
    probeBrowser: availablePlaywright, probeAxe: availableAxe,
  });
  assert.equal(hostMissing.ok, false);
  assert.ok(hostMissing.problems.some((problem) => /node_modules/u.test(problem)));

  const out = scratchDir('witness-out');
  await assert.rejects(
    () => runBrowserWitness({
      root: repoRoot, workspaceDir: workspace, backendOrigin: 'http://127.0.0.1:1', taskId: 'T14',
      out, hostNodeModules: hostModules, probeBrowser: missingPlaywright, probeAxe: availableAxe,
    }),
    (error) => error instanceof GateError
      && error.exitCode === EXIT.gate
      && error.details.browser.kind === BROWSER_WITNESS_KIND
      && error.details.browser.status === 'fail'
      && error.details.browser.defectObserved === null
      && /Playwright Chromium/u.test(error.message)
      && !/not_covered/u.test(error.message),
  );
  assert.equal(existsSync(join(out, 'browser-witness.json')), true);

  const t09Out = scratchDir('witness-t09-out');
  await assert.rejects(
    () => runBrowserWitness({
      root: repoRoot, workspaceDir: workspace, backendOrigin: 'http://127.0.0.1:1', taskId: 'T09',
      out: t09Out, hostNodeModules: hostModules, probeBrowser: missingPlaywright, probeAxe: availableAxe,
    }),
    (error) => error instanceof GateError
      && error.exitCode === EXIT.gate
      && error.details.browser.kind === BROWSER_WITNESS_KIND
      && error.details.browser.assertion.id === T09_BROWSER_WITNESS_ASSERTION
      && error.details.browser.status === 'fail'
      && error.details.browser.defectObserved === null
      && !/not_covered/u.test(error.message),
  );
  assert.equal(existsSync(join(t09Out, 'browser-witness.json')), true);

  const failureTask = { id: 'T14' };
  const accepting = composeAcceptance({
    task: failureTask,
    public: {
      status: 'pass', groups: ['CMS-05'], uncoveredGroups: ['CMS-13'],
      counts: { checks: 8, passed: 8, failed: 0 }, results: [],
    },
    hidden: { covered: false, status: 'not_covered', task: 'T14', reason: 'no hidden assertions', counts: null, results: [] },
    browser: JSON.parse(readFileSync(join(out, 'browser-witness.json'), 'utf8')),
    failure: new GateError('browser witness failed: Playwright Chromium is unavailable'),
  });
  assert.equal(accepting.status, 'fail');
  assert.notEqual(accepting.status, 'not_covered');

  // A non-view-a11y task never probes or launches the browser witness.
  const notApplicable = await runBrowserWitness({
    root: repoRoot, workspaceDir: workspace, backendOrigin: 'http://127.0.0.1:1', taskId: 'T05', out,
    hostNodeModules: hostModules,
    probeBrowser: async () => { throw new Error('the browser probe must not run for a non-a11y task'); },
    probeAxe: async () => { throw new Error('the axe probe must not run for a non-a11y task'); },
  });
  assert.equal(notApplicable, null);
});

test('the cancellation witness selects request-lifecycle faults and fails closed on infrastructure', async () => {
  const selected = cancellationWitnessFor('T13');
  assert.equal(selected.task, 'T13');
  assert.equal(selected.fault, 'cancellation-ignored');
  assert.equal(selected.class, 'request-lifecycle');
  assert.equal(selected.assertion, CANCELLATION_WITNESS_ASSERTION);
  assert.deepEqual(selected.invariants, ['request-cancellation-propagation']);
  for (const taskId of ['T05', 'T06', 'T09', 'T10', 'T14']) {
    assert.equal(cancellationWitnessFor(taskId), null, taskId + ' must not select the cancellation witness');
  }
  const idOnly = { ...FAULT_CATALOG, T13: { ...FAULT_CATALOG.T13, class: 'view-state' } };
  assert.equal(cancellationWitnessFor('T13', { catalog: idOnly }).fault, 'cancellation-ignored');
  const classOnly = { ...FAULT_CATALOG, T13: { ...FAULT_CATALOG.T13, id: 'other' } };
  assert.equal(cancellationWitnessFor('T13', { catalog: classOnly }).class, 'request-lifecycle');
  const neither = { ...FAULT_CATALOG, T13: { ...FAULT_CATALOG.T13, id: 'other', class: 'view-state' } };
  assert.equal(cancellationWitnessFor('T13', { catalog: neither }), null);

  assert.deepEqual(cancellationWitnessObservation('fail'), { defectObserved: true, status: 'defect_observed' });
  assert.deepEqual(cancellationWitnessObservation('pass'), { defectObserved: false, status: 'defect_not_observed' });
  assert.deepEqual(cancellationWitnessObservation('error'), { defectObserved: null, status: 'fail' });

  const task = { id: 'T13' };
  const publicResult = {
    status: 'pass', groups: ['CMS-06'], uncoveredGroups: ['CMS-15'],
    counts: { checks: 6, passed: 6, failed: 0 }, results: [],
  };
  const hidden = {
    covered: false, status: 'not_covered', task: 'T13',
    reason: 'pilot-hidden.mjs defines no hidden assertions for T13', counts: null, results: [],
  };
  const observed = composeAcceptance({
    task, public: publicResult, hidden,
    cancellation: {
      kind: CANCELLATION_WITNESS_KIND, status: 'defect_observed', defectObserved: true,
      assertion: { id: CANCELLATION_WITNESS_ASSERTION, status: 'fail', detail: 'the query was still waiting' },
    },
  });
  assert.equal(observed.status, 'fail');
  assert.equal(observed.cancellation.defectObserved, true);
  assert.ok(observed.reason.includes('observed the injected request-lifecycle defect'));
  assert.notEqual(observed.status, 'not_covered');
  const notObserved = composeAcceptance({
    task, public: publicResult, hidden,
    cancellation: {
      kind: CANCELLATION_WITNESS_KIND, status: 'defect_not_observed', defectObserved: false,
      assertion: { id: CANCELLATION_WITNESS_ASSERTION, status: 'pass', detail: 'the query stopped waiting' },
    },
  });
  assert.equal(notObserved.status, 'not_observed');
  assert.equal(exitCodeFor('not_observed'), EXIT.gate);
  const unavailable = composeAcceptance({
    task, public: publicResult, hidden,
    cancellation: { kind: CANCELLATION_WITNESS_KIND, status: 'fail', defectObserved: null, reason: 'container unavailable' },
  });
  assert.equal(unavailable.status, 'fail');
  assert.notEqual(unavailable.status, 'not_covered');
  assert.equal(cancellationWitnessVerdict(unavailable.cancellation).status, 'fail');

  const out = scratchDir('cancel-out');
  await assert.rejects(
    () => runCancellationWitness({
      root: repoRoot, container: '', backendOrigin: 'http://127.0.0.1:1', taskId: 'T13', out,
      toolchain: fakeToolchain(),
    }),
    (error) => error instanceof GateError
      && error.exitCode === EXIT.gate
      && error.details.cancellation.kind === CANCELLATION_WITNESS_KIND
      && error.details.cancellation.status === 'fail'
      && error.details.cancellation.defectObserved === null
      && /container is unavailable/u.test(error.message)
      && !/not_covered/u.test(error.message),
  );
  assert.equal(existsSync(join(out, 'cancellation-witness.json')), true);

  const unreachableOut = scratchDir('cancel-unreachable');
  await assert.rejects(
    () => runCancellationWitness({
      root: repoRoot, container: 'fake-container', backendOrigin: 'http://127.0.0.1:1', taskId: 'T13',
      out: unreachableOut, toolchain: fakeToolchain(), timeoutMs: 1000,
    }),
    (error) => error instanceof GateError
      && error.details.cancellation.kind === CANCELLATION_WITNESS_KIND
      && error.details.cancellation.defectObserved === null
      && /could not sign in/u.test(error.message),
  );
  assert.equal(existsSync(join(unreachableOut, 'cancellation-witness.json')), true);

  const notApplicable = await runCancellationWitness({
    root: repoRoot, container: '', backendOrigin: 'http://127.0.0.1:1', taskId: 'T09', out,
    toolchain: { run: async () => { throw new Error('the cancellation witness must not run for T09'); } },
  });
  assert.equal(notApplicable, null);
});

// ---------------------------------------------------------------- zero cost ----

test('the tool imports no provider, model or network client', () => {
  const source = readFileSync(cli, 'utf8');
  const specifiers = [...source.matchAll(/from\s+'([^']+)'/gu)].map((match) => match[1])
    .concat([...source.matchAll(/import\('([^']+)'\)/gu)].map((match) => match[1]));
  assert.ok(specifiers.length > 5, 'the import list must be readable');
  for (const specifier of specifiers) {
    assert.ok(specifier.startsWith('node:') || specifier.startsWith('./') || specifier.startsWith('../'),
      'unexpected import: ' + specifier);
  }
  const urls = [...source.matchAll(/https?:\/\/[^'"\s]+/gu)].map((match) => match[0]);
  for (const url of urls) {
    assert.match(url, /^https?:\/\/127\.0\.0\.1/u, 'the tool must only address loopback: ' + url);
  }
  for (const forbidden of ['openai', 'anthropic', 'API_KEY', 'provider-module', 'modelCalls >', 'fetch(process.env']) {
    assert.equal(source.includes(forbidden), false, 'unexpected token in the tool source: ' + forbidden);
  }
});

// ---------------------------------------------------------------------- cli ----

test('the CLI rejects unknown commands, unknown flags and missing arguments', () => {
  assert.throws(() => parseCli(['deploy']), (error) => error instanceof UsageError && /unknown command/u.test(error.message));
  assert.throws(() => parseCli([]), (error) => error instanceof UsageError && /exactly one command/u.test(error.message));
  assert.throws(() => parseCli(['prepare', '--task', 'T05', '--snapshot', 'x']),
    (error) => error instanceof UsageError && /requires --arm/u.test(error.message));
  assert.throws(() => parseCli(['prepare', '--task', 'T05', '--arm', 'B', '--snapshot', 'x', '--out', 'y', '--dry-run']),
    (error) => error instanceof UsageError && /does not accept --dry-run/u.test(error.message));
  assert.throws(() => parseCli(['evolve', '--arm', 'B', '--snapshot', 'x', '--out', 'y', '--steps', 'T05,,T07']),
    (error) => error instanceof UsageError && /empty task id/u.test(error.message));
  assert.throws(() => parseCli(['accept', '--workspace', 'w', '--task', 'T05', '--out', 'o', '--ready-timeout-ms', '0']),
    (error) => error instanceof UsageError && /positive integer/u.test(error.message));

  const usage = invoke(['prepare']);
  assert.equal(usage.status, EXIT.usage);
  assert.match(usage.stderr, /usage:/u);
});


test('every fault anchor matches its current arm source exactly once', () => {
  // Anchor drift silently disables a fault family: the injector refuses, but only at run time.
  for (const taskId of FAULT_TASK_IDS) {
    const fault = FAULT_CATALOG[taskId];
    for (const [arm, patches] of Object.entries(fault.patches)) {
      const armRoot = join(repoRoot, 'benchmarks', 'apps', arm === 'B' ? 'arm-b' : 'arm-e');
      for (const patch of patches) {
        const text = readFileSync(join(armRoot, patch.path), 'utf8');
        const occurrences = text.split(patch.find).length - 1;
        assert.equal(occurrences, 1, taskId + ' ' + arm + ' ' + patch.invariant + ' anchor count');
        assert.notEqual(patch.find, patch.replace);
      }
    }
  }
});
