import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { hashWorkspace } from '../../benchmarks/analysis/stage2-e1.mjs';
import {
  CONTEXT_ENTRY_FILE,
  CONTEXT_ENTRY_POINTS,
  E3Error,
  EXIT,
  EXPECTED_ARMS,
  EXPECTED_CELL_COUNT,
  GateError,
  PLAN_FILE,
  RefusalError,
  UsageError,
  ablationEntrySource,
  acceptWorkspace,
  applyContextAblation,
  assertPlanOut,
  assertWorkspaceOut,
  buildE3Plan,
  contextAblation,
  diffTrees,
  e3Verdict,
  exitCodeFor,
  parseCli,
  prepareCell,
  resolveE3Cell,
  validateE3Cells,
  verifyContextAblation,
  writePlan,
} from '../../benchmarks/analysis/stage2-e3.mjs';

// Exercises the real Stage-2 E3 scaffolding against the frozen D2 snapshot, the frozen proposal and the
// frozen task set. No Docker, no server and no model is required: every acceptance semantic below is
// checked on the verdict rules and on refusals that happen before a tool is started.
//
// Scratch directories live under .ocf/ in this repository. Paths outside the repository appear only as
// arguments that are refused before anything is created, because the tool refuses to write there.
const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
const manifestPath = 'benchmarks/snapshots/cms-fc22abda2388/manifest.json';
const cli = join(repoRoot, 'benchmarks/analysis/stage2-e3.mjs');
const scratch = { root: null };
const plan = { value: null, text: null };

const sha256 = (value) => createHash('sha256').update(value).digest('hex');
const outside = (name) => join(tmpdir(), 'ocf-e3-never-created-' + name);

function scratchDir(label) {
  return mkdtempSync(join(scratch.root, label + '-'));
}

function invoke(args) {
  const result = spawnSync(process.execPath, [cli, ...args], {
    cwd: repoRoot, encoding: 'utf8', timeout: 180000,
  });
  if (result.error) throw result.error;
  return result;
}

/** A tree shaped like an unpacked arm: a backend and the project config, nothing else. */
function fakeArmRoot(label) {
  const root = join(scratchDir(label), 'benchmarks', 'apps', 'arm-e');
  mkdirSync(join(root, 'backend', 'cmd', 'server'), { recursive: true });
  writeFileSync(join(root, 'backend', 'go.mod'), 'module example.com/test\n');
  writeFileSync(join(root, 'ocf.config.json'), '{"stack":"full"}\n');
  return root;
}

before(() => {
  scratch.root = mkdtempSync(join(repoRoot, '.ocf', 'stage2-e3-test-'));
  const built = buildE3Plan({ snapshotPath: manifestPath });
  plan.value = built.plan;
  plan.text = built.text;
});

after(() => {
  if (scratch.root) rmSync(scratch.root, { recursive: true, force: true });
});

// ---------------------------------------------------------------- the matrix ----

test('plan derives exactly 24 unique E3 cells from the frozen experiment', () => {
  const { cells, experiment, validation } = plan.value;
  assert.equal(cells.length, EXPECTED_CELL_COUNT);
  assert.equal(validation.cellCount, EXPECTED_CELL_COUNT);
  assert.equal(validation.uniqueCellIds, true);
  assert.deepEqual(validation.duplicates, []);
  assert.deepEqual(validation.missing, []);
  assert.equal(validation.complete, true);
  assert.deepEqual(experiment.arms, [...EXPECTED_ARMS]);
  assert.deepEqual(experiment.taskIds, ['T06', 'T08', 'T13', 'T15']);
  assert.equal(experiment.repetitions, 3);
  assert.deepEqual(validation.perArm, { E: 12, 'E-no-context': 12 });
  assert.deepEqual(validation.perTask, {
    T06: 6, T08: 6, T13: 6, T15: 6,
  });
  assert.deepEqual(validation.perRepetition, { 1: 8, 2: 8, 3: 8 });

  const ids = cells.map((cell) => cell.cellId);
  assert.equal(new Set(ids).size, EXPECTED_CELL_COUNT, 'every cell id must be unique');
  for (const cell of cells) {
    assert.equal(cell.cellId, 'stage2-E3-' + cell.arm + '-' + cell.taskId + '-' + cell.repetition);
    assert.ok(EXPECTED_ARMS.includes(cell.arm));
    assert.ok(experiment.taskIds.includes(cell.taskId));
    assert.ok(cell.repetition >= 1 && cell.repetition <= 3);
  }
  // Every arm x task x repetition combination appears exactly once.
  const combos = new Set(cells.map((cell) => cell.arm + '|' + cell.taskId + '|' + cell.repetition));
  assert.equal(combos.size, EXPECTED_CELL_COUNT);
});

test('the plan is deterministic: identical inputs produce identical bytes', () => {
  const second = buildE3Plan({ snapshotPath: manifestPath });
  assert.equal(second.text, plan.text);
  assert.equal(second.planId, plan.value.planId);
  assert.deepEqual(second.plan.cells.map((cell) => cell.cellId), plan.value.cells.map((cell) => cell.cellId));

  const out = scratchDir('plan');
  const first = writePlan(repoRoot, out, plan.text);
  assert.equal(first.written, true);
  const again = writePlan(repoRoot, out, plan.text);
  assert.equal(again.written, false, 'an identical plan is not rewritten');
  assert.equal(readFileSync(join(out, PLAN_FILE), 'utf8'), plan.text);
  assert.throws(() => writePlan(repoRoot, out, plan.text + ' '), (error) => error instanceof RefusalError
    && /different E3 plan/u.test(error.message));
});

test('the matrix validation refuses a duplicated, missing or drifted cell', () => {
  const experiment = plan.value.experiment;
  const cells = plan.value.cells;
  assert.throws(() => validateE3Cells([...cells, cells[0]], experiment), (error) => error instanceof GateError
    && /repeats/u.test(error.message));
  assert.throws(() => validateE3Cells(cells.slice(1), experiment), (error) => error instanceof GateError
    && /missing/u.test(error.message));
  assert.throws(() => validateE3Cells(cells, { ...experiment, arms: ['E'] }), (error) => error instanceof GateError
    && /E3 arms/u.test(error.message));
  assert.throws(() => validateE3Cells(cells, { ...experiment, taskIds: ['T06', 'T08', 'T15'] }), (error) => error instanceof GateError
    && /E3 tasks/u.test(error.message));
  assert.throws(() => validateE3Cells(cells, { ...experiment, repetitions: 2 }), (error) => error instanceof GateError
    && /repetition/u.test(error.message));
  // A cell whose id does not encode its own combination cannot be counted either way.
  const tampered = cells.map((cell, index) => (index === 0 ? { ...cell, taskId: 'T08' } : cell));
  assert.throws(() => validateE3Cells(tampered, experiment), (error) => error instanceof E3Error);
});

// ------------------------------------------------------- task / arm refusal ----

test('an illegal cell, task or arm is refused', async () => {
  const planned = plan.value.cells[0].cellId;
  assert.equal(resolveE3Cell(planned, plan.value).cellId, planned);
  for (const cellId of ['T06', 'stage2-E3-B-T06-1', 'stage2-E3-E-T06-0', 'stage2-E3-E-T06-4',
    'stage2-E3-E-T17-1', 'stage2-E3-E-no-context-T06-2x', '', undefined, null]) {
    assert.throws(() => resolveE3Cell(cellId, plan.value), (error) => error instanceof UsageError,
      'cell ' + JSON.stringify(cellId) + ' must be refused');
  }

  assert.equal(contextAblation('E').applied, false);
  assert.equal(contextAblation('E-no-context').applied, true);
  assert.equal(contextAblation('E-no-context').baseArm, 'E');
  for (const arm of ['B', 'E-no-contextX', 'e-no-context', '', undefined, null]) {
    assert.throws(() => contextAblation(arm), (error) => error instanceof UsageError,
      'arm ' + JSON.stringify(arm) + ' must be refused');
  }

  // accept validates its own identity before any directory is created.
  const base = { root: repoRoot, workspace: outside('workspace'), out: outside('out') };
  await assert.rejects(acceptWorkspace({ ...base, task: 'T05' }), (error) => error instanceof UsageError
    && /frozen E3 tasks/u.test(error.message));
  await assert.rejects(acceptWorkspace({ ...base, task: 'T06', arm: 'B' }), (error) => error instanceof UsageError
    && /frozen E3 arms/u.test(error.message));
  // A cell that belongs to the other condition is refused even when the task matches.
  const variantCell = plan.value.cells.find((cell) => cell.arm === 'E-no-context').cellId;
  await assert.rejects(
    acceptWorkspace({
      ...base, task: 'T06', arm: 'E', cell: variantCell, snapshot: manifestPath,
    }),
    (error) => error instanceof UsageError && /is task T\d{2}, not T06|is arm E-no-context, not E/u.test(error.message),
  );
  assert.equal(existsSync(base.out), false, 'a refused accept must create nothing');
  assert.equal(existsSync(base.workspace), false);
});

test('a missing snapshot refuses prepare before anything is created', async () => {
  const out = outside('prepare-missing-snapshot');
  await assert.rejects(
    prepareCell({ cell: plan.value.cells[0].cellId, snapshot: 'benchmarks/snapshots/does-not-exist.json', out }),
    (error) => error instanceof E3Error,
  );
  assert.equal(existsSync(out), false, 'a refused prepare must not leave a directory behind');

  await assert.rejects(
    prepareCell({ cell: 'stage2-E3-E-T99-1', snapshot: manifestPath, out }),
    (error) => error instanceof UsageError && /planned E3 cells/u.test(error.message),
  );
  assert.equal(existsSync(out), false);
});

// ------------------------------------------------------------- path refusals ----

test('repository-internal paths are refused, .ocf and outside paths are allowed', () => {
  // A plan is evidence JSON: .ocf/ and outside the repository are legal, the source tree is not.
  assert.equal(assertPlanOut(join(repoRoot, '.ocf', 'stage2-e3')), join(repoRoot, '.ocf', 'stage2-e3'));
  assert.equal(assertPlanOut(outside('plan')), outside('plan'));
  assert.equal(assertPlanOut(join(repoRoot, '.ocf')), join(repoRoot, '.ocf'));
  for (const target of [join(repoRoot, 'benchmarks'), join(repoRoot, 'benchmarks', 'stage2-e3'),
    join(repoRoot, 'scripts', 'plan.json'), join(repoRoot, '.ocfx')]) {
    assert.throws(() => assertPlanOut(target), (error) => error instanceof UsageError,
      'plan --out ' + target + ' must be refused');
  }
  assert.throws(() => assertPlanOut(''), (error) => error instanceof UsageError);

  // A prepared workspace is runnable code: it may never live in the tree it is measured against.
  assert.equal(assertWorkspaceOut(outside('workspace')), outside('workspace'));
  for (const target of [join(repoRoot, '.ocf', 'e3-workspace'), join(repoRoot, 'benchmarks', 'e3'),
    repoRoot, join(repoRoot, '..')]) {
    assert.throws(() => assertWorkspaceOut(target), (error) => error instanceof UsageError,
      'workspace ' + target + ' must be refused');
  }

  const cliOut = invoke(['plan', '--snapshot', manifestPath, '--out', 'benchmarks/stage2-e3']);
  assert.equal(cliOut.status, EXIT.usage);
  assert.match(cliOut.stdout, /must resolve inside \.ocf\/ or outside this repository/u);
  assert.equal(existsSync(join(repoRoot, 'benchmarks', 'stage2-e3')), false);

  const cliPrepare = invoke(['prepare', '--cell', plan.value.cells[0].cellId,
    '--snapshot', manifestPath, '--out', '.ocf/stage2-e3-workspace']);
  assert.equal(cliPrepare.status, EXIT.usage);
  assert.match(cliPrepare.stdout, /must resolve outside this repository/u);
  assert.equal(existsSync(join(repoRoot, '.ocf', 'stage2-e3-workspace')), false);
});

test('the plan CLI writes into .ocf/ deterministically and is idempotent', () => {
  const out = join('.ocf', 'stage2-e3-test-cli');
  const target = join(repoRoot, out);
  rmSync(target, { recursive: true, force: true });
  try {
    const first = invoke(['plan', '--snapshot', manifestPath, '--out', out]);
    assert.equal(first.status, EXIT.ok, first.stdout + first.stderr);
    const written = readFileSync(join(target, PLAN_FILE), 'utf8');
    assert.equal(written, plan.text);
    const second = invoke(['plan', '--snapshot', manifestPath, '--out', out]);
    assert.equal(second.status, EXIT.ok);
    assert.match(second.stdout, /plan already identical/u);
    assert.equal(readFileSync(join(target, PLAN_FILE), 'utf8'), written);
  } finally {
    rmSync(target, { recursive: true, force: true });
  }
});

// -------------------------------------------------------- ablation and diff ----

test('the context ablation is the frozen pilot convention, and it is enforced', async () => {
  // The convention is not restated from memory: the disabled entry points are read out of the frozen
  // pilot prompt that defines the E-no-context condition.
  const source = readFileSync(join(repoRoot, 'scripts', 'pilot-runner.mjs'), 'utf8');
  const instruction = source.split('\n').find((line) => line.includes("'E-no-context'") && line.includes('Do not invoke'));
  assert.ok(instruction, 'the frozen pilot must still define the E-no-context instruction');
  const mentioned = [...new Set([...instruction.matchAll(/ocf (context|inspect|graph|impact|mcp)/gu)]
    .map((match) => match[1]))];
  assert.deepEqual(mentioned.sort(), [...CONTEXT_ENTRY_POINTS].sort());
  assert.deepEqual(contextAblation('E-no-context').disabledEntryPoints, [...CONTEXT_ENTRY_POINTS]);
  assert.deepEqual(contextAblation('E-no-context').allowedEntryPoints, ['check', 'scan']);

  const armRoot = fakeArmRoot('ablation');
  const baseline = hashWorkspace(armRoot);
  const policy = contextAblation('E-no-context');
  const changes = applyContextAblation(armRoot, policy);
  assert.deepEqual(changes, { written: [CONTEXT_ENTRY_FILE], removed: [] });
  const verified = await verifyContextAblation(armRoot, policy);
  assert.deepEqual(verified.refused, [...CONTEXT_ENTRY_POINTS]);
  assert.equal(verified.allowedRequiresCli, true);

  const workspace = hashWorkspace(armRoot);
  const difference = diffTrees(baseline, workspace);
  assert.equal(difference.differs, true);
  assert.equal(difference.entryCount, 1);
  assert.deepEqual(difference.entries[0], {
    path: CONTEXT_ENTRY_FILE,
    change: 'added',
    baselineSha256: null,
    workspaceSha256: verified.entrySha256,
  });
  const expected = sha256([CONTEXT_ENTRY_FILE, 'added', '-', verified.entrySha256]
    .join(String.fromCharCode(0)) + String.fromCharCode(10));
  assert.equal(difference.hash, expected);
});

test('the control arm is byte-identical and its difference hash is the empty digest', () => {
  const armRoot = fakeArmRoot('control');
  const baseline = hashWorkspace(armRoot);
  const policy = contextAblation('E');
  assert.equal(policy.applied, false);
  assert.equal(policy.entryFile, null);
  assert.deepEqual(applyContextAblation(armRoot, policy), { written: [], removed: [] });
  const workspace = hashWorkspace(armRoot);
  assert.equal(workspace.treeHash, baseline.treeHash);
  const difference = diffTrees(baseline, workspace);
  assert.equal(difference.differs, false);
  assert.equal(difference.entryCount, 0);
  assert.equal(difference.hash, sha256(''));
});

test('the ablation entry point refuses disabled commands and delegates the allowed ones', () => {
  const armRoot = fakeArmRoot('entry');
  const policy = contextAblation('E-no-context');
  applyContextAblation(armRoot, policy);
  const entry = join(armRoot, CONTEXT_ENTRY_FILE);
  const env = { ...process.env, OCF_CLI: '' };
  const run = (args, extraEnv = {}) => spawnSync(process.execPath, [entry, ...args], {
    cwd: armRoot, encoding: 'utf8', timeout: 20000, env: { ...env, ...extraEnv },
  });

  for (const command of CONTEXT_ENTRY_POINTS) {
    const refused = run([command]);
    assert.equal(refused.status, 1, command + ' must be refused');
    assert.match(refused.stderr, /is disabled in this context-ablation workspace/u);
  }
  const noCli = run(['check']);
  assert.equal(noCli.status, 2, 'an allowed command must demand OCF_CLI rather than pretend to run');
  assert.match(noCli.stderr, /set OCF_CLI/u);

  const stub = join(armRoot, 'stub-cli.mjs');
  writeFileSync(stub, 'process.stdout.write("delegated\\n");\n');
  const delegated = run(['check'], { OCF_CLI: stub });
  assert.equal(delegated.status, 0);
  assert.match(delegated.stdout, /delegated/u);
  // The generated bytes are a pure function of the policy, so two prepares agree.
  assert.equal(readFileSync(entry, 'utf8'), ablationEntrySource(policy));
});

// --------------------------------------------------- not_covered and verdicts ----

test('a task without hidden evidence is not_covered, never pass', () => {
  const task = { id: 'T13' };
  const uncovered = {
    status: 'not_covered',
    public: {
      status: 'pass', counts: { checks: 6, passed: 6, failed: 0 }, uncoveredGroups: [],
    },
    hidden: { covered: false, status: 'not_covered', reason: 'pilot-hidden.mjs defines no hidden assertions for T13' },
    failure: null,
  };
  const verdict = e3Verdict({ delegated: uncovered, task });
  assert.equal(verdict.status, 'not_covered');
  assert.equal(exitCodeFor(verdict.status), EXIT.notCovered);
  assert.match(verdict.reason, /hidden assertions for T13/u);
  assert.deepEqual(verdict.uncovered, ['pilot-hidden.mjs defines no hidden assertions for T13']);

  // A delegated record that claims pass while the frozen rules derive not_covered is a refusal.
  assert.throws(() => e3Verdict({ delegated: { ...uncovered, status: 'pass' }, task }), (error) => error instanceof RefusalError
    && /reports pass but the frozen verdict rules derive not_covered/u.test(error.message));

  // A public failure dominates a coverage gap.
  const failing = {
    status: 'fail',
    public: {
      status: 'fail', counts: { checks: 6, passed: 4, failed: 2 }, uncoveredGroups: [],
    },
    hidden: { covered: false, status: 'not_covered', reason: 'no hidden assertions' },
    failure: null,
  };
  assert.equal(e3Verdict({ delegated: failing, task }).status, 'fail');

  const passing = {
    status: 'pass',
    public: {
      status: 'pass', counts: { checks: 6, passed: 6, failed: 0 }, uncoveredGroups: [],
    },
    hidden: { covered: true, status: 'pass', counts: { checks: 4, passed: 4, failed: 0 } },
    failure: null,
  };
  const passed = e3Verdict({ delegated: passing, task });
  assert.equal(passed.status, 'pass');
  assert.equal(exitCodeFor(passed.status), EXIT.ok);
  assert.equal(passed.source, 'recomputed from the delegated public and hidden evidence');
});

test('refusals and pre-evidence failures are propagated, not re-derived', () => {
  const task = { id: 'T06' };
  const refused = e3Verdict({
    delegated: { status: 'refused', reason: 'required tools are unavailable for acceptance: docker' },
    task,
  });
  assert.equal(refused.status, 'refused');
  assert.equal(exitCodeFor(refused.status), EXIT.refusal);
  assert.equal(refused.source, 'delegated refusal');

  const failed = e3Verdict({
    delegated: { status: 'fail', failure: { message: 'the workspace backend does not build' }, public: null, hidden: null },
    task,
  });
  assert.equal(failed.status, 'fail');
  assert.equal(exitCodeFor(failed.status), EXIT.gate);
  assert.match(failed.reason, /does not build/u);

  assert.throws(() => e3Verdict({ delegated: null, task }), (error) => error instanceof GateError);
  assert.throws(() => e3Verdict({ delegated: { status: 'unknown' }, task }), (error) => error instanceof GateError
    && /unknown status/u.test(error.message));
});

// ----------------------------------------------------------------------- cli ----

test('the CLI refuses bad invocations with a usage exit code', () => {
  for (const argv of [[], ['bogus'], ['plan'], ['plan', '--snapshot', manifestPath],
    ['prepare', '--snapshot', manifestPath], ['plan', '--snapshot', manifestPath, '--out', outside('cli'), '--nope', 'x']]) {
    assert.throws(() => parseCli(argv), (error) => error instanceof UsageError,
      'argv ' + JSON.stringify(argv) + ' must be refused');
  }
  const parsed = parseCli(['accept', '--workspace', outside('w'), '--task', 'T06', '--out', outside('o')]);
  assert.equal(parsed.command, 'accept');
  assert.equal(parsed.values.task, 'T06');

  const unknown = invoke(['bogus']);
  assert.equal(unknown.status, EXIT.usage);
  assert.match(unknown.stdout, /usage error/u);
  // A missing --cell is an argument error, so it must be refused before the frozen inputs are read.
  const noCell = invoke(['prepare', '--snapshot', manifestPath, '--out', outside('cli')]);
  assert.equal(noCell.status, EXIT.usage);
  assert.match(noCell.stdout, /--cell requires a planned cell id/u);
  assert.equal(existsSync(outside('cli')), false);
});
