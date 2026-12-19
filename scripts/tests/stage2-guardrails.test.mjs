import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, before, test } from 'node:test';

import {
  EXIT as E1_EXIT,
  GateError as E1GateError,
  HIDDEN_SCRIPT,
  MAX_PROVIDER_SOURCE_BYTES,
  RefusalError as E1RefusalError,
  UsageError as E1UsageError,
  assertScratchPath,
  checkProviderModuleShape,
  createToolchain,
  decideVerdict,
  e1TaskIds,
  gitState,
  hashWorkspace,
  hiddenTaskIds,
  parseCli as parseE1Cli,
  resolveE1Task,
  selectTaskChecks,
} from '../../benchmarks/analysis/stage2-e1.mjs';

import {
  ACCEPTANCE_FILE as E2_ACCEPTANCE_FILE,
  FAULT_CATALOG,
  FAULT_TASK_IDS,
  RefusalError as E2RefusalError,
  UsageError as E2UsageError,
  applyInjection,
  articleListErrorAssertion,
  assertEquivalentInjections,
  assertOutsideRepository,
  browserWitnessObservation,
  browserWitnessPreflight,
  browserWitnessVerdict,
  cancellationWitnessObservation,
  cancellationWitnessVerdict,
  claimOutput,
  composeAcceptance as composeE2Acceptance,
  digestTree,
  faultExpectation,
  hiddenEvidence,
  parseCli as parseE2Cli,
  readMaintenancePlan,
  readSealedSnapshot,
  resolveArm,
  resolveE2Task,
  snapshotArm,
  suiteCheckIds,
  unpackLinkedModule,
  validateFaultCatalog,
} from '../../benchmarks/analysis/stage2-e2.mjs';

import {
  ACCEPTANCE_FILE as E3_ACCEPTANCE_FILE,
  CONTEXT_ENTRY_FILE,
  E3Error,
  EXIT as E3_EXIT,
  GateError as E3GateError,
  RefusalError as E3RefusalError,
  USAGE as E3_USAGE,
  UsageError as E3UsageError,
  ablationEntrySource,
  acceptWorkspace as acceptE3Workspace,
  applyContextAblation,
  assertPlanOut,
  assertWorkspaceOut,
  buildE3Plan,
  composeAcceptance as composeE3Acceptance,
  contextAblation,
  describeResult,
  diffTrees,
  e3Verdict,
  main as mainE3,
  prepareCell as prepareE3Cell,
  resolveE3Cell,
  validateE3Cells,
  verifyContextAblation,
} from '../../benchmarks/analysis/stage2-e3.mjs';

// High-value exception and input-boundary tests for the public Stage-2 E1/E2/E3 APIs. These target
// false-positive acceptance, path containment and fail-closed guards without Docker or network use.
const state = { root: null };

before(() => {
  state.root = mkdtempSync(join(tmpdir(), 'ocf-stage2-guardrails-'));
});

after(() => {
  if (state.root) rmSync(state.root, { recursive: true, force: true });
});

function tempDir(label) {
  return mkdtempSync(join(state.root, label + '-'));
}

function writeJson(file, value) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(value, null, 2) + '\n');
}

const clone = (value) => JSON.parse(JSON.stringify(value));

// ------------------------------------------------------------------------ E1 ----

test('E1 e1TaskIds rejects malformed greenfield subflows and returns a defensive copy', () => {
  for (const proposal of [
    undefined, null, {}, { greenfield: {} }, { greenfield: { diagnosticSubflows: [] } },
    { greenfield: { diagnosticSubflows: 'T01' } },
  ]) {
    assert.throws(() => e1TaskIds(proposal), (error) => error instanceof E1GateError
      && /no greenfield\.diagnosticSubflows/u.test(error.message));
  }
  for (const invalid of [[123], ['T1'], ['t01'], ['T01x'], [null]]) {
    assert.throws(() => e1TaskIds({ greenfield: { diagnosticSubflows: invalid } }), (error) => error instanceof E1GateError
      && /holds an invalid task id/u.test(error.message), JSON.stringify(invalid));
  }
  assert.throws(() => e1TaskIds({ greenfield: { diagnosticSubflows: ['T01', 'T01'] } }), (error) => error instanceof E1GateError
    && /repeats a task id/u.test(error.message));
  const proposal = { greenfield: { diagnosticSubflows: ['T01', 'T02'] } };
  const ids = e1TaskIds(proposal);
  assert.deepEqual(ids, ['T01', 'T02']);
  ids.push('T03');
  assert.deepEqual(proposal.greenfield.diagnosticSubflows, ['T01', 'T02']);
});

function writeE1Fixture(root, { subflows = ['T01'], records = null } = {}) {
  const dir = join(root, 'proposal');
  mkdirSync(dir, { recursive: true });
  writeJson(join(dir, 'plan.json'), {
    primaryControl: 'B',
    primaryTreatment: 'E',
    greenfield: { diagnosticSubflows: subflows },
    maintenance: { taskIds: [] },
  });
  writeJson(join(dir, 'tasks.json'), records ?? [{
    id: 'T01',
    title: 'fixture',
    phase: 'greenfield',
    stack: 'full',
    publicRequirement: 'fixture requirement',
    regressionIds: ['CMS-02'],
  }]);
  return root;
}

test('E1 resolveE1Task fails closed on an incomplete frozen record', () => {
  const record = {
    id: 'T01', title: 'fixture', phase: 'greenfield', stack: 'full',
    publicRequirement: 'fixture requirement', regressionIds: ['CMS-02'],
  };
  const goodRoot = writeE1Fixture(tempDir('e1-good'));
  const good = resolveE1Task('T01', { root: goodRoot });
  assert.equal(good.task.id, 'T01');
  assert.deepEqual(good.e1.taskIds, ['T01']);
  for (const badTask of [123, undefined, null, 'T02']) {
    assert.throws(() => resolveE1Task(badTask, { root: goodRoot }), (error) => error instanceof E1UsageError
      && /frozen E1 greenfield subflows/u.test(error.message), JSON.stringify(badTask));
  }
  const cases = [
    [[{ id: 'T02' }], /declares no record for T01/u],
    [[{ ...record, phase: 'maintenance' }], /is not a greenfield task/u],
    [[{ ...record, stack: 'view' }], /does not declare the full stack/u],
    [[{ ...record, regressionIds: [] }], /declares no regressionIds/u],
    [[{ ...record, regressionIds: undefined }], /declares no regressionIds/u],
    [[{ ...record, regressionIds: ['CMS-2'] }], /invalid group id/u],
    [[{ ...record, regressionIds: [42] }], /invalid group id/u],
  ];
  for (const [records, pattern] of cases) {
    const root = writeE1Fixture(tempDir('e1-bad'), { records });
    assert.throws(() => resolveE1Task('T01', { root }), (error) => error instanceof E1GateError
      && pattern.test(error.message), String(pattern));
  }
});

function writeHiddenRoot(content) {
  const root = tempDir('e1-hidden');
  if (content !== null) {
    const file = join(root, ...HIDDEN_SCRIPT.split('/'));
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
  return root;
}

test('E1 hiddenTaskIds fails closed when the frozen evaluator map is missing or invalid', () => {
  assert.throws(() => hiddenTaskIds({ root: writeHiddenRoot(null) }), (error) => error instanceof E1RefusalError
    && /cannot read the frozen hidden evaluator/u.test(error.message));
  assert.throws(() => hiddenTaskIds({ root: writeHiddenRoot('export function evaluatePilot() {}\n') }),
    (error) => error instanceof E1RefusalError && /no longer declares an evaluators map/u.test(error.message));
  assert.throws(() => hiddenTaskIds({ root: writeHiddenRoot('const evaluators = {};\n') }),
    (error) => error instanceof E1RefusalError && /empty evaluators map/u.test(error.message));
  assert.throws(() => hiddenTaskIds({ root: writeHiddenRoot('const evaluators = { X99: () => true };\n') }),
    (error) => error instanceof E1RefusalError && /maps an invalid task id/u.test(error.message));
  assert.deepEqual(
    hiddenTaskIds({ root: writeHiddenRoot('const evaluators = { T08: 1, T06: 2, T06: 3 };\n') }),
    ['T06', 'T08'],
  );
});

test('E1 hashWorkspace and provider shape checks fail closed on invalid inputs', () => {
  const missing = join(tempDir('e1-hash'), 'missing');
  assert.throws(() => hashWorkspace(missing), (error) => error instanceof E1RefusalError
    && /not a directory/u.test(error.message));
  const root = tempDir('e1-provider');
  const file = join(root, 'not-a-dir.txt');
  writeFileSync(file, 'x');
  assert.throws(() => hashWorkspace(file), (error) => error instanceof E1RefusalError
    && /not a directory/u.test(error.message));

  for (const target of ['', '   ', undefined, null, 42]) {
    assert.throws(() => checkProviderModuleShape(target, root), (error) => error instanceof E1UsageError
      && /requires a file path/u.test(error.message), JSON.stringify(target));
  }
  assert.throws(() => checkProviderModuleShape('missing.mjs', root), (error) => error instanceof E1UsageError
    && /not a regular file/u.test(error.message));
  const dir = join(root, 'dir.mjs');
  mkdirSync(dir);
  assert.throws(() => checkProviderModuleShape('dir.mjs', root), (error) => error instanceof E1UsageError
    && /not a regular file/u.test(error.message));
  const big = join(root, 'big.mjs');
  writeFileSync(big, 'x'.repeat(MAX_PROVIDER_SOURCE_BYTES + 1));
  assert.throws(() => checkProviderModuleShape('big.mjs', root), (error) => error instanceof E1UsageError
    && /larger than/u.test(error.message));
  const none = join(root, 'none.mjs');
  writeFileSync(none, 'export const VERSION = 1;\n');
  assert.throws(() => checkProviderModuleShape('none.mjs', root), (error) => error instanceof E1UsageError
    && /declares no provider entry point/u.test(error.message));

  const nested = join(root, 'sub', 'provider.mjs');
  mkdirSync(dirname(nested), { recursive: true });
  const validText = 'export default {};\nexport const run = () => {};\nexport async function createProvider() {}\n';
  writeFileSync(nested, validText);
  const shape = checkProviderModuleShape(join('sub', 'provider.mjs'), root);
  assert.equal(shape.file, 'sub/provider.mjs');
  assert.deepEqual(shape.entryPoints, ['createProvider', 'default', 'run']);
  assert.deepEqual(shape.exports, ['createProvider', 'default', 'run']);
  assert.equal(shape.bytes, Buffer.byteLength(validText));
  assert.equal(shape.sha256, createHash('sha256').update(validText).digest('hex'));
  assert.equal(shape.imported, false);
  assert.equal(shape.executed, false);

  const externalRoot = tempDir('e1-provider-outside');
  const external = join(externalRoot, 'outside.mjs');
  writeFileSync(external, 'export const run = 1;\n');
  assert.equal(checkProviderModuleShape(external, root).file, 'external:outside.mjs');
});

test('E1 CLI, toolchain and git helpers fail closed on malformed values', async () => {
  for (const raw of ['-1', '1.5', '1e3', ' ', 'abc']) {
    assert.throws(
      () => parseE1Cli(['accept', '--workspace', 'w', '--task', 'T01', '--out', 'o', '--build-timeout-ms=' + raw]),
      (error) => error instanceof E1UsageError && error.exitCode === E1_EXIT.usage
        && /positive integer/u.test(error.message),
      raw,
    );
  }
  assert.throws(
    () => parseE1Cli(['accept', '--workspace', 'w', '--task', 'T01', '--out', 'o', '--ready-timeout-ms=']),
    (error) => error instanceof E1UsageError && /positive integer/u.test(error.message),
  );
  assert.throws(() => parseE1Cli(['prepare', '--task=', '--out', '.ocf/x']),
    (error) => error instanceof E1UsageError && /requires --task/u.test(error.message));
  assert.throws(() => parseE1Cli(['prepare', '--task', 'T01', '--out', '.ocf/x', '--docker-image', 'postgres:17.12']),
    (error) => error instanceof E1UsageError && /does not accept --docker-image/u.test(error.message));
  assert.throws(() => parseE1Cli(['run', '--out', '.ocf/x', '--ready-timeout-ms', '5']),
    (error) => error instanceof E1UsageError && /does not accept --ready-timeout-ms/u.test(error.message));

  const toolchain = createToolchain();
  assert.throws(() => toolchain.probe('mystery'), (error) => error instanceof E1UsageError
    && /unknown tool: mystery/u.test(error.message));

  const none = await gitState(tempDir('e1-git-none'), async () => ({
    code: 1, stdout: Buffer.from(''), stderr: Buffer.from('fatal: not a git repository\n'), timedOut: false,
  }));
  assert.equal(none.commit, null);
  assert.equal(none.dirty, null);
  assert.equal(none.workTree, null);
  assert.match(none.reason, /no git work tree: fatal: not a git repository/u);

  const fakeRun = async (command, args) => {
    if (args.includes('--show-toplevel') || args.includes('--porcelain')) {
      return { code: 1, stdout: Buffer.from(''), stderr: Buffer.from(''), timedOut: false };
    }
    return { code: 0, stdout: Buffer.from('abcdef1234567890\n'), stderr: Buffer.from(''), timedOut: false };
  };
  const partial = await gitState(tempDir('e1-git-partial'), fakeRun);
  assert.equal(partial.commit, 'abcdef1234567890');
  assert.equal(partial.dirty, null);
  assert.equal(partial.workTree, null);
  assert.equal(partial.workTreeRoot, null);
  assert.equal(partial.reason, null);
});

test('E1 decision helpers and scratch path validation refuse incomplete evidence', () => {
  const root = tempDir('e1-scratch');
  assert.equal(assertScratchPath(join('.ocf', 'nested'), root, '--out'), join(root, '.ocf', 'nested'));
  for (const bad of ['', '   ', undefined, null, 42]) {
    assert.throws(() => assertScratchPath(bad, root, '--out'), (error) => error instanceof E1UsageError
      && /requires a directory path/u.test(error.message));
  }
  for (const bad of [join('.ocf', '..', 'benchmarks'), '.ocf-sibling', 'docs']) {
    assert.throws(() => assertScratchPath(bad, root, '--out'), (error) => error instanceof E1UsageError
      && /must stay inside \.ocf\//u.test(error.message), bad);
  }

  const passingPublic = { status: 'pass', uncoveredGroups: ['CMS-14'], counts: { checks: 2, passed: 2, failed: 0 } };
  const hiddenPass = { covered: true, status: 'pass', counts: { checks: 1, passed: 1, failed: 0 } };
  const gap = decideVerdict({ public: passingPublic, hidden: hiddenPass, task: 'T01' });
  assert.equal(gap.status, 'not_covered');
  assert.deepEqual(gap.uncovered, ['the frozen suite holds no checks for public group CMS-14']);
  assert.equal(decideVerdict({ public: null, hidden: hiddenPass, task: 'T01' }).status, 'not_covered');
  const hiddenOdd = decideVerdict({
    public: { status: 'pass', uncoveredGroups: [] },
    hidden: { covered: true, status: 'error', counts: { checks: 2, passed: 1, failed: 1 } },
    task: 'T01',
  });
  assert.equal(hiddenOdd.status, 'fail');

  const selected = selectTaskChecks({
    checks: [
      { id: 'CMS-02.01', name: 'long', status: 'unexpected', detail: 'd'.repeat(600) },
      { id: 'CMS-02.02', name: 'ok', status: 'pass' },
    ],
    passed: 'not-int',
    failed: 2.5,
    status: 'pass',
  }, ['CMS-02']);
  assert.equal(selected.results[0].status, 'fail');
  assert.equal(selected.results[0].detail.length, 500);
  assert.equal(selected.suite.passed, null);
  assert.equal(selected.suite.failed, null);
  assert.equal(selected.status, 'fail');
  assert.deepEqual(selected.uncoveredGroups, []);
});

// ------------------------------------------------------------------------ E2 ----

test('E2 path and output guards refuse empty, inside and repository-containing targets', () => {
  const base = tempDir('e2-paths');
  const root = join(base, 'repo');
  mkdirSync(join(root, 'nested'), { recursive: true });
  for (const bad of ['', '   ', undefined, null, 42]) {
    assert.throws(() => assertOutsideRepository(bad, { root, label: '--out' }), (error) => error instanceof E2UsageError
      && /--out requires a directory path/u.test(error.message));
  }
  const sibling = join(base, 'repo-sibling');
  assert.equal(assertOutsideRepository(sibling, { root }), sibling);
  assert.throws(() => assertOutsideRepository(join(root, 'nested', 'out'), { root, label: '--out' }),
    (error) => error instanceof E2UsageError && /--out must resolve outside this repository/u.test(error.message));
  assert.throws(() => assertOutsideRepository(base, { root, label: '--out' }), (error) => error instanceof E2UsageError
    && /--out must not contain this repository/u.test(error.message));

  const out = join(base, 'claimed');
  assert.deepEqual(claimOutput(out, '--out'), { created: true });
  assert.equal(existsSync(out), true);
  assert.deepEqual(claimOutput(out, '--out'), { created: false });
  writeFileSync(join(out, 'leftover.txt'), 'keep');
  assert.throws(() => claimOutput(out, '--out'), (error) => error instanceof E2UsageError
    && /--out must be empty or absent/u.test(error.message));
  assert.equal(readFileSync(join(out, 'leftover.txt'), 'utf8'), 'keep');
  const file = join(base, 'file-target');
  writeFileSync(file, 'x');
  assert.throws(() => claimOutput(file, '--out'), (error) => error instanceof E2UsageError
    && /--out must be a directory/u.test(error.message));
  assert.equal(existsSync(file), true);
  assert.throws(() => digestTree(file), (error) => error instanceof E2RefusalError
    && /not a directory/u.test(error.message));
  assert.throws(() => digestTree(join(base, 'missing')), (error) => error instanceof E2RefusalError
    && /not a directory/u.test(error.message));
});

function writeE2Fixture() {
  const root = tempDir('e2-plan');
  const dir = join(root, 'proposal');
  mkdirSync(dir, { recursive: true });
  return {
    root,
    write(plan, tasks = [{ id: 'T05' }, { id: 'T06' }]) {
      writeJson(join(dir, 'plan.json'), plan);
      writeJson(join(dir, 'tasks.json'), tasks);
    },
  };
}

const baseE2Plan = () => ({
  primaryControl: 'B',
  primaryTreatment: 'E',
  greenfield: { diagnosticSubflows: ['T01'] },
  maintenance: { taskIds: ['T05', 'T06'] },
  sequential: { order: ['T05'], minimumChanges: 1 },
});

test('E2 frozen proposal parsing fails closed on control, task and order drift', () => {
  const fixture = writeE2Fixture();
  fixture.write(baseE2Plan());
  const valid = readMaintenancePlan({ root: fixture.root });
  assert.deepEqual(valid.maintenanceTaskIds, ['T05', 'T06']);
  assert.deepEqual(valid.order, ['T05']);
  assert.equal(valid.minimumChanges, 1);
  assert.deepEqual(valid.arms, { control: 'B', treatment: 'E' });
  assert.ok(valid.records.get('T05'));

  const mutations = [
    [(plan) => { plan.primaryControl = ''; }, /must declare primaryControl and primaryTreatment/u],
    [(plan) => { plan.primaryTreatment = 'B'; }, /same primary arm twice/u],
    [(plan) => { plan.maintenance.taskIds = []; }, /must be a non-empty array/u],
    [(plan) => { plan.maintenance.taskIds = ['T5']; }, /invalid task id/u],
    [(plan) => { plan.maintenance.taskIds = ['T99']; }, /cites T99, which the frozen task set does not declare/u],
    [(plan) => { plan.maintenance.taskIds = ['T05', 'T05']; }, /repeats a task id/u],
    [(plan) => { plan.sequential.order = []; }, /proposal sequential\.order must be a non-empty array/u],
    [(plan) => { plan.sequential.minimumChanges = 0; }, /minimumChanges must be a positive integer/u],
    [(plan) => { plan.sequential.order = ['T05', 'T06']; plan.sequential.minimumChanges = 3; },
      /holds 2 step\(s\) but minimumChanges is 3/u],
    [(plan) => { plan.sequential.order = ['T5']; }, /invalid task id/u],
    [(plan) => { plan.sequential.order = ['T99']; }, /cites T99/u],
    [(plan) => { plan.sequential.order = ['T05', 'T05']; }, /repeats a task id/u],
  ];
  for (const [mutate, pattern] of mutations) {
    const plan = baseE2Plan();
    mutate(plan);
    fixture.write(plan);
    assert.throws(() => readMaintenancePlan({ root: fixture.root }), (error) => error instanceof E2RefusalError
      && pattern.test(error.message), String(pattern));
  }
  const missingMin = baseE2Plan();
  delete missingMin.sequential.minimumChanges;
  fixture.write(missingMin);
  assert.throws(() => readMaintenancePlan({ root: fixture.root }), (error) => error instanceof E2RefusalError
    && /minimumChanges must be a positive integer/u.test(error.message));
});

test('E2 task and arm resolution refuses incomplete frozen records', () => {
  const goodRecord = {
    id: 'T05', title: 'fixture', phase: 'maintenance', stack: 'view',
    publicRequirement: 'p', evaluatorIntent: 'e', regressionIds: ['CMS-05'],
  };
  const planFor = (record = goodRecord, over = {}) => ({
    maintenanceTaskIds: ['T05'],
    records: new Map([['T05', record]]),
    arms: { control: 'B', treatment: 'E' },
    ...over,
  });
  const good = resolveE2Task('T05', planFor());
  assert.deepEqual(good, {
    id: 'T05', title: 'fixture', phase: 'maintenance', stack: 'view',
    publicRequirement: 'p', evaluatorIntent: 'e', regressionIds: ['CMS-05'],
  });
  good.regressionIds.push('CMS-06');
  assert.deepEqual(goodRecord.regressionIds, ['CMS-05']);
  for (const badTask of [123, undefined, null, '']) {
    assert.throws(() => resolveE2Task(badTask, planFor()), (error) => error instanceof E2UsageError
      && /frozen maintenance tasks/u.test(error.message));
  }
  const missingRecordPlan = { maintenanceTaskIds: ['T05'], records: new Map(), arms: { control: 'B', treatment: 'E' } };
  assert.throws(() => resolveE2Task('T05', missingRecordPlan), (error) => error instanceof E2RefusalError
    && /declares no record for T05/u.test(error.message));
  const badRecordCases = [
    [{ ...goodRecord, phase: 'greenfield' }, /not a maintenance task/u],
    [{ ...goodRecord, stack: 'desktop' }, /unsupported stack/u],
    [{ ...goodRecord, regressionIds: [] }, /declares no regressionIds/u],
    [{ ...goodRecord, regressionIds: undefined }, /declares no regressionIds/u],
    [{ ...goodRecord, regressionIds: ['CMS-5'] }, /invalid group id/u],
    [{ ...goodRecord, regressionIds: [42] }, /invalid group id/u],
  ];
  for (const [record, pattern] of badRecordCases) {
    assert.throws(() => resolveE2Task('T05', planFor(record)), (error) => error instanceof E2RefusalError
      && pattern.test(error.message), String(pattern));
  }
  const arms = planFor();
  assert.equal(resolveArm(' b ', arms), 'B');
  assert.equal(resolveArm(' e ', arms), 'E');
  for (const badArm of [undefined, null, 7, {}, 'A']) {
    assert.throws(() => resolveArm(badArm, arms), (error) => error instanceof E2UsageError
      && /frozen primary arms/u.test(error.message), JSON.stringify(badArm));
  }
  assert.throws(() => resolveArm('B', { arms: {} }), (error) => error instanceof E2UsageError
    && /frozen primary arms/u.test(error.message));
});

test('E2 sealed snapshot helpers refuse malformed, outside and unlisted-arm inputs', () => {
  const root = tempDir('e2-sealed');
  for (const bad of ['', '   ', undefined, null, 42]) {
    assert.throws(() => readSealedSnapshot(bad, { root }), (error) => error instanceof E2UsageError
      && /--snapshot requires/u.test(error.message));
  }
  assert.throws(() => readSealedSnapshot(join('..', 'outside.json'), { root }), (error) => error instanceof E2RefusalError
    && /must stay inside this repository/u.test(error.message));
  assert.throws(() => readSealedSnapshot('missing.json', { root }), (error) => error instanceof E2RefusalError
    && /cannot read the snapshot manifest/u.test(error.message));
  writeFileSync(join(root, 'bad.json'), '{not json');
  assert.throws(() => readSealedSnapshot('bad.json', { root }), (error) => error instanceof E2RefusalError
    && /is not valid JSON/u.test(error.message));
  writeJson(join(root, 'shape.json'), {});
  assert.throws(() => readSealedSnapshot('shape.json', { root }), (error) => error instanceof E2RefusalError
    && /is not sealed/u.test(error.message));
  const sealed = { arms: new Map([['B', { marker: 'B' }]]) };
  assert.equal(snapshotArm(sealed, 'B'), sealed.arms.get('B'));
  assert.throws(() => snapshotArm(sealed, 'E'), (error) => error instanceof E2RefusalError
    && /pins no archive for arm E \(available: B\)/u.test(error.message));
});

test('E2 unpackLinkedModule refuses escaping or missing recorded files', async () => {
  const manifestPath = 'benchmarks/snapshots/cms-deb3e2afb373/manifest.json';
  const sealed = readSealedSnapshot(manifestPath);
  const moduleEntry = [...sealed.modules.values()][0];
  assert.ok(moduleEntry && Array.isArray(moduleEntry.record.files) && moduleEntry.record.files.length > 0);
  const escapeEntry = {
    ...moduleEntry,
    record: {
      ...moduleEntry.record,
      files: [
        ...moduleEntry.record.files,
        { path: moduleEntry.record.root + '/../../../escaped.txt', bytes: 0, sha256: '0'.repeat(64) },
      ],
    },
  };
  const escapeTarget = tempDir('e2-linked-escape');
  await assert.rejects(() => unpackLinkedModule(escapeEntry, escapeTarget), (error) => error instanceof E2RefusalError
    && /escapes the extraction root/u.test(error.message));

  const missingEntry = {
    ...moduleEntry,
    record: {
      ...moduleEntry.record,
      files: [{ ...moduleEntry.record.files[0], path: moduleEntry.record.root + '/__missing__.txt' }],
    },
  };
  const missingTarget = tempDir('e2-linked-missing');
  await assert.rejects(() => unpackLinkedModule(missingEntry, missingTarget), (error) => error instanceof E2RefusalError
    && /missing or not a regular file/u.test(error.message));
});

test('E2 fault catalog, witness and suite checks fail closed on malformed data', () => {
  assert.deepEqual(validateFaultCatalog(FAULT_CATALOG, { maintenanceTaskIds: FAULT_TASK_IDS }),
    FAULT_TASK_IDS.slice().sort());
  assert.throws(() => validateFaultCatalog({}, { maintenanceTaskIds: FAULT_TASK_IDS }),
    (error) => error instanceof E2RefusalError && /does not cover the frozen fault task/u.test(error.message));
  assert.throws(() => validateFaultCatalog({ T06: FAULT_CATALOG.T06 }, { maintenanceTaskIds: [] }),
    (error) => error instanceof E2RefusalError && /not a frozen maintenance task/u.test(error.message));
  const task = { id: 'T06', publicRequirement: 'fix the bug' };
  assert.throws(() => validateFaultCatalog(FAULT_CATALOG, { maintenanceTaskIds: FAULT_TASK_IDS, task }),
    (error) => error instanceof E2RefusalError && /does not describe an equivalent fault/u.test(error.message));
  const equivalentTask = { id: 'T06', publicRequirement: 'reintroduce an equivalent fault' };
  const noInvariants = { ...FAULT_CATALOG, T06: { ...FAULT_CATALOG.T06, invariants: [] } };
  assert.throws(() => validateFaultCatalog(noInvariants, { maintenanceTaskIds: FAULT_TASK_IDS, task: equivalentTask }),
    (error) => error instanceof E2RefusalError && /declares no invariant/u.test(error.message));
  const noEArm = {
    ...FAULT_CATALOG,
    T06: { ...FAULT_CATALOG.T06, patches: { ...FAULT_CATALOG.T06.patches, E: [] } },
  };
  assert.throws(() => validateFaultCatalog(noEArm, { maintenanceTaskIds: FAULT_TASK_IDS, task: equivalentTask }),
    (error) => error instanceof E2RefusalError && /declares no E patch/u.test(error.message));

  assert.throws(
    () => faultExpectation({ taskId: 'T06', fault: { ...FAULT_CATALOG.T06, witnessGroups: [] }, suiteChecks: ['CMS-06.01'] }),
    (error) => error instanceof E2RefusalError && /declares no witness group/u.test(error.message),
  );
  const expectation = faultExpectation({
    taskId: 'T06',
    fault: { ...FAULT_CATALOG.T06, invariants: ['b', 'a', 'a'], witnessGroups: ['CMS-06', 'CMS-99'] },
    suiteChecks: ['CMS-06.01', 'CMS-11.01'],
  });
  assert.deepEqual(expectation.invariants, ['a', 'b']);
  assert.deepEqual(expectation.witnessChecks, ['CMS-06.01']);
  assert.deepEqual(expectation.missingWitnessGroups, ['CMS-99']);

  const emptySuiteRoot = tempDir('e2-suite-empty');
  const suiteFile = join(emptySuiteRoot, 'benchmarks', 'evaluator', 'cms-suite.mjs');
  mkdirSync(dirname(suiteFile), { recursive: true });
  writeFileSync(suiteFile, '// no checks\n');
  assert.throws(() => suiteCheckIds({ root: emptySuiteRoot }), (error) => error instanceof E2RefusalError
    && /declares no check id/u.test(error.message));
  assert.throws(() => suiteCheckIds({ root: tempDir('e2-suite-missing') }), (error) => error instanceof E2RefusalError
    && /cannot read the frozen public suite/u.test(error.message));
});

test('E2 fault injection and equivalence checks refuse ambiguous, escaping and irreversible patches', () => {
  const armRoot = tempDir('e2-injection');
  const file = join(armRoot, 'src', 'file.txt');
  mkdirSync(dirname(file), { recursive: true });
  const reset = (text) => writeFileSync(file, text);
  const patch = (over = {}) => ({
    path: 'src/file.txt', invariant: 'a', find: 'foo', replace: 'bar', ...over,
  });
  const fault = (over = {}) => ({
    id: 'fixture-fault', invariants: ['a'], patches: { B: [patch()] }, ...over,
  });
  reset('foo\n');
  assert.throws(() => applyInjection({ armRoot, arm: 'B', fault: fault({ patches: {} }) }),
    (error) => error instanceof E2RefusalError && /declares no B patch/u.test(error.message));
  assert.throws(() => applyInjection({
    armRoot, arm: 'B', fault: fault({ invariants: ['a'], patches: { B: [patch({ invariant: 'b' })] } }),
  }), (error) => error instanceof E2RefusalError && /cites undeclared invariant/u.test(error.message));
  assert.throws(() => applyInjection({
    armRoot, arm: 'B', fault: fault({ patches: { B: [patch({ path: '../escape.txt' })] } }),
  }), (error) => error instanceof E2RefusalError && /escapes the arm tree/u.test(error.message));
  assert.throws(() => applyInjection({
    armRoot, arm: 'B', fault: fault({ patches: { B: [patch({ path: 'src/missing.txt' })] } }),
  }), (error) => error instanceof E2RefusalError && /has no src\/missing\.txt/u.test(error.message));

  reset('foo foo\n');
  assert.throws(() => applyInjection({ armRoot, arm: 'B', fault: fault() }),
    (error) => error instanceof E2RefusalError && /matched 2 time/u.test(error.message));
  reset('foo\n');
  assert.throws(() => applyInjection({
    armRoot, arm: 'B', fault: fault({ patches: { B: [patch({ replace: 'foo' })] } }),
  }), (error) => error instanceof E2RefusalError && /changes nothing/u.test(error.message));
  reset('foo bar\\n');
  assert.throws(() => applyInjection({
    armRoot, arm: 'B', fault: fault({ patches: { B: [patch({ find: 'foo', replace: 'bar' })] } }),
  }), (error) => error instanceof E2RefusalError && /not reversible/u.test(error.message));
  reset('foo\n');
  assert.throws(() => applyInjection({ armRoot, arm: 'B', fault: fault({ invariants: ['a', 'b'] }) }),
    (error) => error instanceof E2RefusalError
      && /implements invariants \[a\] but the fault declares \[a, b\]/u.test(error.message));

  reset('guard\n');
  const applied = applyInjection({
    armRoot, arm: 'B', fault: fault({ patches: { B: [patch({ find: 'guard', replace: 'gone' })] } }),
  });
  assert.deepEqual(applied.files, ['src/file.txt']);
  assert.equal(applied.applied.length, 1);
  assert.equal(applied.applied[0].invariant, 'a');
  assert.equal(readFileSync(file, 'utf8'), 'gone\n');

  const expectation = {
    fault: 'f', class: 'c', invariants: ['a'], witnessGroups: ['CMS-06'], witnessChecks: ['CMS-06.01'],
  };
  assert.equal(assertEquivalentInjections({
    expectation,
    arms: { B: { applied: [{ invariant: 'a' }] }, E: { applied: [{ invariant: 'a' }] } },
  }).consistent, true);
  assert.throws(() => assertEquivalentInjections({
    expectation, arms: { B: { applied: [{ invariant: 'a' }] } },
  }), (error) => error instanceof E2RefusalError && /needs both primary arms/u.test(error.message));
  assert.throws(() => assertEquivalentInjections({ expectation, arms: {} }),
    (error) => error instanceof E2RefusalError && /needs both primary arms/u.test(error.message));
});

test('E2 witness observations, verdicts and preflight fail closed on malformed inputs', async () => {
  const loadingWithError = articleListErrorAssertion({
    failedCount: 1,
    dom: { statuses: ['Loading articles...'], alerts: ['Error'], loadingVisible: false, errorVisible: true },
  });
  assert.equal(loadingWithError.status, 'fail');
  assert.equal(loadingWithError.loadingVisible, true);
  const nullDom = articleListErrorAssertion({ failedCount: 1, dom: null });
  assert.equal(nullDom.passed, false);
  assert.notEqual(nullDom.status, 'pass');
  assert.equal(nullDom.errorVisible, false);
  const negativeCount = articleListErrorAssertion({
    failedCount: -1, dom: { alerts: ['Error'], errorVisible: true },
  });
  assert.equal(negativeCount.passed, false);
  assert.notEqual(negativeCount.status, 'pass');
  const missingCount = articleListErrorAssertion({
    failedCount: undefined, dom: { alerts: ['Error'], errorVisible: true },
  });
  assert.equal(missingCount.passed, false);
  assert.notEqual(missingCount.status, 'pass');

  for (const status of [undefined, null, 'PASS', '']) {
    assert.deepEqual(browserWitnessObservation(status), { defectObserved: null, status: 'fail' });
    assert.deepEqual(cancellationWitnessObservation(status), { defectObserved: null, status: 'fail' });
  }
  for (const witness of [null, undefined, {}, { defectObserved: 'true' }]) {
    assert.equal(browserWitnessVerdict(witness).status, 'fail');
    assert.equal(cancellationWitnessVerdict(witness).status, 'fail');
  }
  assert.equal(browserWitnessVerdict({ defectObserved: true }).status, 'fail');
  assert.equal(cancellationWitnessVerdict({ defectObserved: true }).status, 'fail');
  assert.equal(browserWitnessVerdict({ defectObserved: false }).status, 'not_observed');
  assert.equal(cancellationWitnessVerdict({ defectObserved: false }).status, 'not_observed');

  const task = { id: 'T14' };
  const refused = composeE2Acceptance({
    task,
    refusal: new E2RefusalError('docker missing'),
    browser: { defectObserved: true },
  });
  assert.equal(refused.status, 'refused');
  assert.equal(refused.reason, 'docker missing');
  const failed = composeE2Acceptance({
    task,
    failure: new Error('build failed'),
    cancellation: { defectObserved: false },
  });
  assert.equal(failed.status, 'fail');
  assert.match(failed.reason, /build failed/u);
  const browserFirst = composeE2Acceptance({
    task,
    browser: { defectObserved: false },
    cancellation: { defectObserved: true },
  });
  assert.equal(browserFirst.status, 'not_observed');
  assert.throws(() => hiddenEvidence('T06', ['T06', 'T08']), (error) => error instanceof E2RefusalError
    && /does not declare: T15/u.test(error.message));

  const preflightRoot = tempDir('e2-preflight');
  const armDir = join(preflightRoot, 'arm-b');
  mkdirSync(join(armDir, 'frontend'), { recursive: true });
  writeFileSync(join(armDir, 'frontend', 'package.json'), JSON.stringify({ name: 'fixture' }));
  const host = tempDir('e2-preflight-host');
  mkdirSync(join(host, 'vite', 'bin'), { recursive: true });
  writeFileSync(join(host, 'vite', 'bin', 'vite.js'), '');
  const broken = await browserWitnessPreflight({
    root: preflightRoot,
    workspaceDir: armDir,
    hostNodeModules: host,
    probeBrowser: async () => { throw new Error('browser probe exploded'); },
    probeAxe: async () => { throw new Error('axe probe exploded'); },
  });
  assert.equal(broken.ok, false);
  assert.equal(broken.arm, 'B');
  assert.equal(broken.armDir, 'arm-b');
  assert.ok(broken.problems.some((problem) => /Playwright Chromium is unavailable.*browser probe exploded/u.test(problem)));
  assert.ok(broken.problems.some((problem) => /axe-core is unavailable: axe probe exploded/u.test(problem)));

  const unknown = await browserWitnessPreflight({
    root: preflightRoot,
    workspaceDir: tempDir('e2-preflight-empty'),
    probeBrowser: async () => ({}),
    probeAxe: async () => ({}),
  });
  assert.equal(unknown.ok, false);
  assert.equal(unknown.armDir, null);
  assert.ok(unknown.problems.some((problem) => /does not identify as arm B or arm E/u.test(problem)));
  assert.ok(unknown.problems.some((problem) => /no readable frontend\/package\.json/u.test(problem)));
  assert.ok(unknown.problems.some((problem) => /host frontend node_modules/u.test(problem)));
  assert.ok(unknown.problems.some((problem) => /Playwright Chromium is unavailable/u.test(problem)));
  assert.ok(unknown.problems.some((problem) =>
    /axe-core is unavailable: the axe-core module or version could not be resolved/u.test(problem)));
});

test('E2 CLI parsing rejects malformed timeouts, misplaced flags and blank steps', () => {
  for (const raw of ['-2', '1.5', 'abc', '  ']) {
    assert.throws(
      () => parseE2Cli(['accept', '--workspace', 'w', '--task', 'T05', '--out', 'o', '--ready-timeout-ms=' + raw]),
      (error) => error instanceof E2UsageError && /positive integer/u.test(error.message),
      raw,
    );
  }
  assert.throws(
    () => parseE2Cli(['prepare', '--task', 'T05', '--arm', 'B', '--snapshot', 'x', '--out', 'y', '--build-timeout-ms', '5']),
    (error) => error instanceof E2UsageError && /does not accept --build-timeout-ms/u.test(error.message),
  );
  assert.throws(
    () => parseE2Cli(['evolve', '--arm', 'B', '--snapshot', 'x', '--out', 'y', '--steps', 'T05, ']),
    (error) => error instanceof E2UsageError && /empty task id/u.test(error.message),
  );
  const evolve = parseE2Cli(['evolve', '--arm', 'B', '--snapshot', 'x', '--out', 'y', '--dry-run']);
  assert.equal(evolve.dryRun, true);
  assert.equal(evolve.steps, undefined);
  const accept = parseE2Cli(['accept', '--workspace', 'w', '--task', 'T05', '--out', 'o']);
  assert.equal(accept.command, 'accept');
  assert.equal(accept.json, false);
});

// ------------------------------------------------------------------------ E3 ----

test('E3 path, plan and cell guards fail closed on malformed inputs', async () => {
  const base = tempDir('e3-paths');
  const root = join(base, 'repo');
  mkdirSync(root, { recursive: true });
  for (const bad of ['', '   ', undefined, null, 42]) {
    assert.throws(() => assertPlanOut(bad, { root }), (error) => error instanceof E3UsageError
      && /requires a directory path/u.test(error.message));
  }
  assert.equal(assertPlanOut(join('.ocf', 'nested'), { root }), join(root, '.ocf', 'nested'));
  assert.equal(assertPlanOut(join(base, 'outside'), { root }), join(base, 'outside'));
  for (const target of [
    join(root, '.ocf2'), join(root, '.ocfx'), join(root, '.ocf', '..', 'benchmarks'), join(root, 'benchmarks', 'plan'),
  ]) {
    assert.throws(() => assertPlanOut(target, { root }), (error) => error instanceof E3UsageError
      && /must resolve inside \.ocf\/ or outside this repository/u.test(error.message), target);
  }

  for (const bad of ['', '   ', undefined, null, 42]) {
    assert.throws(() => assertWorkspaceOut(bad, { root }), (error) => error instanceof E3UsageError
      && error.exitCode === E3_EXIT.usage && /requires a directory path/u.test(error.message));
  }
  const sibling = join(base, 'repo-sibling');
  assert.equal(assertWorkspaceOut(sibling, { root }), sibling);
  assert.throws(() => assertWorkspaceOut(join(root, 'work'), { root }), (error) => error instanceof E3UsageError
    && /must resolve outside this repository/u.test(error.message));
  assert.throws(() => assertWorkspaceOut(base, { root }), (error) => error instanceof E3UsageError
    && /must not contain this repository/u.test(error.message));

  for (const bad of [undefined, '', '   ', null, 42]) {
    assert.throws(() => buildE3Plan({ snapshotPath: bad, root }), (error) => error instanceof E3UsageError
      && /--snapshot requires a D2 arm-snapshot manifest path/u.test(error.message));
  }
  assert.throws(() => buildE3Plan({ snapshotPath: 'benchmarks/snapshots/__missing__.json', root }),
    (error) => error instanceof E3Error && /the frozen inputs did not verify/u.test(error.message));

  for (const plan of [{}, null, { cells: [] }]) {
    assert.throws(() => resolveE3Cell('missing', plan), (error) => error instanceof E3UsageError
      && /planned E3 cells/u.test(error.message));
  }
  for (const bad of ['', '   ', undefined, null, 42]) {
    assert.throws(() => resolveE3Cell(bad, { cells: [] }), (error) => error instanceof E3UsageError
      && /--cell requires a planned cell id/u.test(error.message));
  }

  const out = join(base, 'never-out');
  for (const cell of ['', '   ', undefined, null, 42]) {
    await assert.rejects(() => prepareE3Cell({ cell, snapshot: 'ignored', out, root }),
      (error) => error instanceof E3UsageError && /--cell requires a planned cell id/u.test(error.message));
  }
  assert.equal(existsSync(out), false);

  const experiment = { arms: ['E', 'E-no-context'], taskIds: ['T06', 'T08', 'T13', 'T15'], repetitions: 3 };
  assert.throws(() => validateE3Cells(null, experiment), (error) => error instanceof E3GateError
    && /must be an array/u.test(error.message));
  assert.throws(() => validateE3Cells([], { ...experiment, arms: ['E'] }), (error) => error instanceof E3GateError
    && /E3 arms/u.test(error.message));
  assert.throws(() => validateE3Cells([null], experiment), (error) => error instanceof E3GateError
    && /outside the frozen protocol/u.test(error.message));
  assert.throws(
    () => validateE3Cells([{ cellId: 'stage2-E3-E-T06-1', arm: 'E', taskId: 'T06', repetition: 1 }], experiment),
    (error) => error instanceof E3GateError && /missing 23 cell/u.test(error.message),
  );
});

test('E3 ablation application and verification fail closed on tampered entry points', async () => {
  const policy = contextAblation('E-no-context');
  const arm1 = tempDir('e3-ablate');
  const existingEntry = join(arm1, ...CONTEXT_ENTRY_FILE.split('/'));
  mkdirSync(dirname(existingEntry), { recursive: true });
  writeFileSync(existingEntry, 'old entry\n');
  assert.deepEqual(applyContextAblation(arm1, policy), {
    written: [CONTEXT_ENTRY_FILE],
    removed: [CONTEXT_ENTRY_FILE],
  });
  assert.equal(readFileSync(existingEntry, 'utf8'), ablationEntrySource(policy));

  const arm2 = tempDir('e3-ablate-dir');
  const directoryEntry = join(arm2, ...CONTEXT_ENTRY_FILE.split('/'));
  mkdirSync(directoryEntry, { recursive: true });
  assert.throws(() => applyContextAblation(arm2, policy), (error) => error instanceof E3RefusalError
    && /not a regular file/u.test(error.message));
  assert.equal(lstatSync(directoryEntry).isDirectory(), true);

  const empty = tempDir('e3-verify-empty');
  assert.equal(await verifyContextAblation(empty, contextAblation('E')), null);
  const customPolicy = { applied: true, disabledEntryPoints: ['context'], allowedEntryPoints: ['check'] };
  await assert.rejects(() => verifyContextAblation(empty, customPolicy), (error) => error instanceof E3RefusalError
    && /has no OCF entry point/u.test(error.message));

  const exitZero = tempDir('e3-verify-zero');
  const zeroEntry = join(exitZero, ...CONTEXT_ENTRY_FILE.split('/'));
  mkdirSync(dirname(zeroEntry), { recursive: true });
  writeFileSync(zeroEntry, 'process.exit(0);\n');
  await assert.rejects(() => verifyContextAblation(exitZero, customPolicy), (error) => error instanceof E3RefusalError
    && /did not refuse context \(exit 0, timed out: false\)/u.test(error.message));

  const exitOne = tempDir('e3-verify-one');
  const oneEntry = join(exitOne, ...CONTEXT_ENTRY_FILE.split('/'));
  mkdirSync(dirname(oneEntry), { recursive: true });
  writeFileSync(oneEntry, 'process.exit(1);\n');
  await assert.rejects(() => verifyContextAblation(exitOne, customPolicy), (error) => error instanceof E3RefusalError
    && /did not require OCF_CLI for the allowed command check \(exit 1\)/u.test(error.message));
});

test('E3 diffTrees classifies added, removed and modified files deterministically', () => {
  const baseline = {
    files: [
      { path: 'changed.txt', sha256: 'old', bytes: 1 },
      { path: 'gone.txt', sha256: 'gone', bytes: 1 },
      { path: 'kept.txt', sha256: 'same', bytes: 1 },
    ],
  };
  const workspace = {
    files: [
      { path: 'changed.txt', sha256: 'new', bytes: 2 },
      { path: 'kept.txt', sha256: 'same', bytes: 1 },
      { path: 'new.txt', sha256: 'new-file', bytes: 1 },
    ],
  };
  const diff = diffTrees(baseline, workspace);
  assert.equal(diff.differs, true);
  assert.equal(diff.entryCount, 3);
  assert.deepEqual(diff.entries.map((entry) => [
    entry.path, entry.change, entry.baselineSha256, entry.workspaceSha256,
  ]), [
    ['changed.txt', 'modified', 'old', 'new'],
    ['gone.txt', 'removed', 'gone', null],
    ['new.txt', 'added', null, 'new-file'],
  ]);
  const expectedLines = diff.entries.map((entry) => [
    entry.path, entry.change, entry.baselineSha256 ?? '-', entry.workspaceSha256 ?? '-',
  ].join('\0') + '\n').join('');
  assert.equal(diff.hash, createHash('sha256').update(expectedLines).digest('hex'));
  const empty = diffTrees(null, null);
  assert.equal(empty.differs, false);
  assert.equal(empty.entryCount, 0);
  assert.equal(empty.hash, createHash('sha256').update('').digest('hex'));
});

test('E3 verdict and acceptance composition never turn missing or contradictory evidence into pass', () => {
  assert.throws(() => e3Verdict({ delegated: [], task: { id: 'T06' } }),
    (error) => error instanceof E3GateError && /not a JSON object/u.test(error.message));
  const preEvidence = e3Verdict({
    delegated: { status: 'pass', failure: { message: 'no build' }, public: null, hidden: null },
    task: { id: 'T06' },
  });
  assert.equal(preEvidence.status, 'fail');
  assert.equal(preEvidence.reason, 'no build');
  assert.equal(preEvidence.source, 'delegated failure before acceptance evidence');
  assert.deepEqual(
    e3Verdict({ delegated: { status: 'refused' }, task: { id: 'T06' } }),
    { status: 'refused', reason: null, uncovered: [], source: 'delegated refusal' },
  );
  const contradictory = {
    status: 'fail',
    failure: null,
    public: { status: 'pass', counts: { checks: 6, passed: 6, failed: 0 }, uncoveredGroups: [] },
    hidden: { covered: true, status: 'pass', counts: { checks: 4, passed: 4, failed: 0 } },
  };
  assert.throws(() => e3Verdict({ delegated: contradictory, task: { id: 'T06' } }),
    (error) => error instanceof E3RefusalError
      && /reports fail but the frozen verdict rules derive pass/u.test(error.message));

  const baseInput = {
    experiment: { id: 'E3' },
    cell: null,
    arm: null,
    task: { id: 'T06' },
    proposal: { path: 'proposal/plan.json', sha256: 'p'.repeat(64) },
    workspace: null,
    delegatedSha256: 'a'.repeat(64),
    verdict: { status: 'refused', reason: 'docker missing', uncovered: [], source: 'delegated refusal' },
    startedAt: null,
    endedAt: '2026-01-01T00:00:00.000Z',
  };
  const delegated = {
    status: 'refused',
    reason: 'docker missing',
    build: { status: 'fail' },
    database: null,
    serve: null,
    environment: { platform: 'test' },
    public: null,
    hidden: null,
  };
  const record = composeE3Acceptance({ ...baseInput, delegated });
  assert.equal(record.schemaVersion, '1.0');
  assert.equal(record.kind, 'stage2-e3-acceptance');
  assert.equal(record.status, 'refused');
  assert.equal(record.reason, 'docker missing');
  assert.equal(record.formal, false);
  assert.equal(record.independentReview, 'not_performed');
  assert.deepEqual(record.cost, { usd: 0, modelCalls: 0, providerCalls: 0 });
  assert.deepEqual(record.acceptance, {
    tool: 'benchmarks/analysis/stage2-e2.mjs',
    record: 'e2-acceptance.json',
    sha256: 'a'.repeat(64),
    status: 'refused',
    reason: 'docker missing',
  });
  assert.equal(record.evidence.build, 'fail');
  assert.equal(record.evidence.database, null);
  assert.equal(record.evidence.serve, null);
  assert.deepEqual(record.evidence.environment, { platform: 'test' });
  assert.equal(record.evidence.public, null);
  assert.equal(record.evidence.hidden, null);
  assert.equal(record.cell, null);
  assert.equal(record.arm, null);
  assert.equal(record.workspace, null);
  assert.equal(record.startedAt, null);
  assert.equal(record.endedAt, '2026-01-01T00:00:00.000Z');

  const delegated2 = {
    status: 'not_covered',
    reason: null,
    public: { status: 'pass', counts: { checks: 6, passed: 6 }, uncoveredGroups: ['CMS-14'] },
    hidden: { covered: false, status: 'not_covered', reason: 'no hidden', counts: {} },
    database: {},
    serve: { status: 'ready' },
    build: null,
  };
  const record2 = composeE3Acceptance({
    ...baseInput,
    delegated: delegated2,
    verdict: {
      status: 'not_covered',
      reason: 'incomplete',
      uncovered: ['hidden'],
      source: 'recomputed from the delegated public and hidden evidence',
    },
    cell: { cellId: 'c1' },
    arm: 'E',
    workspace: { treeHashAfter: 'h', unchanged: true },
  });
  assert.equal(record2.status, 'not_covered');
  assert.deepEqual(record2.cell, { cellId: 'c1' });
  assert.equal(record2.arm, 'E');
  assert.deepEqual(record2.evidence.public, {
    status: 'pass', counts: { checks: 6, passed: 6, failed: null }, uncoveredGroups: ['CMS-14'],
  });
  assert.deepEqual(record2.evidence.hidden, {
    covered: false, status: 'not_covered', reason: 'no hidden', counts: { checks: null, passed: null, failed: null },
  });
  assert.equal(record2.evidence.database, 'postgresql');
  assert.equal(record2.evidence.serve, 'ready');
  assert.equal(record2.evidence.build, null);
  assert.equal(record2.evidence.environment, null);

  const record3 = composeE3Acceptance({
    ...baseInput,
    delegated: { status: 'refused', reason: 'x', public: 'not-object', hidden: [], database: null },
    verdict: { status: 'refused', reason: 'x', uncovered: [], source: 'delegated refusal' },
  });
  assert.equal(record3.evidence.public, null);
  assert.equal(record3.evidence.hidden, null);
  assert.equal(record3.evidence.database, null);
});

test('E3 describeResult renders plan, prepare and accept outcomes', () => {
  const planBase = {
    plan: {
      validation: { cellCount: 24 },
      experiment: { arms: ['E', 'E-no-context'], taskIds: ['T06'], repetitions: 3 },
      seed: 7,
      randomization: { salt: 'salt', method: 'sha256' },
      planId: 'plan-1',
    },
    written: true,
    display: '.ocf/e3-plan.json',
  };
  const planLines = describeResult('plan', planBase);
  assert.ok(planLines.includes('stage2 E3 plan: 24 cells (E vs E-no-context x T06 x 3 reps)'));
  assert.ok(planLines.includes('order: seed 7 via salt (sha256)'));
  assert.ok(planLines.includes('plan id: plan-1'));
  assert.ok(planLines.includes('plan written: .ocf/e3-plan.json'));
  const already = describeResult('plan', { ...planBase, written: false });
  assert.ok(already.includes('plan already identical: .ocf/e3-plan.json'));

  const prepareBase = {
    record: {
      cell: { cellId: 'c1' },
      status: 'ablated',
      baseline: { treeHash: 'bhash' },
      workspace: { treeHash: 'whash' },
      difference: { hash: 'diffhash', entryCount: 1 },
      ablation: { verified: null },
    },
    preparePath: 'p.json',
  };
  const prepareLines = describeResult('prepare', prepareBase);
  assert.ok(prepareLines.includes('prepared c1 (ablated)'));
  assert.ok(prepareLines.includes('baseline tree: bhash'));
  assert.ok(prepareLines.includes('workspace tree: whash'));
  assert.ok(prepareLines.includes('difference: diffhash (1 file(s) changed)'));
  assert.ok(prepareLines.includes('record: p.json'));
  assert.ok(!prepareLines.some((line) => line.includes('refused entry points')));
  const verifiedLines = describeResult('prepare', {
    ...prepareBase,
    record: { ...prepareBase.record, ablation: { verified: { refused: ['context', 'inspect'] } } },
  });
  assert.ok(verifiedLines.includes('refused entry points: context, inspect'));

  const acceptBase = {
    record: {
      task: { id: 'T06' },
      status: 'not_covered',
      reason: 'incomplete',
      evidence: { hidden: { covered: false, reason: 'no hidden assertions' } },
      verdictSource: 'recomputed',
      cost: { modelCalls: 0, usd: 0 },
    },
    acceptancePath: 'a.json',
  };
  const acceptLines = describeResult('accept', acceptBase);
  assert.ok(acceptLines.includes('accept T06 (not_covered): incomplete'));
  assert.ok(acceptLines.includes('hidden: not covered — no hidden assertions'));
  assert.ok(acceptLines.includes('verdict: recomputed'));
  assert.ok(acceptLines.includes('cost: 0 model call(s), 0 USD'));
  assert.ok(acceptLines.includes('record: a.json'));
  const acceptClean = describeResult('accept', {
    record: {
      task: { id: 'T06' },
      status: 'refused',
      reason: null,
      evidence: { hidden: null },
      verdictSource: 'delegated refusal',
      cost: { modelCalls: 0, usd: 0 },
    },
    acceptancePath: 'b.json',
  });
  assert.ok(acceptClean.includes('accept T06 (refused)'));
  assert.ok(!acceptClean.some((line) => line.startsWith('hidden:')));
});

test('E3 acceptWorkspace propagates a delegated toolchain refusal as refused, not pass', async () => {
  const base = tempDir('e3-accept');
  const workspace = join(base, 'workspace');
  mkdirSync(join(workspace, 'backend', 'cmd', 'server'), { recursive: true });
  writeFileSync(join(workspace, 'backend', 'go.mod'), 'module example.com/test\n');
  writeFileSync(join(workspace, 'backend', 'cmd', 'server', 'main.go'), 'package main\n');
  const out = join(base, 'out');
  let ran = false;
  const toolchain = {
    probe: async () => ({ available: false, version: null, detail: 'not installed' }),
    run: async () => { ran = true; throw new Error('no process may start when tools are missing'); },
  };
  const result = await acceptE3Workspace({ workspace, out, task: 'T06', arm: 'E', toolchain });
  assert.equal(ran, false);
  assert.equal(result.exitCode, E3_EXIT.refusal);
  assert.equal(result.record.status, 'refused');
  assert.equal(result.record.verdictSource, 'delegated refusal');
  assert.equal(result.record.acceptance.status, 'refused');
  assert.match(result.record.reason, /docker, go/u);
  assert.equal(result.record.formal, false);
  assert.deepEqual(result.record.cost, { usd: 0, modelCalls: 0, providerCalls: 0 });
  assert.equal(result.acceptancePath, join(out, E3_ACCEPTANCE_FILE));
  assert.equal(existsSync(result.acceptancePath), true);
  assert.equal(existsSync(join(out, E2_ACCEPTANCE_FILE)), true);
  assert.deepEqual(JSON.parse(readFileSync(result.acceptancePath, 'utf8')), result.record);
});

test('E3 main fails closed with usage exit codes without creating output paths', async () => {
  const bogus = await mainE3(['bogus']);
  assert.equal(bogus.exitCode, E3_EXIT.usage);
  assert.match(bogus.lines[0], /usage error: unknown subcommand/u);
  assert.equal(bogus.lines[1], E3_USAGE);

  const base = tempDir('e3-main');
  const planOut = join(base, 'plan-out');
  const plan = await mainE3(['plan', '--out', planOut]);
  assert.equal(plan.exitCode, E3_EXIT.usage);
  assert.match(plan.lines[0], /plan failed: --snapshot requires a D2 arm-snapshot manifest path/u);
  assert.ok(plan.lines.includes(E3_USAGE));
  assert.equal(existsSync(planOut), false);

  const prepOut = join(base, 'prepare-out');
  const prep = await mainE3(['prepare', '--out', prepOut]);
  assert.equal(prep.exitCode, E3_EXIT.usage);
  assert.match(prep.lines[0], /prepare failed: --cell requires a planned cell id/u);
  assert.ok(prep.lines.includes(E3_USAGE));
  assert.equal(existsSync(prepOut), false);
});
